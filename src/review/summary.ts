import { severityRank, type Severity } from "./severity.ts";
import type { Finding, InlineFinding, ReviewResult } from "./types.ts";

/**
 * The review body published to GitHub (P1-06 to P1-10).
 *
 * Everything here is pure so the rendered body can be asserted without a live
 * Octokit client. `github.ts` owns the API calls and uses these functions.
 */

export type SummarySectionId = "text" | "findings" | "confidence" | "diagram";

export const summarySectionIds: SummarySectionId[] = ["text", "findings", "confidence", "diagram"];

export interface SummarySectionSettings {
  enabled: boolean;
  /** Collapsed by default. A section that is enabled but collapsed still renders. */
  collapsed: boolean;
}

export type SummaryTarget = "review" | "description" | "both";

export interface SummarySettings {
  sections: Record<SummarySectionId, SummarySectionSettings>;
  target: SummaryTarget;
  /** Embed the badge image in the summary when a public badge URL is configured. */
  badge: boolean;
}

export function defaultSummarySettings(): SummarySettings {
  return {
    sections: {
      text: { enabled: true, collapsed: false },
      findings: { enabled: true, collapsed: false },
      confidence: { enabled: true, collapsed: false },
      diagram: { enabled: true, collapsed: true },
    },
    target: "review",
    badge: false,
  };
}

export interface SummaryReview {
  summary: string;
  verdict: ReviewResult["verdict"];
  confidence: number;
  findings: InlineFinding[];
  outsideDiff: Finding[];
  filesReviewed: number;
  diagram?: string;
  unresolved?: Array<{ path: string; title: string; url: string }>;
  checks?: Array<{ name: string; status: string; conclusion: string | null; url: string }>;
}

export const descriptionStart = "<!-- open-greptile:summary:start -->";
export const descriptionEnd = "<!-- open-greptile:summary:end -->";

const verdictLabels: Record<SummaryReview["verdict"], string> = {
  clean: "No actionable findings",
  findings: "Review findings",
  incomplete: "Review incomplete",
};

