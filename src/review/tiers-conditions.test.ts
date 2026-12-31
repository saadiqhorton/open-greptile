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

describe("tier rule target branch condition", () => {
  const releaseRule: TierRule[] = [{ conditions: [{ type: "targetBranch", includes: ["release/*"] }], tier: "APEX" }];

  it("a glob pattern matches a release branch", () => {
    expect(resolveTier(input({ rules: releaseRule, facts: facts({ targetBranch: "release/1.0" }) }))).toEqual({ tier: "APEX", reason: "rule" });
  });

  it("an exact branch name still matches", () => {
    const exactRule: TierRule[] = [{ conditions: [{ type: "targetBranch", includes: ["main"] }], tier: "APEX" }];
    expect(resolveTier(input({ rules: exactRule, facts: facts({ targetBranch: "main" }) }))).toEqual({ tier: "APEX", reason: "rule" });
  });

  it("a glob pattern does not match an unrelated branch", () => {
    expect(resolveTier(input({ rules: releaseRule, facts: facts({ targetBranch: "feature/release-notes" }) }))).toEqual({ tier: "BASE", reason: "configured" });
  });
});

describe("tier rule AUTO", () => {
  const docsAutoRule: TierRule[] = [{ conditions: [{ type: "targetBranch", includes: ["docs"] }], tier: "AUTO" }];

  it("an AUTO rule does not lower a configured APEX tier for a small pull request", () => {
    expect(resolveTier(input({ rules: docsAutoRule, dashboardEffort: "APEX", facts: facts({ targetBranch: "docs", changedLines: 10 }) })))
      .toEqual({ tier: "APEX", reason: "configured" });
  });

  it("an AUTO rule raises a configured BASE tier to the size heuristic tier", () => {
    expect(resolveTier(input({ rules: docsAutoRule, dashboardEffort: "BASE", facts: facts({ targetBranch: "docs", changedLines: 500 }) })))
      .toEqual({ tier: "PLUS", reason: "rule" });
  });
});
