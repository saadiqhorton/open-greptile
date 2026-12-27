// Flowcheck environment API. createEnvironmentRoutes returns a function that serves these routes and
// returns undefined for any other path. Session and origin checks belong to main.ts. Every change is
// written to the audit log. No reply, error or audit entry carries a variable value.
import { DEFAULT_NETWORK_POLICY } from '../flowcheck/network-policy.ts';
import { EnvironmentServiceError } from '../flowcheck/environment/service.ts';
import { EnvironmentStoreError } from '../flowcheck/environment/store.ts';
import type { EnvironmentStore } from '../flowcheck/environment/store.ts';
import type {
  EnvironmentBlocker,
  EnvironmentBuild,
  EnvironmentConfig,
  EnvironmentVariable,
  FlowcheckRun,
} from '../flowcheck/types.ts';
import type { AuditAction, AuditDetail, AuditLog } from './audit-log.ts';
import type { RouteResult } from './flowcheck-routes.ts';
import type { ApiRequest } from './flowcheck-settings-routes.ts';

export interface EnvironmentView {
  config: EnvironmentConfig;
  configured: boolean;
  variables: EnvironmentVariable[];
  builds: EnvironmentBuild[];
  blockers: EnvironmentBlocker[];
  current: EnvironmentBuild | null;
  needsBuild: boolean;
  simulations: { used: number; limit: number; runs: FlowcheckRun[] };
}

export interface EnvironmentRoutesDeps {
  store: EnvironmentStore;
  runs: { listSimulations(owner: string, repo: string, configHash: string): FlowcheckRun[] };
  /** Starts the build in the background and resolves with the build record it saved. */
  startBuild(owner: string, repo: string): Promise<EnvironmentBuild>;
  /**
   * Reserves the runs atomically, then starts them in the background. Throws SimulationRefusal
   * when the reservation is refused; the route reports that refusal and starts nothing.
   */
  startSimulation(owner: string, repo: string, pullRequests: number[]): Promise<void>;
  audit: AuditLog;
  now?: () => number;
}

const SIMULATION_LIMIT = 5;
const BUILD_SCAN_LIMIT = 100;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;

const PATH = '/api/flowcheck/environment';

/**
 * Thrown by the simulation starter when it refuses to reserve runs: 'build_needed' when no
 * current build matches the environment, 'simulation_limit' when the quota is already used.
 * The route turns it into a 409 and starts nothing.
 */
export class SimulationRefusal extends Error {
  readonly code: 'build_needed' | 'simulation_limit';

  constructor(code: 'build_needed' | 'simulation_limit') {
    super(code);
    this.name = 'SimulationRefusal';
    this.code = code;
  }
}

/** A request refused before any change. Thrown inside a route and turned into its result. */
class Refusal extends Error {
  result: RouteResult;

  constructor(result: RouteResult) {
    super('request refused');
    this.name = 'Refusal';
    this.result = result;
  }
}

function invalid(field: string, message: string): Refusal {
  return new Refusal({ status: 400, body: { error: 'invalid_request', field, message } });
}

function conflict(error: string): Refusal {
  return new Refusal({ status: 409, body: { error } });
}

function notFound(error: string): Refusal {
  return new Refusal({ status: 404, body: { error } });
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid('body', 'must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function repoRef(input: Record<string, unknown>): { owner: string; repo: string } {
  const { owner, repo } = input;
  if (typeof owner !== 'string' || !OWNER.test(owner)) throw invalid('owner', 'must be a GitHub owner name');
  if (typeof repo !== 'string' || !REPO.test(repo)) throw invalid('repo', 'must be a repository name');
  return { owner, repo };
}

function text(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== 'string') throw invalid(field, 'must be text');
  return value;
}

function pullRequests(input: Record<string, unknown>): number[] {
  const value = input.pullRequests;
  if (!Array.isArray(value) || value.length < 1 || value.length > SIMULATION_LIMIT) {
    throw invalid('pullRequests', `must list 1 to ${SIMULATION_LIMIT} pull requests`);
  }
  const numbers: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1) {
      throw invalid('pullRequests', 'must be pull request numbers');
    }
    numbers.push(item);
  }
  if (new Set(numbers).size !== numbers.length) throw invalid('pullRequests', 'must not repeat a pull request');
  return numbers;
}

function defaultConfig(): EnvironmentConfig {
  return {
    setupScript: '',
    setupInstructions: '',
    buildNetwork: { ...DEFAULT_NETWORK_POLICY, custom: [] },
    reviewNetwork: { ...DEFAULT_NETWORK_POLICY, custom: [] },
  };
}

export type EnvironmentRoutesHandler = (request: ApiRequest) => Promise<RouteResult | undefined>;

