import { describe, expect, it } from "vitest";
import { ReviewPolicy } from "./policy.ts";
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

describe("scoped customContext items (RULE-9, CTX-10, CTX-11, CFG-24, CFG-25)", () => {
  it("RULE-9 an empty or absent scope applies to every file, scope limits rules and context files, and instructions are never scoped", async () => {
    const { policy, tree, repository } = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({
        instructions: "Instructions apply everywhere",
        rules: [
          { id: "all", rule: "Every file rule", scope: [] },
          { id: "ts", rule: "TypeScript rule", scope: ["**/*.ts"] },
        ],
      }),
      ".opengreptile/files.json": JSON.stringify({
        files: [{ path: "docs/style.md", scope: ["src/**"] }, { path: "docs/all.md" }],
      }),
      "docs/style.md": "Style guide",
      "docs/all.md": "All files",
    });
    expect(policy.rules(["lib/b.md"]).map((rule) => rule.content).sort())
      .toEqual(["Every file rule", "Instructions apply everywhere"]);
    expect(policy.rules(["src/a.ts"]).map((rule) => rule.content)).toContain("TypeScript rule");
    expect((await policy.contextFiles(repository, tree, ["src/a.ts"])).map((file) => file.title).sort())
      .toEqual(["docs/all.md", "docs/style.md"]);
    expect((await policy.contextFiles(repository, tree, ["lib/b.md"])).map((file) => file.title))
      .toEqual(["docs/all.md"]);
  });

  it("CTX-10 a scope written as a comma-separated string is invalid, while a glob array applies", async () => {
    const invalid = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({ rules: [{ id: "s", rule: "String scope", scope: "src/**,lib/**" }] }),
    });
    expect(invalid.policy.rules(["src/a.ts"])).toEqual([]);

    const valid = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({ rules: [{ id: "s", rule: "Array scope", scope: ["src/**", "lib/**"] }] }),
    });
    expect(valid.policy.rules(["lib/a.ts"]).map((rule) => rule.content)).toEqual(["Array scope"]);
  });

  it("CTX-11 files.json paths resolve from the directory holding .opengreptile/, and missing files are skipped", async () => {
    const { policy, tree, repository } = await loadPolicy({
      "contract.md": "Root contract",
      "lib/contract.md": "Lib contract",
      "lib/.opengreptile/files.json": JSON.stringify({ files: [{ path: "contract.md" }, { path: "missing.md" }] }),
    });
    const files = await policy.contextFiles(repository, tree, ["lib/api/x.ts"]);
    expect(files).toEqual([{ title: "lib/contract.md", content: "Lib contract" }]);
  });

  it("CFG-24 files.json description is included in the context title sent to the reviewer", async () => {
    const { policy, tree, repository } = await loadPolicy({
      "docs/architecture.md": "Architecture",
      ".opengreptile/files.json": JSON.stringify({
        files: [{ path: "docs/architecture.md", description: "Service boundaries that reviews must respect" }],
      }),
    });
    expect(await policy.contextFiles(repository, tree, ["src/a.ts"])).toEqual([{
      title: "docs/architecture.md — Service boundaries that reviews must respect",
      content: "Architecture",
    }]);
  });

  it("CFG-25 files.json scope is relative to the .opengreptile/ folder, and an unscoped entry applies across the tree", async () => {
    const { policy, tree, repository } = await loadPolicy({
      "lib/contract.md": "Lib contract",
      "docs/all.md": "All docs",
      "lib/.opengreptile/files.json": JSON.stringify({ files: [{ path: "contract.md", scope: ["src/**"] }] }),
      ".opengreptile/files.json": JSON.stringify({ files: [{ path: "docs/all.md" }] }),
    });
    expect((await policy.contextFiles(repository, tree, ["lib/src/a.ts"])).map((file) => file.title).sort())
      .toEqual(["docs/all.md", "lib/contract.md"]);
    expect((await policy.contextFiles(repository, tree, ["lib/docs/b.md"])).map((file) => file.title))
      .toEqual(["docs/all.md"]);
    expect((await policy.contextFiles(repository, tree, ["other/deep/x.ts"])).map((file) => file.title))
      .toEqual(["docs/all.md"]);
  });
});

describe("customContext rules, files and other context (RULE-8, RULE-18, CTX-8, CTX-9, CFG-25)", () => {
  it("RULE-8 customContext rules apply to every file without a scope and only to matching files with one", async () => {
    const { policy } = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({
        customContext: {
          rules: [{ rule: "Every file custom" }, { rule: "TypeScript custom", scope: ["**/*.ts"] }],
        },
      }),
    });
    expect(policy.rules(["lib/b.md"]).map((rule) => rule.content)).toEqual(["Every file custom"]);
    expect(policy.rules(["src/a.ts"]).map((rule) => rule.content).sort()).toEqual(["Every file custom", "TypeScript custom"]);
  });

  it("RULE-18 a customContext rule needs non-blank text of at most 102400 bytes, otherwise the config is rejected", async () => {
    const blank = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({ customContext: { rules: [{ rule: "   " }] } }),
    });
    expect(blank.policy.rules(["src/a.ts"])).toEqual([]);

    const oversized = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({ customContext: { rules: [{ rule: "a".repeat(102_401) }] } }),
    });
    expect(oversized.policy.rules(["src/a.ts"])).toEqual([]);

    const atLimit = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({ customContext: { rules: [{ rule: "a".repeat(102_400) }] } }),
    });
    expect(atLimit.policy.rules(["src/a.ts"]).map((rule) => rule.content)).toEqual(["a".repeat(102_400)]);
  });

  it("CTX-8 customContext files carry a description into the context title and honour their scope", async () => {
    const { policy, tree, repository } = await loadPolicy({
      "docs/api.md": "API doc",
      ".opengreptile/config.json": JSON.stringify({
        customContext: { files: [{ path: "docs/api.md", description: "API contract", scope: ["src/**"] }] },
      }),
    });
    expect(await policy.contextFiles(repository, tree, ["src/a.ts"])).toEqual([{
      title: "docs/api.md — API contract",
      content: "API doc",
    }]);
    expect(await policy.contextFiles(repository, tree, ["lib/b.ts"])).toEqual([]);
  });

  it("CFG-25 a customContext file scope in a nested config is relative to its .opengreptile/ folder", async () => {
    const { policy, tree, repository } = await loadPolicy({
      "lib/contract.md": "Lib contract",
      "lib/.opengreptile/config.json": JSON.stringify({
        customContext: { files: [{ path: "contract.md", scope: ["src/**"] }] },
      }),
    });
    expect((await policy.contextFiles(repository, tree, ["lib/src/a.ts"])).map((file) => file.title))
      .toEqual(["lib/contract.md"]);
    expect(await policy.contextFiles(repository, tree, ["lib/docs/b.md"])).toEqual([]);
  });

  it("CTX-9 customContext other entries reach the reviewer only for paths their scope matches", async () => {
    const { policy } = await loadPolicy({
      ".opengreptile/config.json": JSON.stringify({
        customContext: {
          other: [{ content: "Billing owns src/billing", scope: ["src/billing/**"] }, { content: "Global note" }],
        },
      }),
    });
    expect(policy.customContextItems(["src/billing/x.ts"]).map((item) => item.content).sort())
      .toEqual(["Billing owns src/billing", "Global note"]);
    expect(policy.customContextItems(["src/a.ts"]).map((item) => item.content)).toEqual(["Global note"]);
  });
});
