import { describe, expect, it } from 'vitest';
import { analyticsReport } from './analytics.ts';
import { readPull, type AutoApproveClient } from './auto-approve.ts';

describe('regressions from pull request review', () => {
  it('refuses an analytics range too long to bucket by day', () => {
    expect(() => analyticsReport([], { from: '1000-01-01', to: '2026-01-01' })).toThrow(RangeError);
  });

  it('reads the pull request with unknown paths when the changed-files request fails, so dismissal still runs', async () => {
    const client = {
      getPull: async () => ({ data: { head: { sha: 'a'.repeat(40) }, state: 'open', draft: false, labels: [], title: 'x' } }),
      listFiles: async () => { throw new Error('502'); },
    } as unknown as AutoApproveClient;
    const pull = await readPull(client, { owner: 'acme', repo: 'app', number: 1 }, { enabled: true, filters: { excludePaths: ['src/auth/'] } });
    expect(pull).toMatchObject({ headSha: 'a'.repeat(40), open: true, paths: undefined });
  });
});
