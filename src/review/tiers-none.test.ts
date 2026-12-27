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
  return { facts: facts(), dashboardEffort: undefined, autoMaxTier: undefined, rules: [], request: undefined, dryRun: false, ...overrides };
}

const securityRule: TierRule[] = [{ conditions: [{ type: "label", includes: ["security"] }], tier: "APEX" }];

describe("tier rules never start a review", () => {
  it("TIER-22 a matching tier rule does not turn a dashboard NONE into a review", () => {
    const decision = resolveTier(input({ dashboardEffort: "NONE", rules: securityRule, facts: facts({ labels: ["security"] }) }));
    expect(decision).toEqual({ tier: null, reason: "disabled" });
  });

  it("TIER-22 a matching tier rule does not turn a repository NONE into a review", () => {
    const decision = resolveTier(input({
      rules: securityRule,
      facts: facts({ labels: ["security"], effortForDirectory: () => "NONE" }),
    }));
    expect(decision).toEqual({ tier: null, reason: "disabled" });
  });

  it("TIER-22 an AUTO tier rule does not turn NONE into an automatic review", () => {
    const rules: TierRule[] = [{ conditions: [{ type: "label", includes: ["security"] }], tier: "AUTO" }];
    const decision = resolveTier(input({ dashboardEffort: "NONE", rules, facts: facts({ labels: ["security"] }) }));
    expect(decision).toEqual({ tier: null, reason: "disabled" });
  });

  it("TIER-10 a request that names a tier still runs under NONE, and rules do not change it", () => {
    const decision = resolveTier(input({
      dashboardEffort: "NONE",
      rules: securityRule,
      facts: facts({ labels: ["security"] }),
      request: { tier: "PLUS", source: "api" },
    }));
    expect(decision).toEqual({ tier: "PLUS", reason: "request" });
  });

  it("TIER-5 a matching rule still raises a configured tier that is not NONE", () => {
    const decision = resolveTier(input({ dashboardEffort: "BASE", rules: securityRule, facts: facts({ labels: ["security"] }) }));
    expect(decision).toEqual({ tier: "APEX", reason: "rule" });
  });
});
