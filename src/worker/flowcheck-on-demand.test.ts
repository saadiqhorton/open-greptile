import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { FlowcheckService, ON_DEMAND_NUMBER } from './flowcheck-service.ts';
import { OnDemandRefusal, flowcheckRouteFor, onDemandRunHandler, type FlowcheckRoutesDeps } from './flowcheck-routes.ts';
import { SandboxImage } from '../flowcheck/sandbox/image.ts';
import { EvidenceStore } from '../flowcheck/evidence.ts';
import { FlowcheckStore } from '../flowcheck/store.ts';
import type { EnvironmentConfig, FlowcheckRun, JourneyDraft, JourneyReport } from '../flowcheck/types.ts';

const execute = promisify(execFile);
const roots: string[] = [];
const services: FlowcheckService[] = [];
const stores: FlowcheckStore[] = [];
const network = { internet: false, domains: 'trusted' as const, custom: [] };
const environment: EnvironmentConfig = {
  setupScript: 'npm ci', setupInstructions: 'npm start', buildNetwork: network, reviewNetwork: network,
};

afterEach(async () => {
  for (const service of services.splice(0)) service.close();
  for (const store of stores.splice(0)) store.close();
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function root() {
  const path = await mkdtemp(join(tmpdir(), 'flowcheck-on-demand-test-'));
  roots.push(path);
  return path;
}

function serviceAt(
  path: string,
  options: {
    resolveDefault?: ConstructorParameters<typeof FlowcheckService>[0]['resolveDefault'];
    runJourneys?: ConstructorParameters<typeof FlowcheckService>[0]['runJourneys'];
  } = {},
) {
  const service = new FlowcheckService({
    root: path,
    sandbox: new SandboxImage(),
    now: () => 1_000,
    ...options,
  });
  services.push(service);
  return service;
}

function simulatedServiceAt(path: string) {
  const service = new FlowcheckService({ root: path, sandbox: new SandboxImage(), simulate: true });
  services.push(service);
  return service;
}

async function gitRepository(path: string) {
  const repository = join(path, 'repo');
  await execute('git', ['init', repository]);
  await execute('git', ['-C', repository, 'config', 'user.email', 'flowcheck@example.test']);
  await execute('git', ['-C', repository, 'config', 'user.name', 'Flowcheck Test']);
  await execute('git', ['-C', repository, 'commit', '--allow-empty', '-m', 'base']);
  const { stdout } = await execute('git', ['-C', repository, 'rev-parse', 'HEAD']);
  return { repository, head: stdout.trim() };
}

function draft(title: string): JourneyDraft {
  return {
    title,
    description: `${title} description`,
    goal: `${title} goal`,
    steps: [{ action: 'Open the page', checks: ['Heading is visible'] }],
  };
}

function saveJourney(service: FlowcheckService, title: string) {
  return service.journeys.create('acme', 'web', draft(title), { origin: 'custom', author: 'tester', now: 1_000 });
}

function journeyReport(journeyId: string): JourneyReport {
  return {
    journeys: [{
      journeyId, title: 'Account home', origin: 'custom', status: 'passed',
      steps: [{ action: 'Open account home', checks: [{ text: 'Account heading is visible', status: 'passed' }] }],
      captions: [], durationMs: 12,
    }],
    findings: [], blockers: [], attempts: 1,
  };
}

function savedBuild(service: FlowcheckService, at: number) {
  service.environments.saveConfig('acme', 'web', environment, at);
  service.environments.saveBuild({
    id: 'build-current', owner: 'acme', repo: 'web',
    configHash: service.environments.configHash('acme', 'web'), commit: 'a'.repeat(40),
    status: 'succeeded', image: 'flowcheck-snapshot:test', log: '', startedAt: at, finishedAt: at,
  });
}

/** Polls the durable row until the background run leaves 'running'. Up to 5 s, 50 ms steps. */
async function waitForTerminal(service: FlowcheckService, id: string): Promise<FlowcheckRun> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const run = service.store.loadRun(id);
    if (run !== undefined && run.status !== 'running') return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`run ${id} did not finish`);
}

