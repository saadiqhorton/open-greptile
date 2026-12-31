import { describe, expect, it } from 'vitest';
import {
  applyAutoApproval,
  decideAutoApproval,
  mergeAutoApprovePolicies,
  readPull,
  strictestAutoApprovePolicy,
  type ApprovalPolicy,
  type AutoApproveClient,
  type AutoApprovalInput,
  type PullSnapshot,
} from './auto-approve.ts';

const review = { verdict: 'clean', confidence: 5, findings: [], outsideDiff: [], coverage: [] } as unknown as AutoApprovalInput['review'];

function pull(overrides: Partial<PullSnapshot> = {}): PullSnapshot {
  return {
    headSha: 'sha1',
    open: true,
    merged: false,
    draft: false,
    repository: 'acme/app',
    paths: ['src/a.ts'],
    facts: { labels: ['ready'], author: 'alice', baseBranch: 'main', title: 'Add feature', description: 'body' } as PullSnapshot['facts'],
    ...overrides,
  };
}

function decide(filters: NonNullable<ApprovalPolicy['filters']>, overrides: Partial<PullSnapshot> = {}) {
  return decideAutoApproval({
    policy: { enabled: true, filters },
    review,
    reviewedHead: 'sha1',
    pull: pull(overrides),
    reviewFilter: () => undefined,
  });
}

