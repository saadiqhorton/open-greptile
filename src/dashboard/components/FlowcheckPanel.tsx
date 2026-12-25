import { useEffect, useState } from "react";
import type { Artifact, FlowResult, FlowStep, RunStatus, FlowcheckRun } from "../../flowcheck/types";
import {
  approveFlowcheckFlow,
  artifactUrl,
  getFlowcheckRun,
  listFlowcheckCandidates,
  listFlowcheckRuns,
  startFlowcheckRun,
} from "../flowcheck-api";
import type { FlowcheckCandidate, FlowcheckRunDetail } from "../flowcheck-api";

const statusLabels: Record<RunStatus, string> = {
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  error: "Error",
  skipped: "Skipped",
};

const reasonLabels: Record<string, string> = {
  no_config: "Flowcheck has no app to start for this repository yet. Add a start command and ready URL in Settings",
  invalid_config: "The Flowcheck settings for this repository are not valid. Check them in Settings",
  sandbox_unavailable: "The sandbox image could not be prepared. Settings shows the sandbox status",
  disabled_in_settings: "Flowcheck is turned off for this repository in Settings",
  disabled: "This repository turns Flowcheck off in .greptile/flowcheck.json",
  cancelled: "The review was cancelled before Flowcheck finished",
  no_flows: "No flows match this pull request",
  setup_failed: "Setup failed before any flow ran",
};

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : "Something went wrong.";
}

