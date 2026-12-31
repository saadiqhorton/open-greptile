import { describe, expect, it } from "vitest";
import { ReviewPolicy } from "./policy.ts";
import type { BlobEntry, Repository } from "./git.ts";

function repositoryOf(files: Record<string, string>) {
  const tree = new Map(Object.keys(files).map((path) => [path, { path, oid: path, size: files[path].length } as BlobEntry]));
  const repository = { blob: async (entry: BlobEntry) => files[entry.path] } as unknown as Repository;
  return { repository, tree };
}

describe("enforced rules (CFG-20)", () => {
  it("CFG-20 an enforced root rule cannot be overridden or disabled by a nested config", async () => {
    const { repository, tree } = repositoryOf({
      ".opengreptile/config.json": JSON.stringify({
        rules: [{ id: "no-secrets", rule: "Never log secrets", enforced: true }],
      }),
      "pkg/.opengreptile/config.json": JSON.stringify({
        rules: [{ id: "no-secrets", rule: "Log freely" }],
        disabledRules: ["no-secrets"],
      }),
    });
    const policy = new ReviewPolicy();
    await policy.load(repository, tree);

    expect(policy.rules(["pkg/a.ts"]).map((rule) => rule.content)).toEqual(["Never log secrets"]);
  });

  it("CFG-20 an enforced rule keeps its severity when a nested config lowers it", async () => {
    const { repository, tree } = repositoryOf({
      ".opengreptile/config.json": JSON.stringify({
        rules: [{ id: "p1-check", rule: "Check auth", severity: "high", enforced: true }],
      }),
      "pkg/.opengreptile/config.json": JSON.stringify({
        rules: [{ id: "p1-check", rule: "Check auth", severity: "low" }],
      }),
    });
    const policy = new ReviewPolicy();
    await policy.load(repository, tree);

    expect(policy.minimumSeverity("pkg/a.ts")).toBe("P1");
  });

  it("CFG-20 an enforced dashboard default cannot be disabled by the repository config", async () => {
    const { repository, tree } = repositoryOf({
      ".opengreptile/config.json": JSON.stringify({ disabledRules: ["house-style"] }),
    });
    const policy = new ReviewPolicy();
    await policy.load(repository, tree, [{ rules: [{ id: "house-style", rule: "Keep the house style", enforced: true }] }]);

    expect(policy.rules(["src/a.ts"]).map((rule) => rule.content)).toEqual(["Keep the house style"]);
  });

  it("CFG-20 without enforced, a nested config still overrides and disables a rule", async () => {
    const { repository, tree } = repositoryOf({
      ".opengreptile/config.json": JSON.stringify({
        rules: [{ id: "style", rule: "Prefer const" }],
      }),
      "pkg/.opengreptile/config.json": JSON.stringify({ disabledRules: ["style"] }),
    });
    const policy = new ReviewPolicy();
    await policy.load(repository, tree);

    expect(policy.rules(["pkg/a.ts"])).toEqual([]);
  });
});
