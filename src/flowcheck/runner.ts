import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { Repository } from '../review/git.ts';
import { selectFlows } from './agent.ts';
import { applyFlowcheckOverrides, parseConfigJson, parseFlowcheckConfig } from './config.ts';
import { readEvidenceFile, type EvidenceStore } from './evidence.ts';
import { matchFlows } from './flows/match.ts';
import { flowHash, parseFlowText } from './flows/schema.ts';
import { buildGraph } from './graph/build.ts';
import { blastRadius } from './graph/blast.ts';
import { exportCommit, makeTreeWritable } from './sandbox/checkout.ts';
import { buildDockerRunArgs, buildEnvFileText } from './sandbox/docker-args.ts';
import { execDocker } from './sandbox/image.ts';
import { startIsolatedEgress, type IsolatedEgress } from './sandbox/network.ts';
import type { FlowcheckStore } from './store.ts';
import type {
  ChangedLines,
  FileInput,
  Flow,
  FlowMatch,
  FlowResult,
  FlowStatus,
  RunStatus,
  SandboxPlan,
  SandboxResults,
  FlowcheckConfig,
  FlowcheckOverrides,
  FlowcheckRun,
} from './types.ts';

export interface FlowcheckRunInput {
  owner: string;
  repo: string;
  number: number;
  head: string; // head commit sha, 40 lowercase hex
  baseSha: string; // base commit sha. The config file and trusted flows come from here.
  overrides?: FlowcheckOverrides; // the repository's Flowcheck settings from the dashboard; they win over the config file
  repositoryPath: string; // a git repo holding both commits (the worker's clone)
  changes: ChangedLines[]; // from diffChangedLines in src/flowcheck/changes.ts
  trigger: 'pull_request' | 'manual';
  runId?: string; // default crypto.randomUUID() (lowercase)
  store: FlowcheckStore;
  /**
   * Whether the pass saves its own run row. Default true. A composing caller that owns the shared
   * run row (the worker service merging a journey pass into the same run) passes false so this
   * pass's terminal result cannot overwrite the aggregate before the other pass has run.
   */
  persistRun?: boolean;
  evidence: EvidenceStore;
  workRoot: string; // absolute directory for per-run work folders
  image: string; // sandbox image, for example open-greptile-flowcheck:driver-v2
  dockerBin?: string; // default "docker"
  ask?: (prompt: string) => Promise<string>; // optional model used only to rank flows
  prepareSandbox?: (signal?: AbortSignal) => Promise<void>; // makes the sandbox image ready; runs only when flows will run
  /** Default startIsolatedEgress. Injection seam for tests: the lease itself is production code. */
  startEgress?: typeof startIsolatedEgress;
  signal?: AbortSignal;
  now?: () => number; // default Date.now
  spawnDocker?: (
    args: string[],
    options: { signal?: AbortSignal; timeoutMs: number; name: string },
  ) => Promise<{ code: number | null; timedOut: boolean }>; // injectable for tests; default confirms daemon removal and reaps the attached CLI before settling
}

type SpawnDocker = NonNullable<FlowcheckRunInput['spawnDocker']>;
type SpawnResult = Awaited<ReturnType<SpawnDocker>>;

interface Layout {
  runId: string;
  name: string;
  work: string;
  workspace: string;
  planFile: string;
  envFile: string;
  evidenceDir: string;
}

interface Outcome {
  status: RunStatus;
  reason?: string;
  results?: SandboxResults;
}

/** A run that stops with a specific reason. Any other throw becomes reason 'internal'. */
class FlowcheckStop extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = 'FlowcheckStop';
    this.reason = reason;
  }
}

/** The Docker CLI is gone, but its daemon has not confirmed the workload stopped. Keep its lease. */
class SandboxCleanupError extends Error {}

const CONFIG_PATH = '.opengreptile/flowcheck.json';
const FLOWS_DIR = '.opengreptile/flows';
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
const SKIPPED_DIRS = new Set(['node_modules', 'dist']);
const MAX_GRAPH_FILES = 3000;
const MAX_GRAPH_BYTES = 20 * 1024 * 1024;
const MAX_PROMPT_FILES = 200;
const FLOW_STATUSES: readonly FlowStatus[] = ['passed', 'failed', 'error', 'skipped'];
const CONTAINER_CLEANUP_TIMEOUT_MS = 10_000;
const CONTAINER_EXIT_GRACE_MS = 5_000;

