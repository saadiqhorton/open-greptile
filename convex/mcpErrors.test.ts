// @vitest-environment edge-runtime
/// <reference types="vite/client" />

import mcpTest from "@convex-dev/mcp/test";
import { convexTest } from "convex-test";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob(["./**/*.{js,ts}", "!./**/*.test.ts"]);

function setup() {
  const t = convexTest(schema, modules);
  mcpTest.register(t);
  const createKey = (scopes: string[]) =>
    t.action(internal.mcp.createApiKeyForUser, { userId: "instance-admin", scopes });
  const post = (apiKey: string | undefined, body: string, protocolVersion = "2025-06-18") =>
    t.fetch("/mcp", {
      method: "POST",
      headers: {
        ...(apiKey ? { Authorization: "Bearer " + apiKey } : {}),
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": protocolVersion,
      },
      body,
    });
  const rpc = (apiKey: string, message: object) => post(apiKey, JSON.stringify(message));
  return { t, createKey, post, rpc };
}

// The MCP server needs its own public URL to build OAuth metadata.
beforeEach(() => {
  vi.stubEnv("CONVEX_SITE_URL", "https://example.convex.site");
});

describe("MCP JSON-RPC error responses", () => {
  test("malformed JSON from an authenticated client is answered with HTTP 400 and code -32700", async () => {
    const { createKey, post } = setup();
    const admin = await createKey(["reviews:read"]);
    const response = await post(admin.apiKey, "{not json");
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.code).toBe(-32700);
    expect(body.id).toBeNull();
  });

  test("an empty JSON-RPC batch is rejected with HTTP 400 and code -32600", async () => {
    const { createKey, rpc } = setup();
    const admin = await createKey(["reviews:read"]);
    const response = await rpc(admin.apiKey, []);
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32600);
  });

  test("a message without jsonrpc 2.0 is answered with code -32600 on the legacy path", async () => {
    const { createKey, rpc } = setup();
    const admin = await createKey(["reviews:read"]);
    const response = await rpc(admin.apiKey, { jsonrpc: "1.0", id: 1, method: "tools/list" });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error.code).toBe(-32600);
    expect(body.id).toBeNull();
  });

  test("a 2026-07-28 request without jsonrpc 2.0 is rejected with HTTP 400 and code -32600", async () => {
    const { createKey, post } = setup();
    const admin = await createKey(["reviews:read"]);
    const response = await post(admin.apiKey, JSON.stringify({ id: 1, method: "tools/list" }), "2026-07-28");
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32600);
  });

  test("an unknown method is answered with code -32601 that echoes the request id", async () => {
    const { createKey, rpc } = setup();
    const admin = await createKey(["reviews:read"]);
    const response = await rpc(admin.apiKey, { jsonrpc: "2.0", id: 7, method: "resources/list" });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.id).toBe(7);
    expect(body.error.code).toBe(-32601);
  });

  test("calling an unknown tool name is answered with code -32602", async () => {
    const { createKey, rpc } = setup();
    const admin = await createKey(["reviews:read"]);
    const response = await rpc(admin.apiKey, {
      jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "delete_everything", arguments: {} },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.id).toBe(3);
    expect(body.error.code).toBe(-32602);
  });

  test("a tool call with invalid arguments returns a tool error result instead of code -32602", async () => {
    const { createKey, rpc } = setup();
    const admin = await createKey(["reviews:read"]);
    const response = await rpc(admin.apiKey, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_review_status", arguments: { owner: "example", repo: "repo" } },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/^Invalid arguments:/);
  });

  test("a tools/call from a key without the reviews:read scope is denied with HTTP 403 insufficient_scope", async () => {
    const { createKey, rpc } = setup();
    const unscoped = await createKey([]);
    const response = await rpc(unscoped.apiKey, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "list_recent_reviews", arguments: {} },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "insufficient_scope" });
    expect(response.headers.get("WWW-Authenticate")).toContain('error="insufficient_scope"');
    expect(response.headers.get("WWW-Authenticate")).toContain('scope="reviews:read"');
  });

  test("a request without a bearer token is rejected with HTTP 401", async () => {
    const { post } = setup();
    const response = await post(undefined, JSON.stringify({ jsonrpc: "2.0", id: 6, method: "ping" }));
    expect(response.status).toBe(401);
  });
});
