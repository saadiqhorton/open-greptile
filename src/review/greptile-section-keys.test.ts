import { describe, expect, it } from "vitest";
import { ReviewPolicy } from "./policy.ts";
import { renderFindingComment, renderSummary, type SummaryReview } from "./summary.ts";
import type { BlobEntry, Repository } from "./git.ts";
import type { InlineFinding } from "./types.ts";

// A repository fixture from raw file contents, read through the real loader's blob path.
function fixture(files: Record<string, string>) {
  const tree = new Map<string, BlobEntry>(
    Object.entries(files).map(([path, text]) => [path, { path, oid: path, size: Buffer.byteLength(text) } as BlobEntry]),
  );
  const repository = {
    blob: async (entry: { path: string }) => files[entry.path],
  } as unknown as Repository;
  return { tree, repository };
}

async function loadPolicy(settings: Record<string, unknown>) {
  const { tree, repository } = fixture({ ".opengreptile/config.json": JSON.stringify(settings) });
  const policy = new ReviewPolicy();
  await policy.load(repository, tree);
  return policy;
}

const review: SummaryReview = {
  summary: "Looks fine",
  verdict: "clean",
  confidence: 4,
  findings: [],
  outsideDiff: [],
  filesReviewed: 1,
  diagram: "sequenceDiagram\n  A->>B: call",
};

async function render(settings: Record<string, unknown>, overrides: Partial<SummaryReview> = {}) {
  const policy = await loadPolicy(settings);
  return renderSummary({ ...review, ...overrides }, { settings: policy.summary(["src/a.ts"]) });
}

describe("Greptile section keys (summarySection, confidenceScoreSection, findingsSection, sequenceDiagramSection)", () => {
  it("renders summarySection non-collapsible as a plain heading with no details wrapper", async () => {
    const out = await render({ summarySection: { included: true, collapsible: false, defaultOpen: false } });
    expect(out.startsWith("<h3>OpenGreptile Summary</h3>\n\nLooks fine")).toBe(true);
    expect(out).not.toContain("<details>\n<summary><h3>OpenGreptile Summary</h3>");
  });

  it("renders summarySection collapsible with defaultOpen false as a closed details block", async () => {
    const out = await render({ summarySection: { collapsible: true, defaultOpen: false } });
    expect(out.startsWith("<details>\n<summary><h3>OpenGreptile Summary</h3></summary>\n\nLooks fine")).toBe(true);
  });

  it("renders summarySection collapsible with defaultOpen true as an open details block", async () => {
    const out = await render({ summarySection: { collapsible: true, defaultOpen: true } });
    expect(out.startsWith("<details open>\n<summary><h3>OpenGreptile Summary</h3></summary>")).toBe(true);
  });

  it("omits the summary when summarySection included is false", async () => {
    const out = await render({ summarySection: { included: false } });
    expect(out).not.toContain("OpenGreptile Summary");
    expect(out).not.toContain("Looks fine");
  });

  it("omits the findings table when findingsSection included is false", async () => {
    const out = await render({ findingsSection: { included: false } });
    expect(out).not.toContain("Important Files Changed");
  });

  it("omits the findings table when issuesTableSection included is false", async () => {
    const out = await render({ issuesTableSection: { included: false } });
    expect(out).not.toContain("Important Files Changed");
  });

  it("omits the findings table when includeIssuesTable is false", async () => {
    const out = await render({ includeIssuesTable: false });
    expect(out).not.toContain("Important Files Changed");
  });

  it("renders the findings table non-collapsible when findingsSection collapsible is false", async () => {
    const out = await render({ findingsSection: { collapsible: false } });
    expect(out).toContain("<h3>Important Files Changed</h3>\n\n");
    expect(out).not.toContain("<summary><h3>Important Files Changed</h3></summary>");
  });

  it.each([[false, "<details>"], [true, "<details open>"]])("OUT-30 renders the findings table as a details block with defaultOpen %s", async (defaultOpen, tag) => {
    const out = await render({ findingsSection: { collapsible: true, defaultOpen } });
    expect(out).toContain(`${tag}\n<summary><h3>Important Files Changed</h3></summary>`);
  });

  it("OUT-30 renders the findings table without a details wrapper when findingsSection collapsible is false", async () => {
    const out = await render({ findingsSection: { collapsible: false, defaultOpen: true } });
    expect(out).toContain("<h3>Important Files Changed</h3>");
    expect(out).not.toContain("<summary><h3>Important Files Changed</h3></summary>");
  });

  it("renders confidence non-collapsible by default and under confidenceScoreSection collapsible false", async () => {
    const plain = await render({});
    const explicit = await render({ confidenceScoreSection: { included: true, collapsible: false, defaultOpen: false } });
    for (const out of [plain, explicit]) {
      expect(out).toContain("<h3>Confidence Score: 4/5</h3>\n\n");
      expect(out).not.toContain("<summary><h3>Confidence Score");
    }
  });

  it("renders confidence collapsible with defaultOpen false as a closed details block", async () => {
    const out = await render({ confidenceScoreSection: { collapsible: true, defaultOpen: false } });
    expect(out).toContain("<details>\n<summary><h3>Confidence Score: 4/5</h3></summary>");
  });

  it("omits the confidence score when includeConfidenceScore is false", async () => {
    const out = await render({ includeConfidenceScore: false });
    expect(out).not.toContain("Confidence Score");
  });

  it("renders the sequence diagram collapsible with defaultOpen true as an open details block", async () => {
    const out = await render({ sequenceDiagramSection: { collapsible: true, defaultOpen: true } });
    expect(out).toContain("<details open>\n<summary><h3>Sequence Diagram</h3></summary>");
  });

  it("renders the sequence diagram non-collapsible with no details wrapper", async () => {
    const out = await render({ sequenceDiagramSection: { included: true, collapsible: false } });
    expect(out).toContain("<h3>Sequence Diagram</h3>\n\n```mermaid\nsequenceDiagram\n  A->>B: call\n```");
    expect(out).not.toContain("<summary><h3>Sequence Diagram</h3></summary>");
  });

  it("omits the sequence diagram when sequenceDiagramSection included is false", async () => {
    const out = await render({ sequenceDiagramSection: { included: false } });
    expect(out).not.toContain("Sequence Diagram");
  });

  it("omits the sequence diagram when includeSequenceDiagram is false", async () => {
    const out = await render({ includeSequenceDiagram: false });
    expect(out).not.toContain("Sequence Diagram");
  });

  it("keeps the legacy summary.text collapsed key rendering as a details block", async () => {
    const out = await render({ summary: { text: { collapsed: true } } });
    expect(out.startsWith("<details>\n<summary><h3>OpenGreptile Summary</h3></summary>")).toBe(true);
  });
});

