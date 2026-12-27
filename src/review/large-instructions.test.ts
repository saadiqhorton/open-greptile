import { describe, expect, it } from "vitest";
import { instructionsByteLimit, ReviewPolicy } from "./policy.ts";
import type { BlobEntry, Repository } from "./git.ts";

async function instructionsLoaded(instructions: string) {
  const path = ".opengreptile/config.json";
  const text = JSON.stringify({ instructions });
  const tree = new Map([[path, { path, oid: path, size: Buffer.byteLength(text) } as BlobEntry]]);
  const policy = new ReviewPolicy();
  await policy.load({ blob: async () => text } as unknown as Repository, tree);
  return policy.rules(["src/app.ts"]).map((rule) => rule.content);
}

describe("large config instructions (CFG-14)", () => {
  it("CFG-14 keeps instructions at the byte cap from a config file, escaping included", async () => {
    // Quotes double in size when written as JSON.
    const instructions = '"'.repeat(instructionsByteLimit);
    expect(await instructionsLoaded(instructions)).toEqual([instructions]);
  });
});
