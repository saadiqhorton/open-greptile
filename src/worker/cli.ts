import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dataDir, getProvider, defaultProvider } from './config.ts';
import { join, resolve } from 'node:path';
import { parseReviewBatchChars, parseReviewBatchWorkers } from './config-schema.ts';
import { runReview } from '../review/index.ts';
import { instructionsByteLimit } from '../review/policy.ts';
import { loginCommand, logoutCommand, whoamiCommand } from './cli/auth.ts';
import type { CliCommand, CliContext } from './cli/context.ts';
import { formatReview, parseFormatFlags } from './cli/format.ts';
import { readSettings, settingsCommand, type SavedSettings } from './cli/settings.ts';
import { reviewsCommand, findingsCommand } from './cli/reviews.ts';
import { repositoriesCommand } from './cli/repositories.ts';
import { rulesCommand } from './cli/rules.ts';
import { versionCommand } from './cli/version.ts';
import { installInterruptHandler } from './cli/interrupt.ts';
import { changedPathsBetween, heldBackSensitivePaths } from './cli/review-sensitive.ts';
import { restReviewOf } from './cli/rest-review.ts';
import { resolveRunTier } from '../review/run-tier.ts';
import { parseTierFlag } from './cli/tier.ts';

// Exit codes: 0 = review completed, 1 = review failed or incomplete, 2 = usage error.
const EXIT_INCOMPLETE = 1;
const EXIT_USAGE = 2;
const reviewUsage = 'Usage: npm run review -- --base <ref> [-b, --target-branch <ref>] [--head <branch>] [--repo .] [--include <paths...>] [--instructions <text>] [--json | --agent | --text] [--color | --no-color] [--context 0-60] [--layout comments|diff] [--width 40-240] [--extras] [--tier base|plus|apex|auto] [--durable-preview [--durable-generation 1]]\nCommands:\n  review get <ID> [--json | --agent | --text] [--layout comments|diff] [--context 0-60] [--width 40-240] [--color | --no-color]\n  review list [--status S] [--repository-id ID] [--cursor C] [--json]\n  review status [--commit SHA] [--repo PATH] [--json]\n  findings list --review-id ID [--cursor C] [--json]\n  rules [list|get|create|update|delete] [--json] [-n|--dry-run]\n  settings list|get|set|unset|path [--json] | settings repositories list|get\n  login [--api-key] | logout | whoami | --version\nFlag values are case-insensitive, e.g. --status completed. Exit codes: 0 done, 1 review failed or incomplete, 2 usage error, 130 interrupted with Ctrl+C.';

const context: CliContext = {
  env: process.env,
  configDir: process.env.OPENGREPTILE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opengreptile'),
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  fetch,
  isTTY: process.stdout.isTTY === true,
  columns: process.stdout.columns,
  stdinIsTTY: process.stdin.isTTY === true,
  readStdin: async () => {
    // At a terminal there is no end of file to wait for: ask, and take one line.
    if (process.stdin.isTTY) {
      const lines = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await lines.question('Paste the API key and press Enter: ');
      } finally {
        lines.close();
      }
    }
    let text = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) text += chunk;
    return text;
  },
  ask: async (question) => {
    const lines = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return await lines.question(question);
    } finally {
      lines.close();
    }
  },
};

const commands: Record<string, CliCommand> = {
  settings: (argv, ctx) => (argv[0] === 'repositories' ? repositoriesCommand(argv.slice(1), ctx) : settingsCommand(argv, ctx)),
  login: loginCommand,
  logout: logoutCommand,
  whoami: whoamiCommand,
  findings: findingsCommand,
  rules: rulesCommand,
  '--version': versionCommand,
};

installInterruptHandler();

const [command = '', ...commandArgs] = process.argv.slice(2);
if (Object.hasOwn(commands, command)) {
  process.exitCode = await commands[command]!(commandArgs, context);
} else if (command === 'review' && ['get', 'list', 'status'].includes(commandArgs[0] ?? '')) {
  process.exitCode = await reviewsCommand(commandArgs, context);
} else {
  // `review` is optional, so `npm run review -- --base main` keeps working.
  await review(command === 'review' ? commandArgs : process.argv.slice(2));
}

