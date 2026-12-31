import { describe, expect, it } from "vitest";
import { ReviewPolicy } from "./policy.ts";
import { changedPathsFromDiff, defaultSamples, policyPreview } from "./preview.ts";
import type { Repository } from "./git.ts";

async function policy(configs: Record<string, object>) {
  const instance = new ReviewPolicy();
  const tree = new Map(Object.keys(configs).map((path) => [path, { path, oid: "x", size: 200 }]));
  const repository = { blob: async (entry: { path: string }) => JSON.stringify(configs[entry.path]) } as unknown as Repository;
  await instance.load(repository, tree);
  return instance;
}

const diff = `diff --git a/src/orders/reconcile.ts b/src/orders/reconcile.ts
--- a/src/orders/reconcile.ts
+++ b/src/orders/reconcile.ts
@@ -1 +1 @@
-const a = 1;
+const a = 2;
diff --git a/docs/readme.md b/docs/readme.md
--- a/docs/readme.md
+++ b/docs/readme.md
@@ -1 +1 @@
-Notes.
+More notes.
`;

describe("rule tester (P2-06)", () => {
  it("reads the changed paths from a unified diff", () => {
    expect(changedPathsFromDiff(diff)).toEqual(["src/orders/reconcile.ts", "docs/readme.md"]);
    expect(changedPathsFromDiff("not a diff")).toEqual([]);
    const many = Array.from({ length: 30 }, (_, index) => `diff --git a/f${index}.ts b/f${index}.ts`).join("\n");
    expect(changedPathsFromDiff(many, 5)).toHaveLength(5);
  });

  it("shows the rules, the minimum severity and what would be posted", async () => {
    const preview = policyPreview(await policy({
      ".opengreptile/config.json": {
        commentTypes: ["logic"],
        nitpickLevel: "off",
        rules: [{ id: "money", rule: "Never use floating point for money.", scope: ["src/**"], severity: "high" }],
      },
    }), diff);

    expect(preview.files).toEqual(["src/orders/reconcile.ts", "docs/readme.md"]);
    expect(preview.minimumSeverity).toEqual({ "src/orders/reconcile.ts": "P1", "docs/readme.md": "P2" });
    expect(preview.commentTypes).toEqual(["logic"]);
    expect(preview.nitpickLimit).toBe(0);
    expect(preview.rules).toEqual([
      expect.objectContaining({ path: ".opengreptile/config.json", content: "[high] Never use floating point for money.", appliesTo: ["src/orders/reconcile.ts"] }),
    ]);

    // P2 in src/ is below the rule's severity; the same P2 in docs/ is fine.
    const verdict = (severity: string, category: string) =>
      preview.samples.find((sample) => sample.severity === severity && sample.category === category && !sample.nitpick)!;
    expect(verdict("P2", "logic")).toMatchObject({ posted: false, reason: "below the minimum severity P1 for src/orders/reconcile.ts" });
    expect(verdict("P1", "logic")).toMatchObject({ posted: true });
    expect(verdict("P1", "logic").comment).toContain("**P1 · Sample finding**");
    // The disabled comment type never reaches the posted list.
    expect(verdict("P0", "style")).toMatchObject({ posted: false, reason: "style comments are turned off" });
    // The nitpick level is spent before any nitpick can be posted.
    expect(preview.samples.find((sample) => sample.nitpick)).toMatchObject({ posted: false, reason: "nitpicks are turned off" });
  });

  it("keeps every type and nitpick when nothing is configured", async () => {
    const preview = policyPreview(await policy({ ".opengreptile/config.json": {} }), diff);
    expect(preview.minimumSeverity["src/a.ts"]).toBeUndefined();
    expect(preview.commentTypes.sort()).toEqual(["logic", "style", "syntax"]);
    expect(preview.nitpickLimit).toBe("unlimited");
    expect(preview.samples).toHaveLength(defaultSamples().length);
    expect(preview.samples.every((sample) => sample.posted)).toBe(true);
    expect(preview.rules).toEqual([]);
  });

  it("answers for an empty diff instead of failing", async () => {
    const preview = policyPreview(await policy({ ".opengreptile/config.json": { commentTypes: ["syntax"] } }), "");
    expect(preview.files).toEqual([]);
    expect(preview.commentTypes).toEqual(["syntax"]);
    expect(preview.samples.find((sample) => sample.category === "logic")).toMatchObject({ posted: false });
  });
});
