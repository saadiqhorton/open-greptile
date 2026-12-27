import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { Journey, JourneyDraft, JourneyResult } from '../types.ts';

/** A journey keeps its latest run and up to 50 earlier ones. */
const HISTORY_RETAINED = 51;

export type JourneyErrorCode = 'invalid_draft' | 'duplicate_id' | 'invalid_limit';

export class JourneyError extends Error {
  readonly code: JourneyErrorCode;

  constructor(code: JourneyErrorCode, message: string) {
    super(message);
    this.name = 'JourneyError';
    this.code = code;
  }
}

const text = (max: number) => z.string().trim().min(1).max(max);
const oneLine = text(500).refine((value) => !/[\r\n]/.test(value));

const journeyStepSchema = z.object({
  action: text(1000),
  checks: z.array(oneLine).max(20),
}).strict();

export const journeyDraftSchema = z.object({
  title: text(120),
  description: text(2000),
  goal: text(2000),
  startingPoint: text(2000).optional(),
  folder: z.string().trim().max(60).refine((value) => !/[\u0000-\u001f\u007f]/.test(value)).optional()
    .transform((value) => (value === undefined || value === '' ? undefined : value)),
  steps: z.array(journeyStepSchema).min(1).max(100),
}).strict();

/** A model-proposed journey waiting for a person to approve or dismiss it. */
export interface JourneyProposal {
  id: string;
  owner: string;
  repo: string;
  prNumber: number;
  head: string;
  contentHash: string;
  seenAt: number;
  draft: JourneyDraft;
}

export interface JourneyHistoryEntry {
  runId: string;
  prNumber: number;
  finishedAt: number;
  result: JourneyResult;
}

type JourneyRow = {
  id: string;
  owner: string;
  repo: string;
  origin: string;
  author: string;
  created_at: number;
  updated_at: number;
  content_hash: string;
  draft_json: string;
};

type ProposalRow = {
  id: string;
  owner: string;
  repo: string;
  content_hash: string;
  pr_number: number;
  head: string;
  seen_at: number;
  draft_json: string;
  status: string;
  journey_id: string | null;
};

type ResultRow = {
  run_id: string;
  pr_number: number;
  finished_at: number;
  result_json: string;
};

function parseDraft(input: unknown): JourneyDraft {
  const result = journeyDraftSchema.safeParse(input);
  if (!result.success) {
    const path = result.error.issues[0]?.path.map(String).join('.');
    throw new JourneyError('invalid_draft', path ? `Invalid journey at ${path}` : 'Invalid journey');
  }
  return result.data;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) sorted[key] = canonicalize(record[key]);
    }
    return sorted;
  }
  return value;
}

function hashParsed(draft: JourneyDraft): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(draft))).digest('hex');
}

/** SHA-256 of the validated draft's canonical JSON. Key order and surrounding spaces do not change it. */
export function journeyHash(draft: JourneyDraft): string {
  return hashParsed(parseDraft(draft));
}