/** Runs one Flowcheck pass for a pull request. Never throws: failures become a run with status 'error'. */
export async function runFlowcheck(input: FlowcheckRunInput): Promise<FlowcheckRun> {
  const now = input.now ?? Date.now;
  const startedAt = now();
  const runId = input.runId ?? randomUUID();
  const spawnDocker = input.spawnDocker ?? defaultSpawnDocker(input.dockerBin ?? 'docker');

  let layout: Layout | undefined;
  let outcome: Outcome;
  try {
    layout = layoutFor(input, runId);
    await mkdir(layout.work, { recursive: true, mode: 0o700 });
    outcome = await execute(input, layout, spawnDocker);
  } catch (error) {
    // A cancelled review is reported as such, whatever step it interrupted.
    if (input.signal?.aborted) outcome = { status: 'error', reason: 'cancelled' };
    else outcome = error instanceof FlowcheckStop ? { status: 'error', reason: error.reason } : { status: 'error', reason: 'internal' };
  } finally {
    if (layout) await cleanup(layout);
  }

  const run = buildRun(input, runId, startedAt, now(), outcome);
  if (input.persistRun !== false) {
    try {
      input.store.saveRun(run);
    } catch {
      // The run is still returned so the caller sees its status. runFlowcheck never throws.
    }
  }
  return run;
}

function layoutFor(input: FlowcheckRunInput, runId: string): Layout {
  const evidenceDir = input.evidence.runDir(runId);
  const work = join(input.workRoot, runId);
  return {
    runId,
    name: `flowcheck-${runId.replace(/-/g, '').slice(0, 20)}`,
    work,
    workspace: join(work, 'workspace'),
    planFile: join(work, 'plan.json'),
    envFile: join(work, 'env'),
    evidenceDir,
  };
}

