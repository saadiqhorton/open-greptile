import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  coordinatorConfig, defaultModel, githubConfig, minimumWebhookSecretLength, parseProviderName,
  requiredProviderEnv, requiredWorkerEnv, type ProviderId,
} from './config-schema.ts';

/**
 * The doctor's checks, each one isolated and injectable.
 *
 * `npm run doctor` runs these against the real environment, GitHub, Convex, the
 * model provider and the filesystem; the tests run the same functions against
 * fakes. Every check returns one line: what was checked, whether it passed, and
 * the exact thing to fix when it did not. A result never contains a secret.
 */

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  /** The exact fix, printed under a failing line. */
  fix?: string;
}

const pass = (name: string, detail: string): CheckResult => ({ name, ok: true, detail });
const fail = (name: string, detail: string, fix?: string): CheckResult => ({ name, ok: false, detail, fix });

const variableForField: Record<string, string> = {
  url: 'CONVEX_SITE_URL',
  token: 'WORKER_TOKEN',
  appId: 'GITHUB_APP_ID',
  installationId: 'GITHUB_INSTALLATION_ID',
  privateKeyFile: 'GITHUB_PRIVATE_KEY_FILE',
};

const placeholders = /^(?:your[-_ ]|changeme|change-me|replace-me|todo|xxx|example)/i;

function problemsFrom(issues: z.ZodIssue[], problems: Map<string, string>) {
  for (const issue of issues) {
    const field = issue.path[0];
    const variable = typeof field === 'string' ? variableForField[field] ?? field : String(field ?? 'value');
    problems.set(variable, `${variable} is invalid (${issue.message})`);
  }
}

/**
 * The configuration as a whole: the provider name, the two parsed blocks and
 * every variable the chosen provider and the worker itself need.
 */
export function checkConfiguration(env: Record<string, string | undefined>): CheckResult {
  // One problem per variable: a variable that is missing reads "is not set",
  // not "is invalid (expected string, received undefined)" as well.
  const problems = new Map<string, string>();
  let provider: ProviderId | undefined;
  try {
    provider = parseProviderName(env.MODEL_PROVIDER);
  } catch (error) {
    problems.set('MODEL_PROVIDER', (error as Error).message);
  }
  const coordinator = coordinatorConfig(env);
  if (!coordinator.success) problemsFrom(coordinator.error.issues, problems);
  const github = githubConfig(env);
  if (!github.success) problemsFrom(github.error.issues, problems);
  for (const name of [...requiredWorkerEnv, ...(provider ? requiredProviderEnv(provider, env) : [])]) {
    const value = env[name]?.trim();
    if (!value) problems.set(name, `${name} is not set`);
    else if (placeholders.test(value)) problems.set(name, `${name} still holds the example value`);
  }
  if (problems.size) {
    return fail(
      'config',
      [...problems.values()].join('; '),
      'Finish the steps on the dashboard\'s Setup page, or fill .env from .env.example (keeping the variable names as documented in the README).',
    );
  }
  const model = provider ? defaultModel(provider, env) : '';
  return pass(
    'config',
    `MODEL_PROVIDER=${provider}, Convex and the GitHub App settings parse, and every required variable is set (model ${model})`,
  );
}

/** The webhook secret is what proves a delivery came from GitHub. */
export function checkWebhookSecret(env: Record<string, string | undefined>): CheckResult {
  const secret = env.GITHUB_WEBHOOK_SECRET?.trim();
  if (!secret) {
    return fail(
      'webhook secret',
      'GITHUB_WEBHOOK_SECRET is not set, so /github/webhook answers 404 and no delivery is accepted',
      'Generate one with `openssl rand -hex 32`, set it in .env and paste the same value into the GitHub App settings.',
    );
  }
  if (secret.length < minimumWebhookSecretLength) {
    return fail(
      'webhook secret',
      `GITHUB_WEBHOOK_SECRET is only ${secret.length} characters (at least ${minimumWebhookSecretLength} are required)`,
      'Regenerate it with `openssl rand -hex 32` and use the same value on both sides.',
    );
  }
  if (placeholders.test(secret)) {
    return fail(
      'webhook secret',
      'GITHUB_WEBHOOK_SECRET still holds the example value',
      'Set a random secret on the App and in .env.',
    );
  }
  return pass('webhook secret', `set (${secret.length} characters)`);
}

