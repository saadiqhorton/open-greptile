import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const jobStatus = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("superseded"),
);

export const finishStatus = v.union(
  v.literal("completed"),
  v.literal("retry"),
  v.literal("failed"),
  v.literal("superseded"),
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

export const severityCounts = v.object({
  critical: v.number(),
  high: v.number(),
  medium: v.number(),
  low: v.number(),
});

export const pullIdentity = {
  repositoryId: v.number(),
  number: v.number(),
};

export default defineSchema({
  pullRequests: defineTable({
    ...pullIdentity,
    head: v.string(),
    sourceAt: v.number(),
  }).index("by_repositoryId_and_number", ["repositoryId", "number"]),
  reviewJobs: defineTable({
    ...pullIdentity,
    installationId: v.number(),
    owner: v.string(),
    repo: v.string(),
    repositoryKey: v.string(),
    head: v.string(),
    sourceAt: v.number(),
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
  })
    .index("by_repositoryId_and_number_and_head_and_commentId", ["repositoryId", "number", "head", "commentId"])
    .index("by_repositoryKey_and_number_and_commentId", ["repositoryKey", "number", "commentId"])
    .index("by_status_and_availableAt", ["status", "availableAt"]),
});
