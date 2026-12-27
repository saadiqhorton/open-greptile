import { describe, expect, it } from "vitest";
import { resolveTier } from "./tiers.ts";
import type { TierFacts, TierInput, TierRule } from "./tier-contract.ts";

function facts(overrides: Partial<TierFacts> = {}): TierFacts {
  return {
    labels: [],
    targetBranch: "main",
    filesChanged: 1,
    changedLines: 10,
    changedDirectories: [""],
    effortForDirectory: () => undefined,
    ...overrides,
  };
}

function input(overrides: Partial<TierInput> = {}): TierInput {
  return { facts: facts(), dashboardEffort: "BASE", autoMaxTier: undefined, rules: [], request: undefined, dryRun: false, ...overrides };
}

const labelRule: TierRule[] = [{ conditions: [{ type: "label", includes: ["security"] }], tier: "APEX" }];

describe("tier rule label condition", () => {
  it("TIER-19 a label condition runs a security-labelled pull request at Apex", () => {
    expect(resolveTier(input({ rules: labelRule, facts: facts({ labels: ["bug", "security"] }) }))).toEqual({ tier: "APEX", reason: "rule" });
  });

  it("TIER-19 a label condition does not match a pull request without that label", () => {
    expect(resolveTier(input({ rules: labelRule, facts: facts({ labels: ["bug"] }) }))).toEqual({ tier: "BASE", reason: "configured" });
  });
});
