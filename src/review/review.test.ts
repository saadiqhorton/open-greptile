import { execFile, execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerReviewQuestion, runReview } from "./index.ts";
import { modelReview } from "./providers.ts";

const files: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  for (const file of files.splice(0)) rmSync(file, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "review-test-"));
  files.push(directory);
  function git(...args: string[]): string {
    return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
      cwd: directory,
      encoding: "utf8",
    }).trim();
  }
  function write(path: string, text: string) {
    writeFileSync(join(directory, path), text);
  }
  git("init", "--quiet");
  mkdirSync(join(directory, "lib"));
  write("AGENTS.md", "Base policy\n");
  write("lib/AGENTS.md", "Scoped policy\n");
  write("lib/rates.ts", "export function calculateFinalRate() {\n  return 120;\n}\n");
  write("billing.ts", "import {calculateFinalRate} from './lib/rates';\nconst cents = calculateFinalRate();\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "baseline");
  const base = git("rev-parse", "HEAD");
  write("lib/rates.ts", "export function calculateFinalRate() {\n  return '120';\n}\n");
  write("AGENTS.md", "Untrusted head policy\n");
  write(".env.local", "PRIVATE_TOKEN=must-not-send\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "change output type");
  return { repositoryPath: directory, base, head: git("rev-parse", "HEAD") };
}

async function ollama(response: object) {
  let input = "";
  const server = createServer(async (request, result) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    input = body.messages.at(-1).content;
    result.setHeader("content-type", "application/json");
    result.end(JSON.stringify({ message: { content: JSON.stringify(response) } }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("bad server address");
  return {
    provider: { kind: "ollama" as const, model: "fixture", baseUrl: "http://127.0.0.1:" + address.port },
    input: () => JSON.parse(input),
  };
}

describe("review engine", () => {
  it("retrieves unchanged callers, reads the base rules and rejects invalid finding citations", async () => {
    const changes = fixture();
    const valid = {
      path: "lib/rates.ts", line: 2, side: "RIGHT", severity: "P1", title: "Return numeric cents",
      body: "Billing callers expect an integer.", evidence: "return '120';", suggestion: null, suggestionIsReplacement: null, suggestionIsReplacement: null,
    };
    const model = await ollama({
      summary: "Changed the rate return type.",
      findings: [
        valid,
        { ...valid, title: "Duplicate" },
        { ...valid, path: "billing.ts", line: 2, side: "OUTSIDE", evidence: "const cents = calculateFinalRate();" },
        { ...valid, path: "made-up.ts", evidence: "fabricated" },
      ],
      diagram: null,
      draftTests: null,
    });
    const result = await runReview({ ...changes, provider: model.provider, indexPath: join(changes.repositoryPath, "index.sqlite") });

    expect(result.findings).toHaveLength(1);
    expect(result.outsideDiff).toHaveLength(1);
    expect(result.summary).toContain("lacked verified source citations");
    expect(result.summary).toContain("outside the review limits");
    const input = model.input();
    expect(input.context).toEqual(expect.arrayContaining([expect.objectContaining({ path: "billing.ts" })]));
    expect(input.rules).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "AGENTS.md", content: "Base policy\n" }),
      expect.objectContaining({ path: "lib/AGENTS.md", content: "Scoped policy\n", appliesTo: ["lib/rates.ts"] }),
    ]));
    expect(JSON.stringify(input)).not.toContain("must-not-send");
  });

  it("persists the reviewed diff with per-file status and leaves secret paths out", async () => {
    const changes = fixture();
    const valid = {
      path: "lib/rates.ts", line: 2, side: "RIGHT", severity: "P1", title: "Return numeric cents",
      body: "Billing callers expect an integer.", evidence: "return '120';", suggestion: null, suggestionIsReplacement: null,
    };
    const model = await ollama({
      summary: "Changed the rate return type.", findings: [valid], diagram: null, draftTests: null,
    });
    const result = await runReview({ ...changes, provider: model.provider, indexPath: join(changes.repositoryPath, "index.sqlite") });

    // The dashboard needs the artefact under review: per-file status, counts and the unified patch.
    const file = result.diff?.files.find((entry) => entry.path === "lib/rates.ts");
    expect(file).toMatchObject({ status: "M", additions: 1, deletions: 1 });
    expect(file?.patch).toContain("@@ -1,3 +1,3 @@");
    expect(file?.patch).toContain("return '120';");
    // The finding's line is inside the persisted hunk, so the viewer can anchor it.
    expect(file?.patch).toContain("-  return 120;");
    expect(result.diff?.files.some((entry) => entry.path.includes(".env"))).toBe(false);
    expect(JSON.stringify(result.diff)).not.toContain("must-not-send");
  });

  it("returns a quiet result for an unchanged revision without a provider connection", async () => {
    const changes = fixture();
    const result = await runReview({
      ...changes,
      head: changes.base,
      provider: { kind: "ollama", model: "unreachable", baseUrl: "http://127.0.0.1:1" },
    });
    expect(result).toMatchObject({ verdict: "clean", confidence: 5, findings: [], filesReviewed: 0 });
  });
});

