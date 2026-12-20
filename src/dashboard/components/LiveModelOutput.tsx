import { useEffect, useMemo, useState } from "react";
import { errorMessage, request } from "../api";
import type { Job, LiveModelSnapshot } from "../api";
import { severityLabel } from "../format";
import { buildLiveDraft, formatElapsed } from "../live-trace";
import { reviewStepSummary } from "../review-steps";

const POLL_MS = 600;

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

type LiveState = "waiting" | "analyzing" | "drafting" | "repair" | "complete" | "error";

const STATE_LABELS: Record<LiveState, string> = {
  waiting: "Waiting",
  analyzing: "Analyzing",
  drafting: "Drafting",
  repair: "Repairing",
  complete: "Complete",
  error: "Unavailable",
};

export function LiveModelOutput({ job, active = true, compact = false }: { job: Job; active?: boolean; compact?: boolean }) {
  const [snapshot, setSnapshot] = useState<LiveModelSnapshot>();
  const [error, setError] = useState("");
  const running = job.status === "running";
  const polling = running && active;
  const now = useNow(polling);

  useEffect(() => {
    setSnapshot(undefined);
    setError("");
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

  const reasoningRaw = snapshot?.reasoning ?? "";
  const contentRaw = snapshot?.content ?? "";
  const draft = useMemo(() => buildLiveDraft(contentRaw), [contentRaw]);
  const rawChars = reasoningRaw.length + contentRaw.length;
  const hasOutput = rawChars > 0;

  const phase = snapshot?.phase ?? (contentRaw ? "content" : reasoningRaw ? "reasoning" : "waiting");
  const repairAttempt = snapshot?.repairAttempt ?? 0;
  const repairing = running && phase === "repairing" && repairAttempt > 0;
  const state: LiveState = !running
    ? "complete"
    : error
      ? "error"
      : repairing
        ? "repair"
        : phase === "reasoning"
          ? "analyzing"
          : phase === "content"
            ? "drafting"
            : "waiting";
  const stateLabel = STATE_LABELS[state];

  const stage = snapshot?.stage ?? job.progress?.stage;
  const stageSummary = reviewStepSummary(stage);
  const attempt = snapshot?.attempt ?? job.attempts;
  const startedAt = snapshot?.startedAt ?? job.updatedAt ?? job.createdAt;
  const elapsed = running ? formatElapsed(now - startedAt) : undefined;
  const stageElapsed = running && snapshot?.stageStartedAt !== undefined
    ? formatElapsed(now - snapshot.stageStartedAt)
    : undefined;

  const streamActivity = state === "error"
    ? "Stream unavailable"
    : state === "complete"
      ? hasOutput ? "Stream ended" : "No stream"
      : state === "repair"
        ? "Waiting for corrected response"
        : contentRaw
          ? `Draft ${contentRaw.length.toLocaleString()} chars${reasoningRaw ? ` · reasoning ${reasoningRaw.length.toLocaleString()}` : ""}`
          : reasoningRaw
            ? `Reasoning ${reasoningRaw.length.toLocaleString()} chars`
            : snapshot?.active
              ? "Stream idle"
              : "Waiting for worker";
  const streamActive = (state === "analyzing" || state === "drafting") && hasOutput;

  const statusMessage = !running
    ? hasOutput ? "Live output ended; this review is no longer running." : "This review is not running."
    : error
      ? "Live model output is unavailable."
      : repairing
        ? `Repair attempt ${repairAttempt}: the previous response was rejected by validation; rewriting the review…`
        : phase === "reasoning"
          ? "Analyzing the change…"
          : phase === "content"
            ? "Writing the review draft…"
            : snapshot?.active
              ? `Waiting for model output${stageSummary ? ` during: ${stageSummary}` : ""}…`
              : "Waiting for model output from the worker…";

  const repairSuffix = repairAttempt > 0 ? ` · repair attempt ${repairAttempt}` : "";

  return (
    <section className={`live-model${compact ? " live-model-compact" : ""}`} aria-label="Live model output" data-state={state} data-phase={phase}>
      <div className="live-model-heading">
        <h4>Live model output</h4>
        <span className="live-model-status" data-state={state}>{stateLabel}</span>
      </div>

      <div className="live-status-card" data-state={state}>
        <p className="live-model-state" role="status">{statusMessage}</p>
        <dl className="live-telemetry live-model-context" aria-label="Live review telemetry">
          <div>
            <dt>Stage</dt>
            <dd className="live-model-stage">{stageSummary ?? "Waiting for stage update"}</dd>
          </div>
          {elapsed !== undefined && (
            <div>
              <dt>Elapsed</dt>
              <dd className="live-model-meta">{elapsed}</dd>
            </div>
          )}
          {stageElapsed !== undefined && (
            <div>
              <dt>Stage time</dt>
              <dd className="live-model-meta">{stageElapsed}</dd>
            </div>
          )}
          {attempt !== undefined && (
            <div>
              <dt>Attempt</dt>
              <dd className="live-model-meta">{attempt}</dd>
            </div>
          )}
          {repairAttempt > 0 && (
            <div>
              <dt>Repair</dt>
              <dd className="live-model-meta">{repairAttempt}</dd>
            </div>
          )}
          <div>
            <dt>Stream</dt>
            <dd className="live-model-meta live-stream-activity" data-active={streamActive}>{streamActivity}</dd>
          </div>
        </dl>
      </div>

      <p className="live-model-note">Worker-local and unverified. Raw streams stay on this worker and are never saved to Convex.</p>
      {error && <p className="live-model-error" role="status">Live model output unavailable: {error}</p>}

      {draft.hasContent && (
        <section className="live-draft" aria-label="Live review draft">
          <div className="live-draft-heading">
            <h5>Live draft</h5>
            <span className="live-draft-badge">Progressive · unverified</span>
          </div>
          {draft.summary && (
            <div className="live-draft-summary">
              <p className="eyebrow">Summary</p>
              <p className="live-draft-summary-text">{draft.summary}</p>
            </div>
          )}
          {draft.findings.length > 0 && (
            <ol className="live-draft-findings" aria-label="Draft findings">
              {draft.findings.map((finding) => {
                const sev = finding.severity ? severityLabel(finding.severity) : undefined;
                const location = finding.path
                  ? `${finding.path}${finding.line !== undefined ? `:${finding.line}` : ""}`
                  : finding.line !== undefined ? `line ${finding.line}` : undefined;
                return (
                  <li className="live-draft-finding" key={finding.index}>
                    {(sev || location) && (
                      <div className="live-draft-finding-head">
                        {sev && <span className="sev" data-severity={sev.code}>{sev.code ? `${sev.code} ${sev.word}` : sev.word}</span>}
                        {location && <code className="live-draft-location">{location}</code>}
                      </div>
                    )}
                    <div className="live-draft-finding-body">
                      {finding.title && <h6 className="live-draft-finding-title">{finding.title}</h6>}
                      {finding.detail && <p className="live-draft-finding-detail">{finding.detail}</p>}
                      {finding.suggestion && (
                        <pre className="live-draft-finding-suggestion"><b>Suggested fix</b><span>{finding.suggestion}</span></pre>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      )}

      {snapshot?.truncated && <p className="live-model-note live-model-truncated">Earlier output was trimmed to keep this preview bounded.</p>}

      <details className="live-raw">
        <summary>
          <span>Raw trace &amp; reasoning</span>
          <span className="live-raw-count">{rawChars.toLocaleString()} chars</span>
        </summary>
        <div className="live-raw-body" role="region" aria-label="Full raw model trace">
          {reasoningRaw && (
            <section className="live-raw-section" aria-label="Raw reasoning">
              <h5>Reasoning{repairSuffix}</h5>
              <pre className="live-raw-text">{reasoningRaw}</pre>
            </section>
          )}
          {contentRaw && (
            <section className="live-raw-section" aria-label="Raw model content">
              <h5>Model content{repairSuffix}</h5>
              <pre className="live-raw-text">{contentRaw}</pre>
            </section>
          )}
          {!reasoningRaw && !contentRaw && <p className="live-model-note">No raw output has arrived yet.</p>}
        </div>
      </details>
    </section>
  );
}
