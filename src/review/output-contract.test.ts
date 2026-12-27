import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runReview } from "./index.ts";
import { defaultSummarySettings, renderFindingComment, renderSummary } from "./summary.ts";

const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function repository() {
  const directory = mkdtempSync(join(tmpdir(), "output-contract-"));
  directories.push(directory);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
      cwd: directory,
      encoding: "utf8",
    }).trim();
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  };
  const commit = (message: string) => {
    git("add", ".");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  return { directory, write, commit };
}

const baseRates = "export function calculateFinalRate() {\n  return 120;\n}\n";
const headRates = "export function calculateFinalRate() {\n  return '120';\n}\n";

async function fakeOllama(response: object) {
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
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("bad server address");
  return {
    provider: { kind: "ollama" as const, model: "fixture", baseUrl: "http://127.0.0.1:" + address.port },
    input: () => JSON.parse(input) as { patches: Array<{ path: string; diff: string }>; changedLines: unknown[] },
  };
}

function finding(overrides: Record<string, unknown> = {}) {
  return {
    path: "lib/rates.ts", line: 2, side: "RIGHT", severity: "P1", title: "Return numeric cents",
    body: "Billing callers expect an integer.", evidence: "return '120';", category: "logic", nitpick: false,
    suggestion: null, suggestionIsReplacement: null, ...overrides,
  };
}

function modelReply(findings: object[], summary = "Changed the rate return type.") {
  return { summary, findings, diagram: null, draftTests: null };
}

describe("review output contract (OUT-39)", () => {
  it("posts a summary, an inline comment and a one-click suggestion block for a changed line", async () => {
    const repo = repository();
    repo.write("lib/rates.ts", baseRates);
    const base = repo.commit("baseline");
    repo.write("lib/rates.ts", headRates);
    const head = repo.commit("change output type");
    const model = await fakeOllama(modelReply([
      finding({ suggestion: "  return 120;", suggestionIsReplacement: true }),
    ]));

    const result = await runReview({ repositoryPath: repo.directory, base, head, provider: model.provider });
    const patch = result.diff?.files.find((entry) => entry.path === "lib/rates.ts")?.patch;
    const body = renderSummary(result, { settings: defaultSummarySettings() });
    const comment = renderFindingComment(result.findings[0]!, patch);

    expect(body).toContain("<summary><h3>OpenGreptile Summary</h3></summary>");
    expect(body).toContain("Changed the rate return type.");
    expect(body).toContain("| lib/rates.ts | P1 Return numeric cents |");
    expect(comment).toContain("**P1 · Return numeric cents**");
    expect(comment).toContain("Billing callers expect an integer.");
    expect(comment).toContain("```suggestion\n  return 120;\n```");
  });
});

describe("severity badges (OUT-54, OUT-56)", () => {
  it("renders a P0 badge on a critical inline comment and in the summary table", async () => {
    const repo = repository();
    repo.write("lib/rates.ts", baseRates);
    const base = repo.commit("baseline");
    repo.write("lib/rates.ts", headRates);
    const head = repo.commit("change output type");
    const model = await fakeOllama(modelReply([finding({ severity: "P0", title: "Return numeric cents" })]));

    const result = await runReview({ repositoryPath: repo.directory, base, head, provider: model.provider });
    const body = renderSummary(result, { settings: defaultSummarySettings() });

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.severity).toBe("P0");
    expect(renderFindingComment(result.findings[0]!)).toMatch(/^\*\*P0 · Return numeric cents\*\*/);
    expect(body).toContain("| lib/rates.ts | P0 Return numeric cents |");
  });

  it("renders a P2 badge on a medium inline comment and in the summary badge", async () => {
    const repo = repository();
    repo.write("lib/rates.ts", baseRates);
    const base = repo.commit("baseline");
    repo.write("lib/rates.ts", headRates);
    const head = repo.commit("change output type");
    const model = await fakeOllama(modelReply([finding({ severity: "P2", title: "Prefer integer cents" })]));

    const result = await runReview({ repositoryPath: repo.directory, base, head, provider: model.provider });
    const url = "https://example.invalid/badge.svg";
    const body = renderSummary(result, {
      settings: { ...defaultSummarySettings(), badge: true }, badgeUrl: url,
    });

    expect(result.findings[0]!.severity).toBe("P2");
    expect(renderFindingComment(result.findings[0]!)).toMatch(/^\*\*P2 · Prefer integer cents\*\*/);
    expect(body).toContain(`[![OpenGreptile: P2 · 1 finding](${url})](${url})`);
    expect(body).toContain("| lib/rates.ts | P2 Prefer integer cents |");
  });
});

describe("reviewed change selection (CLI-18, CLI-131)", () => {
  it("sends only committed, non-binary changes to the model and leaves uncommitted edits out", async () => {
    const repo = repository();
    repo.write("lib/rates.ts", baseRates);
    repo.write("billing.ts", "export const cents = 1;\n");
    const base = repo.commit("baseline");
    repo.write("lib/rates.ts", headRates);
    repo.write("assets/logo.bin", Buffer.from("\u0000\u0001\u0002BINARY_MARKER", "utf8"));
    const head = repo.commit("change output type and add a binary asset");
    // Edited after the head commit: never committed, so the review must not see it.
    repo.write("billing.ts", "export const cents = 'UNCOMMITTED_MARKER';\n");
    const model = await fakeOllama(modelReply([]));

    const result = await runReview({ repositoryPath: repo.directory, base, head, provider: model.provider });

    const input = model.input();
    expect(input.patches.map(({ path }) => path)).toEqual(["lib/rates.ts"]);
    expect(result.diff?.files.map(({ path }) => path)).toEqual(["lib/rates.ts"]);
    const sent = JSON.stringify(input);
    expect(sent).not.toContain("UNCOMMITTED_MARKER");
    expect(sent).not.toContain("BINARY_MARKER");
  });

  it("holds back secret-looking files such as .env and private keys from the model input", async () => {
    const repo = repository();
    repo.write("lib/rates.ts", baseRates);
    const base = repo.commit("baseline");
    repo.write("lib/rates.ts", headRates);
    repo.write(".env.local", "PRIVATE_TOKEN=must-not-send\n");
    repo.write("deploy/server.key", "-----BEGIN PRIVATE KEY-----\nKEY_MARKER\n");
    const head = repo.commit("change output type and add secrets");
    const model = await fakeOllama(modelReply([]));

    const result = await runReview({ repositoryPath: repo.directory, base, head, provider: model.provider });

    const input = model.input();
    expect(input.patches.map(({ path }) => path)).toEqual(["lib/rates.ts"]);
    const sent = JSON.stringify(input);
    expect(sent).not.toContain("must-not-send");
    expect(sent).not.toContain("KEY_MARKER");
    expect(result.diff?.files.map(({ path }) => path)).toEqual(["lib/rates.ts"]);
    expect(JSON.stringify(result.diff)).not.toContain("KEY_MARKER");
  });
});
