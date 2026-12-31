import { describe, expect, it } from "vitest";
import { SINGLE_FILE } from "./config-folder.ts";
import { instructionsByteLimit, ReviewPolicy } from "./policy.ts";
import type { BlobEntry, Repository } from "./git.ts";

/** Loads a root .opengreptile.json containing `instructions` and returns the active instruction rules for a path. */
async function activeInstructions(instructions: unknown) {
  const text = JSON.stringify({ instructions });
  const tree = new Map([[SINGLE_FILE, { path: SINGLE_FILE, oid: SINGLE_FILE, size: Buffer.byteLength(text) } as BlobEntry]]);
  const policy = new ReviewPolicy();
  await policy.load({ blob: async () => text } as unknown as Repository, tree);
  return policy.rules(["src/app.ts"]).map((rule) => rule.content);
}

describe("review instructions (SET-2)", () => {
  it("SET-2 applies a string instructions value as one active rule", async () => {
    expect(await activeInstructions("Prefer early returns.")).toEqual(["Prefer early returns."]);
  });

  it("SET-2 applies a JSON string array as active rules joined by newlines", async () => {
    expect(await activeInstructions(["Prefer early returns.", "Name booleans is_*."])).toEqual([
      "Prefer early returns.\nName booleans is_*.",
    ]);
  });

  it("SET-2 applies an empty array as no instructions", async () => {
    expect(await activeInstructions([])).toEqual([]);
  });

  it("SET-2 rejects a string array whose total text exceeds the 102,400-byte cap", async () => {
    // Two parts that together exceed the byte cap: the whole config is refused, so no rule is active.
    const half = "a".repeat(Math.ceil(instructionsByteLimit / 2) + 1);
    expect(await activeInstructions([half, half])).toEqual([]);
  });

  it("SET-2 rejects a non-string, non-array instructions value", async () => {
    expect(await activeInstructions({ text: "not allowed" })).toEqual([]);
  });
});
