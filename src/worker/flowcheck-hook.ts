import { resolveRunSettings } from '../flowcheck/run-settings.ts';
import type { Artifact, AskModel, FlowcheckRun, RunEvent } from '../flowcheck/types.ts';
import type { PullRequestFacts } from '../review/filters.ts';
import { getFlowcheckService, type FlowcheckExecution } from './flowcheck-service.ts';
import { installationPublishClient, publishFlowcheckRun, type FlowcheckPublishClient } from './flowcheck-publish.ts';
import { errorDetail, redact } from './redact.ts';
import type { Job } from './types.ts';

const MAX_LOG_LENGTH = 200;
const FAILED: FlowcheckHookResult = { flowcheckStatus: 'error', flowcheckFlowCount: 0, flowcheckPassedCount: 0 };

export interface FlowcheckHookResult {
  flowcheckStatus: 'passed' | 'failed' | 'error' | 'skipped';
  flowcheckFlowCount: number;
  flowcheckPassedCount: number;
}

/** The pull request a Flowcheck run belongs to. A comment-triggered run has no dashboard review id. */
type PublishJob = Pick<Job, 'id' | 'owner' | 'repo' | 'number'>;

const logLine = (job: PublishJob, message: string, error?: unknown) => {
  const detail = error === undefined ? '' : `: ${redact(errorDetail(error), process.env, MAX_LOG_LENGTH)}`;
  console.error(`flowcheck ${job.owner}/${job.repo}#${job.number}: ${message}${detail}`);
};

/**
 * One serialized publisher per run. Updates are chained, so a progress update can never land after
 * the terminal one, and only the first terminal state is published. Every failure is a redacted
 * diagnostic: publication can never fail the review.
 */
function createPublisher(input: {
  job: PublishJob;
  client: () => Promise<FlowcheckPublishClient>;
  listArtifacts?: (runId: string) => Promise<Artifact[]>;
  repositoryPath?: string;
  /** The pull request's merge base: the only revision local finding anchors may diff from. */
  diffBaseSha?: string;
  headSha?: string;
  signal?: AbortSignal;
  /** Whether a running state is published live. It may also open the comment. */
  live: boolean;
}) {
  let tail: Promise<void> = Promise.resolve();
  let previousBody: string | undefined;
  let terminalSeen = false;

  const publish = (run: FlowcheckRun): Promise<void> => {
    if (terminalSeen) return tail;
    const terminal = run.status !== 'running';
    if (!terminal && !input.live) return tail;
    if (terminal) terminalSeen = true;
    tail = tail.then(async () => {
      if (input.signal?.aborted) return;
      // A result for a revision the caller already knows has been replaced must not land. A run
      // with no head at all (its pull request could not be resolved) still reports by comment.
      if (terminal && input.headSha !== undefined && run.head !== input.headSha) {
        logLine(input.job, 'the run belongs to a revision this pull request no longer has, so it was not published');
        return;
      }
      let client: FlowcheckPublishClient;
      try {
        client = await input.client();
      } catch (error) {
        logLine(input.job, 'could not authenticate to GitHub for Flowcheck publication', error);
        return;
      }
      const body = await publishFlowcheckRun({
        job: input.job,
        run,
        client,
        listArtifacts: input.listArtifacts,
        repositoryPath: input.repositoryPath,
        diffBaseSha: input.diffBaseSha,
        signal: input.signal,
        previousBody,
        allowCreate: terminal || input.live,
      });
      if (!terminal) previousBody = body ?? previousBody;
    }).catch((error: unknown) => {
      logLine(input.job, 'could not publish the Flowcheck result', error);
    });
    return tail;
  };

  return { publish, terminalSeen: () => terminalSeen };
}

/**
 * Runs Flowcheck for one pull request job and publishes only when posting is enabled. `baseSha` is
 * the base branch's current policy ref the run reads configuration from; `diffBaseSha` is the
 * pull request's merge base, and only that revision may decide which lines changed.
 */
