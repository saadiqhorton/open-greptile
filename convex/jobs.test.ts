// @vitest-environment edge-runtime
/// <reference types="vite/client" />

import mcpTest from "@convex-dev/mcp/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.{js,ts}", "!./**/*.test.ts"]);
const workerToken = "fixture-worker-secret";
const consentToken = "a".repeat(64);
const origin = "https://example.convex.site";
const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
const oldestHead = "a".repeat(40);
const newestHead = "b".repeat(40);
const payload = {
  action: "opened",
  number: 17,
  installation: { id: 44 },
  repository: { id: 20, owner: { login: "example" }, name: "repo" },
  pull_request: {
    state: "open",
    draft: false,
    head: { sha: oldestHead },
    body: "source-privacy-sentinel",
    title: "title-privacy-sentinel",
    updated_at: "2026-11-28T12:00:00Z",
  },
};

function setup() {
  const t = convexTest(schema, modules);
  mcpTest.register(t);
  return {
    t,
    async deliver(data: Record<string, unknown> = payload, signed = true, event = "pull_request") {
      const pull = data.pull_request as Record<string, unknown> | undefined;
      const repo = data.repository as Record<string, unknown> | undefined;
      const owner = repo?.owner as Record<string, unknown> | undefined;
      const head = pull?.head as Record<string, unknown> | undefined;
      const comment = data.comment as Record<string, unknown> | undefined;
      const body = JSON.stringify({
        installationId: (data.installation as { id?: number } | undefined)?.id,
        repositoryId: repo?.id,
        owner: owner?.login,
        repo: repo?.name,
        number: event === "pull_request_review_comment" ? pull?.number : data.number,
        head: head?.sha,
        sourceAt: Date.parse(String(pull?.updated_at)),
        ...(pull?.draft === true ? { draft: true } : {}),
        ...(data.action === "reopened" ? { reopened: true } : {}),
        ...(event === "pull_request_review_comment" ? { commentId: comment?.id, parentCommentId: comment?.in_reply_to_id } : {}),
      });
      return t.fetch("/worker/enqueue", {
        method: "POST",
        body,
        headers: { Authorization: `Bearer ${signed ? workerToken : "incorrect"}` },
      });
    },
    async worker(route: string, body: object = {}, token = workerToken) {
      return t.fetch("/worker/" + route, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + token },
      });
    },
  };
}

