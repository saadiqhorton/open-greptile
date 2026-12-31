import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runReview } from "./index.ts";
import type { ReviewSettings } from "./policy.ts";
import { renderSummary } from "./summary.ts";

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
  const directory = mkdtempSync(join(tmpdir(), "summary-settings-"));
  directories.push(directory);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
      cwd: directory,
      encoding: "utf8",
    }).trim();
  const write = (path: string, content: string) => {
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

interface ModelInput {
  patches: Array<{ path: string; diff: string }>;
  changedLines: unknown[];
  rules: Array<{ path: string; content: string; appliesTo: string[] }>;
  diagramRequested: boolean;
}

async function fakeOllama(reply: object) {
  let input = "";
  const server = createServer(async (request, result) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    input = body.messages.at(-1).content;
    result.setHeader("content-type", "application/json");
    result.end(JSON.stringify({ message: { content: JSON.stringify(reply) } }));
  });
  servers.push(server);
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("bad server address");
  return {
    provider: { kind: "ollama" as const, model: "fixture", baseUrl: "http://127.0.0.1:" + address.port },
    input: () => JSON.parse(input) as ModelInput,
  };
}

const rateBase = "export function calculateFinalRate() {\n  return 120;\n}\n";
const rateHead = "export function calculateFinalRate() {\n  return '120';\n}\n";
const sequence = "sequenceDiagram\n  participant Q as Queue\n  participant R as Rates\n  Q->>R: recalculate";

/** Commits one changed file and runs the real review against a fake model that returns `diagram`. */
async function run(settingsDefaults: ReviewSettings[], diagram: string | null = null) {
  const repo = repository();
  repo.write("lib/rates.ts", rateBase);
  const base = repo.commit("baseline");
  repo.write("lib/rates.ts", rateHead);
  const head = repo.commit("change");
  const model = await fakeOllama({
    summary: "Changed the rate calculation.", findings: [], diagram, draftTests: null,
  });
  const result = await runReview({
    repositoryPath: repo.directory,
    base,
    head,
    provider: model.provider,
    settingsDefaults,
  });
  return { result, input: model.input };
}

describe("dashboard summary settings (OUT-11, OUT-31)", () => {
  it("hides the confidence score section when the dashboard disables it", async () => {
    const { result } = await run([{ summary: { confidence: { enabled: false } } }]);
    expect(result.summarySettings?.sections.confidence.enabled).toBe(false);
    expect(renderSummary(result, { settings: result.summarySettings })).not.toContain("Confidence Score");
  });

  it("wraps the confidence score section in a collapsed details block when the dashboard collapses it", async () => {
    const { result } = await run([{ summary: { confidence: { collapsed: true } } }]);
    expect(result.summarySettings?.sections.confidence.collapsed).toBe(true);
    expect(renderSummary(result, { settings: result.summarySettings })).toMatch(
      /<details>\n<summary><h3>Confidence Score: \d\/5<\/h3><\/summary>/,
    );
  });
});

describe("dashboard summary settings (OUT-12, OUT-29, OUT-49)", () => {
  it("omits the OpenGreptile Summary text section when the dashboard disables it", async () => {
    const { result } = await run([{ summary: { text: false } }]);
    expect(result.summarySettings?.sections.text.enabled).toBe(false);
    expect(renderSummary(result, { settings: result.summarySettings })).not.toContain("OpenGreptile Summary");
  });

  it("collapses the OpenGreptile Summary text section when the dashboard collapses it", async () => {
    const { result } = await run([{ summary: { text: { collapsed: true } } }]);
    expect(result.summarySettings?.sections.text.collapsed).toBe(true);
    expect(renderSummary(result, { settings: result.summarySettings })).toContain(
      "<details>\n<summary><h3>OpenGreptile Summary</h3></summary>",
    );
  });
});

describe("dashboard summary settings (OUT-13, OUT-30)", () => {
  it("omits the Important Files Changed section when the dashboard disables it", async () => {
    const { result } = await run([{ summary: { findings: false } }]);
    expect(result.summarySettings?.sections.findings.enabled).toBe(false);
    expect(renderSummary(result, { settings: result.summarySettings })).not.toContain("Important Files Changed");
  });

  it("collapses the Important Files Changed section when the dashboard collapses it", async () => {
    const { result } = await run([{ summary: { findings: { collapsed: true } } }]);
    expect(result.summarySettings?.sections.findings.collapsed).toBe(true);
    expect(renderSummary(result, { settings: result.summarySettings })).toContain(
      "<details>\n<summary><h3>Important Files Changed</h3></summary>",
    );
  });
});

describe("dashboard summary settings (OUT-14, OUT-32, OUT-50)", () => {
  it("does not request a diagram or render one when the dashboard disables the diagram section", async () => {
    const { result, input } = await run([{ summary: { diagram: false } }], sequence);
    expect(input().diagramRequested).toBe(false);
    expect(result.summarySettings?.sections.diagram.enabled).toBe(false);
    expect(result.diagram).toBeUndefined();
    expect(renderSummary(result, { settings: result.summarySettings })).not.toContain("Sequence Diagram");
  });

  it("requests and renders the diagram collapsed by default", async () => {
    const { result, input } = await run([], sequence);
    expect(input().diagramRequested).toBe(true);
    expect(result.summarySettings?.sections.diagram.collapsed).toBe(true);
    expect(renderSummary(result, { settings: result.summarySettings })).toContain(
      "<details>\n<summary><h3>Sequence Diagram</h3></summary>",
    );
  });

  it("opens the diagram section when the dashboard sets it expanded", async () => {
    const { result } = await run([{ summary: { diagram: { collapsed: false } } }], sequence);
    expect(result.summarySettings?.sections.diagram.collapsed).toBe(false);
    expect(renderSummary(result, { settings: result.summarySettings })).toContain(
      "<details open>\n<summary><h3>Sequence Diagram</h3></summary>",
    );
  });
});

describe("dashboard summary settings (OUT-27)", () => {
  it("embeds the badge image when the dashboard turns the badge on", async () => {
    const { result } = await run([{ summary: { badge: true } }]);
    expect(result.summarySettings?.badge).toBe(true);
    const body = renderSummary(result, {
      settings: result.summarySettings,
      badgeUrl: "https://badges.example.test/pr/1.svg",
    });
    expect(body).toContain("[![OpenGreptile:");
    expect(body).toContain("(https://badges.example.test/pr/1.svg)");
  });
});

describe("dashboard rules (RULE-6)", () => {
  it("does not send a rule the dashboard sets to enabled false to the model", async () => {
    const { input } = await run([{ rules: [{ id: "off", rule: "Disabled rule text", enabled: false }] }]);
    expect(input().rules.map((rule) => rule.content)).not.toContain("Disabled rule text");
  });

  it("sends a dashboard rule without an enabled field to the model", async () => {
    const { input } = await run([{ rules: [{ id: "on", rule: "Default enabled rule text" }] }]);
    expect(input().rules).toContainEqual(expect.objectContaining({
      content: "Default enabled rule text",
      appliesTo: ["lib/rates.ts"],
    }));
  });
});