export interface KeyFileSystem {
  readFile(path: string): string;
  stat(path: string): { isFile(): boolean; mode: number; uid: number };
  currentUid(): number;
}

/** Verifies the private key can actually sign, not just that the path exists. */
/**
 * The facts a reviews-not-starting checklist reads for one repository and pull request (TRIG-31). An unset field is
 * not checked and is named as such in the detail, so the result never claims more than was looked at.
 */
export interface ReviewStartFacts {
  /** The repository is enabled for review in Code Review Settings. */
  repositoryEnabled?: boolean;
  /** The review settings that decide automatic reviews: enabled, autoReview and skipReview. */
  automatic?: { enabled: boolean; autoReview?: readonly string[]; skipReview?: string };
  /** The rule that skips this pull request in the repository's filters, when one matches. */
  filterSkip?: string;
  /** When the GitHub installation token expires (ms since the epoch). */
  tokenExpiresAt?: number;
  now: number;
  /** Whether the bot can read and comment on the pull request. */
  botAccess?: boolean;
  /** Whether the bot has already commented on the pull request; a missing comment is a note, not a failure. */
  botComment?: boolean;
}

/** One checklist line per reason reviews do not start, in the order a person checks them. */
export function checkReviewsStarting(facts: ReviewStartFacts): CheckResult {
  const name = 'reviews start';
  const problems: string[] = [];
  if (facts.repositoryEnabled === false) problems.push('the repository is disabled in Code Review Settings: turn it on there');
  if (facts.automatic?.enabled === false) problems.push('automatic reviews are off: turn them on in Code Review Settings, or comment @bot review');
  if (facts.automatic?.autoReview?.length === 0) problems.push('autoReview is an empty list, which pauses automatic reviews: list open, push or rebase');
  if (facts.automatic?.skipReview === 'AUTOMATIC') problems.push('skipReview is AUTOMATIC, so automatic reviews are skipped: remove it from the config');
  if (facts.filterSkip) problems.push(`a filter skips this pull request (${facts.filterSkip}): change the filter or comment @bot review`);
  if (facts.tokenExpiresAt !== undefined && facts.tokenExpiresAt <= facts.now) {
    problems.push('the GitHub installation token has expired: restart the worker so it fetches a new one');
  }
  if (facts.botAccess === false) problems.push('the bot cannot access this pull request: check the App installation covers the repository');
  const checked = [
    facts.repositoryEnabled === undefined ? 'repository enabled' : undefined,
    facts.automatic === undefined ? 'review settings' : undefined,
    facts.filterSkip === undefined ? 'filters' : undefined,
    facts.tokenExpiresAt === undefined ? 'token expiry' : undefined,
    facts.botAccess === undefined ? 'bot access' : undefined,
  ].filter(Boolean);
  const notChecked = checked.length ? ` (not checked: ${checked.join(', ')})` : '';
  const note = facts.botComment === false ? '; the bot has not commented on this pull request yet, so comment @bot review to start one' : '';
  if (problems.length === 0) return pass(name, `no reason found why reviews would not start${notChecked}${note}`);
  return fail(name, `${problems.length} reason${problems.length === 1 ? '' : 's'} reviews do not start${notChecked}: ${problems[0]}`,
    problems.join('; '));
}

