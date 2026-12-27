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

async function rulesByPath(files: Record<string, string>, changedPaths: string[]) {
  const { tree, repository } = fixture(files);
  const rules = await rulesFor(repository, tree, changedPaths);
  return Object.fromEntries(rules.map((rule) => [rule.path, { appliesTo: rule.appliesTo.sort(), content: rule.content }]));
}

describe("AGENTS.md rules import (CLI-3)", () => {
  it("imports every AGENTS.md and scopes nested ones to their directory", async () => {
    const rules = await rulesByPath(
      {
        "AGENTS.md": "Root agents rule\n",
        "lib/AGENTS.md": "Library agents rule\n",
        "lib/rates.ts": "export {};\n",
        "billing.ts": "export {};\n",
      },
      ["lib/rates.ts", "billing.ts"],
    );
    expect(rules).toEqual({
      "AGENTS.md": { appliesTo: ["billing.ts", "lib/rates.ts"], content: "Root agents rule\n" },
      "lib/AGENTS.md": { appliesTo: ["lib/rates.ts"], content: "Library agents rule\n" },
    });
  });
});

describe("CLAUDE.md and .claude/rules rules import (CLI-4)", () => {
  it("imports CLAUDE.md and .claude/rules/**/*.md, scoping each to the directory that holds it", async () => {
    const rules = await rulesByPath(
      {
        "CLAUDE.md": "Root claude rule\n",
        ".claude/rules/style/naming.md": "Naming rule\n",
        "pkg/CLAUDE.md": "Package claude rule\n",
        "pkg/.claude/rules/api.md": "Package api rule\n",
        "pkg/api/handler.ts": "export {};\n",
        "src/index.ts": "export {};\n",
        ".claude/rules/notes.txt": "Not a markdown rule\n",
      },
      ["pkg/api/handler.ts", "src/index.ts"],
    );
    expect(rules).toEqual({
      "CLAUDE.md": { appliesTo: ["pkg/api/handler.ts", "src/index.ts"], content: "Root claude rule\n" },
      ".claude/rules/style/naming.md": {
        appliesTo: ["pkg/api/handler.ts", "src/index.ts"],
        content: "Naming rule\n",
      },
      "pkg/CLAUDE.md": { appliesTo: ["pkg/api/handler.ts"], content: "Package claude rule\n" },
      "pkg/.claude/rules/api.md": { appliesTo: ["pkg/api/handler.ts"], content: "Package api rule\n" },
    });
  });
});

describe("Cursor rules import (CLI-5)", () => {
  it("imports .cursorrules and .cursor/rules/**/*.mdc, scoping nested rules to their directory", async () => {
    const rules = await rulesByPath(
      {
        ".cursorrules": "Root cursor rule\n",
        ".cursor/rules/ts/strict.mdc": "Strict typing rule\n",
        "web/.cursor/rules/react.mdc": "React rule\n",
        "web/app.tsx": "export {};\n",
        "src/a.ts": "export {};\n",
        ".cursor/rules/readme.md": "Not an mdc rule\n",
      },
      ["web/app.tsx", "src/a.ts"],
    );
    expect(rules).toEqual({
      ".cursorrules": { appliesTo: ["src/a.ts", "web/app.tsx"], content: "Root cursor rule\n" },
      ".cursor/rules/ts/strict.mdc": { appliesTo: ["src/a.ts", "web/app.tsx"], content: "Strict typing rule\n" },
      "web/.cursor/rules/react.mdc": { appliesTo: ["web/app.tsx"], content: "React rule\n" },
    });
  });
});

describe("agent rules size cap", () => {
  it("skips an agent rule file over the size cap and keeps the rules that fit", async () => {
    const rules = await rulesByPath(
      {
        "AGENTS.md": "x".repeat(11 * 1024),
        "CLAUDE.md": "Small claude rule\n",
        "src/a.ts": "export {};\n",
      },
      ["src/a.ts"],
    );
    expect(Object.keys(rules)).toEqual(["CLAUDE.md"]);
  });
});
