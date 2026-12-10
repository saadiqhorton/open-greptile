import type { ReviewDiff } from "../review/index.ts";
import type { StoredReview } from "./types.ts";

const noDiff: ReviewDiff = { files: [], skipped: 0 };

/**
 * The diff a completed review persisted. It lives in the worker's own SQLite
 * store and is read by `GET /api/reviews/:id/files`; Convex only ever receives
 * job metadata. A review stored before diffs were persisted returns an empty
 * diff, which the viewer explains instead of showing a broken tree.
 */
export function reviewFiles(review: Pick<StoredReview, "diff">): ReviewDiff {
  const diff = review.diff;
  if (!diff || !Array.isArray(diff.files)) return noDiff;
  return { files: diff.files, skipped: diff.skipped ?? 0 };
}
