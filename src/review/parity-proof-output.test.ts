import { describe, expect, it } from "vitest";
import { ReviewPolicy } from "./policy.ts";
import type { BlobEntry, Repository } from "./git.ts";

function fixture(files: Record<string, string>) {
  const tree = new Map<string, BlobEntry>(
    Object.entries(files).map(([path, text]) => [path, { path, oid: path, size: Buffer.byteLength(text) } as BlobEntry]),
  );
  const repository = {
    blob: async (entry: { path: string }) => files[entry.path],
  } as unknown as Repository;
  return { tree, repository };
}

async function loadPolicy(settings: Record<string, unknown>) {
  const { tree, repository } = fixture({ ".opengreptile/config.json": JSON.stringify(settings) });
  const policy = new ReviewPolicy();
  await policy.load(repository, tree);
  return policy;
}

describe("parity proof output settings", () => {


  it("OUT-22 defaults the status check on and the dashboard default can turn it off", async () => {
    const unset = new ReviewPolicy();
    await unset.load({} as Repository, new Map());
    expect(unset.statusCheck()).toBe(true);
    const off = new ReviewPolicy();
    await off.load({} as Repository, new Map(), [{ statusCheck: false }]);
    expect(off.statusCheck()).toBe(false);
  });

  it("OUT-60 updateSummaryOnly reaches the summary settings only when set", async () => {
    const set = await loadPolicy({ updateSummaryOnly: true });
    expect(set.summary(["src/a.ts"]).updateSummaryOnly).toBe(true);
    const unset = await loadPolicy({});
    expect(unset.summary(["src/a.ts"]).updateSummaryOnly).toBeUndefined();
  });
});
