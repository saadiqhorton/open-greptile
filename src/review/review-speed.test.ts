// Review speed: each model call thinks at a set effort with an output cap, a stalled
// stream is resent instead of holding the review, a gateway that rejects json_schema
// gets JSON mode, prose around the JSON is fixed locally, big diffs need few calls, and
// lockfiles, snapshots and generated files never reach the model.
import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runReview } from "./index.ts";
import { ReviewPolicy } from "./policy.ts";
import { modelReview } from "./providers.ts";
import type { Repository } from "./git.ts";
import type { Provider } from "./types.ts";

const servers: Server[] = [];
const hanging: ServerResponse[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const response of hanging.splice(0)) response.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const validReview = { summary: "ok", findings: [], reviewReadiness: 5, diagram: null, draftTests: null };
const raw = JSON.stringify(validReview);

type Handler = (body: Record<string, unknown>, index: number, outgoing: ServerResponse) => void;

/** A fake HTTP model server; `handler` decides each answer by request index. */
async function server(base: Record<string, unknown>, handler: Handler) {
  const requests: Array<Record<string, unknown>> = [];
  const http = createServer(async (incoming: IncomingMessage, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    requests.push(body);
    handler(body, requests.length - 1, outgoing);
  });
  servers.push(http);
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("bad address");
  return { provider: { ...base, baseUrl: "http://127.0.0.1:" + address.port } as Provider, requests };
}

function sse(outgoing: ServerResponse, content: string) {
  outgoing.writeHead(200, { "content-type": "text/event-stream" });
  outgoing.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  outgoing.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
}

function completion(outgoing: ServerResponse, content: string) {
  outgoing.setHeader("content-type", "application/json");
  outgoing.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] }));
}

const stream = { onModelText: () => {} };

describe("reasoning effort and output cap", () => {
  it("sends reasoning_effort and max_tokens to Chat Completions only when the provider sets them", async () => {
    const limited = await server({ kind: "openai-compatible", model: "m", reasoningEffort: "low", maxOutputTokens: 16000 }, (_b, _i, out) => sse(out, raw));
    await expect(modelReview(limited.provider, "{}", undefined, stream)).resolves.toEqual(validReview);
    expect(limited.requests[0]).toMatchObject({ reasoning_effort: "low", max_tokens: 16000 });

    const plain = await server({ kind: "openai-compatible", model: "m" }, (_b, _i, out) => sse(out, raw));
    await modelReview(plain.provider, "{}", undefined, stream);
    expect(plain.requests[0]).not.toHaveProperty("reasoning_effort");
    expect(plain.requests[0]).not.toHaveProperty("max_tokens");
  });

  it("sends reasoning.effort and max_output_tokens to the Responses API", async () => {
    const { provider, requests } = await server({ kind: "openai", model: "m", apiKey: "k", reasoningEffort: "low", maxOutputTokens: 8000 }, (_b, _i, out) => {
      out.setHeader("content-type", "application/json");
      out.end(JSON.stringify({ status: "completed", output: [{ content: [{ type: "output_text", text: raw }] }] }));
    });
    await expect(modelReview(provider, "{}")).resolves.toEqual(validReview);
    expect(requests[0]).toMatchObject({ reasoning: { effort: "low" }, max_output_tokens: 8000 });
  });
});

