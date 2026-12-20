import type { Job, ReviewStageName } from './types.ts';

/** Bound on worker-local live model text; older text is dropped from the front. */
export const LIVE_MODEL_TEXT_LIMIT = 16_000;

export interface LiveModelSnapshot {
  stage: ReviewStageName;
  text: string;
  updatedAt: number;
  attempt?: number;
  active: boolean;
  truncated: boolean;
}

interface LiveModelState extends LiveModelSnapshot {}

const liveModels = new Map<string, LiveModelState>();

export function liveModelKey(job: Pick<Job, 'id' | 'generation'>) {
  return `${job.id}:${job.generation}`;
}

function trimTail(text: string) {
  if (text.length <= LIVE_MODEL_TEXT_LIMIT) return { text, truncated: false };
  let tail = text.slice(text.length - LIVE_MODEL_TEXT_LIMIT);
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
    .replace(/gh[sour]_[A-Za-z0-9]{16,}/g, '[redacted github token]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted private key]');
}

export function startLiveModel(key: string, attempt?: number) {
  liveModels.set(key, {
    stage: 'fetch', text: '', updatedAt: Date.now(),
    ...(attempt === undefined ? {} : { attempt }),
    active: true, truncated: false,
  });
}

export function setLiveModelStage(key: string, stage: ReviewStageName) {
  const state = liveModels.get(key);
  if (!state) return;
  state.stage = stage;
  state.updatedAt = Date.now();
}

export function appendLiveModelText(key: string, text: string, reset = false, attempt?: number) {
  const state = liveModels.get(key);
  if (!state) return;
  if (attempt !== undefined) state.attempt = attempt;
  state.updatedAt = Date.now();
  if (reset) {
    state.text = '';
    state.truncated = false;
  }
  if (!text) return;
  const combined = state.text + text;
  const bounded = trimTail(combined);
  state.text = bounded.text;
  state.truncated = state.truncated || bounded.truncated;
}

export function clearLiveModel(key: string) {
  liveModels.delete(key);
}

/** Undefined after the job ends; only the in-memory worker state is read. */
export function liveModelSnapshot(key: string): LiveModelSnapshot | undefined {
  const state = liveModels.get(key);
  if (!state) return undefined;
  const bounded = trimTail(scrubSecrets(state.text));
  return {
    ...state,
    text: bounded.text,
    truncated: state.truncated || bounded.truncated,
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
  return {
    stage: progress?.stage ?? 'fetch',
    text: '',
    updatedAt: job.updatedAt ?? job.createdAt,
    ...(job.attempts === undefined ? {} : { attempt: job.attempts }),
    active: false,
    truncated: false,
  };
}
