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

describe("disabledRules by rule ID (CFG-19)", () => {
  it("CFG-19 dashboard rules and file rules apply together, and a nested disabledRules entry turns off either by ID", async () => {
    const policy = await loadPolicy(
      {
        ".opengreptile/config.json": JSON.stringify({ rules: [{ id: "file-rule", rule: "File rule" }] }),
        "pkg/.opengreptile/config.json": JSON.stringify({ disabledRules: ["dashboard-rule", "file-rule"] }),
      },
      [{ rules: [{ id: "dashboard-rule", rule: "Dashboard rule" }] }],
    );
    expect(policy.rules(["src/a.ts"]).map((rule) => rule.content).sort()).toEqual(["Dashboard rule", "File rule"]);
    expect(policy.rules(["pkg/a.ts"])).toEqual([]);
  });
});
