import type { Job, ReviewStageName } from './types.ts';
import type { ModelBatchProgress, ModelTextChannel, ReviewerProgress } from '../review/types.ts';

/** Bound on the worker-local final response stream. */
export const LIVE_MODEL_CHANNEL_LIMIT = 8_000;

export type LiveModelPhase = 'waiting' | 'content' | 'repairing';

export interface LiveModelSnapshot {
  stage: ReviewStageName;
  phase: LiveModelPhase;
  /** Final model content stream (usually a JSON review object). */
  content: string;
  updatedAt: number;
  /** Latest model callback or progress transition, including callbacks with no safe content. */
  lastActivityAt: number;
  startedAt: number;
  stageStartedAt: number;
  attempt?: number;
  /** 0 during the first pass; increments when the model is asked to repair a rejected response. */
  repairAttempt: number;
  active: boolean;
  truncated: boolean;
  modelProgress?: ModelBatchProgress;
  reviewerProgress?: ReviewerProgress;
}

interface LiveModelState extends LiveModelSnapshot {}

const liveModels = new Map<string, LiveModelState>();

export function liveModelKey(job: Pick<Job, 'id' | 'generation'>) {
  return `${job.id}:${job.generation}`;
}

function trimTail(text: string, limit = LIVE_MODEL_CHANNEL_LIMIT) {
  if (text.length <= limit) return { text, truncated: false };
  let tail = text.slice(text.length - limit);
  // Do not leave half of a UTF-16 surrogate pair at the start.
  const first = tail.charCodeAt(0);
  if (first >= 0xDC00 && first <= 0xDFFF) tail = tail.slice(1);
  return { text: tail, truncated: true };
}

function scrubSecrets(text: string) {
  let value = text;
  for (const [name, secret] of Object.entries(process.env)) {
    if (!secret || secret.length < 6 || !/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|PASSWD)/i.test(name)) continue;
    value = value.split(secret).join(`[redacted ${name}]`);
  }
  return value
    .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, '[redacted github token]')
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, '[redacted github token]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted private key]');
}

export function startLiveModel(key: string, attempt?: number) {
  const now = Date.now();
  liveModels.set(key, {
    stage: 'fetch',
    phase: 'waiting',
    content: '',
    updatedAt: now,
    lastActivityAt: now,
    startedAt: now,
    stageStartedAt: now,
    ...(attempt === undefined ? {} : { attempt }),
    repairAttempt: 0,
    active: true,
    truncated: false,
  });
}

export function setLiveModelStage(key: string, stage: ReviewStageName) {
  const state = liveModels.get(key);
  if (!state) return;
  const now = Date.now();
  if (state.stage !== stage) {
    state.stage = stage;
    state.stageStartedAt = now;
  }
  state.updatedAt = now;
  state.lastActivityAt = now;
}

export function updateLiveModelBatchProgress(key: string, progress: ModelBatchProgress) {
  const state = liveModels.get(key);
  if (!state) return;
  const now = Date.now();
  state.modelProgress = { ...progress };
  state.updatedAt = now;
  state.lastActivityAt = now;
}

const LIVE_REVIEWER_DIFF_LIMIT_BYTES = 12 * 1024;

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let result = '';
  let usedBytes = 0;
  for (const character of value) {
    const bytes = Buffer.byteLength(character, 'utf8');
    if (usedBytes + bytes > maxBytes) break;
    result += character;
    usedBytes += bytes;
  }
  return result;
}

