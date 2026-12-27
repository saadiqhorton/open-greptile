import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnvironmentStore } from '../flowcheck/environment/store.ts';
import { EnvironmentServiceError } from '../flowcheck/environment/service.ts';
import { FlowcheckStore } from '../flowcheck/store.ts';
import type { EnvironmentBuild, EnvironmentConfig, FlowcheckRun } from '../flowcheck/types.ts';
import { AuditLog } from './audit-log.ts';
import {
  createEnvironmentRoutes,
  SimulationRefusal,
  type EnvironmentRoutesHandler,
} from './flowcheck-environment-routes.ts';
import type { RouteResult } from './flowcheck-routes.ts';
import type { ApiRequest } from './flowcheck-settings-routes.ts';

const ENV = '/api/flowcheck/environment';
const ACTOR = 'dana@example.com';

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
let audit: AuditLog;
let started: EnvironmentBuild[];
let startedSimulations: Array<{ owner: string; repo: string; pullRequests: number[] }>;
let refusal: SimulationRefusal | undefined;
let buildRefusal: Error | undefined;
let routes: EnvironmentRoutesHandler;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'environment-routes-'));
  db = new DatabaseSync(join(dir, 'flowcheck.sqlite'));
  store = new EnvironmentStore(db);
  runsStore = new FlowcheckStore(db);
  audit = new AuditLog(db);
  started = [];
  startedSimulations = [];
  refusal = undefined;
  buildRefusal = undefined;
  routes = createEnvironmentRoutes({
    store,
    audit,
    now: () => 1_000,
    runs: {
      listSimulations(owner, repo, simulationHash) {
        return runsStore.listSimulations(owner, repo, simulationHash);
      },
    },
    async startBuild(owner, repo) {
      if (buildRefusal !== undefined) throw buildRefusal;
      const build: EnvironmentBuild = {
        id: `build-${started.length + 1}`,
        owner,
        repo,
        configHash: store.configHash(owner, repo),
        commit: 'a'.repeat(40),
        status: 'building',
        log: '',
        startedAt: 1_000,
      };
      store.saveBuild(build);
      started.push(build);
      return build;
    },
    // Mirrors the service: reserve every run for the current simulation hash in one transaction,
    // or refuse with the typed error. Never reserves a partial request.
    async startSimulation(owner, repo, pullRequests) {
      if (refusal !== undefined) throw refusal;
      if (store.currentBuild(owner, repo) === undefined) throw new SimulationRefusal('build_needed');
      const simulationHash = store.simulationHash(owner, repo);
      const reserved = pullRequests.map((number) => simulation(number, simulationHash));
      if (!runsStore.reserveSimulations(owner, repo, simulationHash, reserved)) {
        throw new SimulationRefusal('simulation_limit');
      }
      startedSimulations.push({ owner, repo, pullRequests });
    },
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function call(method: string, path: string, parts: { query?: Record<string, string>; body?: unknown } = {}): Promise<RouteResult | undefined> {
  const request: ApiRequest = { method, path, query: parts.query ?? {}, body: parts.body, actor: ACTOR };
  return routes(request);
}

async function reply(method: string, path: string, parts?: { query?: Record<string, string>; body?: unknown }): Promise<RouteResult> {
  const result = await call(method, path, parts);
  if (result === undefined) throw new Error('route did not answer');
  return result;
}

const repo = { owner: 'acme', repo: 'web' };

function saveConfig(overrides: Partial<EnvironmentConfig> = {}): Promise<RouteResult> {
  return reply('PUT', ENV, { body: { ...repo, config: { ...config, ...overrides } } });
}

function succeedLatestBuild(): void {
  const build = started[started.length - 1];
  store.saveBuild({ ...build, status: 'succeeded', image: 'flowcheck-env:abc', finishedAt: 2_000 });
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

function refuseWith(error: SimulationRefusal): void {
  refusal = error;
}

describe('reads', () => {
  it('returns the default view when nothing is saved', async () => {
    const result = await reply('GET', ENV, { query: repo });
    expect(result.status).toBe(200);
    const view = result.body as Record<string, unknown>;
    expect(view.configured).toBe(false);
    expect(view.config).toEqual({
      setupScript: '',
      setupInstructions: '',
      buildNetwork: { internet: true, domains: 'all', custom: [] },
      reviewNetwork: { internet: true, domains: 'all', custom: [] },
    });
    expect(view.needsBuild).toBe(true);
    expect(view.current).toBeNull();
    expect(view.variables).toEqual([]);
    expect(view.simulations).toEqual({ used: 0, limit: 5, runs: [] });
  });

  it('leaves paths it does not serve to other routes', async () => {
    expect(await call('GET', '/api/flowcheck/settings', { query: repo })).toBeUndefined();
    expect(await call('PATCH', ENV, { body: repo })).toBeUndefined();
  });

  it('refuses a malformed owner with the field name and no echo of the input', async () => {
    const result = await reply('GET', ENV, { query: { owner: 'bad owner!', repo: 'web' } });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: 'invalid_request', field: 'owner' });
    expect(JSON.stringify(result.body)).not.toContain('bad owner');
  });
});

describe('config', () => {
  it('saves the config, returns the view and records the change', async () => {
    const result = await saveConfig();
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ configured: true, config, needsBuild: true });
    const entries = audit.list({ scope: 'acme/web' }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: 'environment.update', actor: ACTOR, scope: 'acme/web' });
  });

  it('refuses an invalid config and saves nothing', async () => {
    const result = await reply('PUT', ENV, { body: { ...repo, config: { ...config, setupScript: 42 } } });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: 'invalid_request' });
    expect((await reply('GET', ENV, { query: repo })).body).toMatchObject({ configured: false });
    expect(audit.list({ scope: 'acme/web' }).entries).toHaveLength(0);
  });

  it('refuses a body without a config', async () => {
    const result = await reply('PUT', ENV, { body: repo });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ field: 'config' });
  });

  it('refuses a body that is not an object', async () => {
    const result = await reply('PUT', ENV, { body: ['acme', 'web'] });
    expect(result.status).toBe(400);
  });

  it('deletes the environment and records the deletion', async () => {
    await saveConfig();
    expect(await reply('DELETE', ENV, { query: repo })).toEqual({ status: 200, body: { ok: true } });
    expect((await reply('GET', ENV, { query: repo })).body).toMatchObject({ configured: false });
    expect(audit.list({ scope: 'acme/web' }).entries.map((entry) => entry.action)).toContain('environment.delete');
  });
});

