import { describe, expect, it } from "vitest";
import {
  isSeverity, migrateReviewSeverities, normalizeSeverity, severityCounts, severityRank, severityWeight,
} from "./severity.ts";
import type { Finding, InlineFinding } from "./types.ts";

const finding = (severity: string, path = "src/a.ts"): InlineFinding => ({
  path, line: 1, side: "RIGHT", severity: severity as InlineFinding["severity"], title: "t", body: "b",
});

describe("P0/P1/P2 severity (P1-05)", () => {
  it("maps every legacy label to the three-level scale", () => {
    expect(normalizeSeverity("critical")).toBe("P0");
    expect(normalizeSeverity("high")).toBe("P1");
    expect(normalizeSeverity("medium")).toBe("P2");
    expect(normalizeSeverity("low")).toBe("P2");
    expect(normalizeSeverity("Critical")).toBe("P0");
    expect(normalizeSeverity("p1")).toBe("P1");
    expect(normalizeSeverity(" P2 ")).toBe("P2");
    expect(normalizeSeverity("urgent")).toBeUndefined();
    expect(normalizeSeverity(3)).toBeUndefined();
    expect(isSeverity("P0")).toBe(true);
    expect(isSeverity("critical")).toBe(false);
  });

  it("keeps the old numeric ordering and confidence penalty", () => {
    expect(severityRank.P0).toBeLessThan(severityRank.P1);
    expect(severityRank.P1).toBeLessThan(severityRank.P2);
    // high (3) and P1 (3) cost the same, so confidence is unchanged for a migrated review.
    expect(severityWeight.P1).toBe(3);
    expect(severityWeight.P2).toBe(2);
  });

  it("counts P-levels, folding medium and low into P2", () => {
    expect(severityCounts([finding("P0"), finding("P1"), finding("P1"), finding("P2")]))
      .toEqual({ p0: 1, p1: 2, p2: 1 });
  });

  it("migrates a stored review in place on read and leaves a current one untouched", () => {
    const stored = {
      findings: [finding("critical"), finding("high"), finding("medium"), finding("low")],
      outsideDiff: [finding("high", "src/outside.ts") as Finding],
      summary: "kept",
    };
    const migrated = migrateReviewSeverities(stored);
    expect(migrated.findings.map(({ severity }) => severity)).toEqual(["P0", "P1", "P2", "P2"]);
    expect(migrated.outsideDiff[0].severity).toBe("P1");
    expect(migrated.summary).toBe("kept");
    expect(stored.findings[0].severity).toBe("critical");

    const current = { findings: [finding("P1")], outsideDiff: [] as Finding[] };
    expect(migrateReviewSeverities(current)).toBe(current);
  });
});
