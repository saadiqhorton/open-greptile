import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { errorMessage, request } from "../api";
import type { Job, LiveModelSnapshot } from "../api";
import { severityLabel } from "../format";
import { buildLiveDraft, digestReasoning, formatClock, formatElapsed, noteSegments } from "../live-trace";
import { reviewStepSummary } from "../review-steps";

const POLL_MS = 600;
/** Newest notes shown until "Show all"; the rest stay one click away, never in a nested scroller. */
const RECENT_NOTES = 5;
const RECENT_NOTES_COMPACT = 3;
const MAX_NOTES = 300;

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
  complete: "Finished",
  error: "Reconnecting",
};

type TimelineItem =
  | { kind: "note"; key: string; text: string; at: number }
  | { kind: "repair"; key: string; attempt: number; at: number };

/**
 * Keeps every readable note seen during this run. The worker only holds the
 * newest 8,000 characters, so notes that scroll out of that window stay here.
 * Times are when this dashboard first received the note.
 */
interface TimelineStore {
  jobId: string;
  seen: Set<string>;
  items: TimelineItem[];
  repair: number;
  seq: number;
}

const TIMELINE_KEY = "open-greptile:live-notes:";

/**
 * The worker only keeps the newest part of the stream, so a refresh would lose the
 * earlier notes. The notes this tab has already seen are kept in sessionStorage per
 * review; storage that is blocked or full just means they are not restored.
 */
function restoreTimeline(jobId: string): TimelineStore {
  let items: TimelineItem[] = [];
  let repair = 0;
  let seq = 0;
  try {
    const raw = window.sessionStorage.getItem(TIMELINE_KEY + jobId);
    const parsed = raw ? JSON.parse(raw) as { items?: unknown; repair?: unknown; seq?: unknown } : undefined;
    if (parsed && Array.isArray(parsed.items) && typeof parsed.repair === "number" && typeof parsed.seq === "number") {
      items = parsed.items as TimelineItem[];
      repair = parsed.repair;
      seq = parsed.seq;
    }
  } catch {
    items = [];
  }
  // Only notes after the last repair marker count as seen for the current attempt.
  const seen = new Set<string>();
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.kind === "repair") break;
    seen.add(item.text);
  }
  return { jobId, seen, items, repair, seq };
}

function saveTimeline(state: TimelineStore) {
  try {
    window.sessionStorage.setItem(TIMELINE_KEY + state.jobId, JSON.stringify({ items: state.items, repair: state.repair, seq: state.seq }));
  } catch {
    // Storage can be full or blocked; the timeline still works for this visit.
  }
}

function useTimeline(jobId: string, reasoning: string, truncated: boolean, repairAttempt: number) {
  const store = useRef<TimelineStore | undefined>(undefined);
  const [items, setItems] = useState<TimelineItem[]>(() => restoreTimeline(jobId).items);
  const digest = useMemo(() => digestReasoning(reasoning, { truncated }), [reasoning, truncated]);

  useEffect(() => {
    let changed = false;
    if (!store.current || store.current.jobId !== jobId) {
      store.current = restoreTimeline(jobId);
      changed = true;
    }
    const state = store.current;
    const now = Date.now();
    if (repairAttempt > state.repair) {
      state.repair = repairAttempt;
      state.seen = new Set();
      state.items.push({ kind: "repair", key: `repair-${repairAttempt}`, attempt: repairAttempt, at: now });
      changed = true;
    }
    for (const text of digest.notes) {
      if (state.seen.has(text)) continue;
      state.seen.add(text);
      state.items.push({ kind: "note", key: `${state.repair}-${state.seq++}`, text, at: now });
      changed = true;
    }
    if (state.items.length > MAX_NOTES) state.items.splice(0, state.items.length - MAX_NOTES);
    if (changed) {
      setItems([...state.items]);
      saveTimeline(state);
    }
  }, [jobId, digest, repairAttempt]);

  return { items, files: digest.files };
}

function NoteText({ text }: { text: string }) {
  return <>{noteSegments(text).map((part, index) => part.code ? <code key={index}>{part.text}</code> : <span key={index}>{part.text}</span>)}</>;
}

function NotesTitle({ count }: { count: number }) {
  return (
    <span className="live-notes-title">
      Model notes
      {count > 0 && <span className="live-notes-count">{count}</span>}
    </span>
  );
}

