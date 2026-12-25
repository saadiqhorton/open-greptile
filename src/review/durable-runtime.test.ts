import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdtemp, readdir, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDurableInvestigation, withDurableSessionLock } from "./durable-runtime.ts";

const servers: Server[] = [];
const directories: string[] = [];
const held: ServerResponse[] = [];
const calls: Array<Record<string, unknown>> = [];
const baseLimits = { calls: 2, elapsedMs: 5000, tokens: 2048, toolBytes: 4096 };

afterEach(async () => {
  calls.length = 0;
  // A response a fixture is holding open outlives the aborted request that owned it.
  for (const response of held.splice(0)) response.destroy();
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixtureServer(responses: Array<(response: import("node:http").ServerResponse, request: Record<string, unknown>) => void>) {
  let index = 0;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    calls.push(body);
    const respond = responses[index++];
    if (!respond) {
      response.writeHead(429, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "budget test unexpectedly dispatched" } }));
      return;
    }
    respond(response, body);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture server did not bind");
  return `http://127.0.0.1:${address.port}/v1`;
}

const send = (response: ServerResponse, event: unknown) => response.write(`data: ${JSON.stringify(event)}\n\n`);
const stream = (response: ServerResponse) =>
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
/** A tool round, billed as `usage`. A fixture is called with its request body too, so this takes only the response. */
function toolCallWith(usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) {
  return (response: ServerResponse) => {
    stream(response);
    send(response, { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "inspect", arguments: '{"path":"src/a.ts"}' } }] }, finish_reason: null }] });
    send(response, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    send(response, { choices: [], usage });
    response.end("data: [DONE]\n\n");
  };
}
const toolCall = toolCallWith({ prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 });
function providerFailure(response: ServerResponse, status: number) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { message: `fixture provider failure ${status}` } }));
}
function answer(response: ServerResponse) {
  stream(response);
  send(response, { choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }] });
  send(response, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
  send(response, { choices: [], usage: { prompt_tokens: 18, completion_tokens: 2, total_tokens: 20 } });
  response.end("data: [DONE]\n\n");
}

function options(directory: string, baseUrl: string, limits = baseLimits) {
  return {
    directory,
    provider: { kind: "openai-compatible" as const, model: "fixture", baseUrl },
    instructions: "Review the supplied synthetic fixture using only the provided tool.",
    prompt: "Inspect the changed file and answer done.",
    tools: [{
      name: "inspect",
      description: "Read one fixture file.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
      execute: async (input: unknown) => ({ source: `fixture:${(input as { path: string }).path}` }),
    }],
    limits,
  };
}

async function directory() {
  const path = await mkdtemp(join(tmpdir(), "pi-durable-runtime-"));
  directories.push(path);
  return path;
}

/** Open descriptors this process still holds on `path`; linux exposes them, and other platforms skip the count. */
async function openHandles(path: string) {
  if (process.platform !== "linux") return 0;
  const descriptors = await readdir("/proc/self/fd").catch(() => []);
  let held = 0;
  for (const descriptor of descriptors) {
    const target = await readlink(`/proc/self/fd/${descriptor}`).catch(() => "");
    if (target === path) held++;
  }
  return held;
}

