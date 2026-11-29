import { useCallback, useEffect, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { createRoot } from "react-dom/client";
import { errorMessage, githubUrl, request, safeGithubUrl, update } from "./api";
import type { CheckEvidence, Finding, History, Job, Provider, RepositorySettings, Review, Settings, Worker } from "./api";
import "./styles.css";

const dateFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const statusLabels: Record<string, string> = {
  queued: "Queued",
  running: "Reviewing",
  leased: "Reviewing",
  completed: "Completed",
  retry: "Retrying",
  failed: "Failed",
  superseded: "Superseded",
};

function jobStatus(job: Job): string {
  if (job.reviewId) return "Published";
  return statusLabels[job.status] ?? job.status;
}

function statusTone(job: Job): string {
  if (job.reviewId || job.status === "completed") return "success";
  if (job.status === "failed") return "error";
  if (job.status === "running" || job.status === "leased" || job.status === "retry") return "attention";
  return "neutral";
}

function WorkerStatus({ worker, connectionProblem }: { worker?: Worker; connectionProblem: boolean }) {
  const status = connectionProblem ? "Connection issue" : !worker ? "Connecting" : worker.demo ? "Demo mode" : !worker.configured ? "Setup needed" : worker.active ? "Connected" : "Offline";
  return (
    <div className="worker-card">
      <span className="worker-indicator" data-online={!connectionProblem && worker?.active === true} />
      <div>
        <strong>Review worker</strong>
          <span>{status}{worker?.configured && worker.mode ? ` · ${worker.mode} mode` : ""}</span>
      </div>
    </div>
  );
}

function GithubEvidenceLink({ title, url }: { title: string; url: string }) {
  const href = safeGithubUrl(url);
  return href ? <a href={href} target="_blank" rel="noreferrer">{title} <span aria-hidden="true">↗</span></a> : <span>{title}</span>;
}

function ReviewExtras({ review }: { review: Review }) {
  return (
    <>
      {!!review.unresolved?.length && (
        <section className="review-addon">
          <h4>Unresolved from earlier reviews</h4>
          <ul className="evidence-list">
            {review.unresolved.map((item) => (
              <li key={item.url}><GithubEvidenceLink title={item.title} url={item.url} /><code>{item.path}</code></li>
            ))}
          </ul>
        </section>
      )}
      {review.diagram && <details className="review-addon"><summary>Diagram source</summary><pre>{review.diagram}</pre></details>}
      {review.draftTests && <details className="review-addon"><summary>Draft tests</summary><pre>{review.draftTests}</pre></details>}
    </>
  );
}

interface MergeStatus {
  title?: string;
  author?: string | { login: string; avatarUrl?: string };
  state: string;
  draft: boolean;
  mergeable: boolean | null;
  mergeState: string;
  baseBranch: string;
  headBranch: string;
  headSha: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  approvals?: number;
  requiredApprovals?: number;
  reviewState?: "approved" | "changes_requested" | "review_required";
  checks: CheckEvidence[];
  checkedAt: number;
  demo?: boolean;
}

function MergeStatusPanel({ job, review, onStatus }: { job: Job; review?: Review; onStatus: (status?: MergeStatus) => void }) {
  const [status, setStatus] = useState<MergeStatus>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);

  useEffect(() => {
    if (job.status !== "completed") return;
    const controller = new AbortController();
    setLoading(true);
    request<MergeStatus>(`/api/merge-status/${encodeURIComponent(job.id)}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) { setStatus(result); onStatus(result); setError(""); } })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [job.id, job.status, refreshKey]);

  const checks = status?.checks ?? review?.checks ?? [];
  const failed = checks.filter((check) => check.conclusion === "failure" || check.conclusion === "cancelled" || check.conclusion === "timed_out");
  const waiting = checks.filter((check) => check.status !== "completed");
  const mergeLabel = status?.state === "closed" ? "Closed"
    : status?.draft ? "Draft pull request"
      : status?.mergeState === "dirty" ? "Merge conflict"
        : status?.mergeable === false ? "Not mergeable"
        : status?.mergeable === true ? "No merge conflict detected"
          : "Merge state unavailable";
  const mergeTone = status?.state === "closed" ? "neutral" : status?.draft || status?.mergeable === false ? "error" : status?.mergeable === true ? "success" : "neutral";
  const ciLabel = checks.length ? failed.length ? `${failed.length} failing` : waiting.length ? `${waiting.length} in progress` : "Passing" : "No check data";
  const approvalLabel = status?.reviewState === "approved" ? "Approved"
    : status?.reviewState === "changes_requested" ? "Changes requested"
      : status?.reviewState === "review_required" ? "Review required"
        : typeof status?.approvals === "number" ? `${status.approvals}${status.requiredApprovals ? ` / ${status.requiredApprovals}` : ""} approvals`
          : "Rules in GitHub";

  return (
    <section className="merge-status" aria-labelledby="merge-status-title">
      <div className="merge-status-header">
        <div><h4 id="merge-status-title">Readiness</h4></div>
        <div className="merge-status-actions">{status?.demo && <span className="badge">Demo fixture</span>}<button className="text-action" type="button" onClick={() => setRefreshKey((value) => value + 1)} disabled={loading}>{loading ? "Refreshing…" : "Refresh"}</button></div>
      </div>
      <div className="merge-status-grid" style={{ border: 0, borderRadius: 0, background: "transparent" }}>
        <div className="merge-gate" style={{ paddingLeft: 0, borderRight: 0 }}><span className="gate-label">Conflicts</span><span className="badge" data-tone={mergeTone}>{status ? mergeLabel : loading ? "Checking…" : "Unavailable"}</span><small>{status?.mergeState === "dirty" || status?.mergeable === false ? "Resolve in the branch" : "GitHub checks branch compatibility"}</small></div>
        <div className="merge-gate" style={{ borderRight: 0 }}><span className="gate-label">CI checks</span><span className="badge" data-tone={failed.length ? "error" : waiting.length ? "attention" : checks.length ? "success" : "neutral"}>{ciLabel}{checks.length ? ` · ${checks.length}` : ""}</span><small>{status ? "Checks on this PR revision" : "Captured review checks"}</small></div>
        <div className="merge-gate" style={{ borderRight: 0 }}><span className="gate-label">Approvals</span><span className="badge" data-tone={status?.reviewState === "approved" ? "success" : status?.reviewState === "changes_requested" ? "error" : "neutral"}>{approvalLabel}</span><small>Required approvals follow repo rules</small></div>
      </div>
      {error && <p className="merge-status-note" role="status">Live branch and approval data unavailable; checks are shown where available. <a href={githubUrl(job)} target="_blank" rel="noreferrer">Check GitHub</a>.</p>}
      {!status && !loading && !error && <p className="merge-status-note">Merge conflict and branch state are not available for this job.</p>}
      {!!checks.length && <ul className="merge-check-list">{checks.slice(0, 5).map((check) => <li key={`${check.name}:${check.url}`}><GithubEvidenceLink title={check.name} url={check.url} /><span className="badge" data-tone={check.conclusion === "success" ? "success" : check.conclusion === "failure" ? "error" : check.status !== "completed" ? "attention" : "neutral"}>{(check.conclusion ?? check.status).replaceAll("_", " ")}</span></li>)}</ul>}
      <p className="merge-status-footnote">GitHub determines whether conflicts, checks, and approvals block merging. <a href={githubUrl(job)} target="_blank" rel="noreferrer">View branch rules ↗</a></p>
    </section>
  );
}

function CodeTour({ job, onAsk, hidden, id, labelledBy }: { job: Job; onAsk: (question: string) => void; hidden: boolean; id: string; labelledBy: string }) {
  const [tour, setTour] = useState("");
  const [demo, setDemo] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function generate() {
    setLoading(true);
    setError("");
    try {
      const result = await update<{ tour: string; demo?: boolean }>(`/api/reviews/${encodeURIComponent(job.id)}/tour`, {});
      setTour(result.tour);
      setDemo(result.demo === true);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="tour-view" id={id} role="tabpanel" aria-labelledby={labelledBy} tabIndex={0} hidden={hidden}>
      <div className="feature-view-heading"><div><span className="eyebrow">GUIDED WALKTHROUGH</span><h3>Code tour</h3><p>Follow how this pull request changes the code and where the review found risk.</p></div><button className="button primary" type="button" onClick={() => void generate()} disabled={loading}>{loading ? "Building tour…" : tour ? "Regenerate tour" : "Generate code tour"}</button></div>
      {error && <p className="message error-message" role="alert">{error}</p>}
      {tour ? <>{demo && <span className="badge tour-demo-badge">Demo fixture</span>}<div className="tour-content">{tour}</div></> : <div className="feature-empty"><strong>Tour the change with repository context</strong><p>The worker builds a file-by-file walkthrough from the PR diff, findings, and surrounding source using your configured review provider. Code stays out of Convex.</p><button className="button secondary" type="button" onClick={() => onAsk("Walk me through this pull request file by file.")}>Ask in PR chat instead</button></div>}
    </section>
  );
}

function PRChat({ job, review, findings, findingIndex, initialPrompt, hidden, id, labelledBy }: { job: Job; review: Review; findings: Finding[]; findingIndex?: number; initialPrompt?: string; hidden: boolean; id: string; labelledBy: string }) {
  const [messages, setMessages] = useState<Array<{ role: "user" | "assistant"; content: string; demo?: boolean }>>([]);
  const [question, setQuestion] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => { if (initialPrompt) setQuestion(initialPrompt); }, [initialPrompt]);

  async function send(value = question) {
    const prompt = value.trim();
    if (!prompt || sending) return;
    const previous = messages;
    setQuestion("");
    setError("");
    setMessages([...previous, { role: "user", content: prompt }]);
    setSending(true);
    try {
      const result = await update<{ answer: string; demo?: boolean }>(`/api/reviews/${encodeURIComponent(job.id)}/chat`, {
        question: prompt,
        history: previous.slice(-8).map(({ role, content }) => ({ role, content })),
        findingIndex,
      });
      setMessages((items) => [...items, { role: "assistant", content: result.answer, demo: result.demo }]);
    } catch (reason) {
      setError(errorMessage(reason));
      setMessages((items) => items.filter((item, index) => index !== items.length - 1));
      setQuestion(prompt);
    } finally {
      setSending(false);
    }
  }

  const prompts = findingIndex === undefined
    ? ["Walk me through this PR", "What should I fix first?", "What did the checks miss?"]
    : ["Why is this a bug?", "Show me the safest fix", "What tests should cover it?"];

  return (
    <section className="chat-view" id={id} role="tabpanel" aria-labelledby={labelledBy} tabIndex={0} hidden={hidden}>
      <div className="feature-view-heading"><div><span className="eyebrow">REVIEW CONTEXT · {job.owner}/{job.repo}#{job.number}</span><h3>Chat with this PR</h3><p>Ask about the diff, review findings, or surrounding code. Requests use your configured review provider; source code never goes through Convex.</p></div><span className="badge">{findingIndex === undefined ? "Full PR" : "Finding context"}</span></div>
      {findingIndex !== undefined && findings[findingIndex] && <div className="chat-context"><strong>{findings[findingIndex].title}</strong><code>{findings[findingIndex].path}:{findings[findingIndex].line}</code></div>}
      <div className="chat-transcript" aria-live="polite">
        {!messages.length && <div className="chat-welcome"><span className="select-state-mark" aria-hidden="true">AI</span><strong>Ask a question about this change</strong><p>Answers use this PR’s diff, review, and repository context.</p></div>}
        {messages.map((message, index) => <article className={`chat-message ${message.role}`} key={`${message.role}-${index}`}><span>{message.role === "user" ? "You" : "Review agent"}{message.demo ? " · demo fixture" : ""}</span><p>{message.content}</p></article>)}
        {sending && <div className="chat-message assistant"><span>Review agent</span><p className="subtle">Reading the PR context…</p></div>}
      </div>
      {error && <p className="message error-message" role="alert">{error}</p>}
      {!messages.length && <div className="chat-prompts">{prompts.map((prompt) => <button type="button" className="button secondary" key={prompt} onClick={() => void send(prompt)} disabled={sending}>{prompt}</button>)}</div>}
      <form className="chat-composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <label className="sr-only" htmlFor={`pr-chat-${job.id}`}>Ask about this pull request</label>
        <textarea id={`pr-chat-${job.id}`} rows={3} maxLength={1500} value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="Ask about this pull request…" />
        <button className="button primary" type="submit" disabled={!question.trim() || sending}>{sending ? "Sending…" : "Ask"}</button>
      </form>
    </section>
  );
}

function ReviewDetail({ job, refresh }: { job: Job; refresh: () => Promise<void> }) {
  const [review, setReview] = useState<Review>();
  const [mergeStatus, setMergeStatus] = useState<MergeStatus>();
  const [loading, setLoading] = useState(job.status === "completed");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const [activeTab, setActiveTab] = useState<"review" | "tour" | "chat">("review");
  const [focusedFinding, setFocusedFinding] = useState<number>();
  const [chatPrompt, setChatPrompt] = useState("");
  const [reviewLoadAttempt, setReviewLoadAttempt] = useState(0);

  useEffect(() => {
    setReview(undefined);
    setLoading(job.status === "completed");
    setError("");
    if (job.status !== "completed") return;
    const controller = new AbortController();
    request<Review>(`/api/reviews/${encodeURIComponent(job.id)}`, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setReview(result);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [job.id, job.status, reviewLoadAttempt]);

  async function act(action: "publish" | "rerun") {
    setPending(true);
    setError("");
    setNotice("");
    try {
      await update(`/api/${action}`, { id: job.id });
      setNotice(action === "publish" ? "Review published." : "Review queued.");
      await refresh();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending(false);
    }
  }

  const allFindings = review ? [...review.findings, ...(review.outsideDiff ?? [])] : [];
  const verdicts: Record<string, string> = { clean: "No issues found", findings: "Findings to review", incomplete: "Incomplete review" };
  const tabs = ["review", "tour", "chat"] as const;

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const current = tabs.indexOf(activeTab);
    const next = tabs[(current + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
    setActiveTab(next);
    window.requestAnimationFrame(() => document.getElementById(`${next}-tab-${job.id}`)?.focus());
  }

  async function copyFixPrompt(findings: Finding[]) {
    const context = `Repository: ${job.owner}/${job.repo} · PR #${job.number} · Revision ${job.head}`;
    const checks = findings.map((finding) => [
      `${finding.path}:${finding.line} — ${finding.title}`,
      finding.detail,
      finding.suggestion ? `Suggested change:\n${finding.suggestion}` : "",
    ].filter(Boolean).join("\n"));
    const prompt = [
      "Verify the review findings against the current code, fix confirmed issues, and run the relevant tests.",
      context,
      ...checks,
    ].join("\n\n");
    setError("");
    setNotice("");
    try {
      if (!navigator.clipboard) throw new Error("Clipboard access requires localhost or HTTPS.");
      await navigator.clipboard.writeText(prompt);
      setNotice(findings.length === 1 ? "Fix prompt copied." : "Fix prompts copied.");
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  return (
    <div className="review-detail">
      <div className="detail-header">
        <div>
          <span className="eyebrow">PULL REQUEST REVIEW</span>
          <h2 className="pr-title">{mergeStatus?.title ?? job.title ?? `${job.owner}/${job.repo}`}</h2>
          <p className="pr-repository">{job.owner}/{job.repo} <span>#{job.number}</span>{mergeStatus?.author && <> · by {typeof mergeStatus.author === "string" ? mergeStatus.author : mergeStatus.author.login}</>}</p>
          <p className="branch-meta">
            <code>{mergeStatus?.baseBranch ?? "base"}</code><span aria-hidden="true">←</span><code>{mergeStatus?.headBranch ?? job.head.slice(0, 7)}</code>
            {mergeStatus && <span className="diff-stat">{mergeStatus.changedFiles} files · <span className="diff-additions">+{mergeStatus.additions}</span> <span className="diff-deletions">−{mergeStatus.deletions}</span></span>}
            {!mergeStatus && <time dateTime={new Date(job.createdAt).toISOString()}>{dateFormat.format(job.createdAt)}</time>}
          </p>
          {job.errorCode && <p className="message error-message" role="alert">Review could not complete · {job.errorCode.replaceAll("_", " ")}</p>}
        </div>
        <div className="detail-actions">
          <a className="button primary" href={githubUrl(job)} target="_blank" rel="noreferrer">Open PR <span aria-hidden="true">↗</span></a>
          {["completed", "failed", "superseded"].includes(job.status) && (
            <button className="button secondary" type="button" onClick={() => void act("rerun")} disabled={pending}>{pending ? "Queuing…" : "Rerun review"}</button>
          )}
          {job.status === "completed" && !job.reviewId && (job.findingCount ?? 0) > 0 && review && (
            <button className="button secondary" type="button" onClick={() => void act("publish")} disabled={pending}>{pending ? "Publishing…" : "Publish review"}</button>
          )}
        </div>
      </div>
      {loading && <div className="review-loading" role="status"><span className="loading-pulse" /><span>Loading review details…</span></div>}
      {error && <p className="message error-message" role="alert">{error}</p>}
      {notice && <p className="message success-message" role="status">{notice}</p>}
      {!loading && !review && job.status === "completed" && <div className="feature-empty"><strong>Review details could not be loaded</strong><p>Try loading this review again. The job history and merge status are still available above.</p><button className="button secondary" type="button" onClick={() => setReviewLoadAttempt((attempt) => attempt + 1)}>Retry loading review</button></div>}
      <MergeStatusPanel job={job} review={review} onStatus={setMergeStatus} />
      {review && (
        <>
          <div className="review-tabs" role="tablist" aria-label="Pull request review views">
            <button id={`review-tab-${job.id}`} type="button" role="tab" tabIndex={activeTab === "review" ? 0 : -1} aria-selected={activeTab === "review"} aria-controls={`review-panel-${job.id}`} onKeyDown={navigateTabs} onClick={() => setActiveTab("review")}>Review <span>{allFindings.length}</span></button>
            <button id={`tour-tab-${job.id}`} type="button" role="tab" tabIndex={activeTab === "tour" ? 0 : -1} aria-selected={activeTab === "tour"} aria-controls={`tour-panel-${job.id}`} onKeyDown={navigateTabs} onClick={() => setActiveTab("tour")}>Code tour</button>
            <button id={`chat-tab-${job.id}`} type="button" role="tab" tabIndex={activeTab === "chat" ? 0 : -1} aria-selected={activeTab === "chat"} aria-controls={`chat-panel-${job.id}`} onKeyDown={navigateTabs} onClick={() => setActiveTab("chat")}>Chat</button>
          </div>
          <section className="review-tab-panel" id={`review-panel-${job.id}`} role="tabpanel" aria-labelledby={`review-tab-${job.id}`} tabIndex={0} hidden={activeTab !== "review"}>
            <div className="review-evidence">
              {review.verdict && <span className="badge" data-tone={review.verdict === "clean" ? "success" : "attention"}>{verdicts[review.verdict] ?? review.verdict}</span>}
              {review.filesReviewed !== undefined && <span>{review.filesReviewed} {review.filesReviewed === 1 ? "file" : "files"} reviewed</span>}
            </div>
            <div className="review-summary-head">
              <div><span className="eyebrow">PR SUMMARY</span>{review.summary && <p className="review-summary">{review.summary}</p>}</div>
              {review.confidence !== undefined && <div className="confidence-panel"><span>Confidence score</span><strong>{review.confidence}<small>/5</small></strong><span>{review.verdict === "clean" ? "No actionable findings" : review.verdict === "findings" ? "Review findings before merge" : "Coverage incomplete"}</span></div>}
            </div>
            <div className="findings-heading"><div><h3>Findings</h3><p>{allFindings.length ? `${allFindings.length} item${allFindings.length === 1 ? "" : "s"} need attention` : "No actionable issues found"}</p></div>{allFindings.length > 1 && <button className="button secondary" type="button" onClick={() => void copyFixPrompt(allFindings)}>Copy all fix prompts</button>}</div>
            {allFindings.length === 0 && <div className="clean-review-state"><strong>Nothing to fix from this review</strong><p>The reviewer checked {review.filesReviewed ?? 0} files and found no actionable regressions.</p></div>}
            <ul className="findings">
              {allFindings.map((finding, index) => (
                <li className="finding-card" key={`${finding.path}:${finding.line}:${index}`} data-severity={finding.severity}>
                  <div className="finding-title">
                    <span className="badge" data-tone={finding.severity === "high" || finding.severity === "critical" ? "error" : "attention"}>{finding.severity}</span>
                    {index >= review.findings.length && <span className="badge">Outside diff</span>}
                    <strong>{finding.title}</strong>
                  </div>
                  <code className="finding-location">{finding.path}:{finding.line}</code>
                  <p>{finding.detail}</p>
                  {finding.suggestion && <pre>{finding.suggestion}</pre>}
                  <div className="finding-actions"><button className="button secondary finding-ask" type="button" onClick={() => { setChatPrompt(""); setFocusedFinding(index); setActiveTab("chat"); }}>Ask in PR chat</button><button className="text-action" type="button" onClick={() => void copyFixPrompt([finding])}>Copy fix prompt</button></div>
                </li>
              ))}
            </ul>
            <ReviewExtras review={review} />
          </section>
          <CodeTour job={job} hidden={activeTab !== "tour"} onAsk={(prompt) => { setChatPrompt(prompt); setFocusedFinding(undefined); setActiveTab("chat"); }} id={`tour-panel-${job.id}`} labelledBy={`tour-tab-${job.id}`} />
          <PRChat job={job} review={review} findings={allFindings} findingIndex={focusedFinding} initialPrompt={chatPrompt} hidden={activeTab !== "chat"} id={`chat-panel-${job.id}`} labelledBy={`chat-tab-${job.id}`} />
        </>
      )}
    </div>
  );
}

function ReviewTable({ jobs, refresh }: { jobs: Job[]; refresh: () => Promise<void> }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "attention" | "active" | "clean">("all");
  const [selectedId, setSelectedId] = useState<string>();
  const attention = jobs.filter((job) => job.status === "failed" || (job.status === "completed" && (job.findingCount ?? 0) > 0)).length;
  const active = jobs.filter((job) => ["queued", "running", "leased", "retry"].includes(job.status)).length;
  const clean = jobs.filter((job) => job.status === "completed" && (job.findingCount ?? 0) === 0).length;
  const matching = jobs.filter((job) => {
    const searchable = `${job.owner}/${job.repo} #${job.number} ${job.head}`.toLowerCase();
    const matchesFilter = filter === "all" ||
      (filter === "attention" && (job.status === "failed" || (job.status === "completed" && (job.findingCount ?? 0) > 0))) ||
      (filter === "active" && ["queued", "running", "leased", "retry"].includes(job.status)) ||
      (filter === "clean" && job.status === "completed" && (job.findingCount ?? 0) === 0);
    return searchable.includes(query.trim().toLowerCase()) && matchesFilter;
  });

  useEffect(() => {
    if (matching.length && !matching.some((job) => job.id === selectedId)) {
      setSelectedId(matching.find((job) => job.status === "completed")?.id ?? matching[0].id);
    }
  }, [matching, selectedId]);

  const selected = matching.find((job) => job.id === selectedId);
  const filters = [
    { id: "all" as const, label: "All", count: jobs.length },
    { id: "attention" as const, label: "Needs attention", count: attention },
    { id: "active" as const, label: "In progress", count: active },
    { id: "clean" as const, label: "Clean", count: clean },
  ];

  return (
    <section className="review-board card" aria-label="Pull request inbox">
      <aside className="inbox-column" aria-labelledby="inbox-title">
        <div className="inbox-heading">
          <div><span className="eyebrow">REVIEW QUEUE</span><h2 id="inbox-title">Pull requests</h2><p>{matching.length} of {jobs.length} reviews</p></div>
        </div>
        <label className="inbox-search">
          <span aria-hidden="true" className="search-icon" />
          <span className="sr-only">Search reviews</span>
          <input type="search" value={query} placeholder="Search repo or PR" onChange={(event) => setQuery(event.target.value)} />
        </label>
        <div className="inbox-filters" aria-label="Filter pull requests">
          {filters.map((item) => <button key={item.id} type="button" aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>{item.label}<span>{item.count}</span></button>)}
        </div>
        <div className="inbox-list" role="list" aria-label="Pull request reviews">
          {matching.map((job) => {
            const isSelected = selectedId === job.id;
            const details = job as Job & { title?: string; author?: string; changedFiles?: number; baseBranch?: string };
            return <article className="inbox-row" data-selected={isSelected} key={job.id} role="listitem">
              <button className="inbox-row-main" type="button" aria-pressed={isSelected} onClick={() => setSelectedId(job.id)}>
                <span className="inbox-row-top"><strong>{job.owner}/{job.repo}</strong><span className="inbox-pr-number">#{job.number}</span></span>
                {details.title && <span style={{ overflow: "hidden", color: "#46564a", fontSize: 11, lineHeight: 1.35, textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{details.title}</span>}
                <span className="inbox-row-meta"><code>{job.head.slice(0, 7)}</code><time dateTime={new Date(job.createdAt).toISOString()}>{dateFormat.format(job.createdAt)}</time></span>
                <span className="inbox-row-bottom"><span className="inbox-status" data-tone={statusTone(job)}><span className="badge-dot" />{jobStatus(job)}</span><span className="inbox-findings">{job.findingCount === undefined ? "Review pending" : job.findingCount ? `${job.findingCount} findings` : "Clean review"}</span></span>
                {(details.author || details.changedFiles !== undefined) && <span style={{ color: "#879188", fontSize: 9 }}>{details.author}{details.author && details.changedFiles !== undefined ? " · " : ""}{details.changedFiles !== undefined ? `${details.changedFiles} files` : ""}</span>}
              </button>
              <a className="inbox-open-github" href={githubUrl(job)} target="_blank" rel="noreferrer" aria-label={`Open ${job.owner}/${job.repo} pull request ${job.number} on GitHub`}>↗</a>
            </article>;
          })}
          {!matching.length && <div className="inbox-empty"><strong>{jobs.length ? "No matching pull requests" : "No reviews yet"}</strong><p>{jobs.length ? "Clear the search or choose another filter." : "Reviews will appear here after the worker receives a pull request."}</p></div>}
        </div>
      </aside>
      <div className="review-pane" role="region" aria-label="Selected pull request">
        {selected ? <ReviewDetail key={selected.id} job={selected} refresh={refresh} /> : <div className="review-select-state"><span className="select-state-mark" aria-hidden="true">PR</span><h3>Select a pull request</h3><p>Choose a review from the queue to see merge status, findings, the code tour, and chat.</p></div>}
      </div>
    </section>
  );
}

function RepositoryForm({ repository, providers, onSaved }: { repository: RepositorySettings; providers: Provider[]; onSaved: () => void }) {
  const [provider, setProvider] = useState(repository.provider ?? "");
  const [mode, setMode] = useState<RepositorySettings["mode"]>(repository.mode);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setMessage("");
    try {
      await update("/api/settings", {
        owner: repository.owner,
        repo: repository.repo,
        provider: provider || null,
        mode: mode || null,
      }, "PATCH");
      setFailed(false);
      setMessage("Settings saved.");
      onSaved();
    } catch (reason) {
      setFailed(true);
      setMessage(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="repo-settings" onSubmit={(event) => void save(event)}>
      <h3>{repository.owner}/{repository.repo}</h3>
      <label>Model provider
        <select value={provider} onChange={(event) => setProvider(event.target.value)}>
          <option value="">Worker default</option>
          {providers.map((item) => <option key={item.id} value={item.id} disabled={!item.available}>{item.label}{item.available ? "" : " (unavailable)"}</option>)}
        </select>
      </label>
      <label>Publication mode
        <select value={mode ?? ""} onChange={(event) => setMode(event.target.value ? event.target.value as RepositorySettings["mode"] : undefined)}>
          <option value="">Worker default</option>
          <option value="preview">Preview</option>
          <option value="automatic">Automatic</option>
        </select>
      </label>
      <button className="button primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Save settings"}</button>
      {message && <p className={failed ? "message error-message" : "message success-message"} role={failed ? "alert" : "status"}>{message}</p>}
    </form>
  );
}

function KnowledgeForm({ repository }: { repository: RepositorySettings }) {
  const [content, setContent] = useState<string>();
  const [overview, setOverview] = useState<string>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ owner: repository.owner, repo: repository.repo });
    request<{ content: string; overview?: string }>(`/api/knowledge?${params}`, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) {
          setContent(result.content);
          setOverview(result.overview);
        }
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      });
    return () => controller.abort();
  }, [repository.owner, repository.repo]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await update("/api/knowledge", { owner: repository.owner, repo: repository.repo, content }, "PUT");
      setNotice("Knowledge base saved.");
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="knowledge-form" onSubmit={(event) => void save(event)}>
      {error && <p className="message error-message" role="alert">{error}</p>}
      {notice && <p className="message success-message" role="status">{notice}</p>}
      {overview && <details className="review-addon"><summary>Generated repository overview</summary><pre>{overview}</pre></details>}
      {content === undefined ? !error && <p className="subtle" role="status">Loading knowledge base…</p> : (
        <>
          <label>Repository context (Markdown)
            <textarea rows={7} maxLength={30_000} value={content} onChange={(event) => setContent(event.target.value)} />
          </label>
          <button type="submit" className="button secondary" disabled={saving}>{saving ? "Saving…" : "Save context"}</button>
        </>
      )}
    </form>
  );
}

