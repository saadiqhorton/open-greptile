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
    const policy = await load({ ".opengreptile/config.json": {} });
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
      ".opengreptile/config.json": {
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
      ".opengreptile/config.json": { summary: { text: false, diagram: false, target: "description" } },
      "src/.opengreptile/config.json": { summary: { text: true, diagram: { enabled: true, collapsed: false } } },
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
    const policy = await load({ ".opengreptile/config.json": { summaryTarget: "description" } });
    expect(policy.summary(["src/a.ts"]).target).toBe("description");
    const nested = await load({
      ".opengreptile/config.json": { summaryTarget: "description", summary: { target: "both" } },
    });
    expect(nested.summary(["src/a.ts"]).target).toBe("both");
  });

  it("ignores a malformed summary block instead of failing the review", async () => {
    const policy = await load({ ".opengreptile/config.json": { summary: { target: "somewhere-else" } } });
    expect(policy.summary(["src/a.ts"]).target).toBe("review");
  });

  it("maps strictness onto P-levels without hiding the old default's findings", async () => {
    const strict = await load({ ".opengreptile/config.json": { strictness: 3 } });
    const normal = await load({ ".opengreptile/config.json": { strictness: 2 } });
    const verbose = await load({ ".opengreptile/config.json": { strictness: 1 } });
    const unset = await load({ ".opengreptile/config.json": {} });
    expect(strict.minimumSeverity("src/a.ts")).toBe("P0");
    expect(normal.minimumSeverity("src/a.ts")).toBe("P2");
    expect(verbose.minimumSeverity("src/a.ts")).toBe("P2");
    expect(unset.minimumSeverity("src/a.ts")).toBe("P2");
  });

  it("applies the root summary settings even when there are no reviewed paths", async () => {
    const policy = await load({
      ".opengreptile/config.json": { summary: { target: "description", text: false } },
      "src/.opengreptile/config.json": { summary: { text: true } },
    });
    const summary = policy.summary([]);
    expect(summary.target).toBe("description");
    expect(summary.sections.text.enabled).toBe(false);
  });
});

describe("per-PR filters and the draft opt-in (P2-03, P2-04)", () => {
  it("reads the root filters and ignores a nested config's filter list", async () => {
    const policy = await load({
      ".opengreptile/config.json": {
        filters: {
          labels: ["wip"], authors: ["dependabot*"], baseBranches: ["release/*"],
          title: ["WIP*"], description: ["*skip-review*"],
        },
      },
      "src/.opengreptile/config.json": { filters: { labels: ["docs-only"] } },
    });
    expect(policy.filter({ labels: ["wip"] })).toEqual({ field: "labels", pattern: "wip", value: "wip" });
    expect(policy.filter({ author: "dependabot[bot]" })?.field).toBe("authors");
    expect(policy.filter({ baseBranch: "release/2.0" })?.field).toBe("baseBranches");
    expect(policy.filter({ title: "WIP: tidy" })?.field).toBe("title");
    expect(policy.filter({ description: "please skip-review this" })?.field).toBe("description");
    // Filters are pull-request level, so a nested config cannot skip a whole PR.
    expect(policy.filter({ labels: ["docs-only"] })).toBeUndefined();
    expect(policy.filter({ labels: ["bug"] })).toBeUndefined();
  });

  it("ignores drafts unless the root config opts in", async () => {
    expect((await load({ ".opengreptile/config.json": {} })).reviewDrafts()).toBe(false);
    expect((await load({ ".opengreptile/config.json": { reviewDrafts: false } })).reviewDrafts()).toBe(false);
    expect((await load({ ".opengreptile/config.json": { reviewDrafts: true } })).reviewDrafts()).toBe(true);
    expect((await load({ ".opengreptile/config.json": {}, "src/.opengreptile/config.json": { reviewDrafts: true } })).reviewDrafts()).toBe(false);
  });

  it("TRIG-26 reads the triggerOnDrafts alias as the draft opt-in", async () => {
    expect((await load({ ".opengreptile/config.json": { triggerOnDrafts: true } })).reviewDrafts()).toBe(true);
    expect((await load({ ".opengreptile/config.json": { triggerOnDrafts: false } })).reviewDrafts()).toBe(false);
  });

  it("TRIG-26 prefers reviewDrafts over triggerOnDrafts in the same config", async () => {
    expect((await load({ ".opengreptile/config.json": { reviewDrafts: false, triggerOnDrafts: true } })).reviewDrafts()).toBe(false);
    expect((await load({ ".opengreptile/config.json": { reviewDrafts: true, triggerOnDrafts: false } })).reviewDrafts()).toBe(true);
  });

  it("TRIG-26 skips drafts when neither key is set", async () => {
    expect((await load({ ".opengreptile/config.json": { ignorePatterns: "src/**" } })).reviewDrafts()).toBe(false);
  });

  it("ignores a malformed filter block instead of failing the review", async () => {
    const policy = await load({ ".opengreptile/config.json": { filters: { labels: [42] } } });
    expect(policy.filter({ labels: ["42"] })).toBeUndefined();
  });

  it("ignores the retired legacy folder and single file entirely", async () => {
    const policy = await load({
      ".greptile/config.json": { ignorePatterns: "src/**", reviewDrafts: true },
      "greptile.json": { ignorePatterns: "src/**", reviewDrafts: true },
    });
    expect(policy.allowed("src/a.ts")).toBe(true);
    expect(policy.reviewDrafts()).toBe(false);
  });

  it("lets a directory's .opengreptile/ config win over the root single file", async () => {
    const policy = await load({
      ".opengreptile.json": { ignorePatterns: "src/**" },
      ".opengreptile/config.json": { ignorePatterns: "docs/**" },
    });
    expect(policy.allowed("src/a.ts")).toBe(true);
    expect(policy.allowed("docs/a.md")).toBe(false);
  });

  it("takes the root .opengreptile/ folder whole, so the root single file is dropped", async () => {
    const policy = await load({
      ".opengreptile.json": { ignorePatterns: "src/**", reviewDrafts: true },
      ".opengreptile/rules.md": { text: "Keep it simple." },
    });
    expect(policy.allowed("src/a.ts")).toBe(true);
    expect(policy.reviewDrafts()).toBe(false);
  });
});