export function createEnvironmentRoutes(deps: EnvironmentRoutesDeps): EnvironmentRoutesHandler {
  const { store, runs, audit } = deps;
  const now = deps.now ?? Date.now;

  function record(actor: string, action: AuditAction, scope: string, target?: string, detail?: AuditDetail): void {
    audit.record({
      actor,
      action,
      scope,
      ...(target !== undefined && { target }),
      ...(detail !== undefined && { detail }),
      at: now(),
    });
  }

  function view(owner: string, repo: string): EnvironmentView {
    const saved = store.getConfig(owner, repo);
    const current = store.currentBuild(owner, repo) ?? null;
    const simulated = saved === undefined ? [] : runs.listSimulations(owner, repo, store.simulationHash(owner, repo));
    return {
      config: saved ?? defaultConfig(),
      configured: saved !== undefined,
      variables: store.listVariables(owner, repo),
      builds: store.listBuilds(owner, repo),
      blockers: store.listBlockers(owner, repo),
      current,
      needsBuild: current === null,
      simulations: { used: simulated.length, limit: SIMULATION_LIMIT, runs: simulated },
    };
  }

  function getEnvironment(request: ApiRequest): RouteResult {
    const { owner, repo } = repoRef(request.query);
    return { status: 200, body: view(owner, repo) };
  }

  function saveConfig(request: ApiRequest): RouteResult {
    const input = recordOf(request.body);
    const { owner, repo } = repoRef(input);
    if (input.config === undefined) throw invalid('config', 'is required');
    // saveConfig validates the value at runtime and refuses anything that is not an EnvironmentConfig.
    store.saveConfig(owner, repo, input.config as EnvironmentConfig, now());
    record(request.actor, 'environment.update', `${owner}/${repo}`);
    return { status: 200, body: view(owner, repo) };
  }

  function deleteEnvironment(request: ApiRequest): RouteResult {
    const { owner, repo } = repoRef(request.query);
    store.deleteEnvironment(owner, repo);
    record(request.actor, 'environment.delete', `${owner}/${repo}`);
    return { status: 200, body: { ok: true } };
  }

  function setVariable(request: ApiRequest): RouteResult {
    const input = recordOf(request.body);
    const { owner, repo } = repoRef(input);
    const name = text(input, 'name');
    const value = text(input, 'value');
    if (typeof input.secret !== 'boolean') throw invalid('secret', 'must be true or false');
    store.setVariable(owner, repo, { name, value, secret: input.secret }, now());
    record(request.actor, 'environment.variable.set', `${owner}/${repo}`, name, {
      visibility: input.secret ? 'secret' : 'plain',
    });
    return { status: 200, body: view(owner, repo) };
  }

  function deleteVariable(request: ApiRequest): RouteResult {
    const { owner, repo } = repoRef(request.query);
    const name = text(request.query, 'name');
    if (!store.deleteVariable(owner, repo, name)) throw notFound('variable_not_found');
    record(request.actor, 'environment.variable.delete', `${owner}/${repo}`, name);
    return { status: 200, body: view(owner, repo) };
  }

  async function startBuildRoute(request: ApiRequest): Promise<RouteResult> {
    const { owner, repo } = repoRef(recordOf(request.body));
    if (store.getConfig(owner, repo) === undefined) throw conflict('config_needed');
    if (store.listBuilds(owner, repo, BUILD_SCAN_LIMIT).some((build) => build.status === 'building')) {
      return refuseBuild(request.actor, owner, repo, 'build_running');
    }
    let build: EnvironmentBuild;
    try {
      build = await deps.startBuild(owner, repo);
    } catch (error) {
      // The guard above reads rows, so the service's in-memory refusal can still arrive here.
      if (error instanceof EnvironmentServiceError && error.code === 'build_running') {
        return refuseBuild(request.actor, owner, repo, error.code);
      }
      throw error;
    }
    record(request.actor, 'environment.build', `${owner}/${repo}`, build.id);
    return { status: 202, body: view(owner, repo) };
  }

  /**
   * A build refused before this route started one. The service keeps its own running set, so its
   * refusal is reported the same way as the row check here: 409, one audit entry, no build started.
   */
  function refuseBuild(actor: string, owner: string, repo: string, error: string): RouteResult {
    record(actor, 'environment.build', `${owner}/${repo}`, undefined, { outcome: 'refused', reason: error });
    return { status: 409, body: { error } };
  }

  function setBlockerStatus(request: ApiRequest): RouteResult {
    const input = recordOf(request.body);
    const { owner, repo } = repoRef(input);
    const id = text(input, 'id');
    const status = input.status;
    if (status !== 'resolved' && status !== 'skipped') throw invalid('status', "must be 'resolved' or 'skipped'");
    if (!store.listBlockers(owner, repo).some((blocker) => blocker.id === id)) throw notFound('blocker_not_found');
    store.setBlockerStatus(id, status);
    record(request.actor, 'environment.update', `${owner}/${repo}`, `blocker ${id}`, { status });
    return { status: 200, body: view(owner, repo) };
  }

  async function simulate(request: ApiRequest): Promise<RouteResult> {
    const input = recordOf(request.body);
    const { owner, repo } = repoRef(input);
    const numbers = pullRequests(input);
    // Friendly guard only: the starter reserves the runs atomically and enforces the quota itself.
    if (store.currentBuild(owner, repo) === undefined) throw conflict('build_needed');
    await deps.startSimulation(owner, repo, numbers);
    record(request.actor, 'environment.build', `${owner}/${repo}`, `simulate ${numbers.join(',')}`);
    return { status: 202, body: view(owner, repo) };
  }

  const routes = new Map<string, (request: ApiRequest) => RouteResult | Promise<RouteResult>>([
    [`GET ${PATH}`, getEnvironment],
    [`PUT ${PATH}`, saveConfig],
    [`DELETE ${PATH}`, deleteEnvironment],
    [`PUT ${PATH}/variable`, setVariable],
    [`DELETE ${PATH}/variable`, deleteVariable],
    [`POST ${PATH}/build`, startBuildRoute],
    [`POST ${PATH}/blocker`, setBlockerStatus],
    [`POST ${PATH}/simulate`, simulate],
  ]);

  return async (request) => {
    const handler = routes.get(`${request.method} ${request.path}`);
    if (handler === undefined) return undefined;
    try {
      return await handler(request);
    } catch (error) {
      if (error instanceof Refusal) return error.result;
      if (error instanceof SimulationRefusal) return { status: 409, body: { error: error.code } };
      if (error instanceof EnvironmentStoreError) {
        return { status: 400, body: { error: 'invalid_request', message: error.message } };
      }
      throw error;
    }
  };
}
