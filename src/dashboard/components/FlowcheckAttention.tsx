import { useEffect, useState } from "react";
import { getEnvironment, journeyHistory, listJourneys } from "../flowcheck-admin-api";
import type { JourneyHistoryView } from "../flowcheck-admin-api";
import type { EnvironmentBlocker, Journey, StepOutcome } from "../../flowcheck/types";
import { shortTime } from "../format";
import "../flowcheck-attention.css";

type HistoryRun = JourneyHistoryView["runs"][number];

interface FailingFlow {
  journey: Journey;
  run: HistoryRun;
  failedChecks: number;
  totalChecks: number;
  firstFailure: string | undefined;
}

interface Attention {
  failing: FailingFlow[];
  blockers: EnvironmentBlocker[];
  /** The environment request failed, so an empty blocker list means "unknown", not "none". */
  blockersError: boolean;
  /** Flows whose history request failed. Their latest run is left out of the failing list. */
  historyErrors: number;
}

interface Board extends Attention {
  key: string;
}

interface Failure {
  key: string;
  message: string;
}

interface FlowcheckAttentionProps {
  owner: string;
  repo: string;
  onOpenFlow: (id: string) => void;
  onOpenEnvironment: () => void;
}

function messageOf(reason: unknown): string {
  if (reason instanceof Error && reason.message) return reason.message;
  return "Something went wrong. Try again.";
}

function latestRun(runs: HistoryRun[]): HistoryRun | undefined {
  return runs.reduce<HistoryRun | undefined>(
    (best, run) => (!best || run.finishedAt > best.finishedAt ? run : best),
    undefined,
  );
}

function checksOf(steps: StepOutcome[]) {
  return steps.flatMap((step) => step.checks);
}

async function loadAttention(owner: string, repo: string): Promise<Attention> {
  // Only the journey list is required. A failed environment or history request drops just its own part of the board.
  const [journeysReply, environmentReply] = await Promise.allSettled([
    listJourneys(owner, repo),
    getEnvironment(owner, repo),
  ]);
  if (journeysReply.status === "rejected") throw journeysReply.reason;
  const journeys = journeysReply.value;
  const histories = await Promise.allSettled(journeys.journeys.map((journey) => journeyHistory(journey.id)));

  const failing: FailingFlow[] = [];
  let historyErrors = 0;
  journeys.journeys.forEach((journey, index) => {
    const history = histories[index];
    if (history.status === "rejected") {
      historyErrors += 1;
      return;
    }
    const run = latestRun(history.value.runs);
    if (!run || run.result.status !== "failed") return;
    const checks = checksOf(run.result.steps);
    const failedList = checks.filter((check) => check.status === "failed");
    failing.push({
      journey,
      run,
      failedChecks: failedList.length,
      totalChecks: checks.length,
      firstFailure: failedList[0]?.text ?? run.result.problem,
    });
  });
  failing.sort((a, b) => b.run.finishedAt - a.run.finishedAt);

  const blockersError = environmentReply.status === "rejected";
  const blockers = environmentReply.status === "fulfilled"
    ? (environmentReply.value.blockers ?? []).filter((blocker) => blocker.status === "open")
    : [];
  return { failing, blockers, blockersError, historyErrors };
}

export function FlowcheckAttention({ owner, repo, onOpenFlow, onOpenEnvironment }: FlowcheckAttentionProps) {
  const [board, setBoard] = useState<Board | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = `${owner}/${repo}`;

  useEffect(() => {
    let active = true;
    const requestKey = `${owner}/${repo}`;
    loadAttention(owner, repo).then(
      (result) => {
        if (!active) return;
        setFailure(null);
        setBoard({ key: requestKey, ...result });
      },
      (reason: unknown) => {
        if (active) setFailure({ key: requestKey, message: messageOf(reason) });
      },
    );
    return () => { active = false; };
  }, [owner, repo, attempt]);

  const current = board?.key === key ? board : null;
  const error = failure?.key === key ? failure.message : "";

  if (error) return (
    <div className="flowcheck-attention-section">
      <p className="message error-message" role="alert">{error}</p>
      <button type="button" className="button" onClick={() => { setFailure(null); setAttempt((value) => value + 1); }}>Try again</button>
    </div>
  );
  if (!current) return <p className="flowcheck-loading" role="status">Loading attention items…</p>;

  return (
    <div className="flowcheck-attention-section">
      <section>
        <h3>Failing flows</h3>
        <p className="flowcheck-quiet">Flows whose latest run failed.</p>
        {current.historyErrors > 0 && (
          <p className="message error-message" role="status">
            Could not load history for {current.historyErrors} {current.historyErrors === 1 ? "flow" : "flows"}, so they may be missing here.
          </p>
        )}
        {current.failing.length ? (
          <div className="flowcheck-attention-cards">
            {current.failing.map(({ journey, run, failedChecks, totalChecks, firstFailure }) => (
              <button
                key={journey.id}
                type="button"
                className="flowcheck-attention-card"
                onClick={() => onOpenFlow(journey.id)}
              >
                <strong className="flowcheck-attention-title">{journey.title}</strong>
                <span className="flowcheck-quiet">
                  {repo}{journey.folder ? ` / ${journey.folder}` : ""}
                </span>
                <span className="flowcheck-quiet">
                  Failed {shortTime(run.finishedAt)} · {failedChecks} of {totalChecks} checks failed
                </span>
                {firstFailure && <span className="flowcheck-attention-detail">{firstFailure}</span>}
              </button>
            ))}
          </div>
        ) : (
          <p className="flowcheck-quiet">No flow is failing.</p>
        )}
      </section>

      <section>
        <h3 className="flowcheck-attention-head">
          Open blockers <span className="flowcheck-count">{current.blockers.length}</span>
        </h3>
        {current.blockersError ? (
          <p className="message error-message" role="alert">Could not load blockers.</p>
        ) : current.blockers.length ? (
          <div className="flowcheck-attention-cards">
            {current.blockers.map((blocker) => (
              <div key={blocker.id} className="flowcheck-attention-row">
                <div className="flowcheck-attention-info">
                  <strong>{blocker.message}</strong>
                  <span className="flowcheck-quiet">
                    Seen {blocker.count} {blocker.count === 1 ? "time" : "times"} · last {shortTime(blocker.lastSeenAt)}
                  </span>
                </div>
                <button type="button" className="button" onClick={onOpenEnvironment}>Resolve</button>
              </div>
            ))}
          </div>
        ) : (
          <p className="flowcheck-quiet">No open blockers.</p>
        )}
      </section>
    </div>
  );
}
