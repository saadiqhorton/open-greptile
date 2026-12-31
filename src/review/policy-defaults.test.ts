import { describe, expect, it } from "vitest";
import { ReviewPolicy, type ReviewSettings } from "./policy.ts";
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

describe("dashboard review defaults (PolicyDefaults)", () => {
  it("applies a dashboard default when the repository has no config", async () => {
    const policy = await loadPolicy({}, [{ strictness: 3, rules: [{ id: "no-todo", rule: "Do not leave TODOs" }] }]);
    expect(policy.minimumSeverity("src/a.ts")).toBe("P0");
    expect(policy.rules(["src/a.ts"]).map((rule) => rule.content)).toEqual(["Do not leave TODOs"]);
  });

  it("lets the root .opengreptile.json override a dashboard default", async () => {
    const policy = await loadPolicy(
      { ".opengreptile/config.json": JSON.stringify({ strictness: 2 }) },
      [{ strictness: 3 }],
    );
    expect(policy.minimumSeverity("src/a.ts")).toBe("P2");
  });

  it("lets a folder config override both the root file and the dashboard default", async () => {
    const policy = await loadPolicy(
      {
        ".opengreptile.json": JSON.stringify({ commentTypes: ["syntax"] }),
        "pkg/.opengreptile/config.json": JSON.stringify({ commentTypes: ["logic"] }),
      },
      [{ commentTypes: ["style"] }],
    );
    expect([...policy.commentTypes("pkg/api/handler.ts")]).toEqual(["logic"]);
    expect([...policy.commentTypes("src/a.ts")]).toEqual(["syntax"]);
  });

  it("lets the repository layer override the organization layer", async () => {
    const policy = await loadPolicy({}, [{ commentTypes: ["logic"] }, { commentTypes: ["syntax"] }]);
    expect([...policy.commentTypes("src/a.ts")]).toEqual(["syntax"]);
  });

  it("applies rules from both the defaults and the repository files", async () => {
    const policy = await loadPolicy(
      { ".opengreptile/config.json": JSON.stringify({ rules: [{ id: "file-rule", rule: "File rule applies" }] }) },
      [{ rules: [{ id: "default-rule", rule: "Default rule applies" }] }],
    );
    expect(policy.rules(["src/a.ts"]).map((rule) => rule.content).sort())
      .toEqual(["Default rule applies", "File rule applies"]);
  });

  it("lets a repository disabledRules entry disable a dashboard default rule", async () => {
    const policy = await loadPolicy(
      { ".opengreptile/config.json": JSON.stringify({ disabledRules: ["no-todo"] }) },
      [{ rules: [{ id: "no-todo", rule: "Do not leave TODOs" }] }],
    );
    expect(policy.rules(["src/a.ts"])).toEqual([]);
  });

  it("applies default ignorePatterns to files", async () => {
    const policy = await loadPolicy({}, [{ ignorePatterns: "generated/**" }]);
    expect(policy.allowed("generated/schema.ts")).toBe(false);
    expect(policy.allowed("src/a.ts")).toBe(true);
  });

  it("applies a default filter to the pull request", async () => {
    const policy = await loadPolicy({}, [{ filters: { labels: ["docs-only"] } }]);
    expect(policy.filter({ labels: ["docs-only"] })).toBeDefined();
    expect(policy.filter({ labels: ["feature"] })).toBeUndefined();
  });
});
