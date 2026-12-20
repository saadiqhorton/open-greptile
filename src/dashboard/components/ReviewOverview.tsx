import { githubUrl, safeGithubUrl } from "../api";
import type { Job, PullRequestComment } from "../api";
import { dateFormat } from "../format";
import type { ReviewStageName } from "../../worker/types";
import { Markdown } from "./Markdown";
import type { MergeStatus } from "./MergeStatusPanel";

function avatarUrl(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
    const host = url.hostname.toLowerCase();
    return host === "github.com" || /^(?:[a-z0-9-]+\.)+githubusercontent\.com$/.test(host) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function commentKindLabel(comment: PullRequestComment) {
  if (comment.kind === "review_comment") return comment.path ? `${comment.path}${comment.line ? `:${comment.line}` : ""}` : "Review comment";
  if (comment.kind === "review") return comment.state ? `Review · ${comment.state.replaceAll("_", " ").toLowerCase()}` : "Review";
  return "Comment";
}

const reviewSteps = [
  ["fetch", "Fetch the pull request"],
  ["preflight", "Check repository rules"],
  ["index", "Prepare review context"],
  ["model", "Run the AI review"],
  ["save", "Validate and save findings"],
  ["publish", "Publish to GitHub"],
] as const satisfies ReadonlyArray<readonly [ReviewStageName, string]>;

export function ReviewOverview({ job, status, hidden }: { job: Job; status?: MergeStatus | null; hidden: boolean }) {
  const { progress } = job;
  const queued = job.status === "queued" || job.status === "retry";
  const running = job.status === "running";
  const activeStep = reviewSteps.findIndex(([step]) => step === progress?.stage);
  const files = status?.files ?? [];
  const changedFiles = status?.changedFiles ?? job.changedFiles;

  return (
    <section className="review-tab-panel pr-overview" id={`overview-panel-${job.id}`} role="tabpanel" aria-labelledby={`overview-tab-${job.id}`} tabIndex={0} hidden={hidden}>
      {(queued || running) && (
        <section className="card review-progress" aria-label="Open Greptile review progress">
          <h3>Review progress</h3>
          <p className="subtle" role="status">
            {queued ? "Waiting for a worker." : activeStep >= 0 ? reviewSteps[activeStep][1] : "Review is running. Waiting for a progress update from the worker."}
          </p>
          {running && progress && (
            <ol>
              {reviewSteps.map(([step, label], index) => {
                if (step === "publish" && !progress.automatic) return null;
                const state = index === activeStep ? "In progress" : progress.completed.includes(step) ? "Done" : index < activeStep ? "Skipped" : "Waiting";
                return <li key={step} aria-current={index === activeStep ? "step" : undefined} data-state={state}><span>{label}</span><small>{state}</small></li>;
              })}
            </ol>
          )}
        </section>
      )}
      <section className="pr-overview-section">
        <div className="pr-overview-heading">
          <h3>Pull request description</h3>
          {status && typeof status.author === "string" && status.author && (
            <span className="pr-overview-author">
              {avatarUrl(status.authorAvatarUrl) && <img className="pr-avatar" src={avatarUrl(status.authorAvatarUrl)} alt="" width={18} height={18} loading="lazy" referrerPolicy="no-referrer" />}
              <span>{status.author}</span>
            </span>
          )}
        </div>
        {status?.description?.trim() ? <Markdown source={status.description} github /> : <p className="subtle">{status === undefined ? "Loading pull request details…" : status === null ? "Pull request details are unavailable. Open the PR on GitHub to see its description." : "No description was provided."}</p>}
      </section>
      <section className="pr-overview-section">
        <div className="pr-overview-heading">
          <h3>Conversation{status?.comments && !status.commentsUnavailable ? ` (${status.comments.length})` : ""}</h3>
          <a className="button secondary" href={githubUrl(job)} target="_blank" rel="noreferrer">Open on GitHub ↗</a>
        </div>
        {status === undefined && <p className="subtle">Loading pull request comments…</p>}
        {status !== undefined && status !== null && status.commentsUnavailable && <p className="subtle">Some GitHub comments could not be loaded. Open the PR on GitHub to see all of them.</p>}
        {status && (status.comments?.length ?? 0) > 0 && (
          <ol className="pr-comments" aria-label="Pull request comments">
            {status.comments!.map((comment) => {
              const avatar = avatarUrl(comment.avatarUrl);
              const href = safeGithubUrl(comment.url);
              return (
                <li className="pr-comment" key={`${comment.kind}:${comment.id}`}>
                  <div className="pr-comment-head">
                    {avatar && <img className="pr-avatar" src={avatar} alt="" width={20} height={20} loading="lazy" referrerPolicy="no-referrer" />}
                    <strong>{comment.author || "ghost"}</strong>
                    <span className="pr-comment-kind">{commentKindLabel(comment)}</span>
                    {comment.createdAt > 0 && <time dateTime={new Date(comment.createdAt).toISOString()}>{dateFormat.format(comment.createdAt)}</time>}
                    {href && <a className="pr-comment-link" href={href} target="_blank" rel="noreferrer">View on GitHub ↗</a>}
                  </div>
                  <Markdown source={comment.body} github />
                </li>
              );
            })}
          </ol>
        )}
        {status && status.comments && status.comments.length === 0 && !status.commentsUnavailable && <p className="subtle">No comments on this pull request yet.</p>}
      </section>
      <section className="pr-overview-section">
        <div className="pr-overview-heading">
          <h3>Changed files{changedFiles === undefined ? "" : ` (${changedFiles})`}</h3>
          <a className="button secondary" href={githubUrl(job, "files")} target="_blank" rel="noreferrer">View files on GitHub ↗</a>
        </div>
        {files.length > 0 && (
          <ul className="pr-overview-files" aria-label="Changed files">
            {files.map((file) => <li key={file.filename}><code>{file.filename}</code><span className="pr-file-status">{file.status}</span><span><span className="diff-additions">+{file.additions}</span>{" "}<span className="diff-deletions">−{file.deletions}</span></span></li>)}
          </ul>
        )}
        {changedFiles !== undefined && files.length > 0 && files.length < changedFiles && <p className="subtle">Showing the first {files.length} files. GitHub has the full list.</p>}
      </section>
    </section>
  );
}
