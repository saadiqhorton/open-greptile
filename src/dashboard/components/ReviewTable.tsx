import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useHotkeys } from "../hotkeys";
import { githubUrl, update } from "../api";
import type { Job } from "../api";
import { jobOutcome, shortTime } from "../format";
import type { ReviewTab } from "../location";
import type { FlowSelection } from "../flow-viewer-state";
import { ReviewDetail } from "./ReviewDetail";
import { PanelResize, usePanelWidth } from "./PanelResize";

interface ReviewTableProps {
  jobs: Job[];
  refresh: () => Promise<void>;
  /** The review named in the URL. */
  selectedId?: string;
  tab: ReviewTab;
  /** The file and line a deep link asks the diff tab to open. */
  file?: string;
  line?: number;
  flowSelection?: FlowSelection;
  onFlowSelectionChange: (selection: FlowSelection) => void;
  onSelect: (id: string, mode?: "push" | "replace") => void;
  onTabChange: (tab: ReviewTab) => void;
  onOpenFinding: (review: string, file: string, line?: number) => void;
  /** True while older pages are loaded to find a deep-linked review. */
  resolving: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  /** The newest reviews the inbox can hold: the Convex history window. */
  windowLimit: number;
  /** Opens Settings, where repositories are connected. */
  onConnect: () => void;
}

const ExternalIcon = () => <svg className="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5H3.5v9h9V10M9 3h4v4M13 3L7.5 8.5" /></svg>;

/** Reserved-geometry placeholder for the whole board, shown until the first history response. */
export function BoardSkeleton() {
  return (
    <section className="review-board card" aria-label="Loading pull request inbox" aria-busy="true">
      <div className="inbox-column">
                <div className="inbox-list" role="status" aria-label="Loading review history">
          {Array.from({ length: 8 }, (_, index) => <div className="skeleton-row" key={index}><span className="skeleton" /><span className="skeleton" /></div>)}
        </div>
      </div>
      <div className="review-pane skeleton-pane"><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /></div>
    </section>
  );
}

