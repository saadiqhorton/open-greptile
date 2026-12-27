import { randomUUID } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import { OVERLAY_PATH } from '../driver.ts';
import type { startDriver } from '../driver.ts';
import type { EnvironmentStore } from '../environment/store.ts';
import type { EvidenceStore } from '../evidence.ts';
import { toSandboxNetwork } from '../network-policy.ts';
import { makeTreeWritable } from '../sandbox/checkout.ts';
import type { IsolatedEgress, startIsolatedEgress } from '../sandbox/network.ts';
import type {
  AskModel,
  BlastRadius,
  BlockerKind,
  ChangedLines,
  EnvironmentBuild,
  EnvironmentConfig,
  FlowBlocker,
  FlowcheckRun,
  FlowDriver,
  Journey,
  JourneyDraft,
  JourneyReport,
  JourneyResult,
  NetworkMode,
  RunSettings,
  RunStatus,
} from '../types.ts';
import { planJourneys } from './plan.ts';
import { buildReport, locateFindings, runStatus } from './report.ts';
import { runJourney, startApp } from './run.ts';
import { journeyHash } from './store.ts';
import type { JourneyStore } from './store.ts';

const DEFAULT_MAX_JOURNEYS = 5;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const COPY_TIMEOUT_MS = 5 * 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const SETUP_KINDS = new Set<BlockerKind>([
  'missing_variable',
  'service_not_started',
  'login',
  'network',
  'setup',
]);
const COPY_COMMAND = `find /work -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf -- {} + && tar -C ${OVERLAY_PATH} --exclude=node_modules -cf - . | tar -C /work -xf -`;
const SANDBOX_LOST: FlowBlocker = { kind: 'setup', message: 'The sandbox stopped unexpectedly.' };

export interface JourneyPassInput {
  owner: string;
  repo: string;
  number: number;
  head: string;
  runId: string;
  pullRequest: { title: string; body: string };
  diffSummary: string;
  changes: ChangedLines[];
  blast: BlastRadius;
  environment?: { config: EnvironmentConfig; build: EnvironmentBuild };
  journeys: JourneyStore;
  environments: EnvironmentStore;
  evidence: EvidenceStore;
  settings: RunSettings;
  ask: AskModel;
  startDriver: typeof startDriver;
  startEgress: typeof startIsolatedEgress;
  /** Image holding the egress proxy; the caller prepares it before an allowlist lease starts. */
  proxyImage: string;
  /** Makes the proxy image available, only called before a pass that needs an allowlist lease. */
  prepareProxyImage: (signal?: AbortSignal) => Promise<void>;
  /** Returns a directory holding the pull request's files. The caller removes it afterwards. */
  prepareCheckout: () => Promise<string>;
  maxJourneys?: number;
  /**
   * Run exactly these saved flows instead of asking the model to pick for a pull request. Used for
   * an on-demand run: there is no diff to plan from, and generated proposals are not made.
   */
  selection?: { journeyIds: string[] };
  timeoutMs?: number;
  posting: boolean;
  /**
   * What started the run. A simulation only reports the blockers it meets: it must not change the
   * environment's shared blocker history, which belongs to real runs.
   */
  trigger: FlowcheckRun['trigger'];
  now?: () => number;
  signal?: AbortSignal;
  onProgress?: (progress: { done: number; total: number; current?: string }) => void;
}

export interface JourneyPassOutcome {
  status: RunStatus;
  reason?: string;
  skipReason?: string;
  report?: JourneyReport;
}

type FailureReason = 'cancelled' | 'timeout' | 'model_failed' | 'checkout_failed' | 'sandbox_failed' | 'internal';

class PassError extends Error {
  readonly reason: FailureReason;

  constructor(reason: FailureReason) {
    super(`journey pass failed: ${reason}`);
    this.name = 'PassError';
    this.reason = reason;
  }
}

interface Finished {
  result: JourneyResult;
  setupBlocked: boolean;
}

/** What the current attempt has produced so far, so that a stopped pass keeps it. */
interface Progress {
  finished: Finished[];
  blockers: FlowBlocker[];
  attempts: number;
  retryReason?: string;
}

interface Sandbox {
  image: string;
  overlay: string;
  evidenceDir: string;
  network: NetworkMode;
  /** Set only for an allowlist network; the lease's own internal network carries the sandbox. */
  networkName?: string;
  egressUrl?: string;
  setupInstructions: string;
}

