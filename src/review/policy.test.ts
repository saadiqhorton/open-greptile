import { describe, expect, it } from "vitest";
import { ReviewPolicy } from "./policy.ts";
import type { Repository } from "./git.ts";

async function load(configs: Record<string, object | undefined>) {
  const policy = new ReviewPolicy();
  const tree = new Map(Object.keys(configs).map((path) => [path, { path, oid: "x", size: 200 }]));
  const repository = {
    blob: async (entry: { path: string }) => JSON.stringify(configs[entry.path]),
  } as unknown as Repository;
  await policy.load(repository, tree);
  return policy;
}

describe("summary configuration (P1-07, P1-09)", () => {
  it("uses the documented defaults when the repository has no summary block", async () => {
    const policy = await load({ ".greptile/config.json": {} });
    expect(policy.summary(["src/a.ts"])).toEqual({
      sections: {
        text: { enabled: true, collapsed: false },
        findings: { enabled: true, collapsed: false },
        confidence: { enabled: true, collapsed: false },
        diagram: { enabled: true, collapsed: true },
      },
      target: "review",
      badge: false,
    });
  });

  it("reads booleans, per-section collapse, target and badge", async () => {
    const policy = await load({
      ".greptile/config.json": {
        summary: {
          text: false,
          findings: { collapsed: true },
          confidence: { enabled: false, collapsed: true },
          diagram: true,
          badge: true,
          target: "both",
        },
      },
    });
    const summary = policy.summary(["src/a.ts"]);
    expect(summary.sections.text).toEqual({ enabled: false, collapsed: false });
    expect(summary.sections.findings).toEqual({ enabled: true, collapsed: true });
    expect(summary.sections.confidence).toEqual({ enabled: false, collapsed: true });
    expect(summary.sections.diagram).toEqual({ enabled: true, collapsed: true });
    expect(summary.target).toBe("both");
    expect(summary.badge).toBe(true);
  });

  it("cascades from the repository root to a nested config", async () => {
    const policy = await load({
      ".greptile/config.json": { summary: { text: false, diagram: false, target: "description" } },
      "src/.greptile/config.json": { summary: { text: true, diagram: { enabled: true, collapsed: false } } },
    });
    const summary = policy.summary(["src/a.ts"]);
    expect(summary.sections.text.enabled).toBe(true);
    expect(summary.sections.diagram).toEqual({ enabled: true, collapsed: false });
    // The nested config does not mention the target, so the root value survives.
    expect(summary.target).toBe("description");
    // A review that changes nothing under src/ keeps the root value.
    expect(policy.summary(["docs/readme.md"]).sections.text.enabled).toBe(false);
  });

  it("accepts the roadmap's top-level summaryTarget alias", async () => {
    const policy = await load({ ".greptile/config.json": { summaryTarget: "description" } });
    expect(policy.summary(["src/a.ts"]).target).toBe("description");
    const nested = await load({
      ".greptile/config.json": { summaryTarget: "description", summary: { target: "both" } },
    });
    expect(nested.summary(["src/a.ts"]).target).toBe("both");
  });

  it("ignores a malformed summary block instead of failing the review", async () => {
    const policy = await load({ ".greptile/config.json": { summary: { target: "somewhere-else" } } });
    expect(policy.summary(["src/a.ts"]).target).toBe("review");
  });

  it("maps strictness onto P-levels without hiding the old default's findings", async () => {
    const strict = await load({ ".greptile/config.json": { strictness: 3 } });
    const normal = await load({ ".greptile/config.json": { strictness: 2 } });
    const verbose = await load({ ".greptile/config.json": { strictness: 1 } });
    const unset = await load({ ".greptile/config.json": {} });
    expect(strict.minimumSeverity("src/a.ts")).toBe("P0");
    expect(normal.minimumSeverity("src/a.ts")).toBe("P2");
    expect(verbose.minimumSeverity("src/a.ts")).toBe("P2");
    expect(unset.minimumSeverity("src/a.ts")).toBe("P2");
  });

  it("applies the root summary settings even when there are no reviewed paths", async () => {
    const policy = await load({
      ".greptile/config.json": { summary: { target: "description", text: false } },
      "src/.greptile/config.json": { summary: { text: true } },
    });
    const summary = policy.summary([]);
    expect(summary.target).toBe("description");
    expect(summary.sections.text.enabled).toBe(false);
  });
});
