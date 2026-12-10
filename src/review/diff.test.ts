import { describe, expect, it } from "vitest";
import { buildReviewDiff, diffStats, MAX_DIFF_CHARS, MAX_DIFF_FILES } from "./diff.ts";
import type { Patch } from "./git.ts";

function patch(path: string, text: string, status = "M", basePath = path): Patch {
  return { file: { path, basePath, status }, text, right: new Map(), left: new Map() };
}

const hunk = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,4 @@",
  " const total = 1;",
  "-const label = 'old';",
  "+const label = 'new';",
  "+const note = 'added';",
  " export { total, label };",
].join("\n");

describe("review diff", () => {
  it("persists the per-file status, counts and unified patch", () => {
    const result = buildReviewDiff([
      patch("src/a.ts", hunk),
      patch("src/added.ts", "", "A"),
      patch("src/renamed.ts", "", "R", "src/old.ts"),
    ]);
    expect(result.skipped).toBe(0);
    expect(result.files).toMatchObject([
      { path: "src/a.ts", status: "M", additions: 2, deletions: 1, patch: hunk },
      { path: "src/added.ts", status: "A" },
      { path: "src/renamed.ts", basePath: "src/old.ts", status: "R" },
    ]);
    // A path that did not change shape keeps no basePath.
    expect(result.files[0]).not.toHaveProperty("basePath");
  });

  it("counts hunk lines only, so the file header is not an addition or a deletion", () => {
    expect(diffStats(hunk)).toEqual({ additions: 2, deletions: 1 });
    expect(diffStats("")).toEqual({ additions: 0, deletions: 0 });
    // A removed line that starts with `--` is still one deletion, not a header.
    expect(diffStats("@@ -1,1 +1,1 @@\n--- a comment\n+// a comment\n")).toEqual({ additions: 1, deletions: 1 });
  });

  it("caps the number of files and counts the rest as skipped", () => {
    const patches = Array.from({ length: MAX_DIFF_FILES + 5 }, (_, index) => patch(`src/file-${index}.ts`, hunk));
    const result = buildReviewDiff(patches, 2);
    expect(result.files).toHaveLength(MAX_DIFF_FILES);
    expect(result.skipped).toBe(7);
    expect(result.files.at(-1)?.path).toBe(`src/file-${MAX_DIFF_FILES - 1}.ts`);
  });

  it("caps the total patch size and counts the rest as skipped", () => {
    const tooLarge = "x".repeat(MAX_DIFF_CHARS + 1);
    const result = buildReviewDiff([
      patch("src/small.ts", hunk),
      patch("src/too-large.ts", tooLarge),
      patch("src/after.ts", hunk),
    ]);
    // The oversized file is left out, and the files that still fit are kept.
    expect(result.files.map((file) => file.path)).toEqual(["src/small.ts", "src/after.ts"]);
    expect(result.skipped).toBe(1);
  });

  it("never persists a secret-looking path, whichever side it is on", () => {
    const result = buildReviewDiff([
      patch(".env.local", hunk),
      patch("config/service-account.json", hunk),
      patch("src/credentials.ts", hunk),
      patch("deploy/id_rsa", hunk),
      patch("src/moved.ts", hunk, "R", "infra/secrets.yaml"),
      patch("src/kept.ts", hunk),
    ]);
    expect(result.files.map((file) => file.path)).toEqual(["src/kept.ts"]);
    expect(result.skipped).toBe(5);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_TOKEN");
  });
});
