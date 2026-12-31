import type { Patch } from "./git.ts";
import { sourceAllowed } from "./context.ts";

/**
 * The reviewed diff is the artefact the dashboard puts on screen (P1-01). It is
 * persisted by the worker next to the review, never sent to Convex, and served
 * only by `GET /api/reviews/:id/files`. The caps keep one review's store row and
 * its response bounded even when a pull request touches a very large tree.
 */
export const MAX_DIFF_FILES = 60;
export const MAX_DIFF_CHARS = 400 * 1024;

export interface ReviewDiffFile {
  /** Path after the change, which is what a finding cites. */
  path: string;
  /** Path before the change; only present when the file was renamed or copied. */
  basePath?: string;
  /** Single-letter git status: `A`, `M`, `D`, `R` or `C`. */
  status: string;
  additions: number;
  deletions: number;
  /** The unified patch, exactly as git produced it, with its hunk headers. */
  patch: string;
}

export interface ReviewDiff {
  files: ReviewDiffFile[];
  /** Changed files the review did not persist, because of the review or viewer limits. */
  skipped: number;
}

/** Added and removed lines of a unified patch. Hunk bodies only, so file headers do not count. */
export function diffStats(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

/**
 * Turns the patches the review engine already read into what the viewer needs:
 * per-file status and counts, the patch, and how many changed files were left
 * out. The secret-path filter applies here as well, so a patch for a
 * credential file can never be persisted even if a caller passes one.
 */
export function buildReviewDiff(patches: Patch[], skipped = 0, allowed = sourceAllowed): ReviewDiff {
  const files: ReviewDiffFile[] = [];
  let chars = 0;
  let omitted = skipped;
  for (const patch of patches) {
    const file = patch.file;
    if (!allowed(file.path) || !allowed(file.basePath)) {
      omitted++;
      continue;
    }
    if (files.length >= MAX_DIFF_FILES || chars + patch.text.length > MAX_DIFF_CHARS) {
      omitted++;
      continue;
    }
    const basePath = file.basePath !== file.path ? file.basePath : undefined;
    files.push({
      path: file.path,
      ...(basePath ? { basePath } : {}),
      status: file.status,
      ...diffStats(patch.text),
      patch: patch.text,
    });
    chars += patch.text.length;
  }
  return { files, skipped: omitted };
}
