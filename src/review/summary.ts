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
  /**
   * Whether the section sits in a details block. Unset keeps the section's own
   * default: text, findings and diagram always do; confidence only when collapsed.
   */
  collapsible?: boolean;
}

export type SummaryTarget = "review" | "description" | "both";

export interface SummarySettings {
  sections: Record<SummarySectionId, SummarySectionSettings>;
  target: SummaryTarget;
  /** Embed the badge image in the summary when a public badge URL is configured. */
  badge: boolean;
  /** Greptile hideFooter: drops the trailing reviews, commit and files-reviewed lines. */
  hideFooter?: boolean;
  /** Greptile updateSummaryOnly: post the review without inline comments. Unset posts them. */
  updateSummaryOnly?: boolean;
  /** Greptile commentHeader: text placed above each inline finding comment. */
  commentHeader?: string;
  /** Greptile requiredConfidenceScore (0-5): the score a review needs to pass. Unset or 0 requires none. */
  requiredConfidenceScore?: number;
  /** Greptile fixWithAI: `false` drops the Prompt To Fix With AI block from finding comments. Unset keeps it (the default). */
  fixWithAI?: boolean;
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
  /** The tier the review ran at; BASE is the default and shows no label. */
  tier?: ReviewResult["tier"];
  confidence: number;
  findings: InlineFinding[];
  outsideDiff: Finding[];
  filesReviewed: number;
  diagram?: string;
  /** The reviewed file list, when the worker has one (path and stats only; never the patch). */
  diff?: {
    files: Array<{ path: string; status?: string; additions?: number; deletions?: number; basePath?: string }>;
  };
  unresolved?: Array<{ path: string; title: string; url: string }>;
  checks?: Array<{ name: string; status: string; conclusion: string | null; url: string }>;
  /** Stored reviews of this pull request, this one included (`Reviews (N)`). */
  reviews?: number;
  /** The reviewed head commit; the message is worker data and is previewed, escaped, in the footer. */
  commit?: { sha: string; url: string; message: string };
}

export const descriptionStart = "<!-- open-greptile:summary:start -->";
export const descriptionEnd = "<!-- open-greptile:summary:end -->";

/** Says what the review covered; the score label alone cannot tell an incomplete review apart. */
function verdictSentence(verdict: SummaryReview["verdict"]) {
  if (verdict === "clean") return "No actionable findings. The reviewed changes appear ready to merge.";
  if (verdict === "incomplete") return "Coverage incomplete; review the remaining changes before merge.";
  return "Review findings before merge.";
}

const scoreVerdicts = [
  { label: "Critical problems", action: "major rethink" },
  { label: "Critical problems", action: "major rethink" },
  { label: "Significant bugs", action: "PR needs rework" },
  { label: "Implementation issues", action: "address feedback first" },
  { label: "Minor polish needed", action: "merge after small fixes" },
  { label: "Production ready", action: "merge" },
] as const;

/** The 0-5 confidence score's label and suggested action (OUT-10). */
export function scoreVerdict(score: number) {
  const rounded = Math.min(5, Math.max(0, Math.round(score)));
  const { label, action } = scoreVerdicts[rounded]!;
  return `**${label}** (${action})`;
}

/** Keeps untrusted text from mentioning a user or breaking out of a table cell. */
export function githubText(text: string) {
  return text.replace(/[\\`*_{}\[\]<>~|]/g, "\\$&").replaceAll("@", "@\u200b");
}

/** Reverses `githubText`, so a title read back from a posted comment compares equal to the raw title. */
export function unescapeGithubText(text: string) {
  return text.replaceAll("@\u200b", "@").replace(/\\([\\`*_{}\[\]<>~|])/g, "$1");
}

function githubCell(text: string) {
  return githubText(text).replace(/\r?\n/g, " ");
}

const commitPreviewLimit = 200;

/** The commit message on one line, cut to a fixed length. Cut before escaping, so escapes never count against it. */
export function commitPreview(message: string) {
  const flat = message.replace(/\s+/g, " ").trim();
  return flat.length <= commitPreviewLimit ? flat : `${flat.slice(0, commitPreviewLimit - 1).trimEnd()}…`;
}

function details(title: string, body: string, collapsed: boolean) {
  return `<details${collapsed ? "" : " open"}>\n<summary>${title}</summary>\n\n${body}\n\n</details>`;
}

/** A section in a details block, or a plain heading and body. Unset `collapsible` keeps the section's own default: confidence wraps only when collapsed. */
function sectionBlock(id: SummarySectionId, title: string, body: string, section: SummarySectionSettings) {
  const wrapped = section.collapsible ?? (id === "confidence" ? section.collapsed : true);
  return wrapped ? details(title, body, section.collapsed) : `${title}\n\n${body}`;
}