/** Memoized so a poll that adds one note does not re-render every note already on screen. */
const NoteRow = memo(function NoteRow({ item, startedAt, latest }: { item: TimelineItem; startedAt: number; latest: boolean }) {
  if (item.kind === "repair") {
    return (
      <li className="live-note live-note-repair">
        <span className="live-note-time">{formatClock(item.at - startedAt)}</span>
        <span className="live-note-text">Repair attempt {item.attempt} started</span>
      </li>
    );
  }
  return (
    <li className="live-note" data-latest={latest ? "true" : undefined}>
      <span className="live-note-time">{formatClock(item.at - startedAt)}</span>
      <span className="live-note-text"><NoteText text={item.text} /></span>
    </li>
  );
});

/** Owns the once-a-second clock so only this label re-renders every second, not the whole panel. */
function LiveElapsed({ startedAt, active }: { startedAt: number; active: boolean }) {
  const now = useNow(active);
  const elapsed = formatElapsed(now - startedAt);
  return <span className="live-elapsed" aria-label={`Elapsed ${elapsed}`}>{elapsed}</span>;
}

export function LiveModelOutput({ job, active = true, compact = false }: { job: Job; active?: boolean; compact?: boolean }) {
  const [snapshot, setSnapshot] = useState<LiveModelSnapshot>();
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);
  // Follow mode: the notes list stays pinned to its newest note until the reader scrolls up.
  const [following, setFollowing] = useState(true);
  const listRef = useRef<HTMLOListElement>(null);
  const running = job.status === "running";
  const polling = running && active;
  const listId = `live-notes-${useId()}`;

  useEffect(() => {
    setSnapshot(undefined);
    setError("");
    setShowAll(false);
    setFollowing(true);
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
  const truncated = snapshot?.truncated ?? false;
  const repairAttempt = snapshot?.repairAttempt ?? 0;
  const draft = useMemo(() => buildLiveDraft(contentRaw), [contentRaw]);
  const { items, files } = useTimeline(job.id, reasoningRaw, truncated, repairAttempt);
  const rawChars = reasoningRaw.length + contentRaw.length;
  const hasOutput = rawChars > 0;

  const phase = snapshot?.phase ?? (contentRaw ? "content" : reasoningRaw ? "reasoning" : "waiting");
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

  const stage = snapshot?.stage ?? job.progress?.stage;
  const attempt = snapshot?.attempt ?? job.attempts;
  // Only an active snapshot's start time belongs to this attempt; a waiting snapshot may carry 0 or an old attempt's time.
  const startedAt = snapshot?.active && snapshot.startedAt > 0 ? snapshot.startedAt : job.updatedAt ?? job.createdAt;

  const findingCount = draft.findings.length;
  const headline = state === "complete"
    ? hasOutput ? "Model output ended" : "This review is not running"
    : state === "error"
      ? "Lost contact with the worker"
      : state === "repair"
        ? "Rewriting a rejected response"
        : state === "analyzing"
          ? "Reading the change"
          : state === "drafting"
            ? findingCount > 0 ? `Writing the review · ${findingCount} ${findingCount === 1 ? "finding" : "findings"} so far` : "Writing the review"
            : "Waiting for the model";

  const detail = state === "error"
    ? `${error.replace(/\.$/, "")}. Retrying automatically.`
    : state === "repair"
      ? `Validation rejected the last response, so the model is on repair attempt ${repairAttempt}.`
      : state === "waiting"
        ? snapshot?.active ? `Its output appears here as soon as it starts${reviewStepSummary(stage) ? ` (now on ${reviewStepSummary(stage)!.toLowerCase()})` : ""}.` : "Waiting for the worker to start streaming."
        : state === "complete" && hasOutput
          ? "This review is no longer running."
          : undefined;

  // The progress list beside this panel already names the stage; only add what it does not show.
  const context = [
    attempt !== undefined && attempt > 1 ? `Attempt ${attempt}` : undefined,
    repairAttempt > 0 ? `repair ${repairAttempt}` : undefined,
  ].filter(Boolean).join(" · ");

  // Once the draft is streaming it is the main content; earlier notes step back.
  const limit = compact || draft.hasContent ? RECENT_NOTES_COMPACT : RECENT_NOTES;
  const canToggle = items.length > limit;
  const hidden = showAll ? 0 : Math.max(0, items.length - limit);
  const visibleItems = items.slice(hidden);
  const latestKey = items.at(-1)?.key;
  const notesLive = state === "analyzing";
  const showNotes = items.length > 0 || state === "analyzing";
  const shownFiles = files.slice(0, compact ? 3 : 6);

  // Keep the newest note in view while following; new notes and expanding the list both land at the bottom.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (following && list) list.scrollTop = list.scrollHeight;
  }, [following, visibleItems.length, latestKey]);

  return (
    <section className={`live-model${compact ? " live-model-compact" : ""}`} aria-label="Live model output" data-state={state} data-phase={phase}>
      <header className="live-model-head">
        <h4>Live model output</h4>
        <span className="live-model-status" data-state={state}>{STATE_LABELS[state]}</span>
      </header>

      <div className="live-now" data-state={state}>
        <div className="live-now-line">
          <p className="live-model-state" role="status">{headline}</p>
          {running && <LiveElapsed startedAt={startedAt} active={polling} />}
        </div>
        {context && <p className="live-model-context">{context}</p>}
        {detail && <p className={state === "error" ? "live-model-error" : "live-now-detail"}>{detail}</p>}
      </div>

      {/* Secondary controls sit above the streaming content so they never shift under the pointer. */}
      {hasOutput && <details className="live-raw">
        <summary>
          <span>Show raw model output</span>
          <span className="live-raw-count">{rawChars.toLocaleString()} chars</span>
        </summary>
        <div className="live-raw-body" role="region" aria-label="Full raw model trace" tabIndex={0}>
          {truncated && <p className="live-model-truncated">Earlier output was trimmed; this shows the newest 8,000 characters of each stream.</p>}
          {reasoningRaw && (
            <section className="live-raw-section" aria-label="Raw reasoning">
              <h5>Reasoning{repairAttempt > 0 ? ` · repair attempt ${repairAttempt}` : ""}</h5>
              <pre className="live-raw-text">{reasoningRaw}</pre>
            </section>
          )}
          {contentRaw && (
            <section className="live-raw-section" aria-label="Raw model content">
              <h5>Response{repairAttempt > 0 ? ` · repair attempt ${repairAttempt}` : ""}</h5>
              <pre className="live-raw-text">{contentRaw}</pre>
            </section>
          )}
        </div>
      </details>}
      {showNotes && (
        <section className="live-notes" aria-label="Model notes">
          {/* The toggle lives in this fixed header row: notes only ever grow below it, so it never moves while the model streams. */}
          <h5 className="live-notes-head">
            {canToggle ? (
              <button
                type="button"
                className="live-notes-toggle"
                aria-expanded={showAll}
                aria-controls={listId}
                onClick={() => setShowAll((value) => !value)}
              >
                <NotesTitle count={items.length} />
                <span className="live-notes-action">
                  {showAll ? "Show recent" : "Show all"}
                  <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14"><path d={showAll ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"} /></svg>
                </span>
              </button>
            ) : (
              <span className="live-notes-static"><NotesTitle count={items.length} /></span>
            )}
          </h5>
          {items.length === 0 ? (
            <p className="live-notes-empty">The model is reasoning. Its complete sentences appear here; code and partial lines stay in the raw output.</p>
          ) : (
            <div className="live-notes-viewport">
            <ol
              className="live-notes-list"
              id={listId}
              ref={listRef}
              tabIndex={0}
              aria-label="Model notes, newest last"
              onScroll={(event) => {
                const list = event.currentTarget;
                setFollowing(list.scrollHeight - list.scrollTop - list.clientHeight < 24);
              }}
            >
              {visibleItems.map((item) => (
                <NoteRow key={item.key} item={item} startedAt={startedAt} latest={item.key === latestKey && notesLive} />
              ))}
            </ol>
            {!following && (
              <button type="button" className="live-notes-jump" onClick={() => setFollowing(true)}>
                Jump to latest
                <svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14"><path d="M4 6l4 4 4-4" /></svg>
              </button>
            )}
            </div>
          )}
          {shownFiles.length > 0 && (
            <p className="live-files">
              <span>Mentioned</span>
              {shownFiles.map((file) => <code key={file} title={file}>{file.split("/").at(-1)}</code>)}
            </p>
          )}
        </section>
      )}

      {draft.hasContent && (
        <section className="live-draft" aria-label="Live review draft">
          <div className="live-draft-heading">
            <h5>Live draft</h5>
            <span className="live-draft-badge">{draft.pending && running ? "Still writing · unverified" : "Unverified until saved"}</span>
          </div>
          {draft.summary && <p className="live-draft-summary-text">{draft.summary}</p>}
          {draft.findings.length > 0 && (
            <ol className="live-draft-findings" aria-label="Draft findings">
              {draft.findings.map((finding) => {
                const sev = finding.severity ? severityLabel(finding.severity) : undefined;
                const location = finding.path
                  ? `${finding.path}${finding.line !== undefined ? `:${finding.line}` : ""}`
                  : finding.line !== undefined ? `line ${finding.line}` : undefined;
                return (
                  <li className="live-draft-finding" key={finding.index}>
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
          )}
        </section>
      )}

      <p className="live-model-note">Unverified and worker-local. Raw output is never saved to Convex.</p>
    </section>
  );
}