describe('approval filters (APPR-16, APPR-22 to APPR-29)', () => {
  it('APPR-16: a failing approval filter withholds approval with its own reason', () => {
    expect(decide({ includeAuthors: ['bob'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
  });

  it('APPR-22: include authors approve only the listed logins, case-insensitively', () => {
    expect(decide({ includeAuthors: ['ALICE'] })).toMatchObject({ approve: true });
    expect(decide({ includeAuthors: ['bob', 'dev-*'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
  });

  it('APPR-23: exclude authors withhold approval for matching logins', () => {
    expect(decide({ excludeAuthors: ['release-*'] })).toMatchObject({ approve: true });
    expect(decide({ excludeAuthors: ['ali*'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
  });

  it('APPR-24: include paths need every changed file under a listed path, and renames count both sides', () => {
    expect(decide({ includePaths: ['src/'] })).toMatchObject({ approve: true });
    expect(decide({ includePaths: ['src/'] }, { paths: ['src/a.ts', 'docs/b.md'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
    expect(decide({ includePaths: ['src/'] }, { paths: ['src/new.ts', 'docs/old.md'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
  });

  it('APPR-25: exclude paths withhold a PR that touches an excluded directory or glob', () => {
    expect(decide({ excludePaths: ['src/auth'] }, { paths: ['src/billing/x.ts'] })).toMatchObject({ approve: true });
    expect(decide({ excludePaths: ['src/auth'] }, { paths: ['src/auth/token.ts'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
    expect(decide({ excludePaths: ['*.lock'] }, { paths: ['yarn.lock'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
  });

  it('APPR-26: include branches limit approval to the listed base branches, and exclude branches withhold', () => {
    expect(decide({ includeBranches: ['main', 'develop'] })).toMatchObject({ approve: true });
    expect(decide({ includeBranches: ['develop'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
    expect(decide({ excludeBranches: ['main'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
  });

  it('APPR-27: labels need a matching label, and disabled labels withhold', () => {
    expect(decide({ labels: ['ready*'] })).toMatchObject({ approve: true });
    expect(decide({ labels: ['needs-review'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
    expect(decide({ disabledLabels: ['ready'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
  });

  it('APPR-28: keywords match the title or description, and ignore keywords withhold', () => {
    expect(decide({ includeKeywords: 'FEATURE' })).toMatchObject({ approve: true });
    expect(decide({ includeKeywords: 'migration' })).toMatchObject({ approve: false, reason: 'approval_filtered' });
    expect(decide({ ignoreKeywords: 'body' })).toMatchObject({ approve: false, reason: 'approval_filtered' });
  });

  it('APPR-29: include and exclude repositories are matched against owner/repo', () => {
    expect(decide({ includeRepositories: ['acme/*'] })).toMatchObject({ approve: true });
    expect(decide({ includeRepositories: ['other/*'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
    expect(decide({ excludeRepositories: ['acme/app'] })).toMatchObject({ approve: false, reason: 'approval_filtered' });
  });
});

describe('approval filter inputs read from GitHub', () => {
  it('APPR-24: an unread changed-file list fails a path filter closed', async () => {
    const client = {
      getPull: async () => ({ data: { state: 'open', merged_at: null, draft: false, title: 't', body: '', user: { login: 'alice' }, base: { ref: 'main' }, head: { sha: 'sha1' }, labels: [] } }),
      listReviews: async () => [],
      createReview: async () => ({}),
      dismissReview: async () => ({}),
    } as unknown as AutoApproveClient;
    const policy: ApprovalPolicy = { enabled: true, filters: { includePaths: ['src/'] } };
    const snapshot = await readPull(client, { owner: 'acme', repo: 'app', number: 7 }, policy);
    expect(snapshot.paths).toBeUndefined();
    expect(snapshot.repository).toBe('acme/app');
    expect(decideAutoApproval({ policy, review, reviewedHead: 'sha1', pull: snapshot, reviewFilter: () => undefined })).toMatchObject({ approve: false, reason: 'approval_filtered' });
  });

  it('APPR-24: readPull lists changed files with previous names when path filters need them', async () => {
    const client = {
      getPull: async () => ({ data: { state: 'open', merged_at: null, draft: false, title: 't', body: '', user: { login: 'alice' }, base: { ref: 'main' }, head: { sha: 'sha1' }, labels: [] } }),
      listReviews: async () => [],
      listFiles: async () => [{ filename: 'src/new.ts', previous_filename: 'secret/old.ts' }],
      createReview: async () => ({}),
      dismissReview: async () => ({}),
    } as unknown as AutoApproveClient;
    const policy: ApprovalPolicy = { enabled: true, filters: { excludePaths: ['secret/'] } };
    const snapshot = await readPull(client, { owner: 'acme', repo: 'app', number: 7 }, policy);
    expect(snapshot.paths).toEqual(['src/new.ts', 'secret/old.ts']);
    expect(decideAutoApproval({ policy, review, reviewedHead: 'sha1', pull: snapshot, reviewFilter: () => undefined })).toMatchObject({ approve: false, reason: 'approval_filtered' });
  });

  it('APPR-24: applyAutoApproval re-reads the changed files before it writes an approval', async () => {
    process.env.GITHUB_BOT_LOGIN = 'opengreptile[bot]';
    const created: unknown[] = [];
    const client = {
      getPull: async () => ({ data: { state: 'open', merged_at: null, draft: false, title: 't', body: '', user: { login: 'alice' }, base: { ref: 'main' }, head: { sha: 'sha1' }, labels: [] } }),
      listReviews: async () => [],
      listFiles: async () => [{ filename: 'secret/x.ts' }],
      createReview: async (query: unknown) => { created.push(query); return {}; },
      dismissReview: async () => ({}),
    } as unknown as AutoApproveClient;
    const policy: ApprovalPolicy = { enabled: true, filters: { excludePaths: ['secret/'] } };
    const decision = decideAutoApproval({ policy, review, reviewedHead: 'sha1', pull: pull({ paths: ['src/a.ts'] }), reviewFilter: () => undefined });
    expect(decision).toMatchObject({ approve: true });
    const outcome = await applyAutoApproval(client, { owner: 'acme', repo: 'app', number: 7, head: 'sha1' }, decision);
    expect(outcome).toMatchObject({ approved: false, reason: 'approval_filtered' });
    expect(created).toEqual([]);
  });
});

describe('merging layers (APPR-14, APPR-15)', () => {
  it('APPR-14: layers merge stricter-wins, so enabled needs every set value true and the lowest riskCeiling wins', () => {
    const merged = mergeAutoApprovePolicies([{ enabled: true, riskCeiling: 'high' }, { enabled: false, riskCeiling: 'medium', filters: { labels: ['ready'] } }]);
    expect(merged).toMatchObject({ enabled: false, riskCeiling: 'medium', filterSets: [{ labels: ['ready'] }] });
    expect(mergeAutoApprovePolicies([{ enabled: true }, {}])).toMatchObject({ enabled: true });
    expect(mergeAutoApprovePolicies([undefined, undefined])).toBeUndefined();
  });

  it('APPR-15: across scopes, enabled needs every scope true and every scope\'s filters apply', () => {
    const resolved = strictestAutoApprovePolicy([
      { enabled: true, filterSets: [{ includeAuthors: ['alice'] }] },
      { enabled: true, riskCeiling: 'low', filters: { excludeAuthors: ['bot'] } },
    ]);
    expect(resolved).toEqual({ enabled: true, riskCeiling: 'low', filterSets: [{ includeAuthors: ['alice'] }, { excludeAuthors: ['bot'] }] });
    expect(strictestAutoApprovePolicy([{ enabled: true }, undefined]).enabled).toBe(false);
  });
});