describe('variables', () => {
  it('returns a plain variable with its value', async () => {
    const result = await reply('PUT', `${ENV}/variable`, {
      body: { ...repo, name: 'API_URL', value: 'https://app.example.com', secret: false },
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ variables: [{ name: 'API_URL', secret: false, value: 'https://app.example.com' }] });
  });

  it('never returns or audits a secret value', async () => {
    const secret = 'hunter2-SECRET-value';
    const put = await reply('PUT', `${ENV}/variable`, { body: { ...repo, name: 'API_TOKEN', value: secret, secret: true } });
    expect(put.body).toMatchObject({ variables: [{ name: 'API_TOKEN', secret: true }] });
    const get = await reply('GET', ENV, { query: repo });
    const entries = audit.list({ scope: 'acme/web' }).entries;
    expect(entries.map((entry) => entry.detail)).toEqual([{ visibility: 'secret' }]);
    for (const body of [put.body, get.body, entries]) {
      expect(JSON.stringify(body)).not.toContain(secret);
    }
  });

  it('refuses a malformed name without echoing the value', async () => {
    const result = await reply('PUT', `${ENV}/variable`, { body: { ...repo, name: 'lower-case', value: 'LEAKED-VALUE-1', secret: true } });
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).not.toContain('LEAKED-VALUE-1');
    expect(audit.list({ scope: 'acme/web' }).entries).toHaveLength(0);
  });

  it.each(['\n', '\r', '\0'])(
    'refuses a value with %j without persisting or echoing it',
    async (character) => {
      const result = await reply('PUT', `${ENV}/variable`, {
        body: { ...repo, name: 'TOKEN', value: `abc${character}LEAKED-VALUE-2`, secret: true },
      });
      expect(result.status).toBe(400);
      expect(result.body).toEqual({
        error: 'invalid_request',
        message: expect.any(String),
      });
      expect(JSON.stringify(result.body)).not.toContain('LEAKED-VALUE-2');
      expect(store.listVariables('acme', 'web')).toEqual([]);
      expect(audit.list({ scope: 'acme/web' }).entries).toHaveLength(0);
    },
  );

  it('refuses a value that is not text', async () => {
    const result = await reply('PUT', `${ENV}/variable`, { body: { ...repo, name: 'PORT', value: 3000, secret: false } });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ field: 'value' });
  });

  it('refuses a secret flag that is not true or false', async () => {
    const result = await reply('PUT', `${ENV}/variable`, { body: { ...repo, name: 'PORT', value: '3000', secret: 'yes' } });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ field: 'secret' });
  });

  it('deletes a variable, then answers 404 for one that is gone', async () => {
    await reply('PUT', `${ENV}/variable`, { body: { ...repo, name: 'PORT', value: '3000', secret: false } });
    const deleted = await reply('DELETE', `${ENV}/variable`, { query: { ...repo, name: 'PORT' } });
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({ variables: [] });
    const again = await reply('DELETE', `${ENV}/variable`, { query: { ...repo, name: 'PORT' } });
    expect(again).toEqual({ status: 404, body: { error: 'variable_not_found' } });
  });
});

