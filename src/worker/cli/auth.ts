import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import type { CliCommand, CliContext } from './context.ts';

/*
 * Local sign-in for the self-hosted CLI.
 *
 * Files under the config directory:
 * - settings.json: `apiBaseUrl` (owned by the settings command). A deployment named here is trusted.
 * - credentials.json (mode 0600): `{ "apiKey": string, "apiBaseUrl": string }`, written by `login`.
 *   The deployment recorded here is trusted too, and the key is only ever sent to that deployment.
 *
 * Browser sign-in is not implemented; `login` needs an API key from a flag or OPENGREPTILE_API_KEY.
 */

const settingsFile = 'settings.json';
const credentialsFile = 'credentials.json';
const whoamiTimeoutMs = 15_000;

const loginUsage = 'Usage: opengreptile login --api-key <key> [--api-base-url <url>]';
const logoutUsage = 'Usage: opengreptile logout';
const whoamiUsage = 'Usage: opengreptile whoami';

const settingsSchema = z.object({ apiBaseUrl: z.string().optional() });
const storedCredentialsSchema = z.object({ apiKey: z.string().min(1), apiBaseUrl: z.string().min(1) });
const whoamiSchema = z.object({
  id: z.string(),
  email: z.string().nullable(),
  name: z.string(),
  organizations: z.array(z.object({ id: z.string(), name: z.string(), role: z.string() })),
});
type WhoamiBody = z.infer<typeof whoamiSchema>;

export interface ResolvedCredentials {
  apiKey: string;
  /** Normalized deployment URL with no trailing slash. */
  apiBaseUrl: string;
  /** `env` when OPENGREPTILE_API_KEY supplied the key, otherwise `stored` from credentials.json. */
  source: 'env' | 'stored';
}

type Failure = { ok: false; message: string };
export type Outcome<T> = { ok: true; value: T } | Failure;

function ok<T>(value: T): Outcome<T> {
  return { ok: true, value };
}

function fail(message: string): Failure {
  return { ok: false, message };
}

interface SavedState {
  settingsBaseUrl?: string;
  stored?: { apiKey: string; apiBaseUrl: string };
}

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Accepts https URLs, or http for loopback only. Returns the URL without a trailing slash, or undefined when unacceptable. */
export function normalizeBaseUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.search || url.hash) return undefined;
  const httpsOk = url.protocol === 'https:';
  const loopbackHttpOk = url.protocol === 'http:' && loopbackHosts.has(url.hostname);
  if (!httpsOk && !loopbackHttpOk) return undefined;
  return url.toString().replace(/\/+$/, '');
}

const insecureBaseUrlMessage = 'The deployment URL must be https (http is allowed only for localhost).';

/** Credentials never go over a connection whose certificate is unchecked. */
function transportProblem(env: NodeJS.ProcessEnv): string | undefined {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    return 'Refusing to send credentials: NODE_TLS_REJECT_UNAUTHORIZED=0 disables TLS certificate checks. Unset it and try again.';
  }
  return undefined;
}

/** Reads a JSON file. Missing files yield `undefined`; messages never include file contents, since credentials are in there. */
async function readJsonFile(path: string, label: string): Promise<Outcome<unknown>> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return ok(undefined);
    return fail(`Could not read ${label}.`);
  }
  try {
    return ok(JSON.parse(text));
  } catch {
    return fail(`${label} is not valid JSON. Fix or remove it.`);
  }
}

async function loadSavedState(configDir: string): Promise<Outcome<SavedState>> {
  const settingsRaw = await readJsonFile(join(configDir, settingsFile), settingsFile);
  if (!settingsRaw.ok) return settingsRaw;
  let settingsBaseUrl: string | undefined;
  if (settingsRaw.value !== undefined) {
    const parsed = settingsSchema.safeParse(settingsRaw.value);
    if (!parsed.success) return fail(`${settingsFile} is malformed.`);
    if (parsed.data.apiBaseUrl !== undefined) {
      settingsBaseUrl = normalizeBaseUrl(parsed.data.apiBaseUrl);
      if (!settingsBaseUrl) return fail(`${settingsFile} apiBaseUrl is not a valid deployment URL. ${insecureBaseUrlMessage}`);
    }
  }

  const credentialsRaw = await readJsonFile(join(configDir, credentialsFile), credentialsFile);
  if (!credentialsRaw.ok) return credentialsRaw;
  let stored: SavedState['stored'];
  if (credentialsRaw.value !== undefined) {
    const parsed = storedCredentialsSchema.safeParse(credentialsRaw.value);
    const storedBaseUrl = parsed.success ? normalizeBaseUrl(parsed.data.apiBaseUrl) : undefined;
    if (!parsed.success || !storedBaseUrl) return fail(`${credentialsFile} is malformed. Run "opengreptile login" again.`);
    stored = { apiKey: parsed.data.apiKey, apiBaseUrl: storedBaseUrl };
  }

  return ok({ settingsBaseUrl, stored });
}

