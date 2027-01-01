import type { SecurityOverviewFinding } from "../worker/analytics-types.ts";

/** The dashboard's review view for the review a security finding was last shown in: `?review=<id>&tab=review`. */
export function reviewLink(reviewId: string): string {
  return `?review=${encodeURIComponent(reviewId)}&tab=review`;
}

/** The finding the detail panel shows: the selected one when it is still listed, otherwise the first (most severe). */
export function shownFinding(findings: SecurityOverviewFinding[], selectedId: string | undefined): SecurityOverviewFinding | undefined {
  return findings.find((finding) => finding.id === selectedId) ?? findings[0];
}
