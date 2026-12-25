import { useEffect, useMemo, useState } from "react";
import { errorMessage, request } from "../api";
import type { Job, LiveModelSnapshot } from "../api";
import { severityLabel } from "../format";
import { buildLiveDraft, formatElapsed, type LiveDraftFinding } from "../live-trace";

const POLL_MS = 600;
const LIVE_DIFF_LIMIT = 12_000;
/** Stable fallback so memoised values keyed on file lists don't recompute on every render. */
const NO_FILES: string[] = [];

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

type LiveState = "waiting" | "working" | "drafting" | "repair" | "stalled" | "complete" | "error";

const STATE_LABELS: Record<LiveState, string> = {
  waiting: "Waiting",
  working: "Reviewing",
  drafting: "Drafting",
  repair: "Updating draft",
  stalled: "Stalled",
  complete: "Finished",
  error: "Reconnecting",
};

/** Owns the once-a-second clock so the review surface itself does not re-render every second. */
function LiveElapsed({ startedAt, active }: { startedAt: number; active: boolean }) {
  const now = useNow(active);
  const elapsed = formatElapsed(now - startedAt);
  return <span className="live-elapsed" aria-label={`Elapsed ${elapsed}`}>{elapsed}</span>;
}

function mergeFindings(streamed: LiveDraftFinding[], progress?: LiveModelSnapshot["reviewerProgress"]): LiveDraftFinding[] {
  const byLocation = new Map<string, LiveDraftFinding>();
  for (const [index, finding] of (progress?.draftFindings ?? []).entries()) {
    byLocation.set(`${finding.path}:${finding.line}:${finding.title}`, {
      index: index + 1,
      path: finding.path,
      line: finding.line,
      severity: finding.severity,
      title: finding.title,
      detail: finding.body,
      suggestion: finding.suggestion,
    });
  }
  for (const finding of streamed) {
    const key = finding.path && finding.line !== undefined && finding.title
      ? `${finding.path}:${finding.line}:${finding.title}`
      : `stream:${finding.index}`;
    byLocation.set(key, { ...byLocation.get(key), ...finding });
  }
  return [...byLocation.values()];
}