/**
 * Deployments that saved settings.json or credentials.json already trust, read without throwing.
 * Same sources as loadSavedState and chooseDeployment; a file that cannot be read adds no trust.
 */
export function trustedDeploymentUrls(configDir: string): string[] {
  const trusted: string[] = [];
  for (const file of [settingsFile, credentialsFile]) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(configDir, file), 'utf8'));
    } catch {
      continue;
    }
    if (typeof raw === 'object' && raw !== null && 'apiBaseUrl' in raw && typeof raw.apiBaseUrl === 'string') {
      const url = normalizeBaseUrl(raw.apiBaseUrl);
      if (url) trusted.push(url);
    }
  }
  return trusted;
}

/**
 * The deployment to use. An OPENGREPTILE_API_BASE_URL override only counts when it names a deployment
 * already trusted through settings.json or the stored credentials; the variable alone cannot add trust.
 */
function chooseDeployment(env: NodeJS.ProcessEnv, saved: SavedState): Outcome<string | undefined> {
  const override = env.OPENGREPTILE_API_BASE_URL?.trim();
  if (override) {
    const normalized = normalizeBaseUrl(override);
    if (!normalized) return fail(`OPENGREPTILE_API_BASE_URL is not a valid deployment URL. ${insecureBaseUrlMessage}`);
    const trusted = [saved.settingsBaseUrl, saved.stored?.apiBaseUrl];
    if (!trusted.includes(normalized)) {
      return fail(
        `OPENGREPTILE_API_BASE_URL names a deployment this CLI does not trust. Sign in once with "opengreptile login --api-base-url ${normalized} --api-key <key>" to trust it.`,
      );
    }
    return ok(normalized);
  }
  return ok(saved.settingsBaseUrl ?? saved.stored?.apiBaseUrl);
}

/**
 * Finds the key and deployment to authenticate with. OPENGREPTILE_API_KEY overrides stored credentials.
 * Stored credentials are used only with the deployment they were issued by.
 */
export async function resolveCredentials(context: CliContext): Promise<Outcome<ResolvedCredentials>> {
  const transport = transportProblem(context.env);
  if (transport) return fail(transport);

  const saved = await loadSavedState(context.configDir);
  if (!saved.ok) return saved;

  const deployment = chooseDeployment(context.env, saved.value);
  if (!deployment.ok) return deployment;
  const apiBaseUrl = deployment.value;
  const noDeployment = 'No deployment is configured. Run "opengreptile login --api-base-url <url> --api-key <key>".';

  const envKey = context.env.OPENGREPTILE_API_KEY?.trim();
  if (envKey) {
    if (!apiBaseUrl) return fail(noDeployment);
    return ok({ apiKey: envKey, apiBaseUrl, source: 'env' });
  }

  const stored = saved.value.stored;
  if (!stored) return fail('Not signed in. Run "opengreptile login --api-key <key>" or set OPENGREPTILE_API_KEY.');
  if (apiBaseUrl !== undefined && apiBaseUrl !== stored.apiBaseUrl) {
    return fail(`Stored credentials belong to ${stored.apiBaseUrl}, not ${apiBaseUrl}. Sign in to ${apiBaseUrl} again.`);
  }
  return ok({ apiKey: stored.apiKey, apiBaseUrl: stored.apiBaseUrl, source: 'stored' });
}

/** Asks the deployment who the key belongs to. Never echoes the key in any message. */
async function fetchWhoami(context: CliContext, apiBaseUrl: string, apiKey: string): Promise<Outcome<WhoamiBody>> {
  let response: Response;
  try {
    response = await context.fetch(`${apiBaseUrl}/v1/whoami`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(whoamiTimeoutMs),
    });
  } catch {
    return fail(`Could not reach ${apiBaseUrl}.`);
  }
  if (response.status === 401) return fail('API key invalid or revoked.');
  if (!response.ok) return fail(`${apiBaseUrl} rejected the sign-in check (HTTP ${response.status}).`);

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    return fail(`${apiBaseUrl} returned an unexpected whoami response.`);
  }
  const parsed = whoamiSchema.safeParse(json);
  if (!parsed.success) return fail(`${apiBaseUrl} returned an unexpected whoami response.`);
  return ok(parsed.data);
}

