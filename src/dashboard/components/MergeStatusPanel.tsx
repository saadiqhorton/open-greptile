import { useEffect, useRef, useState } from "react";
import { errorMessage, githubUrl, request } from "../api";
import type { CheckEvidence, Job, Review } from "../api";
import type { PullRequestComment } from "../../worker/types";
import { GithubEvidenceLink } from "./GithubEvidenceLink";

export interface MergeStatus {
  title?: string;
  description?: string;
  author?: string | { login: string; avatarUrl?: string };
  authorAvatarUrl?: string;
  state: string;
  mergedAt?: string | null;
  updatedAt?: string | null;
  draft: boolean;
  mergeable: boolean | null;
  mergeState: string;
  baseBranch: string;
  headBranch: string;
  headSha: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  files?: Array<{ filename: string; status: string; additions: number; deletions: number }>;
  approvals?: number;
  requiredApprovals?: number;
  reviewState?: "approved" | "changes_requested" | "review_required";
  checks: CheckEvidence[];
  comments?: PullRequestComment[];
  commentsUnavailable?: boolean;
  checkedAt: number;
  demo?: boolean;
}

/**
 * Fetches and shows the pull request's merge status. A parent that wants the result for its own use
 * passes `status` and `onStatus` and owns the state. A parent that omits `status` gets the panel's own copy,
 * so an existing caller keeps working and the fetched result is never dropped.
 */
export function MergeStatusPanel({ job, review, status: controlled, onStatus }: { job: Job; review?: Review; status?: MergeStatus | null; onStatus?: (status: MergeStatus | null) => void }) {
  const [ownStatus, setOwnStatus] = useState<MergeStatus | null>();
  const status = controlled !== undefined ? controlled : ownStatus;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  // Read the latest callback without refetching when a parent passes a new function each render.
  const onStatusRef = useRef(onStatus);
  useEffect(() => { onStatusRef.current = onStatus; }, [onStatus]);
  const publish = (next: MergeStatus | null) => {
    setOwnStatus(next);
    onStatusRef.current?.(next);
  };

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    request<MergeStatus>(`/api/merge-status/${encodeURIComponent(job.id)}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) { publish(result); setError(""); } })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setError(errorMessage(reason));
          publish(null);
        }
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [job.id, job.status, refreshKey]);

  const checks = status?.checks ?? review?.checks ?? [];
  const failed = checks.filter((check) => check.conclusion === "failure" || check.conclusion === "cancelled" || check.conclusion === "timed_out");
  const waiting = checks.filter((check) => check.status !== "completed");
  const mergeLabel = status?.state === "closed" && status.mergedAt ? "Merged"
    : status?.state === "closed" ? "Closed"
    : status?.draft ? "Draft pull request"
      : status?.mergeState === "dirty" ? "Merge conflict"
        : status?.mergeable === false ? "Not mergeable"
        : status?.mergeable === true ? "No merge conflict detected"
          : "Merge state unavailable";
  const mergeTone = status?.state === "closed" ? "neutral" : status?.draft || status?.mergeable === false ? "error" : status?.mergeable === true ? "success" : "neutral";
  const ciLabel = checks.length ? failed.length ? `${failed.length} of ${checks.length} failing` : waiting.length ? `${waiting.length} of ${checks.length} running` : `${checks.length} passing` : "No check data";
  const approvalLabel = status?.reviewState === "approved" ? "Approved"
    : status?.reviewState === "changes_requested" ? "Changes requested"
      : status?.reviewState === "review_required" ? "Review required"
        : typeof status?.approvals === "number" ? `${status.approvals}${status.requiredApprovals ? ` / ${status.requiredApprovals}` : ""} approvals`
          : "Rules in GitHub";

  return (
    <section className="merge-status" aria-labelledby="merge-status-title">
      <div className="merge-status-header">
        <div><h4 id="merge-status-title">Readiness</h4></div>
        <div className="merge-status-actions">{status?.demo && <span className="badge">Demo fixture</span>}<button className="text-action" type="button" onClick={() => setRefreshKey((value) => value + 1)} disabled={loading}>{loading ? "Checking…" : "Recheck"}</button></div>
      </div>
      <div className="merge-status-grid">
        <div className="merge-gate"><span className="gate-label">Conflicts</span><span className="badge" data-tone={mergeTone}>{status ? mergeLabel : loading ? "Checking…" : "Unavailable"}</span><small>{status?.mergeState === "dirty" || status?.mergeable === false ? "Resolve in the branch" : "GitHub checks branch compatibility"}</small></div>
        <div className="merge-gate"><span className="gate-label">CI checks</span><span className="badge" data-tone={failed.length ? "error" : waiting.length ? "attention" : checks.length ? "success" : "neutral"}>{ciLabel}</span><small>{status ? "Checks on this PR revision" : "Captured review checks"}</small></div>
        <div className="merge-gate"><span className="gate-label">Approvals</span><span className="badge" data-tone={status?.reviewState === "approved" ? "success" : status?.reviewState === "changes_requested" ? "error" : "neutral"}>{approvalLabel}</span><small>Required approvals follow repo rules</small></div>
      </div>
      {error && <p className="merge-status-note" role="status">Live branch and approval data unavailable; checks are shown where available. <a href={githubUrl(job)} target="_blank" rel="noreferrer">Check GitHub</a>.</p>}
      {!status && !loading && !error && <p className="merge-status-note">Merge conflict and branch state are not available for this job.</p>}
      {!!checks.length && <ul className="merge-check-list">{checks.slice(0, 5).map((check) => <li key={`${check.name}:${check.url}`}><GithubEvidenceLink title={check.name} url={check.url} /><span className="badge" data-tone={check.conclusion === "success" ? "success" : check.conclusion === "failure" ? "error" : check.status !== "completed" ? "attention" : "neutral"}>{(check.conclusion ?? check.status).replaceAll("_", " ")}</span></li>)}</ul>}
      <p className="merge-status-footnote">GitHub determines whether conflicts, checks, and approvals block merging. <a href={githubUrl(job)} target="_blank" rel="noreferrer">View branch rules ↗</a></p>
    </section>
  );
}
