import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { dataDir } from './config.ts';
import { migrateReviewSeverities } from '../review/severity.ts';
import type { ReviewTier, TierRequest } from '../review/tier-contract.ts';
import { repoKey, type FindingState, type FindingStateRow, type Job, type LearnedPreference, type RepoSettings, type StoredReview } from './types.ts';
import type { ReviewSettings } from '../review/policy.ts';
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
  CREATE TABLE IF NOT EXISTS finding_states (
    repo TEXT NOT NULL, url TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL,
    severity TEXT, category TEXT, resolved INTEGER NOT NULL, line_changed INTEGER NOT NULL,
    state TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (repo, url)
  );
  CREATE TABLE IF NOT EXISTS preferences (
    repo TEXT NOT NULL, key TEXT NOT NULL, statement TEXT NOT NULL, evidence INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, manual INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (repo, key)
  );
  -- Keys a maintainer wrote or edited and then deleted. Without it, the next
  -- review cannot tell "the maintainer removed this" from "this was never
  -- learned" and would derive the statement straight back.
  CREATE TABLE IF NOT EXISTS preferences_deleted (repo TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (repo, key));
  -- When each review row was written, kept apart so retention never has to
  -- ALTER an existing reviews table.
  CREATE TABLE IF NOT EXISTS review_times (id TEXT PRIMARY KEY, saved_at INTEGER NOT NULL);
  -- Which pull request each review belongs to, for the footer's review count.
  CREATE TABLE IF NOT EXISTS review_pulls (id TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL);
  -- Title, author and base branch of a reviewed pull request. The coordinator does not keep them.
  CREATE TABLE IF NOT EXISTS pull_details (
    repo TEXT NOT NULL, number INTEGER NOT NULL, title TEXT, author TEXT, base_branch TEXT, PRIMARY KEY (repo, number)
  );
  -- What a webhook event asked for, until the worker claims that head.
  CREATE TABLE IF NOT EXISTS review_triggers (head_key TEXT PRIMARY KEY, trigger TEXT NOT NULL);
  -- What a person asked the bot to review on a head (@bot review this RFC), until that head's review claims it.
  CREATE TABLE IF NOT EXISTS review_instructions (head_key TEXT PRIMARY KEY, instructions TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS review_tiers (head_key TEXT PRIMARY KEY, tier TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS worker_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);
  // A preferences table created before the `manual` flag lacks the column, and
  // CREATE TABLE IF NOT EXISTS leaves it alone. Add it so a stored statement can
  // carry "a maintainer wrote this"; rows from before are derived, so 0 is right.
  const preferenceColumns = () => opened.prepare('PRAGMA table_info(preferences)').all().map((row) => String(row.name));
  if (!preferenceColumns().includes('manual')) {
    try {
      opened.exec('ALTER TABLE preferences ADD COLUMN manual INTEGER NOT NULL DEFAULT 0');
    } catch (error) {
      // Two workers can open the same store at once; the one that lost the race
      // only needs to find the column there.
      if (!preferenceColumns().includes('manual')) throw error;
    }
  }
  const stateColumns = () => opened.prepare('PRAGMA table_info(finding_states)').all().map((row) => String(row.name));
  if (!stateColumns().includes('line')) {
    try {
      opened.exec('ALTER TABLE finding_states ADD COLUMN line INTEGER');
    } catch (error) {
      if (!stateColumns().includes('line')) throw error;
    }
  }
  // Reviews written before review_times existed cannot prove their age. Stamp
  // them at first open, which grants each one a full retention window and lets
  // the next sweep reach it; INSERT OR IGNORE keeps this to a no-op after that.
  opened.prepare('INSERT OR IGNORE INTO review_times (id, saved_at) SELECT id, ? FROM reviews').run(Date.now());
  connection = opened;
  return opened;
}

export function saveReview(id: string, result: StoredReview, pull?: { repo: string; number: number }) {
  const database = db();
  database.prepare('INSERT OR REPLACE INTO reviews (id, result) VALUES (?, ?)').run(id, JSON.stringify(result));
  // Written together so every stored review can be reached by retention.
  database.prepare('INSERT OR REPLACE INTO review_times (id, saved_at) VALUES (?, ?)').run(id, Date.now());
  if (pull) database.prepare('INSERT OR REPLACE INTO review_pulls (id, repo, number) VALUES (?, ?, ?)').run(id, pull.repo, pull.number);
}

