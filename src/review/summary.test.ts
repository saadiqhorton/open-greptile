import { describe, expect, it } from "vitest";
import {
  defaultSummarySettings, diagramBlock, githubText, isAddedLine, mergeDescription, publicBadgeUrl,
  renderDescriptionBlock, renderFindingComment, renderSummary, suggestionMarkdown, type SummaryReview,
} from "./summary.ts";
import type { InlineFinding } from "./types.ts";

function review(overrides: Partial<SummaryReview> = {}): SummaryReview {
  return {
    summary: "The changed flow can **retry** a charge.",
    verdict: "findings",
    confidence: 2,
    findings: [{
      path: "src/orders/reconcile.ts", line: 2, side: "RIGHT", severity: "P1",
      title: "A retried order can be charged twice", body: "Attempt id is not stable.", suggestion: "Use the order id.",
      suggestionIsReplacement: false,
    }],
    outsideDiff: [{
      path: "src/ledger.ts", line: 9, severity: "P2", title: "A caller ignores the new result", body: "It adds five.",
      suggestion: "Use a nullish check.",
    }],
    filesReviewed: 3,
    diagram: "sequenceDiagram\n  participant Q as Queue\n  participant R as reconcileOrder\n  Q->>R: retry",
    ...overrides,
  };
}

function settings() {
  return defaultSummarySettings();
}

const patch = "@@ -1,2 +1,3 @@\n export function reconcile() {\n+  return charge();\n }\n";

