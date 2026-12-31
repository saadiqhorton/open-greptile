import { describe, expect, it } from "vitest";
import type { PullRequestFacts } from "./filters.ts";
import { DEFAULT_EXCLUDE_AUTHORS, ReviewPolicy, reviewSettingsSchema, type ReviewSettings } from "./policy.ts";
import type { BlobEntry, Repository } from "./git.ts";

// A repository fixture from raw file contents, read through the real loader's blob path.
function fixture(files: Record<string, string>) {
  const tree = new Map<string, BlobEntry>(
    Object.entries(files).map(([path, text]) => [path, { path, oid: path, size: Buffer.byteLength(text) } as BlobEntry]),
  );
  const repository = {
    blob: async (entry: { path: string }) => files[entry.path],
  } as unknown as Repository;
  return { tree, repository };
}

async function loadPolicy(files: Record<string, string>, defaults: readonly ReviewSettings[] = []) {
  const { tree, repository } = fixture(files);
  const policy = new ReviewPolicy();
  await policy.load(repository, tree, defaults);
  return policy;
}

// A root .opengreptile.json holding the given settings.
function root(settings: Record<string, unknown>) {
  return { ".opengreptile.json": JSON.stringify(settings) };
}

describe("top-level list filters (TRIG-7..TRIG-14, TRIG-18..TRIG-21, CFG-23)", () => {
  it("TRIG-7 skips a pull request carrying a disabled label, matched case-insensitively", async () => {
    const policy = await loadPolicy(root({ disabledLabels: ["Do-Not-Review"] }));
    expect(policy.filter({ labels: ["do-not-review", "feature"] })).toMatchObject({
      field: "disabledLabels",
      value: "do-not-review",
    });
  });

  it("TRIG-7 skips a pull request whose label matches a disabledLabels glob", async () => {
    const policy = await loadPolicy(root({ disabledLabels: ["skip-*"] }));
    expect(policy.filter({ labels: ["SKIP-REVIEW"] })).toMatchObject({ field: "disabledLabels", value: "SKIP-REVIEW" });
  });

  it("TRIG-7 reviews a pull request that carries no disabled label", async () => {
    const policy = await loadPolicy(root({ disabledLabels: ["skip-*"] }));
    expect(policy.filter({ labels: ["feature"] })).toBeUndefined();
  });

  it("TRIG-8 skips a pull request that carries none of the listed labels", async () => {
    const policy = await loadPolicy(root({ labels: ["ready"] }));
    expect(policy.filter({ labels: ["feature"] })).toMatchObject({ field: "includeLabels", pattern: "ready" });
  });

  it("TRIG-8 skips a pull request with no labels when a label list is set", async () => {
    const policy = await loadPolicy(root({ labels: ["ready"] }));
    expect(policy.filter({})).toMatchObject({ field: "includeLabels" });
  });

  it("TRIG-8 reviews a pull request that carries at least one listed label", async () => {
    const policy = await loadPolicy(root({ labels: ["ready"] }));
    expect(policy.filter({ labels: ["bug", "ready"] })).toBeUndefined();
  });

  it("TRIG-9 excludes dependabot[bot] and renovate[bot] by default", async () => {
    const policy = await loadPolicy({});
    expect(DEFAULT_EXCLUDE_AUTHORS).toEqual(["dependabot[bot]", "renovate[bot]"]);
    expect(policy.filter({ author: "dependabot[bot]" })).toMatchObject({ field: "excludeAuthors", value: "dependabot[bot]" });
    expect(policy.filter({ author: "renovate[bot]" })).toMatchObject({ field: "excludeAuthors", value: "renovate[bot]" });
  });

  it("TRIG-9 matches the default bot authors case-insensitively", async () => {
    const policy = await loadPolicy({});
    expect(policy.filter({ author: "Dependabot[BOT]" })).toMatchObject({ field: "excludeAuthors" });
  });

  it("TRIG-9 reviews a human author under the default exclusions", async () => {
    const policy = await loadPolicy({});
    expect(policy.filter({ author: "octocat" })).toBeUndefined();
  });

  it("TRIG-9 applies excludeAuthors glob patterns case-insensitively", async () => {
    const policy = await loadPolicy(root({ excludeAuthors: ["*-bot"] }));
    expect(policy.filter({ author: "Release-BOT" })).toMatchObject({ field: "excludeAuthors", pattern: "*-bot" });
    expect(policy.filter({ author: "octocat" })).toBeUndefined();
  });

  it("TRIG-9 replaces the default bot list with a dashboard excludeAuthors default", async () => {
    const policy = await loadPolicy({}, [{ excludeAuthors: ["ci-*"] }]);
    expect(policy.filter({ author: "CI-runner" })).toMatchObject({ field: "excludeAuthors", pattern: "ci-*" });
    expect(policy.filter({ author: "dependabot[bot]" })).toBeUndefined();
  });

  it("TRIG-10 skips a pull request whose author is not in includeAuthors", async () => {
    const policy = await loadPolicy(root({ includeAuthors: ["alice"] }));
    expect(policy.filter({ author: "bob" })).toMatchObject({ field: "includeAuthors", pattern: "alice", value: "bob" });
  });

  it("TRIG-10 reviews a pull request whose author matches an includeAuthors glob case-insensitively", async () => {
    const policy = await loadPolicy(root({ includeAuthors: ["team-*"] }));
    expect(policy.filter({ author: "Team-Platform" })).toBeUndefined();
  });

  it("TRIG-10 still applies the default bot exclusion before includeAuthors", async () => {
    const policy = await loadPolicy(root({ includeAuthors: ["dependabot[bot]"] }));
    expect(policy.filter({ author: "dependabot[bot]" })).toMatchObject({ field: "excludeAuthors" });
  });

  it("TRIG-11 skips a pull request targeting an excluded base branch glob", async () => {
    const policy = await loadPolicy(root({ excludeBranches: ["release/*"] }));
    expect(policy.filter({ baseBranch: "release/1.2" })).toMatchObject({ field: "excludeBranches", value: "release/1.2" });
  });

  it("TRIG-11 matches excluded base branches case-insensitively", async () => {
    const policy = await loadPolicy(root({ excludeBranches: ["Main"] }));
    expect(policy.filter({ baseBranch: "main" })).toMatchObject({ field: "excludeBranches" });
  });

  it("TRIG-11 reviews a pull request targeting a branch that is not excluded", async () => {
    const policy = await loadPolicy(root({ excludeBranches: ["release/*"] }));
    expect(policy.filter({ baseBranch: "feature/x" })).toBeUndefined();
  });

  it("TRIG-12 skips a pull request whose base branch is not in includeBranches", async () => {
    const policy = await loadPolicy(root({ includeBranches: ["main"] }));
    expect(policy.filter({ baseBranch: "dev" })).toMatchObject({ field: "includeBranches", pattern: "main", value: "dev" });
  });

  it("TRIG-12 reviews a pull request whose base branch matches an includeBranches glob", async () => {
    const policy = await loadPolicy(root({ includeBranches: ["release/*"] }));
    expect(policy.filter({ baseBranch: "release/2.0" })).toBeUndefined();
  });

  it("TRIG-13 skips a pull request whose title contains an ignored keyword, case-insensitively", async () => {
    const policy = await loadPolicy(root({ ignoreKeywords: ["[wip]"] }));
    expect(policy.filter({ title: "[WIP] add cache" })).toMatchObject({
      field: "ignoreKeywords",
      pattern: "[wip]",
      value: "[WIP] add cache",
    });
  });

  it("TRIG-13 skips a pull request whose description contains an ignored keyword", async () => {
    const policy = await loadPolicy(root({ ignoreKeywords: ["no-review"] }));
    expect(policy.filter({ title: "Fix", description: "Please no-review this" })).toMatchObject({
      field: "ignoreKeywords",
      value: "Please no-review this",
    });
  });

  it("TRIG-13 reviews a pull request whose title and description contain no ignored keyword", async () => {
    const policy = await loadPolicy(root({ ignoreKeywords: ["no-review"] }));
    expect(policy.filter({ title: "Fix", description: "Plain body" })).toBeUndefined();
  });

  it("TRIG-14 skips a pull request whose title and description contain no includeKeywords keyword", async () => {
    const policy = await loadPolicy(root({ includeKeywords: ["perf"] }));
    expect(policy.filter({ title: "Refactor", description: "cleanup" })).toMatchObject({
      field: "includeKeywords",
      pattern: "perf",
    });
  });

  it("TRIG-14 reviews a pull request whose description contains an includeKeywords keyword", async () => {
    const policy = await loadPolicy(root({ includeKeywords: ["perf"] }));
    expect(policy.filter({ title: "Refactor", description: "Improves PERF of parser" })).toBeUndefined();
  });

  it("TRIG-14 reviews a pull request whose title contains an includeKeywords keyword", async () => {
    const policy = await loadPolicy(root({ includeKeywords: ["perf"] }));
    expect(policy.filter({ title: "Perf fix", description: "cleanup" })).toBeUndefined();
  });

  it.each(["ignoreKeywords", "includeKeywords"] as const)("TRIG-13 TRIG-14 TRIG-20 reads %s written as a newline-separated string", async (key) => {
    const policy = await loadPolicy(root({ [key]: "hotfix\n\n security \n" }));
    const matched = policy.filter({ title: "A security change" });
    const unmatched = policy.filter({ title: "Docs" });
    if (key === "ignoreKeywords") {
      expect(matched).toMatchObject({ field: key, pattern: "security" });
      expect(unmatched).toBeUndefined();
    } else {
      expect(matched).toBeUndefined();
      expect(unmatched).toMatchObject({ field: key });
    }
  });

  it("TRIG-18 reviews every author when includeAuthors is an empty list", async () => {
    const policy = await loadPolicy(root({ includeAuthors: [] }));
    expect(policy.filter({ author: "anyone" })).toBeUndefined();
  });

  it("TRIG-18 matches includeAuthors names case-insensitively", async () => {
    const policy = await loadPolicy(root({ includeAuthors: ["Alice"] }));
    expect(policy.filter({ author: "alice" })).toBeUndefined();
    expect(policy.filter({ author: "bob" })).toMatchObject({ field: "includeAuthors" });
  });

  it("TRIG-19 reviews every base branch when includeBranches is an empty list", async () => {
    const policy = await loadPolicy(root({ includeBranches: [] }));
    expect(policy.filter({ baseBranch: "anything" })).toBeUndefined();
  });

  it("TRIG-19 matches includeBranches names case-insensitively", async () => {
    const policy = await loadPolicy(root({ includeBranches: ["MAIN"] }));
    expect(policy.filter({ baseBranch: "main" })).toBeUndefined();
    expect(policy.filter({ baseBranch: "dev" })).toMatchObject({ field: "includeBranches" });
  });

  it("TRIG-20 reviews a pull request whose description contains one of several includeKeywords", async () => {
    const policy = await loadPolicy(root({ includeKeywords: ["hotfix", "security"] }));
    expect(policy.filter({ title: "Update", description: "A Security fix" })).toBeUndefined();
    expect(policy.filter({ title: "Update", description: "Docs" })).toMatchObject({ field: "includeKeywords" });
  });

  it("TRIG-21 matches an include label glob case-insensitively", async () => {
    const policy = await loadPolicy(root({ labels: ["docs-*"] }));
    expect(policy.filter({ labels: ["DOCS-Only"] })).toBeUndefined();
    expect(policy.filter({ labels: ["feature"] })).toMatchObject({ field: "includeLabels" });
  });

  it("CFG-23 keeps dependabot[bot] reviewed when excludeAuthors replaces the default list", async () => {
    const policy = await loadPolicy(root({ excludeAuthors: ["renovate[bot]"] }));
    expect(policy.filter({ author: "dependabot[bot]" })).toBeUndefined();
    expect(policy.filter({ author: "renovate[bot]" })).toMatchObject({ field: "excludeAuthors" });
  });

  it("CFG-23 reviews every bot when excludeAuthors is an empty list", async () => {
    const policy = await loadPolicy(root({ excludeAuthors: [] }));
    expect(policy.filter({ author: "dependabot[bot]" })).toBeUndefined();
    expect(policy.filter({ author: "renovate[bot]" })).toBeUndefined();
  });
});

