import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runReview } from "./index.ts";

const cleanups: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  for (const path of cleanups.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture(config?: object) {
  const directory = mkdtempSync(join(tmpdir(), "summary-review-"));
  cleanups.push(directory);
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args,
  ], { cwd: directory, encoding: "utf8" }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(join(directory, path, ".."), { recursive: true });
    writeFileSync(join(directory, path), text);
  };
  git("init", "--quiet");
  write("src/queue.ts", "export function enqueue(id: string) {\n  return id;\n}\n");
  write("src/charge.ts", "export function charge(key: string) {\n  return key;\n}\n");
  if (config) write(".opengreptile/config.json", JSON.stringify(config));
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  write("src/queue.ts", "export function enqueue(id: string, attempt: number) {\n  return id + attempt;\n}\n");
  write("src/charge.ts", "export function charge(key: string, attempt: number) {\n  return key + attempt;\n}\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "change two files");
  return { repositoryPath: directory, base, head: git("rev-parse", "HEAD") };
}

async function ollama(response: object) {
  const inputs: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, result) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    inputs.push(JSON.parse(body.messages.at(-1).content));
    result.setHeader("content-type", "application/json");
    result.end(JSON.stringify({ message: { content: JSON.stringify(response) } }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("bad server address");
  return {
    provider: { kind: "ollama" as const, model: "fixture", baseUrl: "http://127.0.0.1:" + address.port },
    inputs,
  };
}

const sequence = "sequenceDiagram\n  participant Q as Queue\n  participant C as charge\n  Q->>C: charge(order-42)\n  C-->>Q: accepted";

describe("sequence diagram and P-levels on a multi-file review (P1-05, P1-08)", () => {
  it("requests and stores a sequence diagram for a multi-file change", async () => {
    const changes = fixture();
    const model = await ollama({
      summary: "Changed the retry path.",
      findings: [{
        path: "src/charge.ts", line: 2, side: "RIGHT", severity: "P1", title: "Unstable key",
        body: "The key now includes the attempt.", evidence: "  return key + attempt;", category: "logic", nitpick: false,
        // The replacement is applied as source by a suggestion block, so its indentation must survive.
        suggestion: "    return key;", suggestionIsReplacement: true,
      }],
      diagram: sequence,
      draftTests: null,
    });
    const result = await runReview({ ...changes, provider: model.provider });

    expect(model.inputs[0].diagramRequested).toBe(true);
    expect(result.diagram).toContain("sequenceDiagram");
    expect(result.findings[0].severity).toBe("P1");
    expect(result.findings[0].suggestion).toBe("    return key;");
    expect(result.findings[0].suggestionIsReplacement).toBe(true);
    expect(result.confidence).toBe(2);
    expect(result.summarySettings?.sections.diagram.enabled).toBe(true);
  });

  it("does not mark a replacement that had to be truncated as one-click applicable", async () => {
    const changes = fixture();
    const model = await ollama({
      summary: "Changed the retry path.",
      findings: [{
        path: "src/charge.ts", line: 2, side: "RIGHT", severity: "P1", title: "Unstable key",
        body: "The key now includes the attempt.", evidence: "  return key + attempt;", category: "logic", nitpick: false,
        suggestion: "x".repeat(1_500), suggestionIsReplacement: true,
      }],
      diagram: null,
      draftTests: null,
    });
    const result = await runReview({ ...changes, provider: model.provider });
    expect(result.findings[0].suggestion).toHaveLength(1_000);
    expect(result.findings[0].suggestionIsReplacement).toBeUndefined();
  });

  it("does not request a diagram when the summary disables it", async () => {
    const changes = fixture({ summary: { diagram: false } });
    const model = await ollama({ summary: "Changed two files.", findings: [], diagram: sequence, draftTests: null });
    const result = await runReview({ ...changes, provider: model.provider });

    expect(model.inputs[0].diagramRequested).toBe(false);
    expect(result.summarySettings?.sections.diagram.enabled).toBe(false);
    // Extras were not requested, so the model's diagram is not stored either.
    expect(result.diagram).toBeUndefined();
  });

  it("uses the readiness assessment for a complete review with no findings", async () => {
    const changes = fixture();
    const model = await ollama({
      summary: "The changes follow the existing retry pattern.",
      findings: [], reviewReadiness: 4, diagram: null, draftTests: null,
    });
    const result = await runReview({ ...changes, provider: model.provider });

    expect(result).toMatchObject({ verdict: "clean", confidence: 4, findings: [], outsideDiff: [] });
  });

  it("caps confidence when a model finding cannot be verified", async () => {
    const changes = fixture();
    const model = await ollama({
      summary: "The changes look ready.",
      findings: [{
        path: "src/charge.ts", line: 2, side: "RIGHT", severity: "P2", title: "Bad citation",
        body: "This citation must not be accepted.", evidence: "return key;", category: "logic", nitpick: false,
        suggestion: null, suggestionIsReplacement: null,
      }],
      reviewReadiness: 5, diagram: null, draftTests: null,
    });
    const result = await runReview({ ...changes, provider: model.provider });

    expect(result).toMatchObject({ verdict: "incomplete", confidence: 3, findings: [], outsideDiff: [] });
  });
});
