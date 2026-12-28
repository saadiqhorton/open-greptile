import { describe, expect, it } from "vitest";
import { ReviewPolicy } from "./policy.ts";
import { resolveTier } from "./tiers.ts";
import type { TierFacts, TierInput } from "./tier-contract.ts";
import type { BlobEntry, Repository } from "./git.ts";

// A repository fixture from raw file contents, read through the real loader's blob path.
async function loadPolicy(files: Record<string, string>, defaults: Parameters<ReviewPolicy["load"]>[2] = []) {
  const tree = new Map<string, BlobEntry>(
    Object.entries(files).map(([path, text]) => [path, { path, oid: path, size: Buffer.byteLength(text) } as BlobEntry]),
  );
  const repository = { blob: async (entry: { path: string }) => files[entry.path] } as unknown as Repository;
  const policy = new ReviewPolicy();
  await policy.load(repository, tree, defaults);
  return policy;
}

// Facts for a PR that changes the given directories, read from the loaded policy as the review does.
function factsFor(policy: ReviewPolicy, changedDirectories: string[]): TierFacts {
  return {
    labels: [],
    targetBranch: "main",
    filesChanged: changedDirectories.length,
    changedLines: 10,
    changedDirectories,
    effortForDirectory: (directory) => policy.effortForDirectory(directory),
  };
}

function decide(policy: ReviewPolicy, changedDirectories: string[]) {
  const input: TierInput = {
    facts: factsFor(policy, changedDirectories),
    dashboardEffort: policy.dashboardEffort(),
    autoMaxTier: undefined,
    rules: [],
    request: undefined,
    dryRun: false,
  };
  return resolveTier(input);
}

describe("repository effort key in config.json (TIER-1)", () => {
  it("TIER-1 a subdirectory effort key sets the tier for files under that directory", async () => {
    const policy = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({ effort: "BASE" }),
      "pkg/.opengreptile/config.json": JSON.stringify({ effort: "APEX" }),
    });
    expect(policy.effortForDirectory("pkg/api")).toBe("APEX");
    expect(policy.effortForDirectory("docs")).toBe("BASE");
    expect(decide(policy, ["pkg/api"])).toEqual({ tier: "APEX", reason: "configured" });
  });

  it("TIER-1 when one PR touches directories with different tiers the highest tier wins", async () => {
    const policy = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({ effort: "BASE" }),
      "pkg/.opengreptile/config.json": JSON.stringify({ effort: "PLUS" }),
      "web/.opengreptile/config.json": JSON.stringify({ effort: "APEX" }),
    });
    expect(decide(policy, ["docs", "pkg/api"])).toEqual({ tier: "PLUS", reason: "configured" });
    expect(decide(policy, ["pkg/api", "web/app"])).toEqual({ tier: "APEX", reason: "configured" });
  });

  it("TIER-1 an unset effort in the repository config falls back to the dashboard setting", async () => {
    const policy = await loadPolicy(
      { ".opengreptile/config.json": JSON.stringify({ rules: [] }) },
      [{ effort: "PLUS" }],
    );
    expect(policy.effortForDirectory("pkg")).toBeUndefined();
    expect(decide(policy, ["pkg"])).toEqual({ tier: "PLUS", reason: "configured" });
  });

  it("TIER-1 the effort key stays separate from the provider reasoning effort", async () => {
    const policy = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({ effort: "BASE" }),
    });
    expect(policy.effortForDirectory("")).toBe("BASE");
    expect(policy.dashboardEffort()).toBeUndefined();
  });
});

describe("legacy root .opengreptile.json effort key (TIER-2)", () => {
  it("TIER-2 the root .opengreptile.json effort overrides the dashboard setting for the repository", async () => {
    const policy = await loadPolicy(
      { ".opengreptile.json": JSON.stringify({ effort: "APEX" }) },
      [{ effort: "BASE" }],
    );
    expect(policy.effortForDirectory("src")).toBe("APEX");
    expect(decide(policy, ["src"])).toEqual({ tier: "APEX", reason: "configured" });
  });

  it("TIER-2 accepts auto and base values in the legacy file", async () => {
    const policy = await loadPolicy({ ".opengreptile.json": JSON.stringify({ effort: "AUTO" }) });
    expect(policy.effortForDirectory("src")).toBe("AUTO");
    const base = await loadPolicy({ ".opengreptile.json": JSON.stringify({ effort: "BASE" }) });
    expect(decide(base, ["src"])).toEqual({ tier: "BASE", reason: "configured" });
  });
});