async function review(argv: string[]): Promise<void> {
  let saved: SavedSettings;
  try {
    saved = readSettings(context.configDir);
  } catch {
    console.error(`The settings file in ${context.configDir} is invalid. Fix or remove settings.json.`);
    process.exitCode = 1;
    return;
  }
  const format = parseFormatFlags(argv, saved, context);
  if ('error' in format) {
    console.error(format.error);
    process.exitCode = EXIT_USAGE;
    return;
  }
  const { include, rest: reviewArgs } = takeIncludes(format.rest);
  let values;
  try {
    ({ values } = parseArgs({
      args: reviewArgs,
      options: {
        base: { type: 'string' }, head: { type: 'string' },
        'target-branch': { type: 'string', short: 'b' }, instructions: { type: 'string' },
        tier: { type: 'string' },
        repo: { type: 'string', default: '.' }, extras: { type: 'boolean' }, 'durable-preview': { type: 'boolean' },
        'durable-generation': { type: 'string', default: '1' }, help: { type: 'boolean' },
      },
    }));
  } catch (error) {
    // An unknown flag or a flag without its value is a usage error, not a crash.
    console.error(`${error instanceof Error ? error.message : String(error)}\n${reviewUsage}`);
    process.exitCode = EXIT_USAGE;
    return;
  }
  // CLI-140 and TIER-24: an unknown tier is a usage error that lists the accepted values; no review starts.
  const tierChoice = values.tier === undefined ? undefined : parseTierFlag(values.tier);
  if (tierChoice !== undefined && 'error' in tierChoice) {
    console.error(`${tierChoice.error}\n${reviewUsage}`);
    process.exitCode = EXIT_USAGE;
    return;
  }

  // `git symbolic-ref -q HEAD` exits 1 only when HEAD is detached; other failures are left to the review.
  const symbolic = spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: values.repo, encoding: 'utf8' });
  const detachedHead = symbolic.status === 1;
  // The default --head is the current branch; an explicit --head must name a local branch.
  const currentBranch = symbolic.status === 0 ? symbolic.stdout.trim().replace(/^refs\/heads\//, '') : undefined;
  const head = values.head ?? currentBranch;

  const base = values.base ?? values['target-branch'];
  const instructions = values.instructions;
  if (values.base !== undefined && values['target-branch'] !== undefined && values.base !== values['target-branch']) {
    console.error('--base and --target-branch name different refs. Pass one of them.');
    process.exitCode = EXIT_USAGE;
  } else if (values.help || !base) {
    console.log(reviewUsage);
    process.exitCode = values.help ? 0 : EXIT_USAGE;
  } else if (include.length > 0 && values['durable-preview'] === true) {
    console.error('--include is not supported with --durable-preview.');
    process.exitCode = EXIT_USAGE;
  } else if (values.head === undefined && detachedHead) {
    console.error('HEAD is detached. Pass --head <branch> to review a named branch.');
    process.exitCode = EXIT_USAGE;
  } else if (instructions !== undefined && (instructions.trim() === '' || Buffer.byteLength(instructions, 'utf8') > instructionsByteLimit)) {
    console.error(`--instructions must be non-blank and at most ${instructionsByteLimit} UTF-8 bytes.`);
    process.exitCode = EXIT_USAGE;
  } else if (head === undefined) {
    console.error('Review failed. Check the Git references and worker provider configuration.');
    process.exitCode = 1;
  } else if (spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${head}`], { cwd: values.repo }).status === 1) {
    console.error(`--head must name a local branch, like feature/login. "${head}" is not a local branch; SHAs, remote refs and detached HEAD are rejected.`);
    process.exitCode = EXIT_USAGE;
  } else {
    try {
      const gitArgs = ['rev-parse', '--verify', '--end-of-options'];
      const sha = (ref: string) => execFileSync('git', [...gitArgs, ref + '^{commit}'], { cwd: values.repo, encoding: 'utf8' }).trim();
      const headSha = sha(`refs/heads/${head}`);
      const mergeBase = execFileSync('git', ['merge-base', sha(base), headSha], { cwd: values.repo, encoding: 'utf8' }).trim();
      // CLI-132: changed files that look like secrets are never sent to the model; name them on stderr.
      const held = heldBackSensitivePaths(changedPathsBetween(values.repo, mergeBase, headSha), include);
      if (held.length > 0) console.error(`Held back as sensitive, not sent to review: ${held.join(', ')}`);
      const provider = getProvider(defaultProvider);
      const durablePreview = values['durable-preview'] === true && defaultProvider === 'opencode' && process.env.OPENCODE_PLAN === 'go';
      const generation = Number(values['durable-generation']);
      if (durablePreview && (!Number.isSafeInteger(generation) || generation < 1)) {
        throw new Error('Invalid durable generation');
      }
      const settingsDefaults = instructions !== undefined ? [{ instructions }] : undefined;
      // A local run never posts, so Auto runs at BASE; a configured tier or tier rule still applies (TIER-23).
      const requested = tierChoice?.tier;
      const decision = await resolveRunTier({
        repositoryPath: values.repo, base: mergeBase, head: headSha, policyRef: mergeBase,
        ...(settingsDefaults ? { settingsDefaults } : {}),
        facts: { labels: [], targetBranch: base },
        request: requested === undefined ? undefined : { tier: requested, source: 'cli' },
        dryRun: true, manual: true,
      });
      // The same batching the worker uses, so a local run takes as long as a real review.
      const result = await runReview({
        base: mergeBase, head: headSha, repositoryPath: values.repo, provider,
        ...(durablePreview ? {
          durable: {
            storageRoot: join(dataDir, 'durable-reviews'),
            scope: JSON.stringify(['cli', resolve(values.repo)]),
            generation,
          },
        } : {}),
        extras: values.extras, include,
        ...(settingsDefaults ? { settingsDefaults } : {}),
        ...(decision.tier ? { tier: decision.tier } : {}),
        batchConcurrency: parseReviewBatchWorkers(process.env.REVIEW_BATCH_WORKERS),
        batchChars: parseReviewBatchChars(process.env.REVIEW_BATCH_CHARS),
      });
      // CLI-85: --json prints the REST Review object; the other layouts come from formatReview.
      context.stdout(format.options.mode === 'json' ? JSON.stringify(restReviewOf(result), null, 2) : formatReview(result, format.options));
      if (result.verdict === 'incomplete') {
        // The review ran, but some coverage is missing; a nonzero exit marks the run incomplete.
        console.error('Review incomplete: some changed files were not fully reviewed.');
        process.exitCode = EXIT_INCOMPLETE;
      }
    } catch {
      console.error('Review failed. Check the Git references and worker provider configuration.');
      process.exitCode = 1;
    }
  }
}

/** CLI-55: `--include <PATHS...>` takes each following value up to the next flag. */
function takeIncludes(argv: string[]): { include: string[]; rest: string[] } {
  const include: string[] = [];
  const rest: string[] = [];
  let collecting = false;
  for (const arg of argv) {
    if (arg === '--include') {
      collecting = true;
    } else if (arg.startsWith('--include=')) {
      include.push(arg.slice('--include='.length));
      collecting = true;
    } else if (collecting && !arg.startsWith('-')) {
      include.push(arg);
    } else {
      collecting = false;
      rest.push(arg);
    }
  }
  return { include, rest };
}
