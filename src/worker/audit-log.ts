import type { DatabaseSync } from 'node:sqlite';

const AUDIT_ACTIONS = [
  'flow.create',
  'flow.update',
  'flow.delete',
  'flow.approve',
  'flow.dismiss',
  'environment.update',
  'environment.delete',
  'environment.variable.set',
  'environment.variable.delete',
  'environment.build',
  'flowcheck.settings.update',
  'journey.create',
  'journey.update',
  'journey.delete',
  'journey.approve',
  'journey.dismiss',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export type AuditDetail = Record<string, string | number | boolean>;

export interface AuditRecord {
  actor: string;
  action: AuditAction;
  /** '*' for the organization, or 'owner/repo'. */
  scope: string;
  target?: string;
  detail?: AuditDetail;
  /** Milliseconds since the epoch, supplied by the caller. */
  at: number;
}

export interface AuditQuery {
  scope?: string;
  action?: AuditAction;
  actor?: string;
  /** The `id` of the last entry on the previous page. */
  before?: number;
  limit?: number;
}

export interface AuditEntry extends AuditRecord {
  id: number;
}

export interface AuditPage {
  entries: AuditEntry[];
  nextBefore?: number;
}

export class AuditLogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditLogError';
  }
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_DETAIL_CHARS = 2000;
const MAX_ACTOR_CHARS = 200;
const MAX_TARGET_CHARS = 300;
const SCOPE = /^(\*|[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)$/;
const VALUE_LIKE_KEY = /value|secret|token|password|key/i;

type AuditRow = {
  id: number;
  at: number;
  actor: string;
  action: string;
  scope: string;
  target: string | null;
  detail: string | null;
};

/**
 * The worker's audit log: who changed what, and when. Entries are append-only;
 * the class has no method that edits or removes one. Worker-only data.
 */
export class AuditLog {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
        scope TEXT NOT NULL, target TEXT, detail TEXT
      );
      CREATE INDEX IF NOT EXISTS audit_log_newest ON audit_log (at, id);
    `);
  }

  record(input: AuditRecord): void {
    const at = checkTimestamp(input.at);
    const actor = checkText('actor', input.actor, MAX_ACTOR_CHARS);
    const action = checkAction(input.action);
    const scope = checkScope(input.scope);
    const target = input.target === undefined ? null : checkText('target', input.target, MAX_TARGET_CHARS);
    const detail = encodeDetail(input.detail);
    this.#db
      .prepare('INSERT INTO audit_log (at, actor, action, scope, target, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(at, actor, action, scope, target, detail);
  }

  list(query: AuditQuery = {}): AuditPage {
    const limit = pageLimit(query.limit);
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (query.scope !== undefined) {
      where.push('lower(scope) = lower(?)');
      params.push(checkScope(query.scope));
    }
    if (query.action !== undefined) {
      where.push('action = ?');
      params.push(checkAction(query.action));
    }
    if (query.actor !== undefined) {
      where.push('actor = ?');
      params.push(checkText('actor', query.actor, MAX_ACTOR_CHARS));
    }
    if (query.before !== undefined) {
      const cursor = checkCursor(query.before);
      const row = this.#db.prepare('SELECT at FROM audit_log WHERE id = ?').get(cursor) as { at: number } | undefined;
      if (!row) throw new AuditLogError('before does not name an audit entry');
      where.push('(at < ? OR (at = ? AND id < ?))');
      params.push(row.at, row.at, cursor);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.#db
      .prepare(`SELECT id, at, actor, action, scope, target, detail FROM audit_log ${clause} ORDER BY at DESC, id DESC LIMIT ?`)
      .all(...params, limit + 1) as AuditRow[];
    const entries = rows.slice(0, limit).map(toEntry);
    if (rows.length <= limit) return { entries };
    return { entries, nextBefore: entries[entries.length - 1].id };
  }
}

function checkTimestamp(at: number): number {
  if (!Number.isSafeInteger(at) || at < 0) throw new AuditLogError('at must be a non-negative millisecond timestamp');
  return at;
}

function checkText(field: string, value: string, maxChars: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxChars) {
    throw new AuditLogError(`${field} must be non-empty text of at most ${maxChars} characters`);
  }
  return value;
}

function checkAction(action: string): AuditAction {
  if (!(AUDIT_ACTIONS as readonly string[]).includes(action)) throw new AuditLogError('unknown audit action');
  return action as AuditAction;
}

function checkScope(scope: string): string {
  if (typeof scope !== 'string' || !SCOPE.test(scope)) throw new AuditLogError("scope must be '*' or 'owner/repo'");
  return scope;
}

function checkCursor(before: number): number {
  if (!Number.isSafeInteger(before) || before < 1) throw new AuditLogError('before must be an entry id');
  return before;
}

function pageLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new AuditLogError('limit must be a positive integer');
  return Math.min(limit, MAX_LIMIT);
}

/** Only flat values are stored, and no key that names a value (the log says a variable changed, never what it is). */
function encodeDetail(detail: AuditDetail | undefined): string | null {
  if (detail === undefined) return null;
  if (typeof detail !== 'object' || detail === null || Array.isArray(detail)) {
    throw new AuditLogError('detail must be a flat object');
  }
  for (const [key, value] of Object.entries(detail)) {
    if (VALUE_LIKE_KEY.test(key)) throw new AuditLogError(`detail key "${key}" looks like a value and is refused`);
    const flat = typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
    if (!flat) throw new AuditLogError(`detail "${key}" must be a string, number or boolean`);
  }
  const json = JSON.stringify(detail);
  if (json.length > MAX_DETAIL_CHARS) throw new AuditLogError(`detail is longer than ${MAX_DETAIL_CHARS} characters`);
  return json;
}

function toEntry(row: AuditRow): AuditEntry {
  const entry: AuditEntry = {
    id: row.id,
    at: row.at,
    actor: row.actor,
    action: row.action as AuditAction,
    scope: row.scope,
  };
  if (row.target !== null) entry.target = row.target;
  if (row.detail !== null) entry.detail = JSON.parse(row.detail) as AuditDetail;
  return entry;
}