describe("Greptile PR-level keys (hideFooter, commentHeader, requiredConfidenceScore, updateSummaryOnly, shouldUpdateDescription)", () => {
  it("shows the footer metadata by default", async () => {
    const out = await render({});
    expect(out.endsWith("<sub>Files reviewed: 1</sub>")).toBe(true);
  });

  it("hides the footer metadata when hideFooter is true", async () => {
    const out = await render({ hideFooter: true }, { reviews: 2, commit: { sha: "abc", url: "https://example.test/c", message: "m" } });
    expect(out).not.toContain("<sub>");
    expect(out).not.toContain("Files reviewed");
  });

  it("places commentHeader above the finding title in the inline comment", async () => {
    const policy = await loadPolicy({ commentHeader: "Greptile note" });
    const finding = { path: "src/a.ts", line: 3, side: "RIGHT", severity: "P1", title: "Null check", body: "Guard it." } as unknown as InlineFinding;
    const body = renderFindingComment(finding, undefined, policy.summary(["src/a.ts"]).commentHeader);
    expect(body.startsWith("Greptile note\n\n**P1 · Null check**\n\nGuard it.")).toBe(true);
  });

  it("leaves the finding comment unchanged when commentHeader is unset", () => {
    const finding = { path: "src/a.ts", line: 3, side: "RIGHT", severity: "P1", title: "Null check", body: "Guard it." } as unknown as InlineFinding;
    expect(renderFindingComment(finding).startsWith("**P1 · Null check**\n\nGuard it.")).toBe(true);
  });

  it("resolves requiredConfidenceScore, updateSummaryOnly and hideFooter into the summary settings", async () => {
    const policy = await loadPolicy({ requiredConfidenceScore: 3, updateSummaryOnly: true, hideFooter: true });
    const settings = policy.summary(["src/a.ts"]);
    expect(settings.requiredConfidenceScore).toBe(3);
    expect(settings.updateSummaryOnly).toBe(true);
    expect(settings.hideFooter).toBe(true);
  });

  it("leaves the new PR-level keys unset by default", async () => {
    const settings = (await loadPolicy({})).summary(["src/a.ts"]);
    expect(settings.requiredConfidenceScore).toBeUndefined();
    expect(settings.updateSummaryOnly).toBeUndefined();
    expect(settings.hideFooter).toBeUndefined();
    expect(settings.commentHeader).toBeUndefined();
  });

  it("maps shouldUpdateDescription to the description target unless a target is set", async () => {
    expect((await loadPolicy({ shouldUpdateDescription: true })).summary(["src/a.ts"]).target).toBe("description");
    const explicit = await loadPolicy({ shouldUpdateDescription: true, summaryTarget: "both" });
    expect(explicit.summary(["src/a.ts"]).target).toBe("both");
  });

  it("rejects requiredConfidenceScore outside 0 to 5", async () => {
    const policy = await loadPolicy({ requiredConfidenceScore: 6 });
    expect(policy.summary(["src/a.ts"]).requiredConfidenceScore).toBeUndefined();
  });
});
