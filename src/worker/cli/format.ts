import type { ReviewDiff } from "../../review/diff.ts";
import type { Severity } from "../../review/severity.ts";
import type { Finding, ReviewResult } from "../../review/types.ts";
import { matchChoice } from "./enum.ts";

export type OutputMode = "agent" | "text" | "json" | "pretty";
export type FindingLayout = "comments" | "diff";

export interface FormatOptions {
  mode: OutputMode;
  color: boolean;
  /** Lines of the reviewed patch shown on each side of a finding. 0 shows none. */
  context: number;
  layout: FindingLayout;
  width: number;
}

export interface FormatContext {
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
}

export type FormatFlagResult = { options: FormatOptions; rest: string[] } | { error: string };

/** A finding as the REST review detail reports it: severity may be unknown, and there is no diff to excerpt. */
export type FormattableFinding = Omit<Finding, "severity"> & { severity: Severity | null; side?: "RIGHT" | "LEFT" };

/** The review fields the formatter prints. REST details lack some of them, so those are optional and their lines are skipped. */
export type FormattableReview = Omit<ReviewResult, "findings" | "outsideDiff" | "verdict" | "confidence" | "filesReviewed"> & {
  verdict?: ReviewResult["verdict"];
  confidence?: number | null;
  filesReviewed?: number;
  findings: FormattableFinding[];
  outsideDiff: FormattableFinding[];
};

export const DEFAULT_CONTEXT = 15;
export const DEFAULT_WIDTH = 100;
const CONTEXT_RANGE = { min: 0, max: 60 };
const WIDTH_RANGE = { min: 40, max: 240 };
const MODE_FLAGS: Record<string, OutputMode> = { "--agent": "agent", "--text": "text", "--json": "json" };

type Style = "bold" | "dim" | "red" | "green" | "yellow" | "cyan";
type Styler = (style: Style, text: string) => string;

const ANSI_CODES: Record<Style, string> = {
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
};
const SEVERITY_STYLE: Record<Severity, Style> = { P0: "red", P1: "yellow", P2: "cyan" };

const plainStyler: Styler = (_style, text) => text;
const ansiStyler: Styler = (style, text) => `${ANSI_CODES[style]}${text}\x1b[0m`;

/** One line of a unified patch. `oldNo` is set for context and removed lines, `newNo` for context and added lines. */
interface CodeLine {
  kind: " " | "+" | "-";
  oldNo?: number;
  newNo?: number;
  text: string;
  hunk: number;
}

