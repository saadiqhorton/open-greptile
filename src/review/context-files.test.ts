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
