import { severityRank } from "../review/severity.ts";
import type { StoredReview } from "./types.ts";

/**
 * A shields-style badge for a published review (P1-10).
 *
 * It is deliberately built from the verdict, the finding count and the highest
 * P-level only. No path, title, body or source text can reach the SVG, so the
 * endpoint is safe to serve to GitHub's image proxy without authentication.
 */
/**
 * The review job for a PR, not a follow-up comment job. Comment jobs complete
 * without saving a review, so picking the newest match could turn the badge into
 * a 404 after a collaborator asks a follow-up question.
 */
export function reviewJobFor<T extends { owner: string; repo: string; number: number; status: string; commentId?: number }>(
  jobs: T[],
  owner: string,
  repo: string,
  number: number,
) {
  return jobs.find((job) =>
    job.owner.toLowerCase() === owner.toLowerCase() &&
    job.repo.toLowerCase() === repo.toLowerCase() &&
    job.number === number &&
    job.status === "completed" &&
    job.commentId === undefined);
}

export interface BadgeFacts {
  verdict: "clean" | "findings" | "incomplete";
  findings: number;
  highest?: "P0" | "P1" | "P2";
}

const colours: Record<BadgeFacts["verdict"], string> = {
  clean: "#2ea44f",
  findings: "#cf222e",
  incomplete: "#bf8700",
};

export function badgeFacts(review: Pick<StoredReview, "verdict" | "findings" | "outsideDiff">): BadgeFacts {
  const all = [...review.findings, ...review.outsideDiff];
  const highest = [...all].sort((a, b) => severityRank[a.severity] - severityRank[b.severity])[0]?.severity;
  return { verdict: review.verdict, findings: all.length, highest };
}

export function badgeMessage(facts: BadgeFacts) {
  if (facts.verdict === "clean") return "clean";
  if (facts.verdict === "incomplete") return "incomplete";
  const count = `${facts.findings} finding${facts.findings === 1 ? "" : "s"}`;
  return facts.highest ? `${facts.highest} · ${count}` : count;
}

function escapeXml(text: string) {
  return text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);
}

/** The width estimate matches the usual shields look closely enough to stay stable. */
function textWidth(text: string) {
  return Math.ceil(text.length * 6.4) + 20;
}

export function renderBadge(facts: BadgeFacts) {
  const left = "opengreptile";
  const right = badgeMessage(facts);
  const leftWidth = textWidth(left);
  const rightWidth = textWidth(right);
  const width = leftWidth + rightWidth;
  const label = `OpenGreptile: ${right}`;
  const rightCentre = leftWidth + rightWidth / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20" role="img" aria-label="${escapeXml(label)}">
<title>${escapeXml(label)}</title>
<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>
<clipPath id="r"><rect width="${width}" height="20" rx="3" fill="#fff"/></clipPath>
<g clip-path="url(#r)">
<rect width="${leftWidth}" height="20" fill="#555"/>
<rect x="${leftWidth}" width="${rightWidth}" height="20" fill="${colours[facts.verdict]}"/>
<rect width="${width}" height="20" fill="url(#s)"/>
</g>
<g fill="#fff" text-anchor="middle" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11">
<text x="${leftWidth / 2}" y="15" fill="#010101" fill-opacity=".3">${escapeXml(left)}</text>
<text x="${leftWidth / 2}" y="14">${escapeXml(left)}</text>
<text x="${rightCentre}" y="15" fill="#010101" fill-opacity=".3">${escapeXml(right)}</text>
<text x="${rightCentre}" y="14">${escapeXml(right)}</text>
</g>
</svg>`;
}

export interface BadgeResponse {
  body: string;
  etag: string;
}

/** Small TTL cache so repeated GitHub image fetches do not re-read the store. */
export class BadgeCache {
  private readonly entries = new Map<string, { expiresAt: number; value: BadgeResponse }>();
  private readonly ttlMs: number;

  constructor(ttlMs = 60_000) {
    this.ttlMs = ttlMs;
  }

  get(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: BadgeResponse) {
    this.entries.set(key, { expiresAt: Date.now() + this.ttlMs, value });
    if (this.entries.size > 500) this.entries.delete(this.entries.keys().next().value!);
  }
}
