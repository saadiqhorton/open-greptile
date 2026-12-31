import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnvironmentStore } from './store.ts';
import { FlowcheckStore } from '../store.ts';
import type { EnvironmentConfig, FlowcheckRun } from '../types.ts';
import { AuditLog } from '../../worker/audit-log.ts';
import {
  createEnvironmentRoutes,
  SimulationRefusal,
  type EnvironmentRoutesHandler,
} from '../../worker/flowcheck-environment-routes.ts';
import type { RouteResult } from '../../worker/flowcheck-routes.ts';
import type { ApiRequest } from '../../worker/flowcheck-settings-routes.ts';

const ENV = '/api/flowcheck/environment';
const ACTOR = 'dana@example.com';
const repo = { owner: 'acme', repo: 'web' };

const config: EnvironmentConfig = {
  setupScript: 'npm ci && npm run build',
  setupInstructions: 'Start with npm start on port 3000.',
  buildNetwork: { internet: true, domains: 'trusted', custom: [] },
  reviewNetwork: { internet: false, domains: 'trusted', custom: [] },
};

let dir: string;
let db: DatabaseSync;
let store: EnvironmentStore;
let runsStore: FlowcheckStore;
let routes: EnvironmentRoutesHandler;
let started: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'simulation-rules-'));
  db = new DatabaseSync(join(dir, 'flowcheck.sqlite'));
  store = new EnvironmentStore(db);
  runsStore = new FlowcheckStore(db);
  started = 0;
  routes = createEnvironmentRoutes({
    store,
    audit: new AuditLog(db),
    now: () => 1_000,
    runs: {
      listSimulations(owner, repo, simulationHash) {
        return runsStore.listSimulations(owner, repo, simulationHash);
      },
    },
    async startBuild(owner, repo) {
      started += 1;
      const build = {
        id: `build-${started}`,
        owner,
        repo,
        configHash: store.configHash(owner, repo),
        commit: 'a'.repeat(40),
        status: 'building' as const,
        log: '',
        startedAt: 1_000,
      };
      store.saveBuild(build);
      return build;
    },
    // Mirrors the real starter: refuse without a current build, reserve atomically or refuse.
    async startSimulation(owner, repo, pullRequests) {
      if (store.currentBuild(owner, repo) === undefined) throw new SimulationRefusal('build_needed');
      const simulationHash = store.simulationHash(owner, repo);
      const reserved = pullRequests.map((number) => simulation(number, simulationHash));
      if (!runsStore.reserveSimulations(owner, repo, simulationHash, reserved)) {
        throw new SimulationRefusal('simulation_limit');
      }
    },
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function reply(method: string, path: string, parts: { query?: Record<string, string>; body?: unknown } = {}): Promise<RouteResult> {
  const request: ApiRequest = { method, path, query: parts.query ?? {}, body: parts.body, actor: ACTOR };
  const result = await routes(request);
  if (result === undefined) throw new Error('route did not answer');
  return result;
}

function saveConfig(overrides: Partial<EnvironmentConfig> = {}): Promise<RouteResult> {
  return reply('PUT', ENV, { body: { ...repo, config: { ...config, ...overrides } } });
}

function succeedLatestBuild(status: 'succeeded' | 'failed' = 'succeeded'): void {
  const latest = store.listBuilds('acme', 'web')[0];
  store.saveBuild({ ...latest, status, image: status === 'succeeded' ? 'flowcheck-env:abc' : undefined, finishedAt: 2_000 });
}

async function savedAndBuilt(): Promise<void> {
  await saveConfig();
  await reply('POST', `${ENV}/build`, { body: repo });
  succeedLatestBuild();
}

function simulate(numbers: number[]): Promise<RouteResult> {
  return reply('POST', `${ENV}/simulate`, { body: { ...repo, pullRequests: numbers } });
}

function simulation(number: number, simulationHash: string): FlowcheckRun {
  return {
    id: `simulation-${number}`,
    owner: 'acme',
    repo: 'web',
    number,
    head: 'b'.repeat(40),
    status: 'running',
    flowCount: 0,
    passedCount: 0,
    failedCount: 0,
    startedAt: 1_000,
    trigger: 'simulation',
    simulationConfigHash: simulationHash,
  };
}

describe('simulation gate: successful matching build', () => {
  it('refuses while the only build failed', async () => {
    await saveConfig();
    await reply('POST', `${ENV}/build`, { body: repo });
    succeedLatestBuild('failed');
    expect(await simulate([7])).toEqual({ status: 409, body: { error: 'build_needed' } });
  });

  it('refuses after the setup script changes, because the succeeded build no longer matches', async () => {
    await savedAndBuilt();
    await saveConfig({ setupScript: 'make' });
    expect(await simulate([7])).toEqual({ status: 409, body: { error: 'build_needed' } });
  });
});

describe('simulation quota of 5 resets with the build settings', () => {
  it('resets the count when the setup script changes', async () => {
    await savedAndBuilt();
    runsStore.reserveSimulations('acme', 'web', store.simulationHash('acme', 'web'), [1, 2, 3, 4, 5].map((n) => simulation(n, store.simulationHash('acme', 'web'))));
    expect((await reply('GET', ENV, { query: repo })).body).toMatchObject({ simulations: { used: 5 } });

    await saveConfig({ setupScript: 'make' });
    await reply('POST', `${ENV}/build`, { body: repo });
    succeedLatestBuild();

    const after = await reply('GET', ENV, { query: repo });
    expect(after.body).toMatchObject({ simulations: { used: 0, limit: 5 } });
    expect(await simulate([6])).toMatchObject({ status: 202 });
  });

  it('resets the count when a variable changes', async () => {
    await savedAndBuilt();
    const hash = store.simulationHash('acme', 'web');
    runsStore.reserveSimulations('acme', 'web', hash, [1, 2, 3, 4, 5].map((n) => simulation(n, hash)));
    expect((await reply('GET', ENV, { query: repo })).body).toMatchObject({ simulations: { used: 5 } });

    store.setVariable('acme', 'web', { name: 'MODE', value: 'b', secret: false }, 2);

    const after = await reply('GET', ENV, { query: repo });
    expect(after.body).toMatchObject({ simulations: { used: 0, limit: 5 } });
  });
});
