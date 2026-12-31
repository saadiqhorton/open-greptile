import { describe, expect, it } from "vitest";
import { ReviewPolicy } from "./policy.ts";
import type { BlobEntry, Repository } from "./git.ts";

function load(settings: object) {
  const path = ".opengreptile/config.json";
  const text = JSON.stringify(settings);
  const tree = new Map([[path, { path, oid: path, size: text.length } as BlobEntry]]);
  return new ReviewPolicy().load({ blob: async () => text } as unknown as Repository, tree);
}

describe("strictness values (OUT-57)", () => {
  it.each([0, 4, "high"])("OUT-57 rejects strictness %s with an error naming the allowed values", async (strictness) => {
    await expect(load({ strictness })).rejects.toThrow("strictness must be 1, 2 or 3");
  });

  it("OUT-57 still only drops a file whose problem is elsewhere", async () => {
    await expect(load({ strictness: 2, hideFooter: "yes" })).resolves.toBeUndefined();
  });
});
