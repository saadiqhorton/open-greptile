import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { env, httpAction } from "./_generated/server";
import { mcp } from "./mcp";
import { registerConsent } from "./mcpConsent";
import { BodyTooLarge, constantTimeEqual, readBytes } from "./httpSecurity";
import { errorCodes, normalizeSeverityCounts, type StoredSeverityCounts } from "./schema";

const http = httpRouter();
const { jobs } = internal;
const maxWorkerRequestBytes = 4_096;
const githubName = /^[A-Za-z0-9_.-]{1,100}$/;
const validSha = /^[\da-f]{40}$/;
const leasePattern = /^[0-9a-f-]{36}$/;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

async function authorizedWorker(request: Request) {
  const expected = env.WORKER_TOKEN;
  const incoming = request.headers.get("authorization");
  if (!expected || !incoming?.startsWith("Bearer ") || incoming.length > 512) return false;

  return constantTimeEqual(incoming.slice(7), expected);
}

type WorkerRoute = "claim" | "renew" | "finish" | "history" | "rerun" | "published" | "enqueue" | "close";
const workerRoutes: WorkerRoute[] = ["claim", "renew", "finish", "history", "rerun", "published", "enqueue", "close"];
const result = (ok: boolean) => Response.json({ ok }, { status: ok ? 200 : 409 });
const badRequest = () => new Response(null, { status: 400 });

function validCount(value: unknown): value is number {
  return value === 0 || (positiveInteger(value) && value <= 100);
}

function parseSeverityCounts(value: unknown) {
  const counts = object(value);
  if (!counts) return null;
  const complete = (keys: string[]) => keys.every((key) => validCount(counts[key]));
  if (complete(["p0", "p1", "p2"])) return { p0: counts.p0, p1: counts.p1, p2: counts.p2 } as { p0: number; p1: number; p2: number };
  if (complete(["critical", "high", "medium", "low"])) {
    return normalizeSeverityCounts(counts as StoredSeverityCounts) ?? null;
  }
  return null;
}

function isErrorCode(value: unknown): value is typeof errorCodes[number] {
  return errorCodes.some((code) => code === value);
}

const flowcheckStatuses = ["passed", "failed", "error", "skipped"] as const;

function isFlowcheckStatus(value: unknown): value is typeof flowcheckStatuses[number] {
  return flowcheckStatuses.some((status) => status === value);
}

function validFlowcheckCount(value: unknown): value is number {
  return value === 0 || positiveInteger(value);
}

function parseProjection(value: unknown) {
  const {
    installationId, repositoryId, owner, repo, number, head, sourceAt, draft, reopened,
    commentId, parentCommentId,
  } = object(value) ?? {};
  if (!positiveInteger(installationId) || !positiveInteger(repositoryId) ||
    typeof owner !== "string" || !githubName.test(owner) ||
    typeof repo !== "string" || !githubName.test(repo) || repo === "." || repo === ".." ||
    !positiveInteger(number) || typeof head !== "string" || !validSha.test(head) ||
    typeof sourceAt !== "number" || !Number.isFinite(sourceAt)) {
    return null;
  }
  if (draft !== undefined && typeof draft !== "boolean") return null;
  if (reopened !== undefined && reopened !== true) return null;
  if (commentId === undefined && parentCommentId === undefined) {
    return {
      installationId, repositoryId, owner, repo, number, head, sourceAt,
      ...(reopened === true ? { reopened: true } : {}),
      ...(draft === true ? { draft: true } : {}),
    };
  }
  if (!positiveInteger(commentId) || !positiveInteger(parentCommentId)) return null;
  return { installationId, repositoryId, owner, repo, number, head, sourceAt, commentId, parentCommentId };
}