describe("published review body (P1-07, P1-08, P1-10)", () => {
  it("renders the summary, confidence, important files and collapsed sequence diagram", () => {
    const body = renderSummary(review(), { marker: "<!-- open-greptile:abc -->", settings: settings() });
    expect(body.startsWith("<!-- open-greptile:abc -->")).toBe(true);
    expect(body).toContain("<details open>\n<summary><h3>OpenGreptile Summary</h3></summary>");
    expect(body).toContain("The changed flow can \\*\\*retry\\*\\* a charge.");
    expect(body).toContain("<h3>Confidence Score: 2/5</h3>");
    expect(body).toContain("**Significant bugs** (PR needs rework)");
    expect(body).toContain("Review findings before merge.");
    expect(body).toContain("<summary><h3>Important Files Changed</h3></summary>");
    expect(body).toContain("| Filename | Overview |");
    expect(body).toContain("| src/orders/reconcile.ts | P1 A retried order can be charged twice |");
    expect(body).toContain("| src/ledger.ts | P2 A caller ignores the new result (outside diff) |");
    // Outside-diff findings get no inline comment, so their explanation is in the body.
    expect(body).toContain("**Outside the diff**");
    expect(body).toContain("`src/ledger.ts:9` (outside diff)");
    expect(body).toContain("It adds five.");
    expect(body).toContain("**Suggested fix:**");
    // The diagram is enabled but collapsed by default.
    expect(body).toContain("<details>\n<summary><h3>Sequence Diagram</h3></summary>");
    expect(body).toContain("```mermaid\nsequenceDiagram");
    expect(body).toContain("<sub>Files reviewed: 3 · Findings: 2</sub>");
    // No old findings table, fake tracker links or invented commit counts.
    expect(body).not.toContain("| Severity | Location | Finding |");
    expect(body).not.toContain("Re-trigger");
    expect(body).not.toContain("Last reviewed commit");
  });

  it("footer shows the first review count and the reviewed commit with an escaped message preview", () => {
    const commit = {
      sha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
      url: "https://github.com/acme/app/commit/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
      message: "Stop retry from charging twice\n\nAttempt id is @team stable.",
    };
    const body = renderSummary(review({ reviews: 1, commit }), { settings: settings() });
    expect(body).toContain(
      `<sub>Reviews (1) · Last reviewed commit: [1a2b3c4](<${commit.url}>) · Stop retry from charging twice Attempt id is @\u200bteam stable.</sub>`,
    );
    expect(body.indexOf("<sub>Reviews (1)")).toBeGreaterThan(body.indexOf("<h3>Important Files Changed</h3>"));
    expect(body.trimEnd().endsWith("<sub>Files reviewed: 3 · Findings: 2</sub>")).toBe(true);
  });

  it("footer counts later reviews and truncates a long commit message", () => {
    const commit = {
      sha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
      url: "https://github.com/acme/app/commit/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
      message: "x".repeat(300),
    };
    const body = renderSummary(review({ reviews: 3, commit }), { settings: settings() });
    expect(body).toContain(`<sub>Reviews (3) · Last reviewed commit: [1a2b3c4](<${commit.url}>) · ${"x".repeat(199)}…</sub>`);
    expect(body).not.toContain("x".repeat(200));
  });

  it("omits the review count and commit line when the worker has no footer data", () => {
    const body = renderSummary(review(), { settings: settings() });
    expect(body).not.toContain("Reviews (");
    expect(body).not.toContain("Last reviewed commit");
  });

  it("uses real diff file data for the Important Files Changed table without inventing changes", () => {
    const body = renderSummary(review({
      diff: { files: [
        { path: "src/clean-file.ts", status: "M", additions: 4, deletions: 1 },
        { path: "src/orders/reconcile.ts", status: "M", additions: 9, deletions: 2 },
      ] },
    }), { settings: settings() });
    expect(body).toContain("| src/orders/reconcile.ts | P1 A retried order can be charged twice |");
    expect(body).toContain("| src/clean-file.ts | Modified (+4/-1); no findings reported. |");
    // Files with findings are listed before clean changed files.
    expect(body.indexOf("src/orders/reconcile.ts")).toBeLessThan(body.indexOf("src/clean-file.ts"));
  });

  it.each([
    ["text", "<h3>OpenGreptile Summary</h3>", "The changed flow"],
    ["findings", "| Filename | Overview |", "A retried order"],
    ["confidence", "<h3>Confidence Score:", "Review findings before merge."],
    ["diagram", "<h3>Sequence Diagram</h3>", "```mermaid"],
  ] as const)("omits the %s section when it is disabled", (section, marker, content) => {
    const config = settings();
    config.sections[section].enabled = false;
    const body = renderSummary(review(), { settings: config });
    expect(body).not.toContain(marker);
    expect(body).not.toContain(content);
  });

  it("opens a section that is configured open and collapses one that is configured collapsed", () => {
    const open = settings();
    open.sections.text.collapsed = false;
    expect(renderSummary(review(), { settings: open })).toContain("<details open>\n<summary><h3>OpenGreptile Summary</h3></summary>");
    const collapsed = settings();
    collapsed.sections.text.collapsed = true;
    expect(renderSummary(review(), { settings: collapsed })).toContain("<details>\n<summary><h3>OpenGreptile Summary</h3></summary>");
    const quiet = settings();
    quiet.sections.confidence.collapsed = true;
    expect(renderSummary(review(), { settings: quiet }))
      .toContain("<details>\n<summary><h3>Confidence Score: 2/5</h3></summary>");
  });

  it.each([
    [0, "**Critical problems** (major rethink)"],
    [1, "**Critical problems** (major rethink)"],
    [2, "**Significant bugs** (PR needs rework)"],
    [3, "**Implementation issues** (address feedback first)"],
    [4, "**Minor polish needed** (merge after small fixes)"],
    [5, "**Production ready** (merge)"],
  ])("renders the verdict label and suggested action for confidence %i", (confidence, note) => {
    const body = renderSummary(review({ confidence }), { settings: settings() });
    expect(body).toContain(`<h3>Confidence Score: ${confidence}/5</h3>\n\n${note}`);
  });

  it("renders a clean review without a findings table row and with the clean verdict", () => {
    const body = renderSummary(review({ verdict: "clean", findings: [], outsideDiff: [], confidence: 5, diagram: undefined }), { settings: settings() });
    expect(body).toContain("<h3>Confidence Score: 5/5</h3>");
    expect(body).toContain("**Production ready** (merge)");
    expect(body).toContain("No actionable findings.");
    expect(body).toContain("No changed file details were reported for this review.");
    expect(body).not.toContain("| Filename | Overview |");
    expect(body).not.toContain("<sub>Files reviewed: 3 · Findings");
    expect(body).not.toContain("```mermaid");
  });

  it("embeds the badge only when configured, and only for a plain http(s) base", () => {
    const config = settings();
    config.badge = true;
    const url = publicBadgeUrl("https://reviews.example.com/worker/", "acme", "app", 7);
    expect(url).toBe("https://reviews.example.com/badge/acme/app/7.svg");
    const body = renderSummary(review(), { settings: config, badgeUrl: url });
    expect(body).toContain("![OpenGreptile: P1 · 2 findings](https://reviews.example.com/badge/acme/app/7.svg)");
    // Badge off keeps the body free of an image.
    expect(renderSummary(review(), { settings: settings(), badgeUrl: url })).not.toContain("![OpenGreptile");
    expect(publicBadgeUrl("javascript:alert(1)", "acme", "app", 7)).toBeUndefined();
    expect(publicBadgeUrl("http://127.0.0.1:4311", "acme", "app", 7)).toBe("http://127.0.0.1:4311/badge/acme/app/7.svg");
  });
});

