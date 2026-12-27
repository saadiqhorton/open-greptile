import { describe, expect, it } from "vitest";
import { rulesFor } from "./context.ts";
import type { BlobEntry, Repository } from "./git.ts";

// A repository fixture from raw file contents, read through the real rules loader's blob path.
function fixture(files: Record<string, string>) {
  const tree = new Map<string, BlobEntry>(
    Object.entries(files).map(([path, text]) => [path, { path, oid: path, size: Buffer.byteLength(text) } as BlobEntry]),
  );
  const repository = {
    blob: async (entry: { path: string }) => files[entry.path],
  } as unknown as Repository;
  return { tree, repository };
}

describe("rules.md context (RULE-11)", () => {
  it("RULE-11 .opengreptile/rules.md is passed verbatim for every changed path in its directory tree, alongside AGENTS.md and CLAUDE.md", async () => {
    const markdown = "# Team rules\n\n- Prefer `const`\n- Keep {{handlers}} small\n<!-- note -->";
    const { tree, repository } = fixture({
      ".opengreptile/rules.md": markdown,
      "lib/.opengreptile/rules.md": "Lib only: keep handlers small.",
      "AGENTS.md": "Agents guide",
      "CLAUDE.md": "Claude guide",
    });
    const rules = await rulesFor(repository, tree, ["lib/api/x.ts", "other/y.ts"]);
    const byPath = Object.fromEntries(rules.map((rule) => [rule.path, { appliesTo: [...rule.appliesTo].sort(), content: rule.content }]));
    expect(byPath[".opengreptile/rules.md"]).toEqual({ appliesTo: ["lib/api/x.ts", "other/y.ts"], content: markdown });
    expect(byPath["lib/.opengreptile/rules.md"]).toEqual({ appliesTo: ["lib/api/x.ts"], content: "Lib only: keep handlers small." });
    expect(byPath["AGENTS.md"]).toEqual({ appliesTo: ["lib/api/x.ts", "other/y.ts"], content: "Agents guide" });
    expect(byPath["CLAUDE.md"]).toEqual({ appliesTo: ["lib/api/x.ts", "other/y.ts"], content: "Claude guide" });
  });
});
