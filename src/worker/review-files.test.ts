import { describe, expect, it } from "vitest";
import { reviewFiles } from "./review-files.ts";

const hunk = "@@ -0,0 +1,1 @@\n+const a = 1;";

describe("review files response", () => {
  it("serves the diff a completed review persisted", () => {
    const diff = { files: [{ path: "src/a.ts", status: "M", additions: 1, deletions: 0, patch: "@@ -0,0 +1,1 @@\n+const a = 1;" }], skipped: 2 };
    expect(reviewFiles({ diff })).toEqual(diff);
  });

  it("returns an empty diff for a review stored before diffs were persisted", () => {
    expect(reviewFiles({})).toEqual({ files: [], skipped: 0 });
  });

  it("tolerates a stored diff without a skipped count", () => {
    const files = [{ path: "src/a.ts", status: "A", additions: 1, deletions: 0, patch: hunk }];
    expect(reviewFiles({ diff: { files } as never })).toEqual({ files, skipped: 0 });
  });
});
