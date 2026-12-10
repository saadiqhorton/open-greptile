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