describe('builds', () => {
  it('refuses a build before a config is saved', async () => {
    const result = await reply('POST', `${ENV}/build`, { body: repo });
    expect(result).toEqual({ status: 409, body: { error: 'config_needed' } });
    expect(started).toHaveLength(0);
  });

  it('starts one build and refuses another while it runs', async () => {
    await saveConfig();
    const first = await reply('POST', `${ENV}/build`, { body: repo });
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ builds: [{ status: 'building' }], needsBuild: true });
    expect(await reply('POST', `${ENV}/build`, { body: repo })).toEqual({ status: 409, body: { error: 'build_running' } });
    expect(started).toHaveLength(1);
    const entries = audit.list({ scope: 'acme/web', action: 'environment.build' }).entries;
    expect(entries).toHaveLength(2);
    expect(entries[0].detail).toEqual({ outcome: 'refused', reason: 'build_running' });
    expect(entries[0].target).toBeUndefined();
  });

  it('reports a service build refusal the row guard cannot see as 409 and audits it', async () => {
    await saveConfig();
    buildRefusal = new EnvironmentServiceError('build_running', 'a build is already running for this repository');
    const result = await reply('POST', `${ENV}/build`, { body: repo });
    expect(result).toEqual({ status: 409, body: { error: 'build_running' } });
    expect(started).toHaveLength(0);
    const entries = audit.list({ scope: 'acme/web', action: 'environment.build' }).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].detail).toEqual({ outcome: 'refused', reason: 'build_running' });
  });

  it('leaves another service failure as a failure instead of a refusal', async () => {
    await saveConfig();
    buildRefusal = new Error('docker unavailable');
    await expect(reply('POST', `${ENV}/build`, { body: repo })).rejects.toThrow('docker unavailable');
    expect(started).toHaveLength(0);
    expect(audit.list({ scope: 'acme/web', action: 'environment.build' }).entries).toHaveLength(0);
  });

  it('needs a build again once the saved settings change', async () => {
    await saveConfig();
    await reply('POST', `${ENV}/build`, { body: repo });
    succeedLatestBuild();
    expect((await reply('GET', ENV, { query: repo })).body).toMatchObject({ needsBuild: false, current: { id: 'build-1', status: 'succeeded' } });

    await reply('PUT', `${ENV}/variable`, { body: { ...repo, name: 'PORT', value: '3000', secret: false } });
    expect((await reply('GET', ENV, { query: repo })).body).toMatchObject({ needsBuild: true, current: null });
  });
});

describe('blockers', () => {
  it('resolves a blocker of this repository and records it', async () => {
    const blocker = store.recordBlocker('acme', 'web', 'run-1', { kind: 'login', message: 'Sign in is required' }, 10);
    const result = await reply('POST', `${ENV}/blocker`, { body: { ...repo, id: blocker.id, status: 'resolved' } });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ blockers: [{ id: blocker.id, status: 'resolved' }] });
    expect(audit.list({ scope: 'acme/web' }).entries[0].detail).toEqual({ status: 'resolved' });
  });

  it('refuses a blocker that belongs to another repository', async () => {
    const other = store.recordBlocker('acme', 'other', 'run-1', { kind: 'network', message: 'Host is blocked' }, 10);
    const result = await reply('POST', `${ENV}/blocker`, { body: { ...repo, id: other.id, status: 'skipped' } });
    expect(result).toEqual({ status: 404, body: { error: 'blocker_not_found' } });
    expect(store.listBlockers('acme', 'other')[0].status).toBe('open');
  });

  it('accepts only resolved or skipped', async () => {
    const blocker = store.recordBlocker('acme', 'web', 'run-1', { kind: 'setup', message: 'Install failed' }, 10);
    const result = await reply('POST', `${ENV}/blocker`, { body: { ...repo, id: blocker.id, status: 'open' } });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ field: 'status' });
  });
});

