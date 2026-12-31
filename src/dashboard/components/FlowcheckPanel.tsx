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
import { FlowRunViewer } from "./FlowRunViewer";
import type { FlowSelection } from "../flow-viewer-state";
import { latestRealRun, readSelection } from "../flow-viewer-state";
import { dateFormat } from "../format";
const statusLabels: Record<RunStatus, string> = {
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  error: "Error",
  skipped: "Skipped",
};

const reasonLabels: Record<string, string> = {
  no_config: "Configure the app start command and ready URL in Flowcheck Settings.",
  invalid_config: "Review the repository Flowcheck settings and correct invalid values.",
  sandbox_unavailable: "Check the environment build and resolve its blockers.",
  disabled_in_settings: "Enable Flowcheck for this repository in Settings.",
  disabled: "Enable Flowcheck in .opengreptile/flowcheck.json.",
  cancelled: "The run was cancelled before Flowcheck finished.",
  no_flows: "Add or approve a flow before running Flowcheck.",
  no_environment: "Configure an app environment before running flows.",
  nothing_to_test: "No changed behavior matched an available journey; add a journey or configure matching rules.",
  awaiting_approval: "Review and approve the proposed journeys in Flowcheck Flows.",
  author_opted_out: "The pull request author opted out of automated Flowcheck.",
  event_not_selected: "Enable this pull request event in Flowcheck Settings.",
  no_rule_matched: "Add a matching run rule in Flowcheck Settings, or start a run manually.",
  timeout: "The Flowcheck run reached its time limit. Check the environment and simplify or split the journey.",
  setup_failed: "Fix the app setup failure in Flowcheck Environments, then try again.",
};

function reasonHref(reason?: string): string | undefined {
  switch (reason) {
    case "no_config":
    case "invalid_config":
    case "disabled_in_settings":
    case "event_not_selected":
    case "no_rule_matched":
    case "author_opted_out":
      return "?page=flowcheck&tab=configuration";
    case "sandbox_unavailable":
    case "no_environment":
    case "setup_failed":
    case "timeout":
      return "?page=flowcheck&tab=environments";
    case "no_flows":
    case "awaiting_approval":
    case "nothing_to_test":
      return "?page=flowcheck&tab=flows";
    default:
      return undefined;
  }
}
function reasonAction(reason?: string): string {
  if (reason === "no_flows" || reason === "awaiting_approval" || reason === "nothing_to_test") return "Open Flowcheck flows";
  if (reason === "no_environment" || reason === "sandbox_unavailable" || reason === "setup_failed" || reason === "timeout") return "Open Flowcheck environments";
  return "Open Flowcheck settings";
}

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

interface TestedFlow { id: string; title: string; status: string; run: FlowcheckRun }

// Every flow the pull request's real runs tested, newest result first. Simulations are not pull
// request runs, so they never stand in for a tested flow (the same rule as latestRealRun).
function testedFlowsOf(runs: FlowcheckRun[]): TestedFlow[] {
  const newestFirst = runs.filter((run) => run.trigger !== "simulation").sort((a, b) => b.startedAt - a.startedAt);
  const seen = new Map<string, TestedFlow>();
  for (const run of newestFirst) {
    for (const flow of run.results?.flows ?? []) {
      if (!seen.has(flow.flowId)) seen.set(flow.flowId, { id: flow.flowId, title: flow.title || flow.flowId, status: flow.status, run });
    }
    for (const journey of run.report?.journeys ?? []) {
      if (!seen.has(journey.journeyId)) seen.set(journey.journeyId, { id: journey.journeyId, title: journey.title, status: journey.status, run });
    }
  }
  return [...seen.values()];
}

function runHasFlow(run: FlowcheckRun | undefined, flowId: string | undefined): boolean {
  if (!run || flowId === undefined) return false;
  return (run.results?.flows ?? []).some((flow) => flow.flowId === flowId)
    || (run.report?.journeys ?? []).some((journey) => journey.journeyId === flowId);
}

