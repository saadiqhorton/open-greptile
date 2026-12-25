import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const jobStatus = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("superseded"),
  v.literal("cancelled"),
  // A per-PR filter or the draft opt-in skipped the review (P2-03, P2-04).
  v.literal("filtered"),
);

export const finishStatus = v.union(
  v.literal("completed"),
  v.literal("retry"),
  v.literal("failed"),
  v.literal("superseded"),
  v.literal("filtered"),
);

// Public endpoints accept only these diagnostic codes. A model response,
// source snippet, provider error body, or arbitrary string must stay local.
export const errorCodes = [
  "git_fetch_failed",
  "github_failed",
  "github_installation_mismatch",
  "github_publish_rejected",
  "invalid_repository",
  "lease_expired",
  "provider_failed",
  "provider_unavailable",
  "provider_invalid_response",
  "publication_uncertain",
  "repository_disabled",
  "review_failed",
  "stale_revision",
] as const;

export const errorCodeValidator = v.union(...errorCodes.map((code) => v.literal(code)));

// P0/P1/P2 is the current vocabulary (P1-05). The four legacy keys stay optional
// so documents written before the change still validate; reads normalize them.
export const severityCounts = v.object({
  p0: v.optional(v.number()),
  p1: v.optional(v.number()),
  p2: v.optional(v.number()),
  critical: v.optional(v.number()),
  high: v.optional(v.number()),
  medium: v.optional(v.number()),
  low: v.optional(v.number()),
});

export interface StoredSeverityCounts {
  p0?: number;
  p1?: number;
  p2?: number;
  critical?: number;
  high?: number;
  medium?: number;
  low?: number;
}

/** Maps the pre-P1-05 counts on read; medium and low both become P2. */
export function normalizeSeverityCounts(counts: StoredSeverityCounts) {
  const p0 = counts.p0 ?? counts.critical;
  const p1 = counts.p1 ?? counts.high;
  const p2 = counts.p2 ?? ((counts.medium ?? 0) + (counts.low ?? 0) || undefined);
  if (p0 === undefined && p1 === undefined && p2 === undefined) return undefined;
  return { p0: p0 ?? 0, p1: p1 ?? 0, p2: p2 ?? 0 };
}

export const pullIdentity = {
  repositoryId: v.number(),
  number: v.number(),
};

export const pullRequestState = v.union(v.literal("open"), v.literal("closed"), v.literal("merged"));

export default defineSchema({
  pullRequests: defineTable({
    ...pullIdentity,
    head: v.string(),
    sourceAt: v.number(),
    state: v.optional(pullRequestState),
    mergedAt: v.optional(v.number()),
    reopenedAt: v.optional(v.number()),
  }).index("by_repositoryId_and_number", ["repositoryId", "number"]),
  reviewJobs: defineTable({
    ...pullIdentity,
    installationId: v.number(),
    owner: v.string(),
    repo: v.string(),
    repositoryKey: v.string(),
    head: v.string(),
    sourceAt: v.number(),
    // Opened by a draft pull request; cleared when it becomes ready for review (P2-04).
    draft: v.optional(v.boolean()),
    commentId: v.optional(v.number()),
    parentCommentId: v.optional(v.number()),
    status: jobStatus,
    createdAt: v.number(),
    updatedAt: v.number(),
    availableAt: v.number(),
    attempts: v.number(),
    generation: v.number(),
    lease: v.optional(v.string()),
    findingCount: v.optional(v.number()),
    severityCounts: v.optional(severityCounts),
    reviewId: v.optional(v.number()),
    errorCode: v.optional(errorCodeValidator),
    // Flowcheck run counts and status only. Evidence and findings stay on the worker.
    flowcheckStatus: v.optional(v.union(v.literal("passed"), v.literal("failed"), v.literal("error"), v.literal("skipped"))),
    flowcheckFlowCount: v.optional(v.number()),
    flowcheckPassedCount: v.optional(v.number()),
  })
    .index("by_repositoryId_and_number_and_head_and_commentId", ["repositoryId", "number", "head", "commentId"])
    .index("by_repositoryKey_and_number_and_commentId", ["repositoryKey", "number", "commentId"])
    .index("by_status_and_availableAt", ["status", "availableAt"])
    .index("by_repositoryId_and_number_and_status", ["repositoryId", "number", "status"]),
});
