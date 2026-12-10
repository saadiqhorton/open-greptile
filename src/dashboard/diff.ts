import type { Finding, ReviewDiffFile } from "./api";

/**
 * Dashboard-side helpers for the reviewed diff (P1-02, P1-03, P1-04). Everything
 * here is pure so the parsing, the tour split and the finding references can be
 * unit tested without a browser.
 */

export interface DiffRow {
  kind: "hunk" | "add" | "delete" | "context" | "note";
  text: string;
  oldLine?: number;
  newLine?: number;
}

const LANGUAGES: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", go: "go", json: "json", sh: "bash", bash: "bash", zsh: "bash",
};

/** The highlight.js language for a path, or `text` when it has none registered. */
export function languageForPath(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  return LANGUAGES[extension] ?? "text";
}

/**
 * Reads a unified patch into rows. The file header (`diff --git`, `index`,
 * `---`, `+++`) is dropped because the file section already names the file; a
 * hunk header becomes its own row so the reader can see the line ranges.
 */
export function parsePatch(patch: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldLine: number | undefined;
  let newLine: number | undefined;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (oldLine === undefined || newLine === undefined) continue;
    if (line.startsWith("+")) rows.push({ kind: "add", text: line.slice(1), newLine: newLine++ });
    else if (line.startsWith("-")) rows.push({ kind: "delete", text: line.slice(1), oldLine: oldLine++ });
    else if (line.startsWith(" ")) rows.push({ kind: "context", text: line.slice(1), oldLine: oldLine++, newLine: newLine++ });
    else if (line.startsWith("\\")) rows.push({ kind: "note", text: line.slice(1) });
  }
  return rows;
}

/** The `id` a file section and its deep links share. */
export function fileAnchor(path: string) {
  return `diff-file-${path.replace(/[^\w]+/g, "-")}`;
}

/** The row a finding cites, or -1 when its line is not in the persisted hunks. */
export function findRow(rows: DiffRow[], finding: Pick<Finding, "line" | "side">): number {
  const side = finding.side === "LEFT" ? "oldLine" : "newLine";
  return rows.findIndex((row) => (row.kind === "add" || row.kind === "delete" || row.kind === "context") && row[side] === finding.line);
}

export interface AnchoredFinding {
  row: number;
  finding: Finding;
  /** Index into the full findings list, which is what the chat endpoint expects. */
  index: number;
}

/**
 * Places every finding that cites a line of this file's hunks after that line.
 * Findings that cite a line outside the hunks (or a file that is not in the
 * diff) are returned in `outside` so the pane can group them separately.
 */
export function anchorFindings(file: ReviewDiffFile, findings: Finding[]) {
  const rows = parsePatch(file.patch);
  const anchored: AnchoredFinding[] = [];
  const outside: Array<{ finding: Finding; index: number }> = [];
  findings.forEach((finding, position) => {
    if (finding.path !== file.path) return;
    const row = findRow(rows, finding);
    if (row < 0) outside.push({ finding, index: position });
    else anchored.push({ row, finding, index: position });
  });
  return { rows, anchored, outside };
}

export interface TourSection {
  /** Set when the heading named a file of the reviewed diff. */
  path?: string;
  body: string;
}

/**
 * Splits a tour into one block per file heading the tour shares with the diff,
 * so each heading can link into the diff (P1-04). A tour without matching
 * headings comes back as a single block, which renders exactly as before.
 */
export function splitTourSections(tour: string, files: string[]): TourSection[] {
  const known = new Set(files);
  const sections: TourSection[] = [];
  let current: TourSection = { body: "" };
  for (const line of tour.split("\n")) {
    const heading = /^#{2,4}\s+(.+?)\s*$/.exec(line);
    const name = heading?.[1].replace(/^`(.*)`$/, "$1").trim();
    if (name && known.has(name)) {
      if (current.body.trim() || current.path) sections.push({ ...current, body: current.body.trim() });
      current = { path: name, body: "" };
      continue;
    }
    current.body += line + "\n";
  }
  if (current.body.trim() || current.path) sections.push({ ...current, body: current.body.trim() });
  return sections.length ? sections : [{ body: tour }];
}

export interface FindingReference {
  index: number;
  path: string;
  line: number;
}

/**
 * The `path:line` references a chat answer makes to findings of this review, in
 * document order and without duplicates. Anything the model wrote that is not a
 * finding stays plain text.
 */
export function findingReferences(text: string, findings: Finding[]): FindingReference[] {
  const found = new Map<number, FindingReference>();
  for (const match of text.matchAll(/([\w.@-]+(?:\/[\w.@-]+)+):(\d+)/g)) {
    const path = match[1];
    const line = Number(match[2]);
    const index = findings.findIndex((finding) => finding.path === path && finding.line === line);
    if (index >= 0 && !found.has(index)) found.set(index, { index, path, line });
  }
  return [...found.values()].sort((first, second) => first.index - second.index);
}

/**
 * The few rows around the line a finding cites, for the mini diff inside its card. Hunk headers and "no newline"
 * notes are dropped; a finding whose line is not in the persisted hunks has no snippet.
 */
export function snippetRows(file: ReviewDiffFile, finding: Pick<Finding, "line" | "side">, radius = 3): DiffRow[] {
  const rows = parsePatch(file.patch);
  const at = findRow(rows, finding);
  if (at < 0) return [];
  return rows.slice(Math.max(0, at - radius), at + radius + 1).filter((row) => row.kind !== "hunk" && row.kind !== "note");
}
