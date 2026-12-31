import { useEffect, useState } from "react";
import { listFlowcheckRuns } from "../flowcheck-api";
import type { FlowcheckRun, RunStatus } from "../../flowcheck/types";
import { shortTime } from "../format";
import "../flowcheck-runs.css";

interface FlowcheckRunsProps {
  owner: string;
  repo: string;
}

interface Board {
  key: string;
  runs: FlowcheckRun[];
}

interface Failure {
  key: string;
  message: string;
}

const statusLabels: Record<RunStatus, string> = {
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  error: "Error",
  skipped: "Skipped",
};

function messageOf(reason: unknown): string {
  if (reason instanceof Error && reason.message) return reason.message;
  return "Something went wrong. Try again.";
}

function flowSummary(run: FlowcheckRun): string {
  if (run.flowCount === 0) return "No flows";
  return `${run.passedCount} of ${run.flowCount} passed`;
}

export function FlowcheckRuns({ owner, repo }: FlowcheckRunsProps) {
  const [board, setBoard] = useState<Board | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = `${owner}/${repo}`;

  useEffect(() => {
    let active = true;
    const requestKey = `${owner}/${repo}`;
    listFlowcheckRuns(owner, repo).then(
      (runs) => {
        if (!active) return;
        const sorted = [...runs].sort((a, b) => b.startedAt - a.startedAt);
        setFailure(null);
        setBoard({ key: requestKey, runs: sorted });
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
    <section>
      <h3>Previous runs</h3>
      <p className="message error-message" role="alert">{error}</p>
      <button type="button" className="button" onClick={() => { setFailure(null); setAttempt((value) => value + 1); }}>Try again</button>
    </section>
  );
  if (!current) return (
    <section>
      <h3>Previous runs</h3>
      <p className="flowcheck-loading" role="status">Loading runs…</p>
    </section>
  );

  return (
    <section>
      <h3>Previous runs</h3>
      {current.runs.length ? (
        <table className="flowcheck-runs-table">
          <caption className="sr-only">Previous Flowcheck runs for {owner}/{repo}</caption>
          <thead>
            <tr>
              <th scope="col">Pull request or branch</th>
              <th scope="col">Status</th>
              <th scope="col">Flows</th>
              <th scope="col">Started</th>
            </tr>
          </thead>
          <tbody>
            {current.runs.map((run) => (
              <tr key={run.id}>
                <td>
                  {run.number === 0 ? "Default branch" : `#${run.number}`}
                  {run.trigger === "simulation" && <span className="flowcheck-quiet"> Simulation</span>}
                </td>
                <td>{statusLabels[run.status]}</td>
                <td>{flowSummary(run)}</td>
                <td><time dateTime={new Date(run.startedAt).toISOString()}>{shortTime(run.startedAt)}</time></td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="feature-empty">
          <strong>No runs yet</strong>
          <p>Runs appear here after Flowcheck tests a pull request.</p>
        </div>
      )}
    </section>
  );
}
