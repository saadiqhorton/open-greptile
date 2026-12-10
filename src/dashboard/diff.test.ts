import { describe, expect, it } from "vitest";
import type { Finding, ReviewDiffFile } from "./api";
import { anchorFindings, findRow, findingReferences, languageForPath, parsePatch, splitTourSections } from "./diff";

const patch = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,4 +10,5 @@ export function run() {",
  " const total = 1;",
  "-const label = 'old';",
  "+const label = 'new';",
  "+const note = 'added';",
  " export { total, label };",
  "@@ -40,2 +41,2 @@ export function stop() {",
  " return total;",
  "-}",
  "+}\\n",
].join("\n");

function finding(overrides: Partial<Finding> = {}): Finding {
  return { path: "src/a.ts", line: 11, severity: "high", title: "Title", detail: "Detail", ...overrides };
}

describe("parsePatch", () => {
  it("drops the file header and numbers both sides of every hunk", () => {
    const rows = parsePatch(patch);
    expect(rows[0]).toEqual({ kind: "hunk", text: "@@ -10,4 +10,5 @@ export function run() {" });
    expect(rows.slice(1)).toEqual([
      { kind: "context", text: "const total = 1;", oldLine: 10, newLine: 10 },
      { kind: "delete", text: "const label = 'old';", oldLine: 11 },
      { kind: "add", text: "const label = 'new';", newLine: 11 },
      { kind: "add", text: "const note = 'added';", newLine: 12 },
      { kind: "context", text: "export { total, label };", oldLine: 12, newLine: 13 },
      { kind: "hunk", text: "@@ -40,2 +41,2 @@ export function stop() {" },
      { kind: "context", text: "return total;", oldLine: 40, newLine: 41 },
      { kind: "delete", text: "}", oldLine: 41 },
      { kind: "add", text: "}\\n", newLine: 42 },
    ]);
  });

  it("keeps a no-newline note and ignores an empty trailing line", () => {
    expect(parsePatch("@@ -1,1 +1,1 @@\n-a\n+b\n\\ No newline at end of file\n").map((row) => row.kind))
      .toEqual(["hunk", "delete", "add", "note"]);
  });

  it("returns nothing for a patch without hunks", () => {
    expect(parsePatch("diff --git a/x b/x\nindex 1..2\n")).toEqual([]);
  });
});

describe("findRow", () => {
  const rows = parsePatch(patch);
  it("matches the added line on the right side", () => {
    expect(findRow(rows, { line: 11, side: "RIGHT" })).toBe(3);
  });
  it("matches the removed line on the left side", () => {
    expect(findRow(rows, { line: 11, side: "LEFT" })).toBe(2);
  });
  it("returns -1 when the line is not in the hunks", () => {
    expect(findRow(rows, { line: 500, side: "RIGHT" })).toBe(-1);
    expect(findRow(rows, { line: 40, side: "RIGHT" })).toBe(-1);
  });
});

describe("anchorFindings", () => {
  const file: ReviewDiffFile = { path: "src/a.ts", status: "M", additions: 3, deletions: 2, patch };
  it("places a finding after its line and keeps indexes into the full list", () => {
    const findings = [
      finding({ line: 11 }),
      finding({ path: "src/other.ts", line: 4 }),
      finding({ line: 500 }),
    ];
    const { anchored, outside } = anchorFindings(file, findings);
    expect(anchored).toEqual([
      { row: 3, finding: findings[0], index: 0 },
    ]);
    expect(outside).toEqual([{ finding: findings[2], index: 2 }]);
  });
});

describe("languageForPath", () => {
  it("maps the languages the dashboard can highlight", () => {
    expect(languageForPath("src/orders/reconcile.ts")).toBe("typescript");
    expect(languageForPath("app/views.tsx")).toBe("typescript");
    expect(languageForPath("scripts/run.sh")).toBe("bash");
    expect(languageForPath("py/main.py")).toBe("python");
    expect(languageForPath("README.md")).toBe("text");
    expect(languageForPath("Makefile")).toBe("text");
  });
});

describe("splitTourSections", () => {
  const files = ["src/orders/reconcile.ts", "src/orders/record.ts"];

  it("anchors the headings that name a changed file", () => {
    const tour = [
      "## Pull request",
      "The review found two regressions.",
      "",
      "### src/orders/reconcile.ts",
      "The idempotency key now includes the attempt.",
      "",
      "### src/orders/record.ts",
      "Zero amounts are dropped.",
      "",
      "### src/ledger/summary.ts",
      "An unchanged file stays in the last block.",
    ].join("\n");
    const sections = splitTourSections(tour, files);
    expect(sections.map((section) => section.path)).toEqual([undefined, "src/orders/reconcile.ts", "src/orders/record.ts"]);
    expect(sections[0].body).toBe("## Pull request\nThe review found two regressions.");
    expect(sections[1].body).toBe("The idempotency key now includes the attempt.");
    // A heading for a file outside the diff is left in the body as Markdown.
    expect(sections[2].body).toContain("### src/ledger/summary.ts");
  });

  it("accepts a heading that wraps the path in backticks", () => {
    const sections = splitTourSections("### `src/orders/record.ts`\nZero amounts.", files);
    expect(sections).toEqual([{ path: "src/orders/record.ts", body: "Zero amounts." }]);
  });

  it("returns the whole tour as one block when no heading matches", () => {
    const tour = "## Overview\nNothing here names a changed file.";
    expect(splitTourSections(tour, files)).toEqual([{ body: tour }]);
    expect(splitTourSections(tour, [])).toEqual([{ body: tour }]);
    expect(splitTourSections("", files)).toEqual([{ body: "" }]);
  });
});

describe("findingReferences", () => {
  const findings = [
    finding({ path: "src/orders/reconcile.ts", line: 74 }),
    finding({ path: "src/orders/record.ts", line: 32 }),
    finding({ path: "src/ledger/summary.ts", line: 18 }),
  ];

  it("finds the findings an answer cites, in document order and without duplicates", () => {
    const answer = "**HIGH** — title (`src/orders/reconcile.ts:74`)\n\nAlso src/orders/record.ts:32 and again src/orders/reconcile.ts:74.";
    expect(findingReferences(answer, findings)).toEqual([
      { index: 0, path: "src/orders/reconcile.ts", line: 74 },
      { index: 1, path: "src/orders/record.ts", line: 32 },
    ]);
  });

  it("ignores references that are not findings of this review", () => {
    expect(findingReferences("See src/orders/reconcile.ts:99 and northstar/billing#142.", findings)).toEqual([]);
    expect(findingReferences("No references here.", findings)).toEqual([]);
  });
});
