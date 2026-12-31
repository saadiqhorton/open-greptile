import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { StartDriverOptions } from '../driver.ts';
import { EnvironmentStore } from '../environment/store.ts';
import { EvidenceStore } from '../evidence.ts';
import { SANDBOX_IMAGE } from '../sandbox/image.ts';
import type { IsolatedEgress, IsolatedEgressOptions } from '../sandbox/network.ts';
import type { AskModel, EnvironmentBuild, EnvironmentConfig, FlowDriver, JourneyDraft, NetworkMode, NetworkPolicy } from '../types.ts';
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

async function stores() {
  const directory = await mkdtemp(join(tmpdir(), 'flowcheck-orchestrate-'));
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

function baseInput(store: TestStores, ask: AskModel): JourneyPassInput {
  return {
    owner: 'acme', repo: 'app', number: 17, head: 'b'.repeat(40), runId: 'run-journey-17',
    pullRequest: { title: 'Update settings', body: '' }, diffSummary: 'Changes account preferences.',
    changes: [{ path: 'src/settings.ts', lines: [4] }],
    blast: { changedFiles: ['src/settings.ts'], affectedFiles: ['src/settings.ts'], affectedRoutes: ['/settings'], changedSymbols: [] },
    environment: { config, build }, journeys: store.journeys, environments: store.environments,
    evidence: store.evidence,
    settings: {
      enabled: true, when: 'always', rules: [], events: ['opened'], autoApprove: false,
      liveProgress: false, generatedFlows: 'approve',
    },
    ask, startDriver: async () => { throw new Error('driver should not start'); },
    startEgress: async () => { throw new Error('lease should not start'); },
    proxyImage: SANDBOX_IMAGE,
    prepareProxyImage: async () => { throw new Error('proxy image should not be prepared'); },
    prepareCheckout: async () => store.directory, posting: true, trigger: 'pull_request', now: () => 100,
  };
}

describe('runJourneyPass', () => {
  it('keeps proposed journeys behind the approval gate', async () => {
    const store = await stores();
    const ask: AskModel = async (request) => request.schema.parse({
      testable: true, reason: 'A settings flow can cover the change.', scores: [], proposed: [draft],
    });
    const outcome = await runJourneyPass(baseInput(store, ask));
    expect(outcome).toEqual({ status: 'skipped', reason: 'awaiting_approval' });
    expect(store.journeys.listProposals('acme', 'app')).toHaveLength(1);
    expect(store.journeys.list('acme', 'app')).toHaveLength(0);
  });

  it('runs a selected custom journey and retains only changed-line locations', async () => {
    const store = await stores();
    const journey = store.journeys.create('acme', 'app', draft, { origin: 'custom', author: 'reviewer', now: 1 });
    const ask: AskModel = async (request) => {
      const reply = (() => {
        switch (request.name) {
          case 'flowcheck-plan-journeys':
            return { testable: true, reason: 'A settings journey covers the change.', scores: [{ id: journey.id, score: 90, reason: 'Settings changed.' }], proposed: [] };
          case 'flowcheck-start-app':
            return { kind: 'ready', command: null, background: null, url: 'http://127.0.0.1:3000', reason: null, blocker: null };
          case 'flowcheck-journey-action':
            return { kind: 'done', op: null, ref: null, url: null, value: null, key: null, direction: null, ms: null, caption: null, reason: null, blocker: null };
          case 'flowcheck-judge-check':
            return { status: 'failed', quote: 'Preference value: old', observed: 'The preference was not saved.', severity: 'P1', reason: null, blocker: null };
          case 'flowcheck_locate_findings':
            return { locations: [{ finding: 0, path: 'src/settings.ts', line: 4 }] };
          default:
            throw new Error(`Unexpected model request: ${request.name}`);
        }
      })();
      return request.schema.parse(reply);
    };
    const commands: string[] = [];
    const driver: FlowDriver = {
      async send(command) {
        commands.push(command.op);
        if (command.op === 'snapshot') {
          return { id: commands.length, ok: true, snapshot: { url: 'http://127.0.0.1:3000/settings', title: 'Settings', text: 'Preference value: old', atMs: commands.length } };
        }
        return { id: commands.length, ok: true, atMs: commands.length, ...(command.op === 'shell' ? { exitCode: 0 } : {}) };
      },
      async stop() { commands.push('stop'); },
    };
    const input = baseInput(store, ask);
    const overlay = join(store.directory, 'checkout');
    await mkdir(overlay);
    input.startDriver = async (options) => {
      expect(options.image).toBe('app-snapshot');
      expect(options.overlay).toBe(overlay);
      return driver;
    };
    input.prepareCheckout = async () => overlay;
    const outcome = await runJourneyPass(input);
    expect(outcome.status).toBe('failed');
    expect(outcome.report?.findings[0]).toMatchObject({ path: 'src/settings.ts', line: 4 });
    expect(store.journeys.history(journey.id)).toHaveLength(1);
    expect(store.journeys.history(journey.id)[0]?.result.status).toBe('failed');
    expect(commands).toContain('stop');
  });
  it('reports cancellation instead of swallowing it during planning', async () => {
    const store = await stores();
    const controller = new AbortController();
    const ask: AskModel = async () => {
      controller.abort();
      return await new Promise<never>(() => undefined);
    };
    const input = baseInput(store, ask);
    input.signal = controller.signal;
    expect(await runJourneyPass(input)).toEqual({ status: 'error', reason: 'cancelled' });
  });

  it('restarts the sandbox only once when app startup is blocked', async () => {
    const store = await stores();
    const journey = store.journeys.create('acme', 'app', draft, { origin: 'custom', author: 'reviewer', now: 1 });
    let starts = 0;
    const ask: AskModel = async (request) => {
      let reply: unknown;
      switch (request.name) {
        case 'flowcheck-plan-journeys':
          reply = { testable: true, reason: 'A settings journey covers the change.', scores: [{ id: journey.id, score: 90, reason: 'Settings changed.' }], proposed: [] };
          break;
        case 'flowcheck-start-app':
          starts += 1;
          reply = starts === 1
            ? { kind: 'blocked', command: null, background: null, url: null, reason: 'The service did not start.', blocker: 'service_not_started' }
            : { kind: 'ready', command: null, background: null, url: 'http://127.0.0.1:3000', reason: null, blocker: null };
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
    const driver: FlowDriver = {
      async send(command) {
        if (command.op === 'snapshot') {
          return { id: 1, ok: true, snapshot: { url: 'http://127.0.0.1:3000/settings', title: 'Settings', text: 'Preference saved', atMs: 1 } };
        }
        return { id: 1, ok: true, atMs: 1, ...(command.op === 'shell' ? { exitCode: 0 } : {}) };
      },
      async stop() {},
    };
    const input = baseInput(store, ask);
    const overlay = join(store.directory, 'checkout');
    await mkdir(overlay);
    input.prepareCheckout = async () => overlay;
    input.startDriver = async () => driver;
    input.posting = false;
    const outcome = await runJourneyPass(input);
    expect(starts).toBe(2);
    expect(outcome.status).toBe('passed');
    expect(outcome.report).toMatchObject({ attempts: 2, retryReason: 'The app did not start on the first attempt.' });
    expect(store.journeys.history(journey.id)).toHaveLength(0);
  });

  it('keeps the finished journey and its evidence when the pass deadline stops the next one', async () => {
    const store = await stores();
    const first = store.journeys.create('acme', 'app', draft, { origin: 'custom', author: 'reviewer', now: 1 });
    const second = store.journeys.create('acme', 'app', {
      title: 'Preference history', description: 'Review earlier preference changes.', goal: 'Open the history of preference changes.',
      steps: [{ action: 'Open the preference history.', checks: ['An earlier preference change is listed.'] }],
    }, { origin: 'custom', author: 'reviewer', now: 1 });
    // The pass gets a 100s budget on the injected clock; the first verdict moves it past that deadline.
    const clock = { value: 0 };
    let judgements = 0;
    const ask: AskModel = async (request) => {
      let reply: unknown;
      switch (request.name) {
        case 'flowcheck-plan-journeys':
          reply = {
            testable: true,
            reason: 'Both journeys cover the change.',
            scores: [
              { id: first.id, score: 90, reason: 'Settings changed.' },
              { id: second.id, score: 80, reason: 'Settings history changed.' },
            ],
            proposed: [],
          };
          break;
        case 'flowcheck-start-app':
          reply = { kind: 'ready', command: null, background: null, url: 'http://127.0.0.1:3000', reason: null, blocker: null };
          break;
        case 'flowcheck-journey-action':
          reply = { kind: 'done', op: null, ref: null, url: null, value: null, key: null, direction: null, ms: null, caption: null, reason: null, blocker: null };
          break;
        case 'flowcheck-judge-check':
          judgements += 1;
          clock.value = 150_000;
          reply = { status: 'passed', quote: 'Preference saved', observed: 'The preference appears on the page.', severity: null, reason: null, blocker: null };
          break;
        default:
          throw new Error(`Unexpected model request: ${request.name}`);
      }
      return request.schema.parse(reply);
    };
    const commands: string[] = [];
    const driver: FlowDriver = {
      async send(command) {
        commands.push(command.op === 'open' ? `open:${command.journeyId}` : command.op);
        if (command.op === 'snapshot') {
          return { id: commands.length, ok: true, snapshot: { url: 'http://127.0.0.1:3000/settings', title: 'Settings', text: 'Preference saved', atMs: commands.length } };
        }
        return { id: commands.length, ok: true, atMs: commands.length, ...(command.op === 'shell' ? { exitCode: 0 } : {}) };
      },
      async stop() { commands.push('stop'); },
    };
    const input = baseInput(store, ask);
    input.timeoutMs = 100_000;
    input.now = () => clock.value;
    const overlay = join(store.directory, 'checkout');
    await mkdir(overlay);
    input.prepareCheckout = async () => overlay;
    input.startDriver = async () => driver;

    const outcome = await runJourneyPass(input);

    expect(outcome.status).toBe('error');
    expect(outcome.reason).toBe('timeout');
    const journeys = outcome.report?.journeys ?? [];
    expect(journeys).toHaveLength(2);
    const [kept, stopped] = journeys;
    expect(kept).toMatchObject({ journeyId: first.id, status: 'passed' });
    expect(kept?.problem).toBeUndefined();
    expect(kept?.steps[0]?.checks[0]).toMatchObject({ status: 'passed', observed: 'The preference appears on the page.' });
    expect(stopped).toMatchObject({ journeyId: second.id, status: 'incomplete' });
    expect(stopped?.problem).toBeTruthy();
    expect(stopped?.steps[0]?.checks[0]).toMatchObject({ status: 'not_attempted' });
    expect(outcome.report?.findings).toEqual([]);
    expect(outcome.report?.attempts).toBe(1);
    expect(judgements).toBe(1);
    expect(commands).toContain('stop');
    expect(store.journeys.history(first.id)[0]?.result).toMatchObject({ status: 'passed' });
    expect(store.journeys.history(second.id)[0]?.result).toMatchObject({ status: 'incomplete' });
  });

  /**
   * A pass whose app never starts, so the report carries one setup blocker and no journey result.
   * The blocker message is the model's reason, which keeps the environment fixture deterministic.
   */
  async function blockedAppPass(store: TestStores, blocker: { kind: 'missing_variable'; message: string }) {
    const journey = store.journeys.create('acme', 'app', draft, { origin: 'custom', author: 'reviewer', now: 1 });
    const ask: AskModel = async (request) => {
      let reply: unknown;
      switch (request.name) {
        case 'flowcheck-plan-journeys':
          reply = { testable: true, reason: 'A settings journey covers the change.', scores: [{ id: journey.id, score: 90, reason: 'Settings changed.' }], proposed: [] };
          break;
        case 'flowcheck-start-app':
          reply = { kind: 'blocked', command: null, background: null, url: null, reason: blocker.message, blocker: blocker.kind };
          break;
        default:
          throw new Error(`Unexpected model request: ${request.name}`);
      }
      return request.schema.parse(reply);
    };
    const driver: FlowDriver = {
      async send(command) {
        return { id: 1, ok: true, atMs: 1, ...(command.op === 'shell' ? { exitCode: 0 } : {}) };
      },
      async stop() {},
    };
    const input = baseInput(store, ask);
    const overlay = join(store.directory, 'checkout');
    await mkdir(overlay);
    input.prepareCheckout = async () => overlay;
    input.startDriver = async () => driver;
    input.posting = false;
    return input;
  }

  it('reports a simulated setup failure without reopening a resolved blocker', async () => {
    const store = await stores();
    const blocker = { kind: 'missing_variable', message: 'DATABASE_URL is not set' } as const;
    const resolved = store.environments.recordBlocker('acme', 'app', 'run-earlier', blocker, 10);
    store.environments.setBlockerStatus(resolved.id, 'resolved');
    const input = await blockedAppPass(store, blocker);
    input.trigger = 'simulation';

    const outcome = await runJourneyPass(input);

    expect(outcome.status).toBe('error');
    expect(outcome.reason).toBe('setup_failed');
    expect(outcome.report?.blockers).toEqual([blocker]);
    expect(store.environments.listBlockers('acme', 'app')).toEqual([
      expect.objectContaining({ ...blocker, id: resolved.id, status: 'resolved', runId: 'run-earlier', count: 1, firstSeenAt: 10, lastSeenAt: 10 }),
    ]);
  });

  it('records a setup failure from a real run in the environment blocker history', async () => {
    const store = await stores();
    const blocker = { kind: 'missing_variable', message: 'DATABASE_URL is not set' } as const;
    const input = await blockedAppPass(store, blocker);
    input.trigger = 'pull_request';

    const outcome = await runJourneyPass(input);

    expect(outcome.status).toBe('error');
    expect(outcome.report?.blockers).toEqual([blocker]);
    expect(store.environments.listBlockers('acme', 'app')).toEqual([
      expect.objectContaining({ ...blocker, runId: 'run-journey-17', status: 'open', count: 1, firstSeenAt: 100, lastSeenAt: 100 }),
    ]);
  });

  const TRUSTED: NetworkPolicy = { internet: true, domains: 'trusted', custom: [] };

  /** Records the order of the egress lifecycle, so a pass that leaks or reorders a step fails. */
  function lifecycle(input: JourneyPassInput, network: NetworkPolicy) {
    const events: string[] = [];
    const drivers: StartDriverOptions[] = [];
    const leases: IsolatedEgressOptions[] = [];
    const prepared: (AbortSignal | undefined)[] = [];
    let released = 0;
    input.environment = { config: { ...config, reviewNetwork: network }, build };
    input.prepareProxyImage = async (signal) => {
      events.push('prepare');
      prepared.push(signal);
    };
    input.startEgress = async (options) => {
      events.push('lease');
      leases.push({ ...options });
      const lease: IsolatedEgress = {
        networkName: `flowcheck-net-${input.runId}`,
        egressUrl: `http://flowcheck-proxy-${input.runId}:3128`,
        async close() {
          events.push('close');
          released += 1;
        },
      };
      return lease;
    };
    input.startDriver = async (options) => {
      events.push('start');
      drivers.push({ ...options });
      const driver: FlowDriver = {
        async send(command) {
          if (command.op === 'snapshot') {
            return { id: 1, ok: true, snapshot: { url: 'http://127.0.0.1:3000/settings', title: 'Settings', text: 'Preference saved', atMs: 1 } };
          }
          return { id: 1, ok: true, atMs: 1, ...(command.op === 'shell' ? { exitCode: 0 } : {}) };
        },
        async stop() { events.push('stop'); },
      };
      return driver;
    };
    return { events, drivers, leases, prepared, released: () => released };
  }

  it('runs every allowlist attempt on one lease and releases it after the last driver stopped', async () => {
    const store = await stores();
    const journey = store.journeys.create('acme', 'app', draft, { origin: 'custom', author: 'reviewer', now: 1 });
    let starts = 0;
    const ask: AskModel = async (request) => {
      let reply: unknown;
      switch (request.name) {
        case 'flowcheck-plan-journeys':
          reply = { testable: true, reason: 'A settings journey covers the change.', scores: [{ id: journey.id, score: 90, reason: 'Settings changed.' }], proposed: [] };
          break;
        case 'flowcheck-start-app':
          starts += 1;
          reply = starts === 1
            ? { kind: 'blocked', command: null, background: null, url: null, reason: 'The service did not start.', blocker: 'service_not_started' }
            : { kind: 'ready', command: null, background: null, url: 'http://127.0.0.1:3000', reason: null, blocker: null };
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
    const input = baseInput(store, ask);
    const overlay = join(store.directory, 'checkout');
    await mkdir(overlay);
    input.prepareCheckout = async () => overlay;
    const trace = lifecycle(input, TRUSTED);

    const outcome = await runJourneyPass(input);

    expect(outcome.status).toBe('passed');
    expect(outcome.report?.attempts).toBe(2);
    // One lease served both attempts, image preparation happened once, and the last driver stopped first.
    expect(trace.events).toEqual(['prepare', 'lease', 'start', 'stop', 'start', 'stop', 'close']);
    expect(trace.released()).toBe(1);
    expect(trace.prepared).toEqual([expect.any(AbortSignal)]);
    expect(trace.leases).toEqual([
      { image: SANDBOX_IMAGE, allowedDomains: expect.arrayContaining(['registry.npmjs.org']), signal: expect.any(AbortSignal) },
    ]);
    for (const started of trace.drivers) {
      expect(started.networkName).toBe(`flowcheck-net-${input.runId}`);
      expect(started.egressUrl).toBe(`http://flowcheck-proxy-${input.runId}:3128`);
    }
  });

  it('saves incomplete results and still releases the lease when the app never starts', async () => {
    const store = await stores();
    const journey = store.journeys.create('acme', 'app', draft, { origin: 'custom', author: 'reviewer', now: 1 });
    const ask: AskModel = async (request) => {
      let reply: unknown;
      switch (request.name) {
        case 'flowcheck-plan-journeys':
          reply = { testable: true, reason: 'A settings journey covers the change.', scores: [{ id: journey.id, score: 90, reason: 'Settings changed.' }], proposed: [] };
          break;
        case 'flowcheck-start-app':
          reply = { kind: 'blocked', command: null, background: null, url: null, reason: 'DATABASE_URL is not set', blocker: 'missing_variable' };
          break;
        default:
          throw new Error(`Unexpected model request: ${request.name}`);
      }
      return request.schema.parse(reply);
    };
    const input = baseInput(store, ask);
    const overlay = join(store.directory, 'checkout');
    await mkdir(overlay);
    input.prepareCheckout = async () => overlay;
    const trace = lifecycle(input, TRUSTED);

    const outcome = await runJourneyPass(input);

    expect(outcome.status).toBe('error');
    expect(outcome.reason).toBe('setup_failed');
    expect(trace.events).toEqual(['prepare', 'lease', 'start', 'stop', 'start', 'stop', 'close']);
    expect(trace.released()).toBe(1);
    expect(store.journeys.history(journey.id)[0]?.result).toMatchObject({ status: 'incomplete' });
    expect(outcome.report?.journeys[0]).toMatchObject({ journeyId: journey.id, status: 'incomplete' });
  });

  it('reports the sandbox as failed and starts no driver when the lease cannot come up', async () => {
    const store = await stores();
    const blocker = { kind: 'missing_variable', message: 'DATABASE_URL is not set' } as const;
    const input = await blockedAppPass(store, blocker);
    const started: StartDriverOptions[] = [];
    input.environment = { config: { ...config, reviewNetwork: TRUSTED }, build };
    input.prepareProxyImage = async () => undefined;
    input.startEgress = async () => { throw new Error('the proxy image has no egress module'); };
    input.startDriver = async (options) => {
      started.push(options);
      throw new Error('driver should not start');
    };

    const outcome = await runJourneyPass(input);

    expect(outcome).toEqual({ status: 'error', reason: 'sandbox_failed' });
    expect(started).toEqual([]);
  });

  it('closes the lease once and stops the driver when the pass is cancelled mid-attempt', async () => {
    const store = await stores();
    const blocker = { kind: 'missing_variable', message: 'DATABASE_URL is not set' } as const;
    const input = await blockedAppPass(store, blocker);
    const trace = lifecycle(input, TRUSTED);
    const controller = new AbortController();
    input.signal = controller.signal;
    input.startDriver = async (options) => {
      trace.events.push('start');
      trace.drivers.push({ ...options });
      const driver: FlowDriver = {
        async send() {
          // The copy command is still running when the pass is cancelled, and never answers.
          controller.abort();
          return await new Promise<never>(() => undefined);
        },
        async stop() { trace.events.push('stop'); },
      };
      return driver;
    };

    const outcome = await runJourneyPass(input);

    expect(outcome).toEqual({ status: 'error', reason: 'cancelled' });
    // The lease is prepared and taken once, and the driver stops before the lease is released.
    expect(trace.events.slice(0, 3)).toEqual(['prepare', 'lease', 'start']);
    expect(trace.events.at(-1)).toBe('close');
    expect(trace.events.filter((event) => event === 'close')).toHaveLength(1);
    expect(trace.events.lastIndexOf('stop')).toBe(trace.events.length - 2);
    expect(trace.released()).toBe(1);
  });

  const noEgress: [NetworkMode, NetworkPolicy][] = [
    ['none', { internet: false, domains: 'trusted', custom: [] }],
    ['open', { internet: true, domains: 'all', custom: [] }],
  ];
  it.each(noEgress)('does not prepare a proxy image or take a lease for a %s network', async (mode, network) => {
    const store = await stores();
    const blocker = { kind: 'missing_variable', message: 'DATABASE_URL is not set' } as const;
    const input = await blockedAppPass(store, blocker);
    const trace = lifecycle(input, network);

    const outcome = await runJourneyPass(input);

    expect(outcome.status).toBe('error');
    expect(outcome.report?.blockers).toEqual([blocker]);
    expect(trace.events).toEqual(['start', 'stop', 'start', 'stop']);
    expect(trace.leases).toEqual([]);
    for (const started of trace.drivers) {
      expect(started.network).toBe(mode);
      expect(started.networkName).toBeUndefined();
      expect(started.egressUrl).toBeUndefined();
    }
  });
});