describe("a stalled streamed call", () => {
  it("is resent once when the provider sends no headers, and the second answer is used", async () => {
    const { provider, requests } = await server({ kind: "openai-compatible", model: "m", stallMs: 300 }, (_b, index, out) => {
      if (index === 0) hanging.push(out);
      else sse(out, raw);
    });
    await expect(modelReview(provider, "{}", undefined, stream)).resolves.toEqual(validReview);
    expect(requests).toHaveLength(2);
  });

  it("is resent once when the stream goes silent after it starts", async () => {
    const { provider, requests } = await server({ kind: "openai-compatible", model: "m", stallMs: 300 }, (_b, index, out) => {
      if (index > 0) return sse(out, raw);
      out.writeHead(200, { "content-type": "text/event-stream" });
      out.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "thinking" } }] })}\n\n`);
      hanging.push(out);
    });
    await expect(modelReview(provider, "{}", undefined, stream)).resolves.toEqual(validReview);
    expect(requests).toHaveLength(2);
  });

  it("fails as provider_unavailable, naming the stall, when the resend stalls too", async () => {
    const { provider, requests } = await server({ kind: "openai-compatible", model: "m", stallMs: 300 }, (_b, _i, out) => { hanging.push(out); });
    const failure = await modelReview(provider, "{}", undefined, stream).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "provider_unavailable", detail: expect.stringContaining("sent no response for 0 s") });
    expect(requests).toHaveLength(2);
  });

  it("waits out a slow local server that sets no stall limit", async () => {
    const { provider, requests } = await server({ kind: "openai-compatible", model: "m" }, (_b, _i, out) => {
      setTimeout(() => sse(out, raw), 600);
    });
    await expect(modelReview(provider, "{}", undefined, { ...stream, stallMs: undefined })).resolves.toEqual(validReview);
    expect(requests).toHaveLength(1);
  });
});

describe("a call cut off at the token limit", () => {
  it("is sent once more without thinking, and that answer is used", async () => {
    const { provider, requests } = await server({ kind: "openai-compatible", model: "m", reasoningEffort: "low" }, (_b, index, out) => {
      if (index > 0) return sse(out, raw);
      out.writeHead(200, { "content-type": "text/event-stream" });
      out.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "still thinking" } }] })}\n\n`);
      out.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`);
    });
    await expect(modelReview(provider, "{}", undefined, stream)).resolves.toEqual(validReview);
    expect(requests.map(({ reasoning_effort }) => reasoning_effort)).toEqual(["low", "none"]);
  });

  it("fails as before for a provider with no reasoning effort to lower", async () => {
    const { provider, requests } = await server({ kind: "openai-compatible", model: "m" }, (_b, _i, out) => {
      out.writeHead(200, { "content-type": "text/event-stream" });
      out.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "{" }, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`);
    });
    await expect(modelReview(provider, "{}", undefined, stream)).rejects.toMatchObject({ code: "provider_response", detail: expect.stringContaining("finish_reason length") });
    expect(requests).toHaveLength(1);
  });
});

describe("structured output", () => {
  it("asks again in JSON mode, with the schema in the instructions, when the gateway rejects json_schema", async () => {
    const { provider, requests } = await server({ kind: "openai-compatible", model: "m" }, (_b, index, out) => {
      if (index > 0) return completion(out, raw);
      out.statusCode = 400;
      out.setHeader("content-type", "application/json");
      out.end(JSON.stringify({ error: { message: "response_format json_schema is not supported for this model" } }));
    });
    await expect(modelReview(provider, "{}")).resolves.toEqual(validReview);
    expect(requests).toHaveLength(2);
    expect(requests[1].response_format).toEqual({ type: "json_object" });
    const system = (requests[1].messages as Array<{ role: string; content: string }>)[0];
    expect(system.content).toContain("JSON Schema");
  });

  it("does not switch modes for an unrelated 400", async () => {
    const { provider, requests } = await server({ kind: "openai-compatible", model: "m" }, (_b, _i, out) => {
      out.statusCode = 400;
      out.end(JSON.stringify({ error: { message: "model not allowed on this plan" } }));
    });
    await expect(modelReview(provider, "{}")).rejects.toMatchObject({ code: "provider_response" });
    expect(requests).toHaveLength(1);
  });

  it("reads JSON wrapped in prose without a repair call", async () => {
    const { provider, requests } = await server({ kind: "openai-compatible", model: "m" }, (_b, _i, out) => {
      completion(out, `Here is the review:\n${raw}\nLet me know if you need more.`);
    });
    await expect(modelReview(provider, "{}")).resolves.toEqual(validReview);
    expect(requests).toHaveLength(1);
  });
});

function repository() {
  const directory = mkdtempSync(join(tmpdir(), "review-speed-"));
  directories.push(directory);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: directory, encoding: "utf8" }).trim();
  const write = (path: string, text: string) => writeFileSync(join(directory, path), text);
  git("init", "--quiet");
  mkdirSync(join(directory, "src"));
  write("src/values.ts", "export const start = 0;\n");
  write("package-lock.json", "{}\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  return { directory, git, write, base: git("rev-parse", "HEAD") };
}

/** A fake Chat Completions server that records which paths each review call was sent. */
async function recordingModel(base: Record<string, unknown>) {
  const paths: string[][] = [];
  const { provider, requests } = await server(base, (body, _i, out) => {
    const messages = body.messages as Array<{ content: string }>;
    const input = JSON.parse(messages.at(-1)!.content) as { changedLines: Array<{ path: string }> };
    paths.push([...new Set(input.changedLines.map(({ path }) => path))]);
    completion(out, raw);
  });
  return { provider, requests, paths };
}

