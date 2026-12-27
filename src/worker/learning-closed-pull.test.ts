import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { learnedSuppression } from '../review/preferences.ts';
import { learnFromClosedPull } from './jobs.ts';
import { listFeedbackVotes, listFindingStates } from './store.ts';
import { receiveWebhook } from './webhook.ts';
import type { PriorFinding } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({ get dataDir() { return state.dataDir; }, github: { success: false } }));
vi.mock('./remote.ts', () => ({ request: vi.fn(async () => ({ ok: true })), listJobs: vi.fn(async () => []) }));

beforeEach(() => { state.dataDir = mkdtempSync(join(tmpdir(), 'og-learning-closed-')); });
afterEach(() => rmSync(state.dataDir, { recursive: true, force: true }));

const pull = (number: number) => ({ installationId: 44, owner: 'acme', repo: `app-${number > 100 ? 'other' : 'main'}`, number });
const url = (number: number, id: number) => `https://github.com/acme/app/pull/${number}#discussion_r${id}`;
const thread = (number: number, id: number, category: string, over: Partial<PriorFinding> = {}): PriorFinding => ({
  url: url(number, id), path: 'src/a.ts', title: `Comment ${id}`, severity: 'P2', category, resolved: false, lineChanged: false, ...over,
});
const closed = (findings: PriorFinding[], feedback: Array<{ url: string; up: number; down: number }> = []) => async () => ({
  unresolved: [], findings, readFailed: false,
  feedback: feedback.map((vote) => ({ ...vote, title: 'Voted', path: 'src/a.ts' })),
});
const suppressed = () => [...learnedSuppression({ findings: listFindingStates('acme/app-main'), feedback: listFeedbackVotes('acme', 'app-main') }).types];

describe('learning from a closed pull request', () => {
  it('LEARN-5 suppresses a type after three comments were left alone on closed pull requests, not before', async () => {
    await learnFromClosedPull(pull(7), closed([thread(7, 1, 'style'), thread(7, 2, 'style')]));
    expect(suppressed()).toEqual([]);
    await learnFromClosedPull(pull(8), closed([thread(8, 3, 'style')]));
    expect(suppressed()).toEqual(['style']);
  });

  it('LEARN-5 never suppresses a critical type however often it is left alone', async () => {
    await learnFromClosedPull(pull(7), closed([thread(7, 1, 'logic'), thread(7, 2, 'logic'), thread(7, 3, 'logic')]));
    expect(suppressed()).toEqual([]);
  });

  it('LEARN-6 does not count a resolved, changed or reacted comment as ignored, and one thumbs-down leaves a nitpick type posting', async () => {
    await learnFromClosedPull(pull(7), closed(
      [thread(7, 1, 'style', { resolved: true }), thread(7, 2, 'style', { lineChanged: true }), thread(7, 3, 'style'), thread(7, 4, 'style')],
      [{ url: url(7, 3), up: 1, down: 0 }, { url: url(7, 4), up: 0, down: 1 }],
    ));
    expect(suppressed()).toEqual([]);
  });

  it('LEARN-2 a thumbs-down on one pull request suppresses that comment type for the repository', async () => {
    await learnFromClosedPull(pull(7), closed([thread(7, 1, 'syntax')], [{ url: url(7, 1), up: 0, down: 1 }]));
    await learnFromClosedPull(pull(8), closed([thread(8, 2, 'syntax', { resolved: true })]));
    expect(suppressed()).toEqual(['syntax']);
  });

  it('LEARN-5 is fed by the signed pull request closed delivery', async () => {
    const onPullClosed = vi.fn();
    const body = JSON.stringify({
      action: 'closed', number: 7, installation: { id: 44 }, repository: { id: 1, name: 'app', owner: { login: 'acme' } },
      pull_request: { number: 7, state: 'closed', merged: true, merged_at: '2026-01-02T00:00:00Z', updated_at: '2026-01-02T00:00:00Z', head: { sha: 'a'.repeat(40) }, base: { ref: 'main' } },
    });
    await receiveWebhook({
      bytes: Buffer.from(body), event: 'pull_request', secret: 'secret', allowedInstallationId: 44,
      signature: 'sha256=' + createHmac('sha256', 'secret').update(body).digest('hex'), onPullClosed,
    });
    expect(onPullClosed).toHaveBeenCalledWith({ installationId: 44, owner: 'acme', repo: 'app', number: 7 });
  });
});