/** Keeps untrusted text from mentioning a user or breaking out of a table cell. */
export function githubText(text: string) {
  return text.replace(/[\\`*_{}\[\]<>~|]/g, "\\$&").replaceAll("@", "@\u200b");
}

function details(title: string, body: string, collapsed: boolean) {
  return `<details${collapsed ? "" : " open"}>\n<summary>${title}</summary>\n\n${body}\n\n</details>`;
}

function fenceFor(text: string) {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(3, longest + 1));
}

/** A GitHub suggestion block replaces the anchored line(s) with the fenced text. */
export function suggestionMarkdown(suggestion: string) {
  const text = suggestion.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trimEnd();
  if (!text) return undefined;
  const fence = fenceFor(text);
  return `${fence}suggestion\n${text}\n${fence}`;
}

/**
 * `+` rows of the patch are the changed lines a suggestion may replace. A
 * context line inside a hunk is commentable but is not a changed line.
 */
export function isAddedLine(patch: string | undefined, line: number) {
  if (!patch) return false;
  let right = 0;
  for (const row of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hunk) {
      right = Number(hunk[1]);
      continue;
    }
    if (row.startsWith("+") && right === line) return true;
    if (row.startsWith(" ") || row.startsWith("+")) right++;
  }
  return false;
}

/**
 * A single-line suggestion on a changed RIGHT line becomes one-click fixable;
 * a multi-line suggestion, a deletion, or a line outside the diff stays text.
 */
export function renderFindingComment(finding: InlineFinding, patch?: string) {
  const header = `**${finding.severity} · ${githubText(finding.title)}**`;
  const parts = [header, githubText(finding.body)];
  if (finding.suggestion) {
    const singleLine = !/\r|\n/.test(finding.suggestion.trim());
    const block = finding.suggestionIsReplacement === true &&
      finding.side === "RIGHT" && singleLine && isAddedLine(patch, finding.line)
      ? suggestionMarkdown(finding.suggestion)
      : undefined;
    parts.push(block ?? `**Suggested fix**\n\n${githubText(finding.suggestion)}`);
  }
  return parts.join("\n\n");
}

const diagramStart = /^(?:sequenceDiagram|flowchart|graph)\b/;
const unsafeDiagram = /(?:%%\{|click\s|javascript:|<|`|\u0000)/i;
export const diagramRenderLimit = 4_000;

export type DiagramBlock = { kind: "mermaid"; source: string } | { kind: "text"; source: string } | undefined;

/**
 * GitHub renders Mermaid fences, but a directive, a click handler, HTML or a
 * fence break is not something to hand to a renderer. Oversized sources are
 * shown as text instead of being laid out.
 */
export function diagramBlock(source: string | undefined): DiagramBlock {
  const text = source?.trim();
  if (!text) return undefined;
  if (!diagramStart.test(text) || unsafeDiagram.test(text) || text.length > diagramRenderLimit) {
    return { kind: "text", source: text.slice(0, diagramRenderLimit + 500) };
  }
  return { kind: "mermaid", source: text };
}

function badgeMarkdown(url: string | undefined, review: Pick<SummaryReview, "verdict" | "findings" | "outsideDiff">) {
  if (!url) return undefined;
  const findings = review.findings.length + review.outsideDiff.length;
  const highest = [...review.findings, ...review.outsideDiff]
    .map(({ severity }) => severity)
    .sort((a, b) => severityRank[a] - severityRank[b])[0];
  const label = review.verdict === "clean" ? "clean" : review.verdict === "incomplete" ? "incomplete" : `${highest ?? "P2"} · ${findings} finding${findings === 1 ? "" : "s"}`;
  return `[![Open Greptile: ${label}](${url})](${url})`;
}

/**
 * Renders the review body. `marker` is the per-head idempotency marker used to
 * find the bot's earlier review; the description block uses its own markers.
 */
export function renderSummary(
  review: SummaryReview,
  options: { marker?: string; settings?: SummarySettings; badgeUrl?: string } = {},
) {
  const settings = options.settings ?? defaultSummarySettings();
  const all = [...review.findings, ...review.outsideDiff];
  const lines: string[] = [];
  if (options.marker) lines.push(options.marker);
  lines.push(`### ${verdictLabels[review.verdict] ?? "Review"}`);
  const badge = settings.badge ? badgeMarkdown(options.badgeUrl, review) : undefined;
  if (badge) lines.push(badge);

  if (settings.sections.text.enabled) {
    lines.push(details("<strong>Summary</strong>", githubText(review.summary), settings.sections.text.collapsed));
  }

  if (settings.sections.findings.enabled) {
    const title = `<strong>Findings</strong>${all.length ? ` · ${all.length}` : ""}`;
    const table = all.length
      ? [
        "| Severity | Location | Finding |",
        "| --- | --- | --- |",
        ...review.findings.map((finding) =>
          `| ${finding.severity} | \`${githubText(finding.path)}:${finding.line}\` | ${githubText(finding.title)} |`),
        ...review.outsideDiff.map((finding) =>
          `| ${finding.severity} | \`${githubText(finding.path)}:${finding.line}\` (outside diff) | ${githubText(finding.title)} |`),
      ].join("\n")
      : "No actionable findings.";
    // An outside-diff finding gets no inline comment, so its explanation has to
    // live here or it is lost to GitHub readers.
    const outside = review.outsideDiff.length
      ? "\n\n**Outside the diff**\n\n" + review.outsideDiff.map((finding) => [
        `- **${finding.severity} · \`${githubText(finding.path)}:${finding.line}\` · ${githubText(finding.title)}**`,
        `  ${githubText(finding.body)}`,
        ...(finding.suggestion ? [`  **Suggested fix:** ${githubText(finding.suggestion)}`] : []),
      ].join("\n")).join("\n")
      : "";
    lines.push(details(title, table + outside, settings.sections.findings.collapsed));
  }

  if (settings.sections.confidence.enabled) {
    const note = review.verdict === "clean" ? "No actionable findings" : review.verdict === "findings" ? "Review findings before merge" : "Coverage incomplete";
    lines.push(details(
      `<strong>Confidence</strong> · ${review.confidence}/5`,
      `${review.confidence}/5 · ${note}`,
      settings.sections.confidence.collapsed,
    ));
  }

  if (settings.sections.diagram.enabled) {
    const diagram = diagramBlock(review.diagram);
    if (diagram) {
      const body = diagram.kind === "mermaid"
        ? "```mermaid\n" + diagram.source + "\n```"
        : "The diagram could not be rendered safely. Showing its source:\n\n" + fenceFor(diagram.source) + "text\n" + diagram.source + "\n" + fenceFor(diagram.source);
      lines.push(details("<strong>Sequence diagram</strong>", body, settings.sections.diagram.collapsed));
    }
  }

  lines.push(`Files reviewed: ${review.filesReviewed}`);

  if (review.unresolved?.length) {
    lines.push(`### Unresolved from earlier reviews\n\n${review.unresolved.map((item) =>
      `- ${githubText(item.path)} · [${githubText(item.title)}](<${item.url}>)`).join("\n")}`);
  }
  if (review.checks?.length) {
    lines.push(`### CI at review time\n\n${review.checks.slice(0, 6).map((item) =>
      `- [${githubText(item.name)}](<${item.url}>) · ${githubText(item.conclusion ?? item.status)}`).join("\n")}`);
  }
  return lines.filter(Boolean).join("\n\n").slice(0, 60_000);
}

/** The PR description block. Its markers are independent of the reviewed head. */
export function renderDescriptionBlock(review: SummaryReview, options: { settings?: SummarySettings; badgeUrl?: string } = {}) {
  // Model text is untrusted. A literal marker inside it would make the next
  // update stop early, so break the marker spelling without changing the look.
  const body = renderSummary(review, options)
    .replace(/open-greptile:summary:(start|end)/g, "open-greptile:\u200bsummary:$1");
  return `${descriptionStart}\n${body}\n${descriptionEnd}`;
}

/**
 * Replaces the worker's block in a PR description and keeps every human line.
 * Running it twice with the same block is a no-op, so a repeated review updates
 * in place rather than appending another copy.
 */
export function mergeDescription(current: string | null | undefined, block: string) {
  const human = (current ?? "").replace(/<!-- open-greptile:summary:start -->[\s\S]*?<!-- open-greptile:summary:end -->/g, "").trim();
  return human ? `${block}\n\n${human}` : block;
}

/** Only plain http(s) badge URLs are embedded; anything else is dropped. */
export function publicBadgeUrl(base: string | undefined, owner: string, repo: string, pull: number) {
  if (!base) return undefined;
  try {
    const url = new URL(base);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return `${url.origin}/badge/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${pull}.svg`;
  } catch {
    return undefined;
  }
}

/** The highest severity in a review, for a compact badge label. */
export function highestSeverity(findings: ReadonlyArray<{ severity: Severity }>) {
  return [...findings].sort((a, b) => severityRank[a.severity] - severityRank[b.severity])[0]?.severity;
}
