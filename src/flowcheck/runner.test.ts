import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EvidenceStore } from './evidence.ts';
import { flowHash, parseFlowText } from './flows/schema.ts';
import { runFlowcheck, type FlowcheckRunInput } from './runner.ts';
import { openFlowcheckStore, type FlowcheckStore } from './store.ts';
import type { FlowStatus, SandboxResults } from './types.ts';

type Spawn = NonNullable<FlowcheckRunInput['spawnDocker']>;
type Files = Record<string, string>;

interface Call {
  args: string[];
  name: string;
  timeoutMs: number;
  plan: { appUrl: string; maxParallel: number; maxAttempts: number; flows: Array<{ id: string; title: string }> };
  envText: string;
  envMode: number;
  planMode: number;
}

interface SandboxOptions {
  setup?: 'passed' | 'error';
  flowStatus?: (flowId: string) => FlowStatus;
  writeResults?: boolean;
  timedOut?: boolean;
}

const OWNER = 'acme';
const REPO = 'shop';
const CONFIG = {
  enabled: true,
  setup: { install: 'npm ci', start: 'npm run dev', readyUrl: 'http://localhost:3000' },
  env: { APP_ENV: 'test' },
};
const PLAN_BEFORE = "export function planPrice(tier: string) {\n  return tier === 'pro' ? 20 : 0;\n}\n";
const PLAN_AFTER = "export function planPrice(tier: string) {\n  return tier === 'pro' ? 25 : 0;\n}\n";
const CHANGES = [{ path: 'src/billing/plan.ts', lines: [2] }];
const TS_KEY_ENV = 'FLOWCHECK_TEST_TS_KEY';
const TS_KEY_VALUE = 'tskey-test-secret-value';

let tmp: string;
let store: FlowcheckStore;
let evidence: EvidenceStore;
let workRoot: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'flowcheck-runner-'));
  store = openFlowcheckStore(join(tmp, 'store.db'));
  evidence = new EvidenceStore(join(tmp, 'evidence'));
  workRoot = join(tmp, 'work');
  delete process.env[TS_KEY_ENV];
});

afterEach(() => {
  store.close();
  delete process.env[TS_KEY_ENV];
  rmSync(tmp, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    },
  ).trim();
}

function writeTree(dir: string, files: Files): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}

/** Creates a repo with a base commit and a head commit that overlays `headFiles` on top. */
function makeRepo(baseFiles: Files, headFiles: Files = { 'src/billing/plan.ts': PLAN_AFTER }) {
  const dir = join(tmp, 'repo');
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  writeTree(dir, baseFiles);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const baseSha = git(dir, ['rev-parse', 'HEAD']);
  writeTree(dir, headFiles);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'head']);
  const headSha = git(dir, ['rev-parse', 'HEAD']);
  return { dir, baseSha, headSha };
}

function flowJson(id: string, title: string, surfaces: string[] = ['src/billing/**']): string {
  return JSON.stringify({
    id,
    title,
    persona: 'Workspace owner',
    mode: 'browser',
    preconditions: [],
    surfaces,
    steps: [
      { kind: 'goto', path: '/billing' },
      { kind: 'expect_text', text: 'Billing' },
    ],
  });
}

function baseFiles(options: { config?: string | null; flows?: Record<string, string> } = {}): Files {
  const files: Files = { 'src/billing/plan.ts': PLAN_BEFORE };
  const config = options.config === undefined ? JSON.stringify(CONFIG) : options.config;
  if (config !== null) files['.greptile/flowcheck.json'] = config;
  const flows = options.flows ?? { checkout: flowJson('checkout', 'Checkout') };
  for (const [id, text] of Object.entries(flows)) files[`.greptile/flows/${id}.json`] = text;
  return files;
}

function mountSource(args: string[], target: string): string {
  const spec = args.find((arg, i) => args[i - 1] === '-v' && arg.includes(`:${target}:`));
  if (spec === undefined) throw new Error(`no mount for ${target}`);
  return spec.slice(0, spec.indexOf(`:${target}:`));
}