describe('simulations', () => {
  async function savedAndBuilt(): Promise<void> {
    await saveConfig();
    await reply('POST', `${ENV}/build`, { body: repo });
    succeedLatestBuild();
  }

  function reserve(numbers: number[], simulationHash = store.simulationHash('acme', 'web')): void {
    runsStore.reserveSimulations('acme', 'web', simulationHash, numbers.map((number) => simulation(number, simulationHash)));
  }

  function usedNumbers(): number[] {
    return runsStore.listSimulations('acme', 'web', store.simulationHash('acme', 'web')).map((item) => item.number);
  }

  it('needs a matching build', async () => {
    await saveConfig();
    const result = await reply('POST', `${ENV}/simulate`, { body: { ...repo, pullRequests: [7] } });
    expect(result).toEqual({ status: 409, body: { error: 'build_needed' } });
    expect(startedSimulations).toHaveLength(0);
  });

  it('refuses lists of 0 or more than 5 pull requests, repeats and non-numbers', async () => {
    await savedAndBuilt();
    for (const pullRequests of [[], [1, 2, 3, 4, 5, 6], [1, 1], [0], [1.5], ['7']]) {
      const result = await reply('POST', `${ENV}/simulate`, { body: { ...repo, pullRequests } });
      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({ field: 'pullRequests' });
    }
    expect(startedSimulations).toHaveLength(0);
  });

  it('counts the simulations of the current simulation hash, not the build config hash', async () => {
    await savedAndBuilt();
    reserve([1, 2, 3, 4]);
    const result = await reply('GET', ENV, { query: repo });
    expect(result.body).toMatchObject({ simulations: { used: 4, limit: 5 } });
    const view = result.body as { simulations: { runs: FlowcheckRun[] } };
    expect(view.simulations.runs.map((item) => item.number)).toEqual([4, 3, 2, 1]);
    expect(view.simulations.runs.every((item) => item.simulationConfigHash === store.simulationHash('acme', 'web'))).toBe(true);
    expect(store.simulationHash('acme', 'web')).not.toBe(store.configHash('acme', 'web'));
  });

  it('resets the quota when only the instructions change, keeping the build reusable', async () => {
    await savedAndBuilt();
    reserve([1, 2, 3, 4, 5]);
    expect((await reply('GET', ENV, { query: repo })).body).toMatchObject({ simulations: { used: 5 } });

    await saveConfig({ setupInstructions: 'Now run npm start on port 4000.' });

    const afterEdit = await reply('GET', ENV, { query: repo });
    expect(afterEdit.body).toMatchObject({
      simulations: { used: 0, runs: [] },
      needsBuild: false,
      current: { id: 'build-1', status: 'succeeded' },
    });

    const launched = await reply('POST', `${ENV}/simulate`, { body: { ...repo, pullRequests: [6, 7] } });
    expect(launched.status).toBe(202);
    expect(usedNumbers()).toEqual([7, 6]);
  });

  it('reports a typed service refusal as 409 and records no success', async () => {
    await savedAndBuilt();
    refuseWith(new SimulationRefusal('simulation_limit'));
    const result = await reply('POST', `${ENV}/simulate`, { body: { ...repo, pullRequests: [7] } });
    expect(result).toEqual({ status: 409, body: { error: 'simulation_limit' } });
    expect(startedSimulations).toHaveLength(0);
    expect(audit.list({ scope: 'acme/web', action: 'environment.build' }).entries).toHaveLength(1);
    expect(JSON.stringify(audit.list({ scope: 'acme/web' }).entries)).not.toContain('simulate');
  });

  it('maps a service build refusal that the route guard cannot see', async () => {
    await savedAndBuilt();
    refuseWith(new SimulationRefusal('build_needed'));
    const result = await reply('POST', `${ENV}/simulate`, { body: { ...repo, pullRequests: [7] } });
    expect(result).toEqual({ status: 409, body: { error: 'build_needed' } });
    expect(startedSimulations).toHaveLength(0);
    expect(audit.list({ scope: 'acme/web', action: 'environment.build' }).entries).toHaveLength(1);
  });

  it('refuses a request that would pass the limit of 5 without reserving any of it', async () => {
    await savedAndBuilt();
    reserve([1, 2, 3, 4]);
    const result = await reply('POST', `${ENV}/simulate`, { body: { ...repo, pullRequests: [7, 8] } });
    expect(result).toEqual({ status: 409, body: { error: 'simulation_limit' } });
    expect(startedSimulations).toHaveLength(0);
    expect(usedNumbers()).toEqual([4, 3, 2, 1]);
    expect(runsStore.loadRun('simulation-7')).toBeUndefined();
  });

  it('answers 202 with the running reservations it saved', async () => {
    await savedAndBuilt();
    reserve([1, 2, 3]);
    const result = await reply('POST', `${ENV}/simulate`, { body: { ...repo, pullRequests: [7, 8] } });
    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({
      simulations: {
        used: 5,
        limit: 5,
        runs: [
          { number: 8, status: 'running', simulationConfigHash: store.simulationHash('acme', 'web') },
          { number: 7, status: 'running', simulationConfigHash: store.simulationHash('acme', 'web') },
          { number: 3, status: 'running' },
          { number: 2, status: 'running' },
          { number: 1, status: 'running' },
        ],
      },
    });
    expect(startedSimulations).toEqual([{ owner: 'acme', repo: 'web', pullRequests: [7, 8] }]);
    expect(audit.list({ scope: 'acme/web', action: 'environment.build' }).entries).toHaveLength(2);
  });
});