function humanStatus(status: string): string {
  const words = status.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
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

export function FlowcheckPanel({ owner, repo, number, head, flowSelection, onFlowSelectionChange }: {
  owner: string;
  repo: string;
  number: number;
  head: string;
  flowSelection?: FlowSelection;
  onFlowSelectionChange?: (selection: FlowSelection) => void;
}) {
  const [runs, setRuns] = useState<FlowcheckRun[]>();
  const [listError, setListError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [detail, setDetail] = useState<FlowcheckRunDetail>();
  const [detailError, setDetailError] = useState("");
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const [pendingRunId, setPendingRunId] = useState("");


  useEffect(() => {
    if (pendingRunId && runs?.some((run) => run.id === pendingRunId && run.status !== "running")) setPendingRunId("");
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

  const latest = runs && latestRealRun(runs);
  const selected = flowSelection ?? readSelection(window.location.search);
  const tested = runs ? testedFlowsOf(runs) : [];
  const requested = tested.find((flow) => flow.id === selected.flow);
  // A flow named in the URL opens the newest run that tested it, unless the latest run already has it.
  const viewed = requested && !runHasFlow(latest, selected.flow) ? requested.run : latest;
  const viewedId = viewed?.id;
  useEffect(() => {
    if (!pendingRunId && latest?.status !== "running") return;
    let polls = 0;
    const timer = window.setInterval(() => {
      polls += 1;
      setReloadKey((key) => key + 1);
      if (polls >= MAX_RUN_POLLS) setPendingRunId("");
    }, RUN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [pendingRunId, latest?.status]);

  useEffect(() => {
    setDetailError("");
    if (!viewedId) return;
    let active = true;
    getFlowcheckRun(viewedId)
      .then((result) => { if (active) setDetail(result); })
      .catch((reason: unknown) => { if (active) setDetailError(messageOf(reason)); });
    return () => { active = false; };
  }, [viewedId, reloadKey]);

  // Detail for another run must not label this run's flows or evidence while its own detail loads.
  const detailFor = detail && detail.run.id === viewedId ? detail : undefined;
  const shown = viewed && detailFor ? detailFor.run : viewed;
  const flows = detailFor?.run.results?.flows ?? [];
  const artifacts = detailFor?.artifacts ?? [];
  const runId = detailFor?.run.id ?? "";
  const newestNote = viewed && latest && viewed.id !== latest.id
    ? `Showing the newest run that tested this flow, from ${dateFormat.format(viewed.startedAt)}.`
    : undefined;

  // The journey viewer shows the report's journeys only, so a scripted flow is listed here unless the report already covers its id.
  const reportedIds = new Set((shown?.report?.journeys ?? []).map((journey) => journey.journeyId));
  const scriptedFlows = flows.filter((flow) => !reportedIds.has(flow.flowId));
  const testedElsewhere = tested.filter((flow) => !reportedIds.has(flow.id));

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
      {runs && !latest && <p className="flowcheck-summary">No Flowcheck runs for this pull request yet.</p>}
      {shown && (
        <>
          <p className="flowcheck-summary">{summaryOf(shown)}</p>
          {shown.reason && reasonLabels[shown.reason] && (
            <p className="flowcheck-summary">
              {reasonLabels[shown.reason]}{" "}
              {reasonHref(shown.reason) && <a href={reasonHref(shown.reason)}>{reasonAction(shown.reason)}</a>}
            </p>
          )}
          {testedElsewhere.length > 0 && (
            <section className="flowcheck-tested" aria-labelledby="flowcheck-tested-heading">
              <h4 id="flowcheck-tested-heading">Flows tested for this pull request</h4>
              <ul className="flowcheck-run-list" aria-label="Flows tested for this pull request">
                {testedElsewhere.map((flow) => (
                  <li key={flow.id} data-flow-id={flow.id}>
                    <button
                      className="flowcheck-run-select"
                      type="button"
                      aria-current={flow.id === selected.flow ? "true" : undefined}
                      onClick={() => onFlowSelectionChange?.({ flow: flow.id })}
                    >
                      <span className="flowcheck-flow-title">{flow.title}</span>
                      <span className="flowcheck-flow-result" data-status={flow.status}>{humanStatus(flow.status)}</span>
                      <time dateTime={new Date(flow.run.startedAt).toISOString()}>{dateFormat.format(flow.run.startedAt)}</time>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {!shown.report && newestNote && <p className="flowcheck-summary">{newestNote}</p>}
          {!detailFor && !detailError && <p className="flowcheck-loading" role="status">Loading Flowcheck runs…</p>}
          {detailError && <p className="flowcheck-error" role="alert">Run details could not be loaded. {detailError}</p>}
          {shown.report && (
            <FlowRunViewer
              run={shown}
              artifacts={artifacts}
              selection={selected}
              onSelect={(selection) => onFlowSelectionChange?.(selection)}
              note={newestNote}
            />
          )}
          {scriptedFlows.length > 0 && (
            <ul className="flowcheck-flows">
              {scriptedFlows.map((flow) => {
                const failure = [...flow.attempts].reverse().find((attempt) => attempt.message)?.message;
                const evidence = grouped.get(flow.flowId) ?? [];
                return (
                  <li className="flowcheck-flow" key={flow.flowId} data-selected={flow.flowId === selected.flow ? "true" : undefined}>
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
          {!shown.report && other.length > 0 && (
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
