import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job } from './types.ts';
import {
  appendLiveModelText, clearLiveModel, LIVE_MODEL_CHANNEL_LIMIT, liveModelKey, liveModelSnapshot,
  liveModelSnapshotForJob, setLiveModelStage, startLiveModel, updateLiveModelReviewerProgress,
} from './live-model.ts';

const job: Job = {
  id: 'job-1', generation: 2, owner: 'acme', repo: 'app', number: 7, head: 'a'.repeat(40),
  installationId: 1, status: 'running', createdAt: 1000, updatedAt: 1500, attempts: 2,
};

afterEach(() => {
  vi.useRealTimers();
  clearLiveModel(liveModelKey(job));
  delete process.env.TEST_API_KEY;
});

describe('worker-local live model state', () => {
  it('tracks stage and repair phases while never retaining reasoning text', () => {
    const key = liveModelKey(job);
    expect(liveModelSnapshot(key)).toBeUndefined();
    startLiveModel(key, 2);
    const initial = liveModelSnapshot(key)!;
    expect(initial).toMatchObject({
      stage: 'fetch', phase: 'waiting', content: '', attempt: 2, repairAttempt: 0,
      active: true, truncated: false,
    });
    expect(Object.hasOwn(initial, 'reasoning')).toBe(false);
    appendLiveModelText(key, 'Checking the retry path.', false, 2, 'reasoning');
    setLiveModelStage(key, 'model');
    const afterReasoning = liveModelSnapshot(key)!;
    expect(afterReasoning).toMatchObject({
      stage: 'model', phase: 'waiting', content: '', attempt: 2,
    });
    expect(Object.hasOwn(afterReasoning, 'reasoning')).toBe(false);
    expect(JSON.stringify(afterReasoning)).not.toContain('Checking the retry path.');

    appendLiveModelText(key, '{"summary":"Hello"}', false, 2, 'content');
    expect(liveModelSnapshot(key)).toMatchObject({
      phase: 'content', content: '{"summary":"Hello"}',
    });

    appendLiveModelText(key, 'a'.repeat(LIVE_MODEL_CHANNEL_LIMIT - 10), false, 2, 'content');
    appendLiveModelText(key, 'b'.repeat(20), false, 2, 'content');
    const capped = liveModelSnapshot(key)!;
    expect(capped.content.length).toBeLessThanOrEqual(LIVE_MODEL_CHANNEL_LIMIT);
    expect(capped.content.endsWith('b'.repeat(10))).toBe(true);
    expect(capped.truncated).toBe(true);

    appendLiveModelText(key, '', true);
    expect(liveModelSnapshot(key)).toMatchObject({
      phase: 'repairing', content: '', repairAttempt: 1, truncated: false,
    });
    appendLiveModelText(key, '{"summary":"repaired"}', false, 2, 'content');
    expect(liveModelSnapshot(key)).toMatchObject({
      phase: 'content', content: '{"summary":"repaired"}', repairAttempt: 1,
    });
    clearLiveModel(key);
    expect(liveModelSnapshot(key)).toBeUndefined();
  });

  it('advances safe activity time on reasoning callbacks and reports active snapshots only for the matching attempt', () => {
    const key = liveModelKey(job);
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    startLiveModel(key, 2);
    const started = liveModelSnapshot(key)!;
    vi.setSystemTime(1_010);
    appendLiveModelText(key, 'private reasoning that must not be retained', false, 2, 'reasoning');
    const reasoningSnapshot = liveModelSnapshot(key)!;
    expect(reasoningSnapshot.lastActivityAt).toBeGreaterThan(started.lastActivityAt);
    expect(reasoningSnapshot).toMatchObject({ phase: 'waiting', content: '' });
    expect(Object.hasOwn(reasoningSnapshot, 'reasoning')).toBe(false);
    expect(JSON.stringify(reasoningSnapshot)).not.toContain('private reasoning that must not be retained');
    expect(liveModelSnapshotForJob(job)).toMatchObject({
      active: true, content: '', phase: 'waiting', attempt: 2, repairAttempt: 0,
      lastActivityAt: reasoningSnapshot.lastActivityAt,
      startedAt: expect.any(Number), stageStartedAt: expect.any(Number),
    });
    expect(liveModelSnapshotForJob({ ...job, attempts: 3 })).toMatchObject({
      active: false, content: '', phase: 'waiting', repairAttempt: 0,
    });
    expect(liveModelSnapshotForJob({ ...job, status: 'completed' })).toMatchObject({
      active: false, content: '', phase: 'waiting',
    });
  });

  it('never retains or exposes reasoning or credential values', () => {
    process.env.TEST_API_KEY = 'super-secret-value-123';
    const key = liveModelKey(job);
    startLiveModel(key, 2);
    appendLiveModelText(key, 'reasoning super-secret-value-123 suffix', false, 2, 'reasoning');
    appendLiveModelText(key, 'content super-secret-value-123 suffix', false, 2, 'content');
    const snapshot = liveModelSnapshot(key)!;
    expect(Object.hasOwn(snapshot, 'reasoning')).toBe(false);
    expect(snapshot.content).toBe('content [redacted TEST_API_KEY] suffix');
    expect(snapshot.content).not.toContain('super-secret-value-123');
  });

  it('keeps exact file coverage while bounding the path list', () => {
    const key = liveModelKey(job);
    startLiveModel(key, 2);
    const paths = Array.from({ length: 301 }, (_, index) => `src/file-${index}.ts`);
    updateLiveModelReviewerProgress(key, {
      totalFiles: paths.length,
      files: paths,
      activeFiles: [],
      reviewedFileCount: paths.length,
      reviewedFiles: paths,
      draftFindings: [],
      activeDiffs: [],
    });

    const snapshot = liveModelSnapshot(key)!;
    expect(snapshot.reviewerProgress?.reviewedFileCount).toBe(301);
    expect(snapshot.reviewerProgress?.reviewedFiles).toHaveLength(300);
  });
});
