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
};

export function jobStatus(job: Job): string {
  if (job.reviewId) return "Published";
  return statusLabels[job.status] ?? job.status;
}

export function statusTone(job: Job): string {
  if (job.reviewId || job.status === "completed") return "success";
  if (job.status === "failed") return "error";
  if (job.status === "running" || job.status === "leased" || job.status === "retry") return "attention";
  return "neutral";
}

/** One outcome per row: what happened, or how many findings it left, never both. */
export function jobOutcome(job: Job): { label: string; tone: string } {
  if (job.status === "completed") {
    const count = job.findingCount ?? 0;
    return count ? { label: `${count} ${count === 1 ? "finding" : "findings"}`, tone: "attention" } : { label: "Clean", tone: "success" };
  }
  return { label: jobStatus(job), tone: statusTone(job) };
}
