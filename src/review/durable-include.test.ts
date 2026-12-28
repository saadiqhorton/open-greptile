import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sourceAllowed } from "./context.ts";
import { collectDurableChanges } from "./durable-tools.ts";
import { Repository, type ChangedFile } from "./git.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** Git repository whose base commit holds `.env` and `src/a.ts`, and whose head edits both. */
function changedRepository() {
  const directory = mkdtempSync(join(tmpdir(), "durable-include-"));
  directories.push(directory);
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args,
  ], { cwd: directory, encoding: "utf8" }).trim();
  git("init", "--quiet");
  mkdirSync(join(directory, "src"), { recursive: true });
  writeFileSync(join(directory, ".env"), "TOKEN=old\n");
  writeFileSync(join(directory, "src/a.ts"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(directory, ".env"), "TOKEN=new\n");
  writeFileSync(join(directory, "src/a.ts"), "export const a = 2;\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "head");
  const head = git("rev-parse", "HEAD");
  const changes: ChangedFile[] = [
    { path: ".env", basePath: ".env", status: "M" },
    { path: "src/a.ts", basePath: "src/a.ts", status: "M" },
  ];
  return { directory, base, head, changes };
}

describe("collectDurableChanges with the include-aware reviewable path", () => {
  it("treats an included .env as inspectable and keeps src/a.ts changed", async () => {
    const { directory, base, head, changes } = changedRepository();
    const repository = new Repository(directory);
    const [baseTree, headTree] = [await repository.tree(base), await repository.tree(head)];
    // Same shape as runReview's reviewablePath with include: ['.env'], and investigateChanges' allowed (policy omitted).
    const include = new Set([".env"]);
    const reviewablePath = (path: string) => include.has(path) || sourceAllowed(path);
    const result = await collectDurableChanges({ repository, base, head, changes, baseTree, headTree, allowed: reviewablePath });

    expect(result.inventory).toContainEqual(expect.objectContaining({ path: ".env", kind: "changed" }));
    expect(result.inventory).toContainEqual(expect.objectContaining({ path: "src/a.ts", kind: "changed" }));
    expect([...result.changed.keys()].sort()).toEqual([".env", "src/a.ts"]);
    expect(result.blocked.size).toBe(0);
  });

  it("keeps a changed .env excluded when no include is given", async () => {
    const { directory, base, head, changes } = changedRepository();
    const repository = new Repository(directory);
    const [baseTree, headTree] = [await repository.tree(base), await repository.tree(head)];
    const result = await collectDurableChanges({ repository, base, head, changes, baseTree, headTree, allowed: sourceAllowed });

    expect(result.inventory).toContainEqual({ path: ".env", kind: "unresolved", reason: "source path restrictions" });
    expect(result.inventory).toContainEqual(expect.objectContaining({ path: "src/a.ts", kind: "changed" }));
    expect([...result.changed.keys()]).toEqual(["src/a.ts"]);
    expect(result.blocked.has(".env")).toBe(true);
  });
});