/** Renders a review for the given output mode. Agent and JSON output are never coloured. */
export function formatReview(result: FormattableReview, options: FormatOptions): string {
  if (options.mode === "json") return `${JSON.stringify(result, null, 2)}\n`;

  const styler: Styler = options.color && options.mode !== "agent" ? ansiStyler : plainStyler;
  const lines: string[] = [];
  if (options.mode === "agent") lines.push("[agent-driven] OpenGreptile review, plain text");
  if (result.verdict !== undefined) lines.push(`Verdict: ${result.verdict} (confidence ${result.confidence ?? "-"})`);
  else if (result.confidence !== undefined) lines.push(`Confidence: ${result.confidence ?? "-"}`);
  if (result.filesReviewed !== undefined) lines.push(`Files reviewed: ${result.filesReviewed}`);

  lines.push("", styler("bold", "Summary"), ...wrap(result.summary.trim() || "No summary.", options.width, "  "));

  lines.push("", styler("bold", `Findings (${result.findings.length})`));
  if (result.findings.length === 0) lines.push("  None.");
  for (const finding of result.findings) {
    lines.push(...renderFinding(finding, finding.side, result.diff, options, styler));
  }

  if (result.outsideDiff.length > 0) {
    lines.push("", styler("bold", `Outside the diff (${result.outsideDiff.length})`));
    for (const finding of result.outsideDiff) {
      lines.push(...renderFinding(finding, undefined, result.diff, options, styler));
    }
  }

  const gaps = result.coverage ?? [];
  const notReviewed = gaps.filter((entry) => entry.kind !== "reviewed");
  if (notReviewed.length > 0) {
    lines.push("", styler("bold", `Not fully reviewed (${notReviewed.length})`));
    for (const entry of notReviewed) {
      lines.push(`  ${entry.path}: ${entry.kind}, ${entry.reason}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Reads the output flags from argv and resolves each option. Flags beat saved settings, saved settings beat
 * defaults. Arguments that are not format flags are returned in `rest`, in their original order.
 */
export function parseFormatFlags(
  argv: string[],
  settings: Record<string, unknown>,
  context: FormatContext,
): FormatFlagResult {
  const rest: string[] = [];
  const modes: OutputMode[] = [];
  let colorFlag: boolean | undefined;
  let contextFlag: number | undefined;
  let layoutFlag: FindingLayout | undefined;
  let widthFlag: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const equals = arg.indexOf("=");
    const hasInline = arg.startsWith("--") && equals > 0;
    const name = hasInline ? arg.slice(0, equals) : arg;
    const inline = hasInline ? arg.slice(equals + 1) : undefined;

    if (inline === undefined && name.startsWith("--") && name in MODE_FLAGS) {
      modes.push(MODE_FLAGS[name]);
      continue;
    }

    if (arg === "--color" || arg === "--no-color") {
      const requested = arg === "--color";
      if (colorFlag !== undefined && colorFlag !== requested) {
        return { error: "--color and --no-color are mutually exclusive" };
      }
      colorFlag = requested;
      continue;
    }

    if (name === "--context" || name === "--layout" || name === "--width") {
      let value = inline;
      if (value === undefined) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) return { error: `${name} needs a value` };
        value = next;
        i++;
      }
      if (name === "--layout") {
        // CLI-140: the layout matches in any letter case.
        const layout = matchChoice(value, layouts);
        if (layout === undefined) return { error: "--layout must be comments or diff" };
        layoutFlag = layout;
        continue;
      }
      const range = name === "--context" ? CONTEXT_RANGE : WIDTH_RANGE;
      const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
      if (!isIntegerIn(parsed, range)) {
        return { error: `${name} must be a whole number from ${range.min} to ${range.max}` };
      }
      if (name === "--context") contextFlag = parsed;
      else widthFlag = parsed;
      continue;
    }

    rest.push(arg);
  }

  if (modes.length > 1) return { error: "choose one of --agent, --text or --json" };

  const savedOutput = settings["review.output"];
  const savedColor = settings.color;
  const savedContext = settings["review.context"];
  const savedLayout = settings["review.layout"];
  const savedWidth = settings["review.width"];
  if (savedOutput !== undefined && savedOutput !== "auto" && savedOutput !== "text" && savedOutput !== "json") {
    return { error: "review.output must be auto, text or json" };
  }
  if (savedColor !== undefined && typeof savedColor !== "boolean") return { error: "color must be true or false" };
  if (savedContext !== undefined && !isIntegerIn(savedContext, CONTEXT_RANGE)) {
    return { error: `review.context must be a whole number from ${CONTEXT_RANGE.min} to ${CONTEXT_RANGE.max}` };
  }
  if (savedLayout !== undefined && !isLayout(savedLayout)) {
    return { error: "review.layout must be comments or diff" };
  }
  if (savedWidth !== undefined && !isIntegerIn(savedWidth, WIDTH_RANGE)) {
    return { error: `review.width must be a whole number from ${WIDTH_RANGE.min} to ${WIDTH_RANGE.max}` };
  }

  let mode: OutputMode;
  if (modes.length === 1) mode = modes[0];
  else if (savedOutput === "json") mode = "json";
  else if (savedOutput === "text") mode = "text";
  else mode = context.isTTY ? "pretty" : "text";

  const color =
    colorFlag ?? (typeof savedColor === "boolean" ? savedColor : undefined) ?? (context.isTTY && !context.env.NO_COLOR);

  const columns = Number(context.env.COLUMNS);
  const defaultWidth = context.isTTY && isIntegerIn(columns, WIDTH_RANGE) ? columns : DEFAULT_WIDTH;

  return {
    options: {
      mode,
      color,
      context: contextFlag ?? (isIntegerIn(savedContext, CONTEXT_RANGE) ? savedContext : DEFAULT_CONTEXT),
      layout: layoutFlag ?? (isLayout(savedLayout) ? savedLayout : "comments"),
      width: widthFlag ?? (isIntegerIn(savedWidth, WIDTH_RANGE) ? savedWidth : defaultWidth),
    },
    rest,
  };
}

const layouts = ["comments", "diff"] as const satisfies readonly FindingLayout[];

function isLayout(value: unknown): value is FindingLayout {
  return value === "comments" || value === "diff";
}

function isIntegerIn(value: unknown, range: { min: number; max: number }): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= range.min && value <= range.max;
}

function renderFinding(
  finding: FormattableFinding,
  side: "RIGHT" | "LEFT" | undefined,
  diff: ReviewDiff | undefined,
  options: FormatOptions,
  styler: Styler,
): string[] {
  const tag = finding.severity === null ? "" : `${styler(SEVERITY_STYLE[finding.severity], finding.severity)} `;
  const lines = [`  ${tag}${finding.path}:${finding.line} ${finding.title}`];
  const code = excerpt(diff, finding, side, options.context).map((line) => `    ${renderCodeLine(line, options.layout, styler)}`);

  const body = wrap(finding.body, options.width, "    ");
  const suggestion = finding.suggestion
    ? ["    Suggestion:", ...finding.suggestion.split("\n").map((text) => `      ${text}`)]
    : [];

  if (options.layout === "diff") lines.push(...code, ...body, ...suggestion);
  else lines.push(...body, ...suggestion, ...code);
  return lines;
}

function renderCodeLine(line: CodeLine, layout: FindingLayout, styler: Styler): string {
  const num = String(line.newNo ?? line.oldNo ?? 0).padStart(5);
  if (layout === "comments") return `${num} | ${line.text}`;
  const style: Style | undefined = line.kind === "+" ? "green" : line.kind === "-" ? "red" : undefined;
  const text = `${num} ${line.kind} ${line.text}`;
  return style ? styler(style, text) : text;
}

/**
 * The patch lines around a finding, within the hunk that holds it. The finding's side picks the line number:
 * LEFT addresses the old file, RIGHT and unknown sides address the new file.
 */
function excerpt(
  diff: ReviewDiff | undefined,
  finding: Pick<Finding, "path" | "line">,
  side: "RIGHT" | "LEFT" | undefined,
  context: number,
): CodeLine[] {
  if (context === 0 || !diff) return [];
  const file = diff.files.find((entry) => entry.path === finding.path);
  if (!file) return [];
  const lines = parsePatch(file.patch);
  const index = lines.findIndex((line) =>
    side === "LEFT" ? line.oldNo === finding.line : line.kind !== "-" && line.newNo === finding.line,
  );
  if (index < 0) return [];

  const hunk = lines[index].hunk;
  let lo = index;
  let hi = index;
  while (lo > 0 && index - lo < context && lines[lo - 1].hunk === hunk) lo--;
  while (hi < lines.length - 1 && hi - index < context && lines[hi + 1].hunk === hunk) hi++;
  return lines.slice(lo, hi + 1);
}

function parsePatch(patch: string): CodeLine[] {
  const lines: CodeLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let hunk = -1;
  for (const raw of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[2]);
      hunk++;
    } else if (hunk < 0 || raw === "" || raw.startsWith("\\")) {
      continue;
    } else if (raw.startsWith("+")) {
      lines.push({ kind: "+", newNo, text: raw.slice(1), hunk });
      newNo++;
    } else if (raw.startsWith("-")) {
      lines.push({ kind: "-", oldNo, text: raw.slice(1), hunk });
      oldNo++;
    } else if (raw.startsWith(" ")) {
      lines.push({ kind: " ", oldNo, newNo, text: raw.slice(1), hunk });
      oldNo++;
      newNo++;
    }
  }
  return lines;
}

/** Word-wraps each paragraph to `width` columns, counting the indent. Words longer than a line stay whole. */
function wrap(text: string, width: number, indent: string): string[] {
  const max = Math.max(10, width - indent.length);
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    const words = paragraph.trim().split(/\s+/).filter((word) => word !== "");
    if (words.length === 0) {
      out.push("");
      continue;
    }
    let current = "";
    for (const word of words) {
      if (current === "") current = word;
      else if (current.length + 1 + word.length <= max) current += ` ${word}`;
      else {
        out.push(indent + current);
        current = word;
      }
    }
    out.push(indent + current);
  }
  return out;
}
