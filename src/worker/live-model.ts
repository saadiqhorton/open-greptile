import type { Job, ReviewStageName } from './types.ts';
import type { ModelTextChannel } from '../review/types.ts';

/** Bound on each worker-local live stream; older text is dropped from the front. */
export const LIVE_MODEL_CHANNEL_LIMIT = 8_000;
/** Total character budget across the reasoning and content streams. */
export const LIVE_MODEL_TEXT_LIMIT = LIVE_MODEL_CHANNEL_LIMIT * 2;

export type LiveModelPhase = 'waiting' | 'reasoning' | 'content' | 'repairing';

export interface LiveModelSnapshot {
  stage: ReviewStageName;
  phase: LiveModelPhase;
  /** Model thinking/reasoning stream, kept separate from the final structured content. */
  reasoning: string;
  /** Final model content stream (usually a JSON review object). */
  content: string;
  updatedAt: number;
  startedAt: number;
  stageStartedAt: number;
  attempt?: number;
  /** 0 during the first pass; increments when the model is asked to repair a rejected response. */
  repairAttempt: number;
  active: boolean;
  truncated: boolean;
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
    reasoning: '',
    content: '',
    updatedAt: now,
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
  state.updatedAt = Date.now();
  if (reset) {
    state.reasoning = '';
    state.content = '';
    state.truncated = false;
    state.repairAttempt += 1;
    state.phase = 'repairing';
  }
  if (!text) return;
  const combined = state[channel] + text;
  const bounded = trimTail(combined);
  state[channel] = bounded.text;
  state.truncated = state.truncated || bounded.truncated;
  // Content wins once it starts; reasoning-only output stays in its own phase.
  state.phase = state.content ? 'content' : state.reasoning ? 'reasoning' : state.phase;
}

export function clearLiveModel(key: string) {
  liveModels.delete(key);
}

/** Undefined after the job ends; only the in-memory worker state is read. */
export function liveModelSnapshot(key: string): LiveModelSnapshot | undefined {
  const state = liveModels.get(key);
  if (!state) return undefined;
  const reasoning = trimTail(scrubSecrets(state.reasoning));
  const content = trimTail(scrubSecrets(state.content));
  return {
    ...state,
    reasoning: reasoning.text,
    content: content.text,
    truncated: state.truncated || reasoning.truncated || content.truncated,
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
    reasoning: '',
    content: '',
    updatedAt,
    startedAt: updatedAt,
    stageStartedAt: updatedAt,
    ...(job.attempts === undefined ? {} : { attempt: job.attempts }),
    repairAttempt: 0,
    active: false,
    truncated: false,
  };
}
