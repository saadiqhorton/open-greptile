import { reviewStepSummary, reviewSteps } from "../review-steps";
import type { Job } from "../api";
import { LiveModelOutput } from "./LiveModelOutput";

export function LiveReviewPanel({ job }: { job: Job }) {
  const { progress } = job;
  const activeStep = job.status === "running" ? reviewSteps.findIndex(([step]) => step === progress?.stage) : -1;
  const queued = job.status === "queued" || job.status === "retry";
  const stateText = job.status === "running"
    ? activeStep >= 0 ? reviewSteps[activeStep][1] : "Review is running. Waiting for a progress update from the worker."
    : queued ? "Waiting for a worker to start this review."
    : "This review is no longer running.";

  return (
    <div className="live-review-panel">
      <div className="live-review-heading">
        <div>
          <p className="live-review-repo"><span>{job.owner}/{job.repo}</span><span>#{job.number}</span></p>
          <h3>{job.title ?? job.head.slice(0, 7)}</h3>
          {job.progress?.stage && <p className="subtle">Current stage: {reviewStepSummary(job.progress.stage) ?? job.progress.stage}</p>}
        </div>
        <span className="badge" data-tone={job.status === "running" ? "attention" : "neutral"}>{job.status === "running" ? "Running" : job.status}</span>
      </div>
      <section className="card review-progress" aria-label="Open Greptile review progress">
        <h3>Review progress</h3>
        <p className="subtle" role="status">{stateText}</p>
        {progress && (
          <ol>
            {reviewSteps.map(([step, label], index) => {
              if (step === "publish" && !progress.automatic) return null;
              // A finished or failed review cannot have steps still waiting: anything not completed was not run.
              // A queued review has not started, so its remaining steps are still waiting.
              const state = index === activeStep ? "In progress"
                : progress.completed.includes(step) ? "Done"
                  : job.status === "running" ? (index < activeStep ? "Skipped" : "Waiting")
                    : queued ? "Waiting" : "Not run";
              return <li key={step} aria-current={index === activeStep ? "step" : undefined} data-state={state}><span>{label}</span><small>{state}</small></li>;
            })}
          </ol>
        )}
      </section>
      <LiveModelOutput job={job} active={job.status === "running"} />
    </div>
  );
}
