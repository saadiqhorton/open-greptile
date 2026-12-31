import { describe, expect, it } from "vitest";
import type { BlobEntry, Repository } from "./git.ts";
import { ReviewPolicy } from "./policy.ts";

type Defaults = Parameters<ReviewPolicy["load"]>[2];

function fixture(files: Record<string, string>) {
  const tree = new Map<string, BlobEntry>();
  for (const [path, text] of Object.entries(files)) {
    tree.set(path, { path, size: Buffer.byteLength(text), sha: path } as unknown as BlobEntry);
  }
  const repository = { blob: async (entry: { path: string }) => files[entry.path] ?? "" } as unknown as Repository;
  return { tree, repository };
}

async function load(files: Record<string, string>, defaults?: Defaults): Promise<ReviewPolicy> {
  const { tree, repository } = fixture(files);
  const policy = new ReviewPolicy();
  await policy.load(repository, tree, defaults);
  return policy;
}

describe("config rows", () => {
  it("CFG-15 a subdirectory single file is ignored and the root file applies below", async () => {
    const policy = await load({
      ".opengreptile.json": JSON.stringify({ strictness: 3 }),
      "pkg/.opengreptile.json": JSON.stringify({ strictness: 1 }),
    });
    expect(policy.minimumSeverity("pkg/a.ts")).toBe("P0");
  });

  it("CFG-28 nested strictness overrides the root strictness for files beneath it", async () => {
    const policy = await load({
      ".opengreptile/config.json": JSON.stringify({ strictness: 3 }),
      "pkg/.opengreptile/config.json": JSON.stringify({ strictness: 1 }),
    });
    expect(policy.minimumSeverity("pkg/a.ts")).toBe("P2");
    expect(policy.minimumSeverity("app/a.ts")).toBe("P0");
  });

  it("CFG-27 a strictness change does not alter an already loaded review", async () => {
    const before = await load({ ".opengreptile.json": JSON.stringify({ strictness: 3 }) });
    const after = await load({ ".opengreptile.json": JSON.stringify({ strictness: 1 }) });
    expect(before.minimumSeverity("a.ts")).toBe("P0");
    expect(after.minimumSeverity("a.ts")).toBe("P2");
  });
});
