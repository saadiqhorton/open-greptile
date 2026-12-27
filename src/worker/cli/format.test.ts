import { describe, expect, it } from "vitest";
import type { ReviewResult } from "../../review/types.ts";
import { formatReview, parseFormatFlags, type FormatOptions } from "./format.ts";

const patch = "@@ -1,3 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n const d = 5;\n";

function review(overrides: Partial<ReviewResult> = {}): ReviewResult {
  return {
    summary: "Looks risky.",
    verdict: "findings",
    confidence: 0.9,
    filesReviewed: 1,
    findings: [
      {
        path: "src/x.ts",
        line: 2,
        side: "RIGHT",
        severity: "P1",
        title: "Wrong b",
        body: "b should stay 2.",
        suggestion: "const b = 2;",
      },
    ],
    outsideDiff: [],
    diff: { files: [{ path: "src/x.ts", status: "M", additions: 2, deletions: 1, patch }], skipped: 0 },
    ...overrides,
  };
}

const base: FormatOptions = { mode: "text", color: false, context: 1, layout: "comments", width: 100 };

describe("formatReview", () => {
  it("renders comments layout with context lines after the suggestion", () => {
    const expected = [
      "Verdict: findings (confidence 0.9)",
      "Files reviewed: 1",
      "",
      "Summary",
      "  Looks risky.",
      "",
      "Findings (1)",
      "  P1 src/x.ts:2 Wrong b",
      "    b should stay 2.",
      "    Suggestion:",
      "      const b = 2;",
      "        2 | const b = 2;",
      "        2 | const b = 3;",
      "        3 | const c = 4;",
    ].join("\n");
    expect(formatReview(review(), base)).toBe(`${expected}\n`);
  });

  it("renders diff layout with patch markers before the body", () => {
    const expected = [
      "Verdict: findings (confidence 0.9)",
      "Files reviewed: 1",
      "",
      "Summary",
      "  Looks risky.",
      "",
      "Findings (1)",
      "  P1 src/x.ts:2 Wrong b",
      "        2 - const b = 2;",
      "        2 + const b = 3;",
      "        3 + const c = 4;",
      "    b should stay 2.",
      "    Suggestion:",
      "      const b = 2;",
    ].join("\n");
    expect(formatReview(review(), { ...base, layout: "diff" })).toBe(`${expected}\n`);
  });

  it("omits context lines when context is 0", () => {
    const out = formatReview(review(), { ...base, context: 0 });
    expect(out).not.toContain("| const");
    expect(out).not.toContain(" + const");
    expect(out.endsWith("      const b = 2;\n")).toBe(true);
  });

  it("writes the whole review result as one JSON object without colour", () => {
    const out = formatReview(review(), { ...base, mode: "json", color: true });
    expect(out).not.toContain("\x1b[");
    expect(JSON.parse(out)).toEqual(review());
  });

  it("marks agent runs and never colours them", () => {
    const out = formatReview(review(), { ...base, mode: "agent", color: true });
    expect(out.startsWith("[agent-driven] OpenGreptile review, plain text\n")).toBe(true);
    expect(out).not.toContain("\x1b[");
  });

  it("colours text output only when color is on", () => {
    expect(formatReview(review(), { ...base, color: true })).toContain("\x1b[33mP1\x1b[0m");
    expect(formatReview(review(), base)).not.toContain("\x1b[");
  });

  it("wraps prose to the requested width", () => {
    const summary = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi";
    const out = formatReview(review({ summary }), { ...base, width: 40 });
    const summaryLines = out.split("\n").slice(4, 4 + 4);
    for (const line of summaryLines) expect(line.length).toBeLessThanOrEqual(40);
    expect(summaryLines.map((line) => line.trim()).join(" ")).toContain(summary.slice(0, 30));
  });

  it("lists outside-diff findings and incomplete coverage", () => {
    const out = formatReview(
      review({
        findings: [],
        outsideDiff: [{ path: "docs/a.md", line: 9, severity: "P2", title: "Typo", body: "Fix it." }],
        coverage: [
          { path: "big.lock", kind: "excluded", reason: "too large" },
          { path: "a.ts", kind: "reviewed" },
        ],
      }),
      base,
    );
    expect(out).toContain("Findings (0)\n  None.\n");
    expect(out).toContain("\nOutside the diff (1)\n  P2 docs/a.md:9 Typo\n    Fix it.\n");
    expect(out.endsWith("\nNot fully reviewed (1)\n  big.lock: excluded, too large\n")).toBe(true);
  });
});