export const loginCommand: CliCommand = async (argv, context) => {
  // A bare --api-key (no value, or followed by another flag) takes the key from stdin.
  const bareKey = argv.findIndex((arg, i) => arg === '--api-key' && (i + 1 === argv.length || argv[i + 1]!.startsWith('--')));
  const keyFromStdin = bareKey !== -1;
  let values: { 'api-key'?: string; 'api-base-url'?: string };
  try {
    values = parseArgs({
      args: keyFromStdin ? argv.filter((_, i) => i !== bareKey) : argv,
      options: { 'api-key': { type: 'string' }, 'api-base-url': { type: 'string' } },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch {
    context.stderr(`${loginUsage}\n`);
    return 2;
  }

  // At a terminal the key is asked for when no flag, env var or stdin pipe supplies it (CLI-10). Piped stdin is read as before.
  const ask = context.stdinIsTTY === true ? context.ask : undefined;
  // A blank or whitespace-only OPENGREPTILE_API_KEY counts as not supplied, so the terminal prompt still runs.
  const envKey = context.env.OPENGREPTILE_API_KEY?.trim() || undefined;
  const flagOrEnvKey = values['api-key'] ?? envKey;
  let rawKey: string | undefined;
  if (keyFromStdin) {
    rawKey = ask ? await ask('API key: ') : context.readStdin ? (await context.readStdin()).split(/\r?\n/)[0] : undefined;
  } else if (flagOrEnvKey === undefined && ask) {
    rawKey = await ask('API key: ');
  } else {
    rawKey = flagOrEnvKey;
  }
  const apiKey = rawKey?.trim();
  if (!apiKey) {
    context.stderr(`Provide the key with --api-key <key>, pipe it to --api-key, or set OPENGREPTILE_API_KEY. Browser sign-in is not available.\n${loginUsage}\n`);
    return 2;
  }

  const transport = transportProblem(context.env);
  if (transport) {
    context.stderr(`${transport}\n`);
    return 1;
  }

  let apiBaseUrl: string | undefined;
  if (values['api-base-url'] !== undefined) {
    // An explicit flag is the user's decision to trust this deployment.
    apiBaseUrl = normalizeBaseUrl(values['api-base-url']);
    if (!apiBaseUrl) {
      context.stderr(`--api-base-url is not a valid deployment URL. ${insecureBaseUrlMessage}\n`);
      return 2;
    }
  } else {
    const saved = await loadSavedState(context.configDir);
    if (!saved.ok) {
      context.stderr(`${saved.message}\n`);
      return 1;
    }
    const deployment = chooseDeployment(context.env, saved.value);
    if (!deployment.ok) {
      context.stderr(`${deployment.message}\n`);
      return 1;
    }
    apiBaseUrl = deployment.value;
  }
  if (!apiBaseUrl) {
    context.stderr(`No deployment is configured. Pass --api-base-url <url>.\n${loginUsage}\n`);
    return 2;
  }

  const check = await fetchWhoami(context, apiBaseUrl, apiKey);
  if (!check.ok) {
    context.stderr(`${check.message}\n`);
    return 1;
  }

  const path = join(context.configDir, credentialsFile);
  try {
    await mkdir(context.configDir, { recursive: true, mode: 0o700 });
    await writeFile(path, `${JSON.stringify({ apiKey, apiBaseUrl }, null, 2)}\n`, { mode: 0o600 });
    // writeFile leaves an existing file's mode alone, so tighten it explicitly.
    await chmod(path, 0o600);
  } catch {
    context.stderr(`Could not save credentials to ${path}.\n`);
    return 1;
  }

  context.stdout(`Signed in as ${check.value.name} on ${apiBaseUrl}.\n`);
  return 0;
};

export const logoutCommand: CliCommand = async (argv, context) => {
  if (argv.length > 0) {
    context.stderr(`${logoutUsage}\n`);
    return 2;
  }
  try {
    await rm(join(context.configDir, credentialsFile), { force: true });
  } catch {
    context.stderr('Could not remove stored credentials.\n');
    return 1;
  }
  context.stdout('Removed stored credentials.\n');
  if (context.env.OPENGREPTILE_API_KEY?.trim()) {
    context.stdout('OPENGREPTILE_API_KEY is still set in this environment; unset it to sign out fully.\n');
  }
  return 0;
};

export const whoamiCommand: CliCommand = async (argv, context) => {
  if (argv.length > 0) {
    context.stderr(`${whoamiUsage}\n`);
    return 2;
  }
  const resolved = await resolveCredentials(context);
  if (!resolved.ok) {
    context.stderr(`${resolved.message}\n`);
    return 1;
  }
  const { apiKey, apiBaseUrl, source } = resolved.value;
  const check = await fetchWhoami(context, apiBaseUrl, apiKey);
  if (!check.ok) {
    context.stderr(`${check.message}\n`);
    return 1;
  }

  const who = check.value;
  const via = source === 'env' ? ' (via OPENGREPTILE_API_KEY)' : '';
  const account = who.email ? `${who.name} <${who.email}>` : who.name;
  const lines = [`Signed in as ${account}${via}`, `Deployment: ${apiBaseUrl}`];
  if (who.organizations.length === 0) lines.push('Organizations: none');
  for (const org of who.organizations) lines.push(`Organization: ${org.name} (${org.role})`);
  context.stdout(`${lines.join('\n')}\n`);
  return 0;
};
