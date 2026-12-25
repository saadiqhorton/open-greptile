import type { Job } from "./api";

export const dateFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const statusLabels: Record<string, string> = {
  queued: "Queued",
  running: "Reviewing",
  leased: "Reviewing",
  completed: "Completed",
  retry: "Retrying",
  failed: "Failed",
  superseded: "Superseded",
  cancelled: "Cancelled",
  filtered: "Filtered",
};

/**
 * Convex lists the job as running, but no worker is reviewing it: the lease belongs to a
 * worker that stopped. The worker says so with `idle`; an older worker sends only
 * `progress`, which it attaches to the one job it is reviewing.
 */
export function isIdle(job: Job): boolean {
  return job.status === "running" && (job.idle ?? !job.progress);
}

/** Running in Convex and actually being reviewed, not a stopped worker's leftover lease. */
export function isReviewing(job: Job): boolean {
  return (job.status === "running" || job.status === "leased") && !isIdle(job);
}

export function jobStatus(job: Job): string {
  if (job.reviewId) return "Published";
  if (isIdle(job)) return "Waiting";
  return statusLabels[job.status] ?? job.status;
}

export function statusTone(job: Job): string {
  if (job.reviewId || job.status === "completed") return "success";
  if (job.status === "failed") return "error";
  if (job.status === "cancelled" || isIdle(job)) return "neutral";
  if (job.status === "running" || job.status === "leased" || job.status === "retry") return "attention";
  return "neutral";
}

/** One outcome per row: what happened, or how many findings it left, never both. */
export function jobOutcome(job: Job): { label: string; tone: string } {
  if (job.status === "cancelled") return { label: "Cancelled", tone: "neutral" };
  // A per-PR filter or the draft opt-in skipped this pull request (P2-03, P2-04).
  if (job.status === "filtered") return { label: "Filtered", tone: "neutral" };
  if (job.status === "completed") {
    const count = job.findingCount ?? 0;
    return count ? { label: `${count} ${count === 1 ? "finding" : "findings"}`, tone: "attention" } : { label: "Clean", tone: "success" };
  }
  return { label: jobStatus(job), tone: statusTone(job) };
}

const severityWords: Record<string, string> = { P0: "critical", P1: "high", P2: "medium", P3: "low" };
const severityCodes: Record<string, string> = { critical: "P0", high: "P1", medium: "P2", low: "P3" };

/**
 * One label for a finding: "P1 high". The worker stores P0/P1/P2 once stream B lands; until then it stores
 * critical/high/medium/low, so the code is derived here at render time. Unknown values show as written.
 */
export function severityLabel(severity: string): { code: string; word: string } {
  const value = severity.trim();
  const upper = value.toUpperCase();
  if (severityWords[upper]) return { code: upper, word: severityWords[upper] };
  const code = severityCodes[value.toLowerCase()];
  return code ? { code, word: value.toLowerCase() } : { code: "", word: value };
}

const clockFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** The inbox's compact time: a clock time for today, a month and day before that. */
export function shortTime(value: number, now = Date.now()): string {
  return new Date(value).toDateString() === new Date(now).toDateString() ? clockFormat.format(value) : dayFormat.format(value);
}
