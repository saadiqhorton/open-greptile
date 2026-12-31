import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CliCommand, CliContext } from './context.ts';
import { normalizeBaseUrl, trustedDeploymentUrls } from './auth.ts';

/** Local CLI keys, in the order `settings list` prints them. */
export type SettingKey =
  | 'apiBaseUrl'
  | 'webBaseUrl'
  | 'color'
  | 'telemetry'
  | 'review.context'
  | 'review.width'
  | 'review.layout'
  | 'review.output';

export type SettingValue = string | number | boolean;

/** Saved values only; a key absent here is unset. */
export type SavedSettings = Partial<Record<SettingKey, SettingValue>>;

export const settingsFileName = 'settings.json';

interface SettingSpec {
  /** Parses one raw string (from the command line or the saved file) into the typed value. Throws with a reason when invalid. */
  parse: (raw: string) => SettingValue;
  /** Applied when nothing is saved. Keys without a default are unset until saved. */
  defaultValue?: SettingValue;
}

const settingKeys: SettingKey[] = [
  'apiBaseUrl', 'webBaseUrl', 'color', 'telemetry', 'review.context', 'review.width', 'review.layout', 'review.output',
];

const specs: Record<SettingKey, SettingSpec> = {
  apiBaseUrl: { parse: deploymentOrigin },
  webBaseUrl: { parse: deploymentOrigin },
  color: { parse: booleanValue },
  telemetry: { parse: booleanValue },
  'review.context': { parse: integerBetween(0, 60), defaultValue: 15 },
  'review.width': { parse: integerBetween(40, 240) },
  'review.layout': { parse: choice('comments', 'diff'), defaultValue: 'comments' },
  'review.output': { parse: choice('auto', 'text', 'json') },
};

function originUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('must be an absolute http or https URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('must use http or https');
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('must be an origin with no path, query or fragment');
  return url.origin;
}

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

/** An origin sign-in will accept: https, or http only on loopback (the rule normalizeBaseUrl in cli/auth.ts applies). */
function deploymentOrigin(raw: string): string {
  const origin = originUrl(raw);
  const { protocol, hostname } = new URL(origin);
  if (protocol === 'http:' && !loopbackHosts.has(hostname)) {
    throw new Error('must be https, or http on localhost, 127.0.0.1 or [::1]');
  }
  return origin;
}

function booleanValue(raw: string): boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error('must be true or false');
}

function integerBetween(min: number, max: number) {
  return (raw: string): number => {
    if (!/^\d+$/.test(raw)) throw new Error(`must be a whole number from ${min} to ${max}`);
    const value = Number(raw);
    if (value < min || value > max) throw new Error(`must be from ${min} to ${max}`);
    return value;
  };
}

function choice(...options: string[]) {
  return (raw: string): string => {
    if (!options.includes(raw)) throw new Error(`must be one of ${options.join(', ')}`);
    return raw;
  };
}

function isSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(specs, key);
}

/** Reads the saved values from `<configDir>/settings.json`. A missing file means nothing is saved. Unknown keys are ignored; a malformed or invalid saved value throws. */
export function readSettings(configDir: string): SavedSettings {
  const path = join(configDir, settingsFileName);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return {};
  }
  // POSIX only: tighten a file someone loosened by hand, since it names the deployment the CLI trusts. Windows relies on NTFS permissions.
  if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  const raw: unknown = JSON.parse(text);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${path} must hold a JSON object`);
  const saved: SavedSettings = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isSettingKey(key)) continue;
    try {
      saved[key] = specs[key].parse(String(value));
    } catch (error) {
      throw new Error(`${path}: ${key} ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return saved;
}

