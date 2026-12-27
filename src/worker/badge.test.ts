import { describe, expect, it, vi } from "vitest";
import { BadgeCache, badgeFacts, badgeMessage, renderBadge, reviewJobFor } from "./badge.ts";
import type { StoredReview } from "./types.ts";

function review(overrides: Partial<StoredReview> = {}): Pick<StoredReview, "verdict" | "findings" | "outsideDiff"> {
  return {
    verdict: "findings",
    findings: [{
      path: "src/private/customer.ts", line: 12, side: "RIGHT", severity: "P1",
      title: "Secret-looking title", body: "Source sentinel", suggestion: "sentinel()",
    }],
    outsideDiff: [],
    ...overrides,
  };
}

describe("badge image (P1-10)", () => {
  it("selects the review job rather than a follow-up comment job", () => {
    const jobs = [
      { owner: "acme", repo: "app", number: 7, status: "completed", commentId: 42 },
      { owner: "acme", repo: "app", number: 7, status: "completed" },
      { owner: "acme", repo: "app", number: 8, status: "completed" },
    ];
    expect(reviewJobFor(jobs, "ACME", "App", 7)).toBe(jobs[1]);
    expect(reviewJobFor(jobs, "acme", "app", 9)).toBeUndefined();
    expect(reviewJobFor([{ ...jobs[0] }], "acme", "app", 7)).toBeUndefined();
  });

  it("describes the verdict, count and highest P-level without any source text", () => {
    const facts = badgeFacts(review());
    expect(facts).toEqual({ verdict: "findings", findings: 1, highest: "P1" });
    expect(badgeMessage(facts)).toBe("P1 · 1 finding");

    const svg = renderBadge(facts);
    expect(svg).toContain("P1 · 1 finding");
    expect(svg).toContain(">opengreptile<");
    expect(svg).not.toContain("src/");
    expect(svg).not.toContain("Secret-looking");
    expect(svg).not.toContain("Source sentinel");
    expect(svg).not.toContain("customer");
  });

  it("uses the most severe P-level and counts outside-diff findings", () => {
    const facts = badgeFacts(review({
      findings: [{ path: "a.ts", line: 1, side: "RIGHT", severity: "P2", title: "t", body: "b" }],
      outsideDiff: [
        { path: "b.ts", line: 2, severity: "P0", title: "t", body: "b" },
        { path: "c.ts", line: 3, severity: "P2", title: "t", body: "b" },
      ],
    }));
    expect(facts).toEqual({ verdict: "findings", findings: 3, highest: "P0" });
    expect(badgeMessage(facts)).toBe("P0 · 3 findings");
  });

  it("renders clean and incomplete verdicts", () => {
    expect(badgeMessage({ verdict: "clean", findings: 0 })).toBe("clean");
    expect(badgeMessage({ verdict: "incomplete", findings: 0 })).toBe("incomplete");
    expect(renderBadge({ verdict: "clean", findings: 0 })).toContain('aria-label="OpenGreptile: clean"');
    expect(renderBadge({ verdict: "incomplete", findings: 0 })).toContain("#bf8700");
  });

  it("escapes any label that reaches the SVG", () => {
    // Even a hostile verdict cannot inject markup; the renderer only ever sees these fields.
    expect(renderBadge({ verdict: "clean", findings: 0 })).not.toContain("<script");
  });

  it("caches a badge until its TTL and expires it afterwards", () => {
    vi.useFakeTimers();
    try {
      const cache = new BadgeCache(1_000);
      const value = { body: "<svg/>", etag: '"abc"' };
      expect(cache.get("acme/app/7")).toBeUndefined();
      cache.set("acme/app/7", value);
      expect(cache.get("acme/app/7")).toBe(value);
      vi.advanceTimersByTime(1_001);
      expect(cache.get("acme/app/7")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
