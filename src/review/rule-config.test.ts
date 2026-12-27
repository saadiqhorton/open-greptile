import { describe, expect, it } from "vitest";
import { ReviewPolicy } from "./policy.ts";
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

async function loadPolicy(files: Record<string, string>) {
  const { tree, repository } = fixture(files);
  const policy = new ReviewPolicy();
  await policy.load(repository, tree);
  return policy;
}

describe("config.json rules (RULE)", () => {
  it("RULE-1 config.json rules cascade from parent directories, honour enabled and scope, and cap at 20 per review", async () => {
    const policy = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({
        rules: [
          { id: "root-off", rule: "Disabled rule", enabled: false },
          { id: "root-rule", rule: "Root rule" },
          { id: "root-scoped", rule: "Scoped root rule", scope: ["src/**"], severity: "high" },
        ],
      }),
      "pkg/.opengreptile/config.json": JSON.stringify({
        rules: [{ id: "child-rule", rule: "Child rule", scope: ["api/**"] }],
      }),
    });
    expect(policy.rules(["pkg/api/handler.ts"]).map((rule) => rule.content).sort())
      .toEqual(["Child rule", "Root rule"]);
    expect(policy.rules(["src/a.ts"]).map((rule) => rule.content).sort())
      .toEqual(["Root rule", "[high] Scoped root rule"]);

    const capped = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({
        rules: Array.from({ length: 25 }, (_, index) => ({ id: `r${index}`, rule: `Rule ${index}` })),
      }),
    });
    expect(capped.rules(["src/a.ts"])).toHaveLength(20);
  });

  it("RULE-7 a child disabledRules entry removes an inherited root rule by id, and rules without an id cannot be disabled", async () => {
    const policy = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({
        rules: [{ id: "root-rule", rule: "Root rule" }, { rule: "Anonymous rule" }],
      }),
      "pkg/.opengreptile/config.json": JSON.stringify({ disabledRules: ["root-rule", "Anonymous rule"] }),
    });
    expect(policy.rules(["pkg/api/handler.ts"]).map((rule) => rule.content)).toEqual(["Anonymous rule"]);
    expect(policy.rules(["src/a.ts"]).map((rule) => rule.content).sort()).toEqual(["Anonymous rule", "Root rule"]);
  });

  it("RULE-14 rules in a root .opengreptile.json apply to every path in the repository", async () => {
    const policy = await loadPolicy({
      ".opengreptile.json": JSON.stringify({ rules: [{ id: "repo-rule", rule: "Repository rule" }] }),
    });
    for (const path of ["src/a.ts", "deep/nested/b.ts"]) {
      const rules = policy.rules([path]);
      expect(rules.map((rule) => rule.content)).toEqual(["Repository rule"]);
      expect(rules[0].appliesTo).toContain(path);
    }
  });
});
