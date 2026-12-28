import { describe, expect, it } from "vitest";
import { defaultSummarySettings, renderSummary, type SummaryReview } from "./summary.ts";

function review(overrides: Partial<SummaryReview> = {}): SummaryReview {
  return {
    summary: "A small change to the export helper.",
    verdict: "clean",
    confidence: 5,
    findings: [],
    outsideDiff: [],
    filesReviewed: 1,
    diagram: undefined,
    ...overrides,
  };
}

describe("review tier in the summary (OUT-59)", () => {
  it("OUT-59 shows the Plus tier in the review summary", () => {
    const body = renderSummary(review({ tier: "PLUS" }), { settings: defaultSummarySettings() });
    expect(body).toContain("Review tier: Plus");
  });

  it("OUT-59 shows the Apex tier in the review summary", () => {
    const body = renderSummary(review({ tier: "APEX" }), { settings: defaultSummarySettings() });
    expect(body).toContain("Review tier: Apex");
  });

  it("OUT-59 shows no tier label for a Base review", () => {
    const body = renderSummary(review({ tier: "BASE" }), { settings: defaultSummarySettings() });
    expect(body).not.toContain("Review tier:");
  });
});
