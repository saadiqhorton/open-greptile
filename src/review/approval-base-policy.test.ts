import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Repository } from "./git.ts";
import { ReviewPolicy } from "./policy.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function scratchRepository() {
  const directory = mkdtempSync(join(tmpdir(), "appr-12-"));
  directories.push(directory);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
      cwd: directory,
      encoding: "utf8",
    }).trim();
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  };
  const commit = (message: string) => {
    git("add", ".");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  return { directory, write, commit };
}

describe("APPR-12 autoApprove policy read from the base branch", () => {
  it("APPR-12 reads autoApprove from the base commit and ignores a head edit that enables it", async () => {
    const repo = scratchRepository();
    repo.write("src/app.ts", "export const total = 1;\n");
    const base = repo.commit("base");
    repo.write(".opengreptile/config.json", JSON.stringify({ autoApprove: { enabled: true } }));
    const head = repo.commit("head enables auto-approve");
    const repository = new Repository(repo.directory, new AbortController().signal);

    const fromBase = new ReviewPolicy();
    await fromBase.load(repository, await repository.tree(base));
    expect(fromBase.autoApprove(["src/app.ts"]).enabled).toBe(false);

    const fromHead = new ReviewPolicy();
    await fromHead.load(repository, await repository.tree(head));
    expect(fromHead.autoApprove(["src/app.ts"]).enabled).toBe(true);
  });
});