type PullDetails = { title?: string; author?: string; baseBranch?: string };

export function savePullDetails(repo: string, number: number, details: PullDetails): void {
  db().prepare('INSERT OR REPLACE INTO pull_details (repo, number, title, author, base_branch) VALUES (?, ?, ?, ?, ?)')
    .run(repoName(repo), number, details.title ?? null, details.author ?? null, details.baseBranch ?? null);
}

/** Jobs with the pull request details the worker recorded while reviewing them; a job's own values win. */
export function withPullDetails(jobs: Job[]): Job[] {
  const select = db().prepare('SELECT title, author, base_branch FROM pull_details WHERE repo = ? AND number = ?');
  return jobs.map((job) => {
    const row = select.get(repoName(`${job.owner}/${job.repo}`), job.number);
    if (!row) return job;
    return {
      ...(row.title === null ? {} : { title: String(row.title) }),
      ...(row.author === null ? {} : { author: String(row.author) }),
      ...(row.base_branch === null ? {} : { baseBranch: String(row.base_branch) }),
      ...job,
    };
  });
}

type PullHead = { owner: string; repo: string; number: number; head: string };
const headKey = (pull: PullHead) => `${pull.owner}/${pull.repo}#${pull.number}@${pull.head}`.toLowerCase();

export function saveReviewTrigger(pull: PullHead & { trigger: 'open' | 'push' | 'rebase' | 'draft' }): void {
  db().prepare('INSERT OR REPLACE INTO review_triggers (head_key, trigger) VALUES (?, ?)').run(headKey(pull), pull.trigger);
}

/** Read once: a later rerun of the same head is a person asking, and reviews regardless of the trigger settings. */
export function takeReviewTrigger(pull: PullHead): 'open' | 'push' | 'rebase' | 'draft' | undefined {
  const row = db().prepare('DELETE FROM review_triggers WHERE head_key = ? RETURNING trigger').get(headKey(pull));
  return row?.trigger === 'open' || row?.trigger === 'push' || row?.trigger === 'rebase' || row?.trigger === 'draft' ? row.trigger : undefined;
}

/** Worker-local only: the text is never written to Convex. A later mention of the same head replaces it. */
export function saveReviewInstructions(pull: PullHead & { instructions: string }): void {
  if (!pull.instructions) db().prepare('DELETE FROM review_instructions WHERE head_key = ?').run(headKey(pull));
  else db().prepare('INSERT OR REPLACE INTO review_instructions (head_key, instructions) VALUES (?, ?)').run(headKey(pull), pull.instructions);
}

/** Read once, by the review of that head; a rerun after it starts without the instructions unless asked again. */
export function takeReviewInstructions(pull: PullHead): string | undefined {
  const row = db().prepare('DELETE FROM review_instructions WHERE head_key = ? RETURNING instructions').get(headKey(pull));
  return typeof row?.instructions === 'string' ? row.instructions : undefined;
}

/** Worker-local only, like the instructions: a later mention of the same head replaces it, and no tier clears it. */
export function saveReviewTier(pull: PullHead & { tier?: ReviewTier | 'AUTO' }): void {
  if (!pull.tier) db().prepare('DELETE FROM review_tiers WHERE head_key = ?').run(headKey(pull));
  else db().prepare('INSERT OR REPLACE INTO review_tiers (head_key, tier) VALUES (?, ?)').run(headKey(pull), pull.tier);
}

/** Read once, by the review of that head; the request is a comment, so it can only raise the configured tier. */
export function takeReviewTier(pull: PullHead): TierRequest | undefined {
  const row = db().prepare('DELETE FROM review_tiers WHERE head_key = ? RETURNING tier').get(headKey(pull));
  const tier = row?.tier;
  return tier === 'BASE' || tier === 'PLUS' || tier === 'APEX' || tier === 'AUTO' ? { tier, source: 'comment' } : undefined;
}