describe("suggested fixes (P1-06)", () => {
  const finding: InlineFinding = {
    path: "src/app.ts", line: 2, side: "RIGHT", severity: "P1",
    title: "Return type", body: "The caller expects a number.", suggestion: "  return 120;",
    suggestionIsReplacement: true,
  };

  it("posts a suggestion block, then a collapsible Prompt To Fix With AI block", () => {
    const body = renderFindingComment(finding, patch);
    expect(body.startsWith("**P1 · Return type**\n\nThe caller expects a number.\n\n```suggestion\n  return 120;\n```")).toBe(true);
    expect(body).toContain("<details><summary>Prompt To Fix With AI</summary>");
    expect(body).toContain([
      "```markdown",
      "This is a comment left during a code review.",
      "Path: src/app.ts",
      "Line: 2",
      "",
      "Comment:",
      "**Return type**",
      "",
      "The caller expects a number.",
      "",
      "**Suggested fix:**   return 120;",
      "",
      "---",
      "",
      "For each issue above, determine whether it is valid and should be fixed. If so, fix it directly.",
      "```",
    ].join("\n"));
    // No invented external action/tracker links are added.
    expect(body).not.toContain("http");
    expect(body).not.toContain("href=");
    expect(body).not.toContain("Re-trigger");
  });

  it("drops the Prompt To Fix With AI block only when fixWithAI is false", () => {
    const off = renderFindingComment(finding, patch, undefined, { fixWithAI: false });
    expect(off).not.toContain("Prompt To Fix With AI");
    expect(off).toContain("```suggestion\n  return 120;\n```");
    expect(renderFindingComment(finding, patch, undefined, { fixWithAI: true })).toContain("Prompt To Fix With AI");
    expect(renderFindingComment(finding, patch)).toContain("Prompt To Fix With AI");
  });

  it("escapes hostile finding text in the prompt block and every markdown surface", () => {
    const hostile: InlineFinding = {
      ...finding,
      path: "src/a_b.ts",
      title: "Bad </details> @team [x](javascript:alert(1)) `tick`",
      body: "Body </details> @team\n| break |\n```\nclose",
      suggestion: "Suggestion </details> @team",
      suggestionIsReplacement: false,
    };
    const comment = renderFindingComment(hostile, patch);
    expect(comment).toContain("Bad \\</details\\> @\u200bteam");
    expect(comment).toContain("Path: src/a_b.ts");
    expect(comment).toContain("\\</details\\> @\u200bteam");
    expect(comment).not.toContain("@team");
    // Only the section's own closing tag is unescaped.
    expect(comment.match(/<\/details>/g)).toHaveLength(1);

    const body = renderSummary(review({
      summary: "Summary </details> @team",
      findings: [{ ...hostile, path: "src/a|b.ts", title: "Row | break @team", body: "Body", suggestion: undefined }],
      outsideDiff: [],
      diagram: undefined,
    }), { settings: settings() });
    expect(body).toContain("Summary \\</details\\> @\u200bteam");
    const row = body.split("\n").find((line) => line.includes("src/a\\|b.ts"));
    expect(row).toContain("Row \\| break @\u200bteam");
    expect(body).not.toContain("@team");
    expect(body.match(/<\/details>/g)).toHaveLength(2);
  });

  it("keeps a multi-line suggestion as text", () => {
    const body = renderFindingComment({ ...finding, suggestion: "  return 120;\n  // and a comment" }, patch);
    expect(body).toContain("**Suggested fix**");
    expect(body).not.toContain("```suggestion");
  });

  it("keeps an explanatory sentence as text even when it fits on one line", () => {
    const body = renderFindingComment({
      ...finding,
      suggestion: "Return the original error instead of null.",
      suggestionIsReplacement: false,
    }, patch);
    expect(body).toContain("**Suggested fix**");
    expect(body).not.toContain("```suggestion");

    const legacy = { ...finding, suggestionIsReplacement: undefined };
    expect(renderFindingComment(legacy, patch)).not.toContain("```suggestion");
  });

  it("keeps an outside-diff, deleted-line or unchanged-line suggestion as text", () => {
    // Line 9 is not in the patch.
    expect(renderFindingComment({ ...finding, line: 9 }, patch)).not.toContain("```suggestion");
    // A deletion cannot be replaced by a GitHub suggestion.
    expect(renderFindingComment({ ...finding, side: "LEFT" }, patch)).not.toContain("```suggestion");
    // No patch at all means the anchor was never proven.
    expect(renderFindingComment(finding, undefined)).toContain("**Suggested fix**");
    // A context line inside a hunk is not a changed line.
    expect(renderFindingComment({ ...finding, line: 3 }, patch)).not.toContain("```suggestion");
  });

  it("uses a longer fence when the suggestion itself contains backticks", () => {
    const body = renderFindingComment({ ...finding, suggestion: "const doc = ```a```;" }, patch);
    expect(body).toContain("````suggestion\nconst doc = ```a```;\n````");
    expect(suggestionMarkdown("```evil```")).toContain("````suggestion");
  });

  it("recognises added lines across several hunks", () => {
    const multi = "@@ -1,1 +1,1 @@\n a\n@@ -10,1 +10,2 @@\n b\n+added";
    expect(isAddedLine(multi, 11)).toBe(true);
    expect(isAddedLine(multi, 1)).toBe(false);
  });
});

