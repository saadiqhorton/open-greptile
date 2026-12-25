import assert from "node:assert/strict";
import { z } from "zod";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { assess, type FixtureLabels, type ReplayRecord } from "./index.ts";
import { runReview } from "../index.ts";
import type { ReviewOptions } from "../types.ts";

const exec = promisify(execFile);
const fixtures = [
  { id: "cross-file", path: "src/checkout.ts", base: "export function checkout(subtotal: number, tax: number) {\n  return subtotal + tax;\n}\n", head: "export function checkout(subtotal: number, tax: number) {\n  return subtotal - tax;\n}\n", extra: { path: "src/invoice.ts", text: "import { checkout } from './checkout';\nexport function invoiceTotal(net: number, tax: number) { return checkout(net, tax); }\n" }, expected: { path: "src/checkout.ts", line: 2, description: "Checkout subtracts tax from the subtotal, contradicting the invoice caller's expected total." } },
  { id: "config", path: "config.json", base: '{"requestTimeoutMs":5000}\n', head: '{"requestTimeoutMs":0}\n', expected: { path: "config.json", line: 1, description: "The request timeout is disabled by setting it to zero." } },
  { id: "docs", path: "README.md", base: "Run the app with PORT set to the listening port.\n", head: "Run the app with PORT_NUMBER set to the listening port.\n", extra: { path: "src/server.ts", text: "export const port = Number(process.env.PORT || 3000);\n" }, expected: { path: "README.md", line: 1, description: "The documented environment variable does not match the PORT variable used by the application." } },
  { id: "python", path: "src/discount.py", base: "def final_price(subtotal, discount):\n    return subtotal - discount\n", head: "def final_price(subtotal, discount):\n    return subtotal + discount\n", expected: { path: "src/discount.py", line: 2, description: "The discount is added instead of subtracted." } },
  { id: "clean", path: "src/format.ts", base: "export function formatCount(count: number) {\n  return String(count);\n}\n", head: "export function formatCount(count: number) {\n  return `${count}`;\n}\n", expected: undefined },
] as const;

interface ActiveFixture {
  id: string;
  path: string;
  expected?: { path: string; line: number; description: string };
  text: string;
  relatedPath?: string;
  omitDiff?: boolean;
}

const requestSchema = z.object({
  stream: z.boolean().optional(),
  tools: z.array(z.unknown()).optional(),
  messages: z.array(z.object({ role: z.string(), content: z.unknown().optional() })),
});

async function body(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return requestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

function resultFor(active: ActiveFixture, durable: boolean) {
  const finding = active.expected ? [{
    path: active.expected.path, line: active.expected.line, side: "RIGHT", severity: "P1",
    title: `Incorrect behavior in ${active.id}`, body: active.expected.description,
    evidence: active.text.split("\n")[active.expected.line - 1] ?? "", category: "logic", nitpick: false,
    suggestion: null, suggestionIsReplacement: null,
  }] : [];
  return JSON.stringify({ summary: finding.length ? "A scripted fixture finding." : "No actionable findings.", findings: finding,
    reviewReadiness: finding.length ? 2 : 5, diagram: null, draftTests: null,
    ...(durable ? { reviewedPaths: [active.path] } : {}) });
}

function sse(response: ServerResponse, payloads: unknown[]) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  for (const payload of payloads) response.write(`data: ${JSON.stringify(payload)}\n\n`);
  response.end("data: [DONE]\n\n");
}

async function createRepository(root: string, fixture: { id: string; path: string; base: string; head: string; extra?: { path: string; text: string } }) {
  const repository = join(root, fixture.id);
  await mkdir(dirname(join(repository, fixture.path)), { recursive: true });
  await exec("git", ["init", "-q", repository]);
  await exec("git", ["-C", repository, "config", "user.name", "Evaluation"]);
  await exec("git", ["-C", repository, "config", "user.email", "evaluation@example.invalid"]);
  if ("extra" in fixture && fixture.extra) {
    await mkdir(dirname(join(repository, fixture.extra.path)), { recursive: true });
    await writeFile(join(repository, fixture.extra.path), fixture.extra.text);
  }
  await writeFile(join(repository, fixture.path), fixture.base);
  await exec("git", ["-C", repository, "add", "--all"]);
  await exec("git", ["-C", repository, "commit", "-qm", "fixture base"]);
  const base = (await exec("git", ["-C", repository, "rev-parse", "HEAD"])).stdout.trim();
  await writeFile(join(repository, fixture.path), fixture.head);
  await exec("git", ["-C", repository, "add", "--all"]);
  await exec("git", ["-C", repository, "commit", "-qm", "fixture change"]);
  const head = (await exec("git", ["-C", repository, "rev-parse", "HEAD"])).stdout.trim();
  return { repository, base, head };
}