describe("parseFormatFlags", () => {
  const tty = { env: {}, isTTY: true };
  const piped = { env: {}, isTTY: false };

  it("defaults to the interactive layout on a terminal and plain text when piped", () => {
    expect(parseFormatFlags([], {}, tty)).toEqual({
      options: { mode: "pretty", color: true, context: 15, layout: "comments", width: 100 },
      rest: [],
    });
    expect(parseFormatFlags([], {}, piped)).toEqual({
      options: { mode: "text", color: false, context: 15, layout: "comments", width: 100 },
      rest: [],
    });
  });

  it("disables colour from NO_COLOR and uses COLUMNS for width on a terminal", () => {
    expect(parseFormatFlags([], {}, { env: { NO_COLOR: "1" }, isTTY: true })).toMatchObject({
      options: { color: false },
    });
    expect(parseFormatFlags([], {}, { env: { COLUMNS: "132" }, isTTY: true })).toMatchObject({
      options: { width: 132 },
    });
  });

  it("lets flags beat saved settings and keeps unknown arguments in order", () => {
    const settings = {
      "review.output": "json",
      color: true,
      "review.context": 2,
      "review.layout": "comments",
      "review.width": 120,
    };
    expect(
      parseFormatFlags(["owner/repo", "--text", "--no-color", "--context", "5", "--layout=diff", "--width", "60", "--extra"], settings, piped),
    ).toEqual({
      options: { mode: "text", color: false, context: 5, layout: "diff", width: 60 },
      rest: ["owner/repo", "--extra"],
    });
  });

  it("applies saved settings when no flag is given", () => {
    const settings = { "review.output": "json", color: true, "review.context": 0, "review.layout": "diff", "review.width": 50 };
    expect(parseFormatFlags([], settings, piped)).toEqual({
      options: { mode: "json", color: true, context: 0, layout: "diff", width: 50 },
      rest: [],
    });
  });

  it("maps review.output auto to the terminal default", () => {
    expect(parseFormatFlags([], { "review.output": "auto" }, tty)).toMatchObject({ options: { mode: "pretty" } });
    expect(parseFormatFlags([], { "review.output": "text" }, tty)).toMatchObject({ options: { mode: "text" } });
  });

  it("rejects conflicting and out-of-range flags", () => {
    expect(parseFormatFlags(["--json", "--text"], {}, tty)).toEqual({ error: "choose one of --agent, --text or --json" });
    expect(parseFormatFlags(["--color", "--no-color"], {}, tty)).toEqual({ error: "--color and --no-color are mutually exclusive" });
    expect(parseFormatFlags(["--context", "61"], {}, tty)).toEqual({ error: "--context must be a whole number from 0 to 60" });
    expect(parseFormatFlags(["--width=39"], {}, tty)).toEqual({ error: "--width must be a whole number from 40 to 240" });
    expect(parseFormatFlags(["--layout", "side"], {}, tty)).toEqual({ error: "--layout must be comments or diff" });
    expect(parseFormatFlags(["--context"], {}, tty)).toEqual({ error: "--context needs a value" });
  });

  it("rejects invalid saved settings", () => {
    expect(parseFormatFlags([], { "review.output": "xml" }, tty)).toEqual({
      error: "review.output must be auto, text or json",
    });
    expect(parseFormatFlags([], { "review.context": 99 }, tty)).toEqual({
      error: "review.context must be a whole number from 0 to 60",
    });
    expect(parseFormatFlags([], { color: "yes" }, tty)).toEqual({ error: "color must be true or false" });
  });
});