export async function runFlowcheckForJob(
  job: Job,
  facts: { repositoryPath: string; baseSha: string; diffBaseSha: string; headSha: string; facts?: PullRequestFacts; event?: RunEvent },
  options: { signal?: AbortSignal; ask?: AskModel; posting?: boolean; trigger?: FlowcheckRun['trigger']; runId?: string; client?: FlowcheckPublishClient } = {},
): Promise<FlowcheckHookResult> {
  try {
    const service = getFlowcheckService();
    // A simulation reservation and an explicit preview run must not touch GitHub at all.
    const posting = options.posting !== false && options.trigger !== 'simulation';
    let clientPromise: Promise<FlowcheckPublishClient> | undefined;
    const publisher = posting
      ? createPublisher({
        job,
        client: () => (clientPromise ??= options.client ? Promise.resolve(options.client) : installationPublishClient(job.installationId)),
        listArtifacts: (runId) => service.evidence.listArtifacts(runId),
        repositoryPath: facts.repositoryPath,
        diffBaseSha: facts.diffBaseSha,
        headSha: facts.headSha,
        signal: options.signal,
        live: resolveRunSettings(
          service.settings.getOverrides('*'),
          service.settings.getOverrides(`${job.owner}/${job.repo}`),
        ).settings.liveProgress,
      })
      : undefined;
    const execution: FlowcheckExecution = {
      job,
      repositoryPath: facts.repositoryPath,
      baseSha: facts.baseSha,
      diffBaseSha: facts.diffBaseSha,
      headSha: facts.headSha,
      facts: facts.facts,
      event: facts.event,
      trigger: options.trigger ?? 'pull_request',
      posting,
      runId: options.runId,
      ask: options.ask,
      signal: options.signal,
      ...(publisher ? { onUpdate: (run: FlowcheckRun) => publisher.publish(run) } : {}),
    };
    const run = await service.run(execution);
    // A service publishes its terminal state through the observer. If it does not, this publishes
    // the result; the publisher drops any second terminal state.
    if (publisher && !publisher.terminalSeen()) await publisher.publish(run);
    return asResult(run);
  } catch (error) {
    logLine(job, 'Flowcheck run failed', error);
    return { ...FAILED };
  }
}

function asResult(run: FlowcheckRun): FlowcheckHookResult {
  return {
    flowcheckStatus: run.status === 'running' ? 'error' : run.status,
    flowcheckFlowCount: run.flowCount,
    flowcheckPassedCount: run.passedCount,
  };
}

/**
 * Starts one comment-triggered run through the service. The service owns execution and its
 * idempotency record, so a repeated delivery of the same command resolves to the same run and is
 * never executed twice. This observer owns every GitHub effect of that run, in order.
 */
export async function startFlowcheckForPull(input: {
  owner: string;
  repo: string;
  number: number;
  commentId: number | string;
  client?: FlowcheckPublishClient;
}): Promise<string> {
  const service = getFlowcheckService();
  let clientPromise: Promise<FlowcheckPublishClient> | undefined;
  // The command names the pull request, not a dashboard review: no review id is known here yet.
  const publisher = createPublisher({
    job: { id: '', owner: input.owner, repo: input.repo, number: input.number },
    client: () => (clientPromise ??= input.client ? Promise.resolve(input.client) : installationPublishClient()),
    listArtifacts: (runId) => service.evidence.listArtifacts(runId),
    live: resolveRunSettings(
      service.settings.getOverrides('*'),
      service.settings.getOverrides(`${input.owner}/${input.repo}`),
    ).settings.liveProgress,
  });
  return service.startRun({
    owner: input.owner,
    repo: input.repo,
    number: input.number,
    trigger: 'comment',
    commentId: String(input.commentId),
    onUpdate: (run: FlowcheckRun) => publisher.publish(run),
  });
}
