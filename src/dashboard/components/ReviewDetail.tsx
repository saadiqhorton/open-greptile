import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { errorMessage, githubUrl, request, update } from "../api";
import type { Finding, FindingState, Job, MemoryFinding, Review, ReviewDiff, ReviewDiffFile } from "../api";
import { dateFormat } from "../format";
import { snippetRows, languageForPath } from "../diff";
import { useHotkeys } from "../hotkeys";
import type { ReviewTab } from "../location";
import type { FlowSelection } from "../flow-viewer-state";
import { CodeTour } from "./CodeTour";
import { DiffViewer } from "./DiffViewer";
import { FindingCard } from "./FindingCard";
import { MergeStatusPanel } from "./MergeStatusPanel";
import type { MergeStatus } from "./MergeStatusPanel";
import { PRChat } from "./PRChat";
import type { ContextQuote } from "./PRChat";
import { Markdown } from "./Markdown";
import { ReviewExtras } from "./ReviewExtras";
import { ReviewOverview } from "./ReviewOverview";
import { LiveReviewPanel } from "./LiveReviewPanel";
import { FlowcheckPanel } from "./FlowcheckPanel";

const noDiffFiles: ReviewDiffFile[] = [];
const reviewTabs = [
  ["overview", "PR overview"],
  ["review", "Findings"],
  ["diff", "Code"],
  ["tour", "Tour"],
  ["chat", "Chat"],
  ["flowcheck", "Flowcheck"],
] as const;

