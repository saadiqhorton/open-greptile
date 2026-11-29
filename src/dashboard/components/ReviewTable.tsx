import { useEffect, useState } from "react";
import { githubUrl } from "../api";
import type { Job } from "../api";
import { dateFormat, jobStatus, statusTone } from "../format";
import { ReviewDetail } from "./ReviewDetail";

export function ReviewTable({ jobs, refresh }: { jobs: Job[]; refresh: () => Promise<void> }) {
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
            return <article className="inbox-row" data-selected={isSelected} key={job.id} role="listitem">
              <button className="inbox-row-main" type="button" aria-pressed={isSelected} onClick={() => setSelectedId(job.id)}>
                <span className="inbox-row-top"><strong>{job.owner}/{job.repo}</strong><span className="inbox-pr-number">#{job.number}</span></span>
                {job.title && <span className="inbox-row-title">{job.title}</span>}
                <span className="inbox-row-meta"><code>{job.head.slice(0, 7)}</code><time dateTime={new Date(job.createdAt).toISOString()}>{dateFormat.format(job.createdAt)}</time></span>
                <span className="inbox-row-bottom"><span className="inbox-status" data-tone={statusTone(job)}><span className="badge-dot" />{jobStatus(job)}</span><span className="inbox-findings">{job.findingCount === undefined ? "Review pending" : job.findingCount ? `${job.findingCount} findings` : "Clean review"}</span></span>
                {(job.author || job.changedFiles !== undefined) && <span className="inbox-row-byline">{job.author}{job.author && job.changedFiles !== undefined ? " · " : ""}{job.changedFiles !== undefined ? `${job.changedFiles} files` : ""}</span>}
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