/** Fake sandbox: records what the runner handed it, then writes results.json like run-flow.mjs would. */
function fakeSandbox(calls: Call[], options: SandboxOptions = {}): Spawn {
  return async (args, spawnOptions) => {
    const planFile = mountSource(args, '/flowcheck/plan.json');
    const evidenceDir = mountSource(args, '/evidence');
    const envFile = args[args.indexOf('--env-file') + 1] as string;
    const plan = JSON.parse(readFileSync(planFile, 'utf8')) as Call['plan'];
    calls.push({
      args,
      name: spawnOptions.name,
      timeoutMs: spawnOptions.timeoutMs,
      plan,
      envText: readFileSync(envFile, 'utf8'),
      envMode: statSync(envFile).mode & 0o777,
      planMode: statSync(planFile).mode & 0o777,
    });
    if (options.writeResults !== false) {
      const flows = options.setup === 'error'
        ? []
        : plan.flows.map((flow) => {
            const status: FlowStatus = options.flowStatus?.(flow.id) ?? 'passed';
            return { flowId: flow.id, title: flow.title, status, attempts: [{ attempt: 1, status, artifacts: [] }], durationMs: 5 };
          });
      const results: SandboxResults = {
        setup: options.setup === 'error' ? { status: 'error', message: 'npm ci failed' } : { status: 'passed' },
        flows,
      };
      writeFileSync(join(evidenceDir, 'results.json'), JSON.stringify(results));
    }
    return { code: 0, timedOut: options.timedOut ?? false };
  };
}

function runInput(
  repo: { dir: string; baseSha: string; headSha: string },
  calls: Call[],
  extra: Partial<FlowcheckRunInput> & { sandbox?: SandboxOptions } = {},
): FlowcheckRunInput {
  const { sandbox, ...rest } = extra;
  return {
    owner: OWNER,
    repo: REPO,
    number: 7,
    head: repo.headSha,
    baseSha: repo.baseSha,
    repositoryPath: repo.dir,
    changes: CHANGES,
    trigger: 'pull_request',
    runId: 'run-0000-0001',
    store,
    evidence,
    workRoot,
    image: 'open-greptile-flowcheck:local',
    spawnDocker: fakeSandbox(calls, sandbox),
    ...rest,
  };
}

