import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PullRequestFacts } from "./filters.ts";
import { reviewPreflight, runReview } from "./index.ts";
import type { ReviewSettings } from "./policy.ts";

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
  const directory = mkdtempSync(join(tmpdir(), "settings-behaviour-"));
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

function finding(overrides: Record<string, unknown>) {
  return {
    path: "lib/fees.ts", line: 2, side: "RIGHT", severity: "P1", title: "Finding",
    body: "Callers depend on this.", evidence: "", category: "logic", nitpick: false,
    suggestion: null, suggestionIsReplacement: null, ...overrides,
  };
}

function modelReply(findings: object[]) {
  return { summary: "Changed the fee calculation.", findings, diagram: null, draftTests: null };
}

// Three changed lines, one per comment type under test.
const feesBase = "export function rate(a) {\n  return a + 1;\n}\nexport function fee(b) {\n  return b * 2;\n}\nexport function tax(c) {\n  return c - 1;\n}\n";
const feesHead = "export function rate(a) {\n  return a + '1';\n}\nexport function fee(b) {\n  return b * '2';\n}\nexport function tax(c) {\n  return c - '1';\n}\n";
const feeFindings = [
  finding({ line: 2, title: "Logic finding", evidence: "return a + '1';", category: "logic" }),
  finding({ line: 5, title: "Syntax finding", evidence: "return b * '2';", category: "syntax" }),
  finding({ line: 8, title: "Style finding", evidence: "return c - '1';", category: "style" }),
];

const rateBase = "export function calculateFinalRate() {\n  return 120;\n}\n";
const rateHead = "export function calculateFinalRate() {\n  return '120';\n}\n";

/** Commits base files, then head files on top, and runs the real review against a fake model. */
async function review(setup: {
  base: Record<string, string>;
  head: Record<string, string>;
  findings?: object[];
  settingsDefaults?: ReviewSettings[];
}) {
  const repo = repository();
  for (const [path, text] of Object.entries(setup.base)) repo.write(path, text);
  const base = repo.commit("baseline");
  for (const [path, text] of Object.entries(setup.head)) repo.write(path, text);
  const head = repo.commit("change");
  const model = await fakeOllama(modelReply(setup.findings ?? []));
  const result = await runReview({
    repositoryPath: repo.directory,
    base,
    head,
    provider: model.provider,
    settingsDefaults: setup.settingsDefaults ?? [],
  });
  return { result, input: model.input };
}

/** Commits files as one pull request head and returns the repository for preflight checks. */
function pullRequest(files: Record<string, string>) {
  const repo = repository();
  for (const [path, text] of Object.entries(files)) repo.write(path, text);
  const head = repo.commit("pull request");
  return { repositoryPath: repo.directory, head };
}

