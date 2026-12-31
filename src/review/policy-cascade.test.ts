import { describe, expect, it } from "vitest";
import { ReviewPolicy } from "./policy.ts";
import { rulesFor } from "./context.ts";
import { defaultSummarySettings } from "./summary.ts";
import type { BlobEntry, Repository } from "./git.ts";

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

async function loadPolicy(files: Record<string, string>) {
  const { tree, repository } = fixture(files);
  const policy = new ReviewPolicy();
  await policy.load(repository, tree);
  return { policy, tree, repository };
}

describe("child config cascades into the parent (CFG-12)", () => {
  it("keeps the parent's other summary sub-fields when a child sets one sub-field", async () => {
    const { policy } = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({ summary: { text: { enabled: false }, badge: true } }),
      "pkg/.opengreptile/config.json": JSON.stringify({ summary: { text: { collapsed: true } } }),
    });
    const sections = policy.summary(["pkg/api/handler.ts"]).sections;
    expect(sections.text).toEqual({ enabled: false, collapsed: true });
    expect(sections.findings).toEqual(defaultSummarySettings().sections.findings);
  });
});

describe("parent and child config.json both apply (CFG-13)", () => {
  it("applies the root and the nested config rules to a file under the child directory", async () => {
    const { policy } = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({ rules: [{ id: "root-rule", rule: "Root rule applies" }] }),
      "pkg/.opengreptile/config.json": JSON.stringify({ rules: [{ id: "child-rule", rule: "Child rule applies" }] }),
    });
    const rules = policy.rules(["pkg/api/handler.ts"]);
    expect(rules.map((rule) => rule.content).sort()).toEqual(["Child rule applies", "Root rule applies"]);
    expect(rules.every((rule) => rule.appliesTo.includes("pkg/api/handler.ts"))).toBe(true);
  });

  it("accumulates rules.md from the root and the child directory", async () => {
    const { tree, repository } = fixture({
      ".opengreptile/rules.md": "Root markdown rule",
      "pkg/.opengreptile/rules.md": "Child markdown rule",
    });
    const rules = await rulesFor(repository, tree, ["pkg/api/handler.ts"]);
    expect(rules.map((rule) => rule.path).sort()).toEqual([".opengreptile/rules.md", "pkg/.opengreptile/rules.md"]);
    expect(rules.map((rule) => rule.content).sort()).toEqual(["Child markdown rule", "Root markdown rule"]);
  });

  it("accumulates files.json context entries from the root and the child directory", async () => {
    const { policy, tree, repository } = await (async () => {
      const files = {
        "docs/architecture.md": "Root architecture notes",
        "pkg/notes.md": "Child notes",
        ".opengreptile/files.json": JSON.stringify({ files: [{ path: "docs/architecture.md", description: "architecture" }] }),
        "pkg/.opengreptile/files.json": JSON.stringify({ files: [{ path: "notes.md", description: "child notes" }] }),
      };
      const built = fixture(files);
      const loaded = new ReviewPolicy();
      await loaded.load(built.repository, built.tree);
      return { policy: loaded, ...built };
    })();
    const context = await policy.contextFiles(repository, tree, ["pkg/api/handler.ts"]);
    expect(context.map((file) => file.title).sort()).toEqual([
      "docs/architecture.md — architecture",
      "pkg/notes.md — child notes",
    ]);
    expect(context.map((file) => file.content).sort()).toEqual(["Child notes", "Root architecture notes"]);
  });
});

describe("invalid .opengreptile.json is ignored (CFG-16)", () => {
  it("ignores settings in a file with a trailing comma and reviews with defaults", async () => {
    const { policy, tree, repository } = await (async () => {
      const files = {
        ".opengreptile.json": '{"summary": {"target": "description"}, "rules": [{"rule": "Should not apply"}],}',
        "src/index.ts": "export const value = 1;",
      };
      const built = fixture(files);
      const loaded = new ReviewPolicy();
      await loaded.load(built.repository, built.tree);
      return { policy: loaded, ...built };
    })();
    expect(policy.summary(["src/index.ts"])).toEqual(defaultSummarySettings());
    expect(policy.rules(["src/index.ts"])).toEqual([]);
    expect(policy.minimumSeverity("src/index.ts")).toBe("P2");
    expect(policy.allowed("src/index.ts")).toBe(true);
    expect(await policy.contextFiles(repository, tree, ["src/index.ts"])).toEqual([]);
  });
});

describe("rules.md and config.json rules both reach review input (RULE-12)", () => {
  it("passes both the rules.md file and the config.json rule for the same changed file", async () => {
    const files = {
      ".opengreptile/rules.md": "Markdown rule for the repository",
      ".opengreptile/config.json": JSON.stringify({ rules: [{ id: "json-rule", rule: "JSON rule for the repository" }] }),
      "src/index.ts": "export const value = 1;",
    };
    const { policy, tree, repository } = await (async () => {
      const built = fixture(files);
      const loaded = new ReviewPolicy();
      await loaded.load(built.repository, built.tree);
      return { policy: loaded, ...built };
    })();
    const markdown = await rulesFor(repository, tree, ["src/index.ts"]);
    const json = policy.rules(["src/index.ts"]);
    expect(markdown).toEqual([
      { path: ".opengreptile/rules.md", appliesTo: ["src/index.ts"], content: "Markdown rule for the repository" },
    ]);
    expect(json.map((rule) => rule.content)).toEqual(["JSON rule for the repository"]);
  });
});

describe("the .opengreptile/ folder wins over .opengreptile.json in one directory (CFG-7)", () => {
  it("uses the folder's summary target and ignores the single file's rules", async () => {
    const { policy } = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({ summary: { target: "review" } }),
      ".opengreptile.json": JSON.stringify({ summary: { target: "description" }, rules: [{ rule: "Single-file rule" }] }),
    });
    expect(policy.summary(["src/index.ts"]).target).toBe("review");
    expect(policy.rules(["src/index.ts"])).toEqual([]);
  });
});