function RepositorySection({ repository, providers, onSaved }: { repository: RepositorySettings; providers: Provider[]; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="repository-section">
      <RepositoryForm repository={repository} providers={providers} onSaved={onSaved} />
      <button type="button" className="button secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Close knowledge base" : "Edit knowledge base"}
      </button>
      {open && <KnowledgeForm repository={repository} />}
    </div>
  );
}

function WorkerSettings({ worker, refresh }: { worker?: Worker; refresh: () => Promise<void> }) {
  const [settings, setSettings] = useState<Settings>();
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    request<Settings>("/api/settings", { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setSettings(value);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      });
    return () => controller.abort();
  }, []);

  return (
    <div className="settings-grid">
      <section className="card settings-section">
        <h2>Worker</h2>
        <dl className="settings-pairs">
          <div><dt>Connection</dt><dd>{worker?.active ? "Online" : "Offline"}</dd></div>
          <div><dt>Default provider</dt><dd>{settings?.providers.find((provider) => provider.id === worker?.provider)?.label ?? worker?.provider ?? "—"}</dd></div>
          <div><dt>Default publication</dt><dd>{worker?.mode ?? "—"}</dd></div>
        </dl>
      </section>
      <section className="card settings-section">
        <h2>Repository settings</h2>
        <p className="subtle">Choose how each repository runs and publishes reviews.</p>
        {error && <p className="message error-message" role="alert">{error}</p>}
        {!settings && !error && <p className="subtle" role="status">Loading settings…</p>}
        {settings?.repositories.length === 0 && <p className="subtle">Repositories appear here after their first review job.</p>}
        {settings?.repositories.map((repository) => (
          <RepositorySection key={`${repository.owner}/${repository.repo}`} repository={repository} providers={settings.providers} onSaved={() => void refresh()} />
        ))}
      </section>
    </div>
  );
}

