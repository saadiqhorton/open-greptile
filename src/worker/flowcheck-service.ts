import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { diffChangedLines } from '../flowcheck/changes.ts';
import { EvidenceStore } from '../flowcheck/evidence.ts';
import { runFlowcheck } from '../flowcheck/runner.ts';
import { resolveRunSettings } from '../flowcheck/run-settings.ts';
import { decideRun } from '../flowcheck/run-decision.ts';
import { SettingsStore } from '../flowcheck/settings-store.ts';
import { EnvironmentStore } from '../flowcheck/environment/store.ts';
import { EnvironmentService } from '../flowcheck/environment/service.ts';
import { JourneyStore } from '../flowcheck/journeys/store.ts';
import { runJourneyPass, type JourneyPassOutcome } from '../flowcheck/journeys/orchestrate.ts';
import { buildGraph } from '../flowcheck/graph/build.ts';
import { Repository } from '../review/git.ts';
import { blastRadius } from '../flowcheck/graph/blast.ts';
import type { AskModel, FlowcheckRun, Journey, JourneyReport, JourneyResult, RunEvent } from '../flowcheck/types.ts';
import { SimulationRefusal } from './flowcheck-environment-routes.ts';
import { OnDemandRefusal } from './flowcheck-routes.ts';
import { createFlowcheckSettingsRoutes, type ApiRequest } from './flowcheck-settings-routes.ts';
import { createEnvironmentRoutes } from './flowcheck-environment-routes.ts';
import { createJourneyRoutes } from './flowcheck-journey-routes.ts';
import { AuditLog } from './audit-log.ts';
import { FlowcheckStore } from '../flowcheck/store.ts';
import { SandboxImage, execDocker } from '../flowcheck/sandbox/image.ts';
import type { Job } from './types.ts';
import { dataDir, defaultProvider, getProvider, github } from './config.ts';
import { modelStructured } from '../review/providers.ts';
import { pullRequestSummary, defaultBranchHead, fetchRepository, installedRepositories } from './github.ts';
import { startDriver } from '../flowcheck/driver.ts';
import { startIsolatedEgress } from '../flowcheck/sandbox/network.ts';
import { purgeExpiredEvidence } from '../flowcheck/retention.ts';
import type { EnvironmentServiceDeps } from '../flowcheck/environment/service.ts';
import type { PullRequestFacts } from '../review/filters.ts';
import { DEFAULT_NETWORK_POLICY } from '../flowcheck/network-policy.ts';
import type { EnvironmentConfig, RunStatus } from '../flowcheck/types.ts';
import { initializeStore, settingsFor } from './store.ts';
import { flowcheckOverridesSchema } from '../flowcheck/config.ts';
import { exportCommit } from '../flowcheck/sandbox/checkout.ts';

/**
 * `baseSha` is the trusted current base-branch policy ref: the config file and trusted flows come
 * from it. `diffBaseSha` is the pull request's merge base, the only base a changed-line, blast or
 * inline-anchor diff may use.
 */
export type ResolvedFlowcheckPull = {
  job: Job;
  repositoryPath: string;
  baseSha: string;
  diffBaseSha: string;
  head: string;
  facts: PullRequestFacts;
};
export type FlowcheckExecution = {
  job: Job;
  repositoryPath: string;
  /** Trusted base-branch policy ref for reads of the config file and trusted flows. */
  baseSha: string;
  /** Merge base of the pull request: the base for changed lines, blast radius and anchors. */
  diffBaseSha: string;
  headSha: string;
  facts?: PullRequestFacts;
  event?: RunEvent;
  trigger?: FlowcheckRun['trigger'];
  posting: boolean;
  runId?: string;
  ask?: AskModel;
  signal?: AbortSignal;
  onProgress?: (progress: { done: number; total: number; current?: string }) => void;
  /** Ordered observer. `observerStarted` means the initial running state was already delivered. */
  onUpdate?: (run: FlowcheckRun) => void | Promise<void>;
  observerStarted?: boolean;
  simulationConfigHash?: string;
};

type Deps = {
  root: string;
  sandbox?: SandboxImage;
  askFor?: (owner: string, repo: string) => AskModel;
  resolvePull?: (owner: string, repo: string, number: number, head?: string, signal?: AbortSignal) => Promise<ResolvedFlowcheckPull>;
  checkoutDefault?: EnvironmentServiceDeps['checkout'];
  /** The default branch tip and a repository holding it, for an on-demand run. */
  resolveDefault?: (owner: string, repo: string, signal?: AbortSignal) => Promise<{ repositoryPath: string; head: string }>;
  /**
   * Demo mode: an on-demand run needs no Docker, GitHub or model. It walks each flow's own steps and
   * reports them as passed, so the dashboard can be tried end to end. Never set by the real worker.
   */
  simulate?: boolean;
  now?: () => number;
  runJourneys?: typeof runJourneyPass;
  runScripted?: typeof runFlowcheck;
  /** True only for the real worker composition: starts the unref'd daily evidence sweep. */
  retention?: boolean;
};

type StartRunInput = {
  owner: string;
  repo: string;
  number: number;
  head?: string;
  trigger: 'manual' | 'comment';
  /** A GitHub comment id. Recorded durably so a redelivered webhook starts no second run. */
  commentId?: string | number;
  onUpdate?: (run: FlowcheckRun) => void | Promise<void>;
};

type OnDemandInput = {
  owner: string;
  repo: string;
  /** Saved flow ids to run. Missing or empty means every saved flow in the repository. */
  flowIds?: string[];
};