describe("Pi Durable review runtime", () => {
  it("persists a tool result and blocks the next provider request at the call budget", async () => {
    const baseUrl = await fixtureServer([toolCall]);
    const dir = await directory();
    let toolRuns = 0;
    let callbacks = 0;
    const input = options(dir, baseUrl, { ...baseLimits, calls: 1 });
    input.tools[0]!.execute = async (args) => { toolRuns++; return { source: (args as { path: string }).path }; };
    const first = await runDurableInvestigation({ ...input, onToolResult: () => callbacks++ });
    expect(first.incomplete).toBe(true);
    expect(first.exhausted).toBe("calls");
    expect(calls).toHaveLength(1);
    expect(toolRuns).toBe(1);
    expect(first.toolResults).toContainEqual({ name: "inspect", arguments: { path: "src/a.ts" }, result: { source: "src/a.ts" } });
    expect(callbacks).toBe(1);

    const again = await runDurableInvestigation({ ...input, onToolResult: () => callbacks++ });
    expect(calls).toHaveLength(1);
    expect(toolRuns).toBe(1);
    expect(again.toolResults).toEqual(first.toolResults);
    expect(callbacks).toBe(2);
  }, 20000);

  it("streams text, commits the final answer, and reports actual provider usage", async () => {
    const baseUrl = await fixtureServer([toolCall, answer]);
    const dir = await directory();
    const deltas: string[] = [];
    const result = await runDurableInvestigation({ ...options(dir, baseUrl, { ...baseLimits, calls: 3 }), onText: (text) => deltas.push(text) });
    expect(result.incomplete).toBe(false);
    expect(result.text).toBe("done");
    expect(deltas.join("")).toContain("done");
    expect(result.usage).toMatchObject({ input: 30, output: 6, total: 36 });
    expect(result.metrics.calls).toBe(2);
    expect(calls).toHaveLength(2);
  }, 20000);

  it("resumes an aborted review without repeating the committed tool result", async () => {
    const dir = await directory();
    let releaseInFlight = () => {};
    const inFlight = new Promise<void>((resolve) => { releaseInFlight = resolve; });
    const baseUrl = await fixtureServer([
      toolCall,
      // Holds the second request open until the abort fires: the host stops while the model answers.
      (response) => { held.push(response); releaseInFlight(); },
      answer,
    ]);
    let toolRuns = 0;
    const input = options(dir, baseUrl, { calls: 4, elapsedMs: 20000, tokens: 20000, toolBytes: 4096 });
    input.tools[0]!.execute = async (args) => { toolRuns++; return { source: (args as { path: string }).path }; };

    const controller = new AbortController();
    const first = runDurableInvestigation({ ...input, signal: controller.signal });
    await inFlight;
    expect(calls).toHaveLength(2);
    controller.abort();
    const interrupted = await first;
    expect(interrupted.incomplete).toBe(true);
    expect(interrupted.exhausted).toBe("interrupted");
    expect(interrupted.text).toBe("");
    expect(toolRuns).toBe(1);

    const resumed = await runDurableInvestigation(input);
    expect(resumed.incomplete).toBe(false);
    expect(resumed.text).toBe("done");
    expect(resumed.toolResults).toEqual(interrupted.toolResults);
    // Only the interrupted request is sent again; the committed tool result is reused.
    expect(toolRuns).toBe(1);
    expect(calls).toHaveLength(3);

    const reopened = await runDurableInvestigation(input);
    expect(reopened.text).toBe("done");
    expect(calls).toHaveLength(3);
    expect(toolRuns).toBe(1);
  }, 20000);

  it("stops dispatching at the call budget instead of letting a retry past it", async () => {
    // Every response asks for another tool round, so nothing but the budget can end the run.
    const baseUrl = await fixtureServer(Array.from({ length: 8 }, () => toolCall));
    const dir = await directory();
    const limits = { ...baseLimits, calls: 2, tokens: 100_000 };
    const result = await runDurableInvestigation(options(dir, baseUrl, limits));
    expect(result.incomplete).toBe(true);
    expect(result.exhausted).toBe("calls");
    expect(calls).toHaveLength(2);
    expect(result.metrics.calls).toBe(calls.length);
  }, 20000);

  it("clamps every request to the remaining token budget and reports the spent tokens", async () => {
    const spent = 5000;
    const usage = { prompt_tokens: spent, completion_tokens: 0, total_tokens: spent };
    const baseUrl = await fixtureServer([toolCallWith(usage), toolCallWith(usage)]);
    const dir = await directory();
    const limits = { calls: 8, elapsedMs: 20000, tokens: 6000, toolBytes: 4096 };
    const result = await runDurableInvestigation(options(dir, baseUrl, limits));
    expect(result.incomplete).toBe(true);
    expect(result.exhausted).toBe("tokens");
    expect(calls.length).toBeLessThan(limits.calls);
    let billed = 0;
    for (const body of calls) {
      // Either spelling the OpenAI-compatible API allows.
      const ceiling = body.max_tokens ?? body.max_completion_tokens;
      expect(typeof ceiling).toBe("number");
      expect(ceiling as number).toBeLessThanOrEqual(Math.max(1, limits.tokens - billed));
      billed += spent;
    }
  }, 20000);

  it("retries a session whose run failed at the provider instead of reusing the dead submission", async () => {
    const baseUrl = await fixtureServer([
      (response: ServerResponse) => providerFailure(response, 400),
      toolCall,
      answer,
    ]);
    const dir = await directory();
    const input = options(dir, baseUrl, { ...baseLimits, calls: 4, tokens: 20_000 });
    const failed = await runDurableInvestigation(input);
    expect(failed.incomplete).toBe(true);
    expect(failed.exhausted).toBe("model");
    expect(calls).toHaveLength(1);

    const retried = await runDurableInvestigation(input);
    expect(retried.incomplete).toBe(false);
    expect(retried.text).toBe("done");
    expect(calls).toHaveLength(3);
  }, 20000);

  it("releases the budget database after a completed run and an early deadline", async () => {
    const budgetFile = "session.budget.sqlite";
    const baseUrl = await fixtureServer([toolCall, answer]);
    const dir = await directory();
    const completed = await runDurableInvestigation(options(dir, baseUrl, { ...baseLimits, calls: 3, tokens: 20_000 }));
    expect(completed.incomplete).toBe(false);
    expect(await openHandles(join(dir, budgetFile))).toBe(0);
    // A directory still held open by its sqlite connection does not delete.
    await expect(rm(dir, { recursive: true })).resolves.toBeUndefined();

    const expired = await directory();
    const limits = { ...baseLimits, calls: 3, elapsedMs: 600, tokens: 20_000 };
    expect((await runDurableInvestigation(options(expired, baseUrl, limits))).exhausted).not.toBeUndefined();
    await new Promise((done) => setTimeout(done, 650));
    // The deadline elapsed before this run opened anything: the early return still releases the ledger.
    const late = await runDurableInvestigation(options(expired, baseUrl, limits));
    expect(late.exhausted).toBe("elapsedMs");
    expect(await openHandles(join(expired, budgetFile))).toBe(0);
    await expect(rm(expired, { recursive: true })).resolves.toBeUndefined();
  }, 20000);

  it("continues a resumed session instead of submitting the question again", async () => {
    const dir = await directory();
    let releaseInFlight = () => {};
    const inFlight = new Promise<void>((resolve) => { releaseInFlight = resolve; });
    const baseUrl = await fixtureServer([
      toolCall,
      (response: ServerResponse) => { held.push(response); releaseInFlight(); },
      answer,
    ]);
    const input = options(dir, baseUrl, { calls: 4, elapsedMs: 20000, tokens: 20_000, toolBytes: 4096 });
    const controller = new AbortController();
    const first = runDurableInvestigation({ ...input, signal: controller.signal });
    await inFlight;
    controller.abort();
    expect((await first).exhausted).toBe("interrupted");

    const resumed = await runDurableInvestigation(input);
    expect(resumed.incomplete).toBe(false);
    const messages = calls.at(-1)!.messages as Array<{ role: string; content: string }>;
    expect(messages.filter((message) => message.role === "user" && message.content === input.prompt)).toHaveLength(1);
    expect(messages.filter((message) => message.role === "user" && message.content.startsWith("Continue the review"))).toHaveLength(1);
  }, 20000);

  it("serializes concurrent access with a crash-released sqlite lock", async () => {
    const dir = await directory();
    let nestedError: unknown;
    await withDurableSessionLock(dir, async () => {
      nestedError = await withDurableSessionLock(dir, async () => undefined).catch((error: unknown) => error);
    });
    expect(nestedError).toMatchObject({ message: "Durable review session is already open" });
    await expect(withDurableSessionLock(dir, async () => "reopened")).resolves.toBe("reopened");
  });

  it("keeps the original elapsed-time deadline after reopening the session", async () => {
    const baseUrl = await fixtureServer([toolCall]);
    const dir = await directory();
    const limits = { ...baseLimits, calls: 1, elapsedMs: 600 };
    const first = await runDurableInvestigation(options(dir, baseUrl, limits));
    expect(first.exhausted).toBe("calls");
    await new Promise((done) => setTimeout(done, 650));
    const resumed = await runDurableInvestigation(options(dir, baseUrl, limits));
    expect(resumed.exhausted).toBe("elapsedMs");
    expect(calls).toHaveLength(1);
  }, 20000);
});
