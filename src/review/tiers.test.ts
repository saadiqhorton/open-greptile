import { describe, expect, it } from "vitest";
import { autoTier, profileFor, resolveTier } from "./tiers.ts";
import type { TierFacts, TierInput, TierRule } from "./tier-contract.ts";
import type { Provider } from "./types.ts";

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

describe("review tier resolver", () => {
  it("TIER-5 a configured effort wins over the auto heuristic", () => {
    const decision = resolveTier(input({ facts: facts({ effortForDirectory: () => "APEX" }) }));
    expect(decision).toEqual({ tier: "APEX", reason: "configured" });
  });

  it("TIER-5 a matching rule raises the configured tier", () => {
    const rules: TierRule[] = [{ conditions: [{ type: "label", includes: ["security"] }], tier: "PLUS" }];
    const decision = resolveTier(input({
      dashboardEffort: "BASE",
      rules,
      facts: facts({ labels: ["security"] }),
    }));
    expect(decision).toEqual({ tier: "PLUS", reason: "rule" });
  });

  it("TIER-7 an unset effort runs the auto heuristic", () => {
    expect(resolveTier(input())).toEqual({ tier: "BASE", reason: "auto" });
    expect(resolveTier(input({ facts: facts({ changedLines: 1200 }) }))).toEqual({ tier: "APEX", reason: "auto" });
  });

  it("TIER-5 a comment request cannot lower the configured tier", () => {
    const decision = resolveTier(input({
      dashboardEffort: "APEX",
      request: { tier: "BASE", source: "comment" },
    }));
    expect(decision).toEqual({ tier: "APEX", reason: "configured" });
  });

  it("TIER-5 a CLI request replaces the configured tier", () => {
    const decision = resolveTier(input({
      dashboardEffort: "APEX",
      request: { tier: "BASE", source: "cli" },
    }));
    expect(decision).toEqual({ tier: "BASE", reason: "request" });
  });

  it("effort NONE disables the review unless a request names a tier", () => {
    expect(resolveTier(input({ dashboardEffort: "NONE" }))).toEqual({ tier: null, reason: "disabled" });
    expect(resolveTier(input({ dashboardEffort: "NONE", request: { tier: "PLUS", source: "api" } })))
      .toEqual({ tier: "PLUS", reason: "request" });
  });

  it("TIER-7 auto thresholds pick PLUS at 300 lines or 10 files and APEX at 1000 lines or 30 files", () => {
    expect(autoTier({ changedLines: 299, filesChanged: 9 })).toBe("BASE");
    expect(autoTier({ changedLines: 300, filesChanged: 1 })).toBe("PLUS");
    expect(autoTier({ changedLines: 1, filesChanged: 10 })).toBe("PLUS");
    expect(autoTier({ changedLines: 999, filesChanged: 29 })).toBe("PLUS");
    expect(autoTier({ changedLines: 1000, filesChanged: 1 })).toBe("APEX");
    expect(autoTier({ changedLines: 1, filesChanged: 30 })).toBe("APEX");
  });

  it("TIER-12 autoMaxTier PLUS caps an auto pick at PLUS", () => {
    const decision = resolveTier(input({ autoMaxTier: "PLUS", facts: facts({ changedLines: 2000 }) }));
    expect(decision).toEqual({ tier: "PLUS", reason: "auto" });
  });

  it("a dry run with auto runs at BASE", () => {
    const decision = resolveTier(input({ dryRun: true, facts: facts({ changedLines: 2000 }) }));
    expect(decision).toEqual({ tier: "BASE", reason: "auto" });
  });

  it("TIER-5 the highest tier across changed directories wins", () => {
    const efforts: Record<string, "BASE" | "APEX"> = { "": "BASE", lib: "APEX" };
    const decision = resolveTier(input({
      facts: facts({ changedDirectories: ["", "lib"], effortForDirectory: (directory) => efforts[directory] }),
    }));
    expect(decision).toEqual({ tier: "APEX", reason: "configured" });
  });

  it("a rule without conditions never matches", () => {
    const rules: TierRule[] = [{ conditions: [], tier: "APEX" }];
    expect(resolveTier(input({ rules }))).toEqual({ tier: "BASE", reason: "auto" });
  });

  it("TIER-21 a filesChanged condition matches only above its threshold", () => {
    const rules: TierRule[] = [{ conditions: [{ type: "filesChanged", moreThan: 5 }], tier: "PLUS" }];
    expect(resolveTier(input({ rules, facts: facts({ filesChanged: 5 }) }))).toEqual({ tier: "BASE", reason: "auto" });
    expect(resolveTier(input({ rules, facts: facts({ filesChanged: 6 }) }))).toEqual({ tier: "PLUS", reason: "rule" });
  });

  it("TIER-20 a targetBranch condition matches the PR base branch", () => {
    const rules: TierRule[] = [{ conditions: [{ type: "targetBranch", includes: ["release"] }], tier: "APEX" }];
    expect(resolveTier(input({ rules, facts: facts({ targetBranch: "release" }) }))).toEqual({ tier: "APEX", reason: "rule" });
    expect(resolveTier(input({ rules, facts: facts({ targetBranch: "main" }) }))).toEqual({ tier: "BASE", reason: "auto" });
  });
});

const openai: Provider = { kind: "openai", model: "fixture", reasoningEffort: "low" };

describe("review tier profiles", () => {
  it("TIER-6 BASE never verifies and keeps the default batch size", () => {
    const profile = profileFor("BASE", openai, {});
    expect(profile).toMatchObject({ batchChars: 8_000, verify: false, durable: false, provider: openai });
  });

  it("TIER-6 APEX verifies with smaller batches and raises a lower reasoning effort to high", () => {
    const profile = profileFor("APEX", openai, {});
    expect(profile).toMatchObject({ batchChars: 4_000, verify: true, durable: false });
    expect(profile.provider).toEqual({ kind: "openai", model: "fixture", reasoningEffort: "high" });
  });

  it("TIER-6 APEX leaves an unset or none reasoning effort alone", () => {
    expect(profileFor("APEX", { kind: "openai", model: "fixture" }, {}).provider)
      .toEqual({ kind: "openai", model: "fixture" });
    const none: Provider = { kind: "openai", model: "fixture", reasoningEffort: "none" };
    expect(profileFor("APEX", none, {}).provider).toBe(none);
  });

  it("durable investigation follows the caller at every tier with an openai-compatible provider", () => {
    const compatible: Provider = { kind: "openai-compatible", model: "fixture", baseUrl: "http://127.0.0.1:1" };
    expect(profileFor("BASE", compatible, { durable: {} }).durable).toBe(true);
    expect(profileFor("APEX", compatible, { durable: {} }).durable).toBe(true);
    expect(profileFor("APEX", compatible, {}).durable).toBe(false);
    expect(profileFor("APEX", openai, { durable: {} }).durable).toBe(false);
  });

  it("TIER-6 an explicit batchChars overrides the tier batch size", () => {
    expect(profileFor("APEX", openai, { batchChars: 500 }).batchChars).toBe(500);
  });
});