/** Pull request number stored for a run that belongs to no pull request. */
export const ON_DEMAND_NUMBER = 0;
const SIMULATED_STEP_MS = 400;

type Task = { controller: AbortController; done: Promise<void> };

const JOURNEY_TEMP_PREFIX = 'flowcheck-journey-';
const RETENTION_INTERVAL_MS = 24 * 60 * 60_000;
const MAX_GRAPH_BYTES = 20 * 1024 * 1024;

/** Worker-local, durable Flowcheck composition. No GitHub publication is performed here. */
export class FlowcheckService {
  readonly store: FlowcheckStore;
  readonly evidence: EvidenceStore;
  readonly environments: EnvironmentStore;
  readonly journeys: JourneyStore;
  readonly settings: SettingsStore;
  readonly audit: AuditLog;
  readonly sandbox: SandboxImage;
  readonly builds: EnvironmentService;
  readonly #db: DatabaseSync;
  readonly #root: string;
  readonly #now: () => number;
  readonly #askFor: (owner: string, repo: string) => AskModel;
  readonly #resolvePull: NonNullable<Deps['resolvePull']>;
  readonly #checkout: NonNullable<Deps['checkoutDefault']>;
  readonly #runJourneys: typeof runJourneyPass;
  readonly #runScripted: typeof runFlowcheck;
  readonly #resolveDefault: NonNullable<Deps['resolveDefault']>;
  readonly #simulate: boolean;
  readonly #tasks = new Set<Task>();
  #recovered = false;
  #closed = false;
  #retentionTimer?: NodeJS.Timeout;

