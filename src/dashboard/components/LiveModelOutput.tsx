import { useEffect, useMemo, useRef, useState } from "react";
import { errorMessage, request } from "../api";
import type { Job, LiveModelSnapshot } from "../api";
import { reviewStepSummary } from "../review-steps";

const POLL_MS = 600;
const TEXT_LIMIT = 16_000;
const TRACE_ENTRY_LIMIT = 280;
const FOLLOW_THRESHOLD = 24;

/** Splits a long raw line at readable breaks without changing any characters. */
function splitLongLine(line: string, limit: number) {
  const chunks: string[] = [];
  let rest = line;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const minimum = Math.floor(limit * 0.5);
    let cut = 0;
    for (let i = window.length - 1; i >= minimum; i--) {
      const char = rest[i]!;
      const next = rest[i + 1];
      if (char === "\n") { cut = i + 1; break; }
      if ((char === "," || char === ";" || char === "." || char === "?" || char === "!") && next !== undefined && /[\s"{}[\]]/.test(next)) { cut = i + 1; break; }
      if ((char === "}" || char === "]") && (next === undefined || /[,\]}]/.test(next))) { cut = i + 1; break; }
    }
    if (!cut) {
      for (let i = window.length - 1; i >= minimum; i--) {
        if (/\s/.test(window[i]!)) { cut = i + 1; break; }
      }
    }
    if (!cut) {
      cut = window.length;
      const last = rest.charCodeAt(cut - 1);
      if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
      if (cut <= 0) cut = window.length;
    }
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Raw model output as escaped text entries; joining the entries returns the input. */
function liveTraceEntries(text: string) {
  if (!text) return [];
  const entries: string[] = [];
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (!line.trim()) {
      if (entries.length) entries[entries.length - 1] += line;
      else entries.push(line);
    } else if (line.length <= TRACE_ENTRY_LIMIT) {
      entries.push(line);
    } else {
      entries.push(...splitLongLine(line, TRACE_ENTRY_LIMIT));
    }
  }
  return entries;
}

export function LiveModelOutput({ job, active = true, compact = false }: { job: Job; active?: boolean; compact?: boolean }) {
  const [snapshot, setSnapshot] = useState<LiveModelSnapshot>();
  const [error, setError] = useState("");
  const [following, setFollowing] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const running = job.status === "running";
  const polling = running && active;

  useEffect(() => {
    setSnapshot(undefined);
    setError("");
    setFollowing(true);
    followRef.current = true;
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
  const entries = useMemo(() => liveTraceEntries(text), [text]);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node || !followRef.current) return;
    node.scrollTop = node.scrollHeight;
  }, [text]);

  function handleScroll() {
    const node = scrollRef.current;
    if (!node) return;
    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight <= FOLLOW_THRESHOLD;
    followRef.current = atBottom;
    setFollowing(atBottom);
  }

  function jumpToLatest() {
    const node = scrollRef.current;
    followRef.current = true;
    setFollowing(true);
    if (node) node.scrollTop = node.scrollHeight;
  }

  const stage = snapshot?.stage ?? job.progress?.stage;
  const stageSummary = reviewStepSummary(stage);
  const state = !running
    ? "complete"
    : error
      ? "error"
      : text
        ? "live"
        : "waiting";
  const stateLabel = state === "complete" ? "Complete" : state === "error" ? "Unavailable" : state === "live" ? "Live" : "Waiting";
  const waitingMessage = !running
    ? text ? "Live output ended; this review is no longer running." : "This review is not running."
    : error
      ? "Live model output is unavailable."
      : text
        ? "Receiving live model output…"
        : snapshot?.active
          ? `Waiting for model output${stageSummary ? ` during: ${stageSummary}` : ""}…`
          : "Waiting for model output from the worker…";

  return (
    <section className={`live-model${compact ? " live-model-compact" : ""}`} aria-label="Live model output" data-state={state}>
      <div className="live-model-heading">
        <h4>Live model output</h4>
        <span className="live-model-status" data-state={state}>{stateLabel}</span>
      </div>
      <p className="live-model-context">
        <span className="live-model-stage">{stageSummary ?? "Waiting for stage update"}</span>
        {snapshot?.attempt && snapshot.attempt > 1 && <span className="live-model-meta">Attempt {snapshot.attempt}</span>}
        <span className="live-model-meta">Worker-local · unverified</span>
      </p>
      <p className="live-model-note">Raw model output, unverified and worker-local. It is never saved to Convex.</p>
      <p className="live-model-state" role="status">{waitingMessage}</p>
      {error && <p className="live-model-error" role="status">Live model output unavailable: {error}</p>}
      {text ? (
        <>
          <div ref={scrollRef} className="live-model-scroll" role="region" aria-label="Live model output text" tabIndex={0} onScroll={handleScroll}>
            <ol className="live-model-trace" aria-label="Model output trace">
              {entries.map((entry, index) => (
                <li className="live-model-entry" key={index}>
                  <span className="live-model-entry-index" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
                  <span className="live-model-entry-text">{entry}</span>
                </li>
              ))}
            </ol>
          </div>
          {(!following || !compact) && (
            <div className="live-model-follow">
              {following
                ? <span className="live-model-note">Following latest output</span>
                : <button type="button" className="button secondary live-model-jump" onClick={jumpToLatest}>Jump to latest <span aria-hidden="true">↓</span></button>}
            </div>
          )}
        </>
      ) : (
        <p className="live-model-note">Output will appear here as the worker streams it.</p>
      )}
      {snapshot?.truncated && <p className="live-model-note">Earlier output was trimmed to keep this preview bounded (last 16,000 characters).</p>}
    </section>
  );
}
