import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

/**
 * Worker settings made on the dashboard's Setup page, kept in DATA_DIR.
 *
 * They are applied to `process.env` before the configuration is read, but only
 * for variables the real environment does not set: `.env` and the process
 * environment stay an override. The doctor applies the same file, so the doctor
 * and the Setup page see one configuration. Both files are written 0600.
 */

/** Every variable the Setup page may write. Anything else in the file is ignored. */
export const settingKeys = [
  'MODEL_PROVIDER', 'OLLAMA_URL', 'OLLAMA_MODEL', 'OPENAI_API_KEY', 'OPENAI_MODEL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL',
  'OPENAI_COMPATIBLE_BASE_URL', 'OPENAI_COMPATIBLE_MODEL', 'OPENAI_COMPATIBLE_API_KEY',
  'OPENCODE_API_KEY', 'OPENCODE_MODEL', 'OPENCODE_PLAN', 'OPENCODE_GO_API_KEY', 'OPENCODE_GO_MODEL',
  'GITHUB_APP_ID', 'GITHUB_INSTALLATION_ID', 'GITHUB_PRIVATE_KEY_FILE', 'GITHUB_BOT_LOGIN', 'GITHUB_WEBHOOK_SECRET',
  'GITHUB_APP_SLUG', 'GITHUB_APP_URL', 'GITHUB_APP_OWNER',
  'WORKER_TOKEN', 'CONVEX_SITE_URL', 'CONVEX_DEPLOYMENT_URL', 'CONVEX_DEPLOY_KEY',
] as const;
export type SettingKey = (typeof settingKeys)[number];

/** Never returned to the browser, not even partly. */
export const secretKeys = new Set<SettingKey>(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_COMPATIBLE_API_KEY', 'OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY', 'GITHUB_WEBHOOK_SECRET', 'WORKER_TOKEN', 'CONVEX_DEPLOY_KEY']);

export const settingsFileName = 'worker-settings.json';
export const privateKeyFileName = 'github-app.pem';

export function resolveDataDir(env: Record<string, string | undefined> = process.env, argv: string[] = process.argv) {
  return resolve(env.DATA_DIR ?? (argv.includes('--demo') ? '.data/demo' : '.data'));
}

type Stored = Partial<Record<SettingKey, string>>;

function isSettingKey(key: string): key is SettingKey {
  return (settingKeys as readonly string[]).includes(key);
}

export function readSettingsFile(path: string): Stored {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const parsed = JSON.parse(text) as { version?: number; values?: Record<string, unknown> };
  if (parsed.version !== 1 || !parsed.values || typeof parsed.values !== 'object') throw new Error(`${path} is not a settings file this worker understands`);
  const values: Stored = {};
  for (const [key, value] of Object.entries(parsed.values)) {
    if (isSettingKey(key) && typeof value === 'string' && value) values[key] = value;
  }
  if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  return values;
}

/** Writes through a 0600 temporary file and a rename, so a crash never leaves half a file. */
export function writePrivateFile(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  chmodSync(path, 0o600);
}

/**
 * One worker's settings: the file, the environment it was started with, and
 * which variables that environment already sets (those always win).
 */
export class SettingsStore {
  readonly dataDir: string;
  readonly path: string;
  readonly privateKeyPath: string;
  readonly #env: Record<string, string | undefined>;
  readonly #fromEnvironment: Set<string>;
  /** The variables this store last wrote into the environment. */
  #applied = new Set<SettingKey>();
  #values: Stored = {};
  error: string | undefined;

  constructor(env: Record<string, string | undefined> = process.env, dataDir = resolveDataDir(env)) {
    this.#env = env;
    this.dataDir = dataDir;
    this.path = join(dataDir, settingsFileName);
    this.privateKeyPath = join(dataDir, privateKeyFileName);
    this.#fromEnvironment = new Set(settingKeys.filter((key) => Boolean(env[key])));
    this.reload();
  }

  /** Re-reads the file and applies it. A damaged file is reported, never half-applied. */
  reload() {
    try {
      this.#values = readSettingsFile(this.path);
      this.error = undefined;
    } catch (error) {
      this.#values = {};
      this.error = `${this.path} could not be read (${error instanceof Error ? error.message : String(error)}); the Setup page values are ignored until it is fixed or deleted.`;
    }
    this.#apply();
  }

  /** `env` when the real environment sets it (an override), `setup` when this page did, else undefined. */
  source(key: SettingKey): 'env' | 'setup' | undefined {
    if (this.#fromEnvironment.has(key)) return 'env';
    return this.#values[key] ? 'setup' : undefined;
  }

  /** The value in force, from either source. Secrets never leave the worker through here. */
  value(key: SettingKey) {
    return this.#env[key] || undefined;
  }

  /** Merges changes (an empty string or null removes a value) and applies them. Env-set keys are refused. */
  save(changes: Partial<Record<SettingKey, string | null>>) {
    if (this.error) throw new Error(this.error);
    const next: Stored = { ...this.#values };
    for (const [key, value] of Object.entries(changes) as Array<[SettingKey, string | null | undefined]>) {
      if (!isSettingKey(key)) throw new Error(`${key} is not a setting`);
      if (this.#fromEnvironment.has(key)) throw new EnvOverrideError(key);
      if (value === undefined) continue;
      if (value === null || value === '') delete next[key];
      else next[key] = value;
    }
    writePrivateFile(this.path, JSON.stringify({ version: 1, values: next, updatedAt: new Date().toISOString() }, null, 2) + '\n');
    this.#values = next;
    this.#apply();
  }

  /** Stores the App's private key next to the settings, 0600, and points GITHUB_PRIVATE_KEY_FILE at it. */
  savePrivateKey(pem: string) {
    if (this.#fromEnvironment.has('GITHUB_PRIVATE_KEY_FILE')) throw new EnvOverrideError('GITHUB_PRIVATE_KEY_FILE');
    writePrivateFile(this.privateKeyPath, pem.endsWith('\n') ? pem : pem + '\n');
    this.save({ GITHUB_PRIVATE_KEY_FILE: this.privateKeyPath });
  }

  hasPrivateKeyFile() {
    const path = this.value('GITHUB_PRIVATE_KEY_FILE');
    return Boolean(path && existsSync(path));
  }

  #apply() {
    for (const key of this.#applied) {
      if (!this.#fromEnvironment.has(key)) delete this.#env[key];
    }
    this.#applied = new Set();
    for (const [key, value] of Object.entries(this.#values) as Array<[SettingKey, string]>) {
      if (this.#fromEnvironment.has(key)) continue;
      this.#env[key] = value;
      this.#applied.add(key);
    }
  }
}

export class EnvOverrideError extends Error {
  readonly key: SettingKey;
  constructor(key: SettingKey) {
    super(`${key} is set in the environment (.env), which overrides the Setup page. Change or remove it there.`);
    this.key = key;
  }
}
