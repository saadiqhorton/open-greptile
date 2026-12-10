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

type WorkerRoute = "claim" | "renew" | "finish" | "history" | "rerun" | "published" | "enqueue";
const workerRoutes: WorkerRoute[] = ["claim", "renew", "finish", "history", "rerun", "published", "enqueue"];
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

function parseProjection(value: unknown) {
  const {
    installationId, repositoryId, owner, repo, number, head, sourceAt, draft,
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
  if (commentId === undefined && parentCommentId === undefined) {
    return {
      installationId, repositoryId, owner, repo, number, head, sourceAt,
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
          await ctx.runMutation(jobs.enqueue, projection);
          return result(true);
        }

        const { id, lease } = body;
        if (typeof id !== "string" || !id || id.length > 128) return badRequest();
        if (route === "rerun") return result(await ctx.runMutation(jobs.rerun, { id }));
        if (route === "published") {
          const { generation, reviewId } = body;
          if (!positiveInteger(generation) || !positiveInteger(reviewId)) return badRequest();
          return result(await ctx.runMutation(jobs.published, { id, generation, reviewId }));
        }

        if (typeof lease !== "string" || !leasePattern.test(lease)) return badRequest();
        if (route === "renew") return result(await ctx.runMutation(jobs.renew, { id, lease }));

        const { status, findingCount, reviewId, errorCode, draft } = body;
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

        return result(await ctx.runMutation(jobs.finish, {
          id, lease, status,
          ...(draft === true ? { draft: true } : {}),
          ...(findingCount === undefined ? {} : { findingCount }),
          ...(counts === undefined ? {} : { severityCounts: counts }),
          ...(reviewId === undefined ? {} : { reviewId }),
          ...(errorCode === undefined ? {} : { errorCode }),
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
