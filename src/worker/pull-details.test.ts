import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { deleteRepositoryData, savePullDetails, withPullDetails } from './store.ts';
import type { Job } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({
  get dataDir() { state.dataDir ||= mkdtempSync(join(tmpdir(), 'og-pull-details-')); return state.dataDir; },
}));
afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

const job = (number: number) => ({ id: `job-${number}`, owner: 'Acme', repo: 'App', number }) as unknown as Job;

describe('pull request details of coordinator jobs', () => {
  it('fills the title, author and base branch a reviewed pull request had, until its data is deleted', () => {
    savePullDetails('acme/app', 4, { title: 'Add retries', author: 'ada', baseBranch: 'main' });
    const [known, unknown] = withPullDetails([job(4), job(5)]);
    expect(known).toMatchObject({ title: 'Add retries', author: 'ada', baseBranch: 'main' });
    expect(unknown).toEqual(job(5));
    deleteRepositoryData('acme/app');
    expect(withPullDetails([job(4)])).toEqual([job(4)]);
  });
});
