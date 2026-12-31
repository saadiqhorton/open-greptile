import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import {
  ApiError,
  approveProposal,
  createJourney,
  deleteJourney,
  dismissProposal,
  journeyHistory,
  listJourneys,
  updateJourney,
} from "../flowcheck-admin-api";
import type { JourneyHistoryView, JourneysView } from "../flowcheck-admin-api";
import type { Journey, JourneyResult } from "../../flowcheck/types";
import {
  addStep,
  emptyFlowForm,
  flowFormFromDraft,
  flowLimits,
  formErrorKey,
  moveStep,
  removeStep,
  updateStep,
  validateFlowForm,
} from "../flowcheck-flow-form";
import type { FlowForm, FlowFormErrors } from "../flowcheck-flow-form";
import { dateFormat } from "../format";
import { getFlowcheckRun } from "../flowcheck-api";
import type { FlowcheckRunDetail } from "../flowcheck-api";
import type { FlowSelection } from "../flow-viewer-state";
import { useOnDemandRun } from "../useOnDemandRun";
import type { OnDemandRunState } from "../useOnDemandRun";
import { FlowRunViewer } from "./FlowRunViewer";
import "../flowcheck-flows.css";

type Proposal = JourneysView["proposals"][number];
type HistoryRun = JourneyHistoryView["runs"][number];
type DetailTab = "runs" | "instructions" | "settings";

interface Repository {
  owner: string;
  repo: string;
}

interface Board {
  key: string;
  status: "ready" | "error";
  journeys: Journey[];
  proposals: Proposal[];
  message: string;
}


interface Editor {
  journeyId: string | null;
  expectedUpdatedAt: number | null;
  form: FlowForm;
  errors: FlowFormErrors;
  message: string;
  saving: boolean;
}

const resultLabels: Record<JourneyResult["status"], string> = {
  passed: "Passed",
  failed: "Failed",
  incomplete: "Incomplete",
};

const detailTabs: Array<{ value: DetailTab; label: string }> = [
  { value: "runs", label: "Runs" },
  { value: "instructions", label: "Instructions" },
  { value: "settings", label: "Settings" },
];

const originLabels: Record<Journey["origin"], string> = {
  custom: "Custom",
  generated: "Generated",
};

function keyOf(item: Repository): string {
  return `${item.owner}/${item.repo}`;
}

const reasonWordsMap: Record<string, string> = {
  no_environment: "build the environment first",
};

function reasonWords(reason: string | undefined): string {
  if (!reason) return "no reason given";
  return reasonWordsMap[reason] ?? reason.replace(/_/g, " ");
}

function runSummary(state: OnDemandRunState, total: number): string {
  if (state.phase === "starting") return "Starting run";
  if (state.phase === "running") {
    const count = state.flowIds.length || total;
    return `Running ${count} ${count === 1 ? "flow" : "flows"} on the default branch`;
  }
  const run = state.run;
  if (state.phase !== "finished" || !run) return "";
  if (run.status === "passed") return `Run passed: ${run.passedCount} of ${run.flowCount} flows`;
  if (run.status === "failed") return `Run failed: ${run.failedCount} of ${run.flowCount} flows failed`;
  if (run.status === "error") return `Run ended with an error: ${reasonWords(run.reason)}`;
  return `Run skipped: ${reasonWords(run.reason)}`;
}

/** A run started from the Flowcheck page has no pull request: its number is 0 and it ran on the default branch. */
function originOfRun(prNumber: number): string {
  return prNumber === 0 ? "Default branch" : `PR #${prNumber}`;
}

function fieldId(key: string): string {
  return `flow-${key.replace(/[^a-zA-Z0-9]+/g, "-")}`;
}

function messageOf(reason: unknown): string {
  if (reason instanceof ApiError && reason.message) return reason.message;
  return "Something went wrong. Try again.";
}

