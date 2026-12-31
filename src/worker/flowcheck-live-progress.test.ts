import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsStore } from '../flowcheck/settings-store.ts';
import type { FlowcheckRun, RunSettingsOverrides } from '../flowcheck/types.ts';
import type { FlowcheckPublishClient, FlowcheckCommentRecord } from './flowcheck-publish.ts';
import type { Job } from './types.ts';

const runtime = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock('./config.ts', () => ({ dataDir: '/unused', github: { success: false } }));
vi.mock('./flowcheck-service.ts', () => ({ getFlowcheckService: () => runtime.service }));
vi.mock('./status.ts', () => ({ resolvePublicUrl: () => 'https://review.example.test/' }));
import { runFlowcheckForJob, startFlowcheckForPull } from './flowcheck-hook.ts';

const HEAD = 'a'.repeat(40);
const BOT = 'opengreptile[bot]';
const job: Job = {
  id: 'review-1', generation: 1, owner: 'acme', repo: 'app', number: 7, head: HEAD,
  installationId: 1, status: 'running', createdAt: 1,
};
const terminal: FlowcheckRun = {
  id: 'run-1', owner: 'acme', repo: 'app', number: 7, head: HEAD,
  status: 'passed', flowCount: 2, passedCount: 2, failedCount: 0,
  startedAt: 1, finishedAt: 2, trigger: 'pull_request',
  results: {
    setup: { status: 'passed' },
    flows: [
      { flowId: 'checkout', title: 'Checkout', status: 'passed', attempts: [], durationMs: 10 },
      { flowId: 'settings', title: 'Settings', status: 'passed', attempts: [], durationMs: 10 },
    ],
  },
};
type Observer = (run: FlowcheckRun) => void | Promise<void>;
let root: string;
let db: DatabaseSync;
let settings: SettingsStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'opengreptile-live-progress-'));
  db = new DatabaseSync(join(root, 'settings.db'));
  settings = new SettingsStore(db);
  vi.stubEnv('GITHUB_BOT_LOGIN', BOT);
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** Stateful remote-comment protocol: subsequent writes must update the same bot-owned record. */
function remoteComments() {
  const comments: FlowcheckCommentRecord[] = [];
  const writes: string[] = [];
  const client: FlowcheckPublishClient = {
    listComments: async () => ({ data: comments }),
    createComment: async ({ body }) => {
      comments.push({ id: 1, body, user: { login: BOT } });
      writes.push(body);
    },
    updateComment: async ({ comment_id, body }) => {
      const comment = comments.find((item) => item.id === comment_id);
      if (!comment) throw new Error('cannot update a missing comment');
      comment.body = body;
      writes.push(body);
    },
    getPullRequest: async () => ({ data: { head: { sha: HEAD }, base: { sha: 'b'.repeat(40) } } }),
    listCheckRuns: async () => ({ data: { check_runs: [] } }),
    createCheckRun: async () => undefined,
  };
  return { client, comments, writes };
}

async function emitLifecycle(observer: Observer | undefined) {
  const running: FlowcheckRun = { ...terminal, status: 'running', finishedAt: undefined };
  await observer?.(running);
  const progress = { ...running, progress: { done: 1, total: 2, current: 'Checkout @team | flow' } };
  await observer?.(progress);
  await observer?.(progress); // Identical notifications must not duplicate a remote write.
  await observer?.(terminal);
  await observer?.(running); // A late callback cannot overwrite the verdict.
}

async function publish(trigger: 'review' | 'comment', client: FlowcheckPublishClient) {
  // Read the persisted row through a fresh SettingsStore, not an in-memory settings echo.
  runtime.service = {
    settings: new SettingsStore(db),
    evidence: { listArtifacts: async () => [] },
    run: async ({ onUpdate }: { onUpdate?: Observer }) => {
      await emitLifecycle(onUpdate);
      return terminal;
    },
    startRun: async ({ onUpdate }: { onUpdate?: Observer }) => {
      await emitLifecycle(onUpdate);
      return terminal.id;
    },
  };
  if (trigger === 'review') {
    await runFlowcheckForJob(job, {
      repositoryPath: '/unused', baseSha: 'b'.repeat(40), diffBaseSha: 'b'.repeat(40), headSha: HEAD,
    }, { client });
  } else {
    await startFlowcheckForPull({ owner: job.owner, repo: job.repo, number: job.number, commentId: '55', client });
  }
}

const cases: Array<{ name: string; organization?: RunSettingsOverrides; repository?: RunSettingsOverrides; live: boolean }> = [
  { name: 'default on', live: true },
  { name: 'organization off inherited by the repository', organization: { liveProgress: false }, live: false },
  { name: 'repository on overriding organization off', organization: { liveProgress: false }, repository: { liveProgress: true }, live: true },
  { name: 'repository off overriding organization on', organization: { liveProgress: true }, repository: { liveProgress: false }, live: false },
];

for (const trigger of ['review', 'comment'] as const) {
  describe(`${trigger} Flowcheck live publication`, () => {
    for (const scenario of cases) {
      it(`honors persisted ${scenario.name} without losing or overwriting results`, async () => {
        if (scenario.organization) settings.saveOverrides('*', scenario.organization, 10);
        if (scenario.repository) settings.saveOverrides('acme/app', scenario.repository, 11);
        const remote = remoteComments();
        await publish(trigger, remote.client);
        expect(remote.comments).toHaveLength(1);
        expect(remote.comments[0].body).toContain('All 2 flows passed.');
        if (scenario.live) {
          expect(remote.writes).toHaveLength(3);
          expect(remote.writes[0]).toContain('Flowcheck is running.');
          expect(remote.writes[1]).toContain('1 of 2 flows done');
          expect(remote.writes[1]).toContain('Checkout @\u200bteam');
          expect(remote.writes[1]).not.toContain('Checkout @team');
        } else {
          expect(remote.writes).toHaveLength(1);
          expect(remote.writes[0]).not.toContain('Flowcheck is running');
        }
        expect(remote.writes.at(-1)).toContain('All 2 flows passed.');
      });
    }

    it('applies a removed repository override to the next run instead of retaining its old value', async () => {
      settings.saveOverrides('*', { liveProgress: false }, 10);
      settings.saveOverrides('acme/app', { liveProgress: true }, 11);
      const first = remoteComments();
      await publish(trigger, first.client);
      expect(first.writes[0]).toContain('Flowcheck is running.');
      settings.saveOverrides('acme/app', {}, 12);
      const second = remoteComments();
      await publish(trigger, second.client);
      expect(second.writes).toHaveLength(1);
      expect(second.comments[0].body).toContain('All 2 flows passed.');
    });
  });
}