describe("diagram safety and fallback (P1-08)", () => {
  it("accepts sequenceDiagram and flowchart source", () => {
    expect(diagramBlock("sequenceDiagram\n  A->>B: x")).toEqual({ kind: "mermaid", source: "sequenceDiagram\n  A->>B: x" });
    expect(diagramBlock("flowchart LR\n  A --> B")?.kind).toBe("mermaid");
    expect(diagramBlock("graph TD\n  A --> B")?.kind).toBe("mermaid");
  });

  it("degrades unsafe or non-diagram source to text", () => {
    expect(diagramBlock("flowchart LR\n  click A href \"javascript:1\"")?.kind).toBe("text");
    expect(diagramBlock("%%{init: {\"securityLevel\":\"loose\"}}%%\nflowchart LR\n  A --> B")?.kind).toBe("text");
    expect(diagramBlock("flowchart LR\n  A[\"<img src=x>\"] --> B")?.kind).toBe("text");
    expect(diagramBlock("just some prose")?.kind).toBe("text");
    expect(diagramBlock("flowchart LR\n  A --> B\n```")?.kind).toBe("text");
    expect(diagramBlock(undefined)).toBeUndefined();
  });

  it("degrades oversized source to text and renders that fallback in the body", () => {
    const huge = "flowchart LR\n" + Array.from({ length: 500 }, (_, index) => `  N${index} --> N${index + 1}`).join("\n");
    expect(diagramBlock(huge)?.kind).toBe("text");
    const body = renderSummary(review({ diagram: huge }), { settings: settings() });
    expect(body).toContain("The diagram could not be rendered safely.");
    expect(body).toContain("```text");
    expect(body).not.toContain("```mermaid");
  });
});

describe("summary target (P1-09)", () => {
  it("updates the description block in place and preserves human text", () => {
    const block = renderDescriptionBlock(review(), { settings: settings() });
    const human = "<!-- open-greptile:summary:start -->\nold\n<!-- open-greptile:summary:end -->\n\nHuman intro.\n\nHuman outro.";
    const merged = mergeDescription(human, block);
    expect(merged.startsWith("<!-- open-greptile:summary:start -->")).toBe(true);
    expect(merged).toContain("Human intro.");
    expect(merged).toContain("Human outro.");
    expect(merged).not.toContain("\nold\n");
    expect(merged.match(/open-greptile:summary:start/g)).toHaveLength(1);
    expect(mergeDescription(merged, block)).toBe(merged);
  });

  it("adds the block to a description with no marker", () => {
    expect(mergeDescription("Only human text.", renderDescriptionBlock(review())))
      .toContain("Only human text.");
  });

  it("does not let model text forge the description markers", () => {
    const block = renderDescriptionBlock(review({
      summary: "before <!-- open-greptile:summary:end --> after",
    }));
    expect(block.match(/<!-- open-greptile:summary:end -->/g)).toHaveLength(1);
    const merged = mergeDescription("Human after.", block);
    expect(merged).toContain("Human after.");
    expect(mergeDescription(merged, block)).toBe(merged);
  });
});

describe("escape helper", () => {
  it("does not let untrusted text break a table or mention a user", () => {
    expect(githubText("a|b <c> @team")).toBe("a\\|b \\<c\\> @\u200bteam");
  });
});