function App() {
  const [page, setPage] = useState<"reviews" | "settings">("reviews");
  const [history, setHistory] = useState<History>();
  const [error, setError] = useState("");
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await request<History>("/api/history", { signal });
      if (!signal?.aborted) {
        setHistory(result);
        setError("");
      }
    } catch (reason) {
      if (!signal?.aborted) setError(errorMessage(reason));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const interval = window.setInterval(() => void refresh(controller.signal), 5000);
    return () => {
      controller.abort();
      window.clearInterval(interval);
    };
  }, [refresh]);

  const jobs = history?.jobs ?? [];

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main">Skip to content</a>
      <aside className="side-nav">
        <div className="brand">
          <span aria-hidden="true" className="brand-mark"><span /><span /><span /></span>
          <div>Open Greptile <small>PR review</small></div>
        </div>
        <nav className="side-nav-links" aria-label="Dashboard">
          <button type="button" aria-current={page === "reviews" ? "page" : undefined} onClick={() => setPage("reviews")}>Reviews</button>
          <button type="button" aria-current={page === "settings" ? "page" : undefined} onClick={() => setPage("settings")}>Settings</button>
        </nav>
        <div className="side-nav-footer"><WorkerStatus worker={history?.worker} connectionProblem={Boolean(error)} /><span className="privacy-note">Review data stays with this instance.</span></div>
      </aside>
      <main className="workspace" id="main">
        <header className="workspace-header">
          <div>
            <span className="eyebrow">OPEN GREPTILE <span aria-hidden="true">/</span> {page === "reviews" ? "REVIEWS" : "SETTINGS"}</span>
            <h1>{page === "reviews" ? "Review inbox" : "Settings"}</h1>
            <p>{page === "reviews" ? "Triage pull requests, inspect review findings, and decide what to fix." : "Manage review providers and publication settings."}</p>
          </div>
          {page === "reviews" && <div className="workspace-actions"><button className="button secondary refresh" type="button" onClick={() => void refresh()} aria-label="Refresh reviews">Refresh</button></div>}
        </header>
        {error && <p className="message error-message" role="alert">{error}</p>}
        {page === "reviews" ? (
          history ? <ReviewTable jobs={jobs} refresh={refresh} /> : !error && <p className="subtle" role="status">Loading review history…</p>
        ) : <WorkerSettings worker={history?.worker} refresh={refresh} />}
      </main>
    </div>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing dashboard root");
createRoot(root).render(<App />);