describe('runFlowcheck', () => {
  it('skips with reason disabled when the base config is disabled', async () => {
    const repo = makeRepo(baseFiles({ config: JSON.stringify({ ...CONFIG, enabled: false }) }));
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls));

    expect(run.status).toBe('skipped');
    expect(run.reason).toBe('disabled');
    expect(calls).toHaveLength(0);
    expect(store.loadRun('run-0000-0001')?.status).toBe('skipped');
  });

  it('skips with reason no_config when neither the base nor the dashboard names an app to start', async () => {
    const repo = makeRepo(baseFiles({ config: null }));
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls, { overrides: { network: 'open' } }));

    expect(run.status).toBe('skipped');
    expect(run.reason).toBe('no_config');
    expect(calls).toHaveLength(0);
  });

  it('runs from the dashboard settings alone when the base has no config file', async () => {
    const repo = makeRepo(baseFiles({ config: null }));
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls, { overrides: { start: 'npm start', readyUrl: 'http://127.0.0.1:4000' } }));

    expect(run.status).toBe('passed');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.plan.appUrl).toBe('http://127.0.0.1:4000');
  });

  it('lets the dashboard turn off a repository whose config file is on', async () => {
    const repo = makeRepo(baseFiles());
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls, { overrides: { enabled: false } }));

    expect(run.status).toBe('skipped');
    expect(run.reason).toBe('disabled_in_settings');
    expect(calls).toHaveLength(0);
  });

  it('reports a review cancelled while the sandbox is prepared as cancelled, not as a sandbox failure', async () => {
    const repo = makeRepo(baseFiles());
    const calls: Call[] = [];
    const controller = new AbortController();

    const run = await runFlowcheck(runInput(repo, calls, {
      signal: controller.signal,
      prepareSandbox: async () => { controller.abort(); throw new Error('aborted'); },
    }));

    expect(run.status).toBe('error');
    expect(run.reason).toBe('cancelled');
    expect(calls).toHaveLength(0);
  });

  it('prepares the sandbox only when flows will run, and stops with sandbox_unavailable when that fails', async () => {
    const prepared: string[] = [];
    const noMatch = makeRepo(baseFiles({ flows: { other: flowJson('other', 'Other', ['src/other/**']) } }));
    const skipped = await runFlowcheck(runInput(noMatch, [], { prepareSandbox: async () => { prepared.push('no-match'); } }));
    expect(skipped.reason).toBe('no_flows');
    expect(prepared).toEqual([]);

    rmSync(noMatch.dir, { recursive: true, force: true });
    const repo = makeRepo(baseFiles());
    const calls: Call[] = [];
    const run = await runFlowcheck(runInput(repo, calls, {
      runId: 'run-0000-0002',
      prepareSandbox: async () => { throw new Error('docker build failed'); },
    }));

    expect(run.status).toBe('error');
    expect(run.reason).toBe('sandbox_unavailable');
    expect(calls).toHaveLength(0);
  });

  it('returns error invalid_config when the base config does not parse', async () => {
    const repo = makeRepo(baseFiles({ config: '{not json' }));
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls));

    expect(run.status).toBe('error');
    expect(run.reason).toBe('invalid_config');
    expect(calls).toHaveLength(0);
  });

  it('skips with reason no_flows when no trusted flow matches the changed code', async () => {
    const repo = makeRepo(baseFiles({ flows: { checkout: flowJson('checkout', 'Checkout', ['src/checkout/**']) } }));
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls));

    expect(run.status).toBe('skipped');
    expect(run.reason).toBe('no_flows');
    expect(calls).toHaveLength(0);
  });

  it('passes with counts when every flow passes in the sandbox', async () => {
    const repo = makeRepo(
      baseFiles({
        flows: {
          checkout: flowJson('checkout', 'Checkout'),
          refund: flowJson('refund', 'Refund'),
        },
      }),
    );
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls));

    expect(run.status).toBe('passed');
    expect(run.flowCount).toBe(2);
    expect(run.passedCount).toBe(2);
    expect(run.failedCount).toBe(0);
    expect(run.trigger).toBe('pull_request');
    expect(run.finishedAt).toBeGreaterThanOrEqual(run.startedAt);
    expect(run.results?.flows.map((flow) => flow.flowId)).toEqual(['checkout', 'refund']);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toMatch(/^flowcheck-[a-z0-9-]{4,60}$/);
    expect(calls[0]?.timeoutMs).toBe(900_000);
    expect(calls[0]?.plan.appUrl).toBe('http://localhost:3000');
    expect(calls[0]?.plan.maxParallel).toBe(3);
    expect(calls[0]?.plan.maxAttempts).toBe(2);
    expect(calls[0]?.planMode).toBe(0o644);

    expect(store.loadRun('run-0000-0001')).toMatchObject({ status: 'passed', flowCount: 2, passedCount: 2 });
    expect(existsSync(join(workRoot, 'run-0000-0001'))).toBe(false);
    expect(existsSync(evidence.runDir('run-0000-0001'))).toBe(true);
  });

  it('fails the run when one flow fails', async () => {
    const repo = makeRepo(
      baseFiles({
        flows: {
          checkout: flowJson('checkout', 'Checkout'),
          refund: flowJson('refund', 'Refund'),
        },
      }),
    );
    const calls: Call[] = [];

    const run = await runFlowcheck(
      runInput(repo, calls, { sandbox: { flowStatus: (id) => (id === 'refund' ? 'failed' : 'passed') } }),
    );

    expect(run.status).toBe('failed');
    expect(run.flowCount).toBe(2);
    expect(run.passedCount).toBe(1);
    expect(run.failedCount).toBe(1);
  });

  it('returns error setup_failed when the sandbox setup fails', async () => {
    const repo = makeRepo(baseFiles());
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls, { sandbox: { setup: 'error' } }));

    expect(run.status).toBe('error');
    expect(run.reason).toBe('setup_failed');
    expect(run.results?.setup).toEqual({ status: 'error', message: 'npm ci failed' });
  });

  it('returns error timeout when the sandbox run times out', async () => {
    const repo = makeRepo(baseFiles());
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls, { sandbox: { timedOut: true, writeResults: false } }));

    expect(run.status).toBe('error');
    expect(run.reason).toBe('timeout');
  });

  it('returns error sandbox_failed when results.json is missing', async () => {
    const repo = makeRepo(baseFiles());
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls, { sandbox: { writeResults: false } }));

    expect(run.status).toBe('error');
    expect(run.reason).toBe('sandbox_failed');
  });

  it('ignores head-only flows until approved, and ignores head edits of trusted flows', async () => {
    const candidateText = flowJson('billing-pro', 'Billing pro');
    const repo = makeRepo(baseFiles(), {
      'src/billing/plan.ts': PLAN_AFTER,
      '.greptile/flows/billing-pro.json': candidateText,
      '.greptile/flows/checkout.json': flowJson('checkout', 'Hacked checkout'),
    });

    const unapprovedCalls: Call[] = [];
    const unapproved = await runFlowcheck(runInput(repo, unapprovedCalls));
    expect(unapproved.status).toBe('passed');
    expect(unapprovedCalls[0]?.plan.flows.map(({ id, title }) => ({ id, title }))).toEqual([
      { id: 'checkout', title: 'Checkout' },
    ]);

    store.approveFlow({
      owner: OWNER,
      repo: REPO,
      flowId: 'billing-pro',
      contentHash: flowHash(parseFlowText(candidateText)),
      approvedBy: 'reviewer',
      approvedAt: 1,
    });

    const approvedCalls: Call[] = [];
    const approved = await runFlowcheck(runInput(repo, approvedCalls, { runId: 'run-0000-0002' }));
    expect(approved.status).toBe('passed');
    const flows = approvedCalls[0]?.plan.flows ?? [];
    expect(flows.map((flow) => flow.id).sort()).toEqual(['billing-pro', 'checkout']);
    expect(flows.find((flow) => flow.id === 'checkout')?.title).toBe('Checkout');
  });

  it('passes the configured env through the env file and never puts the tailnet key in argv', async () => {
    process.env[TS_KEY_ENV] = TS_KEY_VALUE;
    const repo = makeRepo(
      baseFiles({ config: JSON.stringify({ ...CONFIG, tailnet: { authKeyEnv: TS_KEY_ENV } }) }),
    );
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls));

    expect(run.status).toBe('passed');
    expect(calls[0]?.envText).toContain('APP_ENV=test\n');
    expect(calls[0]?.envText).toContain(`TS_AUTHKEY=${TS_KEY_VALUE}\n`);
    expect(calls[0]?.envMode).toBe(0o600);
    expect(JSON.stringify(calls[0]?.args)).not.toContain(TS_KEY_VALUE);
    expect(JSON.stringify(run)).not.toContain(TS_KEY_VALUE);
    expect(existsSync(join(workRoot, 'run-0000-0001', 'env'))).toBe(false);
  });

  it('returns error tailnet_key_missing and never starts the sandbox when the key env var is unset', async () => {
    const repo = makeRepo(
      baseFiles({ config: JSON.stringify({ ...CONFIG, tailnet: { authKeyEnv: TS_KEY_ENV } }) }),
    );
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls));

    expect(run.status).toBe('error');
    expect(run.reason).toBe('tailnet_key_missing');
    expect(calls).toHaveLength(0);
  });

  it('asks the model to rank flows only when more match than maxFlows, and falls back to score on a bad answer', async () => {
    const repo = makeRepo(
      baseFiles({
        config: JSON.stringify({ ...CONFIG, maxFlows: 1 }),
        flows: {
          checkout: flowJson('checkout', 'Checkout'),
          refund: flowJson('refund', 'Refund'),
        },
      }),
    );

    const askGood = vi.fn(async (_prompt: string) => 'Ranking: ["refund", "checkout"]');
    const calls: Call[] = [];
    const ranked = await runFlowcheck(runInput(repo, calls, { ask: askGood }));
    expect(ranked.status).toBe('passed');
    expect(askGood).toHaveBeenCalledTimes(1);
    expect(calls[0]?.plan.flows.map((flow) => flow.id)).toEqual(['refund']);

    const askBad = vi.fn(async (_prompt: string) => 'I cannot rank these.');
    const fallbackCalls: Call[] = [];
    const fallback = await runFlowcheck(runInput(repo, fallbackCalls, { ask: askBad, runId: 'run-0000-0003' }));
    expect(fallback.status).toBe('passed');
    expect(askBad).toHaveBeenCalledTimes(1);
    expect(fallbackCalls[0]?.plan.flows.map((flow) => flow.id)).toEqual(['checkout']);
  });

  it('removes the work folder, keeps evidence, and saves the run to the store', async () => {
    const repo = makeRepo(baseFiles());
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls));

    expect(existsSync(join(workRoot, run.id))).toBe(false);
    expect(existsSync(evidence.runDir(run.id))).toBe(true);
    expect(store.loadRun(run.id)).toMatchObject({ id: run.id, status: run.status, trigger: 'pull_request' });
  });

  it('saves valid head-only flows as candidates with their content hash, and skips invalid ones', async () => {
    const candidateText = flowJson('billing-pro', 'Billing pro');
    const repo = makeRepo(baseFiles(), {
      'src/billing/plan.ts': PLAN_AFTER,
      '.greptile/flows/billing-pro.json': candidateText,
      '.greptile/flows/broken.json': '{not json',
    });
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls, { now: () => 4242 }));

    expect(run.status).toBe('passed');
    expect(store.listCandidates(OWNER, REPO)).toEqual([
      {
        flowId: 'billing-pro',
        title: 'Billing pro',
        contentHash: flowHash(parseFlowText(candidateText)),
        prNumber: 7,
        head: repo.headSha,
        seenAt: 4242,
        flow: parseFlowText(candidateText),
      },
    ]);
  });

  it('keeps the run result when saving candidates throws', async () => {
    const repo = makeRepo(baseFiles(), {
      'src/billing/plan.ts': PLAN_AFTER,
      '.greptile/flows/billing-pro.json': flowJson('billing-pro', 'Billing pro'),
    });
    vi.spyOn(store, 'saveCandidates').mockImplementation(() => {
      throw new Error('disk full');
    });
    const calls: Call[] = [];

    const run = await runFlowcheck(runInput(repo, calls));

    expect(run.status).toBe('passed');
    expect(store.loadRun(run.id)?.status).toBe('passed');
    expect(calls).toHaveLength(1);
  });
});