/** The pass's deadline and cancellation. */
class Limit {
  readonly signal: AbortSignal;
  readonly #external: AbortSignal | undefined;
  readonly #expired = new AbortController();
  readonly #now: () => number;
  readonly #deadline: number;
  readonly #timer: NodeJS.Timeout;

  constructor(timeoutMs: number, now: () => number, external: AbortSignal | undefined) {
    this.#external = external;
    this.#now = now;
    this.#deadline = now() + timeoutMs;
    this.#timer = setTimeout(() => this.#expired.abort(), Math.min(timeoutMs, MAX_TIMER_MS));
    this.signal = external ? AbortSignal.any([external, this.#expired.signal]) : this.#expired.signal;
  }

  get remainingMs(): number {
    return Math.max(1, this.#deadline - this.#now());
  }

  get stopped(): 'cancelled' | 'timeout' | undefined {
    if (this.#external?.aborted) return 'cancelled';
    return this.#expired.signal.aborted ? 'timeout' : undefined;
  }

  check(): void {
    if (this.#now() >= this.#deadline) this.#expired.abort();
    this.signal.throwIfAborted();
  }

  /** Rejects as soon as the pass is stopped, even when `work` ignores the signal. */
  async within<T>(work: () => Promise<T>): Promise<T> {
    this.check();
    let onAbort = (): void => undefined;
    const stopped = new Promise<never>((_, reject) => {
      onAbort = () => reject(this.signal.reason);
      this.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      // `stopped` goes first so that an abort wins over the partial result `work` returns because of it.
      return await Promise.race([stopped, work()]);
    } finally {
      this.signal.removeEventListener('abort', onAbort);
    }
  }

  dispose(): void {
    clearTimeout(this.#timer);
  }
}

function report(input: JourneyPassInput, done: number, total: number, current?: string): void {
  try {
    input.onProgress?.(current === undefined ? { done, total } : { done, total, current });
  } catch {
    // A progress listener must not end the pass.
  }
}

function notRun(journey: Journey, problem: string): JourneyResult {
  return {
    journeyId: journey.id,
    title: journey.title,
    origin: journey.origin,
    status: 'incomplete',
    steps: journey.steps.map((step) => ({
      action: step.action,
      checks: step.checks.map((text) => ({ text, status: 'not_attempted' })),
    })),
    problem,
    captions: [],
    durationMs: 0,
  };
}

function isSetupBlocked(result: JourneyResult, blockers: FlowBlocker[]): boolean {
  if (result.status !== 'incomplete' || !blockers.some((blocker) => SETUP_KINDS.has(blocker.kind))) return false;
  return !result.steps.some((step) => step.checks.some((check) => check.status === 'passed' || check.status === 'failed'));
}

/** Runs the journeys in one new sandbox. Returns a blocker when the app never started. */
async function attempt(
  input: JourneyPassInput,
  limit: Limit,
  ask: AskModel,
  sandbox: Sandbox,
  queue: Journey[],
  progress: Progress,
): Promise<FlowBlocker | undefined> {
  const { signal } = limit;
  const name = `flowcheck-${input.runId.replace(/[^a-z0-9]/g, '').slice(0, 32)}-j${progress.attempts}`;
  let driver: FlowDriver | undefined;
  try {
    try {
      limit.check();
      driver = await input.startDriver({
        name,
        image: sandbox.image,
        overlay: sandbox.overlay,
        evidenceDir: sandbox.evidenceDir,
        network: sandbox.network,
        ...(sandbox.networkName === undefined ? {} : { networkName: sandbox.networkName }),
        ...(sandbox.egressUrl === undefined ? {} : { egressUrl: sandbox.egressUrl }),
        timeoutMs: limit.remainingMs,
        signal,
      });
      const started = driver;
      const copied = await limit.within(() =>
        started.send({ op: 'shell', command: COPY_COMMAND, timeoutMs: COPY_TIMEOUT_MS }, signal),
      );
      if (!copied.ok || copied.exitCode !== 0) {
        return { kind: 'setup', message: 'The pull request files could not be copied into the sandbox.' };
      }
    } catch {
      limit.check();
      return { kind: 'setup', message: 'The sandbox could not be started.' };
    }

    const raw = driver;
    let lost = false;
    const watched: FlowDriver = {
      async send(command, commandSignal) {
        try {
          return await raw.send(command, commandSignal);
        } catch (error) {
          lost = true;
          throw error;
        }
      },
      stop: () => raw.stop(),
    };

    const app = await limit.within(() =>
      startApp({ driver: watched, ask, setupInstructions: sandbox.setupInstructions, signal }),
    );
    if (!app.ok) return app.blocker;

    for (const journey of queue) {
      report(input, progress.finished.length, queue.length, journey.title);
      const running = runJourney({
        journey,
        driver: watched,
        ask,
        setupInstructions: sandbox.setupInstructions,
        appUrl: app.appUrl,
        ...(input.now === undefined ? {} : { now: input.now }),
        signal,
      });
      let outcome: Awaited<typeof running>;
      try {
        outcome = await limit.within(() => running);
      } catch (error) {
        if (limit.stopped === undefined) throw error;
        outcome = await running;
        const found = lost ? [...outcome.blockers, SANDBOX_LOST] : outcome.blockers;
        progress.finished.push({ result: outcome.result, setupBlocked: isSetupBlocked(outcome.result, found) });
        progress.blockers.push(...found);
        throw error;
      }
      const { result, blockers } = outcome;
      const found = lost ? [...blockers, SANDBOX_LOST] : blockers;
      progress.finished.push({ result, setupBlocked: isSetupBlocked(result, found) });
      progress.blockers.push(...found);
    }
    report(input, queue.length, queue.length);
    return undefined;
  } finally {
    await driver?.stop().catch(() => undefined);
  }
}

/** Starts the app and runs the journeys, trying the whole start a second time when setup stops everything. */
async function runInSandbox(
  input: JourneyPassInput,
  limit: Limit,
  ask: AskModel,
  environment: { config: EnvironmentConfig; image: string },
  queue: Journey[],
  progress: Progress,
): Promise<void> {
  let overlay: string;
  try {
    overlay = await limit.within(input.prepareCheckout);
    // The sandbox runs as uid 1000, whatever uid wrote the checkout.
    await makeTreeWritable(overlay);
  } catch {
    limit.check();
    throw new PassError('checkout_failed');
  }

  let lease: IsolatedEgress | undefined;
  try {
    const { network, allowedDomains } = toSandboxNetwork(environment.config.reviewNetwork);
    let sandbox: Sandbox;
    try {
      const evidenceDir = input.evidence.runDir(input.runId);
      await mkdir(evidenceDir, { recursive: true, mode: 0o700 });
      await chmod(evidenceDir, 0o777);
      sandbox = {
        image: environment.image,
        overlay,
        evidenceDir,
        network,
        setupInstructions: environment.config.setupInstructions,
      };
      if (network === 'allowlist') {
        // The proxy image is only needed for an allowlist, and only once a lease is about to exist.
        await limit.within(() => input.prepareProxyImage(limit.signal));
        // The lease cleans up after itself when this signal aborts it, so no race is needed here.
        lease = await input.startEgress({ image: input.proxyImage, allowedDomains, signal: limit.signal });
        sandbox.networkName = lease.networkName;
        sandbox.egressUrl = lease.egressUrl;
      }
    } catch {
      // A stop during image preparation or lease start is a cancellation, not a sandbox failure.
      limit.check();
      throw new PassError('sandbox_failed');
    }

    for (;;) {
      const failure = await attempt(input, limit, ask, sandbox, queue, progress);
      const allBlocked = failure === undefined && progress.finished.every((entry) => entry.setupBlocked);
      if (progress.attempts === 1 && (failure !== undefined || allBlocked)) {
        progress.attempts = 2;
        progress.retryReason =
          failure === undefined
            ? 'Every journey was blocked by setup on the first attempt.'
            : 'The app did not start on the first attempt.';
        progress.finished = [];
        progress.blockers = [];
        continue;
      }
      if (failure !== undefined) {
        const problem = `The app could not be started: ${failure.message}`;
        progress.finished = queue.map((journey) => ({ result: notRun(journey, problem), setupBlocked: true }));
        progress.blockers = [failure];
      }
      return;
    }
  } finally {
    // Every attempt's driver has stopped by now, so the lease and its network are safe to remove.
    await lease?.close().catch(() => undefined);
  }
}

/** Saves results and blockers. A store failure must not change the outcome of the pass. */
function record(input: JourneyPassInput, result: JourneyReport, stored: Set<string>): void {
  const now = input.now ?? Date.now;
  if (input.posting) {
    for (const journey of result.journeys) {
      if (!stored.has(journey.journeyId)) continue;
      try {
        input.journeys.saveResult(input.runId, input.owner, input.repo, input.number, journey, now());
      } catch {
        // History is a convenience; the report still carries the result.
      }
    }
  }
  // A simulation's blockers stay in its own report: real runs own the environment's blocker history,
  // so recording here would reopen a resolved blocker or add a shared one because of a simulation.
  if (input.trigger !== 'simulation') {
    for (const blocker of result.blockers) {
      try {
        input.environments.recordBlocker(input.owner, input.repo, input.runId, blocker, now());
      } catch {
        // The report still carries the blocker.
      }
    }
  }
}

/**
 * Plans the journeys for one pull request, carries them out in a sandbox made from the environment's
 * snapshot and reports what was seen. Never throws: a failure becomes status 'error' with a reason.
 */
export async function runJourneyPass(input: JourneyPassInput): Promise<JourneyPassOutcome> {
  const now = input.now ?? Date.now;
  const limit = new Limit(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, now, input.signal);
  const progress: Progress = { finished: [], blockers: [], attempts: 1 };
  const stored = new Set<string>();
  const ask: AskModel = async (request) => {
    try {
      return await input.ask(request);
    } catch {
      throw new PassError('model_failed');
    }
  };
  let failure: FailureReason | undefined;

  try {
    const { owner, repo, environment, settings } = input;
    const image = environment?.build.status === 'succeeded' ? environment.build.image : undefined;
    if (environment === undefined || image === undefined) return { status: 'skipped', reason: 'no_environment' };

    const saved = input.journeys.list(owner, repo);
    for (const journey of saved) stored.add(journey.id);
    const chosen = input.selection === undefined ? undefined : new Set(input.selection.journeyIds);
    const plan = chosen !== undefined
      ? { testable: true as const, selected: saved.filter((journey) => chosen.has(journey.id)).map((journey) => ({ journey })), proposed: [] as JourneyDraft[] }
      : await limit.within(() =>
          planJourneys({
            ask,
            pullRequest: input.pullRequest,
            diffSummary: input.diffSummary,
            blast: input.blast,
            custom: saved,
            setupInstructions: environment.config.setupInstructions,
            maxJourneys: input.maxJourneys ?? DEFAULT_MAX_JOURNEYS,
            signal: limit.signal,
          }),
        );
    if (!plan.testable) return { status: 'skipped', reason: 'nothing_to_test', skipReason: plan.reason };

    const queue = plan.selected.map((entry) => entry.journey);
    let awaiting = false;
    if (settings.generatedFlows === 'run') {
      queue.push(...plan.proposed.map((draft: JourneyDraft): Journey => {
        const createdAt = now();
        return { ...draft, id: randomUUID(), owner, repo, origin: 'generated', author: 'flowcheck', createdAt, updatedAt: createdAt };
      }));
    } else if (plan.proposed.length > 0) {
      input.journeys.saveProposals(owner, repo, input.number, input.head, plan.proposed, now());
      // A proposal with dismissed content is not stored again, so only pending ones count.
      const hashes = new Set(plan.proposed.map(journeyHash));
      awaiting = input.journeys.listProposals(owner, repo).some((proposal) => hashes.has(proposal.contentHash));
    }
    if (queue.length === 0) return { status: 'skipped', reason: awaiting ? 'awaiting_approval' : 'no_flows' };

    await runInSandbox(input, limit, ask, { config: environment.config, image }, queue, progress);
  } catch (error) {
    failure = limit.stopped ?? (error instanceof PassError ? error.reason : 'internal');
  } finally {
    limit.dispose();
  }

  const { finished, blockers, attempts, retryReason } = progress;
  if (failure !== undefined && finished.length === 0 && blockers.length === 0) {
    return { status: 'error', reason: failure };
  }
  let result = buildReport({
    results: finished.map((entry) => entry.result),
    blockers,
    attempts,
    ...(retryReason === undefined ? {} : { retryReason }),
  });
  if (failure === undefined && input.selection === undefined) {
    // Every journey has finished, so running out of time here only costs the line numbers.
    const locating = new Limit(limit.remainingMs, now, input.signal);
    try {
      result = await locating.within(() =>
        locateFindings({
          report: result,
          changes: input.changes,
          diffSummary: input.diffSummary,
          ask: input.ask,
          signal: locating.signal,
        }),
      );
    } catch {
      failure = locating.stopped ?? failure;
    } finally {
      locating.dispose();
    }
  }
  record(input, result, stored);

  if (failure !== undefined) return { status: 'error', reason: failure, report: result };
  const status = runStatus(result);
  if (status === 'error') return { status, reason: 'setup_failed', report: result };
  if (status === 'skipped') return { status, reason: 'incomplete', report: result };
  return { status, report: result };
}