/** Store only bounded, structured review progress in this worker's memory. */
export function updateLiveModelReviewerProgress(key: string, progress: ReviewerProgress) {
  const state = liveModels.get(key);
  if (!state) return;
  let activeDiffBudget = LIVE_REVIEWER_DIFF_LIMIT_BYTES;
  const activeDiffs: ReviewerProgress['activeDiffs'] = [];
  for (const entry of progress.activeDiffs) {
    if (activeDiffBudget <= 0) break;
    const path = truncateUtf8(scrubSecrets(entry.path), Math.min(512, activeDiffBudget));
    const pathBytes = Buffer.byteLength(path, 'utf8');
    const diff = truncateUtf8(scrubSecrets(entry.diff), activeDiffBudget - pathBytes);
    const diffBytes = Buffer.byteLength(diff, 'utf8');
    if (!pathBytes && !diffBytes) continue;
    activeDiffs.push({ path, diff });
    activeDiffBudget -= pathBytes + diffBytes;
  }
  const totalFiles = Math.max(0, Math.floor(progress.totalFiles));
  const reviewerProgress: ReviewerProgress = {
    totalFiles,
    files: progress.files.slice(0, 300).map((path) => truncateUtf8(scrubSecrets(path), 512)),
    activeFiles: progress.activeFiles.slice(0, 300).map((path) => truncateUtf8(scrubSecrets(path), 512)),
    reviewedFileCount: Math.min(totalFiles, Math.max(0, Math.floor(progress.reviewedFileCount))),
    reviewedFiles: progress.reviewedFiles.slice(0, 300).map((path) => truncateUtf8(scrubSecrets(path), 512)),
    draftFindings: progress.draftFindings.slice(0, 5).map((finding) => ({
      path: truncateUtf8(scrubSecrets(finding.path), 512),
      line: Math.max(0, Math.floor(finding.line)),
      severity: finding.severity,
      title: truncateUtf8(scrubSecrets(finding.title), 180),
      body: truncateUtf8(scrubSecrets(finding.body), 2_000),
      ...(finding.suggestion ? { suggestion: truncateUtf8(scrubSecrets(finding.suggestion), 1_000) } : {}),
    })),
    activeDiffs,
  };
  const now = Date.now();
  state.reviewerProgress = reviewerProgress;
  state.updatedAt = now;
  state.lastActivityAt = now;
}

export function recordLiveModelActivity(key: string) {
  const state = liveModels.get(key);
  if (!state) return;
  const now = Date.now();
  state.updatedAt = now;
  state.lastActivityAt = now;
}

export function appendLiveModelText(
  key: string,
  text: string,
  reset = false,
  attempt?: number,
  channel: ModelTextChannel = 'content',
) {
  const state = liveModels.get(key);
  if (!state) return;
  if (attempt !== undefined) state.attempt = attempt;
  const now = Date.now();
  state.updatedAt = now;
  state.lastActivityAt = now;
  if (reset) {
    state.content = '';
    state.truncated = false;
    state.repairAttempt += 1;
    state.phase = 'repairing';
  }
  // Multi-batch callbacks are activity-only: never retain their content or reasoning.
  if (state.modelProgress && state.modelProgress.total > 1) return;
  // Reasoning is sensitive and never retained. Its callback only updates activity.
  if (channel === 'reasoning') {
    // Keep the existing safe phase; activity is represented by lastActivityAt.
    return;
  }
  if (!text) return;
  const bounded = trimTail(scrubSecrets(state.content + text));
  state.content = bounded.text;
  state.truncated = state.truncated || bounded.truncated;
  state.phase = 'content';
}

export function clearLiveModel(key: string) {
  liveModels.delete(key);
}

/** Undefined after the job ends; only the in-memory worker state is read. */
export function liveModelSnapshot(key: string): LiveModelSnapshot | undefined {
  const state = liveModels.get(key);
  if (!state) return undefined;
  const content = trimTail(scrubSecrets(state.content));
  return {
    ...state,
    content: content.text,
    truncated: state.truncated || content.truncated,
  };
}

/** Snapshot for the authenticated dashboard route; inactive when no live state remains. */
export function liveModelSnapshotForJob(job: Job): LiveModelSnapshot {
  const state = job.status === 'running' ? liveModels.get(liveModelKey(job)) : undefined;
  if (state && (state.attempt === undefined || job.attempts === undefined || state.attempt === job.attempts)) {
    const snapshot = liveModelSnapshot(liveModelKey(job))!;
    return { ...snapshot, active: true };
  }
  const progress = (job as Job & { progress?: { stage?: ReviewStageName } }).progress;
  const updatedAt = job.updatedAt ?? job.createdAt;
  return {
    stage: progress?.stage ?? 'fetch',
    phase: 'waiting',
    content: '',
    updatedAt,
    lastActivityAt: updatedAt,
    startedAt: updatedAt,
    stageStartedAt: updatedAt,
    ...(job.attempts === undefined ? {} : { attempt: job.attempts }),
    repairAttempt: 0,
    active: false,
    truncated: false,
  };
}
