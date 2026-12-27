import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { EnvironmentStore } from '../environment/store.ts';
import { EvidenceStore } from '../evidence.ts';
import { SANDBOX_IMAGE } from '../sandbox/image.ts';
import type { AskModel, EnvironmentBuild, EnvironmentConfig, FlowDriver, JourneyDraft } from '../types.ts';
import { runJourneyPass } from './orchestrate.ts';
import type { JourneyPassInput } from './orchestrate.ts';
import { openJourneyStore } from './store.ts';
import type { JourneyStore } from './store.ts';

const directories: string[] = [];

interface TestStores {
  directory: string;
  journeys: JourneyStore;
  environments: EnvironmentStore;
  evidence: EvidenceStore;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function stores(): Promise<TestStores> {
  const directory = await mkdtemp(join(tmpdir(), 'flowcheck-edit-timing-'));
  directories.push(directory);
  const journeys = openJourneyStore(join(directory, 'journeys.sqlite'));
  const environments = new EnvironmentStore(new DatabaseSync(join(directory, 'environment.sqlite')));
  const evidence = new EvidenceStore(join(directory, 'evidence'));
  return { directory, journeys, environments, evidence };
}

const config: EnvironmentConfig = {
  setupScript: 'npm install',
  setupInstructions: 'Start the local web application.',
  buildNetwork: { internet: false, domains: 'trusted', custom: [] },
  reviewNetwork: { internet: false, domains: 'trusted', custom: [] },
};
const build: EnvironmentBuild = {
  id: 'build-1', owner: 'acme', repo: 'app', configHash: 'config-hash', commit: 'a'.repeat(40),
  status: 'succeeded', image: 'app-snapshot', log: '', startedAt: 1, finishedAt: 2,
};
const draft: JourneyDraft = {
  title: 'Account settings', description: 'Update account preferences.', goal: 'Save a changed preference.',
  steps: [{ action: 'Open settings and save a preference.', checks: ['The saved preference is shown.'] }],
};
const edited: JourneyDraft = {
  title: 'Notification settings', description: 'Update notification delivery preferences.', goal: 'Turn off email digests.',
  steps: [{ action: 'Open notification preferences and disable the digest toggle.', checks: ['The digest toggle is off.'] }],
};

interface Recorded { name: string; input: string }

function answer(journeyId: string, recorded: Recorded[]): AskModel {
  return async (request) => {
    recorded.push({ name: request.name, input: request.input });
    let reply: unknown;
    switch (request.name) {
      case 'flowcheck-plan-journeys':
        reply = { testable: true, reason: 'A settings journey covers the change.', scores: [{ id: journeyId, score: 90, reason: 'Settings changed.' }], proposed: [] };
        break;
      case 'flowcheck-start-app':
        reply = { kind: 'ready', command: null, background: null, url: 'http://127.0.0.1:3000', reason: null, blocker: null };
        break;
      case 'flowcheck-journey-action':
        reply = { kind: 'done', op: null, ref: null, url: null, value: null, key: null, direction: null, ms: null, caption: null, reason: null, blocker: null };
        break;
      case 'flowcheck-judge-check':
        reply = { status: 'passed', quote: 'Preference saved', observed: 'The preference appears on the page.', severity: null, reason: null, blocker: null };
        break;
      default:
        throw new Error(`Unexpected model request: ${request.name}`);
    }
    return request.schema.parse(reply);
  };
}

function driver(): FlowDriver {
  return {
    async send(command) {
      if (command.op === 'snapshot') {
        return { id: 1, ok: true, snapshot: { url: 'http://127.0.0.1:3000/settings', title: 'Settings', text: 'Preference saved', atMs: 1 } };
      }
      return { id: 1, ok: true, atMs: 1, ...(command.op === 'shell' ? { exitCode: 0 } : {}) };
    },
    async stop() {},
  };
}

function passInput(store: TestStores, ask: AskModel, runId: string, now: number): JourneyPassInput {
  return {
    owner: 'acme', repo: 'app', number: 17, head: 'b'.repeat(40), runId,
    pullRequest: { title: 'Update settings', body: '' }, diffSummary: 'Changes account preferences.',
    changes: [{ path: 'src/settings.ts', lines: [4] }],
    blast: { changedFiles: ['src/settings.ts'], affectedFiles: ['src/settings.ts'], affectedRoutes: ['/settings'], changedSymbols: [] },
    environment: { config, build }, journeys: store.journeys, environments: store.environments,
    evidence: store.evidence,
    settings: {
      enabled: true, when: 'always', rules: [], events: ['opened'], autoApprove: false,
      liveProgress: false, generatedFlows: 'approve',
    },
    ask, startDriver: async () => driver(),
    startEgress: async () => { throw new Error('lease should not start'); },
    proxyImage: SANDBOX_IMAGE,
    prepareProxyImage: async () => { throw new Error('proxy image should not be prepared'); },
    prepareCheckout: async () => join(store.directory, 'checkout'),
    posting: true, trigger: 'pull_request', now: () => now,
  };
}

describe('runJourneyPass after a custom journey is edited', () => {
  it('sends the edited text to the next pass and keeps the old title in history', async () => {
    const store = await stores();
    await mkdir(join(store.directory, 'checkout'));
    const journey = store.journeys.create('acme', 'app', draft, { origin: 'custom', author: 'reviewer', now: 1 });

    const firstRequests: Recorded[] = [];
    const first = await runJourneyPass(passInput(store, answer(journey.id, firstRequests), 'run-journey-17', 100));
    expect(first.status).toBe('passed');

    store.journeys.update(journey.id, edited, 2);

    const secondRequests: Recorded[] = [];
    const second = await runJourneyPass(passInput(store, answer(journey.id, secondRequests), 'run-journey-18', 200));
    expect(second.status).toBe('passed');

    const plan = secondRequests.find((request) => request.name === 'flowcheck-plan-journeys');
    expect(plan?.input).toContain(edited.description);
    expect(plan?.input).toContain(edited.goal);
    expect(plan?.input).not.toContain(draft.description);
    expect(plan?.input).not.toContain(draft.goal);

    // The starting point and each step are separate action requests.
    const actions = secondRequests.filter((request) => request.name === 'flowcheck-journey-action').map((request) => request.input).join('\n');
    expect(actions).toContain(edited.goal);
    expect(actions).toContain(edited.steps[0]?.action);
    expect(actions).not.toContain(draft.steps[0]?.action);

    expect(second.report?.journeys[0]?.title).toBe(edited.title);

    const history = store.journeys.history(journey.id);
    expect(history).toHaveLength(2);
    expect(history[0]?.result.title).toBe(edited.title);
    expect(history.at(-1)?.result.title).toBe(draft.title);
  });
});