async function routeDeps(startOnDemandRun = vi.fn(async (_input: { owner: string; repo: string; flowIds?: string[] }) => 'run-on-demand-1')) {
  const store = new FlowcheckStore(new DatabaseSync(':memory:'));
  stores.push(store);
  const deps: FlowcheckRoutesDeps = {
    store,
    evidence: new EvidenceStore(tmpdir()),
    startRun: vi.fn(async () => 'run-manual-1'),
    startOnDemandRun,
    findDraftHash: async () => undefined,
    sandbox: {
      status: async () => ({ docker: { available: true, version: '29.0.0' }, image: { name: 'open-greptile-flowcheck:local', state: 'missing' } }),
      startBuild: () => true,
    },
  };
  return { deps, startOnDemandRun };
}

describe('on-demand runs', () => {
  it('simulate mode saves a running row at once and finishes every saved flow as passed', async () => {
    const path = await root();
    const service = simulatedServiceAt(join(path, 'state'));
    const first = saveJourney(service, 'Account home');
    saveJourney(service, 'Billing page');

    const id = await service.startOnDemandRun({ owner: 'acme', repo: 'web' });

    expect(service.store.loadRun(id)).toMatchObject({ status: 'running', number: ON_DEMAND_NUMBER, trigger: 'manual' });
    const run = await waitForTerminal(service, id);
    expect(run).toMatchObject({ status: 'passed', flowCount: 2, passedCount: 2, failedCount: 0 });
    expect(run.report?.journeys).toHaveLength(2);
    const history = service.journeys.history(first.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ prNumber: 0 });
  });

  it('refuses a second run for the same repository while one is running, then allows one after it ends', async () => {
    const path = await root();
    const service = simulatedServiceAt(join(path, 'state'));
    saveJourney(service, 'Account home');

    const first = await service.startOnDemandRun({ owner: 'acme', repo: 'web' });
    await expect(service.startOnDemandRun({ owner: 'acme', repo: 'web' })).rejects.toMatchObject({ code: 'run_in_progress' });
    expect(service.store.listRuns({ owner: 'acme', repo: 'web', number: ON_DEMAND_NUMBER, limit: 10 })).toHaveLength(1);

    await waitForTerminal(service, first);
    const second = await service.startOnDemandRun({ owner: 'acme', repo: 'web' });
    await waitForTerminal(service, second);
    expect(service.store.listRuns({ owner: 'acme', repo: 'web', number: ON_DEMAND_NUMBER, limit: 10 })).toHaveLength(2);
  });

  it('runs only the flows named in flowIds', async () => {
    const path = await root();
    const service = simulatedServiceAt(join(path, 'state'));
    const chosen = saveJourney(service, 'Account home');
    saveJourney(service, 'Billing page');

    const id = await service.startOnDemandRun({ owner: 'acme', repo: 'web', flowIds: [chosen.id] });

    expect(service.store.loadRun(id)).toMatchObject({ flowCount: 1 });
    const run = await waitForTerminal(service, id);
    expect(run).toMatchObject({ status: 'passed', flowCount: 1, passedCount: 1 });
    expect(run.report?.journeys.map((result) => result.journeyId)).toEqual([chosen.id]);
  });

  it('refuses with no_flows and saves no run when a flowId is unknown', async () => {
    const path = await root();
    const service = simulatedServiceAt(join(path, 'state'));
    saveJourney(service, 'Account home');

    await expect(service.startOnDemandRun({ owner: 'acme', repo: 'web', flowIds: ['missing-flow'] }))
      .rejects.toBeInstanceOf(OnDemandRefusal);
    await expect(service.startOnDemandRun({ owner: 'acme', repo: 'web', flowIds: ['missing-flow'] }))
      .rejects.toHaveProperty('code', 'no_flows');
    expect(service.store.listRuns({ owner: 'acme', repo: 'web', limit: 10 })).toEqual([]);
  });

  it('refuses with no_flows when the repository has no saved flows', async () => {
    const path = await root();
    const service = serviceAt(join(path, 'state'));

    await expect(service.startOnDemandRun({ owner: 'acme', repo: 'web' })).rejects.toHaveProperty('code', 'no_flows');
    expect(service.store.listRuns({ owner: 'acme', repo: 'web', limit: 10 })).toEqual([]);
  });

  it('refuses with build_needed in real mode when no environment is saved', async () => {
    const path = await root();
    const service = serviceAt(join(path, 'state'));
    saveJourney(service, 'Account home');

    await expect(service.startOnDemandRun({ owner: 'acme', repo: 'web' })).rejects.toHaveProperty('code', 'build_needed');
    expect(service.store.listRuns({ owner: 'acme', repo: 'web', limit: 10 })).toEqual([]);
  });

  it('real mode runs the chosen flows against the default branch head', async () => {
    const path = await root();
    const { repository, head } = await gitRepository(path);
    const calls: Array<{ selection: unknown; trigger: string; number: number }> = [];
    const service = serviceAt(join(path, 'state'), {
      resolveDefault: async () => ({ repositoryPath: repository, head }),
      runJourneys: async (input) => {
        calls.push({ selection: input.selection, trigger: input.trigger, number: input.number });
        return { status: 'passed', report: journeyReport(journey.id) };
      },
    });
    const journey = saveJourney(service, 'Account home');
    savedBuild(service, 100);

    const id = await service.startOnDemandRun({ owner: 'acme', repo: 'web', flowIds: [journey.id] });
    const run = await waitForTerminal(service, id);

    expect(run).toMatchObject({ status: 'passed', head, number: ON_DEMAND_NUMBER });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ trigger: 'manual', number: ON_DEMAND_NUMBER });
    expect(calls[0]?.selection).toEqual({ journeyIds: [journey.id] });
  });

  it('real mode ends in an error row with default_branch_failed when the default branch cannot be resolved', async () => {
    const path = await root();
    const service = serviceAt(join(path, 'state'), {
      resolveDefault: async () => {
        throw new Error('no default branch');
      },
    });
    saveJourney(service, 'Account home');
    savedBuild(service, 100);

    const id = await service.startOnDemandRun({ owner: 'acme', repo: 'web' });
    const run = await waitForTerminal(service, id);

    expect(run).toMatchObject({ status: 'error', reason: 'default_branch_failed' });
  });

  it('route starts a run and returns 202 with the runId, passing flowIds through', async () => {
    const { deps, startOnDemandRun } = await routeDeps();

    const result = await onDemandRunHandler(deps, { owner: 'acme', repo: 'web', flowIds: ['account-home'] });

    expect(result).toEqual({ status: 202, body: { runId: 'run-on-demand-1' } });
    expect(startOnDemandRun).toHaveBeenCalledWith({ owner: 'acme', repo: 'web', flowIds: ['account-home'] });
  });

  it('route omits flowIds when the body has none', async () => {
    const { deps, startOnDemandRun } = await routeDeps();

    await onDemandRunHandler(deps, { owner: 'acme', repo: 'web' });

    expect(startOnDemandRun).toHaveBeenCalledWith({ owner: 'acme', repo: 'web' });
  });

  it('route rejects a bad owner with 400 and starts nothing', async () => {
    const { deps, startOnDemandRun } = await routeDeps();

    const result = await onDemandRunHandler(deps, { owner: 'bad/owner', repo: 'web' });

    expect(result.status).toBe(400);
    expect(startOnDemandRun).not.toHaveBeenCalled();
  });

  it('route rejects flowIds that is not an array with 400', async () => {
    const { deps, startOnDemandRun } = await routeDeps();

    const result = await onDemandRunHandler(deps, { owner: 'acme', repo: 'web', flowIds: 'account-home' });

    expect(result.status).toBe(400);
    expect(startOnDemandRun).not.toHaveBeenCalled();
  });

  it('route rejects a flowId containing a slash with 400', async () => {
    const { deps, startOnDemandRun } = await routeDeps();

    const result = await onDemandRunHandler(deps, { owner: 'acme', repo: 'web', flowIds: ['account/home'] });

    expect(result.status).toBe(400);
    expect(startOnDemandRun).not.toHaveBeenCalled();
  });

  it('route maps a build_needed refusal to 409', async () => {
    const startOnDemandRun = vi.fn(async (_input: { owner: string; repo: string; flowIds?: string[] }) => 'unused');
    startOnDemandRun.mockRejectedValueOnce(new OnDemandRefusal('build_needed'));
    const { deps } = await routeDeps(startOnDemandRun);

    const result = await onDemandRunHandler(deps, { owner: 'acme', repo: 'web' });

    expect(result).toEqual({ status: 409, body: { error: 'build_needed' } });
  });

  it('routes POST on the on-demand path to onDemandRunHandler', () => {
    expect(flowcheckRouteFor('POST', '/api/flowcheck/runs/on-demand')).toMatchObject({ handler: 'onDemandRunHandler' });
  });

  it('GET on the on-demand path is not served by onDemandRunHandler', () => {
    // The GET run route matches any single path segment, so GET falls through to runHandler with
    // the segment as a run id rather than returning undefined.
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs/on-demand')?.handler).not.toBe('onDemandRunHandler');
  });
});