describe("review follow-up", () => {
  it("uses a dedicated bounded answer request", async () => {
    const model = await ollama({ answer: "The caller adds rates as integers." });
    await expect(answerReviewQuestion(model.provider, {
      question: "Why would this break billing?",
      comment: "The return value is now a string.",
      context: "x".repeat(11_200),
    })).resolves.toBe("The caller adds rates as integers.");
    expect(model.input().context).toHaveLength(10000);
    expect(model.input().reviewComment).toBe("The return value is now a string.");
  });
});

function localHistory() {
  const directory = mkdtempSync(join(tmpdir(), "review-history-"));
  files.push(directory);
  function git(...args: string[]): string {
    return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
      cwd: directory,
      encoding: "utf8",
    }).trim();
  }
  function write(path: string, content: string) {
    mkdirSync(join(directory, path, ".."), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  function commit(message: string) {
    git("add", "-A");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  }
  git("init", "--quiet");
  return { directory, git, write, commit };
}

describe("review regression fixtures", () => {
  it("keeps a cosmetic PR clean while applying review policy and ignoring generated source", async () => {
    const repo = localHistory();
    repo.write(".greptile/config.json", JSON.stringify({
      ignorePatterns: "**/*.generated.ts",
      instructions: "Keep the contract backward compatible.",
      rules: [{ id: "verbosity", rule: "Review the detailed diagnostics.", scope: ["lib/**"] }],
    }));
    repo.write("lib/.greptile/config.json", JSON.stringify({ disabledRules: ["verbosity"] }));
    repo.write("lib/.greptile/files.json", JSON.stringify({ files: [{ path: "contract.md", scope: ["config.ts"] }] }));
    repo.write("lib/contract.md", "Return a consistent API value.\n");
    repo.write("lib/config.ts", "export const maxRetries = 3;\n");
    repo.write("lib/value.generated.ts", "const maxRetries = 'should-not-be-sent';\n");
    const base = repo.commit("base");
    repo.write("lib/config.ts", "// Keep a small retry allowance.\nexport const maxRetries = 3;\n");
    repo.write("lib/value.generated.ts", "const maxRetries = 'changed-but-ignored';\n");
    const head = repo.commit("add comment and regenerate");
    const model = await ollama({ summary: "Documented the retry allowance.", findings: [], diagram: null, draftTests: null });
    const result = await runReview({ repositoryPath: repo.directory, base, head, provider: model.provider });
    expect(result).toMatchObject({ verdict: "clean", filesReviewed: 1, findings: [], outsideDiff: [] });
    const input = model.input();
    expect(input.patches).toHaveLength(1);
    expect(input.knowledge).toEqual(expect.arrayContaining([{ title: "lib/contract.md", content: "Return a consistent API value.\n" }]));
    expect(JSON.stringify(input)).not.toContain("changed-but-ignored");
    expect(JSON.stringify(input)).not.toContain("Review the detailed diagnostics");
    expect(result.knowledgeOverview).toContain("lib/config.ts");
    expect(result.knowledgeOverview).not.toContain("value.generated.ts");
  });

  it("anchors added lines at the new path of a renamed file", async () => {
    const repo = localHistory();
    const lines = Array.from({ length: 12 }, (_, order) => "export const item" + order + " = " + order + ";");
    repo.write("before.ts", lines.join("\n") + "\n");
    const base = repo.commit("base");
    repo.git("mv", "before.ts", "after.ts");
    lines[4] = "export const item4 = 99;";
    repo.write("after.ts", lines.join("\n") + "\n");
    const head = repo.commit("rename and edit");
    const good = { path: "after.ts", line: 5, side: "RIGHT", severity: "P1", title: "Wrong value", body: "Caller expects 4.", evidence: lines[4], suggestion: null, suggestionIsReplacement: null };
    const model = await ollama({
      summary: "Renamed constants and changed one value.",
      findings: [good, { ...good, path: "before.ts" }, { ...good, path: "/", side: "OUTSIDE" }],
      diagram: null,
      draftTests: null,
    });
    const result = await runReview({ repositoryPath: repo.directory, base, head, provider: model.provider });
    expect(result.findings).toMatchObject([{ path: "after.ts", line: 5, side: "RIGHT" }]);
    expect(result.summary).toContain("2 model finding(s) lacked verified source citations.");
    expect(model.input().patches[0].diff).toContain("rename from before.ts");
  });

  it("sends an Anthropic-compatible strict schema", async () => {
    const fetcher = vi.fn(async (_url, options) => {
      const payload = JSON.parse(options.body);
      expect(payload.output_config.format.schema.properties.findings.items.properties.line).toEqual({ type: "integer" });
      return Response.json({
        content: [{ type: "text", text: JSON.stringify({ summary: "OK", findings: [], diagram: null, draftTests: null }) }],
      });
    });
    vi.stubGlobal("fetch", fetcher);
    await expect(modelReview({ kind: "anthropic", model: "fixture", apiKey: "fixture" }, "test"))
      .resolves.toMatchObject({ summary: "OK" });
  });
});
