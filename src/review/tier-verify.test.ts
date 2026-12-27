import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runReview } from "./index.ts";

const files: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
  }
  for (const file of files.splice(0)) rmSync(file, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "tier-verify-test-"));
  files.push(directory);
  function git(...args: string[]): string {
    return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
      cwd: directory,
      encoding: "utf8",
    }).trim();
  }
  git("init", "--quiet");
  mkdirSync(join(directory, "lib"));
  writeFileSync(join(directory, "lib/rates.ts"), "export function calculateFinalRate() {\n  return 120;\n}\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "baseline");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(directory, "lib/rates.ts"), "export function calculateFinalRate() {\n  return '120';\n}\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "change output type");
  return { repositoryPath: directory, base, head: git("rev-parse", "HEAD") };
}

/** Routes the verifier call by its schema and counts how often each call kind arrives. */
async function fakeOllama(verdictConfirmed: boolean) {
  const calls = { review: 0, verify: 0 };
  const finding = {
    path: "lib/rates.ts", line: 2, side: "RIGHT", severity: "P1", title: "Return numeric cents",
    body: "Billing callers expect an integer.", evidence: "return '120';", category: "logic", nitpick: false, suggestion: null, suggestionIsReplacement: null,
  };
  const server = createServer(async (request, result) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const verifying = "verdicts" in body.format.properties;
    const content = verifying
      ? { verdicts: [{ findingId: 0, confirmed: verdictConfirmed, reason: "checked" }] }
      : { summary: "Changed the rate return type.", findings: [finding], diagram: null, draftTests: null };
    if (verifying) calls.verify++;
    else calls.review++;
    result.setHeader("content-type", "application/json");
    result.end(JSON.stringify({ message: { content: JSON.stringify(content) } }));
  });
  servers.push(server);
  const { promise: listening, resolve: listened } = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listened());
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("bad server address");
  return {
    provider: { kind: "ollama" as const, model: "fixture", baseUrl: "http://127.0.0.1:" + address.port },
    calls,
  };
}

describe("review tier verification", () => {
  it("TIER-6 APEX verification drops findings the verifier rejects", async () => {
    const changes = fixture();
    const model = await fakeOllama(false);
    const result = await runReview({
      ...changes, provider: model.provider, tier: "APEX", indexPath: join(changes.repositoryPath, "index.sqlite"),
    });
    expect(model.calls.verify).toBe(1);
    expect(result.findings).toHaveLength(0);
    expect(result.tier).toBe("APEX");
  });

  it("TIER-6 APEX verification keeps findings the verifier confirms", async () => {
    const changes = fixture();
    const model = await fakeOllama(true);
    const result = await runReview({
      ...changes, provider: model.provider, tier: "APEX", indexPath: join(changes.repositoryPath, "index.sqlite"),
    });
    expect(model.calls.verify).toBe(1);
    expect(result.findings).toHaveLength(1);
  });

  it("TIER-6 BASE review makes no verification call", async () => {
    const changes = fixture();
    const model = await fakeOllama(false);
    const result = await runReview({ ...changes, provider: model.provider, indexPath: join(changes.repositoryPath, "index.sqlite") });
    expect(model.calls.verify).toBe(0);
    expect(result.findings).toHaveLength(1);
    expect(result.tier).toBe("BASE");
  });
});