function fencedMarkdown(language: string, body: string) {
  const fence = fenceFor(body);
  return `${fence}${language}\n${body}\n${fence}`;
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

function promptPath(path: string) {
  return githubText(path.replace(/[\r\n\t]+/g, " ")).replaceAll("\\_", "_");
}

function promptToFixBlock(finding: InlineFinding) {
  const comment = [
    `**${githubText(finding.title)}**`,
    githubText(finding.body),
    ...(finding.suggestion ? [`**Suggested fix:** ${githubText(finding.suggestion)}`] : []),
  ].join("\n\n");
  const prompt = [
    "This is a comment left during a code review.",
    `Path: ${promptPath(finding.path)}`,
    `Line: ${finding.line}`,
    "",
    "Comment:",
    comment,
    "",
    "---",
    "",
    "For each issue above, determine whether it is valid and should be fixed. If so, fix it directly.",
  ].join("\n");
  return `<details><summary>Prompt To Fix With AI</summary>\n\n${fencedMarkdown("markdown", prompt)}\n\n</details>`;
}

/**
 * A single-line suggestion on a changed RIGHT line becomes one-click fixable;
 * a multi-line suggestion, a deletion, or a line outside the diff stays text.
 */
export function renderFindingComment(finding: InlineFinding, patch?: string, commentHeader?: string, options: { fixWithAI?: boolean } = {}) {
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
  if (options.fixWithAI !== false) parts.push(promptToFixBlock(finding));
  // The comment type is hidden from readers and read back by the worker when it
  // reconciles the thread, so learned type preferences see what was posted.
  if (finding.category) parts.push(`<!-- opengreptile:category=${finding.category.replace(/[^a-z ]/gi, "")} -->`);
  const heading = commentHeader?.trim();
  return (heading ? [heading, ...parts] : parts).join("\n\n");
}

const diagramStart = /^(?:sequenceDiagram|erDiagram|classDiagram|flowchart|graph)\b/;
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

/** The Mermaid type a diagram source opens with, or undefined for other text. */
export function diagramKind(source: string) {
  return source.trim().match(diagramStart)?.[0] as "sequenceDiagram" | "erDiagram" | "classDiagram" | "flowchart" | "graph" | undefined;
}

/** The section heading for a diagram, named after its type (OUT-15, OUT-16, OUT-17, OUT-18). */
export function diagramTitle(source: string) {
  switch (diagramKind(source)) {
    case "erDiagram": return "Entity Relation Diagram";
    case "classDiagram": return "Class Diagram";
    case "flowchart":
    case "graph": return "Flow Diagram";
    default: return "Sequence Diagram";
  }
}

function badgeMarkdown(url: string | undefined, review: Pick<SummaryReview, "verdict" | "findings" | "outsideDiff">) {
  if (!url) return undefined;
  const findings = review.findings.length + review.outsideDiff.length;
  const highest = [...review.findings, ...review.outsideDiff]
    .map(({ severity }) => severity)
    .sort((a, b) => severityRank[a] - severityRank[b])[0];
  const label = review.verdict === "clean" ? "clean" : review.verdict === "incomplete" ? "incomplete" : `${highest ?? "P2"} · ${findings} finding${findings === 1 ? "" : "s"}`;
  return `[![OpenGreptile: ${label}](${url})](${url})`;
}

const fileStatusLabels: Record<string, string> = {
  A: "Added",
  M: "Modified",
  D: "Deleted",
  R: "Renamed",
  C: "Copied",
};

const importantFileLimit = 12;

interface ImportantFiles {
  rows: Array<{ path: string; overview: string }>;
  total: number;
}

function importantFiles(review: SummaryReview): ImportantFiles {
  const findingsByPath = new Map<string, Array<{ finding: Finding; outside: boolean }>>();
  const addFinding = (finding: Finding, outside: boolean) => {
    const list = findingsByPath.get(finding.path) ?? [];
    list.push({ finding, outside });
    findingsByPath.set(finding.path, list);
  };
  for (const finding of review.findings) addFinding(finding, false);
  for (const finding of review.outsideDiff) addFinding(finding, true);

  const files = new Map<string, { path: string; status?: string; additions?: number; deletions?: number; order: number }>();
  let order = 0;
  for (const file of review.diff?.files ?? []) {
    if (!file?.path || files.has(file.path)) continue;
    files.set(file.path, { ...file, order: order++ });
  }
  for (const path of findingsByPath.keys()) {
    if (!files.has(path)) files.set(path, { path, order: order++ });
  }

  const ranked = [...files.values()].map((file) => ({
    file,
    findings: findingsByPath.get(file.path) ?? [],
  })).sort((a, b) => {
    const aHasFindings = a.findings.length ? 1 : 0;
    const bHasFindings = b.findings.length ? 1 : 0;
    if (aHasFindings !== bHasFindings) return bHasFindings - aHasFindings;
    const rank = (findings: Array<{ finding: Finding }>) => Math.min(
      99,
      ...findings.map(({ finding }) => severityRank[finding.severity] ?? 99),
    );
    return rank(a.findings) - rank(b.findings) || a.file.order - b.file.order;
  });

  const rows = ranked.slice(0, importantFileLimit).map(({ file, findings }) => {
    let overview: string;
    if (findings.length) {
      overview = findings.map(({ finding, outside }) =>
        `${finding.severity} ${githubCell(finding.title)}${outside ? " (outside diff)" : ""}`).join("; ");
    } else {
      const key = (file.status ?? "").toUpperCase();
      const label = fileStatusLabels[key] ?? file.status ?? "Changed";
      const additions = typeof file.additions === "number" && Number.isFinite(file.additions) ? file.additions : undefined;
      const deletions = typeof file.deletions === "number" && Number.isFinite(file.deletions) ? file.deletions : undefined;
      const stats = additions !== undefined || deletions !== undefined ? ` (+${additions ?? 0}/-${deletions ?? 0})` : "";
      overview = `${githubCell(label)}${stats}; no findings reported.`;
    }
    return { path: file.path, overview };
  });
  return { rows, total: ranked.length };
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
  const badge = settings.badge ? badgeMarkdown(options.badgeUrl, review) : undefined;
  if (badge) lines.push(badge);
  const tierLabel = review.tier === "PLUS" ? "Plus" : review.tier === "APEX" ? "Apex" : undefined;
  if (tierLabel) lines.push(`Review tier: ${tierLabel}`);

  if (settings.sections.text.enabled) {
    lines.push(sectionBlock("text", "<h3>OpenGreptile Summary</h3>", githubText(review.summary), settings.sections.text));
  }

  if (settings.sections.confidence.enabled) {
    const heading = `<h3>Confidence Score: ${review.confidence}/5</h3>`;
    const note = `${scoreVerdict(review.confidence)}\n\n${verdictSentence(review.verdict)}`;
    lines.push(sectionBlock("confidence", heading, note, settings.sections.confidence));
  }

  if (settings.sections.findings.enabled) {
    const files = importantFiles(review);
    const blocks: string[] = [];
    if (files.rows.length) {
      const table = [
        "| Filename | Overview |",
        "| --- | --- |",
        ...files.rows.map((row) => `| ${githubCell(row.path)} | ${row.overview} |`),
      ].join("\n");
      blocks.push(table);
      if (files.total > files.rows.length) {
        blocks.push(`Showing the first ${files.rows.length} of ${files.total} files with available details.`);
      }
    } else {
      blocks.push(review.filesReviewed > 0
        ? "No changed file details were reported for this review."
        : "No changed files were reported for this review.");
    }
    // An outside-diff finding gets no inline comment, so its explanation has to
    // live here or it is lost to GitHub readers.
    if (review.outsideDiff.length) {
      blocks.push("**Outside the diff**\n\n" + review.outsideDiff.map((finding) => [
        `- **${finding.severity} · \`${githubText(finding.path)}:${finding.line}\` (outside diff) · ${githubText(finding.title)}**`,
        `  ${githubText(finding.body)}`,
        ...(finding.suggestion ? [`  **Suggested fix:** ${githubText(finding.suggestion)}`] : []),
      ].join("\n")).join("\n"));
    }
    // Unresolved threads from earlier reviews link to their own comments; they belong to the findings section (OUT-13).
    if (review.unresolved?.length) {
      blocks.push("### Unresolved from earlier reviews\n\n" + review.unresolved.map((item) =>
        `- ${githubText(item.path)} · [${githubText(item.title)}](<${item.url}>)`).join("\n"));
    }
    lines.push(sectionBlock("findings", "<h3>Important Files Changed</h3>", blocks.join("\n\n"), settings.sections.findings));
  }

  if (settings.sections.diagram.enabled) {
    const diagram = diagramBlock(review.diagram);
    if (diagram) {
      const body = diagram.kind === "mermaid"
        ? "```mermaid\n" + diagram.source + "\n```"
        : "The diagram could not be rendered safely. Showing its source:\n\n" + fenceFor(diagram.source) + "text\n" + diagram.source + "\n" + fenceFor(diagram.source);
      lines.push(sectionBlock("diagram", `<h3>${diagramTitle(diagram.source)}</h3>`, body, settings.sections.diagram));
    }
  }

  if (review.checks?.length) {
    lines.push(`### CI at review time\n\n${review.checks.slice(0, 6).map((item) =>
      `- [${githubText(item.name)}](<${item.url}>) · ${githubText(item.conclusion ?? item.status)}`).join("\n")}`);
  }
  if (!settings.hideFooter && (review.reviews !== undefined || review.commit)) {
    const parts: string[] = [];
    if (review.reviews !== undefined) parts.push(`Reviews (${review.reviews})`);
    if (review.commit) {
      const preview = commitPreview(review.commit.message);
      parts.push(`Last reviewed commit: [${review.commit.sha.slice(0, 7)}](<${review.commit.url}>)${preview ? ` · ${githubText(preview)}` : ""}`);
    }
    lines.push(`<sub>${parts.join(" · ")}</sub>`);
  }
  if (!settings.hideFooter) lines.push(`<sub>Files reviewed: ${review.filesReviewed}${all.length ? ` · Findings: ${all.length}` : ""}</sub>`);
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