describe("review settings: comment types (CFG-3, OUT-6, OUT-7, OUT-8)", () => {
  it("reports only the comment types a repository config lists", async () => {
    const { result } = await review({
      base: {
        "lib/fees.ts": feesBase,
        ".opengreptile/config.json": JSON.stringify({ commentTypes: ["logic", "style"] }),
      },
      head: { "lib/fees.ts": feesHead },
      findings: feeFindings,
    });
    expect(result.findings.map((item) => item.title).sort()).toEqual(["Logic finding", "Style finding"]);
  });

  it("reports a logic finding by default and drops it when commentTypes omits logic", async () => {
    const reported = await review({ base: { "lib/fees.ts": feesBase }, head: { "lib/fees.ts": feesHead }, findings: feeFindings });
    expect(reported.result.findings.map((item) => item.title)).toContain("Logic finding");

    const restricted = await review({
      base: {
        "lib/fees.ts": feesBase,
        ".opengreptile/config.json": JSON.stringify({ commentTypes: ["syntax", "style"] }),
      },
      head: { "lib/fees.ts": feesHead },
      findings: feeFindings,
    });
    expect(restricted.result.findings.map((item) => item.title)).not.toContain("Logic finding");
  });

  it("reports a style finding by default and drops it when commentTypes omits style", async () => {
    const reported = await review({ base: { "lib/fees.ts": feesBase }, head: { "lib/fees.ts": feesHead }, findings: feeFindings });
    expect(reported.result.findings.map((item) => item.title)).toContain("Style finding");

    const restricted = await review({
      base: {
        "lib/fees.ts": feesBase,
        ".opengreptile/config.json": JSON.stringify({ commentTypes: ["logic", "syntax"] }),
      },
      head: { "lib/fees.ts": feesHead },
      findings: feeFindings,
    });
    expect(restricted.result.findings.map((item) => item.title)).not.toContain("Style finding");
  });

  it("reports a syntax finding by default and drops it when commentTypes omits syntax", async () => {
    const reported = await review({ base: { "lib/fees.ts": feesBase }, head: { "lib/fees.ts": feesHead }, findings: feeFindings });
    expect(reported.result.findings.map((item) => item.title)).toContain("Syntax finding");

    const restricted = await review({
      base: {
        "lib/fees.ts": feesBase,
        ".opengreptile/config.json": JSON.stringify({ commentTypes: ["logic", "style"] }),
      },
      head: { "lib/fees.ts": feesHead },
      findings: feeFindings,
    });
    expect(restricted.result.findings.map((item) => item.title)).not.toContain("Syntax finding");
  });
});

describe("review settings: instructions (RULE-10, CFG-14, SET-2)", () => {
  it("sends the instructions setting to the model as a rule for the changed files", async () => {
    const { input } = await review({
      base: {
        "lib/rates.ts": rateBase,
        ".opengreptile/config.json": JSON.stringify({ instructions: "Flag every TODO left in production code." }),
      },
      head: { "lib/rates.ts": rateHead },
    });
    expect(input().rules).toContainEqual(expect.objectContaining({
      content: "Flag every TODO left in production code.",
      appliesTo: ["lib/rates.ts"],
    }));
  });
});

describe("review settings: draft pull requests (TRIG-4, TRIG-26)", () => {
  it("skips a draft pull request when the repository does not opt in", async () => {
    const pr = pullRequest({ "lib/rates.ts": rateBase });
    expect(await reviewPreflight({ ...pr, draft: true })).toBe("draft");
  });

  it("reviews a draft pull request when the root config sets reviewDrafts", async () => {
    const pr = pullRequest({
      ".opengreptile/config.json": JSON.stringify({ reviewDrafts: true }),
      "lib/rates.ts": rateBase,
    });
    expect(await reviewPreflight({ ...pr, draft: true })).toBeUndefined();
  });

  it("reviews a draft pull request once it is marked ready", async () => {
    const pr = pullRequest({ "lib/rates.ts": rateBase });
    expect(await reviewPreflight({ ...pr, draft: true })).toBe("draft");
    expect(await reviewPreflight({ ...pr, draft: false })).toBeUndefined();
  });
});

describe("review settings: pull request filters (TRIG-7, TRIG-9, TRIG-11)", () => {
  it("skips a pull request that carries a filtered label", async () => {
    const pr = pullRequest({
      ".opengreptile/config.json": JSON.stringify({ filters: { labels: ["docs-only"] } }),
    });
    const facts: PullRequestFacts = { labels: ["docs-only"] };
    expect(await reviewPreflight({ ...pr, facts })).toBe("label: docs-only");
    expect(await reviewPreflight({ ...pr, facts: { labels: ["feature"] } })).toBeUndefined();
  });

  it("skips a pull request from a filtered author glob", async () => {
    const pr = pullRequest({
      ".opengreptile/config.json": JSON.stringify({ filters: { authors: ["dependabot*"] } }),
    });
    expect(await reviewPreflight({ ...pr, facts: { author: "dependabot[bot]" } })).toBe("author: dependabot*");
    expect(await reviewPreflight({ ...pr, facts: { author: "alex" } })).toBeUndefined();
  });

  it("skips a pull request that targets a filtered base branch glob", async () => {
    const pr = pullRequest({
      ".opengreptile/config.json": JSON.stringify({ filters: { baseBranches: ["release/*"] } }),
    });
    expect(await reviewPreflight({ ...pr, facts: { baseBranch: "release/2.0" } })).toBe("base branch: release/*");
    expect(await reviewPreflight({ ...pr, facts: { baseBranch: "main" } })).toBeUndefined();
  });
});