function FlowHistory({ journeyId, owner, repo, refresh }: { journeyId: string; owner: string; repo: string; refresh: number }) {
  const [history, setHistory] = useState<JourneyHistoryView | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    journeyHistory(journeyId).then(
      (reply) => {
        if (!active) return;
        const runs = [...reply.runs].sort((a, b) => b.finishedAt - a.finishedAt);
        setHistory({ runs });
        setSelectedId((runs.find((run) => run.result.video) ?? runs[0])?.runId ?? null);
      },
      (reason: unknown) => { if (active) setError(messageOf(reason)); },
    );
    return () => { active = false; };
  }, [journeyId, attempt, refresh]);

  if (error) return (
    <div className="flowcheck-history">
      <p className="flowcheck-error" role="alert">{error}</p>
      <button type="button" className="button" onClick={() => { setError(""); setAttempt((value) => value + 1); }}>Try loading runs again</button>
    </div>
  );
  if (!history) return <p className="flowcheck-loading" role="status">Loading runs…</p>;
  if (!history.runs.length) return (
    <div className="feature-empty">
      <strong>No runs yet</strong>
      <p>Runs appear here after a pull request is checked.</p>
    </div>
  );
  const selected = history.runs.find((run) => run.runId === selectedId);
  return (
    <div className="flowcheck-history">
      {selected && <ArchivedRecording key={selected.runId} archived={selected} owner={owner} repo={repo} />}
      <h4>Run history</h4>
      <ul className="flowcheck-run-list" aria-label="Archived flow runs">
        {history.runs.map((run) => (
          <li key={run.runId}>
            <button
              type="button"
              className="flowcheck-run-select"
              aria-current={run.runId === selectedId ? "true" : undefined}
              aria-label={`View run for ${originOfRun(run.prNumber)}, ${dateFormat.format(run.finishedAt)}`}
              onClick={() => setSelectedId(run.runId)}
            >
              <strong>{originOfRun(run.prNumber)}</strong>
              <span className="flowcheck-result" data-status={run.result.status}>{resultLabels[run.result.status]}</span>
              <time dateTime={new Date(run.finishedAt).toISOString()}>{dateFormat.format(run.finishedAt)}</time>
              <span className="flowcheck-run-recording">{run.result.video ? "Recording" : "No recording"}</span>
            </button>
            {run.result.problem && <p>{run.result.problem}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ArchivedRecording({ archived, owner, repo }: { archived: HistoryRun; owner: string; repo: string }) {
  const [detail, setDetail] = useState<FlowcheckRunDetail | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [selection, setSelection] = useState<FlowSelection>({ flow: archived.result.journeyId });

  useEffect(() => {
    let active = true;
    getFlowcheckRun(archived.runId).then(
      (reply) => {
        if (!active) return;
        if (reply.run.id !== archived.runId || reply.run.owner.toLowerCase() !== owner.toLowerCase() || reply.run.repo.toLowerCase() !== repo.toLowerCase()) {
          setError("This run does not belong to the selected repository. Try loading it again.");
          return;
        }
        setDetail(reply);
      },
      (reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : messageOf(reason));
      },
    );
    return () => { active = false; };
  }, [archived.runId, owner, repo, attempt]);

  const report = detail?.run.report;
  return (
    <section className="flowcheck-history-recording" aria-label="Selected archived run">
      <h4>{originOfRun(archived.prNumber)} · {dateFormat.format(archived.finishedAt)}</h4>
      {error ? (
        <>
          <p className="flowcheck-error" role="alert">{error}</p>
          <button type="button" className="button" onClick={() => { setError(""); setDetail(null); setAttempt((value) => value + 1); }}>Try loading recording again</button>
        </>
      ) : !detail ? <p className="flowcheck-loading" role="status">Loading recording…</p> : !report ? (
        <p className="flowcheck-quiet">This run has no flow report.</p>
      ) : (
        <FlowRunViewer
          run={{
            ...detail.run,
            report: {
              ...report,
              journeys: [archived.result],
              findings: report.findings.filter((finding) => finding.journeyId === archived.result.journeyId),
            },
          }}
          artifacts={detail.artifacts}
          selection={selection}
          onSelect={setSelection}
        />
      )}
    </section>
  );
}

export function FlowcheckFlows({
  repositories,
  chosenRepository,
  onRepositoryChange,
  rail,
  showDetail = true,
  onOpenFlows,
  openFlowRequest,
}: {
  repositories: Repository[];
  chosenRepository?: string;
  onRepositoryChange?: (value: string) => void;
  /** When set, the flow tree is drawn into this element (the Flowcheck page rail) and this component renders only the detail pane. */
  rail?: HTMLElement | null;
  /** The detail pane is hidden while another Flowcheck tab is in front; the tree and the open flow stay as they are. */
  showDetail?: boolean;
  /** Called when a flow is chosen or a new one is started, so the page can bring the flow pane to the front. */
  onOpenFlows?: () => void;
  /** A flow id another tab asked to open. A new object each time, so the same flow can be asked for twice. */
  openFlowRequest?: { id: string };
}) {
  const uid = useId();
  const [repoKey, setRepoKey] = useState("");
  const repo = repositories.find((item) => keyOf(item).toLowerCase() === (chosenRepository ?? repoKey).toLowerCase()) ?? repositories[0];
  const key = repo ? keyOf(repo) : "";
  const selectedKey = useRef(key);
  const previousKey = useRef(key);
  selectedKey.current = key;
  const owner = repo?.owner;
  const name = repo?.repo;

  const [version, setVersion] = useState(0);
  // Bumped when an on-demand run ends, so an open Runs tab refetches its history.
  const [historyVersion, setHistoryVersion] = useState(0);
  const [board, setBoard] = useState<Board | null>(null);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<DetailTab>("instructions");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const [busyProposal, setBusyProposal] = useState<string | null>(null);
  const [closedFolders, setClosedFolders] = useState<ReadonlySet<string>>(new Set());
  const onDemand = useOnDemandRun(owner ?? "", name ?? "", () => {
    reload();
    setHistoryVersion((value) => value + 1);
  });
  const runBusy = onDemand.state.phase === "starting" || onDemand.state.phase === "running";

  useEffect(() => {
    if (owner === undefined || name === undefined) return;
    let active = true;
    const loadKey = `${owner}/${name}`;
    listJourneys(owner, name).then(
      (reply) => {
        if (active) setBoard({ key: loadKey, status: "ready", journeys: reply.journeys, proposals: reply.proposals, message: "" });
      },
      (reason: unknown) => {
        if (active) setBoard({ key: loadKey, status: "error", journeys: [], proposals: [], message: messageOf(reason) });
      },
    );
    return () => {
      active = false;
    };
  }, [owner, name, version]);

  const view = board && board.key === key ? board : null;
  const journeys = view?.status === "ready" ? view.journeys : [];
  const journey = journeys.find((item) => item.id === selectedId);
  const needle = query.trim().toLowerCase();
  const visible = journeys.filter((item) => item.title.toLowerCase().includes(needle));

  const lastRequest = useRef<{ id: string } | undefined>(undefined);
  useEffect(() => {
    if (!openFlowRequest || lastRequest.current === openFlowRequest || !view || view.status !== "ready") return;
    lastRequest.current = openFlowRequest;
    if (!view.journeys.some((item) => item.id === openFlowRequest.id)) return;
    setSelectedId(openFlowRequest.id);
    setTab("instructions");
    setEditor(null);
    setConfirming(false);
    setNotice("");
    setActionError("");
  }, [openFlowRequest, view]);

  const deepLink = window.location.search;
  const openedLink = useRef("");
  useEffect(() => {
    if (!view || view.status !== "ready" || openedLink.current === deepLink) return;
    const params = new URLSearchParams(deepLink);
    if (params.get("page") !== "flowcheck" || params.get("tab") !== "flows" || params.get("repo")?.toLowerCase() !== key.toLowerCase()) return;
    const linked = view.journeys.find((item) => item.id === params.get("flow"));
    if (!linked) return;
    openedLink.current = deepLink;
    setSelectedId(linked.id);
    setTab(params.get("edit") === "1" ? "settings" : "instructions");
    if (params.get("edit") === "1") {
      setEditor({ journeyId: linked.id, expectedUpdatedAt: linked.updatedAt, form: flowFormFromDraft(linked), errors: {}, message: "", saving: false });
    }
  }, [deepLink, key, view]);
  const editing = editor !== null;

  function resetPane() {
    setSelectedId(null);
    setTab("instructions");
    setEditor(null);
    setConfirming(false);
    setNotice("");
    setActionError("");
  }
  useEffect(() => {
    if (previousKey.current === key) return;
    previousKey.current = key;
    setQuery("");
    setSelectedId(null);
    setTab("instructions");
    setEditor(null);
    setConfirming(false);
    setNotice("");
    setActionError("");
  }, [key]);

  function chooseRepository(value: string) {
    setRepoKey(value);
    onRepositoryChange?.(value);
    setQuery("");
    resetPane();
  }

  function chooseJourney(id: string) {
    onOpenFlows?.();
    setSelectedId(id);
    setTab("instructions");
    setConfirming(false);
    setNotice("");
    setActionError("");
  }

  function startNew() {
    onOpenFlows?.();
    setNotice("");
    setActionError("");
    setConfirming(false);
    setEditor({ journeyId: null, expectedUpdatedAt: null, form: emptyFlowForm(), errors: {}, message: "", saving: false });
  }

  function startEdit(current: Journey) {
    setNotice("");
    setActionError("");
    setTab("settings");
    setEditor({ journeyId: current.id, expectedUpdatedAt: current.updatedAt, form: flowFormFromDraft(current), errors: {}, message: "", saving: false });
  }

  function reload() {
    setVersion((value) => value + 1);
  }

  function focusField(errorKey: string | undefined) {
    if (!errorKey) return;
    document.getElementById(fieldId(errorKey))?.focus();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || !repo || editor.saving) return;
    const savingKey = key;
    const editingState = editor;
    const result = validateFlowForm(editor.form);
    if (!result.ok) {
      const firstKey = Object.keys(result.errors)[0];
      setEditor({ ...editor, errors: result.errors, message: "Fix the highlighted fields to save." });
      focusField(firstKey);
      return;
    }
    const { journeyId: editingId, expectedUpdatedAt } = editor;
    const savingState: Editor = { ...editor, errors: {}, message: "", saving: true };
    setEditor(savingState);
    try {
      const reply = editingId
        ? await updateJourney(editingId, result.draft, expectedUpdatedAt!)
        : await createJourney(repo.owner, repo.repo, result.draft);
      if (selectedKey.current !== savingKey) return;
      setEditor(null);
      setConfirming(false);
      setTab("instructions");
      setSelectedId(reply.journey.id);
      setNotice("Flow saved.");
      reload();
    } catch (reason) {
      if (selectedKey.current !== savingKey) return;
      const message = messageOf(reason);
      const field = formErrorKey(editingState.form, reason instanceof ApiError ? reason.field : undefined);
      setEditor((current) => {
        if (current !== savingState) return current;
        return { ...current, saving: false, message, errors: field ? { [field]: message } : {} };
      });
      if (field) focusField(field);
    }
  }

  async function remove(id: string) {
    const actionKey = key;
    setActionError("");
    setNotice("");
    try {
      await deleteJourney(id);
      if (selectedKey.current !== actionKey) return;
      setSelectedId(null);
      setConfirming(false);
      setNotice("Flow deleted.");
      reload();
    } catch (reason) {
      if (selectedKey.current !== actionKey) return;
      setConfirming(false);
      setActionError(messageOf(reason));
    }
  }

  async function approve(proposal: Proposal) {
    const actionKey = key;
    setBusyProposal(proposal.id);
    setActionError("");
    setNotice("");
    try {
      const reply = await approveProposal(proposal.id);
      if (selectedKey.current !== actionKey) return;
      setSelectedId(reply.journey.id);
      setTab("instructions");
      setNotice("Flow approved.");
      reload();
    } catch (reason) {
      if (selectedKey.current === actionKey) setActionError(messageOf(reason));
    } finally {
      if (selectedKey.current === actionKey) setBusyProposal(null);
    }
  }

  async function dismiss(proposal: Proposal) {
    const actionKey = key;
    setBusyProposal(proposal.id);
    setActionError("");
    setNotice("");
    try {
      await dismissProposal(proposal.owner, proposal.repo, proposal.id);
      if (selectedKey.current !== actionKey) return;
      setNotice("Proposal dismissed.");
      reload();
    } catch (reason) {
      if (selectedKey.current === actionKey) setActionError(messageOf(reason));
    } finally {
      if (selectedKey.current === actionKey) setBusyProposal(null);
    }
  }

  function onTabKey(event: KeyboardEvent<HTMLButtonElement>) {
    const tabs: DetailTab[] = ["runs", "instructions", "settings"];
    const index = tabs.indexOf(tab);
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    setTab(tabs[next]);
    requestAnimationFrame(() => document.getElementById(`${uid}-tab-${tabs[next]}`)?.focus());
  }

  const headingId = `${uid}-heading`;
  const approvalId = `${uid}-approval`;

  if (!repo) {
    return (
      <section className="flowcheck-flows" aria-labelledby={headingId}>
        <h2 id={headingId}>Flows</h2>
        <div className="feature-empty">
          <strong>No repositories yet</strong>
          <p>Connect a repository to write flows for it.</p>
        </div>
      </section>
    );
  }

  const proposals = view?.status === "ready" ? view.proposals : [];

  let detail: ReactNode;
  if (editor && (editor.journeyId === null || !journey)) {
    detail = <FlowEditor editor={editor} onChange={(form) => setEditor({ ...editor, form })} onSave={save} onCancel={() => setEditor(null)} />;
  } else if (!view) {
    detail = <p className="flowcheck-loading" role="status">Loading flows…</p>;
  } else if (!journey) {
    detail = (
      <div className="feature-empty">
        <strong>Select a flow</strong>
        <p>Pick a flow on the left to read its steps, or start a new one.</p>
      </div>
    );
  } else {
    const tabId = (value: DetailTab) => `${uid}-tab-${value}`;
    const panelId = (value: DetailTab) => `${uid}-panel-${value}`;
    const folder = journey.folder?.trim();
    detail = (
      <div className="flowcheck-flow-view">
        <nav aria-label="Breadcrumb" className="flowcheck-breadcrumb">
          <span>{key}</span>
          {folder && (
            <>
              <span className="flowcheck-breadcrumb-sep" aria-hidden="true"> / </span>
              <span>{folder}</span>
            </>
          )}
          <span className="flowcheck-breadcrumb-sep" aria-hidden="true"> / </span>
          <span aria-current="page">{journey.title}</span>
        </nav>
        <div className="flowcheck-flow-view-head">
          <div>
            <h3>{journey.title}</h3>
            <p className="flowcheck-flow-view-meta">
              {originLabels[journey.origin]} · {journey.author} · updated {dateFormat.format(journey.updatedAt)}
            </p>
          </div>
          <div className="flowcheck-flows-actions">
            <button type="button" className="button" onClick={() => onDemand.start([journey.id])} disabled={runBusy}>Run this flow</button>
            {!editing && <button type="button" className="button" onClick={() => startEdit(journey)}>Edit</button>}
            {!editing && <button type="button" className="button" onClick={() => setConfirming(true)} disabled={confirming}>Delete</button>}
          </div>
        </div>
        {confirming && (
          <div className="flowcheck-confirm" role="group" aria-label="Confirm delete">
            <p>Delete this flow? Its steps will no longer run.</p>
            <div className="flowcheck-flows-actions">
              <button type="button" className="button flowcheck-danger" onClick={() => remove(journey.id)}>Delete flow</button>
              <button type="button" className="button" onClick={() => setConfirming(false)}>Cancel</button>
            </div>
          </div>
        )}
        <div className="flowcheck-tabs" role="tablist" aria-label="Flow sections">
          {detailTabs.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              id={tabId(item.value)}
              aria-selected={tab === item.value}
              aria-controls={panelId(item.value)}
              tabIndex={tab === item.value ? 0 : -1}
              onClick={() => setTab(item.value)}
              onKeyDown={onTabKey}
            >
              {item.label}
            </button>
          ))}
        </div>
        {tab === "instructions" && (
          <div role="tabpanel" id={panelId("instructions")} aria-labelledby={tabId("instructions")} className="flowcheck-flow-view-panel">
            <dl className="flowcheck-flow-facts">
              <div>
                <dt>Description</dt>
                <dd>{journey.description}</dd>
              </div>
              <div>
                <dt>Goal</dt>
                <dd>{journey.goal}</dd>
              </div>
              {journey.startingPoint && (
                <div>
                  <dt>Starting point</dt>
                  <dd>{journey.startingPoint}</dd>
                </div>
              )}
            </dl>
            <h4>Steps</h4>
            <ol className="flowcheck-flow-steps">
              {journey.steps.map((step, index) => (
                <li key={index}>
                  <p className="flowcheck-flow-step-action">{step.action}</p>
                  {step.checks.length > 0 && (
                    <ul className="flowcheck-flow-checks" aria-label={`Checks for step ${index + 1}`}>
                      {step.checks.map((check, checkIndex) => (
                        <li key={checkIndex}>{check}</li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ol>
          </div>
        )}
        {tab === "runs" && (
          <div role="tabpanel" id={panelId("runs")} aria-labelledby={tabId("runs")} className="flowcheck-flow-view-panel">
            <FlowHistory key={`${key}/${journey.id}`} journeyId={journey.id} owner={journey.owner} repo={journey.repo} refresh={historyVersion} />
          </div>
        )}
        {tab === "settings" && (
          <div role="tabpanel" id={panelId("settings")} aria-labelledby={tabId("settings")} className="flowcheck-flow-view-panel">
            {editor ? (
              <FlowEditor editor={editor} onChange={(form) => setEditor({ ...editor, form })} onSave={save} onCancel={() => setEditor(null)} />
            ) : (
              <p className="flowcheck-settings-note">Select Edit above to change this flow's title, folder, description, goal, starting point and steps.</p>
            )}
          </div>
        )}
      </div>
    );
  }

  const searching = needle.length > 0;
  const folders = new Map<string, Journey[]>();
  const ungrouped: Journey[] = [];
  for (const item of visible) {
    const folder = item.folder?.trim();
    if (!folder) ungrouped.push(item);
    else folders.set(folder, [...(folders.get(folder) ?? []), item]);
  }
  const folderNames = [...folders.keys()].sort((a, b) => a.localeCompare(b));
  function runChip(id: string): { label: string; state: string } | null {
    const { state } = onDemand;
    if (state.phase === "running" && (state.flowIds.length === 0 || state.flowIds.includes(id))) {
      return { label: "Running", state: "running" };
    }
    const entry = state.phase === "finished" ? state.run?.report?.journeys.find((item) => item.journeyId === id) : undefined;
    if (entry) return { label: resultLabels[entry.status], state: entry.status };
    return null;
  }

  function flowButton(item: Journey) {
    const chip = runChip(item.id);
    return (
      <li key={item.id} className="flowcheck-tree-flow">
        <button
          type="button"
          className="flowcheck-tree-open"
          aria-current={item.id === selectedId ? "true" : undefined}
          disabled={editing}
          onClick={() => chooseJourney(item.id)}
        >
          <strong>{item.title}</strong>
          <span>
            {originLabels[item.origin]} · {item.steps.length} {item.steps.length === 1 ? "step" : "steps"}
          </span>
        </button>
        {chip && <span className="flowcheck-tree-chip" data-state={chip.state}>{chip.label}</span>}
        <button
          type="button"
          className="flowcheck-tree-run"
          aria-label={`Run flow ${item.title}`}
          disabled={runBusy}
          onClick={() => onDemand.start([item.id])}
        >
          Run
        </button>
      </li>
    );
  }

  const list = (
    <aside className={rail ? "flowcheck-flows-list flowcheck-flows-rail" : "flowcheck-flows-list"} aria-label="Flow list">
      <div className="flowcheck-flows-toolbar">
        {chosenRepository === undefined && <label>
          Repository
          <select value={key} disabled={editing} onChange={(event) => chooseRepository(event.target.value)}>
            {repositories.map((item) => (
              <option key={keyOf(item)} value={keyOf(item)}>
                {keyOf(item)}
              </option>
            ))}
          </select>
        </label>}
        <label>
          Search flows
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Title" />
        </label>
        <div className="flowcheck-flows-actions">
          <button type="button" className="button primary" onClick={startNew} disabled={editing}>New flow</button>
          <button type="button" className="button" onClick={() => onDemand.start()} disabled={runBusy || journeys.length === 0}>Run all flows</button>
        </div>
      </div>
      <p role="status" className="flowcheck-run-status">{runSummary(onDemand.state, journeys.length)}</p>
      {onDemand.state.phase === "finished" && <button type="button" className="button" onClick={onDemand.dismiss}>Dismiss</button>}
      {onDemand.state.error && <p role="alert" className="flowcheck-run-status flowcheck-run-error">{onDemand.state.error}</p>}

      {!view && <p className="flowcheck-loading" role="status">Loading flows…</p>}
      {view?.status === "error" && (
        <div>
          <p className="flowcheck-error" role="alert">{view.message}</p>
          <button type="button" className="button" onClick={reload}>Try again</button>
        </div>
      )}
      {view?.status === "ready" && journeys.length === 0 && (
        <div className="feature-empty">
          <strong>No flows yet</strong>
          <p>Use New flow to write the first journey for this repository.</p>
        </div>
      )}
      {view?.status === "ready" && journeys.length > 0 && visible.length === 0 && (
        <p className="flowcheck-quiet">No flows match your search.</p>
      )}
      {view?.status === "ready" && visible.length > 0 && (
        <ul className="flowcheck-flows-items flowcheck-tree" aria-label="Flows">
          {folderNames.map((folder) => {
            const open = searching || !closedFolders.has(folder);
            const members = folders.get(folder) ?? [];
            return (
              <li key={`folder:${folder}`} className="flowcheck-tree-folder">
                <div className="flowcheck-tree-folder-row">
                  <button
                    type="button"
                    className="flowcheck-tree-folder-button"
                    aria-expanded={open}
                    onClick={() => setClosedFolders((current) => {
                      const next = new Set(current);
                      if (next.has(folder)) next.delete(folder);
                      else next.add(folder);
                      return next;
                    })}
                  >
                    <strong>{folder}</strong>
                    <span>{members.length}</span>
                  </button>
                  <button
                    type="button"
                    className="flowcheck-tree-run"
                    aria-label={`Run folder ${folder}`}
                    disabled={runBusy}
                    onClick={() => onDemand.start(journeys.filter((item) => item.folder?.trim() === folder).map((item) => item.id))}
                  >
                    Run
                  </button>
                </div>
                {open && <ul className="flowcheck-flows-items" aria-label={`Flows in ${folder}`}>{members.map(flowButton)}</ul>}
              </li>
            );
          })}
          {ungrouped.length > 0 && folderNames.length > 0 && <li className="flowcheck-tree-label">Ungrouped flows</li>}
          {ungrouped.map(flowButton)}
        </ul>
      )}

      <section className="flowcheck-flows-approval" aria-labelledby={approvalId}>
        <h3 id={approvalId}>
          Waiting for approval <span className="flowcheck-count">{proposals.length}</span>
        </h3>
        {actionError && <p className="message error-message" role="alert">{actionError}</p>}
        {proposals.length === 0 ? (
          <p className="flowcheck-quiet">Nothing is waiting.</p>
        ) : (
          <ul>
            {proposals.map((proposal) => (
              <li key={proposal.id}>
                <div>
                  <strong>{proposal.draft.title}</strong>
                  <span className="flowcheck-quiet">PR #{proposal.prNumber}</span>
                </div>
                <div className="flowcheck-flows-actions">
                  <button
                    type="button"
                    className="button"
                    aria-label={`Approve ${proposal.draft.title}`}
                    disabled={busyProposal !== null}
                    onClick={() => approve(proposal)}
                  >
                    {busyProposal === proposal.id ? "Approving…" : "Approve"}
                  </button>
                  <button
                    type="button"
                    className="button"
                    aria-label={`Dismiss ${proposal.draft.title}`}
                    disabled={busyProposal !== null}
                    onClick={() => dismiss(proposal)}
                  >
                    Dismiss
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );

  if (rail) {
    return (
      <>
        {createPortal(list, rail)}
        {showDetail && (
          <section className="flowcheck-flows flowcheck-flows-pane" aria-labelledby={headingId}>
            <h2 id={headingId} className="sr-only">Flow</h2>
            {notice && <p className="message" role="status">{notice}</p>}
            <div className="flowcheck-flows-detail">{detail}</div>
          </section>
        )}
      </>
    );
  }

  return (
    <section className="flowcheck-flows" aria-labelledby={headingId}>
      <h2 id={headingId}>Flows</h2>
      <p className="flowcheck-flows-intro">
        Custom flows are matched against pull request changes in this repository. Flows proposed for approval wait here until someone approves or dismisses them.
      </p>
      {notice && <p className="message" role="status">{notice}</p>}
      <div className="flowcheck-flows-body">
        {list}
        <div className="flowcheck-flows-detail">{detail}</div>
      </div>
    </section>
  );
}

interface FlowEditorProps {
  editor: Editor;
  onChange: (form: FlowForm) => void;
  onSave: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}

function FlowEditor({ editor, onChange, onSave, onCancel }: FlowEditorProps) {
  const { form, errors, saving } = editor;
  const headingId = useId();
  const titleId = fieldId("title");
  const descriptionId = fieldId("description");
  const goalId = fieldId("goal");
  const startingPointId = fieldId("startingPoint");
  const folderId = fieldId("folder");

  function describe(id: string, error: string | undefined): string | undefined {
    return error ? `${id}-error` : undefined;
  }

  return (
    <form className="flowcheck-flow-editor" onSubmit={onSave} noValidate aria-labelledby={headingId}>
      <h3 id={headingId}>{editor.journeyId ? "Edit flow" : "New flow"}</h3>

      <div className="flowcheck-field">
        <label htmlFor={titleId}>Title</label>
        <input
          id={titleId}
          type="text"
          value={form.title}
          disabled={saving}
          aria-invalid={errors.title ? true : undefined}
          aria-describedby={describe(titleId, errors.title)}
          onChange={(event) => onChange({ ...form, title: event.target.value })}
        />
        <p className="flowcheck-field-hint">{form.title.length} of {flowLimits.title}</p>
        {errors.title && <p className="flowcheck-field-error" id={describe(titleId, errors.title)}>{errors.title}</p>}
      </div>

      <div className="flowcheck-field">
        <label htmlFor={descriptionId}>Description</label>
        <textarea
          id={descriptionId}
          value={form.description}
          disabled={saving}
          aria-invalid={errors.description ? true : undefined}
          aria-describedby={describe(descriptionId, errors.description)}
          onChange={(event) => onChange({ ...form, description: event.target.value })}
        />
        <p className="flowcheck-field-hint">{form.description.length} of {flowLimits.description}</p>
        {errors.description && <p className="flowcheck-field-error" id={describe(descriptionId, errors.description)}>{errors.description}</p>}
      </div>

      <div className="flowcheck-field">
        <label htmlFor={goalId}>Goal</label>
        <textarea
          id={goalId}
          value={form.goal}
          disabled={saving}
          aria-invalid={errors.goal ? true : undefined}
          aria-describedby={describe(goalId, errors.goal)}
          onChange={(event) => onChange({ ...form, goal: event.target.value })}
        />
        <p className="flowcheck-field-hint">{form.goal.length} of {flowLimits.goal}</p>
        {errors.goal && <p className="flowcheck-field-error" id={describe(goalId, errors.goal)}>{errors.goal}</p>}
      </div>

      <div className="flowcheck-field">
        <label htmlFor={startingPointId}>Starting point (optional)</label>
        <input
          id={startingPointId}
          type="text"
          value={form.startingPoint}
          disabled={saving}
          aria-invalid={errors.startingPoint ? true : undefined}
          aria-describedby={describe(startingPointId, errors.startingPoint)}
          onChange={(event) => onChange({ ...form, startingPoint: event.target.value })}
        />
        {errors.startingPoint && <p className="flowcheck-field-error" id={describe(startingPointId, errors.startingPoint)}>{errors.startingPoint}</p>}
      </div>

      <div className="flowcheck-field">
        <label htmlFor={folderId}>Folder (optional)</label>
        <input
          id={folderId}
          type="text"
          value={form.folder}
          disabled={saving}
          maxLength={flowLimits.folder}
          aria-invalid={errors.folder ? true : undefined}
          aria-describedby={describe(folderId, errors.folder)}
          onChange={(event) => onChange({ ...form, folder: event.target.value })}
        />
        <p className="flowcheck-field-hint">Flows with the same folder name are grouped in the list.</p>
        {errors.folder && <p className="flowcheck-field-error" id={describe(folderId, errors.folder)}>{errors.folder}</p>}
      </div>

      <fieldset disabled={saving}>
        <legend>Steps</legend>
        {errors.steps && <p className="flowcheck-field-error">{errors.steps}</p>}
        <ol className="flowcheck-editor-steps">
          {form.steps.map((step, index) => {
            const actionId = fieldId(`step:${step.id}:action`);
            const checksId = fieldId(`step:${step.id}:checks`);
            const actionError = errors[`step:${step.id}:action`];
            const checksError = errors[`step:${step.id}:checks`];
            return (
              <li key={step.id} className="flowcheck-editor-step">
                <div className="flowcheck-editor-step-head">
                  <h4>Step {index + 1}</h4>
                  <div className="flowcheck-editor-step-actions">
                    <button
                      type="button"
                      className="button"
                      aria-label={`Move step ${index + 1} up`}
                      disabled={index === 0}
                      onClick={() => onChange(moveStep(form, step.id, -1))}
                    >
                      Up
                    </button>
                    <button
                      type="button"
                      className="button"
                      aria-label={`Move step ${index + 1} down`}
                      disabled={index === form.steps.length - 1}
                      onClick={() => onChange(moveStep(form, step.id, 1))}
                    >
                      Down
                    </button>
                    <button
                      type="button"
                      className="button"
                      aria-label={`Remove step ${index + 1}`}
                      disabled={form.steps.length === 1}
                      onClick={() => onChange(removeStep(form, step.id))}
                    >
                      Remove
                    </button>
                  </div>
                </div>
                <div className="flowcheck-field">
                  <label htmlFor={actionId}>Action</label>
                  <input
                    id={actionId}
                    type="text"
                    value={step.action}
                    aria-invalid={actionError ? true : undefined}
                    aria-describedby={describe(actionId, actionError)}
                    onChange={(event) => onChange(updateStep(form, step.id, { action: event.target.value }))}
                  />
                  {actionError && <p className="flowcheck-field-error" id={describe(actionId, actionError)}>{actionError}</p>}
                </div>
                <div className="flowcheck-field">
                  <label htmlFor={checksId}>Checks, one per line</label>
                  <textarea
                    id={checksId}
                    value={step.checks}
                    aria-invalid={checksError ? true : undefined}
                    aria-describedby={describe(checksId, checksError)}
                    onChange={(event) => onChange(updateStep(form, step.id, { checks: event.target.value }))}
                  />
                  {checksError && <p className="flowcheck-field-error" id={describe(checksId, checksError)}>{checksError}</p>}
                </div>
              </li>
            );
          })}
        </ol>
        <div>
          <button
            type="button"
            className="button"
            onClick={() => onChange(addStep(form))}
            disabled={form.steps.length >= flowLimits.steps}
          >
            Add step
          </button>
        </div>
      </fieldset>

      <div className="flowcheck-editor-actions">
        <button type="submit" className="button primary" disabled={saving}>
          {saving ? "Saving…" : "Save flow"}
        </button>
        <button type="button" className="button" onClick={onCancel} disabled={saving}>Cancel</button>
      </div>
      {editor.message && <p className="message error-message" role="alert">{editor.message}</p>}
    </form>
  );
}
