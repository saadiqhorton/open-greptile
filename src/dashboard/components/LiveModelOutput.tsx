import { useEffect, useRef, useState } from "react";
import { errorMessage, request } from "../api";
import type { Job, LiveModelSnapshot } from "../api";
import { reviewStepLabel } from "../review-steps";

const POLL_MS = 600;
const TEXT_LIMIT = 16_000;

export function LiveModelOutput({ job, active = true, compact = false }: { job: Job; active?: boolean; compact?: boolean }) {
  const [snapshot, setSnapshot] = useState<LiveModelSnapshot>();
  const [error, setError] = useState("");
  const textRef = useRef<HTMLPreElement>(null);
  const running = job.status === "running";
  const polling = running && active;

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

  const text = (snapshot?.text ?? "").slice(-TEXT_LIMIT);

  useEffect(() => {
    const node = textRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [text]);

  const stage = snapshot?.stage ?? job.progress?.stage;
  const stageLabel = reviewStepLabel(stage);
  const waitingMessage = !running
    ? text ? "Live output ended; this review is no longer running." : "This review is not running."
    : error
      ? "Live model output is unavailable."
      : text
        ? "Receiving live model output…"
        : snapshot?.active
          ? `Waiting for model output${stageLabel ? ` during: ${stageLabel}` : ""}…`
          : "Waiting for model output from the worker…";

  return (
    <section className={`live-model${compact ? " live-model-compact" : ""}`} aria-label="Live model output">
      <div className="live-model-heading">
        <h4>Live model output</h4>
        <span className="live-model-stage">{stageLabel ? `Stage: ${stageLabel}` : "Worker-local · unverified"}</span>
      </div>
      <p className="live-model-note">Raw model output, unverified and worker-local. It is never saved to Convex.</p>
      {error && <p className="live-model-error" role="status">Live model output unavailable: {error}</p>}
      {text ? (
        <pre ref={textRef} className="live-model-text" aria-label="Live model output text" tabIndex={0}>{text}</pre>
      ) : (
        <p className="live-model-state" role="status">{waitingMessage}</p>
      )}
      {snapshot?.truncated && <p className="live-model-note">Earlier output was trimmed to keep this preview bounded (last 16,000 characters).</p>}
      {!compact && text && <p className="live-model-note">{waitingMessage}</p>}
    </section>
  );
}
