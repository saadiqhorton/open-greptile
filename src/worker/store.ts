import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { dataDir } from './config.ts';
import { migrateReviewSeverities } from '../review/severity.ts';
import { repoKey, type RepoSettings, type StoredReview } from './types.ts';
import type { BadgeFacts } from './badge.ts';
import type { StageTimings } from './timings.ts';

/**
 * The worker's local store. It is opened on first use rather than at import, so
 * importing a module that happens to need `WorkerError` does not create or lock
 * the database, and `PRAGMA busy_timeout` lets two processes wait for each other
 * instead of failing with "database is locked".
 */
let connection: DatabaseSync | undefined;

/** Opens the store and creates its tables. Idempotent; tests call it explicitly. */
export function initializeStore() {
  return db();
}

function db() {
  if (connection) return connection;
  const opened = new DatabaseSync(join(dataDir, 'worker.sqlite'));
  opened.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  -- Every INSERT below names its columns: a database shared with other worker
  -- versions can carry extra nullable columns (reviews had four, filter_reasons three).
  CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, result TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS repositories (name TEXT PRIMARY KEY, settings TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS publications (id TEXT PRIMARY KEY, review_id INTEGER);
  CREATE TABLE IF NOT EXISTS feedback (repo TEXT NOT NULL, comment TEXT NOT NULL, title TEXT NOT NULL, path TEXT NOT NULL, up INTEGER NOT NULL, down INTEGER NOT NULL, PRIMARY KEY (repo, comment));
  CREATE TABLE IF NOT EXISTS overviews (name TEXT PRIMARY KEY, content TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS knowledge (name TEXT PRIMARY KEY, content TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS badges (name TEXT PRIMARY KEY, facts TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS timings (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL,
    head TEXT NOT NULL, recorded_at INTEGER NOT NULL, stages TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS filter_reasons (id TEXT PRIMARY KEY, reason TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS failure_reasons (id TEXT PRIMARY KEY, reason TEXT NOT NULL);
`);
  connection = opened;
  return opened;
}

export function saveReview(id: string, result: StoredReview) {
  db().prepare('INSERT OR REPLACE INTO reviews (id, result) VALUES (?, ?)').run(id, JSON.stringify(result));
}

export function loadReview(id: string): StoredReview | undefined {
  const row = db().prepare('SELECT result FROM reviews WHERE id = ?').get(id);
  if (!row) return undefined;
  // Reviews stored before P1-05 use critical/high/medium/low. Map on read so the
  // dashboard and the GitHub body never have to know about the old labels.
  return migrateReviewSeverities(JSON.parse(String(row.result)) as StoredReview);
}

export function isDurablePreview(id: string): boolean {
  return db().prepare("SELECT json_extract(result, '$.durablePreview') AS preview FROM reviews WHERE id = ?")
    .get(id)?.preview === 1;
}

export function settingsFor(owner: string, repo: string): RepoSettings {
  const row = db().prepare('SELECT settings FROM repositories WHERE name = ?').get(repoKey(owner, repo));
  return row ? JSON.parse(String(row.settings)) as RepoSettings : { owner, repo };
}

export function saveSettings(settings: RepoSettings) {
  db().prepare('INSERT OR REPLACE INTO repositories (name, settings) VALUES (?, ?)').run(repoKey(settings.owner, settings.repo), JSON.stringify(settings));
}

export function getKnowledge(owner: string, repo: string) {
  const row = db().prepare('SELECT content FROM knowledge WHERE name = ?').get(repoKey(owner, repo));
  return row ? String(row.content) : '';
}

export function setKnowledge(owner: string, repo: string, content: string) {
  db().prepare('INSERT OR REPLACE INTO knowledge (name, content) VALUES (?, ?)').run(repoKey(owner, repo), content);
}

export function publication(id: string) {
  return db().prepare('SELECT review_id FROM publications WHERE id = ?').get(id);
}

export function beginPublication(id: string) {
  return db().prepare('INSERT OR IGNORE INTO publications (id, review_id) VALUES (?, NULL)').run(id).changes === 1;
}

export function recordPublication(id: string, reviewId: number) {
  db().prepare('INSERT OR REPLACE INTO publications (id, review_id) VALUES (?, ?)').run(id, reviewId);
}

export function cancelPublication(id: string) {
  db().prepare('DELETE FROM publications WHERE id = ? AND review_id IS NULL').run(id);
}

export function reviewFeedback(owner: string, repo: string, votes: Array<{ url: string; title: string; path: string; up: number; down: number }>) {
  const name = repoKey(owner, repo);
  const upsert = db().prepare('INSERT OR REPLACE INTO feedback (repo, comment, title, path, up, down) VALUES (?, ?, ?, ?, ?, ?)');
  for (const vote of votes) upsert.run(name, vote.url, vote.title, vote.path, vote.up, vote.down);
  return db().prepare('SELECT title, path, up, down FROM feedback WHERE repo = ? AND up + down > 0 ORDER BY rowid DESC LIMIT 20').all(name);
}

/**
 * A local, PR-scoped badge lookup. The coordinator history window holds only the
 * 100 newest jobs, so a badge must not depend on finding its job there.
 */
export function saveBadge(owner: string, repo: string, number: number, facts: BadgeFacts) {
  db().prepare('INSERT OR REPLACE INTO badges (name, facts) VALUES (?, ?)').run(repoKey(owner, repo) + '/' + number, JSON.stringify(facts));
}

export function loadBadge(owner: string, repo: string, number: number): BadgeFacts | undefined {
  const row = db().prepare('SELECT facts FROM badges WHERE name = ?').get(repoKey(owner, repo) + '/' + number);
  return row && JSON.parse(String(row.facts)) as BadgeFacts;
}

/**
 * Per-review stage timings (P2-01). They are worker data: no diff, path or
 * finding is ever part of a row, and nothing here crosses to Convex.
 */
export function saveTimings(id: string, job: { owner: string; repo: string; number: number; head: string }, timings: StageTimings) {
  db().prepare('INSERT OR REPLACE INTO timings (id, owner, repo, number, head, recorded_at, stages) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id, job.owner, job.repo, job.number, job.head, Date.now(), JSON.stringify(timings),
  );
}

/** The newest `limit` timings, oldest first, for percentile reporting. */
export function recentTimings(limit = 200): StageTimings[] {
  const rows = db().prepare('SELECT stages FROM timings ORDER BY recorded_at DESC, id DESC LIMIT ?').all(limit);
  return rows.map((row) => JSON.parse(String(row.stages)) as StageTimings).reverse();
}

/** Why a job finished as `filtered`, shown on its inbox row. Worker-only data. */
export function saveFilterReason(id: string, reason: string) {
  db().prepare('INSERT OR REPLACE INTO filter_reasons (id, reason) VALUES (?, ?)').run(id, reason);
}

export function loadFilterReason(id: string) {
  const row = db().prepare('SELECT reason FROM filter_reasons WHERE id = ?').get(id);
  return row ? String(row.reason) : undefined;
}

export function clearFilterReason(id: string) {
  db().prepare('DELETE FROM filter_reasons WHERE id = ?').run(id);
}

/**
 * Why a job failed, in the operator's words: the stage, the provider or API
 * message, and the field that failed validation. Worker-only data: Convex keeps
 * the fixed error code, and `GET /api/history` merges this in for the dashboard.
 */
export function saveFailureReason(id: string, reason: string) {
  db().prepare('INSERT OR REPLACE INTO failure_reasons (id, reason) VALUES (?, ?)').run(id, reason.slice(0, 700));
}

export function loadFailureReason(id: string) {
  const row = db().prepare('SELECT reason FROM failure_reasons WHERE id = ?').get(id);
  return row ? String(row.reason) : undefined;
}

export function clearFailureReason(id: string) {
  db().prepare('DELETE FROM failure_reasons WHERE id = ?').run(id);
}

export function getOverview(owner: string, repo: string) {
  const row = db().prepare('SELECT content FROM overviews WHERE name = ?').get(repoKey(owner, repo));
  return row ? String(row.content) : undefined;
}

export function saveOverview(owner: string, repo: string, content: string) {
  db().prepare('INSERT OR REPLACE INTO overviews (name, content) VALUES (?, ?)').run(repoKey(owner, repo), content);
}