/** Stored reviews of a pull request other than `id`; the caller adds the review it is about to save. */
export function priorReviewCount(id: string, pull: { repo: string; number: number }): number {
  const row = db().prepare(
    'SELECT COUNT(*) AS count FROM review_pulls p JOIN reviews r ON r.id = p.id WHERE p.repo = ? AND p.number = ? AND p.id <> ?',
  ).get(pull.repo, pull.number, id);
  return Number(row?.count ?? 0);
}

/** A stored review's id, with the pull request it belongs to when one was recorded. */
export interface StoredReviewId {
  id: string;
  pull?: { repo: string; number: number };
  /** When the review was saved (epoch ms); absent for a review whose save time was never recorded. */
  savedAt?: number;
}

/** Every stored review, newest saved first. */
export function storedReviewIds(): StoredReviewId[] {
  const rows = db().prepare(`SELECT r.id AS id, p.repo AS repo, p.number AS number, t.saved_at AS saved_at
    FROM reviews r
    LEFT JOIN review_times t ON t.id = r.id
    LEFT JOIN review_pulls p ON p.id = r.id
    ORDER BY COALESCE(t.saved_at, 0) DESC, r.id`).all();
  return rows.map((row) => ({
    id: String(row.id),
    ...(row.repo === null ? {} : { pull: { repo: String(row.repo), number: Number(row.number) } }),
    ...(row.saved_at === null ? {} : { savedAt: Number(row.saved_at) }),
  }));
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

const organizationReviewKey = 'organizationReview';

/** The organization-wide review defaults the dashboard saved, or undefined when none are set. */
export function organizationReviewSettings(): ReviewSettings | undefined {
  const raw = getWorkerSetting(organizationReviewKey);
  return raw === undefined ? undefined : JSON.parse(raw) as ReviewSettings;
}

export function saveOrganizationReviewSettings(value: ReviewSettings | undefined) {
  if (value === undefined) deleteWorkerSetting(organizationReviewKey);
  else setWorkerSetting(organizationReviewKey, JSON.stringify(value));
}

/** Dashboard default layers for a repository, lowest precedence first: organization, then repository. */
export function reviewDefaults(owner: string, repo: string): ReviewSettings[] {
  const organization = organizationReviewSettings();
  const repository = settingsFor(owner, repo).review;
  return [organization, repository].filter((layer): layer is ReviewSettings => layer !== undefined);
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

/** Every stored vote for the repository, across pull requests, so a thumbs-down carries to the next one. */
export function listFeedbackVotes(owner: string, repo: string) {
  return db().prepare('SELECT comment AS url, title, path, up, down FROM feedback WHERE repo = ? AND up + down > 0')
    .all(repoKey(owner, repo))
    .map((row) => ({ url: String(row.url), title: String(row.title), path: String(row.path), up: Number(row.up), down: Number(row.down) }));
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

/** `owner/repo` as the other tables key it: lowercase, whatever the caller passed (T01/T03). */
const repoName = (repo: string) => repo.trim().toLowerCase();

/**
 * Records the state of findings the bot posted on an earlier revision (T01).
 * Metadata only: a URL, a path, a title, and two booleans. No line body, no
 * diff, no source text ever reaches a row here, and nothing here crosses to
 * Convex.
 */
export function saveFindingStates(repo: string, rows: Array<Omit<FindingStateRow, 'observedAt'>>) {
  const name = repoName(repo);
  // A row keeps the time its state was first seen: rewriting it on every run would stop old signals ageing out.
  const upsert = db().prepare(`INSERT INTO finding_states
    (repo, url, path, title, severity, category, resolved, line_changed, state, observed_at, line)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(repo, url) DO UPDATE SET path = excluded.path, title = excluded.title, severity = excluded.severity,
      category = excluded.category, resolved = excluded.resolved, line_changed = excluded.line_changed, state = excluded.state,
      line = excluded.line,
      observed_at = CASE WHEN finding_states.state = excluded.state THEN finding_states.observed_at ELSE excluded.observed_at END`);
  const now = Date.now();
  for (const row of rows) {
    upsert.run(
      name, row.url, row.path, row.title, row.severity ?? null, row.category ?? null,
      row.resolved ? 1 : 0, row.lineChanged ? 1 : 0, row.state, now, row.line ?? null,
    );
  }
}

/** The stored finding states for a repo, newest observation first. */
export function listFindingStates(repo: string): FindingStateRow[] {
  const rows = db().prepare(`SELECT url, path, title, severity, category, resolved, line_changed, state, observed_at, line
    FROM finding_states WHERE repo = ? ORDER BY observed_at DESC, url`).all(repoName(repo));
  return rows.map((row) => ({
    url: String(row.url),
    path: String(row.path),
    title: String(row.title),
    ...(row.severity === null ? {} : { severity: String(row.severity) }),
    ...(row.category === null ? {} : { category: String(row.category) }),
    ...(row.line === null ? {} : { line: Number(row.line) }),
    resolved: Number(row.resolved) === 1,
    lineChanged: Number(row.line_changed) === 1,
    state: String(row.state) as FindingState,
    observedAt: Number(row.observed_at),
  }));
}

/**
 * Removes this pull request's placeholder finding states, returning how many
 * went. A finding posted without GitHub handing back its discussion URL is
 * keyed `pending:<repo>#<number>:<path>:<title>`; once the real URL arrives the
 * row would otherwise sit beside it as a second, older entry. `urlPrefix` is
 * matched exactly, with `%` and `_` escaped so a title cannot widen the match.
 */
export function deleteFindingStatesByPrefix(repo: string, urlPrefix: string): number {
  const pattern = urlPrefix.replace(/[\\%_]/g, (character) => `\\${character}`) + '%';
  return Number(db().prepare("DELETE FROM finding_states WHERE repo = ? AND url LIKE ? ESCAPE '\\'")
    .run(repoName(repo), pattern).changes);
}

/**
 * Stores preference statements for a repo (T03). Upserts by key, with `manual`
 * deciding whether a later review may rewrite the wording: a row a maintainer
 * wrote or edited stays as it is until they change it themselves, and a row that
 * omits the flag is derived and stays fair game for the next review.
 */
export function savePreferences(repo: string, prefs: Array<Omit<LearnedPreference, 'updatedAt' | 'manual'> & { manual?: boolean }>) {
  const name = repoName(repo);
  const upsert = db().prepare('INSERT OR REPLACE INTO preferences (repo, key, statement, evidence, updated_at, manual) VALUES (?, ?, ?, ?, ?, ?)');
  const forgetDeleted = db().prepare('DELETE FROM preferences_deleted WHERE repo = ? AND key = ?');
  const now = Date.now();
  for (const pref of prefs) {
    const manual = pref.manual === true;
    upsert.run(name, pref.key, pref.statement, pref.evidence, now, manual ? 1 : 0);
    // The row exists again, so it is no longer a key the maintainer removed.
    forgetDeleted.run(name, pref.key);
  }
}

/** The stored preferences for a repo, strongest evidence first. */
export function listPreferences(repo: string): LearnedPreference[] {
  const rows = db().prepare('SELECT key, statement, evidence, updated_at, manual FROM preferences WHERE repo = ? ORDER BY evidence DESC, key')
    .all(repoName(repo));
  return rows.map((row) => ({
    key: String(row.key),
    statement: String(row.statement),
    evidence: Number(row.evidence),
    manual: Number(row.manual) === 1,
    updatedAt: Number(row.updated_at),
  }));
}

/**
 * Forgets one learned preference. The next review derives it again only if the
 * evidence returns, unless the maintainer had edited it: their deletion is
 * remembered so the statement does not come back in the old wording.
 */
export function deletePreference(repo: string, key: string) {
  const name = repoName(repo);
  const database = db();
  const existing = database.prepare('SELECT manual FROM preferences WHERE repo = ? AND key = ?').get(name, key);
  database.prepare('DELETE FROM preferences WHERE repo = ? AND key = ?').run(name, key);
  if (Number(existing?.manual ?? 0) === 1) {
    database.prepare('INSERT OR REPLACE INTO preferences_deleted (repo, key) VALUES (?, ?)').run(name, key);
  }
}

/** Whether the maintainer deleted this key, so a review must not derive it again. */
export function isPreferenceKeyManual(repo: string, key: string): boolean {
  return db().prepare('SELECT 1 AS found FROM preferences_deleted WHERE repo = ? AND key = ?')
    .get(repoName(repo), key) !== undefined;
}

/**
 * Stamps a review row as written now. Retention reads this instead of a
 * timestamp column on `reviews`, so an existing worker database keeps working
 * without `ALTER TABLE`.
 */
export function recordReviewSavedAt(id: string) {
  db().prepare('INSERT OR REPLACE INTO review_times (id, saved_at) VALUES (?, ?)').run(id, Date.now());
}

/**
 * Deletes reviews written before `cutoffMs` and their review_times rows, and
 * returns the number of reviews deleted. `publications` and `badges` hold
 * GitHub-side identifiers (a review id, an `owner/repo/number` name), not a
 * local review id, so no row there references a deleted review and none is
 * touched; a publication reservation for a pruned review is harmless because
 * publishing only ever looks up the reservation for the head it is posting.
 */
export function purgeReviewsBefore(cutoffMs: number): number {
  const expired = db().prepare('SELECT id FROM review_times WHERE saved_at < ?').all(cutoffMs)
    .map((row) => String(row.id));
  if (!expired.length) return 0;
  const removeReview = db().prepare('DELETE FROM reviews WHERE id = ?');
  const removeTime = db().prepare('DELETE FROM review_times WHERE id = ?');
  let removed = 0;
  for (const id of expired) {
    removed += Number(removeReview.run(id).changes);
    removeTime.run(id);
  }
  return removed;
}

/**
 * Deletes every row the worker holds for one repository (T25). A review id is
 * `runKey(job)` — the coordinator's `job.id` and a generation — which says
 * nothing about the repo, so the reviews to delete are the ones `timings` mapped
 * to this repo, plus any id an older release prefixed with `owner/repo/`. Each
 * deleted review takes its `review_times` row with it. Two tables are left
 * alone on purpose: `repositories` rows are repository settings rather than
 * data, and `timings` rows are measurements with no finding, path or source in
 * them; neither is part of what a data deletion request removes here.
 */
export function deleteRepositoryData(repo: string): {
  reviews: number; states: number; preferences: number; feedback: number; knowledge: number; overviews: number;
} {
  const name = repoName(repo);
  const database = db();
  const ids = database.prepare(`SELECT id FROM timings WHERE lower(owner) || '/' || lower(repo) = ?
    UNION SELECT id FROM reviews WHERE id LIKE ? || '/%'`).all(name, name)
    .map((row) => String(row.id));
  const removeReview = database.prepare('DELETE FROM reviews WHERE id = ?');
  const removeTime = database.prepare('DELETE FROM review_times WHERE id = ?');
  let reviews = 0;
  for (const id of ids) {
    reviews += Number(removeReview.run(id).changes);
    removeTime.run(id);
  }
  const count = (sql: string) => Number(database.prepare(sql).run(name).changes);
  // The tombstones go with the preferences they belong to: a data deletion is
  // not a partial forget, so nothing may keep a key suppressed afterwards.
  database.prepare('DELETE FROM preferences_deleted WHERE repo = ?').run(name);
  database.prepare('DELETE FROM pull_details WHERE repo = ?').run(name);
  return {
    reviews,
    states: count('DELETE FROM finding_states WHERE repo = ?'),
    preferences: count('DELETE FROM preferences WHERE repo = ?'),
    feedback: count('DELETE FROM feedback WHERE repo = ?'),
    knowledge: count('DELETE FROM knowledge WHERE name = ?'),
    overviews: count('DELETE FROM overviews WHERE name = ?'),
  };
}

/** A worker-wide setting that is not per repository, such as the retention window (T25). */
export function getWorkerSetting(key: string): string | undefined {
  const row = db().prepare('SELECT value FROM worker_settings WHERE key = ?').get(key);
  return row ? String(row.value) : undefined;
}

export function setWorkerSetting(key: string, value: string) {
  db().prepare('INSERT OR REPLACE INTO worker_settings (key, value) VALUES (?, ?)').run(key, value);
}

export function deleteWorkerSetting(key: string) {
  db().prepare('DELETE FROM worker_settings WHERE key = ?').run(key);
}