describe("instructions (CFG-14, SET-2)", () => {
  it("CFG-14 passes a string instructions value to rules() as one active rule", async () => {
    const policy = await loadPolicy(root({ instructions: "Prefer early returns." }));
    expect(policy.rules(["src/a.ts"]).map((rule) => rule.content)).toEqual(["Prefer early returns."]);
  });

  it("CFG-14 passes a string[] instructions value to rules() joined by newlines", async () => {
    const policy = await loadPolicy(root({ instructions: ["Use const.", "Avoid any."] }));
    expect(policy.rules(["src/a.ts"]).map((rule) => rule.content)).toEqual(["Use const.\nAvoid any."]);
  });

  it("CFG-14 accepts instructions up to 102,400 UTF-8 bytes and rejects one byte more", () => {
    expect(reviewSettingsSchema.safeParse({ instructions: "a".repeat(102_400) }).success).toBe(true);
    expect(reviewSettingsSchema.safeParse({ instructions: "a".repeat(102_401) }).success).toBe(false);
    // Two-byte characters count by UTF-8 bytes, not by string length.
    expect(reviewSettingsSchema.safeParse({ instructions: "é".repeat(51_201) }).success).toBe(false);
  });

  it("SET-2 applies root config instructions as an active rule for every reviewed path", async () => {
    const policy = await loadPolicy({ ".opengreptile/config.json": JSON.stringify({ instructions: ["Use const.", "Avoid any."] }) });
    const rules = policy.rules(["src/a.ts", "lib/b.ts"]);
    expect(rules.map((rule) => rule.content)).toEqual(["Use const.\nAvoid any."]);
    expect(rules[0]?.appliesTo.sort()).toEqual(["lib/b.ts", "src/a.ts"]);
  });

  it("SET-2 applies dashboard instructions alongside root config instructions", async () => {
    const policy = await loadPolicy(
      { ".opengreptile.json": JSON.stringify({ instructions: "Repository note." }) },
      [{ instructions: "Dashboard note." }],
    );
    expect(policy.rules(["src/a.ts"]).map((rule) => rule.content).sort()).toEqual(["Dashboard note.", "Repository note."]);
  });
});
