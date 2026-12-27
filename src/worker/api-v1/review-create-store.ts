import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../config.ts';
import type { Finding, InlineFinding } from '../../review/types.ts';
import type { ReviewTier } from '../../review/tier-contract.ts';

/**
 * Reviews created through POST /v1/code-reviews, kept in DATA_DIR/created-code-reviews.json.
 * Written 0600 through a temp file and a rename, as rules-store.ts is. Every function here is
 * synchronous, so a read-modify-write cannot interleave with another request in this process.
 */
export const createdReviewStatuses = ['PENDING', 'REVIEWING_FILES', 'GENERATING_SUMMARY', 'COMPLETED', 'FAILED', 'SKIPPED'] as const;
export type CreatedReviewStatus = (typeof createdReviewStatuses)[number];

export const finalCreatedReviewStatuses: readonly CreatedReviewStatus[] = ['COMPLETED', 'FAILED', 'SKIPPED'];

export type CreatedReviewRecord = {
  id: string;
  changeType: 'COMMITS' | 'DIFF' | 'MERGE_REQUEST';
  repositoryId: string;
  owner: string;
  repo: string;
  /** The pull request number a MERGE_REQUEST review reviews; null for other changeTypes. */
  mergeRequestKey: string | null;
  baseCommitKey: string;
  headCommitKey: string;
  sourceBranch: string;
  targetBranch: string;
  instructions: string | null;
  status: CreatedReviewStatus;
  skipReason: 'CANCELLED' | null;
  summary: string | null;
  /** The full commit id the review ran on; null until known (a pull request's head at create, a commit's at checkout). */
  headSha: string | null;
  /** The confidence score 0-5 a completed review reports; null until then. */
  confidence: number | null;
  verdict?: string;
  findings: InlineFinding[];
  outsideDiff: Finding[];
  /** The tier a completed review ran at; absent until then, when the view shows BASE. */
  tier?: ReviewTier;
  createdAt: string;
  updatedAt: string;
};

const fileName = 'created-code-reviews.json';

/** A missing file is an empty list; a damaged one throws so requests fail closed (500). */
function readRecords(): CreatedReviewRecord[] {
  const path = join(dataDir, fileName);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let value: { version?: unknown; reviews?: unknown } | null;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON.`);
  }
  if (value?.version !== 1 || !Array.isArray(value.reviews)) throw new Error(`${path} is damaged.`);
  // Tighten a file someone loosened by hand; it holds review inputs an operator may not want shared.
  if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  // Records written before headSha, confidence and findings were kept read as having none.
  return (value.reviews as CreatedReviewRecord[]).map((review) => ({
    ...review,
    headSha: review.headSha ?? null,
    confidence: review.confidence ?? null,
    findings: review.findings ?? [],
    outsideDiff: review.outsideDiff ?? [],
  }));
}

function writeRecords(reviews: CreatedReviewRecord[]) {
  const path = join(dataDir, fileName);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, JSON.stringify({ version: 1, reviews, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}

/** Every created review, oldest first. */
export function listCreatedReviewRecords(): CreatedReviewRecord[] {
  return readRecords();
}

export function findCreatedReviewRecord(id: string): CreatedReviewRecord | undefined {
  return readRecords().find((review) => review.id === id);
}

export function insertCreatedReview(record: CreatedReviewRecord): void {
  writeRecords([...readRecords(), record]);
}

/** Applies one patch to several records in a single write. */
export function updateCreatedReviews(ids: ReadonlySet<string>, patch: Partial<CreatedReviewRecord>): void {
  if (!ids.size) return;
  writeRecords(readRecords().map((review) => (ids.has(review.id) ? { ...review, ...patch } : review)));
}

/** Returns the updated record, or undefined when no review has this id. */
export function updateCreatedReview(id: string, patch: Partial<CreatedReviewRecord>): CreatedReviewRecord | undefined {
  const reviews = readRecords();
  const index = reviews.findIndex((review) => review.id === id);
  if (index === -1) return undefined;
  const updated = { ...reviews[index], ...patch };
  reviews[index] = updated;
  writeRecords(reviews);
  return updated;
}