/** Exercise each engine against a local scripted OpenAI Chat Completions SSE endpoint. */
export async function runFixtureReplay(candidateRoot = process.cwd()) {
  const scratch = await mkdtemp(join(tmpdir(), "og-evaluation-fixtures-"));
  let active: ActiveFixture;
  let providerCalls = 0;
  let requestFault: { failAt: number; seen: number; completed: string[] } | undefined;
  let lastTools = 0;
  const tokenUsage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") throw new Error(`Unexpected fake-provider request ${request.method} ${request.url}`);
      providerCalls++;
      const input = await body(request);
      const messages = input.messages;
      if (requestFault) {
        requestFault.seen++;
        if (requestFault.seen === requestFault.failAt) {
          response.writeHead(503).end("scripted transport interruption");
          return;
        }
        requestFault.completed.push(JSON.stringify(messages));
      }
      const durable = Array.isArray(input.tools) && input.tools.length > 0;
      if (durable && !active.omitDiff) {
        const toolMessages = messages.filter(({ role }) => role === "tool");
        lastTools = toolMessages.length;
        const served = (name: string) => toolMessages.some(({ content }) => String(content).includes(`"name":"${name}"`));
        const requestTool = (name: string, args: object) => sse(response, [
          { choices: [{ delta: { tool_calls: [{ index: 0, id: `fixture-${providerCalls}`, type: "function",
            function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] },
          { choices: [], usage: tokenUsage },
        ]);
        if (!toolMessages.length) return requestTool("list_changes", { offset: 0 });
        if (!served("read_diff")) return requestTool("read_diff", { path: active.path, offset: 0 });
        if (active.relatedPath && !served("read_source")) {
          return requestTool("read_source", { path: active.relatedPath, start: 1, count: 10 });
        }
      }
      const content = resultFor(active, durable);
      if (!input.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }], usage: tokenUsage }));
        return;
      }
      const parts = content.match(/.{1,128}/gs) ?? [content];
      return sse(response, [...parts.map((part) => ({ choices: [{ delta: { content: part }, finish_reason: null }] })), { choices: [{ delta: {}, finish_reason: "stop" }] }, { choices: [], usage: tokenUsage }]);
    } catch (error) {
      console.error("fake provider request failed", error);
      response.statusCode = 500;
      response.end(String(error));
    }
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fake provider did not bind a TCP port");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const output: Array<{ engine: string; fixture: string; calls: number; record: ReplayRecord; assessment: ReturnType<typeof assess> }> = [];
  const candidateModule: { runReview: typeof runReview } = await import(
    pathToFileURL(join(resolve(candidateRoot), "src/review/index.ts")).href
  );
  const revisionFor = async (root: string) => {
    const commit = (await exec("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();
    const hash = createHash("sha256");
    for (const file of ["src/review/index.ts", "src/review/providers.ts", "src/review/types.ts", "src/review/durable-review.ts", "src/review/durable-tools.ts", "src/review/durable-runtime.ts"]) {
      try { hash.update(file).update(await readFile(join(root, file))); } catch { /* the baseline has no durable modules */ }
    }
    return `${commit}+src-${hash.digest("hex").slice(0, 12)}`;
  };
  const revisions = new Map<string, string>([["baseline", await revisionFor(process.cwd())]]);
  revisions.set("candidate", await revisionFor(candidateRoot));
  try {
    for (const fixture of fixtures) {
      const { repository, base, head } = await createRepository(scratch, fixture);
      active = { id: fixture.id, path: fixture.path, expected: fixture.expected, text: fixture.head,
        relatedPath: "extra" in fixture ? fixture.extra.path : undefined,
      };
      const labels: FixtureLabels = { fixture: fixture.id, expected: fixture.expected ? [{ id: fixture.id, ...fixture.expected }] : [], cleanControl: !fixture.expected };
      for (const [engine, review] of [["baseline", runReview], ["candidate", candidateModule.runReview]] as const) {
        const before = providerCalls;
        const started = performance.now();
        lastTools = 0;
        const result = await review({ repositoryPath: repository, base, head,
          provider: { kind: "openai-compatible", model: "offline-fixture", baseUrl },
          ...(engine === "candidate" ? { durable: { storageRoot: join(scratch, "sessions", fixture.id), scope: fixture.id, generation: 1, limits: { calls: 10 } } } : {}),
        });
        const calls = providerCalls - before;
        const record: ReplayRecord = { snapshot: { id: fixture.id, repository, base, head, kind: "quality" },
          engineRevision: revisions.get(engine) ?? engine, policy: "repository base snapshot", provider: { kind: "openai-compatible", model: "offline-fixture", settings: { transport: "local-scripted-sse" } },
          budget: { requests: engine === "candidate" ? 10 : 1 },
          result: { verdict: result.verdict, findings: result.findings.map((finding: { path: string; line: number; title: string }) => ({ path: finding.path, line: finding.line, title: finding.title })) },
          metrics: { elapsedMs: performance.now() - started, providerCalls: calls, tokens: calls * tokenUsage.total_tokens, retries: 0,
            repeatedWork: 0, toolReads: lastTools,
            excludedFiles: result.coverage?.filter(({ kind }) => kind === "excluded").length ?? 0,
            incomplete: result.verdict === "incomplete" },
        };
        const assessment = assess(record, labels);
        assert.equal(calls > 0 && !assessment.falseClean && !assessment.cleanControlFailed, true);
        assert.deepEqual([assessment.missed, assessment.unsupported, assessment.badCitations], [[], [], []]);
        output.push({ engine, fixture: fixture.id, calls, record, assessment });
      }
    }
    const clean = fixtures[4];
    const snapshot = await createRepository(scratch, { ...clean, id: "missing-evidence" });
    active = { id: "missing-evidence", path: clean.path, text: clean.head, omitDiff: true };
    const uncovered = await candidateModule.runReview({
      repositoryPath: snapshot.repository, base: snapshot.base, head: snapshot.head,
      provider: { kind: "openai-compatible", model: "offline-fixture", baseUrl },
      durable: { storageRoot: join(scratch, "uncovered"), scope: active.id, generation: 1 },
    });
    assert.equal(uncovered.verdict, "incomplete");
    assert.equal(uncovered.filesReviewed, 0);

    const fault = await createRepository(scratch, {
      ...clean, id: "interruption",
      head: Array.from({ length: 170 }, (_, index) => `const item${index} = "${"x".repeat(80)}";`).join("\n") + "\n",
    });
    active = { id: "interruption", path: clean.path, text: "", omitDiff: true };
    const faultOptions: ReviewOptions = {
      repositoryPath: fault.repository, base: fault.base, head: fault.head, batchConcurrency: 1,
      provider: { kind: "openai-compatible", model: "offline-fixture", baseUrl },
    };
    const failedAttempt = { failAt: 2, seen: 0, completed: [] as string[] };
    requestFault = failedAttempt;
    await assert.rejects(() => runReview(faultOptions), { code: "provider_unavailable" });
    const retry = { failAt: 0, seen: 0, completed: [] as string[] };
    requestFault = retry;
    await runReview(faultOptions);
    assert.equal(failedAttempt.completed.length, 1);
    assert.equal(retry.completed[0], failedAttempt.completed[0]);
    return {
      fixtures: output,
      uncoveredVerdict: uncovered.verdict,
      baselineInterruption: { attempted: failedAttempt.seen, retryCalls: retry.seen, repeatedCompletedRequests: 1 },
    };
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await runFixtureReplay(process.argv[2]);
  console.log(JSON.stringify(result, null, 2));
}