function summaryOf(run: FlowcheckRun): string {
  if (run.status === "running") return "Flowcheck is running this pull request.";
  if (run.status === "skipped" || run.status === "error") {
    const known = run.reason ? reasonLabels[run.reason] : undefined;
    if (known) return known;
    const detail = run.reason ? `: ${run.reason.replaceAll("_", " ")}` : "";
    return run.status === "skipped" ? `Flowcheck skipped this pull request${detail}.` : `Flowcheck stopped with an error${detail}.`;
  }
  return `${run.passedCount} of ${run.flowCount} ${run.flowCount === 1 ? "flow" : "flows"} passed`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Artifact names are "<flowId>-<attempt>-<rest>". Match the flow id that the name starts with
// and that is followed by an attempt number, so "billing" does not claim "billing-upgrade-1-…".
const RUN_POLL_MS = 5000;
const MAX_RUN_POLLS = 200; // about 17 minutes, longer than the default 900 s run limit

function flowIdFor(name: string, flows: FlowResult[]): string | undefined {
  return flows
    .map((flow) => flow.flowId)
    .sort((a, b) => b.length - a.length)
    .find((flowId) => name.startsWith(`${flowId}-`) && /^\d+[-.]/.test(name.slice(flowId.length + 1)));
}

function StatusPill({ status }: { status: RunStatus }) {
  return <span className="flowcheck-status" data-status={status}>{statusLabels[status]}</span>;
}

function ArtifactItem({ runId, artifact, flowTitle }: { runId: string; artifact: Artifact; flowTitle?: string }) {
  const url = artifactUrl(runId, artifact.name);
  if (artifact.contentType.startsWith("video/")) {
    return (
      <figure className="flowcheck-artifact">
        <video
          className="flowcheck-video"
          controls
          preload="metadata"
          src={url}
          aria-label={`Recording of ${flowTitle ?? artifact.name}`}
        >
          <a href={url} target="_blank" rel="noreferrer">Open video</a>
        </video>
        <figcaption className="flowcheck-artifact-caption">
          <a href={url} target="_blank" rel="noreferrer">Video · {artifact.name}</a>
          <span>{formatBytes(artifact.bytes)}</span>
        </figcaption>
      </figure>
    );
  }
  const kind = artifact.contentType.startsWith("image/") ? "Screenshot" : "File";
  return (
    <a className="flowcheck-artifact-link" href={url} target="_blank" rel="noreferrer">
      {kind} · {artifact.name} <span>({formatBytes(artifact.bytes)})</span>
    </a>
  );
}

// Plain text for one step. Only the fields a person reads are used; a fill value is left out on purpose.
function stepText(step: FlowStep): string {
  switch (step.kind) {
    case "goto": return step.path;
    case "click": return step.name ?? step.text ?? step.selector ?? "";
    case "fill": return step.label ?? step.selector ?? "";
    case "expect_text": return step.text;
    case "expect_url": return step.pattern;
    case "wait_ms": return `${step.ms} ms`;
    case "screenshot": return step.name;
    case "caption": return step.text;
    case "desktop_click": return `${step.x}, ${step.y}`;
    case "desktop_type": return step.text;
    case "desktop_key": return step.keys;
    default: return "";
  }
}

type ApprovalState = "approving" | "approved" | "failed";

const approvalLabels: Record<ApprovalState, string> = {
  approving: "Approving…",
  approved: "Approved.",
  failed: "Could not approve this flow. Try again.",
};

function FlowsToApprove({ owner, repo, refreshKey }: { owner: string; repo: string; refreshKey: number }) {
  const repoKey = `${owner}/${repo}`;
  const [loaded, setLoaded] = useState<{ key: string; items: FlowcheckCandidate[] }>();
  const [failedKey, setFailedKey] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [approvals, setApprovals] = useState<Record<string, ApprovalState>>({});

  useEffect(() => {
    let active = true;
    setFailedKey("");
    listFlowcheckCandidates(owner, repo)
      .then((items) => { if (active) setLoaded({ key: repoKey, items }); })
      .catch(() => { if (active) setFailedKey(repoKey); });
    return () => { active = false; };
  }, [owner, repo, repoKey, refreshKey, reloadKey]);

  const candidates = loaded?.key === repoKey ? loaded.items : undefined;
  const failed = failedKey === repoKey;

  async function approve(candidate: FlowcheckCandidate) {
    const key = `${candidate.flowId}:${candidate.contentHash}`;
    setApprovals((current) => ({ ...current, [key]: "approving" }));
    try {
      await approveFlowcheckFlow(owner, repo, candidate.flowId, candidate.contentHash);
      setApprovals((current) => ({ ...current, [key]: "approved" }));
      setReloadKey((value) => value + 1);
    } catch {
      setApprovals((current) => ({ ...current, [key]: "failed" }));
    }
  }

  if (failed) {
    return (
      <section className="flowcheck-candidates" aria-labelledby="flowcheck-approve-heading">
        <h4 id="flowcheck-approve-heading">Flows to approve</h4>
        <p className="flowcheck-error" role="alert">Flows to approve could not be loaded.</p>
      </section>
    );
  }
  if (candidates === undefined) {
    return (
      <section className="flowcheck-candidates" aria-labelledby="flowcheck-approve-heading">
        <h4 id="flowcheck-approve-heading">Flows to approve</h4>
        <p className="flowcheck-loading" role="status">Loading flows to approve…</p>
      </section>
    );
  }
  if (candidates.length === 0) return null;

  return (
    <section className="flowcheck-candidates" aria-labelledby="flowcheck-approve-heading">
      <h4 id="flowcheck-approve-heading">Flows to approve</h4>
      <p className="flowcheck-summary">Flowcheck runs a flow only after it is approved.</p>
      <ul className="flowcheck-candidate-list">
        {candidates.map((candidate) => {
          const key = `${candidate.flowId}:${candidate.contentHash}`;
          const state = approvals[key];
          const steps = candidate.flow?.steps ?? [];
          return (
            <li className="flowcheck-candidate" key={key}>
              <div className="flowcheck-candidate-head">
                <span className="flowcheck-flow-title">{candidate.title}</span>
                <span className="flowcheck-flow-meta">{candidate.flowId}</span>
                <span className="flowcheck-flow-meta">PR #{candidate.prNumber}</span>
              </div>
              <details className="flowcheck-steps">
                <summary>Show steps</summary>
                <ol className="flowcheck-step-list">
                  {steps.map((step, index) => (
                    <li key={index}>
                      <span className="flowcheck-step-kind">{step.kind}</span> {stepText(step)}
                    </li>
                  ))}
                </ol>
              </details>
              <div className="flowcheck-candidate-actions">
                <button
                  className="button"
                  type="button"
                  onClick={() => void approve(candidate)}
                  disabled={state === "approving" || state === "approved"}
                >
                  Approve flow
                </button>
                {state && <span className="flowcheck-approval" data-state={state} role="status">{approvalLabels[state]}</span>}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function FlowcheckPanel({ owner, repo, number, head }: {
  owner: string;
  repo: string;
  number: number;
  head: string;
}) {
  const [runs, setRuns] = useState<FlowcheckRun[]>();
  const [listError, setListError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [detail, setDetail] = useState<FlowcheckRunDetail>();
  const [detailError, setDetailError] = useState("");
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const [pendingRunId, setPendingRunId] = useState("");

  // A run is saved only when it finishes, so poll the list until the run started here appears.
  useEffect(() => {
    if (!pendingRunId) return;
    let polls = 0;
    const timer = window.setInterval(() => {
      polls += 1;
      setReloadKey((key) => key + 1);
      if (polls >= MAX_RUN_POLLS) setPendingRunId("");
    }, RUN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [pendingRunId]);

  useEffect(() => {
    if (pendingRunId && runs?.some((run) => run.id === pendingRunId)) setPendingRunId("");
  }, [pendingRunId, runs]);

  useEffect(() => {
    setRuns(undefined);
  }, [owner, repo, number]);

  useEffect(() => {
    let active = true;
    setListError("");
    listFlowcheckRuns(owner, repo, number)
      .then((list) => { if (active) setRuns(list); })
      .catch((reason: unknown) => { if (active) setListError(messageOf(reason)); });
    return () => { active = false; };
  }, [owner, repo, number, reloadKey]);

  const latest = runs && [...runs].sort((a, b) => b.startedAt - a.startedAt)[0];
  const latestId = latest?.id;

  useEffect(() => {
    setDetail(undefined);
    setDetailError("");
    if (!latestId) return;
    let active = true;
    getFlowcheckRun(latestId)
      .then((result) => { if (active) setDetail(result); })
      .catch((reason: unknown) => { if (active) setDetailError(messageOf(reason)); });
    return () => { active = false; };
  }, [latestId]);

  const shown = latest && detail?.run.id === latest.id ? detail.run : latest;
  const flows = detail?.run.results?.flows ?? [];
  const artifacts = detail?.artifacts ?? [];
  const runId = detail?.run.id ?? "";

  const grouped = new Map<string, Artifact[]>();
  const other: Artifact[] = [];
  for (const artifact of artifacts) {
    const flowId = flowIdFor(artifact.name, flows);
    if (flowId === undefined) other.push(artifact);
    else grouped.set(flowId, [...(grouped.get(flowId) ?? []), artifact]);
  }

  async function startRun() {
    setStarting(true);
    setStartError("");
    try {
      const { runId } = await startFlowcheckRun(owner, repo, number, head);
      setPendingRunId(runId);
      setReloadKey((key) => key + 1);
    } catch (reason) {
      setStartError(messageOf(reason));
    } finally {
      setStarting(false);
    }
  }

  return (
    <section className="flowcheck-panel" aria-labelledby="flowcheck-heading">
      <div className="flowcheck-header">
        <div className="flowcheck-title">
          <h3 id="flowcheck-heading">Flowcheck</h3>
          {shown ? <StatusPill status={shown.status} /> : runs && <span className="flowcheck-status" data-status="none">No runs yet</span>}
        </div>
        <button className="button primary" type="button" onClick={() => void startRun()} disabled={starting}>Run Flowcheck</button>
      </div>
      {starting && <p className="flowcheck-loading" role="status">Starting a Flowcheck run…</p>}
      {pendingRunId && <p className="flowcheck-loading" role="status">Waiting for this run to finish…</p>}
      {startError && <p className="flowcheck-error" role="alert">{startError}</p>}
      {runs === undefined && !listError && <p className="flowcheck-loading" role="status">Loading Flowcheck runs…</p>}
      {listError && <p className="flowcheck-error" role="alert">Flowcheck runs could not be loaded. {listError}</p>}
      {runs && runs.length === 0 && <p className="flowcheck-summary">No Flowcheck runs for this pull request yet.</p>}
      {shown && (
        <>
          <p className="flowcheck-summary">{summaryOf(shown)}</p>
          {!detail && !detailError && <p className="flowcheck-loading" role="status">Loading Flowcheck runs…</p>}
          {detailError && <p className="flowcheck-error" role="alert">Run details could not be loaded. {detailError}</p>}
          {flows.length > 0 && (
            <ul className="flowcheck-flows">
              {flows.map((flow) => {
                const failure = [...flow.attempts].reverse().find((attempt) => attempt.message)?.message;
                const evidence = grouped.get(flow.flowId) ?? [];
                return (
                  <li className="flowcheck-flow" key={flow.flowId}>
                    <div className="flowcheck-flow-head">
                      <span className="flowcheck-flow-title">{flow.title}</span>
                      <span className="flowcheck-flow-result" data-status={flow.status}>{statusLabels[flow.status]}</span>
                      <span className="flowcheck-flow-meta">{flow.attempts.length} {flow.attempts.length === 1 ? "attempt" : "attempts"}</span>
                    </div>
                    {failure && <p className="flowcheck-flow-message">{failure}</p>}
                    {evidence.length > 0 && (
                      <div className="flowcheck-evidence">
                        {evidence.map((artifact) => (
                          <ArtifactItem key={artifact.name} runId={runId} artifact={artifact} flowTitle={flow.title} />
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {other.length > 0 && (
            <div className="flowcheck-evidence flowcheck-evidence-other">
              <span className="flowcheck-flow-meta">Other evidence</span>
              {other.map((artifact) => (
                <ArtifactItem key={artifact.name} runId={runId} artifact={artifact} />
              ))}
            </div>
          )}
        </>
      )}
      <FlowsToApprove owner={owner} repo={repo} refreshKey={reloadKey} />
    </section>
  );
}