export function LiveModelOutput({ job, active = true, compact = false }: { job: Job; active?: boolean; compact?: boolean }) {
  const [snapshot, setSnapshot] = useState<LiveModelSnapshot>();
  const [error, setError] = useState("");
  const running = job.status === "running";
  const polling = running && active;

  useEffect(() => {
    setSnapshot(undefined);
    setError("");
    window.sessionStorage.removeItem(`open-greptile:live-notes:${job.id}`);
  }, [job.id]);

  useEffect(() => {
    if (!polling) return;
    let cancelled = false;
    let timer: number | undefined;
    let controller: AbortController | undefined;
    const poll = async () => {
      controller = new AbortController();
      try {
        const result = await request<LiveModelSnapshot>(`/api/reviews/${encodeURIComponent(job.id)}/live`, { signal: controller.signal });
        if (!cancelled) {
          setSnapshot(result);
          setError("");
        }
      } catch (reason) {
        if (!cancelled && !controller.signal.aborted) setError(errorMessage(reason));
      } finally {
        if (!cancelled) timer = window.setTimeout(() => void poll(), POLL_MS);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      controller?.abort();
    };
  }, [job.id, polling]);

  const contentRaw = snapshot?.content ?? "";
  const streamedDraft = useMemo(() => buildLiveDraft(contentRaw), [contentRaw]);
  const reviewerProgress = snapshot?.reviewerProgress;
  const findings = useMemo(() => mergeFindings(streamedDraft.findings, reviewerProgress), [streamedDraft.findings, reviewerProgress]);
  const hasDraft = streamedDraft.hasContent || findings.length > 0;
  const modelStage = (snapshot?.stage ?? job.progress?.stage) === "model";
  const now = useNow(polling && modelStage);
  const lastActivityAt = snapshot?.lastActivityAt ?? 0;
  const secondsSinceActivity = lastActivityAt > 0 ? Math.max(0, Math.floor((now - lastActivityAt) / 1000)) : undefined;
  const stalled = modelStage && secondsSinceActivity !== undefined && secondsSinceActivity >= 30;
  const repairing = modelStage && snapshot?.phase === "repairing" && !hasDraft;
  const state: LiveState = !running
    ? "complete"
    : error
      ? "error"
      : stalled
        ? "stalled"
        : repairing
          ? "repair"
          : hasDraft
            ? "drafting"
            : modelStage && secondsSinceActivity !== undefined
              ? "working"
              : "waiting";

  // Only this attempt's start time belongs to the current live snapshot.
  const startedAt = snapshot?.active && snapshot.startedAt > 0 ? snapshot.startedAt : job.updatedAt ?? job.createdAt;
  const activeFiles = reviewerProgress?.activeFiles ?? NO_FILES;
  const reviewedFiles = reviewerProgress?.reviewedFiles ?? NO_FILES;
  const totalFiles = reviewerProgress?.totalFiles ?? 0;
  const coveredCount = Math.min(totalFiles, reviewerProgress?.reviewedFileCount ?? new Set(reviewedFiles).size);
  const activeDiff = reviewerProgress?.activeDiffs.find((diff) => activeFiles.includes(diff.path)) ?? reviewerProgress?.activeDiffs[0];
  const diffText = activeDiff?.diff ?? "";
  const diffTruncated = diffText.length > LIVE_DIFF_LIMIT;
  const shownDiff = diffTruncated ? diffText.slice(0, LIVE_DIFF_LIMIT) : diffText;

  const headline = state === "complete"
    ? "Review finished"
    : state === "error"
      ? "Lost contact with the reviewer"
      : state === "stalled"
        ? `No reviewer activity for ${secondsSinceActivity}s`
        : state === "repair"
          ? "Updating the review draft"
          : state === "drafting"
            ? findings.length > 0 ? `Drafting the review · ${findings.length} ${findings.length === 1 ? "finding" : "findings"}` : "Drafting the review"
            : state === "working"
              ? activeFiles.length === 1 ? `Examining ${activeFiles[0]}` : activeFiles.length > 1 ? `Examining ${activeFiles.length} changed files` : "Examining changed code"
              : "Waiting for the reviewer to start";

  const detail = state === "error"
    ? `${error.replace(/\.$/, "")}. Reconnecting automatically.`
    : state === "stalled"
      ? "The review has stopped reporting activity."
      : state === "waiting"
        ? "The reviewer’s work will appear here as it begins."
        : (state === "working" || state === "repair") && secondsSinceActivity !== undefined
          ? `Last reviewer activity ${secondsSinceActivity}s ago.`
          : state === "complete" && hasDraft
            ? "This draft is unverified until the saved review is available."
            : undefined;

  const fileRows = useMemo(() => {
    const rows = new Map<string, "active" | "reviewed" | "waiting">();
    for (const path of reviewerProgress?.files ?? []) rows.set(path, "waiting");
    for (const path of reviewedFiles) rows.set(path, "reviewed");
    for (const path of activeFiles) rows.set(path, "active");
    for (const diff of reviewerProgress?.activeDiffs ?? []) if (!rows.has(diff.path)) rows.set(diff.path, "active");
    return [...rows.entries()];
  }, [activeFiles, reviewedFiles, reviewerProgress?.activeDiffs, reviewerProgress?.files]);

  return (
    <section className={`live-model${compact ? " live-model-compact" : ""}`} aria-label="Live reviewer work" data-state={state}>
      <header className="live-model-head">
        <h4>Reviewer activity</h4>
        <span className="live-model-status" data-state={state}>{STATE_LABELS[state]}</span>
      </header>

      <div className="live-now" data-state={state}>
        <div className="live-now-line">
          <p className="live-model-state" role="status">{headline}</p>
          {running && <LiveElapsed startedAt={startedAt} active={polling} />}
        </div>
        {detail && <p className={state === "error" ? "live-model-error" : "live-now-detail"}>{detail}</p>}
      </div>

      <div className="live-review-work">
        <section className="live-review-coverage" aria-label="Changed file coverage">
          <div className="live-review-section-head">
            <h5>Changed files</h5>
            {totalFiles > 0 && <span className="live-review-count">{coveredCount} of {totalFiles} reviewed</span>}
          </div>
          {totalFiles > 0 && <progress className="live-review-meter" aria-label="Changed files reviewed" max={totalFiles} value={coveredCount} />}
          {fileRows.length > 0 ? (
            <ul className="live-review-file-list">
              {fileRows.map(([path, status]) => (
                <li key={path} data-state={status}>
                  <span className="live-review-file-dot" aria-hidden="true" />
                  <code>{path}</code>
                  <span className="live-review-file-state">{status === "active" ? "Reviewing" : status === "reviewed" ? "Reviewed" : "Waiting"}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="live-review-empty">Changed-file coverage will appear as the reviewer inspects the PR.</p>
          )}

          {activeDiff && (
            <div className="live-active-diff">
              <div className="live-active-diff-head"><code>{activeDiff.path}</code><span>Current change</span></div>
              <pre aria-label={`Current diff for ${activeDiff.path}`}><code>{shownDiff}</code></pre>
              {diffTruncated && <p className="live-review-empty">Showing the first {LIVE_DIFF_LIMIT.toLocaleString()} characters of this active diff.</p>}
            </div>
          )}
        </section>

        <section className="live-review-draft" aria-label="Draft review findings">
          <div className="live-review-section-head">
            <h5>Draft findings</h5>
            <span className="live-draft-badge">Unverified</span>
          </div>
          {streamedDraft.summary && <p className="live-draft-summary-text">{streamedDraft.summary}</p>}
          {findings.length > 0 ? (
            <ol className="live-draft-findings">
              {findings.map((finding) => {
                const sev = finding.severity ? severityLabel(finding.severity) : undefined;
                const location = finding.path
                  ? `${finding.path}${finding.line !== undefined ? `:${finding.line}` : ""}`
                  : finding.line !== undefined ? `line ${finding.line}` : undefined;
                return (
                  <li className="live-draft-finding" key={`${finding.path ?? ""}:${finding.line ?? ""}:${finding.title ?? finding.index}`}>
                    <div className="live-draft-finding-head">
                      {sev && <span className="sev" data-severity={sev.code}>{sev.code ? `${sev.code} ${sev.word}` : sev.word}</span>}
                      {finding.title && <h6 className="live-draft-finding-title">{finding.title}</h6>}
                    </div>
                    {location && <code className="live-draft-location">{location}</code>}
                    {finding.detail && <p className="live-draft-finding-detail">{finding.detail}</p>}
                    {finding.suggestion && (
                      <div className="live-draft-finding-suggestion">
                        <span>Suggested fix</span>
                        <pre>{finding.suggestion}</pre>
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="live-review-empty">No draft findings yet. Findings will appear here as the reviewer produces them.</p>
          )}
        </section>
      </div>

      <p className="live-model-note">Draft findings are unverified until the review is saved. Live review data stays on this worker.</p>
    </section>
  );
}
