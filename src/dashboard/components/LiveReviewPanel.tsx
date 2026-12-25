import { isIdle, isReviewing } from "../format";
import type { Job } from "../api";
import { LiveModelOutput } from "./LiveModelOutput";

export function LiveReviewPanel({ job }: { job: Job }) {
  return (
    <div className="live-review-panel">
      <div className="live-review-heading">
        <div>
          <p className="live-review-repo"><span>{job.owner}/{job.repo}</span><span>#{job.number}</span></p>
          <h3>{job.title ?? job.head.slice(0, 7)}</h3>
        </div>
        <span className="badge" data-tone={isReviewing(job) ? "attention" : "neutral"}>{job.status === "running" ? (isIdle(job) ? "Waiting" : "Running") : job.status}</span>
      </div>
      <LiveModelOutput job={job} active={job.status === "running"} />
    </div>
  );
}