describe("batching", () => {
  it("splits a large diff into 8,000-character calls unless batchChars says otherwise", async () => {
    const repo = repository();
    repo.write("src/values.ts", Array.from({ length: 600 }, (_, index) => `export const value${index} = ${index};`).join("\n") + "\n");
    repo.git("commit", "--quiet", "-am", "many values");
    const head = repo.git("rev-parse", "HEAD");

    const counts: number[] = [];
    for (const batchChars of [undefined, 24_000, 200_000]) {
      const model = await recordingModel({ kind: "openai-compatible", model: "m" });
      await runReview({ repositoryPath: repo.directory, base: repo.base, head, provider: model.provider, ...(batchChars ? { batchChars } : {}) });
      counts.push(model.requests.length);
    }
    // About 48,000 characters of changed-line records.
    expect(counts).toEqual([7, 3, 1]);
  });
});

describe("default ignores", () => {
  it("never sends a lockfile, snapshot or minified bundle to the model, and still calls the review complete", async () => {
    const repo = repository();
    mkdirSync(join(repo.directory, "src/__snapshots__"));
    repo.write("src/values.ts", "export const start = 1;\n");
    repo.write("package-lock.json", '{\n  "lockfileVersion": 3\n}\n');
    repo.write("src/__snapshots__/view.test.ts.snap", "exports[`view`] = `<div/>`;\n");
    repo.write("src/app.min.js", "var a=1;\n");
    repo.git("add", ".");
    repo.git("commit", "--quiet", "-m", "change");
    const head = repo.git("rev-parse", "HEAD");
    const model = await recordingModel({ kind: "openai-compatible", model: "m" });
    const result = await runReview({ repositoryPath: repo.directory, base: repo.base, head, provider: model.provider });
    expect(model.paths.flat()).toEqual(["src/values.ts"]);
    expect(result.verdict).not.toBe("incomplete");
  });
});

async function policyFor(files: Record<string, string>) {
  const policy = new ReviewPolicy();
  const tree = new Map(Object.keys(files).map((path) => [path, { path, oid: "x", size: files[path].length }]));
  await policy.load({ blob: async (entry: { path: string }) => files[entry.path] } as unknown as Repository, tree);
  return policy;
}

describe("the default ignore list in a repository's policy", () => {
  it("skips lockfiles, snapshots, built output and linguist-generated paths by default", async () => {
    const policy = await policyFor({ ".gitattributes": "# generated clients\napi/generated/** linguist-generated=true\ndocs/** -linguist-generated\n" });
    for (const path of ["package-lock.json", "apps/web/yarn.lock", "src/__snapshots__/a.snap", "dist/app.js", "public/app.min.js", "api/generated/client.ts"]) {
      expect(policy.allowed(path), path).toBe(false);
    }
    for (const path of ["src/index.ts", "src/app.test.ts", "docs/guide.md", "src/styles.css"]) {
      expect(policy.allowed(path), path).toBe(true);
    }
  });

  it("skips the skill packs the base skills-lock.json lists, and the lock file, but not a repository's own skills", async () => {
    const lock = JSON.stringify({ version: 1, skills: { convex: { source: "x" }, "make-it-better": { source: "y" }, "../../src": { source: "crafted" } } });
    const policy = await policyFor({ "skills-lock.json": lock });
    for (const path of [".agents/skills/convex/SKILL.md", ".agents/skills/make-it-better/references/a.md", ".claude/skills/convex", ".claude/skills/convex/SKILL.md", "skills-lock.json"]) {
      expect(policy.allowed(path), path).toBe(false);
    }
    for (const path of [".agents/skills/our-own/SKILL.md", ".claude/skills/our-own/SKILL.md", "src/index.ts", "docs/convex/SKILL.md"]) {
      expect(policy.allowed(path), path).toBe(true);
    }
    const off = await policyFor({ "skills-lock.json": lock, ".opengreptile.json": JSON.stringify({ defaultIgnores: false }) });
    expect(off.allowed(".agents/skills/convex/SKILL.md")).toBe(true);
  });

  it("lets a repository re-include one file with !pattern, or turn the list off", async () => {
    const reinclude = await policyFor({ ".opengreptile.json": JSON.stringify({ ignorePatterns: "!package-lock.json\nscripts/**" }) });
    expect(reinclude.allowed("package-lock.json")).toBe(true);
    expect(reinclude.allowed("yarn.lock")).toBe(false);
    expect(reinclude.allowed("scripts/build.sh")).toBe(false);

    const off = await policyFor({ ".opengreptile.json": JSON.stringify({ defaultIgnores: false }) });
    expect(off.allowed("package-lock.json")).toBe(true);
    expect(off.allowed("dist/app.js")).toBe(true);
  });
});
