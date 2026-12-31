import { describe, expect, it } from "vitest";
import { defaultSummarySettings, diagramBlock, renderSummary, type SummaryReview } from "./summary.ts";

function review(diagram: string): SummaryReview {
  return {
    summary: "Changed the schema.",
    verdict: "clean",
    confidence: 5,
    findings: [],
    outsideDiff: [],
    filesReviewed: 2,
    diagram,
  };
}

describe("diagram types (OUT-16, OUT-17)", () => {
  it("OUT-16 accepts an erDiagram source and renders it under an entity relation heading", () => {
    const source = "erDiagram\n  ORDER ||--o{ LINE_ITEM : contains";
    expect(diagramBlock(source)).toEqual({ kind: "mermaid", source });
    const body = renderSummary(review(source), { settings: defaultSummarySettings() });
    expect(body).toContain("<h3>Entity Relation Diagram</h3>");
    expect(body).toContain("```mermaid\nerDiagram\n  ORDER ||--o{ LINE_ITEM : contains\n```");
  });

  it("OUT-17 accepts a classDiagram source and renders it under a class diagram heading", () => {
    // `<` stays rejected as markup, so inheritance is written with the arrow pointing at the parent.
    const source = "classDiagram\n  class Animal\n  Dog --|> Animal";
    expect(diagramBlock(source)).toEqual({ kind: "mermaid", source });
    const body = renderSummary(review(source), { settings: defaultSummarySettings() });
    expect(body).toContain("<h3>Class Diagram</h3>");
    expect(body).toContain("```mermaid\nclassDiagram\n  class Animal\n  Dog --|> Animal\n```");
  });
});
