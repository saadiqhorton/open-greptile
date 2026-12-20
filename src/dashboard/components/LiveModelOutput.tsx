import { useEffect, useMemo, useState } from "react";
import { errorMessage, request } from "../api";
import type { Job, LiveModelSnapshot } from "../api";
import { buildLiveTrace, formatElapsed } from "../live-trace";
import { reviewStepSummary } from "../review-steps";

const POLL_MS = 600;
const RECENT_PARAGRAPH_LIMIT = 3;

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
  const trace = useMemo(() => buildLiveTrace(reasoningRaw, contentRaw), [reasoningRaw, contentRaw]);
  const paragraphs = trace.paragraphs;
  const latest = paragraphs.at(-1);
  const recent = paragraphs.slice(0, -1).slice(-RECENT_PARAGRAPH_LIMIT);
  const hasOutput = Boolean(reasoningRaw || contentRaw);

  const phase = snapshot?.phase ?? (contentRaw ? "content" : reasoningRaw ? "reasoning" : "waiting");
  const repairAttempt = snapshot?.repairAttempt ?? 0;
  const repairing = running && phase === "repairing" && repairAttempt > 0;
  const state = !running
    ? "complete"
    : error
      ? "error"
      : repairing
        ? "repair"
        : hasOutput
          ? "live"
          : "waiting";
  const stateLabel = state === "complete" ? "Complete" : state === "error" ? "Unavailable" : state === "repair" ? "Repairing" : state === "live" ? "Live" : "Waiting";

  const stage = snapshot?.stage ?? job.progress?.stage;
  const stageSummary = reviewStepSummary(stage);
  const attempt = snapshot?.attempt ?? job.attempts;
  const startedAt = snapshot?.startedAt ?? job.updatedAt ?? job.createdAt;
  const elapsed = running ? formatElapsed(now - startedAt) : undefined;

  const waitingMessage = !running
    ? hasOutput ? "Live output ended; this review is no longer running." : "This review is not running."
    : error
      ? "Live model output is unavailable."
      : repairing
        ? `Repair attempt ${repairAttempt}: the previous response was rejected by validation; rewriting the review…`
        : phase === "reasoning"
          ? "Model is thinking through the change…"
          : phase === "content"
            ? "Model is writing the review…"
            : snapshot?.active
              ? `Waiting for model output${stageSummary ? ` during: ${stageSummary}` : ""}…`
              : "Waiting for model output from the worker…";

  const nowLabel = repairing
    ? "Repairing draft"
    : latest
      ? latest.kind === "reasoning" ? "Current thought" : `Review draft · ${latest.label}`
      : state === "waiting" ? "Waiting for output" : "Current activity";
  const nowKind = repairing ? "repair" : latest?.kind ?? "waiting";
  const emptyNowText = !running
    ? "Review finished."
    : error
      ? "Live output is unavailable right now."
      : repairing
        ? "Waiting for the corrected response to start…"
        : snapshot?.active
          ? "Waiting for the first complete sentence or paragraph…"
          : "Waiting for the worker to start streaming model output…";

  const repairSuffix = repairAttempt > 0 ? ` · repair attempt ${repairAttempt}` : "";
  const rawChars = reasoningRaw.length + contentRaw.length;

  return (
    <section className={`live-model${compact ? " live-model-compact" : ""}`} aria-label="Live model output" data-state={state} data-phase={phase}>
      <div className="live-model-heading">
        <h4>Live model output</h4>
        <span className="live-model-status" data-state={state}>{stateLabel}</span>
      </div>
      <p className="live-model-context">
        <span className="live-model-stage">{stageSummary ?? "Waiting for stage update"}</span>
        {elapsed !== undefined && <span className="live-model-meta">Elapsed {elapsed}</span>}
        {attempt !== undefined && <span className="live-model-meta">Attempt {attempt}</span>}
        {repairAttempt > 0 && <span className="live-model-meta">Repair {repairAttempt}</span>}
        <span className="live-model-meta">Worker-local · unverified</span>
      </p>
      <p className="live-model-note">Raw model output, unverified and worker-local. It is never saved to Convex.</p>
      <p className="live-model-state" role="status">{waitingMessage}</p>
      {error && <p className="live-model-error" role="status">Live model output unavailable: {error}</p>}

      <div className="live-now" data-kind={nowKind}>
        <p className="live-now-eyebrow">{nowLabel}</p>
        {latest ? <p className="live-now-text">{latest.text}</p> : <p className="live-now-empty">{emptyNowText}</p>}
      </div>

      {recent.length > 0 && (
        <ol className="live-recent" aria-label="Recent live paragraphs">
          {recent.map((paragraph, index) => (
            <li key={`${paragraph.kind}-${index}`}>
              <span className="live-recent-kind">{paragraph.kind === "reasoning" ? "Thinking" : paragraph.label}</span>
              <p className="live-recent-text">{paragraph.text}</p>
            </li>
          ))}
        </ol>
      )}

      {snapshot?.truncated && <p className="live-model-note">Earlier output was trimmed to keep this preview bounded.</p>}

      <details className="live-raw">
        <summary>
          <span>Full raw trace</span>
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
