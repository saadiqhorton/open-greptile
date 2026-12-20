import { afterEach, describe, expect, it } from 'vitest';
import type { Job } from './types.ts';
import {
  appendLiveModelText, clearLiveModel, LIVE_MODEL_CHANNEL_LIMIT, liveModelKey, liveModelSnapshot,
  liveModelSnapshotForJob, setLiveModelStage, startLiveModel,
} from './live-model.ts';

const job: Job = {
  id: 'job-1', generation: 2, owner: 'acme', repo: 'app', number: 7, head: 'a'.repeat(40),
  installationId: 1, status: 'running', createdAt: 1000, updatedAt: 1500, attempts: 2,
};

afterEach(() => {
  clearLiveModel(liveModelKey(job));
  delete process.env.TEST_API_KEY;
});

describe('worker-local live model state', () => {
  it('tracks stage, attempt, repair phases and separate bounded reasoning/content streams', () => {
    const key = liveModelKey(job);
    expect(liveModelSnapshot(key)).toBeUndefined();
    startLiveModel(key, 2);
    expect(liveModelSnapshot(key)).toMatchObject({
      stage: 'fetch', phase: 'waiting', reasoning: '', content: '', attempt: 2, repairAttempt: 0,
      active: true, truncated: false,
    });
    appendLiveModelText(key, 'Checking the retry path.', false, 2, 'reasoning');
    setLiveModelStage(key, 'model');
    expect(liveModelSnapshot(key)).toMatchObject({
      stage: 'model', phase: 'reasoning', reasoning: 'Checking the retry path.', content: '', attempt: 2,
    });

    appendLiveModelText(key, '{"summary":"Hello"}', false, 2, 'content');
    expect(liveModelSnapshot(key)).toMatchObject({
      phase: 'content', reasoning: 'Checking the retry path.', content: '{"summary":"Hello"}',
    });

    appendLiveModelText(key, 'a'.repeat(LIVE_MODEL_CHANNEL_LIMIT - 10), false, 2, 'reasoning');
    appendLiveModelText(key, 'b'.repeat(20), false, 2, 'reasoning');
    const capped = liveModelSnapshot(key)!;
    expect(capped.reasoning.length).toBeLessThanOrEqual(LIVE_MODEL_CHANNEL_LIMIT);
    expect(capped.reasoning.endsWith('b'.repeat(10))).toBe(true);
    expect(capped.content).toBe('{"summary":"Hello"}');
    expect(capped.truncated).toBe(true);

    appendLiveModelText(key, '', true);
    expect(liveModelSnapshot(key)).toMatchObject({
      phase: 'repairing', reasoning: '', content: '', repairAttempt: 1, truncated: false,
    });
    appendLiveModelText(key, '{"summary":"repaired"}', false, 2, 'content');
    expect(liveModelSnapshot(key)).toMatchObject({
      phase: 'content', reasoning: '', content: '{"summary":"repaired"}', repairAttempt: 1,
    });
    clearLiveModel(key);
    expect(liveModelSnapshot(key)).toBeUndefined();
  });

  it('records stage start time and reports active snapshots for the matching attempt', () => {
    const key = liveModelKey(job);
    startLiveModel(key, 2);
    appendLiveModelText(key, 'live reasoning', false, 2, 'reasoning');
    expect(liveModelSnapshotForJob(job)).toMatchObject({
      active: true, reasoning: 'live reasoning', content: '', attempt: 2, repairAttempt: 0,
      startedAt: expect.any(Number), stageStartedAt: expect.any(Number),
    });
    expect(liveModelSnapshotForJob({ ...job, attempts: 3 })).toMatchObject({
      active: false, reasoning: '', content: '', phase: 'waiting', repairAttempt: 0,
    });
    expect(liveModelSnapshotForJob({ ...job, status: 'completed' })).toMatchObject({
      active: false, reasoning: '', content: '', phase: 'waiting',
    });
  });

  it('never exposes credential values in either snapshot stream', () => {
    process.env.TEST_API_KEY = 'super-secret-value-123';
    const key = liveModelKey(job);
    startLiveModel(key, 2);
    appendLiveModelText(key, 'reasoning super-secret-value-123 suffix', false, 2, 'reasoning');
    appendLiveModelText(key, 'content super-secret-value-123 suffix', false, 2, 'content');
    const snapshot = liveModelSnapshot(key)!;
    expect(snapshot.reasoning).toBe('reasoning [redacted TEST_API_KEY] suffix');
    expect(snapshot.content).toBe('content [redacted TEST_API_KEY] suffix');
    expect(snapshot.reasoning).not.toContain('super-secret-value-123');
    expect(snapshot.content).not.toContain('super-secret-value-123');
  });
});