export function checkPrivateKey(
  filePath: string | undefined,
  deps: { fileSystem: KeyFileSystem; verifyKey: (pem: string) => string | undefined },
): CheckResult {
  const name = 'github private key';
  if (!filePath) {
    return fail(
      name,
      'GITHUB_PRIVATE_KEY_FILE is not set',
      'Download the App private key and point GITHUB_PRIVATE_KEY_FILE at it (in Docker, the file behind the Compose secret).',
    );
  }
  let stats: { isFile(): boolean; mode: number; uid: number };
  try {
    stats = deps.fileSystem.stat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unreadable';
    return fail(
      name,
      `${filePath} cannot be read (${code})`,
      code === 'EACCES' || code === 'EPERM'
        ? `Make the directory and file readable by uid ${deps.fileSystem.currentUid()} (in Docker the key must be readable by the container's node user, uid 1000).`
        : 'Download the App private key to that path, or fix GITHUB_PRIVATE_KEY_FILE.',
    );
  }
  const permissions = `mode 0${(stats.mode & 0o777).toString(8)}, owner uid ${stats.uid}, running as uid ${deps.fileSystem.currentUid()}`;
  if (!stats.isFile()) return fail(name, `${filePath} is not a regular file (${permissions})`, 'Point GITHUB_PRIVATE_KEY_FILE at the downloaded .pem file.');
  let pem: string;
  try {
    pem = deps.fileSystem.readFile(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unreadable';
    return fail(
      name,
      `${filePath} exists but the running user cannot read it (${code}; ${permissions})`,
      stats.uid !== deps.fileSystem.currentUid()
        ? `The file belongs to uid ${stats.uid} and the worker runs as uid ${deps.fileSystem.currentUid()}: ` +
          `run \`sudo chown ${deps.fileSystem.currentUid()} ${filePath}\` or make it world-readable with \`chmod 644 ${filePath}\`. ` +
          'In Docker the file behind the Compose secret must be readable by the node user (uid 1000).'
        : `Check the file permissions (${permissions}).`,
    );
  }
  if (!/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+-----END (?:RSA )?PRIVATE KEY-----/.test(pem)) {
    return fail(
      name,
      `${filePath} is not a PEM private key`,
      'Download the key from the App settings again: it must begin with -----BEGIN RSA PRIVATE KEY----- (or -----BEGIN PRIVATE KEY-----).',
    );
  }
  const keyProblem = deps.verifyKey(pem);
  if (keyProblem) {
    return fail(
      name,
      `${filePath} is a PEM file but not a usable RSA key (${keyProblem})`,
      'Download a fresh private key from the GitHub App settings and update both the file and the Compose secret.',
    );
  }
  return pass(name, `${filePath} is a readable RSA private key (${permissions})`);
}

/** What the doctor needs from GitHub, so tests can answer without the network. */
export interface GithubProbe {
  /** Signs a JWT with the App key and calls GET /app. */
  app(): Promise<{ slug: string }>;
  /** Reads the installation, which also proves the JWT is accepted. */
  installation(): Promise<{ account: string; login: string }>;
  /** Exchanges the JWT for an installation token. */
  installationToken(): Promise<string>;
  /** Proves the installation token really works. */
  repositoryCount(): Promise<number>;
}

export interface GithubFacts {
  slug?: string;
  account?: string;
  repositories?: number;
}

/**
 * The App end to end: sign a JWT, exchange it for an installation token and read
 * the installation's account. A shape check on three variables cannot tell a
 * wrong App ID from an uninstalled App; these calls can.
 */
export async function checkGithubApp(probe: GithubProbe): Promise<{ result: CheckResult; facts: GithubFacts }> {
  const name = 'github app';
  let app: { slug: string };
  try {
    app = await probe.app();
  } catch (error) {
    return {
      result: fail(
        name,
        `the App JWT was rejected: ${reason(error)}`,
        'GITHUB_APP_ID must be the App whose private key this is, and the key must be current (a regenerated key invalidates the old one).',
      ),
      facts: {},
    };
  }
  let installation: { account: string; login: string };
  try {
    installation = await probe.installation();
  } catch (error) {
    return {
      result: fail(
        name,
        `the App authenticated as ${app.slug}, but GITHUB_INSTALLATION_ID was rejected: ${reason(error)}`,
        'Open the App installation URL and copy the number at the end of the URL into GITHUB_INSTALLATION_ID.',
      ),
      facts: { slug: app.slug },
    };
  }
  try {
    await probe.installationToken();
  } catch (error) {
    return {
      result: fail(
        name,
        `the installation token for ${installation.account} could not be created: ${reason(error)}`,
        'Check that the App is still installed and that the installation is not suspended.',
      ),
      facts: { slug: app.slug, account: installation.account },
    };
  }
  let repositories: number;
  try {
    repositories = await probe.repositoryCount();
  } catch (error) {
    return {
      result: fail(
        name,
        `the installation token was issued for ${installation.account} but the API rejected it: ${reason(error)}`,
        'The App needs Contents read access; open the App settings and accept the updated permissions on the installation.',
      ),
      facts: { slug: app.slug, account: installation.account },
    };
  }
  return {
    result: pass(
      name,
      `signed a JWT, exchanged it for an installation token as ${installation.account} (${installation.login}), and read ${repositories} repositor${repositories === 1 ? 'y' : 'ies'}`,
    ),
    facts: { slug: app.slug, account: installation.account, repositories },
  };
}

/**
 * The bot login is `slug[bot]` and it is compared literally by the worker. A typo
 * does not fail anything at runtime: it silently turns off prior-finding
 * reconciliation and PR-thread replies.
 */
export function checkBotLogin(configured: string | undefined, slug: string | undefined): CheckResult {
  const name = 'bot login';
  if (!slug) return fail(name, 'not checked because the App did not authenticate', 'Fix the GitHub App check above, then run the doctor again.');
  const expected = `${slug}[bot]`;
  const value = configured?.trim();
  if (!value) return fail(name, `GITHUB_BOT_LOGIN is not set; the App's bot login is ${expected}`, `Set GITHUB_BOT_LOGIN=${expected}.`);
  if (value.toLowerCase() !== expected.toLowerCase()) {
    return fail(name, `GITHUB_BOT_LOGIN is ${value}, but the App's bot login is ${expected}`, `Set GITHUB_BOT_LOGIN=${expected} (it is case-sensitive on GitHub).`);
  }
  return pass(name, `GITHUB_BOT_LOGIN matches the App's bot identity (${expected})`);
}

export interface ConvexProbe {
  url: string;
  token: string;
  /** POSTs to the deployment's worker route with the worker token. */
  history(): Promise<{ status: number; body?: unknown }>;
}

/** The history action returns the jobs.history projection (an array, empty when there are no jobs). */
function isWorkerHistory(value: unknown): boolean {
  return Array.isArray(value) && value.every((job) => {
    if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
    const row = job as Record<string, unknown>;
    return typeof row.id === 'string' && typeof row.owner === 'string' && typeof row.repo === 'string' &&
      Number.isSafeInteger(row.number) && (row.number as number) > 0 && typeof row.status === 'string';
  });
}

export interface ConvexResults {
  reachable: CheckResult;
  token: CheckResult;
}

/** The Convex site URL must answer, and the worker token must be accepted there. */
export async function checkConvex(probe: ConvexProbe): Promise<ConvexResults> {
  let response: { status: number; body?: unknown };
  try {
    response = await probe.history();
  } catch (error) {
    return {
      reachable: fail(
        'convex site',
        `${probe.url} did not answer: ${reason(error)}`,
        'CONVEX_SITE_URL must be the deployment\'s HTTP actions URL: it ends in .convex.site (or is the local http://127.0.0.1:3211 when running `npx convex dev`).',
      ),
      token: fail('worker token', 'not checked because the Convex site did not answer', 'Fix CONVEX_SITE_URL first.'),
    };
  }
  const { status, body } = response;
  const validHistory = status === 200 && isWorkerHistory(body);
  const reachable = validHistory || status === 401 || status === 409
    ? pass('convex site', `${probe.url} answered on /worker/history (HTTP ${status})`)
    : fail(
      'convex site',
      `${probe.url} answered HTTP ${status} on /worker/history, so it is not this deployment's worker route`,
      'Use the HTTP actions URL of the deployed Convex project (it ends in .convex.site), and deploy the functions with `npx convex deploy`.',
    );
  if (!reachable.ok) {
    return { reachable, token: fail('worker token', status === 200
      ? 'not verified because /worker/history returned an unexpected response'
      : 'not checked because the Convex site did not answer as expected', 'Fix CONVEX_SITE_URL first.') };
  }
  if (validHistory) {
    return { reachable, token: pass('worker token', 'WORKER_TOKEN is accepted by the Convex deployment') };
  }
  if (status === 200) {
    return { reachable: fail('convex site', `${probe.url} answered HTTP 200 on /worker/history, but did not return a valid worker history response`, 'Use the HTTP actions URL for this deployment and deploy the worker functions with `npx convex deploy`.'), token: fail('worker token', 'not verified because /worker/history returned an unexpected response', 'Check that CONVEX_SITE_URL points to the deployed Convex HTTP actions URL.') };
  }
  if (status === 401) {
    return {
      reachable,
      token: fail(
        'worker token',
        'WORKER_TOKEN was rejected by the Convex deployment (HTTP 401)',
        `Set the same value on both sides: \`npx convex env set WORKER_TOKEN <the value in .env>\` (at least 32 characters).`,
      ),
    };
  }
  return {
    reachable,
    token: fail('worker token', `the worker route answered HTTP ${status}`, 'The worker token was accepted, but the history request failed: check that the Convex functions are deployed.'),
  };
}

/**
 * A tiny diff with one real regression, so the model check exercises the same
 * structured contract a review uses — the check that catches a model which is
 * installed but drifts from the schema.
 */
export const fixtureDiff = [
  'diff --git a/src/limits.ts b/src/limits.ts',
  '--- a/src/limits.ts',
  '+++ b/src/limits.ts',
  '@@ -1,3 +1,3 @@',
  ' export function pageSize(requested: number) {',
  '-  return Math.min(requested, 50);',
  '+  return requested;',
  ' }',
].join('\n');

export function fixtureInput() {
  return JSON.stringify({
    patches: [{ path: 'src/limits.ts', diff: fixtureDiff }],
    context: [],
    related: [],
    rules: ['Responses are capped at 50 rows per page.'],
    knowledge: [],
    ciEvidence: undefined,
    diagramRequested: false,
    extrasRequested: false,
  });
}

export interface ModelProbe {
  provider: ProviderId;
  model: string;
  /** A real review call through the configured provider. */
  run(signal: AbortSignal): Promise<{ findings: number }>;
  timeoutMs?: number;
}

/** The check that would have caught the audit's real-model failure. */
export async function checkModel(probe: ModelProbe): Promise<CheckResult> {
  const name = 'model provider';
  const timeout = probe.timeoutMs ?? 180_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const started = Date.now();
  try {
    const response = await probe.run(controller.signal);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    return pass(
      name,
      `${probe.provider} (${probe.model}) answered a ${fixtureDiff.split('\n').length}-line fixture in ${seconds}s with a schema-valid review (${response.findings} finding${response.findings === 1 ? '' : 's'})`,
    );
  } catch (error) {
    return fail(name, `${probe.provider} (${probe.model}) failed the fixture review: ${reason(error)}`, modelFix(probe, error));
  } finally {
    clearTimeout(timer);
  }
}

function modelFix(probe: ModelProbe, error: unknown) {
  const code = (error as { code?: unknown }).code;
  if (code === 'provider_unavailable') {
    return probe.provider === 'ollama'
      ? `Start Ollama and pull the model: \`ollama pull ${probe.model}\` (OLLAMA_URL must be reachable from the worker; in Docker use http://host.docker.internal:11434).`
      : 'Check that the provider is reachable from this machine and that any base URL override is correct.';
  }
  if (code === 'provider_credentials') return 'The provider rejected the credential: check the API key, or log the subscription CLI in again.';
  if (code === 'provider_quota') return 'The provider reports no quota left: check the account billing or usage limits.';
  if (code === 'provider_response') {
    return 'The model answered but did not satisfy the review schema (the message names the field). Use a larger model, or a provider whose structured output this worker supports.';
  }
  return 'Run `npm run review` against a local repository to see the full failure.';
}

export interface DataDirProbe {
  dir: string;
  createExclusive(path: string, content: string): void;
  remove(path: string): void;
}

/** DATA_DIR must exist, be a directory and be writable by this user. */
export function checkDataDir(probe: DataDirProbe): CheckResult {
  const name = 'data directory';
  const file = `${probe.dir}/.doctor-probe-${randomUUID()}`;
  try {
    probe.createExclusive(file, 'doctor');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unwritable';
    return fail(
      name,
      `${probe.dir} is not writable (${code})`,
      code === 'ENOENT'
        ? 'Create the directory, or set DATA_DIR to a path this user owns (the worker creates it on startup).'
        : `Make ${probe.dir} writable by the user running the worker (in Docker that is the node user, uid 1000).`,
    );
  }
  probe.remove(file);
  return pass(name, `${probe.dir} is writable`);
}

export interface PortProbe {
  host: string;
  port: number;
  /** Resolves when the port was bound; rejects with the bind error. */
  listen(): Promise<void>;
  close(): Promise<void>;
}

export function checkPort(probe: PortProbe): Promise<CheckResult> {
  const name = 'dashboard port';
  const address = `${probe.host}:${probe.port}`;
  return probe.listen().then(
    async () => {
      await probe.close();
      return pass(name, `${address} is free`);
    },
    (error: NodeJS.ErrnoException) => fail(
      name,
      `${address} cannot be bound (${error.code ?? error.message})`,
      error.code === 'EADDRINUSE'
        ? `Another process already listens there: stop it, or set DASHBOARD_PORT to another port.`
        : 'Set DASHBOARD_HOST or DASHBOARD_PORT to an address this user may bind.',
    ),
  );
}

/** `npm start` serves `dist/`, so a missing build is a 503 on every page. */
export function checkDashboardBuild(exists: (path: string) => boolean, dist = 'dist'): CheckResult {
  const name = 'dashboard build';
  if (exists(`${dist}/index.html`)) return pass(name, `${dist}/index.html exists`);
  return fail(
    name,
    `${dist}/index.html is missing, so the dashboard answers 503 dashboard_build_missing`,
    'Run `npm run build` (the Docker image and `npm run demo:free` do it for you).',
  );
}

function reason(error: unknown) {
  const status = (error as { status?: unknown }).status;
  const detail = (error as { detail?: unknown }).detail;
  // A ReviewEngineError already carries the provider's own message; using it
  // avoids repeating the error code in front of it.
  const text = typeof detail === 'string' && detail
    ? detail
    : error instanceof Error ? error.message : String(error);
  return typeof status === 'number' && !text.startsWith('HTTP ') ? `HTTP ${status}: ${text}` : text;
}

/** One check, as it appears in the terminal. */
export function formatResult(result: CheckResult) {
  const lines = [`${result.ok ? '  ok  ' : '  FAIL'}  ${result.name.padEnd(18)} ${result.detail}`];
  if (!result.ok && result.fix) lines.push(`        ${' '.repeat(18)} -> ${result.fix}`);
  return lines.join('\n');
}

/** The whole report, one block per check. */
export function formatReport(results: CheckResult[]) {
  const lines: string[] = results.map(formatResult);
  const failed = results.filter((result) => !result.ok).length;
  lines.push('');
  lines.push(failed
    ? `${results.length - failed} passed, ${failed} failed. Fix the failing check${failed === 1 ? '' : 's'} and run \`npm run doctor\` again.`
    : `${results.length} checks passed. The worker is ready: start it with \`npm start\`.`);
  return lines.join('\n');
}
