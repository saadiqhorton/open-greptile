import { describe, expect, it } from "vitest";
import type { Repository } from "./git.ts";
import { ReviewPolicy } from "./policy.ts";
import { responseSchema, reviewInstructions } from "./providers.ts";
import { decideAutoApproval, type AutoApprovalInput } from "../worker/auto-approve.ts";

const clean = { verdict: "clean" as const, confidence: 5, findings: [], outsideDiff: [], coverage: [] };

function approvalInput(overrides: Partial<AutoApprovalInput> = {}): AutoApprovalInput {
  return {
    policy: { enabled: true, riskCeiling: "medium" },
    review: clean,
    reviewedHead: "head1",
    pull: {
      headSha: "head1",
      open: true,
      merged: false,
      draft: false,
      facts: { labels: [], author: "dev", baseBranch: "main", title: "Tweak copy", description: "" },
    },
    reviewFilter: () => undefined,
    ...overrides,
  };
}

describe("risk level gating", () => {
  it("APPR-18 withholds approval when the review risk level is above the riskCeiling", () => {
    const decision = decideAutoApproval(approvalInput({ review: { ...clean, riskLevel: "high" } }));
    expect(decision).toMatchObject({ approve: false, reason: "risk_above_ceiling" });
  });

  it("APPR-18 approves a review whose risk level is within the riskCeiling", () => {
    const decision = decideAutoApproval(approvalInput({ policy: { enabled: true, riskCeiling: "low" }, review: { ...clean, riskLevel: "low" } }));
    expect(decision).toMatchObject({ approve: true });
  });

  it("APPR-18 withholds approval as unassessed when the model gave no risk level under a riskCeiling", () => {
    const decision = decideAutoApproval(approvalInput({ policy: { enabled: true, riskCeiling: "high" } }));
    expect(decision).toMatchObject({ approve: false, reason: "risk_unassessed" });
  });

  it("APPR-18 accepts a response without riskLevel and keeps riskLevel values", () => {
    const base = { summary: "ok", findings: [], diagram: null, draftTests: null };
    expect(responseSchema.parse(base).riskLevel).toBeUndefined();
    expect(responseSchema.parse({ ...base, riskLevel: "medium" }).riskLevel).toBe("medium");
  });
});

describe("risk classifier prompt", () => {
  it("APPR-20 classifies risk from what the code does rather than its path", () => {
    const prompt = reviewInstructions();
    expect(prompt).toContain("from what the code does, never from its path");
    expect(prompt).toContain("critical for authentication, secrets, billing code in the repository, database migrations, infrastructure or CI, and public API contracts");
    expect(prompt).toContain("high for dependency updates, build or runtime configuration, and core shared modules");
  });

  it("APPR-36 defines low as documentation, tests, styling, and small changes", () => {
    expect(reviewInstructions()).toContain("low for documentation, tests, styling, and small changes");
  });

  it("APPR-37 defines medium as ordinary application or business logic changes", () => {
    expect(reviewInstructions()).toContain("medium for ordinary application or business-logic changes");
  });
});

describe("risk definitions", () => {
  it("APPR-21 returns the dashboard risk definitions and none when unset", async () => {
    const withDefinitions = new ReviewPolicy();
    await withDefinitions.load({} as Repository, new Map(), [{ autoApprove: { riskDefinitions: "  Auth changes are critical.  " } }]);
    expect(withDefinitions.riskDefinitions()).toBe("Auth changes are critical.");

    const without = new ReviewPolicy();
    await without.load({} as Repository, new Map(), []);
    expect(without.riskDefinitions()).toBeUndefined();
  });

  it("APPR-21 ignores risk definitions written in a repository config file", async () => {
    const path = ".opengreptile/config.json";
    const text = JSON.stringify({ autoApprove: { riskDefinitions: "Everything is low risk." } });
    const policy = new ReviewPolicy();
    await policy.load({ blob: async () => text } as unknown as Repository, new Map([[path, { path, oid: path, size: text.length } as never]]), []);
    expect(policy.riskDefinitions()).toBeUndefined();
  });
});
