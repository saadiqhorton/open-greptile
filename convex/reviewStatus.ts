import { vMcpUser, type McpUser } from "@convex-dev/mcp";
import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalQuery } from "./_generated/server";
import { jobStatus, normalizeSeverityCounts, severityCounts } from "./schema";

export const mcpPrincipal = "instance-admin";
export const reviewReadScope = "reviews:read";

export const reviewStatusFields = v.object({
  repository: v.string(),
  pullRequestNumber: v.number(),
  revision: v.string(),
  kind: v.union(v.literal("pull_request"), v.literal("thread_reply")),
  status: jobStatus,
  updatedAt: v.number(),
  pullRequestUrl: v.string(),
  reviewUrl: v.optional(v.string()),
  findingCount: v.optional(v.number()),
  severityCounts: v.optional(severityCounts),
});

function requireReviewAccess(user: McpUser) {
  if (user.userId !== mcpPrincipal || !user.scopes.includes(reviewReadScope)) {
    throw new ConvexError("This connection cannot read review metadata.");
  }
}

function metadata(job: Doc<"reviewJobs">) {
  const { owner, repo, number, head, status, updatedAt, reviewId, findingCount, severityCounts } = job;
  const repository = owner + "/" + repo;
  const pullRequestUrl = "https://github.com/" + repository + "/pull/" + number;
  return {
    repository,
    pullRequestNumber: number,
    revision: head,
    kind: job.commentId === undefined ? "pull_request" as const : "thread_reply" as const,
    status,
    updatedAt,
    pullRequestUrl,
    ...(reviewId === undefined ? {} : { reviewUrl: pullRequestUrl + "#pullrequestreview-" + reviewId }),
    ...(findingCount === undefined ? {} : { findingCount }),
    ...(severityCounts === undefined ? {} : { severityCounts: normalizeSeverityCounts(severityCounts) }),
  };
}

export const listRecent = internalQuery({
  args: { user: vMcpUser(), limit: v.optional(v.number()) },
  returns: v.object({ reviews: v.array(reviewStatusFields) }),
  handler: async (ctx, { user, limit = 10 }) => {
    requireReviewAccess(user);
    if (!Number.isInteger(limit) || limit < 1 || limit > 30) {
      throw new ConvexError("limit must be an integer from 1 through 30.");
    }

    const jobs = await ctx.db.query("reviewJobs").order("desc").take(limit);
    return { reviews: jobs.map(metadata) };
  },
});

export const get = internalQuery({
  args: { user: vMcpUser(), owner: v.string(), repo: v.string(), pullRequestNumber: v.number() },
  returns: v.object({ review: v.union(v.null(), reviewStatusFields) }),
  handler: async (ctx, { user, owner, repo, pullRequestNumber }) => {
    requireReviewAccess(user);
    const name = /^[A-Za-z0-9_.-]{1,100}$/;
    if (!name.test(owner) || !name.test(repo) ||
      !Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1) {
      throw new ConvexError("Provide a valid GitHub owner, repository, and positive PR number.");
    }

    const repositoryKey = (owner + "/" + repo).toLowerCase();
    const job = await ctx.db.query("reviewJobs").withIndex(
      "by_repositoryKey_and_number_and_commentId",
      (q) => q.eq("repositoryKey", repositoryKey).eq("number", pullRequestNumber).eq("commentId", undefined),
    ).order("desc").first();
    return { review: job ? metadata(job) : null };
  },
});
