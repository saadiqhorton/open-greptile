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

describe("root .opengreptile.json is the only single-file config (CFG-15)", () => {
  it("applies a root single file to every path in the repository", async () => {
    const policy = await loadPolicy({
      ".opengreptile.json": JSON.stringify({ rules: [{ rule: "Root rule" }] }),
      "src/index.ts": "export const value = 1;",
      "docs/readme.md": "# docs",
    });
    expect(policy.rules(["src/index.ts"]).map((rule) => rule.content)).toEqual(["Root rule"]);
    expect(policy.rules(["docs/readme.md"]).map((rule) => rule.content)).toEqual(["Root rule"]);
  });

  it("does not read a .opengreptile.json placed in a subdirectory", async () => {
    const policy = await loadPolicy({
      ".opengreptile.json": JSON.stringify({ rules: [{ rule: "Root rule" }] }),
      "src/.opengreptile.json": JSON.stringify({ rules: [{ rule: "Nested single-file rule" }] }),
      "src/index.ts": "export const value = 1;",
    });
    expect(policy.rules(["src/index.ts"]).map((rule) => rule.content)).toEqual(["Root rule"]);
  });

  it("ignores a subdirectory .opengreptile.json when there is no root single file", async () => {
    const policy = await loadPolicy({
      "src/.opengreptile.json": JSON.stringify({ rules: [{ rule: "Nested single-file rule" }] }),
      "src/index.ts": "export const value = 1;",
    });
    expect(policy.rules(["src/index.ts"])).toEqual([]);
  });
});