describe("GitHub delivery and worker leases", () => {
  beforeEach(() => {
    vi.stubEnv("CONVEX_SITE_URL", origin);
    vi.stubEnv("MCP_CONSENT_TOKEN", consentToken);
    vi.stubEnv("MCP_OAUTH_REDIRECT_URIS", redirectUri);
    vi.stubEnv("WORKER_TOKEN", workerToken);
    vi.stubEnv("GITHUB_INSTALLATION_ID", "44");
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  test("checks both credentials and persists only the projected metadata", async () => {
    const { deliver, worker, t } = setup();
    expect((await deliver(payload, false)).status).toBe(401);
    expect((await deliver({ ...payload, installation: { id: 21 } })).status).toBe(400);
    expect((await worker("claim", {}, "wrong-token")).status).toBe(401);
    expect(await (await worker("claim")).json()).toBe(null);

    expect((await deliver()).status).toBe(200);
    expect((await deliver()).status).toBe(200);
    const history = await (await worker("history")).json();
    expect(history).toHaveLength(1);
    const stored = JSON.stringify(await t.run(async (ctx) => ({
      jobs: await ctx.db.query("reviewJobs").take(10),
      pulls: await ctx.db.query("pullRequests").take(10),
    })));
    expect(stored).not.toContain("privacy-sentinel");
  });

  test("keeps one job for a draft and re-queues it when the pull request is ready for review", async () => {
    const { deliver, worker } = setup();
    const draft = { ...payload, pull_request: { ...payload.pull_request, draft: true } };
    expect((await deliver(draft)).status).toBe(200);
    const draftJob = await (await worker("claim")).json();
    expect(draftJob).toMatchObject({ draft: true, generation: 1 });

    // The worker's draft preflight finishes the job as filtered (P2-03, P2-04).
    expect((await worker("finish", { id: draftJob.id, lease: draftJob.lease, status: "filtered", draft: true })).status).toBe(200);
    let history = await (await worker("history")).json();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ id: draftJob.id, status: "filtered", draft: true });

    // ready_for_review promotes the same row: one job, one new generation.
    expect((await deliver({ ...payload, action: "ready_for_review" })).status).toBe(200);
    history = await (await worker("history")).json();
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ id: draftJob.id, status: "queued", generation: 2 });
    expect(history[0]).not.toHaveProperty("draft");

    const promoted = await (await worker("claim")).json();
    expect(promoted).toMatchObject({ id: draftJob.id, attempts: 1, generation: 2 });
    expect(await (await worker("claim")).json()).toBe(null);
  });

  test("a draft promotion that lands during the draft preflight keeps the job queued", async () => {
    const { deliver, worker } = setup();
    const draft = { ...payload, pull_request: { ...payload.pull_request, draft: true } };
    await deliver(draft);
    const job = await (await worker("claim")).json();
    // The promotion clears the draft flag while the worker is finishing `filtered`.
    await deliver({ ...payload, action: "ready_for_review" });
    expect((await worker("finish", { id: job.id, lease: job.lease, status: "filtered", draft: true })).status).toBe(200);
    const [stored] = await (await worker("history")).json();
    expect(stored).toMatchObject({ id: job.id, status: "queued" });
    expect(stored).not.toHaveProperty("findingCount");
  });

  test("recovers an expired lease and rejects the old worker's completion", async () => {
    const { deliver, worker } = setup();
    await deliver();
    const first = await (await worker("claim")).json();
    expect(first.attempts).toBe(1);
    expect(await (await worker("claim")).json()).toBe(null);
    vi.advanceTimersByTime(91_000);

    const second = await (await worker("claim")).json();
    expect(second).toMatchObject({ id: first.id, attempts: 2 });
    expect(second.lease).not.toBe(first.lease);
    expect((await worker("finish", { id: first.id, lease: first.lease, status: "completed" })).status)
      .toBe(409);
    expect((await worker("finish", {
      id: second.id, lease: second.lease, status: "completed", findingCount: 0,
    })).status).toBe(200);
    const [job] = await (await worker("history")).json();
    expect(job).toMatchObject({ status: "completed", findingCount: 0 });
    expect(job).not.toHaveProperty("lease");
  });

  test("stops a stale in-flight revision without reviving it on redelivery", async () => {
    const { deliver, worker } = setup();
    await deliver();
    const first = await (await worker("claim")).json();
    await deliver({
      ...payload,
      action: "synchronize",
      pull_request: {
        ...payload.pull_request, head: { sha: newestHead }, updated_at: "2026-11-28T12:00:01Z",
      },
    });
    expect((await worker("renew", { id: first.id, lease: first.lease })).status).toBe(409);
    await deliver();
    const job = await (await worker("claim")).json();
    expect(job.head).toBe(newestHead);
    expect(await (await worker("claim")).json()).toBe(null);
  });

  test("marks merged pull requests and cancels every queued or running review idempotently", async () => {
    const { deliver, worker } = setup();
    await deliver();
    const running = await (await worker("claim")).json();
    const comment = {
      ...payload,
      action: "created",
      number: undefined,
      pull_request: { ...payload.pull_request, number: 17 },
      comment: { id: 22, in_reply_to_id: 21, author_association: "OWNER", user: { type: "User" }, body: "review" },
    };
    await deliver(comment, true, "pull_request_review_comment");

    const close = {
      installationId: 44, repositoryId: 20, owner: "example", repo: "repo", number: 17,
      head: oldestHead, sourceAt: Date.parse("2026-11-28T12:00:01Z"),
      mergedAt: Date.parse("2026-11-28T12:00:01Z"),
    };
    expect((await worker("close", close, "incorrect")).status).toBe(401);
    expect((await worker("close", { ...close, installationId: 45 })).status).toBe(400);
    expect((await worker("close", close)).status).toBe(200);

    const history = await (await worker("history")).json();
    expect(history).toHaveLength(2);
    expect(history.every((job: { status: string; pullState: string }) => job.status === "cancelled" && job.pullState === "merged")).toBe(true);
    expect((await worker("renew", { id: running.id, lease: running.lease })).status).toBe(409);
    expect((await worker("finish", { id: running.id, lease: running.lease, status: "completed" })).status).toBe(409);

    // GitHub retries webhook deliveries. Replaying the same close event must not
    // create work or change the cancelled jobs' generation.
    expect((await worker("close", close)).status).toBe(200);
    const duplicateHistory = await (await worker("history")).json();
    expect(duplicateHistory).toHaveLength(2);
    expect(duplicateHistory.every((job: { status: string; generation: number }) => job.status === "cancelled" && job.generation === 1)).toBe(true);

    // Reopening is a newer lifecycle event and makes the original PR reviewable again.
    expect((await deliver({
      ...payload,
      action: "reopened",
      // GitHub's updated_at has second precision; close/reopen can share a timestamp.
      pull_request: { ...payload.pull_request, updated_at: "2026-11-28T12:00:01Z" },
    })).status).toBe(200);
    const reopened = await (await worker("history")).json();
    expect(reopened.find((job: { commentId?: number }) => job.commentId === undefined)).toMatchObject({
      status: "queued", generation: 2, pullState: "open",
    });
    expect(reopened.find((job: { commentId?: number }) => job.commentId !== undefined)).toMatchObject({
      status: "cancelled", pullState: "open",
    });

    // A delayed duplicate close with the same second-precision timestamp must
    // not undo the explicit reopen or cancel its fresh generation.
    expect((await worker("close", close)).status).toBe(200);
    const afterDelayedClose = await (await worker("history")).json();
    expect(afterDelayedClose.find((job: { commentId?: number }) => job.commentId === undefined)).toMatchObject({
      status: "queued", generation: 2, pullState: "open",
    });
  });

  test("does not rerun a completed review after its pull request merges", async () => {
    const { deliver, worker } = setup();
    await deliver();
    const running = await (await worker("claim")).json();
    expect((await worker("finish", {
      id: running.id, lease: running.lease, status: "completed", findingCount: 0,
    })).status).toBe(200);

    expect((await worker("close", {
      installationId: 44, repositoryId: 20, number: 17, head: oldestHead,
      sourceAt: Date.parse("2026-11-28T12:00:01Z"),
      mergedAt: Date.parse("2026-11-28T12:00:01Z"),
    })).status).toBe(200);
    expect((await (await worker("history")).json())[0]).toMatchObject({ status: "completed", pullState: "merged" });
    expect((await worker("rerun", { id: running.id })).status).toBe(409);
  });

  test("STAT-20 history returns the merge time of a merged pull request and no open time", async () => {
    const { deliver, worker } = setup();
    await deliver();
    const running = await (await worker("claim")).json();
    expect((await worker("finish", {
      id: running.id, lease: running.lease, status: "completed", findingCount: 0,
    })).status).toBe(200);
    const mergedAt = Date.parse("2026-11-28T12:00:01Z");
    expect((await worker("close", {
      installationId: 44, repositoryId: 20, number: 17, head: oldestHead,
      sourceAt: mergedAt, mergedAt,
    })).status).toBe(200);
    const [job] = await (await worker("history")).json();
    expect(job).toMatchObject({ pullState: "merged", mergedAt });
    expect(job).not.toHaveProperty("openedAt");
  });

  test("queues projected thread reply IDs without retaining comment text", async () => {
    const { deliver, worker, t } = setup();
    const reply = {
      ...payload,
      action: "created",
      number: undefined,
      pull_request: { ...payload.pull_request, number: 17 },
      comment: {
        id: 22, in_reply_to_id: 21, author_association: "OWNER",
        user: { type: "User" }, body: "thread-privacy-sentinel",
      },
    };
    const event = "pull_request_review_comment";
    expect((await deliver(reply, true, event)).status).toBe(200);
    expect((await deliver(reply, true, event)).status).toBe(200);
    expect(await (await worker("claim")).json()).toMatchObject({ commentId: 22, parentCommentId: 21 });
    expect(await (await worker("claim")).json()).toBe(null);
    const jobs = await t.run((ctx) => ctx.db.query("reviewJobs").take(10));
    expect(JSON.stringify(jobs)).not.toContain("thread-privacy-sentinel");
  });

  test("exposes only review metadata to the authorized MCP principal and scope", async () => {
    const { deliver, worker, t } = setup();
    await deliver();
    const { id, lease } = await (await worker("claim")).json();
    // The pre-P1-05 shape is still accepted and normalized on the way out.
    const severityCounts = { critical: 0, high: 1, medium: 0, low: 0 };
    expect((await worker("finish", {
      id, lease, status: "completed", findingCount: 1, severityCounts, reviewId: 50,
    })).status).toBe(200);

    const createKey = (userId: string, scopes: string[]) => t.action(internal.mcp.createApiKeyForUser, { userId, scopes });
    const admin = await createKey("instance-admin", ["reviews:read"]);
    const other = await createKey("other-principal", ["reviews:read"]);
    const unscoped = await createKey("instance-admin", []);
    const mcpCall = (apiKey: string, method: string, params?: object) => t.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

    const listing = await (await mcpCall(admin.apiKey, "tools/list")).json();
    expect(listing.result.tools.map((tool: { name: string }) => tool.name).sort())
      .toEqual(["get_review_status", "list_recent_reviews"]);
    const args = {
      name: "get_review_status", arguments: { owner: "EXAMPLE", repo: "repo", pullRequestNumber: 17 },
    };
    const response = await mcpCall(admin.apiKey, "tools/call", args);
    expect(response.status).toBe(200);
    const result = (await response.json()).result.structuredContent;
    expect(result.review).toMatchObject({
      repository: "example/repo", reviewUrl: "https://github.com/example/repo/pull/17#pullrequestreview-50",
      severityCounts: { p0: 0, p1: 1, p2: 0 },
    });
    expect(result.review).not.toHaveProperty("id");
    expect(result.review).not.toHaveProperty("installationId");
    expect(JSON.stringify(result)).not.toContain("privacy-sentinel");
    const listResult = await (await mcpCall(admin.apiKey, "tools/call", { name: "list_recent_reviews" })).json();
    expect(listResult.result.structuredContent.reviews).toHaveLength(1);

    const denied = await (await mcpCall(other.apiKey, "tools/call", args)).json();
    expect(denied.result.isError).toBe(true);
    const restricted = await (await mcpCall(unscoped.apiKey, "tools/list")).json();
    expect(restricted.result.tools).toEqual([]);
    await t.mutation(internal.mcp.revokeApiKey, { id: admin.id });
    expect((await mcpCall(admin.apiKey, "tools/list")).status).toBe(401);
  });

  test("authorizes an MCP client through official DCR and PKCE, with explicit instance consent", async () => {
    const { t } = setup();
    const registered = await t.fetch("/mcp/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [redirectUri],
        client_name: "<script>unverified</script>",
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registered.status).toBe(201);
    const client = await registered.json();
    const verifier = "valid-verifier".repeat(4);
    const hashed = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const challenge = btoa(String.fromCharCode(...hashed)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
    const startOAuth = () => t.fetch("/mcp/oauth/authorize?" + new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "expected-state",
      scope: "reviews:read",
      resource: origin + "/mcp",
    }));
    const auth = await startOAuth();
    expect(auth.status).toBe(302);
    const consentUrl = new URL(auth.headers.get("Location")!);
    const consentPath = consentUrl.pathname + consentUrl.search;
    const requestId = consentUrl.searchParams.get("request")!;
    const consent = await t.fetch(consentPath);
    expect(consent.status).toBe(200);
    const html = await consent.text();
    expect(html).toContain("&lt;script&gt;unverified&lt;/script&gt;");
    expect(html).toContain(redirectUri);
    expect(html).not.toContain(consentToken);
    expect(consent.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");

    const consentDecision = (token: string, from: string, id = requestId) => t.fetch(consentUrl.pathname, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: from },
      body: new URLSearchParams({ token, request: id, decision: "approve" }).toString(),
    });
    expect((await consentDecision(consentToken, "https://wrong.example")).status).toBe(403);
    expect((await consentDecision("b".repeat(64), origin)).status).toBe(403);
    const approval = await consentDecision(consentToken, origin);
    expect(approval.status).toBe(200);
    const link = /<a href="([^"]+)"/.exec(await approval.text())?.[1]?.replace(/&amp;/g, "&");
    const callback = new URL(link!);
    expect(callback.searchParams.get("state")).toBe("expected-state");
    expect(callback.searchParams.get("iss")).toBe(origin);

    const exchange = (codeVerifier: string, code = callback.searchParams.get("code")!) => t.fetch("/mcp/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        resource: origin + "/mcp",
      }).toString(),
    });
    const decoy = await startOAuth();
    const decoyId = new URL(decoy.headers.get("Location")!).searchParams.get("request")!;
    const decoyApproval = await consentDecision(consentToken, origin, decoyId);
    const decoyLink = /<a href="([^"]+)"/.exec(await decoyApproval.text())?.[1]?.replace(/&amp;/g, "&");
    const decoyCode = new URL(decoyLink!).searchParams.get("code")!;
    expect((await exchange("wrong".repeat(10), decoyCode)).status).toBe(400);
    expect((await exchange(verifier, decoyCode)).status).toBe(400);
    const grant = await exchange(verifier);
    expect(grant.status).toBe(200);
    const { access_token: accessToken } = await grant.json();
    expect((await exchange(verifier)).status).toBe(400);

    const tools = await t.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + accessToken,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(tools.status).toBe(200);
    expect((await tools.json()).result.tools).toHaveLength(2);
  });

  test("MCP-4 refresh grant rotates the access token and a replayed refresh token revokes the grant", async () => {
    const { t } = setup();
    const registered = await t.fetch("/mcp/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [redirectUri],
        client_name: "refresh fixture",
        token_endpoint_auth_method: "none",
      }),
    });
    expect(registered.status).toBe(201);
    const client = await registered.json();
    const verifier = "refresh-verifier".repeat(4);
    const hashed = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const challenge = btoa(String.fromCharCode(...hashed)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
    const auth = await t.fetch("/mcp/oauth/authorize?" + new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "refresh-state",
      scope: "reviews:read",
      resource: origin + "/mcp",
    }));
    const consentUrl = new URL(auth.headers.get("Location")!);
    const requestId = consentUrl.searchParams.get("request")!;
    const approval = await t.fetch(consentUrl.pathname, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
      body: new URLSearchParams({ token: consentToken, request: requestId, decision: "approve" }).toString(),
    });
    expect(approval.status).toBe(200);
    const link = /<a href="([^"]+)"/.exec(await approval.text())?.[1]?.replace(/&amp;/g, "&");
    const code = new URL(link!).searchParams.get("code")!;

    const first = await t.fetch("/mcp/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        resource: origin + "/mcp",
      }).toString(),
    });
    expect(first.status).toBe(200);
    const issued = await first.json();
    expect(typeof issued.refresh_token).toBe("string");

    const refresh = (refreshToken: string) => t.fetch("/mcp/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: refreshToken,
        resource: origin + "/mcp",
      }).toString(),
    });
    const listTools = (accessToken: string) => t.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + accessToken,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    const rotated = await refresh(issued.refresh_token);
    expect(rotated.status).toBe(200);
    const next = await rotated.json();
    expect(next.access_token).not.toBe(issued.access_token);
    expect(next.refresh_token).not.toBe(issued.refresh_token);
    const tools = await listTools(next.access_token);
    expect(tools.status).toBe(200);
    expect((await tools.json()).result.tools).toHaveLength(2);

    expect((await refresh(issued.refresh_token)).status).toBe(400);
    expect((await refresh(next.refresh_token)).status).toBe(400);
  });

  test("rejects raw worker errors and fences manual publication by generation", async () => {
    const { deliver, worker } = setup();
    await deliver();
    const { id, lease } = await (await worker("claim")).json();
    expect((await worker("finish", {
      id, lease, status: "failed", errorCode: "private_source_snippet",
    })).status).toBe(400);
    expect((await worker("finish", { id, lease, status: "completed", findingCount: 2 })).status)
      .toBe(200);
    expect((await worker("published", { id, generation: 1, reviewId: 98 })).status).toBe(200);
    expect((await worker("published", { id, generation: 1, reviewId: 99 })).status).toBe(409);
    expect((await worker("rerun", { id })).status).toBe(200);
    const second = await (await worker("claim")).json();
    expect(second.generation).toBe(2);
    await worker("finish", { id, lease: second.lease, status: "completed" });
    expect((await worker("published", { id, generation: 1, reviewId: 98 })).status).toBe(409);
  });

  test("TRIG-4 a rerun records that the pull request is a draft now and history carries its current head", async () => {
    const { deliver, worker } = setup();
    await deliver();
    const first = await (await worker("claim")).json();
    await worker("finish", { id: first.id, lease: first.lease, status: "completed", findingCount: 0 });
    expect((await worker("rerun", { id: first.id, draft: true })).status).toBe(200);
    const [job] = await (await worker("history")).json();
    expect(job).toMatchObject({ draft: true, pullHead: job.head, status: "queued" });
  });

  test("a rerun that does not run Flowcheck clears the previous Flowcheck fields", async () => {
    const { deliver, worker, t } = setup();
    await deliver();
    const first = await (await worker("claim")).json();
    await t.mutation(internal.jobs.finish, {
      id: first.id, lease: first.lease, status: "completed", findingCount: 0, flowcheckStatus: "passed", flowcheckFlowCount: 2, flowcheckPassedCount: 2,
    });
    expect((await worker("rerun", { id: first.id })).status).toBe(200);
    const second = await (await worker("claim")).json();
    await t.mutation(internal.jobs.finish, { id: second.id, lease: second.lease, status: "completed", findingCount: 0 });
    const [job] = await (await worker("history")).json();
    expect(job.status).toBe("completed");
    expect(job).not.toHaveProperty("flowcheckStatus");
    expect(job).not.toHaveProperty("flowcheckFlowCount");
    expect(job).not.toHaveProperty("flowcheckPassedCount");
  });

  test("stores Flowcheck counts and status on finish and projects them in history", async () => {
    const { deliver, worker, t } = setup();
    await deliver();
    const { id, lease } = await (await worker("claim")).json();
    expect(await t.mutation(internal.jobs.finish, {
      id, lease, status: "completed", findingCount: 0, flowcheckStatus: "passed", flowcheckFlowCount: 2, flowcheckPassedCount: 2,
    })).toBe(true);
    const [job] = await (await worker("history")).json();
    expect(job).toMatchObject({ status: "completed", flowcheckStatus: "passed", flowcheckFlowCount: 2, flowcheckPassedCount: 2 });
    const [stored] = await t.run((ctx) => ctx.db.query("reviewJobs").take(1));
    expect(Object.keys(stored).filter((key) => key.startsWith("flowcheck")).sort())
      .toEqual(["flowcheckFlowCount", "flowcheckPassedCount", "flowcheckStatus"]);
  });

  test("lets an authorized worker enqueue a source-free projection only", async () => {
    const { worker, t } = setup();
    const projection = {
      installationId: 44, repositoryId: 20, owner: "example", repo: "repo",
      number: 17, head: oldestHead, sourceAt: Date.parse("2026-11-28T12:00:00Z"),
    };
    expect((await worker("enqueue", projection, "wrong-token")).status).toBe(401);
    expect((await worker("enqueue", { ...projection, installationId: 21 })).status).toBe(400);
    expect((await worker("enqueue", { ...projection, head: "not-a-sha" })).status).toBe(400);
    expect((await worker("enqueue", { ...projection, owner: "../escape" })).status).toBe(400);
    expect((await worker("enqueue", { ...projection, diff: "source-privacy-sentinel" })).status).toBe(200);
    const jobs = await t.run((ctx) => ctx.db.query("reviewJobs").take(10));
    expect(jobs).toHaveLength(1);
    expect(JSON.stringify(jobs)).not.toContain("privacy-sentinel");
    expect(jobs[0]).not.toHaveProperty("diff");
  });
});
