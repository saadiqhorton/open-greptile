import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { saveReviewTrigger, takeReviewTrigger } from './store.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({
  get dataDir() { state.dataDir ||= mkdtempSync(join(tmpdir(), 'og-draft-override-')); return state.dataDir; },
}));
afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

describe('draft override storage (TRIG-4)', () => {
  it('TRIG-4 keeps the draft override for the head until the run claims it, once', () => {
    const pull = { owner: 'example', repo: 'repo', number: 23, head: 'c'.repeat(40) };
    saveReviewTrigger({ ...pull, trigger: 'draft' });
    expect(takeReviewTrigger(pull)).toBe('draft');
    expect(takeReviewTrigger(pull)).toBeUndefined();
  });
});