  constructor(deps: Deps) {
    this.#root = deps.root;
    mkdirSync(deps.root, { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(join(deps.root, 'flowcheck.sqlite'));
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS flowcheck_start_idempotency (
        comment_id TEXT PRIMARY KEY, run_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS flowcheck_pull_events (
        owner TEXT NOT NULL COLLATE NOCASE, repo TEXT NOT NULL COLLATE NOCASE,
        number INTEGER NOT NULL, head TEXT NOT NULL, source_at INTEGER NOT NULL, event TEXT NOT NULL,
        PRIMARY KEY (owner, repo, number, head)
      );
    `);
    this.store = new FlowcheckStore(this.#db);
    // The sandbox identity is resolved first: the environment store hashes it into every build
    // config, so a test or custom image hashes its own name while the worker defaults to SANDBOX_IMAGE.
    this.sandbox = deps.sandbox ?? new SandboxImage();
    this.environments = new EnvironmentStore(this.#db, this.sandbox.name);
    this.journeys = new JourneyStore(this.#db);
    this.settings = new SettingsStore(this.#db);
    this.audit = new AuditLog(this.#db);
    this.evidence = new EvidenceStore(join(deps.root, 'evidence'));
    this.#now = deps.now ?? Date.now;
    // Resolved per call: a repository without a provider only fails when a model is actually needed.
    this.#askFor = deps.askFor ?? ((owner, repo) => {
      const ask: AskModel = (request) => {
        const provider = getProvider(settingsFor(owner, repo).provider ?? defaultProvider);
        return modelStructured(provider, request);
      };
      return ask;
    });
    this.#resolvePull = deps.resolvePull ?? defaultResolvePull;
    this.#checkout = deps.checkoutDefault ?? defaultCheckout;
    this.#runJourneys = deps.runJourneys ?? runJourneyPass;
    this.#runScripted = deps.runScripted ?? runFlowcheck;
    this.#resolveDefault = deps.resolveDefault ?? defaultResolveDefault;
    this.#simulate = deps.simulate === true;
    this.builds = new EnvironmentService({
      store: this.environments,
      exec: execDocker(),
      baseImage: this.sandbox,
      workRoot: join(deps.root, 'environment-work'),
      checkout: this.#checkout,
      now: this.#now,
    });
    if (deps.retention === true) this.#startRetention();
  }

  api(request: ApiRequest) {
    const settingsRoute = createFlowcheckSettingsRoutes({ settings: this.settings, audit: this.audit, now: this.#now });
    const environmentRoute = createEnvironmentRoutes({
      store: this.environments,
      runs: this.store,
      startBuild: (owner, repo) => this.builds.startBuild(owner, repo),
      startSimulation: (owner, repo, numbers) => this.startSimulations(owner, repo, numbers),
      audit: this.audit,
      now: this.#now,
    });
    const journeyRoute = createJourneyRoutes({ store: this.journeys, audit: this.audit, now: this.#now });
    return settingsRoute(request).then(async (result) => result ?? await environmentRoute(request) ?? journeyRoute(request));
  }

  /**
   * Runs one Flowcheck execution for an already resolved pull request. Saves a running row before
   * doing work, merges the scripted and journey passes into that single row, and never throws for
   * execution failure: a failure is stored as a terminal run. Publication belongs to the caller.
   */
  async run(input: FlowcheckExecution): Promise<FlowcheckRun> {
    const now = this.#now;
    const runId = input.runId ?? randomUUID();
    // A row reserved by startRun/startSimulations keeps its start time; this call must not reset it.
    const reserved = this.#load(runId);
    const start: FlowcheckRun = {
      id: runId,
      owner: input.job.owner,
      repo: input.job.repo,
      number: input.job.number,
      head: input.headSha,
      status: 'running',
      flowCount: 0,
      passedCount: 0,
      failedCount: 0,
      startedAt: reserved?.startedAt ?? now(),
      trigger: input.trigger ?? reserved?.trigger ?? 'pull_request',
      ...(input.simulationConfigHash === undefined ? {} : { simulationConfigHash: input.simulationConfigHash }),
    };
    this.#save(start);
    if (!input.observerStarted) await notify(input.onUpdate, start);

    try {
      // Changed lines, blast radius and anchors come from the merge base, never from the policy tip.
      const changed = await diffChangedLines(input.repositoryPath, input.diffBaseSha, input.headSha, input.signal);
      const { settings } = resolveRunSettings(
        this.settings.getOverrides('*'),
        this.settings.getOverrides(`${input.job.owner}/${input.job.repo}`),
      );
      const author = input.facts?.author ?? input.job.author ?? '';
      const decision = decideRun({
        settings,
        trigger: decideTrigger(input.trigger),
        ...(input.event === undefined ? {} : { event: input.event }),
        pullRequest: {
          baseBranch: input.facts?.baseBranch ?? input.job.baseBranch ?? '',
          labels: input.facts?.labels ?? [],
          author,
          changedFiles: changed.map((file) => file.path),
        },
        authorPreference: authorPreference(this.settings, author),
      });
      if (!decision.run) {
        const skipped: FlowcheckRun = { ...start, status: 'skipped', reason: decision.reason, finishedAt: now() };
        this.#save(skipped);
        await notify(input.onUpdate, skipped);
        return skipped;
      }

      const config = this.environments.getConfig(input.job.owner, input.job.repo);
      const build = this.builds.currentOrNewer(input.job.owner, input.job.repo);
      const ask = input.ask ?? this.#askFor(input.job.owner, input.job.repo);
      const repository = new Repository(input.repositoryPath, input.signal);
      const graph = await readGraph(repository, input.headSha, input.signal);
      const blast = blastRadius(graph, changed);

      // The scripted runner expects a JSON array of flow ids, which it parses from the reply.
      const scriptedAsk = async (prompt: string) => {
        const provider = getProvider(settingsFor(input.job.owner, input.job.repo).provider ?? defaultProvider);
        const reply = await modelStructured(provider, {
          name: 'flowcheck-flow-ranking',
          instructions:
            'Rank the supplied Flowcheck candidate flows for relevance to the pull request. Return their identifiers in priority order.',
          input: prompt,
          schema: z.strictObject({ ranking: z.array(z.string()) }),
          signal: input.signal,
        });
        return JSON.stringify(reply.ranking);
      };

      let scripted: FlowcheckRun | undefined;
      if (!input.signal?.aborted) {
        scripted = await this.#runScripted({
          owner: input.job.owner,
          repo: input.job.repo,
          number: input.job.number,
          head: input.headSha,
          // The config file and trusted legacy flows come from the base revision only.
          baseSha: input.baseSha,
          repositoryPath: input.repositoryPath,
          changes: changed,
          trigger: input.trigger === 'manual' ? 'manual' : 'pull_request',
          runId,
          store: this.store,
          // The service owns the shared row: this pass contributes its outcome to one merged row.
          persistRun: false,
          evidence: this.evidence,
          workRoot: join(this.#root, 'work'),
          image: this.sandbox.name,
          prepareSandbox: (signal) => this.sandbox.ensure(signal),
          ask: scriptedAsk,
          signal: input.signal,
          now,
        });
      }

      let journey: JourneyPassOutcome | undefined;
      if (config !== undefined && build !== undefined && !input.signal?.aborted) {
        const tempRoot = await mkdtemp(join(tmpdir(), JOURNEY_TEMP_PREFIX));
        const checkoutPath = join(tempRoot, 'checkout');
        try {
          // A fresh head tree: files removed by the pull request cannot survive the overlay.
          await exportCommit(input.repositoryPath, input.headSha, checkoutPath, input.signal);
          journey = await this.#runJourneys({
            owner: input.job.owner,
            repo: input.job.repo,
            number: input.job.number,
            head: input.headSha,
            runId,
            trigger: input.trigger ?? 'pull_request',
            pullRequest: {
              title: input.facts?.title ?? input.job.title ?? '',
              body: input.facts?.description ?? '',
            },
            diffSummary: diffSummary(changed),
            changes: changed,
            blast,
            environment: { config, build },
            journeys: this.journeys,
            environments: this.environments,
            evidence: this.evidence,
            settings,
            ask,
            startDriver,
            startEgress: startIsolatedEgress,
            proxyImage: this.sandbox.name,
            prepareProxyImage: (signal) => this.sandbox.ensure(signal),
            prepareCheckout: async () => checkoutPath,
            posting: input.posting,
            now,
            signal: input.signal,
            onProgress: (progress) => {
              try {
                input.onProgress?.(progress);
              } catch {
                // A progress observer is not part of the execution result.
              }
              // Live update only: the durable row keeps the terminal truth.
              void notify(input.onUpdate, { ...start, progress: { ...progress } });
            },
          });
        } catch {
          journey = { status: 'error', reason: input.signal?.aborted ? 'cancelled' : 'internal' };
        } finally {
          await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
        }
      }

      const terminal = mergeOutcome({ scripted, journey, aborted: input.signal?.aborted === true });
      const report = journey?.report;
      const merged: FlowcheckRun = {
        ...withoutReason(terminal.scripted ?? start),
        id: runId,
        owner: start.owner,
        repo: start.repo,
        number: start.number,
        head: input.headSha,
        status: terminal.status,
        flowCount: terminal.flowCount,
        passedCount: terminal.passedCount,
        failedCount: terminal.failedCount,
        startedAt: start.startedAt,
        finishedAt: now(),
        trigger: start.trigger,
        ...(terminal.reason === undefined ? {} : { reason: terminal.reason }),
        ...(report === undefined ? {} : { report }),
        ...(input.simulationConfigHash === undefined ? {} : { simulationConfigHash: input.simulationConfigHash }),
      };
      this.#save(merged);
      await notify(input.onUpdate, merged);
      return merged;
    } catch {
      const failed: FlowcheckRun = {
        ...start,
        status: 'error',
        reason: input.signal?.aborted ? 'cancelled' : 'internal',
        finishedAt: now(),
      };
      this.#save(failed);
      await notify(input.onUpdate, failed);
      return failed;
    }
  }

  /**
   * Persists a running row, then launches execution in the background. Returns the run id at once.
   * A comment id is recorded durably, so a redelivered comment cannot start a second run for the
   * same id. The optional observer receives the running state first and terminal state last.
   */
  async startRun(input: StartRunInput): Promise<string> {
    if (this.#closed) throw new Error('flowcheck service is closed');
    const commentId = input.commentId === undefined ? undefined : String(input.commentId);
    if (commentId !== undefined) {
      const existing = this.#findCommentRun(commentId);
      if (existing !== undefined) return existing;
    }
    const id = randomUUID();
    const initial: FlowcheckRun = {
      id,
      owner: input.owner,
      repo: input.repo,
      number: input.number,
      head: input.head ?? '',
      status: 'running',
      flowCount: 0,
      passedCount: 0,
      failedCount: 0,
      startedAt: this.#now(),
      trigger: input.trigger,
    };
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      if (commentId !== undefined) {
        const prior = this.#findCommentRun(commentId);
        if (prior !== undefined) {
          this.#db.exec('ROLLBACK');
          return prior;
        }
        this.#db.prepare('INSERT INTO flowcheck_start_idempotency (comment_id, run_id) VALUES (?, ?)').run(commentId, id);
      }
      this.store.saveRun(initial);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }

    const observe = observerQueue(input.onUpdate);
    observe(initial);
    this.#launch((signal) => this.#executeStartedRun(input, id, initial, observe, signal));
    return id;
  }

  async #executeStartedRun(
    input: StartRunInput,
    id: string,
    initial: FlowcheckRun,
    observe: (run: FlowcheckRun) => void,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const pull = await this.#resolvePull(input.owner, input.repo, input.number, input.head, signal);
      await this.run({
        job: pull.job,
        repositoryPath: pull.repositoryPath,
        baseSha: pull.baseSha,
        diffBaseSha: pull.diffBaseSha,
        headSha: pull.head,
        facts: pull.facts,
        trigger: input.trigger,
        posting: true,
        runId: id,
        onUpdate: observe,
        observerStarted: true,
        signal,
      });
    } catch (error) {
      const failed: FlowcheckRun = {
        ...initial,
        status: 'error',
        reason: signal.aborted ? 'cancelled' : reasonFor(error),
        finishedAt: this.#now(),
      };
      this.#save(failed);
      observe(failed);
    }
  }

  /**
   * Runs saved flows against the repository's default branch with no pull request. A row is saved
   * first (number 0, trigger "manual") and the work continues in the background. Refuses with
   * OnDemandRefusal before saving anything when there is nothing to run or no built environment.
   */
  async startOnDemandRun(input: OnDemandInput): Promise<string> {
    if (this.#closed) throw new Error('flowcheck service is closed');
    const saved = this.journeys.list(input.owner, input.repo);
    const wanted = input.flowIds === undefined || input.flowIds.length === 0 ? undefined : new Set(input.flowIds);
    const selected = wanted === undefined ? saved : saved.filter((journey) => wanted.has(journey.id));
    if (selected.length === 0 || (wanted !== undefined && selected.length !== wanted.size)) throw new OnDemandRefusal('no_flows');
    if (!this.#simulate) {
      const config = this.environments.getConfig(input.owner, input.repo);
      const build = this.builds.currentOrNewer(input.owner, input.repo);
      if (config === undefined || build === undefined || build.status !== 'succeeded' || build.image === undefined) {
        throw new OnDemandRefusal('build_needed');
      }
    }
    // One on-demand run per repository at a time: a second sandbox would only fight the first for ports and data.
    if (this.store.listRuns({ owner: input.owner, repo: input.repo, number: ON_DEMAND_NUMBER, limit: 5 }).some((run) => run.status === 'running')) {
      throw new OnDemandRefusal('run_in_progress');
    }
    const id = randomUUID();
    const initial: FlowcheckRun = {
      id,
      owner: input.owner,
      repo: input.repo,
      number: ON_DEMAND_NUMBER,
      head: '',
      status: 'running',
      flowCount: selected.length,
      passedCount: 0,
      failedCount: 0,
      startedAt: this.#now(),
      trigger: 'manual',
    };
    this.store.saveRun(initial);
    const ids = selected.map((journey) => journey.id);
    this.#launch((signal) =>
      this.#simulate ? this.#simulateOnDemand(initial, selected, signal) : this.#executeOnDemand(initial, ids, signal),
    );
    return id;
  }

  async #executeOnDemand(initial: FlowcheckRun, journeyIds: string[], signal: AbortSignal): Promise<void> {
    const { owner, repo } = initial;
    const now = this.#now;
    let tempRoot: string | undefined;
    try {
      const target = await this.#resolveDefault(owner, repo, signal);
      const running: FlowcheckRun = { ...initial, head: target.head };
      this.#save(running);
      const config = this.environments.getConfig(owner, repo);
      const build = this.builds.currentOrNewer(owner, repo);
      if (config === undefined || build === undefined) throw new Error('build_needed');
      const { settings } = resolveRunSettings(this.settings.getOverrides('*'), this.settings.getOverrides(`${owner}/${repo}`));
      tempRoot = await mkdtemp(join(tmpdir(), JOURNEY_TEMP_PREFIX));
      const checkoutPath = join(tempRoot, 'checkout');
      await exportCommit(target.repositoryPath, target.head, checkoutPath, signal);
      const outcome = await this.#runJourneys({
        owner,
        repo,
        number: ON_DEMAND_NUMBER,
        head: target.head,
        runId: initial.id,
        trigger: 'manual',
        pullRequest: { title: 'On-demand run', body: '' },
        diffSummary: '',
        changes: [],
        blast: blastRadius(await buildGraph([]), []),
        environment: { config, build },
        journeys: this.journeys,
        environments: this.environments,
        evidence: this.evidence,
        settings,
        ask: this.#askFor(owner, repo),
        startDriver,
        startEgress: startIsolatedEgress,
        proxyImage: this.sandbox.name,
        prepareProxyImage: (abort) => this.sandbox.ensure(abort),
        prepareCheckout: async () => checkoutPath,
        selection: { journeyIds },
        posting: true,
        now,
        signal,
      });
      const terminal = mergeOutcome({ scripted: undefined, journey: outcome, aborted: signal.aborted });
      const report = outcome.report;
      const finished: FlowcheckRun = {
        ...running,
        status: terminal.status,
        flowCount: terminal.flowCount,
        passedCount: terminal.passedCount,
        failedCount: terminal.failedCount,
        finishedAt: now(),
        ...(terminal.reason === undefined ? {} : { reason: terminal.reason }),
        ...(report === undefined ? {} : { report }),
      };
      this.#save(finished);
    } catch (error) {
      this.#save({ ...initial, status: 'error', reason: signal.aborted ? 'cancelled' : onDemandReason(error), finishedAt: now() });
    } finally {
      if (tempRoot !== undefined) await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Demo only: reports each flow's own steps as carried out, with no sandbox, so the page can be tried. */
  async #simulateOnDemand(initial: FlowcheckRun, flows: Journey[], signal: AbortSignal): Promise<void> {
    const now = this.#now;
    const results: JourneyResult[] = [];
    try {
      let at = 0;
      for (const flow of flows) {
        if (signal.aborted) throw new Error('cancelled');
        await new Promise((resolve) => setTimeout(resolve, SIMULATED_STEP_MS));
        const startedAt = at;
        const steps = flow.steps.map((step, index) => ({
          action: step.action,
          startMs: startedAt + index * 1_000,
          checks: step.checks.map((text) => ({ text, status: 'passed' as const, observed: 'Demo run: not carried out in a sandbox.' })),
        }));
        const durationMs = Math.max(1, flow.steps.length) * 1_000;
        at += durationMs;
        const result: JourneyResult = {
          journeyId: flow.id, title: flow.title, origin: flow.origin, status: 'passed', steps, captions: [], durationMs,
        };
        results.push(result);
        try {
          this.journeys.saveResult(initial.id, initial.owner, initial.repo, ON_DEMAND_NUMBER, result, now());
        } catch {
          // History is a convenience; the report still carries the result.
        }
      }
      const report: JourneyReport = { journeys: results, findings: [], blockers: [], attempts: 1 };
      this.#save({
        ...initial, head: 'demo', status: 'passed', flowCount: results.length, passedCount: results.length,
        failedCount: 0, finishedAt: now(), report,
      });
    } catch (error) {
      this.#save({ ...initial, status: 'error', reason: signal.aborted ? 'cancelled' : reasonFor(error), finishedAt: now() });
    }
  }

  /**
   * Reserves 1 to 5 simulation runs atomically against the current environment's simulation hash,
   * then runs them one at a time without publication. A refusal starts and reserves nothing.
   */
  async startSimulations(owner: string, repo: string, numbers: number[]): Promise<void> {
    if (this.#closed) throw new Error('flowcheck service is closed');
    if (!Array.isArray(numbers) || numbers.length < 1 || numbers.length > 5 || numbers.some((number) => !Number.isSafeInteger(number) || number < 1)) {
      throw new SimulationRefusal('simulation_limit');
    }
    const build = this.builds.currentOrNewer(owner, repo);
    if (build === undefined || build.image === undefined) throw new SimulationRefusal('build_needed');
    let hash: string;
    try {
      hash = this.environments.simulationHash(owner, repo);
    } catch {
      throw new SimulationRefusal('build_needed');
    }
    const startedAt = this.#now();
    const reserved: FlowcheckRun[] = numbers.map((number) => ({
      id: randomUUID(),
      owner,
      repo,
      number,
      head: '',
      status: 'running',
      flowCount: 0,
      passedCount: 0,
      failedCount: 0,
      startedAt,
      trigger: 'simulation',
      simulationConfigHash: hash,
    }));
    if (!this.store.reserveSimulations(owner, repo, hash, reserved)) throw new SimulationRefusal('simulation_limit');

    this.#launch(async (signal) => {
      for (const item of reserved) {
        if (signal.aborted) {
          // A stopped worker still leaves every reservation terminal, so a restart does not invent one.
          this.#save({ ...item, status: 'error', reason: 'cancelled', finishedAt: this.#now(), simulationConfigHash: hash });
          continue;
        }
        try {
          const pull = await this.#resolvePull(owner, repo, item.number, undefined, signal);
          await this.run({
            job: pull.job,
            repositoryPath: pull.repositoryPath,
            baseSha: pull.baseSha,
            diffBaseSha: pull.diffBaseSha,
            headSha: pull.head,
            facts: pull.facts,
            trigger: 'simulation',
            posting: false,
            runId: item.id,
            simulationConfigHash: hash,
            signal,
          });
        } catch (error) {
          this.#save({
            ...item,
            status: 'error',
            reason: signal.aborted ? 'cancelled' : reasonFor(error),
            finishedAt: this.#now(),
            simulationConfigHash: hash,
          });
        }
      }
    });
  }

  /** Worker-local durable ledger: the newest `sourceAt` for one PR head wins. */
  recordPullEvent(input: { owner: string; repo: string; number: number; head: string; event: RunEvent; sourceAt: number }): void {
    this.#db.prepare(`
      INSERT INTO flowcheck_pull_events (owner, repo, number, head, source_at, event) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (owner, repo, number, head) DO UPDATE SET source_at = excluded.source_at, event = excluded.event
      WHERE excluded.source_at > flowcheck_pull_events.source_at
    `).run(input.owner, input.repo, input.number, input.head, input.sourceAt, input.event);
  }

  eventFor(owner: string, repo: string, number: number, head: string): RunEvent | undefined {
    const row = this.#db
      .prepare('SELECT event FROM flowcheck_pull_events WHERE owner = ? AND repo = ? AND number = ? AND head = ?')
      .get(owner, repo, number, head) as { event: RunEvent } | undefined;
    return row?.event;
  }

  /** Finishes rows a previous worker left running and fails builds it left building. Runs once. */
  recover(): void {
    if (this.#recovered || this.#closed) return;
    this.#recovered = true;
    this.builds.recover();
    this.store.recoverRunningRuns(this.#now());
  }

  /** Deletes evidence older than the retention window. Never touches running runs. */
  async sweepEvidence(): Promise<{ removed: number; failed: number }> {
    if (this.#closed) return { removed: 0, failed: 0 };
    return purgeExpiredEvidence({ store: this.store, evidence: this.evidence, now: this.#now });
  }

  /** Starts the daily retention sweep. Only the real worker composition reaches this. */
  #startRetention(): void {
    if (this.#retentionTimer !== undefined || this.#closed) return;
    this.#retentionTimer = setInterval(() => {
      void this.sweepEvidence().catch(() => undefined);
    }, RETENTION_INTERVAL_MS);
    this.#retentionTimer.unref();
  }

  /**
   * Stops the retention timer, aborts in-flight background runs, and closes the connection once
   * those runs have stopped writing. Safe to call twice.
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#retentionTimer !== undefined) {
      clearInterval(this.#retentionTimer);
      this.#retentionTimer = undefined;
    }
    const tasks = [...this.#tasks];
    for (const task of tasks) task.controller.abort();
    const pending = tasks.map((task) => task.done);
    const finish = () => {
      try {
        this.#db.close();
      } catch {
        // A second close, or a connection already closed by shutdown, is not an error here.
      }
    };
    if (pending.length === 0) finish();
    else void Promise.allSettled(pending).then(finish);
  }

  /**
   * Converts repository rows written by the old worker (which stored Flowcheck settings inside the
   * repository JSON) into run settings and an environment. Values already saved win; the legacy
   * property is stripped only after the conversion for that row succeeded.
   */
  migrateLegacySettings(database?: DatabaseSync): void {
    const repositories = database ?? initializeStore();
    const rows = repositories.prepare('SELECT name, settings FROM repositories').all() as Array<{ name: string; settings: string }>;
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.settings);
      } catch {
        continue;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const value = parsed as Record<string, unknown>;
      const legacy = flowcheckOverridesSchema.safeParse(value.flowcheck);
      if (!legacy.success) continue;
      const scope = scopeFor(row.name, value);
      if (scope === undefined) continue;
      const [owner, repo] = scope.split('/');
      const old = legacy.data;
      try {
        if (old.enabled !== undefined) {
          const saved = this.settings.getOverrides(scope);
          if (saved.enabled === undefined) this.settings.saveOverrides(scope, { ...saved, enabled: old.enabled }, this.#now());
        }
        const legacyConfig = legacyEnvironment(old);
        if (legacyConfig !== undefined && this.environments.getConfig(owner, repo) === undefined) {
          this.environments.saveConfig(owner, repo, legacyConfig, this.#now());
        }
      } catch {
        // Leave the legacy property in place so a later start can retry this row.
        continue;
      }
      const cleaned = { ...value };
      delete cleaned.flowcheck;
      repositories.prepare('UPDATE repositories SET settings = ? WHERE name = ?').run(JSON.stringify(cleaned), row.name);
    }
  }

  #findCommentRun(commentId: string): string | undefined {
    const row = this.#db.prepare('SELECT run_id FROM flowcheck_start_idempotency WHERE comment_id = ?').get(commentId) as
      | { run_id: string }
      | undefined;
    return row?.run_id;
  }

  #load(runId: string): FlowcheckRun | undefined {
    try {
      return this.store.loadRun(runId);
    } catch {
      return undefined;
    }
  }

  #save(run: FlowcheckRun): void {
    try {
      this.store.saveRun(run);
    } catch {
      // A closed connection during shutdown must not turn a run into a thrown error.
    }
  }

  #launch(task: (signal: AbortSignal) => Promise<void>): void {
    const controller = new AbortController();
    const entry: Task = { controller, done: Promise.resolve() };
    this.#tasks.add(entry);
    entry.done = (async () => {
      try {
        await task(controller.signal);
      } catch {
        // Background work reports its own terminal state; nothing propagates from here.
      } finally {
        this.#tasks.delete(entry);
      }
    })();
  }
}

let singleton: FlowcheckService | undefined;

/** The lazy worker singleton: migrates, recovers and starts retention exactly once. */
export function getFlowcheckService(): FlowcheckService {
  if (!singleton) {
    singleton = new FlowcheckService({ root: join(dataDir, 'flowcheck'), retention: true });
    singleton.migrateLegacySettings();
    singleton.recover();
  }
  return singleton;
}

async function readGraph(repository: Repository, head: string, signal?: AbortSignal) {
  const tree = await repository.tree(head);
  const files: Array<{ path: string; text: string }> = [];
  let bytes = 0;
  for (const entry of tree.values()) {
    if (!/\.(?:[cm]?[jt]sx?)$/i.test(entry.path)) continue;
    if (bytes + entry.size > MAX_GRAPH_BYTES) continue;
    const text = await repository.blob(entry);
    if (text === undefined) continue;
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_GRAPH_BYTES) break;
    files.push({ path: entry.path, text });
  }
  signal?.throwIfAborted();
  return buildGraph(files);
}

function decideTrigger(trigger: FlowcheckRun['trigger'] | undefined): 'event' | 'comment' | 'dashboard' | 'simulation' {
  if (trigger === 'manual') return 'dashboard';
  if (trigger === 'comment') return 'comment';
  if (trigger === 'simulation') return 'simulation';
  return 'event';
}

function diffSummary(changes: Array<{ path: string; lines: number[] }>): string {
  return changes
    .slice(0, 50)
    .map((change) => `${change.path} (${change.lines.length} changed lines)`)
    .join('\n');
}

const STATUS_RANK: Record<RunStatus, number> = { running: 0, skipped: 0, passed: 1, failed: 2, error: 3 };

/** One stored run: scripted and journey outcomes merge by the worse status and add their counts. */
function mergeOutcome(input: {
  scripted: FlowcheckRun | undefined;
  journey: JourneyPassOutcome | undefined;
  aborted: boolean;
}): {
  scripted: FlowcheckRun | undefined;
  status: RunStatus;
  reason?: string;
  flowCount: number;
  passedCount: number;
  failedCount: number;
} {
  const scripted = input.scripted;
  // A scripted pass with no repository config is "nothing legacy to run", not a failed run.
  const scriptedUnconfigured = scripted !== undefined && scripted.status === 'skipped' && scripted.reason === 'no_config';
  const usable = scriptedUnconfigured ? undefined : scripted;
  const report = input.journey?.report;
  const journeyCounts = report === undefined
    ? { flow: 0, passed: 0, failed: 0 }
    : {
        flow: report.journeys.length,
        passed: report.journeys.filter((journey) => journey.status === 'passed').length,
        failed: report.journeys.filter((journey) => journey.status === 'failed').length,
      };

  if (input.aborted) {
    return {
      scripted: usable,
      status: 'error',
      reason: 'cancelled',
      flowCount: (usable?.flowCount ?? 0) + journeyCounts.flow,
      passedCount: (usable?.passedCount ?? 0) + journeyCounts.passed,
      failedCount: (usable?.failedCount ?? 0) + journeyCounts.failed,
    };
  }

  const statuses: RunStatus[] = [];
  if (usable !== undefined) statuses.push(usable.status);
  if (input.journey !== undefined) statuses.push(input.journey.status);
  if (statuses.length === 0) {
    return {
      scripted: usable,
      status: 'skipped',
      reason: 'no_environment',
      flowCount: 0,
      passedCount: 0,
      failedCount: 0,
    };
  }
  const status = statuses.reduce<RunStatus>((worst, candidate) => (STATUS_RANK[candidate] > STATUS_RANK[worst] ? candidate : worst), 'skipped');
  // Only a source matching the final status explains it.
  const reason = input.journey?.status === status
    ? input.journey.reason
    : usable?.status === status ? usable.reason : undefined;

  return {
    scripted: usable,
    status,
    ...(reason === undefined ? {} : { reason }),
    flowCount: (usable?.flowCount ?? 0) + journeyCounts.flow,
    passedCount: (usable?.passedCount ?? 0) + journeyCounts.passed,
    failedCount: (usable?.failedCount ?? 0) + journeyCounts.failed,
  };
}

/** A previous status reason must not survive when a merge picks a different status. */
function withoutReason(run: FlowcheckRun): Omit<FlowcheckRun, 'reason'> {
  const { reason: _reason, ...rest } = run;
  return rest;
}

function observerQueue(observer: ((run: FlowcheckRun) => void | Promise<void>) | undefined): (run: FlowcheckRun) => void {
  let tail: Promise<void> = Promise.resolve();
  return (run) => {
    if (observer === undefined) return;
    const current = run;
    tail = tail
      .then(() => observer(current))
      .then(
        () => undefined,
        () => undefined,
      );
  };
}

/** An unreadable or missing login opts nobody out; only a stored opt-out refuses a run. */
function authorPreference(settings: SettingsStore, login: string): 'default' | 'off' {
  if (login === '') return 'default';
  try {
    return settings.getAuthorPreference(login);
  } catch {
    return 'default';
  }
}

function onDemandReason(error: unknown): string {
  return error instanceof Error && error.message === 'build_needed' ? 'no_environment' : 'default_branch_failed';
}

function reasonFor(error: unknown): string {
  if (error instanceof Error) {
    if (error.message === 'stale_revision') return 'stale_revision';
    if ('code' in error && error.code === 'repository_not_installed') return 'repository_not_installed';
  }
  return 'pull_resolution_failed';
}

function scopeFor(name: string, value: Record<string, unknown>): string | undefined {
  const owner = value.owner;
  const repo = value.repo;
  if (typeof owner === 'string' && typeof repo === 'string' && owner !== '' && repo !== '') return `${owner}/${repo}`;
  const parts = name.split('/');
  if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return undefined;
  return `${parts[0]}/${parts[1]}`;
}

/**
 * Builds an environment from an old Flowcheck override: install builds it, start/readyUrl describe
 * it. An override that only toggled the feature carries no environment, so none is invented.
 */
function legacyEnvironment(old: {
  install?: string;
  start?: string;
  readyUrl?: string;
  network?: 'none' | 'allowlist' | 'open';
  allowedDomains?: string[];
}): EnvironmentConfig | undefined {
  if (old.install === undefined && old.start === undefined && old.readyUrl === undefined) return undefined;
  const policy = legacyNetworkPolicy(old.network, old.allowedDomains);
  return {
    setupScript: old.install ?? '',
    setupInstructions: [old.start, old.readyUrl].filter((part): part is string => part !== undefined).join('\n'),
    buildNetwork: policy,
    reviewNetwork: policy,
  };
}

async function defaultResolvePull(owner: string, repo: string, number: number, head?: string, signal?: AbortSignal): Promise<ResolvedFlowcheckPull> {
  if (!github.success) throw new Error('GitHub App settings are incomplete');
  const installed = await installedRepositories();
  if (!installed.some((entry) => entry.owner.toLowerCase() === owner.toLowerCase() && entry.repo.toLowerCase() === repo.toLowerCase())) {
    throw Object.assign(new Error('repository_not_installed'), { code: 'repository_not_installed' });
  }
  const job: Job = {
    id: randomUUID(),
    generation: 1,
    owner,
    repo,
    number,
    head: head ?? '',
    installationId: github.data.installationId,
    status: 'queued',
    createdAt: Date.now(),
  };
  // The live pull owns the head and base revisions; a stale requested head is refused.
  const summary = await pullRequestSummary(job, 0, true);
  const selectedHead = head ?? summary.lifecycle.headSha;
  if (head !== undefined && head !== summary.lifecycle.headSha) throw new Error('stale_revision');
  if (signal?.aborted) throw new Error('cancelled');
  const resolved = await fetchRepository({ ...job, head: selectedHead }, signal);
  return {
    job: {
      ...job,
      head: selectedHead,
      ...(summary.title === undefined ? {} : { title: summary.title }),
      ...(summary.author === undefined ? {} : { author: summary.author }),
      ...(summary.baseBranch === undefined ? {} : { baseBranch: summary.baseBranch }),
    },
    repositoryPath: resolved.repositoryPath,
    // The trusted policy ref is the current base branch tip; the diff base is the merge base.
    baseSha: resolved.policyRef,
    diffBaseSha: resolved.base,
    head: resolved.head,
    facts: {
      ...resolved.facts,
      ...(summary.title === undefined ? {} : { title: summary.title }),
      ...(summary.author === undefined ? {} : { author: summary.author }),
      ...(summary.baseBranch === undefined ? {} : { baseBranch: summary.baseBranch }),
    },
  };
}

async function defaultResolveDefault(owner: string, repo: string, signal?: AbortSignal) {
  const branch = await defaultBranchHead(owner, repo, signal);
  return { repositoryPath: branch.repositoryPath, head: branch.ref };
}

async function defaultCheckout(owner: string, repo: string, directory: string, signal?: AbortSignal) {
  const branch = await defaultBranchHead(owner, repo, signal);
  await execFileAsync('git', ['clone', '--shared', '--no-checkout', branch.repositoryPath, directory], { signal });
  await execFileAsync('git', ['-C', directory, 'checkout', '--detach', branch.ref], { signal });
  return { commit: branch.ref };
}

async function notify(observer: ((run: FlowcheckRun) => void | Promise<void>) | undefined, run: FlowcheckRun): Promise<void> {
  try {
    await observer?.(run);
  } catch {
    // Publication observers are not part of execution success.
  }
}

const execFileAsync = promisify(execFile);

function legacyNetworkPolicy(mode: 'none' | 'allowlist' | 'open' | undefined, allowedDomains: string[] | undefined) {
  if (mode === 'open') return DEFAULT_NETWORK_POLICY;
  if (mode === 'allowlist') {
    const custom = allowedDomains ?? [];
    return { internet: true, domains: custom.length > 0 ? ('custom' as const) : ('trusted' as const), custom };
  }
  // An unset legacy network inherited the config file's default, which is "none": stay closed.
  return { internet: false, domains: 'trusted' as const, custom: [] };
}
