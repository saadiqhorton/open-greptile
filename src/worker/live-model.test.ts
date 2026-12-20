import { afterEach, describe, expect, it } from 'vitest';
import type { Job } from './types.ts';
import {
  appendLiveModelText, clearLiveModel, LIVE_MODEL_TEXT_LIMIT, liveModelKey, liveModelSnapshot,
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
  it('tracks stage, attempt, text and bounds old output to the last 16k characters', () => {
    const key = liveModelKey(job);
    expect(liveModelSnapshot(key)).toBeUndefined();
    startLiveModel(key, 2);
    appendLiveModelText(key, 'hello', false, 2);
    setLiveModelStage(key, 'model');
    expect(liveModelSnapshot(key)).toMatchObject({
      stage: 'model', text: 'hello', attempt: 2, active: true, truncated: false,
    });

    appendLiveModelText(key, 'a'.repeat(LIVE_MODEL_TEXT_LIMIT - 10));
    appendLiveModelText(key, 'b'.repeat(20));
    const capped = liveModelSnapshot(key)!;
    expect(capped.text.length).toBeLessThanOrEqual(LIVE_MODEL_TEXT_LIMIT);
    expect(capped.text.endsWith('b'.repeat(10))).toBe(true);
    expect(capped.truncated).toBe(true);

    appendLiveModelText(key, '', true);
    appendLiveModelText(key, 'repaired');
    expect(liveModelSnapshot(key)).toMatchObject({ text: 'repaired', truncated: false });
    clearLiveModel(key);
    expect(liveModelSnapshot(key)).toBeUndefined();
  });

  it('reports active snapshots for the matching attempt and inactive snapshots after completion', () => {
    const key = liveModelKey(job);
    startLiveModel(key, 2);
    appendLiveModelText(key, 'live text', false, 2);
    expect(liveModelSnapshotForJob(job)).toMatchObject({ active: true, text: 'live text', attempt: 2 });
    expect(liveModelSnapshotForJob({ ...job, attempts: 3 })).toMatchObject({ active: false, text: '' });
    expect(liveModelSnapshotForJob({ ...job, status: 'completed' })).toMatchObject({ active: false, text: '' });
  });

  it('never exposes credential values in a snapshot', () => {
    process.env.TEST_API_KEY = 'super-secret-value-123';
    const key = liveModelKey(job);
    startLiveModel(key, 2);
    appendLiveModelText(key, 'prefix super-secret-value-123 suffix');
    const snapshot = liveModelSnapshot(key)!;
    expect(snapshot.text).toBe('prefix [redacted TEST_API_KEY] suffix');
    expect(snapshot.text).not.toContain('super-secret-value-123');
  });
});