for (const route of workerRoutes) {
  http.route({
    path: "/worker/" + route,
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      if (!(await authorizedWorker(request))) return new Response(null, { status: 401 });

      try {
        const bytes = await readBytes(request, maxWorkerRequestBytes);
        const body = object(JSON.parse(new TextDecoder().decode(bytes)));
        if (!body) return badRequest();
        if (route === "history") return Response.json(await ctx.runQuery(jobs.history, {}));
        if (route === "claim") {
          return Response.json(await ctx.runMutation(jobs.claim, { lease: crypto.randomUUID() }));
        }
        if (route === "enqueue") {
          const projection = parseProjection(body);
          if (!projection || projection.installationId !== Number(env.GITHUB_INSTALLATION_ID)) {
            return badRequest();
          }
          const accepted = await ctx.runMutation(jobs.enqueue, projection);
          // Stale, valid webhook deliveries must be acknowledged to GitHub while
          // allowing worker-side reconciliation to distinguish a rejected update.
          return Response.json({ ok: accepted });
        }
        if (route === "close") {
          const {
            installationId, repositoryId, number, head, sourceAt, mergedAt, authoritative,
          } = body;
          if (!positiveInteger(installationId) || installationId !== Number(env.GITHUB_INSTALLATION_ID) ||
            !positiveInteger(repositoryId) || !positiveInteger(number) ||
            typeof head !== "string" || !validSha.test(head) ||
            typeof sourceAt !== "number" || !Number.isFinite(sourceAt) ||
            (mergedAt !== undefined && (typeof mergedAt !== "number" || !Number.isFinite(mergedAt))) ||
            (authoritative !== undefined && authoritative !== true)) {
            return badRequest();
          }
          const closed = await ctx.runMutation(jobs.closePull, {
            repositoryId, number, head, sourceAt,
            ...(typeof mergedAt === "number" ? { mergedAt } : {}),
            ...(authoritative === true ? { authoritative: true } : {}),
          });
          // A stale but valid delivery is acknowledged; GitHub retries must converge.
          return Response.json({ ok: closed });
        }

        const { id, lease } = body;
        if (typeof id !== "string" || !id || id.length > 128) return badRequest();
        if (route === "rerun") {
          return result(await ctx.runMutation(jobs.rerun, { id, ...(typeof body.draft === "boolean" ? { draft: body.draft } : {}) }));
        }
        if (route === "published") {
          const { generation, reviewId } = body;
          if (!positiveInteger(generation) || !positiveInteger(reviewId)) return badRequest();
          return result(await ctx.runMutation(jobs.published, { id, generation, reviewId }));
        }

        if (typeof lease !== "string" || !leasePattern.test(lease)) return badRequest();
        if (route === "renew") return result(await ctx.runMutation(jobs.renew, { id, lease }));

        const { status, findingCount, reviewId, errorCode, draft, flowcheckStatus, flowcheckFlowCount, flowcheckPassedCount } = body;
        const counts = body.severityCounts === undefined ? undefined : parseSeverityCounts(body.severityCounts);
        if (status !== "completed" && status !== "retry" && status !== "failed" &&
          status !== "superseded" && status !== "filtered") return badRequest();
        if (draft !== undefined && typeof draft !== "boolean") return badRequest();
        if (findingCount !== undefined && !validCount(findingCount)) {
          return badRequest();
        }
        if (counts === null || (counts && Object.values(counts).reduce((sum, count) => sum + count, 0) !== findingCount)) {
          return badRequest();
        }
        if (reviewId !== undefined && !positiveInteger(reviewId)) return badRequest();
        if (errorCode !== undefined && !isErrorCode(errorCode)) {
          return badRequest();
        }
        if (flowcheckStatus !== undefined && !isFlowcheckStatus(flowcheckStatus)) return badRequest();
        if (flowcheckFlowCount !== undefined && !validFlowcheckCount(flowcheckFlowCount)) return badRequest();
        if (flowcheckPassedCount !== undefined && !validFlowcheckCount(flowcheckPassedCount)) return badRequest();

        return result(await ctx.runMutation(jobs.finish, {
          id, lease, status,
          ...(draft === true ? { draft: true } : {}),
          ...(findingCount === undefined ? {} : { findingCount }),
          ...(counts === undefined ? {} : { severityCounts: counts }),
          ...(reviewId === undefined ? {} : { reviewId }),
          ...(errorCode === undefined ? {} : { errorCode }),
          ...(flowcheckStatus === undefined ? {} : { flowcheckStatus }),
          ...(flowcheckFlowCount === undefined ? {} : { flowcheckFlowCount }),
          ...(flowcheckPassedCount === undefined ? {} : { flowcheckPassedCount }),
        }));
      } catch (error) {
        const status = error instanceof BodyTooLarge ? 413 : error instanceof SyntaxError ? 400 : 503;
        return new Response(null, { status });
      }
    }),
  });
}

registerConsent(http);
mcp.registerRoutes(http);

export default http;