export function ReviewDetail({ job, refresh, tab: activeTab, onTabChange: setActiveTab, file, line, flowSelection, onFlowSelectionChange, onOpenFinding }: {
  job: Job;
  refresh: () => Promise<void>;
  tab: ReviewTab;
  onTabChange: (tab: ReviewTab) => void;
  /** The file and line the URL deep-links to on the diff tab. */
  file?: string;
  line?: number;
  flowSelection?: FlowSelection;
  onFlowSelectionChange?: (selection: FlowSelection) => void;
  onOpenFinding: (review: string, file: string, line?: number) => void;
}) {
  const [review, setReview] = useState<Review>();
  const [diff, setDiff] = useState<ReviewDiff>();
  const [diffError, setDiffError] = useState("");
  const [mergeStatus, setMergeStatus] = useState<MergeStatus | null>();
  const [loading, setLoading] = useState(job.status === "completed");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const [focusedFinding, setFocusedFinding] = useState<number>();
  const [chatPrompt, setChatPrompt] = useState("");
  const [reviewLoadAttempt, setReviewLoadAttempt] = useState(0);
  /** Finding states by `path:title` lowercased, from the worker's reconciled history. */
  const [memoryStates, setMemoryStates] = useState<Partial<Record<string, FindingState>>>({});
  /** Select-context mode: clicks on findings and file headers, and text selections, become chat context. */
  const [selecting, setSelecting] = useState(false);
  const [contextQuotes, setContextQuotes] = useState<ContextQuote[]>([]);
  function addContext(quote: ContextQuote) {
    const text = quote.text.trim().slice(0, 2000);
    if (!text) return;
    setContextQuotes((current) => (current.some((entry) => entry.label === quote.label && entry.text === text) ? current : [...current, { label: quote.label, text }]));
  }
  function captureContext(event: MouseEvent<HTMLDivElement>) {
    const target = event.target as Element;
    const head = target.closest(".diff-file-head");
    const card = target.closest(".finding-card");
    if (!head && !card) return;
    // Buttons and links inside a finding keep working, so only the card body and file headers are captured.
    if (!head && target.closest("button, a, input, textarea")) return;
    event.preventDefault();
    event.stopPropagation();
    if (head) addContext({ label: `File ${head.textContent?.trim() ?? ""}`, text: head.textContent ?? "" });
    else addContext({ label: card?.querySelector("strong")?.textContent?.trim() || "Review finding", text: card?.querySelector(".finding-body")?.textContent ?? "" });
  }
  function captureSelection() {
    const selected = window.getSelection();
    const text = selected?.toString() ?? "";
    if (!text.trim()) return;
    addContext({ label: "Selected text", text });
    selected?.removeAllRanges();
  }
  const diffRequested = useRef<string | undefined>(undefined);

  useEffect(() => {
    setReview(undefined);
    setDiff(undefined);
    setDiffError("");
    diffRequested.current = undefined;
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

  // The diff is only fetched by the tabs that show code, and only once per job.
  const needsDiff = Boolean(review) || activeTab === "diff" || activeTab === "tour";
  useEffect(() => {
    if (!needsDiff || diff || diffRequested.current === job.id) return;
    diffRequested.current = job.id;
    setDiffError("");
    const controller = new AbortController();
    request<ReviewDiff>(`/api/reviews/${encodeURIComponent(job.id)}/files`, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setDiff(result);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setDiffError(errorMessage(reason));
      });
    return () => {
      controller.abort();
      // Leaving the code tabs before the response arrives aborts the request; forget it so a
      // later visit fetches again instead of waiting on a request that will never resolve.
      if (diffRequested.current === job.id) diffRequested.current = undefined;
    };
  }, [needsDiff, diff, job.id]);

  // Finding states come from the worker's reconciled history. The gate is on findings rather than unresolved
  // threads because a review whose threads are all resolved is exactly when `Addressed` matters, and the worker
  // only fills `findingStates` while it is reconciling threads: with nothing unresolved it leaves the map empty,
  // so the memory list is the only source of the state. A review with no findings has nothing to label and makes
  // no request; a failed request leaves the cards as they were.
  const findingCount = (review?.findings.length ?? 0) + (review?.outsideDiff?.length ?? 0);
  useEffect(() => {
    if (!findingCount) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ owner: job.owner, repo: job.repo });
    request<{ findings?: MemoryFinding[] }>(`/api/memory?${params}`, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        // The list covers the whole repository and arrives newest first. A row belongs to this pull
        // request when its discussion URL names it, or when it is one of this run's `pending:` rows.
        // The newest row of this pull request wins, so a re-flagged finding shows the state the
        // latest review gave it; a row from another pull request is only a fallback, because an
        // unrelated `open` must not relabel a finding this one resolved.
        const own = new RegExp(`/pull/${job.number}(?:[/?#]|$)|^pending:[^#]*#${job.number}:`, 'i');
        const next: Partial<Record<string, FindingState>> = {};
        const fallback: Partial<Record<string, FindingState>> = {};
        for (const finding of result.findings ?? []) {
          const key = `${finding.path}:${finding.title}`.toLowerCase();
          const target = own.test(finding.url) ? next : fallback;
          if (target[key] === undefined) target[key] = finding.state;
        }
        for (const [key, state] of Object.entries(fallback)) next[key] ??= state;
        setMemoryStates(next);
      })
      // The state is an annotation, never a gate: an unavailable memory route leaves the cards unlabelled.
      .catch(() => undefined);
    return () => controller.abort();
  }, [findingCount, job.owner, job.repo, job.number]);

  // A finding's state is keyed by `path:title` lowercased, the same key the worker uses in `findingStates`.
  // The review's own map is scoped to this pull request, so it wins over the repository-wide memory list.
  function stateFor(finding: Finding) {
    const key = `${finding.path}:${finding.title}`.toLowerCase();
    return review?.findingStates?.[key] ?? memoryStates[key];
  }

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
  const inlineCount = review?.findings.length ?? 0;
  const verdicts: Record<string, string> = { clean: "No issues found", findings: "Findings to review", incomplete: "Incomplete review" };
  const baseTabs: ReadonlyArray<readonly [ReviewTab, string]> = review ? reviewTabs : [reviewTabs[0], reviewTabs[5]];
  const tabs: ReadonlyArray<readonly [ReviewTab, string]> = job.status === "running"
    ? [...baseTabs, ["live", "Live"] as const]
    : baseTabs;
  const visibleTab: ReviewTab = tabs.some(([tab]) => tab === activeTab) ? activeTab : tabs[0][0];

  function stepTab(direction: number) {
    if (tabs.length < 2) return;
    const current = tabs.findIndex(([tab]) => tab === visibleTab);
    const [next] = tabs[(current + direction + tabs.length) % tabs.length];
    setActiveTab(next);
    window.requestAnimationFrame(() => document.getElementById(`${next}-tab-${job.id}`)?.focus());
  }

  function navigateTabs(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    stepTab(event.key === "ArrowRight" ? 1 : -1);
  }

  function openFinding(file: string, line?: number) {
    onOpenFinding(job.id, file, line);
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

  // Shortcuts act on the card that has focus; with none focused, on the tab or the chat context already chosen.
  const activeCard = useRef<number>(undefined);
  const cardContext = (index: number) => {
    setFocusedFinding(index);
    setChatPrompt("");
  };
  // Focus entering or leaving a finding card, in the list or anchored in the diff, says which card the keys act on.
  const setCardActive = (index: number, active: boolean) => {
    if (active) activeCard.current = index;
    else if (activeCard.current === index) activeCard.current = undefined;
  };

  useHotkeys((key) => {
    if (key === "h" || key === "l") {
      if (tabs.length < 2) return false;
      stepTab(key === "l" ? 1 : -1);
      return true;
    }
    if (key === "Escape" && selecting) {
      setSelecting(false);
      return true;
    }
    if (!review) return;
    if (key === "shift+c") {
      if (activeCard.current !== undefined && allFindings[activeCard.current]) cardContext(activeCard.current);
      setActiveTab("chat");
      return true;
    }
    if (key === "shift+s" || key === "f") {
      const finding = activeCard.current === undefined ? undefined : allFindings[activeCard.current];
      if (!finding) return;
      if (key === "f") void copyFixPrompt([finding]);
      else if (focusedFinding === activeCard.current) { setFocusedFinding(undefined); setNotice("Chat context cleared."); }
      else { cardContext(activeCard.current!); setNotice(`Chat context: ${finding.title}`); }
      return true;
    }
  });

  return (
    <div className="review-detail" onClickCapture={selecting ? captureContext : undefined} onMouseUp={selecting ? captureSelection : undefined}>
      <div className="detail-header">
        <div>
          <p className="pr-repository"><span>{job.owner}/{job.repo}</span><span>#{job.number}</span>{mergeStatus?.author && <span>by {typeof mergeStatus.author === "string" ? mergeStatus.author : mergeStatus.author.login}</span>}{!mergeStatus && job.author && <span>by {job.author}</span>}</p>
          <h2 className="pr-title">{mergeStatus?.title ?? job.title ?? `${job.owner}/${job.repo}`}</h2>
          <p className="branch-meta">
            <code>{mergeStatus?.baseBranch ?? job.baseBranch ?? "base"}</code><span aria-hidden="true">←</span><code>{mergeStatus?.headBranch ?? job.head.slice(0, 7)}</code>
            {mergeStatus && <span className="diff-stat">{mergeStatus.changedFiles} files <span className="diff-additions">+{mergeStatus.additions}</span> <span className="diff-deletions">−{mergeStatus.deletions}</span></span>}
            {!mergeStatus && <time dateTime={new Date(job.createdAt).toISOString()}>{dateFormat.format(job.createdAt)}</time>}
          </p>
          {/* A job claimed again keeps its last attempt's errorCode; only a job that stopped has failed. */}
          {job.errorCode && (job.status === "running" || job.status === "queued"
            ? <p className="message" role="status">Retrying · the last attempt ended with {job.errorCode.replaceAll("_", " ")}</p>
            : <p className="message error-message" role="alert">Review could not complete · {job.errorCode.replaceAll("_", " ")}</p>)}
          {job.status === "failed" && job.failureReason && <p className="message error-message" role="alert">{job.failureReason}. Fix the configuration and rerun; <code>npm run doctor</code> checks every setting this worker needs.</p>}
          {review?.durablePreview && <p className="message" role="status">Pi Durable preview. Publishing is disabled for this review.</p>}
          {job.status === "cancelled" && <p className="message" role="status">Review stopped because this pull request was {job.pullState === "merged" ? "merged" : "closed"}.</p>}
          {job.status === "filtered" && <p className="message" role="status"><span className="badge" data-tone="neutral">Filtered</span>{" "}Not reviewed · {job.filterReason ?? "a review filter matched"}. Change <code>.opengreptile/config.json</code> and rerun to review this pull request.</p>}
        </div>
        <div className="detail-actions">
          <a className="button" href={githubUrl(job)} target="_blank" rel="noreferrer">Open PR <span aria-hidden="true">↗</span></a>
          {review && <button className="button" type="button" aria-pressed={selecting} onClick={() => setSelecting((on) => !on)}>Select context</button>}
          {review && <button className="button" type="button" onClick={() => setActiveTab("chat")}>Chat with PR <kbd aria-hidden="true">⇧C</kbd></button>}
          {["completed", "failed", "superseded", "filtered"].includes(job.status) && job.pullState !== "closed" && job.pullState !== "merged" && (
            <button className="button" type="button" onClick={() => void act("rerun")} disabled={pending}>{pending ? "Queuing…" : "Rerun review"}</button>
          )}
          {job.status === "completed" && job.pullState !== "closed" && job.pullState !== "merged" && !job.reviewId && (job.findingCount ?? 0) > 0 && review && !review.durablePreview && (
            <button className="button primary" type="button" onClick={() => void act("publish")} disabled={pending}>{pending ? "Publishing…" : "Publish review"}</button>
          )}
        </div>
      </div>
      {loading && visibleTab !== "overview" && visibleTab !== "live" && <div className="review-loading" role="status"><span className="loading-pulse" /><span>Loading review details…</span></div>}
      {error && <p className="message error-message" role="alert">{error}</p>}
      {notice && <p className="message success-message" role="status">{notice}</p>}
      {!loading && !review && job.status === "completed" && <div className="feature-empty"><strong>Review details could not be loaded</strong><p>Try loading this review again. The job history and merge status are still available above.</p><button className="button" type="button" onClick={() => setReviewLoadAttempt((attempt) => attempt + 1)}>Retry loading review</button></div>}
      <MergeStatusPanel job={job} review={review} status={mergeStatus} onStatus={setMergeStatus} />
      {selecting && <p className="subtle" role="status">Click a finding or file header, or select text, to add it to the chat context. Press Escape to stop.</p>}
      <div className="review-tabs" role="tablist" aria-label="Pull request review views">
        {tabs.map(([tab, label]) => (
          <button key={tab} id={`${tab}-tab-${job.id}`} type="button" role="tab" tabIndex={visibleTab === tab ? 0 : -1} aria-selected={visibleTab === tab} aria-controls={`${tab}-panel-${job.id}`} onKeyDown={navigateTabs} onClick={() => setActiveTab(tab)}>
            {label}{tab === "review" && <> <span>{allFindings.length}</span></>}{tab === "diff" && diff && <> <span>{diff.files.length}</span></>}{tab === "flowcheck" && job.flowcheckFlowCount !== undefined && <> <span>{job.flowcheckFlowCount}</span></>}
          </button>
        ))}
      </div>
      <ReviewOverview job={job} status={mergeStatus} hidden={visibleTab !== "overview"} onOpenLive={() => setActiveTab("live")} />
      {job.flowcheckStatus && (
        <p className="review-evidence" hidden={visibleTab !== "overview"}>
          Flowcheck {job.flowcheckStatus}
          {job.flowcheckFlowCount !== undefined && <> · {job.flowcheckPassedCount ?? 0} of {job.flowcheckFlowCount} flows passed</>}
          {" "}<button className="button" type="button" onClick={() => setActiveTab("flowcheck")}>View Flowcheck</button>
        </p>
      )}
      <section className="review-tab-panel flowcheck-tab-panel" id={`flowcheck-panel-${job.id}`} role="tabpanel" aria-labelledby={`flowcheck-tab-${job.id}`} tabIndex={0} hidden={visibleTab !== "flowcheck"}>
        <FlowcheckPanel owner={job.owner} repo={job.repo} number={job.number} head={job.head} flowSelection={flowSelection} onFlowSelectionChange={onFlowSelectionChange} />
      </section>
      {job.status === "running" && (
        <section className="review-tab-panel live-panel" id={`live-panel-${job.id}`} role="tabpanel" aria-labelledby={`live-tab-${job.id}`} tabIndex={0} hidden={visibleTab !== "live"}>
          <LiveReviewPanel job={job} />
        </section>
      )}
      {review && (
        <>
          <section className="review-tab-panel" id={`review-panel-${job.id}`} role="tabpanel" aria-labelledby={`review-tab-${job.id}`} tabIndex={0} hidden={activeTab !== "review"}>
            <div className="review-evidence">
              {review.verdict && <span className="badge" data-tone={review.verdict === "clean" ? "success" : "attention"}>{verdicts[review.verdict] ?? review.verdict}</span>}
              {review.filesReviewed !== undefined && <span>{review.filesReviewed} {review.filesReviewed === 1 ? "file" : "files"} reviewed</span>}
            </div>
            <div className="review-summary-head">
              <div><span className="eyebrow">PR SUMMARY</span>{review.summary && <Markdown className="review-summary" source={review.summary} />}</div>
              {review.confidence !== undefined && <div className="confidence-panel"><span>Confidence score</span><strong>{review.confidence}<small>/5</small></strong><span>{review.verdict === "clean" ? "No actionable findings" : review.verdict === "findings" ? "Review findings before merge" : "Coverage incomplete"}</span></div>}
            </div>
            <div className="findings-heading"><div><h3>Findings</h3><p>{allFindings.length ? `${allFindings.length} item${allFindings.length === 1 ? "" : "s"} need attention` : review.verdict === "incomplete" ? "No verified findings available" : "No actionable issues found"}</p></div>{allFindings.length > 1 && <button className="button" type="button" onClick={() => void copyFixPrompt(allFindings)}>Copy all fix prompts</button>}</div>
            {allFindings.length === 0 && (review.verdict === "incomplete"
              ? <div className="clean-review-state incomplete-review-state"><strong>Review incomplete</strong><p>No verified findings are available for this review, and coverage was incomplete. Review the summary notes above and rerun before merging.</p></div>
              : <div className="clean-review-state"><strong>Nothing to fix from this review</strong><p>The reviewer checked {review.filesReviewed ?? 0} files and found no actionable regressions.</p></div>)}
            <ul className="findings">
              {allFindings.map((finding, index) => (
                <FindingCard
                  key={`${finding.path}:${finding.line}:${index}`}
                  finding={finding}
                  state={stateFor(finding)}
                  snippet={(() => { const file = diff?.files.find((entry) => entry.path === finding.path); return file ? snippetRows(file, finding) : undefined; })()}
                  language={languageForPath(finding.path)}
                  onActive={(active) => setCardActive(index, active)}
                  outside={index >= inlineCount}
                  onViewInDiff={() => openFinding(finding.path, finding.line)}
                  onAsk={() => { setChatPrompt(""); setFocusedFinding(index); setActiveTab("chat"); }}
                  onCopy={() => void copyFixPrompt([finding])}
                />
              ))}
            </ul>
            <ReviewExtras review={review} />
          </section>
          <section className="diff-panel" id={`diff-panel-${job.id}`} role="tabpanel" aria-labelledby={`diff-tab-${job.id}`} tabIndex={0} hidden={activeTab !== "diff"}>
            {diffError && <p className="message error-message" role="alert">{diffError}</p>}
            {!diff && !diffError && <p className="review-loading" role="status"><span className="loading-pulse" /><span>Loading the reviewed diff…</span></p>}
            {diff && diff.files.length === 0 && <div className="feature-empty"><strong>No diff was stored for this review</strong><p>Reviews completed before diffs were persisted have only findings and the summary. Rerun the review to store the reviewed diff on this worker.</p></div>}
            {diff && diff.files.length > 0 && activeTab === "diff" && <DiffViewer
              diff={diff}
              findings={allFindings}
              inlineCount={inlineCount}
              visible={activeTab === "diff"}
              target={{ file, line }}
              onOpenFile={(nextFile, nextLine) => onOpenFinding(job.id, nextFile, nextLine)}
              onAsk={(index) => { setChatPrompt(""); setFocusedFinding(index); setActiveTab("chat"); }}
              onCopy={(finding) => void copyFixPrompt([finding])}
              onActiveFinding={setCardActive}
            />}
          </section>
          <CodeTour
            job={job}
            findings={allFindings}
            diffFiles={diff?.files ?? noDiffFiles}
            onOpen={(path, nextLine) => onOpenFinding(job.id, path, nextLine)}
            hidden={activeTab !== "tour"}
            onAsk={(prompt) => { setChatPrompt(prompt); setFocusedFinding(undefined); setActiveTab("chat"); }}
            id={`tour-panel-${job.id}`}
            labelledBy={`tour-tab-${job.id}`}
          />
          <PRChat job={job} findings={allFindings} findingIndex={focusedFinding} initialPrompt={chatPrompt} onOpenFinding={(path, nextLine) => onOpenFinding(job.id, path, nextLine)} hidden={activeTab !== "chat"} id={`chat-panel-${job.id}`} labelledBy={`chat-tab-${job.id}`} contextQuotes={contextQuotes} onRemoveContext={(index) => setContextQuotes((current) => current.filter((_, position) => position !== index))} onSent={() => { setContextQuotes([]); setSelecting(false); }} />
        </>
      )}
    </div>
  );
}
