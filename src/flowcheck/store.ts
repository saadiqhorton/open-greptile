import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Flow, FlowApproval, RunStatus, SandboxResults, FlowcheckRun } from './types.ts';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

type RunRow = {
  id: string;
  owner: string;
  repo: string;
  number: number;
  head: string;
  status: string;
  reason: string | null;
  flow_count: number;
  passed_count: number;
  failed_count: number;
  started_at: number;
  finished_at: number | null;
  trigger: string;
  results_json: string | null;
};

type CandidateRow = {
  owner: string;
  repo: string;
  flow_id: string;
  content_hash: string;
  flow_json: string;
  pr_number: number;
  head: string;
  seen_at: number;
};

export interface FlowCandidate {
  flowId: string;
  title: string;
  contentHash: string;
  prNumber: number;
  head: string;
  seenAt: number;
  flow: Flow;
}

type ApprovalRow = {
  owner: string;
  repo: string;
  flow_id: string;
  content_hash: string;
  approved_by: string;
  approved_at: number;
};

/** The local Flowcheck store: run records and flow approvals. Worker-only data. */
export class FlowcheckStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS flowcheck_runs (
        id TEXT PRIMARY KEY, owner TEXT, repo TEXT, number INTEGER, head TEXT, status TEXT, reason TEXT,
        flow_count INTEGER, passed_count INTEGER, failed_count INTEGER, started_at INTEGER, finished_at INTEGER,
        trigger TEXT, results_json TEXT
      );
      CREATE INDEX IF NOT EXISTS flowcheck_runs_pull_request ON flowcheck_runs (owner, repo, number, started_at);
      CREATE TABLE IF NOT EXISTS flowcheck_approvals (
        owner TEXT, repo TEXT, flow_id TEXT, content_hash TEXT, approved_by TEXT, approved_at INTEGER,
        PRIMARY KEY (owner, repo, flow_id)
      );
      CREATE TABLE IF NOT EXISTS flowcheck_candidates (
        owner TEXT, repo TEXT, flow_id TEXT, content_hash TEXT, flow_json TEXT, pr_number INTEGER, head TEXT, seen_at INTEGER,
        PRIMARY KEY (owner, repo, flow_id)
      );
    `);
  }

  saveRun(run: FlowcheckRun): void {
    this.#db.prepare(`
      INSERT INTO flowcheck_runs (id, owner, repo, number, head, status, reason, flow_count, passed_count, failed_count,
        started_at, finished_at, trigger, results_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        owner = excluded.owner, repo = excluded.repo, number = excluded.number, head = excluded.head,
        status = excluded.status, reason = excluded.reason, flow_count = excluded.flow_count,
        passed_count = excluded.passed_count, failed_count = excluded.failed_count,
        started_at = excluded.started_at, finished_at = excluded.finished_at,
        trigger = excluded.trigger, results_json = excluded.results_json
    `).run(
      run.id,
      run.owner,
      run.repo,
      run.number,
      run.head,
      run.status,
      run.reason ?? null,
      run.flowCount,
      run.passedCount,
      run.failedCount,
      run.startedAt,
      run.finishedAt ?? null,
      run.trigger,
      run.results === undefined ? null : JSON.stringify(run.results),
    );
  }

  loadRun(id: string): FlowcheckRun | undefined {
    const row = this.#db.prepare('SELECT * FROM flowcheck_runs WHERE id = ?').get(id) as RunRow | undefined;
    return row && toRun(row);
  }

  /** Newest first. `limit` defaults to 20 and is capped at 100. */
  listRuns(filter: { owner: string; repo: string; number?: number; limit?: number }): FlowcheckRun[] {
    const limit = Math.min(Math.max(clampInteger(filter.limit, DEFAULT_LIMIT), 1), MAX_LIMIT);
    const clauses = ['owner = ?', 'repo = ?'];
    const params: (string | number)[] = [filter.owner, filter.repo];
    if (filter.number !== undefined) {
      clauses.push('number = ?');
      params.push(filter.number);
    }
    params.push(limit);
    const rows = this.#db.prepare(
      `SELECT * FROM flowcheck_runs WHERE ${clauses.join(' AND ')} ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    ).all(...params) as RunRow[];
    return rows.map(toRun);
  }

  approveFlow(approval: FlowApproval): void {
    this.#db.prepare(`
      INSERT INTO flowcheck_approvals (owner, repo, flow_id, content_hash, approved_by, approved_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (owner, repo, flow_id) DO UPDATE SET
        content_hash = excluded.content_hash, approved_by = excluded.approved_by, approved_at = excluded.approved_at
    `).run(
      approval.owner,
      approval.repo,
      approval.flowId,
      approval.contentHash,
      approval.approvedBy,
      approval.approvedAt,
    );
  }

  revokeFlow(owner: string, repo: string, flowId: string): void {
    this.#db.prepare('DELETE FROM flowcheck_approvals WHERE owner = ? AND repo = ? AND flow_id = ?').run(owner, repo, flowId);
  }

  getApproval(owner: string, repo: string, flowId: string): FlowApproval | undefined {
    const row = this.#db.prepare(
      'SELECT * FROM flowcheck_approvals WHERE owner = ? AND repo = ? AND flow_id = ?',
    ).get(owner, repo, flowId) as ApprovalRow | undefined;
    return row && toApproval(row);
  }

  /** True only when the stored hash equals `contentHash`. An edited flow needs a new approval. */
  isApproved(owner: string, repo: string, flowId: string, contentHash: string): boolean {
    const row = this.#db.prepare(
      'SELECT 1 AS approved FROM flowcheck_approvals WHERE owner = ? AND repo = ? AND flow_id = ? AND content_hash = ?',
    ).get(owner, repo, flowId, contentHash);
    return row !== undefined;
  }

  listApprovals(owner: string, repo: string): FlowApproval[] {
    const rows = this.#db.prepare(
      'SELECT * FROM flowcheck_approvals WHERE owner = ? AND repo = ? ORDER BY flow_id',
    ).all(owner, repo) as ApprovalRow[];
    return rows.map(toApproval);
  }

  /** Upserts head-only flows seen on a PR head. The latest head wins for each flow id. */
  saveCandidates(owner: string, repo: string, prNumber: number, head: string, candidates: Array<{ flow: Flow; hash: string }>, seenAt: number): void {
    const statement = this.#db.prepare(`
      INSERT INTO flowcheck_candidates (owner, repo, flow_id, content_hash, flow_json, pr_number, head, seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (owner, repo, flow_id) DO UPDATE SET
        content_hash = excluded.content_hash, flow_json = excluded.flow_json, pr_number = excluded.pr_number,
        head = excluded.head, seen_at = excluded.seen_at
    `);
    this.#db.exec('BEGIN');
    try {
      for (const candidate of candidates) {
        statement.run(
          owner,
          repo,
          candidate.flow.id,
          candidate.hash,
          JSON.stringify(candidate.flow),
          prNumber,
          head,
          seenAt,
        );
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Newest first by seen_at. Candidates are flows on a PR head that are not on the base branch. */
  listCandidates(owner: string, repo: string): FlowCandidate[] {
    const rows = this.#db.prepare(
      'SELECT * FROM flowcheck_candidates WHERE owner = ? AND repo = ? ORDER BY seen_at DESC, flow_id ASC',
    ).all(owner, repo) as CandidateRow[];
    return rows.map(toCandidate);
  }

  findCandidateHash(owner: string, repo: string, flowId: string): string | undefined {
    const row = this.#db.prepare(
      'SELECT content_hash FROM flowcheck_candidates WHERE owner = ? AND repo = ? AND flow_id = ?',
    ).get(owner, repo, flowId) as { content_hash: string } | undefined;
    return row?.content_hash;
  }

  close(): void {
    this.#db.close();
  }
}

/** Opens (and creates, if needed) the Flowcheck store at `path`. */
export function openFlowcheckStore(path: string): FlowcheckStore {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return new FlowcheckStore(new DatabaseSync(path));
}

function clampInteger(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) ? fallback : Math.trunc(value);
}

function toRun(row: RunRow): FlowcheckRun {
  const run: FlowcheckRun = {
    id: row.id,
    owner: row.owner,
    repo: row.repo,
    number: row.number,
    head: row.head,
    status: row.status as RunStatus,
    flowCount: row.flow_count,
    passedCount: row.passed_count,
    failedCount: row.failed_count,
    startedAt: row.started_at,
    trigger: row.trigger as FlowcheckRun['trigger'],
  };
  if (row.reason !== null) run.reason = row.reason;
  if (row.finished_at !== null) run.finishedAt = row.finished_at;
  if (row.results_json !== null) run.results = JSON.parse(row.results_json) as SandboxResults;
  return run;
}

function toCandidate(row: CandidateRow): FlowCandidate {
  const flow = JSON.parse(row.flow_json) as Flow;
  return {
    flowId: row.flow_id,
    title: flow.title,
    contentHash: row.content_hash,
    prNumber: row.pr_number,
    head: row.head,
    seenAt: row.seen_at,
    flow,
  };
}

function toApproval(row: ApprovalRow): FlowApproval {
  return {
    owner: row.owner,
    repo: row.repo,
    flowId: row.flow_id,
    contentHash: row.content_hash,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
  };
}
