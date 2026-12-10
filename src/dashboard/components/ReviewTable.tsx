import { useEffect, useRef, useState } from "react";
import { githubUrl } from "../api";
import type { Job } from "../api";
import { dateFormat, jobOutcome } from "../format";
import type { ReviewTab } from "../location";
import { ReviewDetail } from "./ReviewDetail";

interface ReviewTableProps {
  jobs: Job[];
  refresh: () => Promise<void>;
  /** The review named in the URL. */
  selectedId?: string;
  tab: ReviewTab;
  /** The file and line a deep link asks the diff tab to open. */
  file?: string;
  line?: number;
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
        <div className="inbox-heading"><h2>Pull requests</h2></div>
        <div className="inbox-list" role="status" aria-label="Loading review history">
          {Array.from({ length: 8 }, (_, index) => <div className="skeleton-row" key={index}><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /></div>)}
        </div>
      </div>
      <div className="review-pane skeleton-pane"><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /></div>
    </section>
  );
}

export function ReviewTable({ jobs, refresh, selectedId, tab, file, line, onSelect, onTabChange, onOpenFinding, resolving, hasMore, loadingMore, onLoadMore, windowLimit, onConnect }: ReviewTableProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "attention" | "active" | "clean">("all");
  const listRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const focusRowAt = useRef<number>(undefined);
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
    if (resolving) return;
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
    const pane = paneRef.current;
    if (!pane) return;
    pane.scrollTop = 0;
    if (window.matchMedia("(max-width: 900px)").matches) pane.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  const filtered = query.trim() !== "" || filter !== "all";
  const selected = matching.find((job) => job.id === selectedId);
  // The inbox holds at most the history window, so past it "Load more" has nothing left to ask for.
  const atWindow = jobs.length >= windowLimit;
  const filters = [
    { id: "all" as const, label: "All", count: jobs.length },
    { id: "attention" as const, label: "Needs attention", count: attention },
    { id: "active" as const, label: "In progress", count: active },
    { id: "clean" as const, label: "Clean", count: clean },
  ];

  if (!jobs.length) {
    return (
      <section className="review-board card" aria-label="Pull request inbox">
        <div className="board-empty">
          <h2>No reviews yet</h2>
          <p>Reviews appear here once a connected repository has a pull request. Connect one in Settings, then open or update a pull request.</p>
          <div className="empty-actions">
            <button className="button primary" type="button" onClick={onConnect}>Connect a repository</button>
            <button className="button secondary" type="button" onClick={() => void refresh()}>Check for reviews</button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="review-board card" aria-label="Pull request inbox">
      <aside className="inbox-column" aria-labelledby="inbox-title">
        <div className="inbox-heading"><h2 id="inbox-title">Pull requests</h2><p>{matching.length} of {jobs.length} reviews</p></div>
        <label className="inbox-search">
          <span aria-hidden="true" className="search-icon" />
          <span className="sr-only">Search reviews</span>
          <input type="search" value={query} placeholder="Search repo or PR" onChange={(event) => setQuery(event.target.value)} />
        </label>
        <div className="inbox-filters" aria-label="Filter pull requests">
          {filters.map((item) => <button key={item.id} type="button" aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>{item.label}<span>{item.count}</span></button>)}
        </div>
        <div className="inbox-list" role="list" aria-label="Pull request reviews" ref={listRef}>
          {matching.map((job) => {
            const isSelected = selectedId === job.id;
            const outcome = jobOutcome(job);
            const people = [job.author, job.changedFiles === undefined ? "" : `${job.changedFiles} ${job.changedFiles === 1 ? "file" : "files"}`, job.reviewId ? "Published" : ""].filter(Boolean).join(" · ");
            return <article className="inbox-row" data-selected={isSelected} key={job.id} role="listitem">
              <button className="inbox-row-main" type="button" aria-pressed={isSelected} onClick={() => { if (!isSelected) choose(job.id); }}>
                <span className="inbox-row-top"><strong>{job.owner}/{job.repo}</strong><span className="inbox-pr-number">#{job.number}</span><time dateTime={new Date(job.createdAt).toISOString()}>{dateFormat.format(job.createdAt)}</time></span>
                <span className="inbox-row-title">{job.title ?? job.head.slice(0, 7)}</span>
                <span className="inbox-row-meta"><span className="inbox-status" data-tone={outcome.tone}><span className="badge-dot" />{outcome.label}</span>{people && <span className="inbox-row-byline">· {people}</span>}</span>
              </button>
              <a className="inbox-open-github" href={githubUrl(job)} target="_blank" rel="noreferrer" aria-label={`Open ${job.owner}/${job.repo} pull request ${job.number} on GitHub`}><ExternalIcon /></a>
            </article>;
          })}
          {!matching.length && <div className="inbox-empty"><strong>No matching pull requests</strong><p>None of the {jobs.length} loaded reviews match{query.trim() ? ` “${query.trim()}”` : " this filter"}.</p><div className="empty-actions"><button className="button secondary" type="button" onClick={() => { setQuery(""); setFilter("all"); }}>Clear search and filters</button>{hasMore && <button className="text-action" type="button" onClick={onLoadMore}>Search older reviews</button>}</div></div>}
        </div>
        {hasMore && !(filtered && !matching.length) && <div className="inbox-load-more"><button className="button secondary" type="button" aria-disabled={loadingMore} onClick={() => { if (loadingMore) return; focusRowAt.current = matching.length; onLoadMore(); }}>{loadingMore ? "Loading reviews…" : "Load more reviews"}</button></div>}
        {atWindow && <p className="inbox-window-note">Only the newest {windowLimit} reviews are shown. This inbox is limited to the {windowLimit} newest jobs Convex keeps, so older reviews are not listed here.</p>}
      </aside>
      <div className="review-pane" ref={paneRef} role="region" aria-label="Selected pull request">
        {selected ? <ReviewDetail key={selected.id} job={selected} refresh={refresh} tab={tab} onTabChange={onTabChange} file={file} line={line} onOpenFinding={onOpenFinding} /> : <div className="review-select-state"><h3>Select a pull request</h3><p>Choose a review from the list to see its readiness, findings, code tour and chat.</p></div>}
      </div>
    </section>
  );
}