export function ReviewTable({ jobs, refresh, selectedId, tab, file, line, flowSelection, onFlowSelectionChange, onSelect, onTabChange, onOpenFinding, resolving, hasMore, loadingMore, onLoadMore, windowLimit, onConnect }: ReviewTableProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "attention" | "active" | "clean">("all");
  const [pullFilter, setPullFilter] = useState<"open" | "closed">("open");
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [listOpen, setListOpen] = useState(false);
  const inboxPanel = usePanelWidth("inbox");
  const listRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const focusRowAt = useRef<number>(undefined);
  const handledSelection = useRef<string | undefined>(undefined);
  const pendingClosedDeepLink = useRef<string | undefined>(undefined);
  const pullJobs = jobs.filter((job) => pullFilter === "open"
    ? (job.pullState ?? "open") === "open"
    : job.pullState === "closed" || job.pullState === "merged");
  const openCount = jobs.filter((job) => (job.pullState ?? "open") === "open").length;
  const closedCount = jobs.length - openCount;
  const attention = pullJobs.filter((job) => job.status === "failed" || (job.status === "completed" && (job.findingCount ?? 0) > 0)).length;
  const active = pullJobs.filter((job) => ["queued", "running", "leased", "retry"].includes(job.status)).length;
  const clean = pullJobs.filter((job) => job.status === "completed" && (job.findingCount ?? 0) === 0).length;
  const matching = pullJobs.filter((job) => {
    const searchable = `${job.owner}/${job.repo} #${job.number} ${job.head}`.toLowerCase();
    const matchesFilter = filter === "all" ||
      (filter === "attention" && (job.status === "failed" || (job.status === "completed" && (job.findingCount ?? 0) > 0))) ||
      (filter === "active" && ["queued", "running", "leased", "retry"].includes(job.status)) ||
      (filter === "clean" && job.status === "completed" && (job.findingCount ?? 0) === 0);
    return searchable.includes(query.trim().toLowerCase()) && matchesFilter;
  });
  const selectedJob = jobs.find((job) => job.id === selectedId);
  const selectedPullState = selectedJob?.pullState ?? "open";

  useEffect(() => {
    const selectionKey = selectedId ? `${selectedId}:${selectedPullState}` : undefined;
    if (selectionKey === handledSelection.current) return;
    handledSelection.current = selectionKey;
    if (selectedId && selectedPullState !== "open" && pullFilter === "open") {
      pendingClosedDeepLink.current = selectedId;
      setPullFilter("closed");
    }
  }, [selectedId, selectedPullState, pullFilter]);

  useEffect(() => {
    if (resolving) return;
    if (pendingClosedDeepLink.current !== undefined && pendingClosedDeepLink.current === selectedId) {
      pendingClosedDeepLink.current = undefined;
      return;
    }
    if (matching.length && !matching.some((job) => job.id === selectedId)) {
      onSelect(matching.find((job) => job.status === "completed")?.id ?? matching[0].id, "replace");
    }
  }, [matching, selectedId, resolving, onSelect]);

  // After "Load more", move focus to the first newly loaded row so keyboard users keep their place.
  useEffect(() => {
    const index = focusRowAt.current;
    if (index === undefined || loadingMore) return;
    focusRowAt.current = undefined;
    listRef.current?.querySelectorAll<HTMLButtonElement>(".inbox-row-main")[index]?.focus();
  }, [matching.length, loadingMore]);

  // Choosing a row must show its detail: reset the pane's scroll, and on the stacked layout bring the pane into view.
  function choose(id: string) {
    onSelect(id);
    setListOpen(false);
    const pane = paneRef.current;
    if (!pane) return;
    pane.scrollTop = 0;
    if (window.matchMedia("(max-width: 900px)").matches) pane.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  const selectedIndex = matching.findIndex((job) => job.id === selectedId);
  const step = (direction: 1 | -1) => {
    const next = matching[selectedIndex + direction];
    if (!next) return;
    choose(next.id);
    window.requestAnimationFrame(() => listRef.current?.querySelector('[data-selected="true"]')?.scrollIntoView({ block: "nearest" }));
  };
  useHotkeys((key) => {
    if (key === "j") { step(1); return true; }
    if (key === "k") { step(-1); return true; }
    if (key === "/") {
      setListOpen(true);
      window.requestAnimationFrame(() => searchRef.current?.focus());
      return true;
    }
    if (key === "mod+a") {
      if (!busy) toggleAllShown();
      return true;
    }
    if (key === "shift+o") {
      setPullFilter((current) => (current === "open" ? "closed" : "open"));
      return true;
    }
    // Space on a focused PR row selects or deselects that PR; Enter still opens it (the row button's own click).
    if (key === " ") {
      const focused = document.activeElement;
      const id = focused instanceof HTMLElement && focused.classList.contains("inbox-row-main") ? focused.closest<HTMLElement>(".inbox-row")?.dataset.jobId : undefined;
      if (!id) return;
      if (!busy) toggleChecked(id);
      return true;
    }
  }, jobs.length > 0);

  const filtered = query.trim() !== "" || filter !== "all";
  const selected = matching.find((job) => job.id === selectedId);
  // The inbox holds at most the history window, so past it "Load more" has nothing left to ask for.
  const atWindow = jobs.length >= windowLimit;
  const selectedJobs = matching.filter((job) => checked.has(job.id));
  const shownChecked = selectedJobs.length;
  const rerunnableJobs = selectedJobs.filter((job) => job.pullState !== "closed" && job.pullState !== "merged" && ["completed", "failed", "filtered"].includes(job.status));
  const publishableJobs = selectedJobs.filter((job) => job.status === "completed" && (job.findingCount ?? 0) > 0 && !job.reviewId && job.pullState !== "closed" && job.pullState !== "merged" && !job.durablePreview);
  const filters = [
    { id: "all" as const, label: "All", count: pullJobs.length },
    { id: "attention" as const, label: "Needs attention", count: attention },
    { id: "active" as const, label: "In progress", count: active },
    { id: "clean" as const, label: "Clean", count: clean },
  ];
  const toggleChecked = (id: string) => setChecked((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const toggleAllShown = () => setChecked((current) => {
    const next = new Set(current);
    if (shownChecked === matching.length) matching.forEach((job) => next.delete(job.id));
    else matching.forEach((job) => next.add(job.id));
    return next;
  });

  async function runBulk(action: "rerun" | "publish") {
    if (busy) return;
    const targets = action === "rerun" ? rerunnableJobs : publishableJobs;
    if (!targets.length) return;
    setBusy(true);
    setNotice("");
    let succeeded = 0;
    try {
      for (const job of targets) {
        try {
          await update(action === "rerun" ? "/api/rerun" : "/api/publish", { id: job.id });
          succeeded++;
        } catch { /* Count the failure and continue with the rest of the selection. */ }
      }
      setNotice(`${action === "rerun" ? "Rerun" : "Publish"} selected: ${succeeded} succeeded, ${targets.length - succeeded} failed.`);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  if (!jobs.length) {
    return (
      <section className="review-board card" aria-label="Pull request inbox">
        <div className="board-empty">
          <h2>No reviews yet</h2>
          <p>Reviews appear here once a connected repository has a pull request. Connect one in Settings, then open or update a pull request.</p>
          <div className="empty-actions">
            <button className="button primary" type="button" onClick={onConnect}>Connect a repository</button>
            <button className="button" type="button" onClick={() => void refresh()}>Check for reviews</button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="review-board" aria-label="Pull request inbox" data-list-open={listOpen} style={inboxPanel.width ? { "--inbox-width": `${inboxPanel.width}px` } as CSSProperties : undefined}>
      <div className="mobile-switch">
        <button className="list-toggle" type="button" aria-expanded={listOpen} aria-controls="inbox-column" onClick={() => setListOpen((open) => !open)}>
          {selected ? `#${selected.number} · ${selectedIndex + 1} of ${matching.length}` : `${matching.length} pull requests`} {listOpen ? "▴" : "▾"}
        </button>
        <span className="step"><button type="button" aria-label="Previous pull request" disabled={selectedIndex <= 0} onClick={() => step(-1)}>K</button><button type="button" aria-label="Next pull request" disabled={selectedIndex < 0 || selectedIndex >= matching.length - 1} onClick={() => step(1)}>J</button></span>
      </div>
      <aside className="inbox-column" id="inbox-column" aria-label="Pull requests">
        <div className="inbox-tools">
          <h2 className="sr-only">Pull requests</h2>
          <label className="inbox-search">
            <span aria-hidden="true" className="search-icon" />
            <span className="sr-only">Search reviews</span>
            <input ref={searchRef} type="search" value={query} placeholder="Search repo or PR" onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") event.currentTarget.blur(); }} />
            <kbd aria-hidden="true">/</kbd>
          </label>
          <div className="inbox-filters" role="group" aria-label="Filter pull requests">
            {filters.map((item) => <button key={item.id} type="button" aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>{item.label}<span>{item.count}</span></button>)}
          </div>
          <div className="inbox-heading">
            <div className="segmented" role="group" aria-label="Pull request state">
              <button type="button" aria-pressed={pullFilter === "open"} onClick={() => setPullFilter("open")}>Open<span>{openCount}</span></button>
              <button type="button" aria-pressed={pullFilter === "closed"} onClick={() => setPullFilter("closed")}>Closed<span>{closedCount}</span></button>
            </div>
            <p className="sr-only" aria-live="polite">{matching.length} of {jobs.length} reviews</p>
            <span className="selected-count">{shownChecked} selected</span>
          </div>
          {shownChecked > 0 && (
            <div className="inbox-bulk" role="region" aria-label="Bulk actions" aria-busy={busy}>
              <button className="button" type="button" disabled={busy || !rerunnableJobs.length} title={rerunnableJobs.length ? "Rerun selected reviews for open pull requests" : "No selected open pull requests can be rerun"} onClick={() => void runBulk("rerun")}>Rerun selected reviews</button>
              <button
                className="button"
                type="button"
                disabled={busy || !publishableJobs.length}
                title={publishableJobs.length ? "Publish the selected completed reviews with unpublished findings" : "No selected completed reviews with unpublished findings"}
                onClick={() => void runBulk("publish")}
              >Publish selected reviews</button>
              <button className="button" type="button" disabled={busy} onClick={() => setChecked(new Set())}>Clear selection</button>
            </div>
          )}
          {notice && <p className="inbox-bulk-status" role="status" aria-live="polite" aria-atomic="true">{notice}</p>}
        </div>
        <div className="inbox-head-row">
          <input className="row-check" type="checkbox" aria-label="Select all shown pull requests" disabled={busy} checked={matching.length > 0 && shownChecked === matching.length} ref={(box) => { if (box) box.indeterminate = shownChecked > 0 && shownChecked < matching.length; }} onChange={toggleAllShown} />
          <div><span title="Pull request">PR</span><span>Review · PR state</span></div>
        </div>
        <div className="inbox-list" role="list" aria-label="Pull request reviews" ref={listRef}>
          {matching.map((job) => {
            const isSelected = selectedId === job.id;
            const outcome = jobOutcome(job);
            const pullState = job.pullState ?? "open";
            const pullStateLabel = pullState === "merged" ? "Merged" : pullState === "closed" ? "Closed" : "Open";
            // The filter that skipped a pull request belongs on its row (P2-03).
            const byline = [job.author, job.changedFiles === undefined ? "" : `${job.changedFiles} ${job.changedFiles === 1 ? "file" : "files"}`, job.reviewId ? "Published" : "", job.filterReason ? `reason: ${job.filterReason}` : ""].filter(Boolean).join(" · ");
            return <article className="inbox-row" data-selected={isSelected} data-checked={checked.has(job.id)} data-job-id={job.id} key={job.id} role="listitem">
              <input className="row-check" type="checkbox" disabled={busy} aria-label={`Select ${job.owner}/${job.repo} #${job.number}`} checked={checked.has(job.id)} onChange={() => toggleChecked(job.id)} />
              <button className="inbox-row-main" type="button" aria-pressed={isSelected} aria-label={`${job.title ?? job.head.slice(0, 7)}, ${job.owner}/${job.repo} #${job.number}${job.author ? `, ${job.author}` : ""}, ${pullStateLabel}, ${outcome.label}${job.filterReason ? `, ${job.filterReason}` : ""}`} onClick={() => { if (!isSelected) choose(job.id); else setListOpen(false); }} onKeyUp={(event) => { if (event.key === " ") event.preventDefault(); }}>
                <span className="inbox-row-title">{job.title ?? job.head.slice(0, 7)}</span>
                <span className="inbox-row-meta"><span className="inbox-row-top"><strong title={`${job.owner}/${job.repo}`}><span className="sr-only">{job.owner}/</span>{job.repo}</strong><span className="inbox-pr-number">#{job.number}</span></span>{byline && <span className="inbox-row-byline">· {byline}</span>}</span>
                <span className="inbox-status" data-tone={outcome.tone}>{outcome.label}<small><span className="inbox-pr-state" data-state={pullState}>{pullStateLabel}</span><time dateTime={new Date(job.createdAt).toISOString()}>{shortTime(job.createdAt)}</time></small></span>
              </button>
              <a className="inbox-open-github" href={githubUrl(job)} target="_blank" rel="noreferrer" aria-label={`Open ${job.owner}/${job.repo} pull request ${job.number} on GitHub`}><ExternalIcon /></a>
            </article>;
          })}
          {!matching.length && <div className="inbox-empty"><strong>No matching pull requests</strong><p>None of the {pullJobs.length} {pullFilter} pull requests match{query.trim() ? ` “${query.trim()}”` : " this filter"}.</p><div className="empty-actions"><button className="button" type="button" onClick={() => { setQuery(""); setFilter("all"); setPullFilter("open"); }}>Clear search and filters</button>{hasMore && <button className="text-action" type="button" onClick={onLoadMore}>Search older reviews</button>}</div></div>}
        </div>
        {hasMore && !(filtered && !matching.length) && <div className="inbox-load-more"><button className="button" type="button" aria-disabled={loadingMore} onClick={() => { if (loadingMore) return; focusRowAt.current = matching.length; onLoadMore(); }}>{loadingMore ? "Loading reviews…" : "Load more reviews"}</button></div>}
        {atWindow && <p className="inbox-window-note">Only the newest {windowLimit} reviews are shown. This inbox is limited to the {windowLimit} newest jobs Convex keeps, so older reviews are not listed here.</p>}
      </aside>
      <PanelResize panelId="inbox-column" label="Resize review inbox" min={220} max={560} fraction={0.48} onResize={inboxPanel.resize} />
      <div className="review-pane" ref={paneRef} role="region" aria-label="Selected pull request">
        {selected ? <ReviewDetail key={selected.id} job={selected} refresh={refresh} tab={tab} onTabChange={onTabChange} file={file} line={line} flowSelection={flowSelection} onFlowSelectionChange={onFlowSelectionChange} onOpenFinding={onOpenFinding} /> : <div className="review-select-state"><h3>Select a pull request</h3><p>Choose a review from the list to see its readiness, findings, code tour and chat.</p></div>}
      </div>
    </section>
  );
}