/** Writes through a temporary file and a rename so a crash never leaves a half-written file. */
function saveSettings(configDir: string, saved: SavedSettings): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const ordered: SavedSettings = {};
  for (const key of settingKeys) {
    const value = saved[key];
    if (value !== undefined) ordered[key] = value;
  }
  const path = join(configDir, settingsFileName);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(ordered, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

interface SettingView {
  value: SettingValue | null;
  source: 'env' | 'setup' | undefined;
}

/** Keys an environment variable can supply. The variable wins over the saved value, as in auth.ts. */
const envOverrides: Partial<Record<SettingKey, { variable: string; parse: (raw: string) => SettingValue | undefined }>> = {
  apiBaseUrl: { variable: 'OPENGREPTILE_API_BASE_URL', parse: normalizeBaseUrl },
};

/** Reports the value the CLI actually uses. An apiBaseUrl override counts only when settings.json or credentials.json trusts it (auth.ts chooseDeployment). */
function viewOf(key: SettingKey, saved: SavedSettings, env: NodeJS.ProcessEnv, configDir: string): SettingView {
  const override = envOverrides[key];
  const raw = env[override?.variable ?? '']?.trim();
  const fromEnv = override && raw ? override.parse(raw) : undefined;
  if (fromEnv !== undefined) {
    const trusted: readonly SettingValue[] = key === 'apiBaseUrl' ? trustedDeploymentUrls(configDir) : [fromEnv];
    if (trusted.includes(fromEnv)) return { value: fromEnv, source: 'env' };
  }
  const value = saved[key];
  if (value !== undefined) return { value, source: 'setup' };
  return { value: specs[key].defaultValue ?? null, source: undefined };
}

const usageLine = 'usage: opengreptile settings list [--json] | get <KEY> [--json] | set <KEY> <VALUE> [--json] | unset <KEY> [--json]';

function usage(context: CliContext, message: string): number {
  context.stderr(`${message}\n${usageLine}\n`);
  return 2;
}

function resolveKey(raw: string | undefined, context: CliContext): SettingKey | undefined {
  if (raw === undefined) {
    usage(context, 'missing setting key');
    return undefined;
  }
  if (!isSettingKey(raw)) {
    usage(context, `unknown setting ${raw}; known keys: ${settingKeys.join(', ')}`);
    return undefined;
  }
  return raw;
}

/** `opengreptile settings list|get|set|unset [--json]` over the local keys. With --json each key prints `{ value, source }`. */
export const settingsCommand: CliCommand = async (argv, context) => {
  const json = argv.includes('--json');
  const args = argv.filter((arg) => arg !== '--json');
  const unknownOption = args.find((arg) => arg.startsWith('-'));
  if (unknownOption !== undefined) return usage(context, `unknown option ${unknownOption}`);
  const [verb, ...operands] = args;

  try {
    switch (verb) {
      case 'list': {
        if (operands.length > 0) return usage(context, 'settings list takes no operands');
        const saved = readSettings(context.configDir);
        if (json) {
          const all = Object.fromEntries(settingKeys.map((key) => [key, viewOf(key, saved, context.env, context.configDir)]));
          context.stdout(`${JSON.stringify(all)}\n`);
        } else {
          for (const key of settingKeys) {
            const view = viewOf(key, saved, context.env, context.configDir);
            context.stdout(`${key} = ${view.value === null ? '(unset)' : String(view.value)}\n`);
          }
        }
        return 0;
      }
      case 'get': {
        if (operands.length !== 1) return usage(context, 'settings get takes exactly one key');
        const key = resolveKey(operands[0], context);
        if (key === undefined) return 2;
        const view = viewOf(key, readSettings(context.configDir), context.env, context.configDir);
        if (json) {
          context.stdout(`${JSON.stringify(view)}\n`);
        } else {
          context.stdout(`${view.value === null ? '(unset)' : String(view.value)}\n`);
        }
        return 0;
      }
      case 'set': {
        if (operands.length !== 2) return usage(context, 'settings set takes a key and a value');
        const key = resolveKey(operands[0], context);
        if (key === undefined) return 2;
        let value: SettingValue;
        try {
          value = specs[key].parse(operands[1]);
        } catch (error) {
          return usage(context, `invalid value for ${key}: ${error instanceof Error ? error.message : String(error)}`);
        }
        const saved = readSettings(context.configDir);
        saved[key] = value;
        saveSettings(context.configDir, saved);
        if (json) context.stdout(`${JSON.stringify(viewOf(key, saved, context.env, context.configDir))}\n`);
        return 0;
      }
      case 'unset': {
        if (operands.length !== 1) return usage(context, 'settings unset takes exactly one key');
        const key = resolveKey(operands[0], context);
        if (key === undefined) return 2;
        const saved = readSettings(context.configDir);
        delete saved[key];
        saveSettings(context.configDir, saved);
        if (json) context.stdout(`${JSON.stringify(viewOf(key, saved, context.env, context.configDir))}\n`);
        return 0;
      }
      case 'path': {
        if (operands.length > 0) return usage(context, 'settings path takes no operands');
        context.stdout(`${join(context.configDir, settingsFileName)}\n`);
        return 0;
      }
      default:
        return usage(context, verb === undefined ? 'missing settings subcommand' : `unknown settings subcommand ${verb}`);
    }
  } catch (error) {
    context.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
};