/** Journeys, proposals awaiting approval, and each journey's recent results. Worker-only data. */
export class JourneyStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS journeys (
        id TEXT PRIMARY KEY, owner TEXT COLLATE NOCASE, repo TEXT COLLATE NOCASE, origin TEXT, author TEXT,
        created_at INTEGER, updated_at INTEGER, title TEXT, content_hash TEXT, draft_json TEXT
      );
      CREATE INDEX IF NOT EXISTS journeys_repo ON journeys (owner, repo, title);
      CREATE INDEX IF NOT EXISTS journeys_content ON journeys (owner, repo, content_hash);
      CREATE TABLE IF NOT EXISTS journey_proposals (
        id TEXT PRIMARY KEY, owner TEXT COLLATE NOCASE, repo TEXT COLLATE NOCASE, content_hash TEXT,
        pr_number INTEGER, head TEXT, seen_at INTEGER, draft_json TEXT, status TEXT, journey_id TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS journey_proposals_content ON journey_proposals (owner, repo, content_hash);
      CREATE TABLE IF NOT EXISTS journey_results (
        run_id TEXT, journey_id TEXT, owner TEXT COLLATE NOCASE, repo TEXT COLLATE NOCASE,
        pr_number INTEGER, finished_at INTEGER, result_json TEXT,
        PRIMARY KEY (run_id, journey_id)
      );
      CREATE INDEX IF NOT EXISTS journey_results_journey ON journey_results (journey_id, finished_at);
    `);
  }

  create(
    owner: string,
    repo: string,
    draft: JourneyDraft,
    options: { origin: Journey['origin']; author: string; now: number; id?: string },
  ): Journey {
    const parsed = parseDraft(draft);
    const id = options.id ?? randomUUID();
    if (this.get(id)) throw new JourneyError('duplicate_id', 'Journey id already exists');
    const journey: Journey = {
      id,
      owner,
      repo,
      origin: options.origin,
      author: options.author,
      createdAt: options.now,
      updatedAt: options.now,
      ...parsed,
    };
    this.#insertJourney(journey, parsed, hashParsed(parsed));
    return journey;
  }

  get(id: string): Journey | undefined {
    const row = this.#db.prepare('SELECT * FROM journeys WHERE id = ?').get(id) as JourneyRow | undefined;
    return row && toJourney(row);
  }

  /** Sorted by title, ignoring case. Owner and repo match without regard to case. */
  list(owner: string, repo: string): Journey[] {
    const rows = this.#db.prepare(
      'SELECT * FROM journeys WHERE owner = ? AND repo = ? ORDER BY title COLLATE NOCASE, id',
    ).all(owner, repo) as JourneyRow[];
    return rows.map(toJourney);
  }

  update(id: string, draft: JourneyDraft, now: number): Journey | undefined {
    const parsed = parseDraft(draft);
    const existing = this.get(id);
    if (!existing) return undefined;
    this.#db.prepare(
      'UPDATE journeys SET title = ?, content_hash = ?, draft_json = ?, updated_at = ? WHERE id = ?',
    ).run(parsed.title, hashParsed(parsed), JSON.stringify(parsed), now, id);
    return {
      id: existing.id,
      owner: existing.owner,
      repo: existing.repo,
      origin: existing.origin,
      author: existing.author,
      createdAt: existing.createdAt,
      updatedAt: now,
      ...parsed,
    };
  }

  /** Past results stay readable after a journey is deleted. */
  delete(id: string): boolean {
    const result = this.#db.prepare('DELETE FROM journeys WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  /**
   * Stores each draft as a pending proposal, unless the repository already has a journey or proposal
   * with the same content. Nothing is stored when any draft is invalid.
   */
  saveProposals(owner: string, repo: string, prNumber: number, head: string, drafts: JourneyDraft[], now: number): void {
    const parsed = drafts.map((draft) => {
      const valid = parseDraft(draft);
      return { draft: valid, hash: hashParsed(valid) };
    });
    const insert = this.#db.prepare(`
      INSERT OR IGNORE INTO journey_proposals (id, owner, repo, content_hash, pr_number, head, seen_at, draft_json, status, journey_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL)
    `);
    const journeyExists = this.#db.prepare(
      'SELECT 1 AS found FROM journeys WHERE owner = ? AND repo = ? AND content_hash = ?',
    );
    this.#transaction(() => {
      for (const { draft, hash } of parsed) {
        if (journeyExists.get(owner, repo, hash)) continue;
        insert.run(randomUUID(), owner, repo, hash, prNumber, head, now, JSON.stringify(draft));
      }
    });
  }

  listProposals(owner: string, repo: string): JourneyProposal[] {
    const rows = this.#db.prepare(
      "SELECT * FROM journey_proposals WHERE owner = ? AND repo = ? AND status = 'pending' ORDER BY seen_at DESC, id",
    ).all(owner, repo) as ProposalRow[];
    return rows.map(toProposal);
  }

  /** Turns a pending proposal into a generated journey. Returns undefined when it is not pending. */
  approveProposal(id: string, approvedBy: string, now: number): Journey | undefined {
    const row = this.#db.prepare(
      "SELECT * FROM journey_proposals WHERE id = ? AND status = 'pending'",
    ).get(id) as ProposalRow | undefined;
    if (!row) return undefined;
    const draft = JSON.parse(row.draft_json) as JourneyDraft;
    const journey: Journey = {
      id: randomUUID(),
      owner: row.owner,
      repo: row.repo,
      origin: 'generated',
      author: approvedBy,
      createdAt: now,
      updatedAt: now,
      ...draft,
    };
    this.#transaction(() => {
      this.#insertJourney(journey, draft, row.content_hash);
      this.#db.prepare(
        "UPDATE journey_proposals SET status = 'approved', journey_id = ? WHERE id = ?",
      ).run(journey.id, id);
    });
    return journey;
  }

  /** A dismissed proposal is kept, so the same content is never proposed again for this repository. */
  dismissProposal(id: string): boolean {
    const result = this.#db.prepare(
      "UPDATE journey_proposals SET status = 'dismissed' WHERE id = ? AND status = 'pending'",
    ).run(id);
    return Number(result.changes) > 0;
  }

  /** Stores one run's result for a journey and keeps only the newest 51 results of that journey. */
  saveResult(runId: string, owner: string, repo: string, prNumber: number, result: JourneyResult, now: number): void {
    this.#transaction(() => {
      this.#db.prepare(`
        INSERT OR REPLACE INTO journey_results (run_id, journey_id, owner, repo, pr_number, finished_at, result_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(runId, result.journeyId, owner, repo, prNumber, now, JSON.stringify(result));
      this.#db.prepare(`
        DELETE FROM journey_results WHERE journey_id = ? AND rowid NOT IN (
          SELECT rowid FROM journey_results WHERE journey_id = ? ORDER BY finished_at DESC, rowid DESC LIMIT ?
        )
      `).run(result.journeyId, result.journeyId, HISTORY_RETAINED);
    });
  }

  /** Newest first. `limit` defaults to 51, the latest run plus 50 earlier ones. */
  history(journeyId: string, limit = HISTORY_RETAINED): JourneyHistoryEntry[] {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new JourneyError('invalid_limit', 'History limit must be a positive integer');
    }
    const rows = this.#db.prepare(`
      SELECT run_id, pr_number, finished_at, result_json FROM journey_results
      WHERE journey_id = ? ORDER BY finished_at DESC, rowid DESC LIMIT ?
    `).all(journeyId, limit) as ResultRow[];
    return rows.map((row) => ({
      runId: row.run_id,
      prNumber: row.pr_number,
      finishedAt: row.finished_at,
      result: JSON.parse(row.result_json) as JourneyResult,
    }));
  }

  close(): void {
    this.#db.close();
  }

  #insertJourney(journey: Journey, draft: JourneyDraft, contentHash: string): void {
    this.#db.prepare(`
      INSERT INTO journeys (id, owner, repo, origin, author, created_at, updated_at, title, content_hash, draft_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      journey.id,
      journey.owner,
      journey.repo,
      journey.origin,
      journey.author,
      journey.createdAt,
      journey.updatedAt,
      draft.title,
      contentHash,
      JSON.stringify(draft),
    );
  }

  #transaction(work: () => void): void {
    this.#db.exec('BEGIN');
    try {
      work();
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}

/** Opens (and creates, if needed) the journey store at `path`. */
export function openJourneyStore(path: string): JourneyStore {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return new JourneyStore(new DatabaseSync(path));
}

function toJourney(row: JourneyRow): Journey {
  return {
    id: row.id,
    owner: row.owner,
    repo: row.repo,
    origin: row.origin as Journey['origin'],
    author: row.author,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(JSON.parse(row.draft_json) as JourneyDraft),
  };
}

function toProposal(row: ProposalRow): JourneyProposal {
  return {
    id: row.id,
    owner: row.owner,
    repo: row.repo,
    prNumber: row.pr_number,
    head: row.head,
    contentHash: row.content_hash,
    seenAt: row.seen_at,
    draft: JSON.parse(row.draft_json) as JourneyDraft,
  };
}