describe("review settings: ignorePatterns (TRIG-16, TRIG-17)", () => {
  it("removes files matching ignorePatterns from the model input", async () => {
    const { input, result } = await review({
      base: {
        "lib/rates.ts": rateBase,
        "legacy/rates.ts": rateBase,
        ".opengreptile/config.json": JSON.stringify({ ignorePatterns: "legacy/**" }),
      },
      head: { "lib/rates.ts": rateHead, "legacy/rates.ts": rateHead },
      findings: [finding({ path: "lib/rates.ts", line: 2, title: "Kept", evidence: "return '120';" })],
    });
    expect(input().patches.map((patch) => patch.path)).toEqual(["lib/rates.ts"]);
    expect(result.findings.map((item) => item.title)).toEqual(["Kept"]);
  });

  it("re-includes a file that a negated ignorePattern names", async () => {
    const { input } = await review({
      base: {
        "legacy/keep.ts": rateBase,
        "legacy/drop.ts": rateBase,
        ".opengreptile/config.json": JSON.stringify({ ignorePatterns: "legacy/**\n!legacy/keep.ts" }),
      },
      head: { "legacy/keep.ts": rateHead, "legacy/drop.ts": rateHead },
    });
    expect(input().patches.map((patch) => patch.path)).toEqual(["legacy/keep.ts"]);
  });
});

describe("review settings: organization layer (SET-6)", () => {
  it("applies organization defaults to a repository with no config of its own", async () => {
    const { result } = await review({
      base: { "lib/fees.ts": feesBase },
      head: { "lib/fees.ts": feesHead },
      findings: feeFindings,
      settingsDefaults: [{ commentTypes: ["syntax", "style"] }],
    });
    expect(result.findings.map((item) => item.title).sort()).toEqual(["Style finding", "Syntax finding"]);
  });
});

describe("review settings: nearest config wins (CFG-6)", () => {
  it("lets a folder config override root strictness and replace root commentTypes", async () => {
    const handlerBase = "export function handle(a) {\n  const total = a + 1;\n  const rate = a * 2;\n  return total + rate;\n}\n";
    const handlerHead = "export function handle(a) {\n  const total = a + 2;\n  const rate = a * 3;\n  return total - rate;\n}\n";
    const { result } = await review({
      base: {
        "pkg/handler.ts": handlerBase,
        ".opengreptile.json": JSON.stringify({ strictness: 1, commentTypes: ["syntax"] }),
        "pkg/.opengreptile/config.json": JSON.stringify({ strictness: 3, commentTypes: ["logic"] }),
      },
      head: { "pkg/handler.ts": handlerHead },
      findings: [
        // Kept: P0 logic satisfies strictness 3 and the child's commentTypes.
        finding({ path: "pkg/handler.ts", line: 2, severity: "P0", title: "Total wrong", evidence: "const total = a + 2;" }),
        // Dropped by the child's strictness 3, though the root's strictness 1 would keep it.
        finding({ path: "pkg/handler.ts", line: 3, severity: "P1", title: "Rate below strictness", evidence: "const rate = a * 3;" }),
        // Dropped by the child's commentTypes, though the root lists syntax.
        finding({ path: "pkg/handler.ts", line: 4, severity: "P0", category: "syntax", title: "Syntax replaced", evidence: "return total - rate;" }),
      ],
    });
    expect(result.findings.map((item) => item.title)).toEqual(["Total wrong"]);
  });
});
