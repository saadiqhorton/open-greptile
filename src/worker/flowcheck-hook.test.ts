import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { EvidenceStore } from '../flowcheck/evidence.ts';
import { FLOWCHECK_COMMENT_MARKER } from '../flowcheck/publish-summary.ts';
import type { FlowcheckRun } from '../flowcheck/types.ts';
import { dataDir } from './config.ts';
import { runFlowcheckForJob, type FlowcheckCommentClient, type FlowcheckCommentRecord } from './flowcheck-hook.ts';
import type { Job } from './types.ts';

const runFlowcheck = vi.hoisted(() => vi.fn());

vi.mock('../flowcheck/runner.ts', () => ({ runFlowcheck }));
vi.mock('../flowcheck/changes.ts', () => ({ diffChangedLines: vi.fn(async () => []) }));
vi.mock('./config.ts', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  return {
    dataDir: mkdtempSync(joinPath(tmpdir(), 'flowcheck-hook-')),
    github: { success: false },
  };
});

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const RUN_ID = 'f0000000-0000-4000-8000-000000000001';
const BOT = 'open-greptile[bot]';
const ENV_KEYS = ['GITHUB_BOT_LOGIN', 'PUBLIC_URL', 'DASHBOARD_ALLOWED_HOSTS'] as const;

const job = {
  id: 'job-1',
  generation: 1,
  owner: 'acme',
  repo: 'app',
  number: 7,
  head: HEAD,
  installationId: 1,
  status: 'running',
  createdAt: 0,
} as Job;

const facts = { repositoryPath: '/unused/clone', baseSha: BASE, headSha: HEAD };

function run(overrides: Partial<FlowcheckRun> = {}): FlowcheckRun {
  return {
    id: RUN_ID,
    owner: 'acme',
    repo: 'app',
    number: 7,
    head: HEAD,
    status: 'passed',
    flowCount: 2,
    passedCount: 2,
    failedCount: 0,
    startedAt: 1,
    finishedAt: 2,
    trigger: 'pull_request',
    results: {
      setup: { status: 'passed' },
      flows: [
        {
          flowId: 'billing-upgrade',
          title: 'Billing upgrade',
          status: 'passed',
          attempts: [{ attempt: 1, status: 'passed', artifacts: ['billing-upgrade-1-screen.png'] }],
          durationMs: 10,
        },
        {
          flowId: 'login',
          title: 'Login',
          status: 'passed',
          attempts: [{ attempt: 1, status: 'passed', artifacts: [] }],
          durationMs: 5,
        },
      ],
    },
    ...overrides,
  };
}

type Query = {
  owner: string;
  repo: string;
  issue_number?: number;
  comment_id?: number;
  body?: string;
  per_page?: number;
  page?: number;
};

function fakeClient(comments: FlowcheckCommentRecord[] = []) {
  return {
    listComments: vi.fn(async (_query: Query) => ({ data: comments })),
    updateComment: vi.fn(async (_query: Query) => ({})),
    createComment: vi.fn(async (_query: Query) => ({})),
  };
}

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  vi.clearAllMocks();
  process.env.GITHUB_BOT_LOGIN = BOT;
  delete process.env.PUBLIC_URL;
  delete process.env.DASHBOARD_ALLOWED_HOSTS;
  runFlowcheck.mockResolvedValue(run());
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  vi.restoreAllMocks();
});

afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('runFlowcheckForJob', () => {
  it('runs for every job and posts no comment when the run is skipped and none exists yet', async () => {
    runFlowcheck.mockResolvedValue(run({ status: 'skipped', reason: 'no_config', flowCount: 0, passedCount: 0, results: undefined }));
    const client = fakeClient();

    const result = await runFlowcheckForJob(job, facts, { client });

    expect(runFlowcheck).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ flowcheckStatus: 'skipped', flowcheckFlowCount: 0, flowcheckPassedCount: 0 });
    expect(client.createComment).not.toHaveBeenCalled();
    expect(client.updateComment).not.toHaveBeenCalled();
  });

  it('updates an earlier comment when a later run is skipped, so old results do not stand', async () => {
    runFlowcheck.mockResolvedValue(run({ status: 'skipped', reason: 'no_flows', flowCount: 0, passedCount: 0, results: undefined }));
    const client = fakeClient([{ id: 13, body: `${FLOWCHECK_COMMENT_MARKER}\nold`, user: { login: BOT } }]);

    await runFlowcheckForJob(job, facts, { client });

    expect(client.createComment).not.toHaveBeenCalled();
    expect(client.updateComment.mock.calls[0][0]).toMatchObject({ comment_id: 13 });
    expect(client.updateComment.mock.calls[0][0].body).toContain('no flows matched this change');
  });

  it('creates the comment when no marker comment exists and returns the run counts', async () => {
    const client = fakeClient([{ id: 9, body: 'a human comment', user: { login: 'someone' } }]);

    const result = await runFlowcheckForJob(job, facts, { client });

    expect(result).toEqual({ flowcheckStatus: 'passed', flowcheckFlowCount: 2, flowcheckPassedCount: 2 });
    expect(client.updateComment).not.toHaveBeenCalled();
    expect(client.createComment).toHaveBeenCalledTimes(1);
    const body = client.createComment.mock.calls[0][0].body as string;
    expect(body.startsWith(FLOWCHECK_COMMENT_MARKER)).toBe(true);
    expect(body).toContain('All 2 flows passed.');
    expect(client.createComment.mock.calls[0][0]).toMatchObject({ owner: 'acme', repo: 'app', issue_number: 7 });
  });

  it('passes the head, base, paths, trigger and dashboard settings to the runner', async () => {
    const ask = vi.fn(async () => '[]');
    const overrides = { start: 'npm start', readyUrl: 'http://127.0.0.1:3000' };
    await runFlowcheckForJob(job, { ...facts, overrides }, { client: fakeClient(), ask });

    expect(runFlowcheck).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'acme',
        repo: 'app',
        number: 7,
        head: HEAD,
        baseSha: BASE,
        repositoryPath: '/unused/clone',
        trigger: 'pull_request',
        image: 'open-greptile-flowcheck:local',
        overrides,
        prepareSandbox: expect.any(Function),
        ask,
      }),
    );
  });

  it('updates the existing marker comment when the bot account wrote it', async () => {
    const client = fakeClient([
      { id: 11, body: `${FLOWCHECK_COMMENT_MARKER}\nold`, user: { login: BOT } },
    ]);

    const result = await runFlowcheckForJob(job, facts, { client });

    expect(result?.flowcheckStatus).toBe('passed');
    expect(client.createComment).not.toHaveBeenCalled();
    expect(client.updateComment).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'acme', repo: 'app', comment_id: 11 }),
    );
    expect(client.updateComment.mock.calls[0][0].body).toContain('All 2 flows passed.');
  });

  it('ignores a marker comment written by someone other than the bot account', async () => {
    const client = fakeClient([
      { id: 12, body: `${FLOWCHECK_COMMENT_MARKER}\nforged`, user: { login: 'mallory' } },
    ]);

    await runFlowcheckForJob(job, facts, { client });

    expect(client.updateComment).not.toHaveBeenCalled();
    expect(client.createComment).toHaveBeenCalledTimes(1);
  });

  it('names the evidence files of each flow in the comment', async () => {
    const evidence = new EvidenceStore(join(dataDir, 'flowcheck', 'evidence'));
    await evidence.saveArtifact(RUN_ID, 'billing-upgrade-1-screen.png', new Uint8Array([1, 2, 3]));
    const client = fakeClient();

    await runFlowcheckForJob(job, facts, { client });

    const body = client.createComment.mock.calls[0][0].body as string;
    expect(body).toContain('billing-upgrade-1-screen.png');
    await rm(join(dataDir, 'flowcheck', 'evidence', RUN_ID), { recursive: true, force: true });
  });

  it('links to the review on the public dashboard when the worker has a public address', async () => {
    process.env.PUBLIC_URL = 'https://review.example.com/';
    const client = fakeClient();

    await runFlowcheckForJob(job, facts, { client });

    expect(client.createComment.mock.calls[0][0].body).toContain('https://review.example.com/?review=job-1&tab=findings');
  });

  it('leaves the link out when the worker has no public address', async () => {
    const client = fakeClient();

    await runFlowcheckForJob(job, facts, { client });

    expect(client.createComment.mock.calls[0][0].body).not.toContain('dashboard');
  });

  it('keeps the run result when posting the comment fails, and logs one line without the body', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = fakeClient();
    client.listComments.mockRejectedValue(new Error('HTTP 502: bad gateway'));

    const result = await runFlowcheckForJob(job, facts, { client });

    expect(result).toEqual({ flowcheckStatus: 'passed', flowcheckFlowCount: 2, flowcheckPassedCount: 2 });
    expect(client.createComment).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0][0]);
    expect(line).toContain('could not post the PR comment');
    expect(line).not.toContain(FLOWCHECK_COMMENT_MARKER);
    expect(line).not.toContain('All 2 flows passed.');
  });

  it('returns an error result without throwing when the runner fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    runFlowcheck.mockRejectedValue(new Error('docker is not running'));
    const client = fakeClient();

    const result = await runFlowcheckForJob(job, facts, { client });

    expect(result).toEqual({ flowcheckStatus: 'error', flowcheckFlowCount: 0, flowcheckPassedCount: 0 });
    expect(client.createComment).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('returns the failed counts from the run', async () => {
    runFlowcheck.mockResolvedValue(run({ status: 'failed', failedCount: 1, passedCount: 1 }));

    const result = await runFlowcheckForJob(job, facts, { client: fakeClient() });

    expect(result).toEqual({ flowcheckStatus: 'failed', flowcheckFlowCount: 2, flowcheckPassedCount: 1 });
  });
});
