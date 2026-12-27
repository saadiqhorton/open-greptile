import type { DatabaseSync } from 'node:sqlite';
import type { AuthorPreference } from './run-decision.ts';
import { runSettingsSchema } from './run-settings.ts';
import type { RunSettingsOverrides } from './types.ts';

export type SettingsErrorCode = 'invalid_scope' | 'invalid_settings' | 'invalid_login' | 'invalid_preference';

export class SettingsStoreError extends Error {
  readonly code: SettingsErrorCode;
  readonly field: string | undefined;

  constructor(code: SettingsErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'SettingsStoreError';
    this.code = code;
    this.field = field;
  }
}

export interface AuthorPreferenceEntry {
  login: string;
  value: 'off';
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const SCOPE_PARTS = /^([^/]+)\/([^/]+)$/;

/**
 * Run settings saved on the dashboard, per organization ('*') and per repository, plus the
 * authors who opted out of automatic runs. Scopes and logins compare without case. Worker-only data.
 */
export class SettingsStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS flowcheck_settings (
        scope TEXT PRIMARY KEY COLLATE NOCASE, overrides_json TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS flowcheck_author_preferences (
        login TEXT PRIMARY KEY COLLATE NOCASE
      );
    `);
  }

  /** The overrides saved for a scope, or {} when none are saved (the scope then inherits everything). */
  getOverrides(scope: string): RunSettingsOverrides {
    const row = this.#db
      .prepare('SELECT overrides_json FROM flowcheck_settings WHERE scope = ?')
      .get(checkScope(scope)) as { overrides_json: string } | undefined;
    return row ? (JSON.parse(row.overrides_json) as RunSettingsOverrides) : {};
  }

  /** Saves the overrides after validation. Saving {} removes the scope's own overrides. Returns what was stored. */
  saveOverrides(scope: string, overrides: unknown, now: number): RunSettingsOverrides {
    const key = checkScope(scope);
    const at = checkTimestamp(now);
    const parsed = runSettingsSchema.safeParse(overrides);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new SettingsStoreError('invalid_settings', issue.message, issue.path.join('.') || undefined);
    }
    const stored = parsed.data as RunSettingsOverrides;
    if (Object.keys(stored).length === 0) {
      this.#db.prepare('DELETE FROM flowcheck_settings WHERE scope = ?').run(key);
    } else {
      this.#db
        .prepare(`
          INSERT INTO flowcheck_settings (scope, overrides_json, updated_at) VALUES (?, ?, ?)
          ON CONFLICT (scope) DO UPDATE SET overrides_json = excluded.overrides_json, updated_at = excluded.updated_at
        `)
        .run(key, JSON.stringify(stored), at);
    }
    return stored;
  }

  getAuthorPreference(login: string): AuthorPreference {
    const row = this.#db
      .prepare('SELECT login FROM flowcheck_author_preferences WHERE login = ?')
      .get(checkLogin(login));
    return row ? 'off' : 'default';
  }

  /** 'off' records the author's opt-out; 'default' removes it. */
  setAuthorPreference(login: string, value: AuthorPreference): void {
    const key = checkLogin(login);
    if (value === 'off') {
      this.#db.prepare('INSERT OR IGNORE INTO flowcheck_author_preferences (login) VALUES (?)').run(key);
    } else if (value === 'default') {
      this.#db.prepare('DELETE FROM flowcheck_author_preferences WHERE login = ?').run(key);
    } else {
      throw new SettingsStoreError('invalid_preference', "must be 'default' or 'off'", 'value');
    }
  }

  listAuthorPreferences(): AuthorPreferenceEntry[] {
    const rows = this.#db
      .prepare('SELECT login FROM flowcheck_author_preferences ORDER BY login')
      .all() as Array<{ login: string }>;
    return rows.map((row) => ({ login: row.login, value: 'off' }));
  }
}

function checkScope(scope: unknown): string {
  if (scope === '*') return scope;
  const match = typeof scope === 'string' ? SCOPE_PARTS.exec(scope) : null;
  if (!match || !OWNER.test(match[1]) || !REPO.test(match[2]) || match[2] === '.' || match[2] === '..') {
    throw new SettingsStoreError('invalid_scope', "scope must be '*' or 'owner/repo'", 'scope');
  }
  return scope as string;
}

function checkLogin(login: unknown): string {
  if (typeof login !== 'string' || !OWNER.test(login)) {
    throw new SettingsStoreError('invalid_login', 'must be a GitHub login', 'login');
  }
  return login;
}

function checkTimestamp(at: unknown): number {
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
    throw new TypeError('timestamp must be a non-negative integer');
  }
  return at;
}
