import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { errorCodeValidator, finishStatus, normalizeSeverityCounts, pullIdentity, severityCounts } from "./schema";

type Job = Doc<"reviewJobs">;

const leaseDuration = 90_000;
const maxAttempts = 5;
const leaseArgs = { id: v.string(), lease: v.string() };

async function jobView(ctx: QueryCtx | MutationCtx, job: Job, leased = false) {
  const {
    _id, owner, repo, number, head, installationId, status, createdAt, updatedAt,
    attempts, generation, findingCount, severityCounts, reviewId, errorCode, lease, repositoryId,
    commentId, parentCommentId, draft, flowcheckStatus, flowcheckFlowCount, flowcheckPassedCount,
  } = job;
  const pull = await ctx.db.query("pullRequests")
    .withIndex("by_repositoryId_and_number", (q) => q.eq("repositoryId", repositoryId).eq("number", number))
    .unique();
  return {
    id: _id, owner, repo, number, head, installationId, status, createdAt, updatedAt,
    attempts, generation, repositoryId, sourceAt: job.sourceAt, pullState: pull?.state ?? "open",
    ...(pull?.mergedAt === undefined ? {} : { mergedAt: pull.mergedAt }),
    // A force push can return to an already reviewed commit, so the newest job is not always the current head.
    ...(pull === null ? {} : { pullHead: pull.head }),
    ...(draft === true ? { draft: true } : {}),
    ...(findingCount === undefined ? {} : { findingCount }),
    ...(severityCounts === undefined ? {} : { severityCounts: normalizeSeverityCounts(severityCounts) }),
    ...(commentId === undefined ? {} : { commentId, parentCommentId }),
    ...(reviewId === undefined ? {} : { reviewId }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(flowcheckStatus === undefined ? {} : { flowcheckStatus }),
    ...(flowcheckFlowCount === undefined ? {} : { flowcheckFlowCount }),
    ...(flowcheckPassedCount === undefined ? {} : { flowcheckPassedCount }),
    ...(leased && lease ? { lease } : {}),
  };
}

function pullState(ctx: MutationCtx, repositoryId: number, number: number) {
  return ctx.db.query("pullRequests")
    .withIndex("by_repositoryId_and_number", (q) => q.eq("repositoryId", repositoryId).eq("number", number))
    .unique();
}

async function cancelPullJobsBatch(
  ctx: MutationCtx, repositoryId: number, number: number, status: "queued" | "running",
  expectedSourceAt: number, expectedState: "closed" | "merged", now: number,
) {
  const pull = await pullState(ctx, repositoryId, number);
  if (pull?.sourceAt !== expectedSourceAt || pull.state !== expectedState) return;
  const batch = await ctx.db.query("reviewJobs").withIndex("by_repositoryId_and_number_and_status", (q) =>
    q.eq("repositoryId", repositoryId).eq("number", number).eq("status", status),
  ).take(100);
  for (const job of batch) {
    await ctx.db.patch("reviewJobs", job._id, {
      status: "cancelled", lease: undefined, updatedAt: now,
    });
  }
  if (batch.length === 100) {
    await ctx.scheduler.runAfter(0, internal.jobs.cancelPullJobs, { repositoryId, number, status, expectedSourceAt, expectedState });
  }
}

async function isOlderRevision(ctx: MutationCtx, job: Job) {
  const state = await pullState(ctx, job.repositoryId, job.number);
  return state !== null && state.sourceAt > job.sourceAt && state.head !== job.head;
}

async function invalidateOlderRevision(ctx: MutationCtx, job: Job, now: number) {
  if (!(await isOlderRevision(ctx, job))) return false;

  await ctx.db.patch("reviewJobs", job._id, { status: "superseded", lease: undefined, updatedAt: now });
  return true;
}

export const enqueue = internalMutation({
  args: {
    ...pullIdentity,
    installationId: v.number(),
    owner: v.string(),
    repo: v.string(),
    head: v.string(),
    sourceAt: v.number(),
    draft: v.optional(v.boolean()),
    reopened: v.optional(v.boolean()),
    commentId: v.optional(v.number()),
    parentCommentId: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const { reopened: _reopened, ...jobArgs } = args;
    const { repositoryId, number, head, sourceAt } = args;
    const repositoryKey = (args.owner + "/" + args.repo).toLowerCase();
    const current = await pullState(ctx, repositoryId, number);
    const reopenedAtSameTimestamp = args.reopened === true && current?.sourceAt === sourceAt;
    if (current && (current.sourceAt > sourceAt ||
      (current.sourceAt === sourceAt && current.state !== undefined && current.state !== "open" && !reopenedAtSameTimestamp))) return false;
    if (!current) {
      await ctx.db.insert("pullRequests", {
        repositoryId, number, head, sourceAt, state: "open",
        ...(args.reopened === true ? { reopenedAt: sourceAt } : {}),
      });
    } else if (head === current.head || sourceAt > current.sourceAt || reopenedAtSameTimestamp) {
      await ctx.db.patch("pullRequests", current._id, {
        head, sourceAt, state: "open", mergedAt: undefined,
        reopenedAt: args.reopened === true ? sourceAt : sourceAt > current.sourceAt ? undefined : current.reopenedAt,
      });
    }

    const existing = await ctx.db.query("reviewJobs")
      .withIndex("by_repositoryId_and_number_and_head_and_commentId", (q) => q.eq("repositoryId", repositoryId)
        .eq("number", number).eq("head", head).eq("commentId", args.commentId))
      .unique();

    const now = Date.now();
    if (existing) {
      // A draft promoted to ready-for-review keeps its job: the same row is
      // re-queued instead of a second job being created for the same head (P2-04).
      if (existing.draft === true && args.draft !== true) {
        if (existing.status === "filtered" || existing.status === "superseded" || existing.status === "queued") {
          await ctx.db.patch("reviewJobs", existing._id, {
            draft: false,
            status: "queued",
            availableAt: now,
            updatedAt: now,
            generation: existing.generation + 1,
            attempts: 0,
            findingCount: undefined,
            severityCounts: undefined,
            reviewId: undefined,
            errorCode: undefined,
          });
        } else {
          // Running or completed: only the flag changes.
          await ctx.db.patch("reviewJobs", existing._id, { draft: false, updatedAt: Date.now() });
        }
        return true;
      }
      // A PR can return to a previously superseded commit after a force push.
      // Require a newer upstream event before reactivating it.
      if ((existing.status === "superseded" || existing.status === "cancelled") &&
        (existing.sourceAt < sourceAt || (existing.status === "cancelled" && args.reopened === true && existing.sourceAt === sourceAt))) {
        await ctx.db.patch("reviewJobs", existing._id, {
          ...jobArgs,
          repositoryKey,
          status: "queued",
          availableAt: now,
          updatedAt: now,
          attempts: 0,
          generation: existing.generation + 1,
          findingCount: undefined,
          severityCounts: undefined,
          reviewId: undefined,
          errorCode: undefined,
        });
      }
      return true;
    }
    await ctx.db.insert("reviewJobs", {
      ...jobArgs,
      repositoryKey,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      availableAt: now,
      attempts: 0,
      generation: 1,
    });
    return true;
  },
});

export const claim = internalMutation({
  args: { lease: v.string() },
  handler: async (ctx, { lease }) => {
    const now = Date.now();
    const expired = await ctx.db.query("reviewJobs").withIndex(
      "by_status_and_availableAt", (q) => q.eq("status", "running").lte("availableAt", now),
    ).take(12);
    const queued = await ctx.db.query("reviewJobs").withIndex(
      "by_status_and_availableAt", (q) => q.eq("status", "queued").lte("availableAt", now),
    ).take(12);

    for (const job of [...expired, ...queued]) {
      const pull = await pullState(ctx, job.repositoryId, job.number);
      if (pull?.state !== undefined && pull.state !== "open") {
        await ctx.db.patch("reviewJobs", job._id, { status: "cancelled", lease: undefined, updatedAt: now });
        continue;
      }
      if (await invalidateOlderRevision(ctx, job, now)) continue;
      if (job.attempts >= maxAttempts) {
        await ctx.db.patch("reviewJobs", job._id, {
          status: "failed", lease: undefined, updatedAt: now, errorCode: "lease_expired",
        });
        continue;
      }
      const changes = {
        status: "running" as const,
        availableAt: now + leaseDuration,
        updatedAt: now,
        lease,
        attempts: job.attempts + 1,
      };
      await ctx.db.patch("reviewJobs", job._id, changes);
      return await jobView(ctx, { ...job, ...changes }, true);
    }
    return null;
  },
});

async function getJob(ctx: MutationCtx, id: string) {
  const normalized = ctx.db.normalizeId("reviewJobs", id);
  return normalized ? ctx.db.get("reviewJobs", normalized) : null;
}

async function activeLease(ctx: MutationCtx, { id, lease }: {
  id: string;
  lease: string;
}, now: number) {
  const job = await getJob(ctx, id);
  if (job?.status !== "running" || job.lease !== lease || job.availableAt <= now) return null;
  const pull = await pullState(ctx, job.repositoryId, job.number);
  if (pull && pull.state !== undefined && pull.state !== "open") {
    await ctx.db.patch("reviewJobs", job._id, { status: "cancelled", lease: undefined, updatedAt: now });
    return null;
  }
  return (await invalidateOlderRevision(ctx, job, now)) ? null : job;
}

export const cancelPullJobs = internalMutation({
  args: {
    repositoryId: v.number(),
    number: v.number(),
    status: v.union(v.literal("queued"), v.literal("running")),
    expectedSourceAt: v.number(),
    expectedState: v.union(v.literal("closed"), v.literal("merged")),
  },
  handler: async (ctx, { repositoryId, number, status, expectedSourceAt, expectedState }) => {
    await cancelPullJobsBatch(ctx, repositoryId, number, status, expectedSourceAt, expectedState, Date.now());
  },
});

export const closePull = internalMutation({
  args: {
    ...pullIdentity,
    head: v.string(),
    sourceAt: v.number(),
    mergedAt: v.optional(v.number()),
    authoritative: v.optional(v.boolean()),
  },
  handler: async (ctx, { repositoryId, number, head, sourceAt, mergedAt, authoritative }) => {
    const current = await pullState(ctx, repositoryId, number);
    if (current && (current.sourceAt > sourceAt || (current.reopenedAt === sourceAt && authoritative !== true))) return false;
    const now = Date.now();
    const state = mergedAt === undefined ? "closed" : "merged";
    if (!current) {
      await ctx.db.insert("pullRequests", { repositoryId, number, head, sourceAt, state, mergedAt });
    } else {
      await ctx.db.patch("pullRequests", current._id, { head, sourceAt, state, mergedAt, reopenedAt: undefined });
    }
    await cancelPullJobsBatch(ctx, repositoryId, number, "queued", sourceAt, state, now);
    await cancelPullJobsBatch(ctx, repositoryId, number, "running", sourceAt, state, now);
    return true;
  },
});

export const renew = internalMutation({
  args: leaseArgs,
  handler: async (ctx, args) => {
    const now = Date.now();
    const job = await activeLease(ctx, args, now);
    if (!job) return false;
    await ctx.db.patch("reviewJobs", job._id, { availableAt: now + leaseDuration });
    return true;
  },
});

export const finish = internalMutation({
  args: {
    ...leaseArgs,
    status: finishStatus,
    /** The worker's own draft flag, so a promotion during the preflight is not lost. */
    draft: v.optional(v.boolean()),
    findingCount: v.optional(v.number()),
    severityCounts: v.optional(severityCounts),
    reviewId: v.optional(v.number()),
    errorCode: v.optional(errorCodeValidator),
    flowcheckStatus: v.optional(v.union(v.literal("passed"), v.literal("failed"), v.literal("error"), v.literal("skipped"))),
    flowcheckFlowCount: v.optional(v.number()),
    flowcheckPassedCount: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const job = await activeLease(ctx, args, now);
    if (!job) return false;

    // A promotion that arrived while the draft preflight ran must not lose the
    // review: the job stays queued instead of finishing as filtered (P2-04).
    if (args.status === "filtered" && args.draft === true && job.draft !== true) {
      await ctx.db.patch("reviewJobs", job._id, {
        status: "queued", lease: undefined, availableAt: now, updatedAt: now,
      });
      return true;
    }

    const retry = args.status === "retry" && job.attempts < maxAttempts;
    const status = retry ? "queued" : args.status === "retry" ? "failed" : args.status;
    await ctx.db.patch("reviewJobs", job._id, {
      status,
      updatedAt: now,
      availableAt: retry ? now + 5_000 * 2 ** (job.attempts - 1) : now,
      lease: undefined,
      findingCount: status === "completed" ? args.findingCount : undefined,
      severityCounts: status === "completed" ? args.severityCounts : undefined,
      reviewId: status === "completed" ? args.reviewId : undefined,
      errorCode: args.errorCode,
      // Written on every finish. A rerun that does not run Flowcheck clears the previous run's values,
      // because patch removes a field that is set to undefined (as with lease above).
      flowcheckStatus: args.flowcheckStatus,
      flowcheckFlowCount: args.flowcheckFlowCount,
      flowcheckPassedCount: args.flowcheckPassedCount,
    });
    return true;
  },
});

export const history = internalQuery({
  args: {},
  handler: async (ctx) => Promise.all((await ctx.db.query("reviewJobs").order("desc").take(100))
    .map((job) => jobView(ctx, job))),
});

export const rerun = internalMutation({
  // `draft` records that the pull request is a draft now, so the worker does not treat it as a stale revision.
  args: { id: v.string(), draft: v.optional(v.boolean()) },
  handler: async (ctx, { id, draft }) => {
    const job = await getJob(ctx, id);
    if (!job || !["completed", "failed", "filtered"].includes(job.status)) return false;
    const pull = await pullState(ctx, job.repositoryId, job.number);
    if (pull?.state !== undefined && pull.state !== "open") return false;
    if (await isOlderRevision(ctx, job)) return false;

    const now = Date.now();
    await ctx.db.patch("reviewJobs", job._id, {
      ...(draft === undefined ? {} : { draft }),
      status: "queued",
      updatedAt: now,
      availableAt: now,
      generation: job.generation + 1,
      attempts: 0,
      findingCount: undefined,
      severityCounts: undefined,
      reviewId: undefined,
      errorCode: undefined,
    });
    return true;
  },
});

export const published = internalMutation({
  args: { id: v.string(), generation: v.number(), reviewId: v.number() },
  handler: async (ctx, { id, generation, reviewId }) => {
    const job = await getJob(ctx, id);
    if (!job || job.commentId !== undefined || job.status !== "completed" || job.generation !== generation) return false;
    if (job.reviewId !== undefined) return job.reviewId === reviewId;
    await ctx.db.patch("reviewJobs", job._id, { reviewId, updatedAt: Date.now() });
    return true;
  },
});