async function execute(input: FlowcheckRunInput, layout: Layout, spawnDocker: SpawnDocker): Promise<Outcome> {
  const gitRepo = new Repository(input.repositoryPath, input.signal);

  if (input.overrides?.enabled === false) return { status: 'skipped', reason: 'disabled_in_settings' };
  const configText = await readIfPresent(gitRepo, input.baseSha, CONFIG_PATH);
  if (configText === undefined && input.overrides?.start === undefined) return { status: 'skipped', reason: 'no_config' };
  const config = parseConfigOrStop(configText, input.overrides);
  if (!config.enabled) return { status: 'skipped', reason: 'disabled' };

  const { flows, candidates } = await loadFlows(input, gitRepo);
  saveCandidates(input, candidates);
  const sourceFiles = await loadSourceFiles(gitRepo, input.head, input.signal);
  const graph = await buildGraph(sourceFiles);
  const blast = blastRadius(graph, input.changes);

  const matches = matchFlows(flows, blast);
  if (matches.length === 0) return { status: 'skipped', reason: 'no_flows' };

  const rank = input.ask ? makeRank(input.ask, blast.changedFiles) : undefined;
  const { selected } = await selectFlows({
    matches,
    max: config.maxFlows,
    ...(rank === undefined ? {} : { rank }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  const selectedFlows = selected.map((match: FlowMatch) => match.flow);

  await exportCommit(input.repositoryPath, input.head, layout.workspace, input.signal);
  await makeTreeWritable(layout.workspace);

  await writePlan(layout.planFile, config, selectedFlows);
  await writeEnvFile(layout.envFile, config);

  if (input.prepareSandbox) {
    try {
      await input.prepareSandbox(input.signal);
    } catch {
      throw new FlowcheckStop('sandbox_unavailable');
    }
  }
  return runInSandbox(input, config, layout, selectedFlows, spawnDocker);
}

/** Reads a file at a commit. Returns undefined when the path is absent there. */
async function readIfPresent(gitRepo: Repository, sha: string, path: string): Promise<string | undefined> {
  const listed = await gitRepo.read(['ls-tree', sha, '--', path]);
  if (listed.trim() === '') return undefined;
  return gitRepo.read(['show', `${sha}:${path}`]);
}

/** The base commit's config file (if any) with the dashboard's settings laid over it. */
function parseConfigOrStop(text: string | undefined, overrides: FlowcheckOverrides | undefined): FlowcheckConfig {
  try {
    return parseFlowcheckConfig(applyFlowcheckOverrides(text === undefined ? {} : parseConfigJson(text), overrides));
  } catch {
    throw new FlowcheckStop('invalid_config');
  }
}

async function listFlowPaths(gitRepo: Repository, sha: string): Promise<string[]> {
  const listing = await gitRepo.read(['ls-tree', '-r', '-z', '--name-only', sha, '--', FLOWS_DIR]);
  return listing.split('\0').filter((path) => path.length > 0);
}

async function parseFlowAt(
  gitRepo: Repository,
  signal: AbortSignal | undefined,
  sha: string,
  path: string,
): Promise<Flow | undefined> {
  try {
    return parseFlowText(await gitRepo.read(['show', `${sha}:${path}`]));
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

interface LoadedFlows {
  /** Trusted flows, plus head-only flows that are approved for their exact content. */
  flows: Flow[];
  /** Valid head-only flows that are not on the base commit. Listed for approval, never run by themselves. */
  candidates: Array<{ flow: Flow; hash: string }>;
}

/**
 * Trusted flows are the ones on the base commit. A head-only flow runs only when it is approved
 * for its exact content. Head versions of base flows are ignored.
 */
async function loadFlows(input: FlowcheckRunInput, gitRepo: Repository): Promise<LoadedFlows> {
  const allowed: Flow[] = [];
  const candidates: Array<{ flow: Flow; hash: string }> = [];
  const ids = new Set<string>();

  const basePaths = await listFlowPaths(gitRepo, input.baseSha);
  for (const path of basePaths) {
    const flow = await parseFlowAt(gitRepo, input.signal, input.baseSha, path);
    if (flow && !ids.has(flow.id)) {
      ids.add(flow.id);
      allowed.push(flow);
    }
  }

  const baseIds = new Set(ids);
  const candidateIds = new Set<string>();
  const basePathSet = new Set(basePaths);
  const headPaths = await listFlowPaths(gitRepo, input.head);
  for (const path of headPaths) {
    if (basePathSet.has(path)) continue;
    const flow = await parseFlowAt(gitRepo, input.signal, input.head, path);
    if (!flow || baseIds.has(flow.id)) continue;
    if (!candidateIds.has(flow.id)) {
      candidateIds.add(flow.id);
      candidates.push({ flow, hash: flowHash(flow) });
    }
    if (ids.has(flow.id)) continue;
    if (!input.store.isApproved(input.owner, input.repo, flow.id, flowHash(flow))) continue;
    ids.add(flow.id);
    allowed.push(flow);
  }

  return { flows: allowed, candidates };
}

/** Candidates are informational. A store error here must never fail the run. */
function saveCandidates(input: FlowcheckRunInput, candidates: Array<{ flow: Flow; hash: string }>): void {
  try {
    input.store.saveCandidates(input.owner, input.repo, input.number, input.head, candidates, (input.now ?? Date.now)());
  } catch {
    // The run continues without recording candidates.
  }
}

function isSourcePath(path: string): boolean {
  if (path.split('/').some((segment) => SKIPPED_DIRS.has(segment))) return false;
  return SOURCE_EXTENSIONS.includes(posix.extname(path));
}

async function loadSourceFiles(gitRepo: Repository, head: string, signal?: AbortSignal): Promise<FileInput[]> {
  const listing = await gitRepo.read(['ls-tree', '-r', '-z', '--name-only', head]);
  const paths = listing.split('\0').filter(isSourcePath);

  const files: FileInput[] = [];
  let bytes = 0;
  for (const path of paths) {
    if (files.length >= MAX_GRAPH_FILES) break;
    let text: string;
    try {
      text = await gitRepo.read(['show', `${head}:${path}`]);
    } catch {
      signal?.throwIfAborted();
      continue;
    }
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_GRAPH_BYTES) break;
    files.push({ path, text });
  }
  return files;
}

function buildRankPrompt(matches: FlowMatch[], changedFiles: string[]): string {
  const flowLines = matches.map(
    (match) => `- id ${JSON.stringify(match.flow.id)}, title ${JSON.stringify(match.flow.title)}`,
  );
  const fileLines = changedFiles.slice(0, MAX_PROMPT_FILES).map((file) => `- ${JSON.stringify(file)}`);
  return [
    'Rank the test flows below by how relevant they are to the changed files.',
    'Reply with only a JSON array of flow ids, most relevant first.',
    'Flows:',
    ...flowLines,
    'Changed files:',
    ...fileLines,
  ].join('\n');
}

/** Model ranking. Any failure throws, and selectFlows falls back to the score order. */
function makeRank(
  ask: (prompt: string) => Promise<string>,
  changedFiles: string[],
): (matches: FlowMatch[]) => Promise<string[]> {
  return async (matches) => {
    const answer = await ask(buildRankPrompt(matches, changedFiles));
    const match = /\[[\s\S]*?\]/.exec(answer);
    if (!match) throw new Error('ranking has no JSON array');
    const ranked: unknown = JSON.parse(match[0]);
    if (!Array.isArray(ranked)) throw new Error('ranking is not an array');
    return ranked as string[];
  };
}

async function writePlan(planFile: string, config: FlowcheckConfig, flows: Flow[]): Promise<void> {
  const plan: SandboxPlan = {
    setup: config.setup,
    ...(config.seed === undefined ? {} : { seed: config.seed }),
    appUrl: new URL(config.setup.readyUrl).origin,
    flows,
    maxParallel: config.maxParallel,
    maxAttempts: config.maxAttempts,
  };
  await writeFile(planFile, JSON.stringify(plan), { mode: 0o600 });
  await chmod(planFile, 0o644);
}

async function writeEnvFile(envFile: string, config: FlowcheckConfig): Promise<void> {
  let text = buildEnvFileText(config.env);
  if (config.tailnet) {
    const key = process.env[config.tailnet.authKeyEnv];
    if (key === undefined || key === '') throw new FlowcheckStop('tailnet_key_missing');
    if (/[\r\n\0]/.test(key)) throw new Error('tailnet auth key is not a single line');
    text += `TS_AUTHKEY=${key}\n`;
  }
  await writeFile(envFile, text, { mode: 0o600 });
}

async function runInSandbox(
  input: FlowcheckRunInput,
  config: FlowcheckConfig,
  layout: Layout,
  flows: Flow[],
  spawnDocker: SpawnDocker,
): Promise<Outcome> {
  const startEgress = input.startEgress ?? startIsolatedEgress;
  let egress: IsolatedEgress | undefined;
  let workloadStopped = true;
  try {
    // Only an allowlist run gets a lease: none and open keep their existing none/bridge network.
    if (config.network === 'allowlist') {
      try {
        egress = await startEgress({
          image: input.image,
          allowedDomains: config.allowedDomains,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          ...(input.dockerBin === undefined ? {} : { dockerBin: input.dockerBin }),
        });
      } catch {
        throw new FlowcheckStop('sandbox_failed');
      }
    }

    await mkdir(layout.evidenceDir, { recursive: true, mode: 0o700 });
    await chmod(layout.evidenceDir, 0o777);

    const args = buildDockerRunArgs({
      name: layout.name,
      image: input.image,
      workspace: layout.workspace,
      evidenceDir: layout.evidenceDir,
      planFile: layout.planFile,
      envFile: layout.envFile,
      network: config.network,
      ...(egress === undefined ? {} : { egressUrl: egress.egressUrl, networkName: egress.networkName }),
      desktop: flows.some((flow) => flow.mode === 'desktop'),
    });

    let spawned: SpawnResult;
    try {
      spawned = await spawnDocker(args, {
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        timeoutMs: config.timeoutSeconds * 1000,
        name: layout.name,
      });
    } catch (error) {
      workloadStopped = !(error instanceof SandboxCleanupError);
      throw new FlowcheckStop('sandbox_failed');
    }

    const results = await readResults(layout.evidenceDir);
    if (spawned.timedOut) {
      return results === undefined ? { status: 'error', reason: 'timeout' } : { status: 'error', reason: 'timeout', results };
    }
    if (!results) throw new FlowcheckStop('sandbox_failed');
    return summarize(results);
  } finally {
    // A failed daemon cleanup must not detach the proxy/network from an unconfirmed workload.
    if (workloadStopped && egress !== undefined) {
      try {
        await egress.close();
      } catch {
        throw new FlowcheckStop('sandbox_failed');
      }
    }
  }
}

function summarize(results: SandboxResults): Outcome {
  if (results.setup.status === 'error') {
    return { status: 'error', reason: 'setup_failed', results };
  }
  const executed = results.flows.filter((flow) => flow.status !== 'skipped');
  if (executed.length === 0) {
    return { status: 'skipped', reason: 'no_flows', results };
  }
  const anyFailed = executed.some((flow) => flow.status === 'failed' || flow.status === 'error');
  return { status: anyFailed ? 'failed' : 'passed', results };
}

function buildRun(input: FlowcheckRunInput, runId: string, startedAt: number, finishedAt: number, outcome: Outcome): FlowcheckRun {
  const flows: FlowResult[] = outcome.results?.flows ?? [];
  const run: FlowcheckRun = {
    id: runId,
    owner: input.owner,
    repo: input.repo,
    number: input.number,
    head: input.head,
    status: outcome.status,
    flowCount: flows.length,
    passedCount: flows.filter((flow) => flow.status === 'passed').length,
    failedCount: flows.filter((flow) => flow.status === 'failed' || flow.status === 'error').length,
    startedAt,
    finishedAt,
    trigger: input.trigger,
  };
  if (outcome.reason !== undefined) run.reason = outcome.reason;
  if (outcome.results !== undefined) run.results = outcome.results;
  return run;
}

async function cleanup(layout: Layout): Promise<void> {
  try {
    await Promise.allSettled([
      rm(layout.workspace, { recursive: true, force: true }),
      rm(layout.planFile, { force: true }),
      rm(layout.envFile, { force: true }),
    ]);
    await rmdir(layout.work).catch(() => undefined);
  } catch {
    // Cleanup must never fail the run.
  }
}

async function readResults(evidenceDir: string): Promise<SandboxResults | undefined> {
  try {
    const parsed: unknown = JSON.parse((await readEvidenceFile(join(evidenceDir, 'results.json'))).toString('utf8'));
    return isSandboxResults(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFlowResult(value: unknown): value is FlowResult {
  return (
    isRecord(value) &&
    typeof value.flowId === 'string' &&
    typeof value.title === 'string' &&
    FLOW_STATUSES.includes(value.status as FlowStatus) &&
    Array.isArray(value.attempts) &&
    typeof value.durationMs === 'number'
  );
}

function isSandboxResults(value: unknown): value is SandboxResults {
  if (!isRecord(value)) return false;
  const setup = value.setup;
  if (!isRecord(setup) || (setup.status !== 'passed' && setup.status !== 'error')) return false;
  return Array.isArray(value.flows) && value.flows.every(isFlowResult);
}

/** A local CLI exit alone does not prove that the daemon stopped its container. */
async function waitForContainerCliExit(exited: Promise<void>, hasExited: () => boolean): Promise<boolean> {
  if (hasExited()) return true;
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => resolve(false), CONTAINER_EXIT_GRACE_MS);
  void exited.then(() => resolve(true));
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}

async function containerStop(
  name: string,
  dockerBin: string,
  child: ChildProcess,
  exited: Promise<void>,
  hasExited: () => boolean,
): Promise<void> {
  const exec = execDocker(dockerBin);
  const remove = async (): Promise<void> => {
    const result = await exec(['rm', '--force', name], CONTAINER_CLEANUP_TIMEOUT_MS);
    if (result.code !== 0 && !/no such container/i.test(result.stderr)) {
      throw new Error('Docker did not confirm container removal');
    }
  };
  try {
    try {
      await remove();
    } catch {
      // A daemon-side kill can unblock removal. Its success is not the final confirmation.
      await exec(['kill', name], CONTAINER_CLEANUP_TIMEOUT_MS).catch(() => undefined);
    }
    let reaped = await waitForContainerCliExit(exited, hasExited);
    if (!reaped) {
      child.kill('SIGKILL');
      reaped = await waitForContainerCliExit(exited, hasExited);
    }
    // The first removal may report missing while `run` is still creating the container.
    // Reconcile only after its attached CLI has exited, including when that CLI needed SIGKILL.
    await remove();
    if (!reaped) throw new Error('the attached Docker CLI did not exit after SIGKILL');
  } catch {
    throw new SandboxCleanupError('could not confirm that the sandbox workload stopped');
  }
}

/** Default: settle only after bounded daemon removal and reaping, including abort/error paths. */
function defaultSpawnDocker(dockerBin: string): SpawnDocker {
  return async (args, options) => {
    options.signal?.throwIfAborted();
    const child = spawn(dockerBin, args, { stdio: 'ignore' });
    const exited = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    let closed = false;
    let code: number | null = null;
    let spawnError: Error | undefined;
    let timedOut = false;
    let stopping: Promise<void> | undefined;
    let stopFailure: unknown;
    child.once('error', (error) => { spawnError = error; });
    child.once('close', (exitCode) => {
      closed = true;
      code = exitCode;
      exited.resolve();
    });
    const stop = (): void => {
      clearTimeout(timer);
      if (stopping !== undefined || child.pid === undefined) return;
      // Observe rejection immediately: the attached CLI can outlive a failed daemon command.
      stopping = containerStop(options.name, dockerBin, child, exited.promise, () => closed).then(
        () => { stopped.resolve(); },
        (error: unknown) => { stopFailure = error; stopped.resolve(); },
      );
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    options.signal?.addEventListener('abort', stop, { once: true });
    // Register first, then recheck so an abort during registration cannot disappear.
    if (options.signal?.aborted) stop();
    try {
      await Promise.race([exited.promise, stopped.promise]);
      stop();
      await stopping;
      if (stopFailure !== undefined) throw stopFailure;
      if (spawnError !== undefined) throw spawnError;
      options.signal?.throwIfAborted();
      return { code, timedOut };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', stop);
    }
  };
}