describe("comment types and nitpick levels (P2-05)", () => {
  it("keeps every type and nitpick by default, and filters by the nearest config", async () => {
    const plain = await load({ ".opengreptile/config.json": {} });
    expect([...plain.commentTypes("src/a.ts")].sort()).toEqual(["logic", "style", "syntax"]);
    expect(plain.nitpickLimit("src/a.ts")).toBe(Number.POSITIVE_INFINITY);

    const configured = await load({
      ".opengreptile/config.json": { commentTypes: ["logic", "syntax"], nitpickLevel: "low" },
      "src/.opengreptile/config.json": { commentTypes: ["logic"], nitpickLevel: "off" },
    });
    expect([...configured.commentTypes("src/a.ts")]).toEqual(["logic"]);
    expect(configured.nitpickLimit("src/a.ts")).toBe(0);
    // A file outside the nested config keeps the root setting.
    expect([...configured.commentTypes("docs/a.md")].sort()).toEqual(["logic", "syntax"]);
    expect(configured.nitpickLimit("docs/a.md")).toBe(1);
  });

  it("maps the nitpick level to a cap and ignores a malformed value", async () => {
    expect((await load({ ".opengreptile/config.json": { nitpickLevel: "off" } })).nitpickLimit("a.ts")).toBe(0);
    expect((await load({ ".opengreptile/config.json": { nitpickLevel: "high" } })).nitpickLimit("a.ts")).toBe(Number.POSITIVE_INFINITY);
    const malformed = await load({ ".opengreptile/config.json": { nitpickLevel: "sometimes", commentTypes: [] } });
    expect(malformed.nitpickLimit("a.ts")).toBe(Number.POSITIVE_INFINITY);
    expect([...malformed.commentTypes("a.ts")]).toHaveLength(3);
  });
});

describe("rule severity filters findings (P2-06)", () => {
  it("raises the minimum severity for the paths a rule covers", async () => {
    const policy = await load({
      ".opengreptile/config.json": {
        rules: [
          { id: "money", rule: "Never use floating point for money.", scope: ["src/**"], severity: "high" },
          { id: "docs", rule: "Document exports.", scope: ["docs/**"], severity: "low" },
          { rule: "No severity, so no filtering.", scope: ["src/**"] },
        ],
      },
    });
    // `high` maps to P1 through severity.ts, so P2 findings in src/ are filtered.
    expect(policy.minimumSeverity("src/a.ts")).toBe("P1");
    // `low` maps to P2, which is the default and changes nothing.
    expect(policy.minimumSeverity("docs/a.md")).toBe("P2");
    expect(policy.minimumSeverity("lib/a.ts")).toBe("P2");
  });

  it("respects disabled rules and a nested override", async () => {
    const disabled = await load({
      ".opengreptile/config.json": { rules: [{ id: "money", rule: "No floats.", scope: ["**"], severity: "high" }] },
      "src/.opengreptile/config.json": { disabledRules: ["money"] },
    });
    expect(disabled.minimumSeverity("src/a.ts")).toBe("P2");
    expect(disabled.minimumSeverity("lib/a.ts")).toBe("P1");

    const nested = await load({
      ".opengreptile/config.json": { rules: [{ id: "money", rule: "No floats.", scope: ["**"], severity: "high" }] },
      "src/.opengreptile/config.json": { rules: [{ id: "money", rule: "No floats, relaxed here.", scope: ["**"], severity: "low" }] },
    });
    expect(nested.minimumSeverity("src/a.ts")).toBe("P2");
    expect(nested.minimumSeverity("lib/a.ts")).toBe("P1");

    // Strictness and a rule severity combine to the strictest of the two.
    const strict = await load({
      ".opengreptile/config.json": { strictness: 3, rules: [{ rule: "No floats.", scope: ["src/**"], severity: "high" }] },
    });
    expect(strict.minimumSeverity("src/a.ts")).toBe("P0");
  });
});
