/**
 * Turns the bounded, worker-local live streams into a safe, structured review draft.
 *
 * The final model channel is usually a streamed JSON review object. It is parsed
 * incrementally so complete summary paragraphs and finding fields appear as soon
 * as they are stable, while raw JSON tokens and unfinished sentence fragments are
 * never shown. Cumulative snapshots always produce the same draft.
 *
 * Reasoning is reduced to readable notes by digestReasoning; the raw stream stays
 * behind a disclosure.
 */

export interface StableProse {
  paragraphs: string[];
  pending: boolean;
}

export interface LiveDraftFinding {
  index: number;
  severity?: string;
  path?: string;
  line?: number;
  title?: string;
  detail?: string;
  suggestion?: string;
}

export interface LiveDraft {
  structured: boolean;
  summary: string;
  findings: LiveDraftFinding[];
  pending: boolean;
  complete: boolean;
  hasContent: boolean;
}

type PartialValue =
  | { kind: "object"; entries: Array<{ key: string; value: PartialValue }>; closed: boolean }
  | { kind: "array"; items: PartialValue[]; closed: boolean }
  | { kind: "string"; value: string; closed: boolean }
  | { kind: "number"; value?: number; closed: boolean }
  | { kind: "boolean"; value: boolean; closed: boolean }
  | { kind: "null"; closed: boolean };

const SENTENCE_END = /[.!?…](?:["'”’)\]]*)(?=\s|$)/g;

function normalizeNewlines(value: string) {
  return value.replace(/\r\n?/g, "\n");
}

function lastSentenceCut(text: string) {
  let cut = 0;
  for (const match of text.matchAll(SENTENCE_END)) {
    cut = (match.index ?? 0) + match[0].length;
  }
  return cut;
}

/** Stable reasoning/prose paragraphs; the unfinished trailing sentence is held back. */
export function normalizeProse(raw: string): StableProse {
  const text = normalizeNewlines(raw);
  if (!text.trim()) return { paragraphs: [], pending: false };
  const endsWithBlankLine = /\n[ \t]*\n[ \t]*$/.test(text);
  const blocks = text.split(/\n[ \t]*\n+/);
  const paragraphs: string[] = [];
  if (endsWithBlankLine) {
    for (const block of blocks) {
      const trimmed = block.trim();
      if (trimmed) paragraphs.push(trimmed);
    }
    return { paragraphs, pending: false };
  }
  const tail = blocks.pop() ?? "";
  for (const block of blocks) {
    const trimmed = block.trim();
    if (trimmed) paragraphs.push(trimmed);
  }
  if (!tail.trim()) return { paragraphs, pending: false };

  // Complete lines are safe to reveal; inside the last line wait for a sentence ending.
  let cut = 0;
  const lastNewline = tail.lastIndexOf("\n");
  if (lastNewline >= 0) cut = lastNewline + 1;
  const remainder = tail.slice(cut);
  const sentenceCut = lastSentenceCut(remainder);
  if (sentenceCut > 0) cut += sentenceCut;

  const stable = tail.slice(0, cut).trim();
  if (stable) paragraphs.push(stable);
  return { paragraphs, pending: tail.slice(cut).trim().length > 0 };
}

/** Decodes a JSON string starting right after its opening quote, tolerating a truncated tail. */
function decodeJsonString(raw: string, start: number) {
  let value = "";
  let index = start;
  while (index < raw.length) {
    const char = raw[index]!;
    if (char === "\"") return { value, closed: true, end: index + 1 };
    if (char !== "\\") {
      value += char;
      index++;
      continue;
    }
    if (index + 1 >= raw.length) return { value, closed: false, end: raw.length };
    const escape = raw[index + 1]!;
    const simple: Record<string, string> = {
      "\"": "\"", "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t",
    };
    if (escape in simple) {
      value += simple[escape];
      index += 2;
      continue;
    }
    if (escape === "u") {
      const hex = raw.slice(index + 2, index + 6);
      if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) return { value, closed: false, end: raw.length };
      value += String.fromCharCode(Number.parseInt(hex, 16));
      index += 6;
      continue;
    }
    // An unexpected escape in a partial model response: stop before it rather than show it broken.
    return { value, closed: false, end: raw.length };
  }
  return { value, closed: false, end: raw.length };
}

interface ParserState {
  raw: string;
  index: number;
}

function skipWhitespace(state: ParserState) {
  while (state.index < state.raw.length && /\s/.test(state.raw[state.index]!)) state.index++;
}

function parseNumber(state: ParserState): PartialValue {
  const start = state.index;
  if (state.raw[state.index] === "-") state.index++;
  while (state.index < state.raw.length && /[0-9]/.test(state.raw[state.index]!)) state.index++;
  if (state.raw[state.index] === ".") {
    state.index++;
    while (state.index < state.raw.length && /[0-9]/.test(state.raw[state.index]!)) state.index++;
  }
  if (state.raw[state.index] === "e" || state.raw[state.index] === "E") {
    state.index++;
    if (state.raw[state.index] === "+" || state.raw[state.index] === "-") state.index++;
    while (state.index < state.raw.length && /[0-9]/.test(state.raw[state.index]!)) state.index++;
  }
  const rawNumber = state.raw.slice(start, state.index);
  const closed = state.index < state.raw.length;
  const parsed = rawNumber && rawNumber !== "-" ? Number(rawNumber) : Number.NaN;
  return {
    kind: "number",
    ...(Number.isFinite(parsed) ? { value: parsed } : {}),
    closed,
  };
}

function parseArray(state: ParserState): PartialValue {
  state.index++; // [
  const items: PartialValue[] = [];
  let closed = false;
  while (state.index < state.raw.length) {
    skipWhitespace(state);
    const char = state.raw[state.index];
    if (char === "]") {
      state.index++;
      closed = true;
      break;
    }
    if (char === ",") {
      state.index++;
      continue;
    }
    const item = parseValue(state);
    if (!item) {
      state.index = state.raw.length;
      break;
    }
    items.push(item);
    if (state.index >= state.raw.length) break;
  }
  return { kind: "array", items, closed };
}

function parseObject(state: ParserState): PartialValue {
  state.index++; // {
  const entries: Array<{ key: string; value: PartialValue }> = [];
  let closed = false;
  while (state.index < state.raw.length) {
    skipWhitespace(state);
    const char = state.raw[state.index];
    if (char === "}") {
      state.index++;
      closed = true;
      break;
    }
    if (char === ",") {
      state.index++;
      continue;
    }
    if (char !== "\"") {
      state.index = state.raw.length;
      break;
    }
    const key = decodeJsonString(state.raw, state.index + 1);
    // A partial key is not useful yet; wait for its closing quote.
    if (!key.closed) {
      state.index = state.raw.length;
      break;
    }
    state.index = key.end;
    skipWhitespace(state);
    if (state.raw[state.index] !== ":") {
      state.index = state.raw.length;
      break;
    }
    state.index++;
    const value = parseValue(state);
    if (!value) {
      state.index = state.raw.length;
      break;
    }
    entries.push({ key: key.value, value });
    if (state.index >= state.raw.length) break;
  }
  return { kind: "object", entries, closed };
}

function parseValue(state: ParserState): PartialValue | undefined {
  skipWhitespace(state);
  const char = state.raw[state.index];
  if (char === undefined) return undefined;
  if (char === "{") return parseObject(state);
  if (char === "[") return parseArray(state);
  if (char === "\"") {
    const scanned = decodeJsonString(state.raw, state.index + 1);
    state.index = scanned.end;
    return { kind: "string", value: scanned.value, closed: scanned.closed };
  }
  if (char === "-" || (char >= "0" && char <= "9")) return parseNumber(state);
  for (const [word, value] of [["true", true], ["false", false]] as const) {
    if (state.raw.startsWith(word, state.index)) {
      state.index += word.length;
      return { kind: "boolean", value, closed: true };
    }
  }
  if (state.raw.startsWith("null", state.index)) {
    state.index += 4;
    return { kind: "null", closed: true };
  }
  return undefined;
}

function parsePartialJson(raw: string): PartialValue | undefined {
  const state: ParserState = { raw, index: 0 };
  const value = parseValue(state);
  return value;
}

function objectField(entries: Array<{ key: string; value: PartialValue }>, key: string) {
  let found: PartialValue | undefined;
  for (const entry of entries) {
    if (entry.key === key) found = entry.value;
  }
  return found;
}

function closedText(value: PartialValue | undefined) {
  if (!value || value.kind !== "string" || !value.closed) return undefined;
  const text = normalizeNewlines(value.value).trim();
  return text || undefined;
}

function closedNumber(value: PartialValue | undefined) {
  if (!value || value.kind !== "number" || !value.closed || value.value === undefined) return undefined;
  return value.value;
}

/** Visible text for a long streaming string: complete sentences while open, full text once closed. */
function streamingText(value: PartialValue | undefined) {
  if (!value || value.kind !== "string") return undefined;
  if (value.closed) {
    const text = normalizeNewlines(value.value).trim();
    return text || undefined;
  }
  const stable = normalizeProse(value.value).paragraphs.join("\n\n").trim();
  return stable || undefined;
}

function extractFindings(value: PartialValue | undefined): LiveDraftFinding[] {
  if (!value || value.kind !== "array") return [];
  const findings: LiveDraftFinding[] = [];
  value.items.forEach((item, index) => {
    if (item.kind !== "object") return;
    const severity = closedText(objectField(item.entries, "severity"));
    const path = closedText(objectField(item.entries, "path"));
    const line = closedNumber(objectField(item.entries, "line"));
    const title = closedText(objectField(item.entries, "title"));
    const detail = streamingText(objectField(item.entries, "body") ?? objectField(item.entries, "detail"));
    const suggestion = streamingText(objectField(item.entries, "suggestion"));
    if (!severity && !path && line === undefined && !title && !detail && !suggestion) return;
    findings.push({
      index,
      ...(severity ? { severity } : {}),
      ...(path ? { path } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(title ? { title } : {}),
      ...(detail ? { detail } : {}),
      ...(suggestion ? { suggestion } : {}),
    });
  });
  return findings;
}

/** Parses the cumulative review content stream into a stable, structured Live draft. */
export function buildLiveDraft(contentRaw: string): LiveDraft {
  if (!contentRaw.trim()) {
    return { structured: false, summary: "", findings: [], pending: false, complete: false, hasContent: false };
  }
  const root = parsePartialJson(contentRaw);
  if (root?.kind === "object") {
    const summary = streamingText(objectField(root.entries, "summary")) ?? "";
    const findings = extractFindings(objectField(root.entries, "findings"));
    return {
      structured: true,
      summary,
      findings,
      pending: !root.closed,
      complete: root.closed,
      hasContent: Boolean(summary || findings.length),
    };
  }
  if (root) {
    // A valid but non-object JSON value: never expose raw tokens as draft prose.
    return { structured: true, summary: "", findings: [], pending: !root.closed, complete: root.closed, hasContent: false };
  }
  const trimmed = contentRaw.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith("```")) {
    // Incomplete structured output: wait for parseable fields, never show braces or keys.
    return { structured: true, summary: "", findings: [], pending: true, complete: false, hasContent: false };
  }
  const prose = normalizeProse(contentRaw);
  const summary = prose.paragraphs.join("\n\n").trim();
  return {
    structured: false,
    summary,
    findings: [],
    pending: prose.pending,
    complete: false,
    hasContent: Boolean(summary),
  };
}

/**
 * Readable notes from the model's reasoning stream.
 *
 * Reasoning is a raw scratchpad: code fences, half-written snippets, escaped
 * strings and an unfinished trailing sentence. A note is only ever a complete
 * line (or complete sentences of a line) of prose the model actually wrote,
 * with markdown markers removed. Anything that looks like code is skipped, never
 * rewritten, so the notes stay a faithful subset of the raw text.
 */
export interface ReasoningDigest {
  notes: string[];
  files: string[];
}

const NOTE_MAX_CHARS = 280;
const FENCE = /^\s*(```|~~~)/;
const CODE_START = /^(?:const|let|var|function|import|export|return|await|async|class|interface|type|def|elif|fn|pub|if\s*\(|for\s*\(|while\s*\(|switch\s*\(|it\(|test\(|describe\(|expect\(|[}\])]|<\/?[a-zA-Z!]|\/\/|\/\*|#include|\$ )/;
const FILE_PATH = /(?<![\w@/.-])((?:[\w.-]+\/)*[\w-][\w.-]*\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|swift|rb|php|cs|c|cc|cpp|h|hpp|vue|svelte|css|scss|html|md|mdx|json|ya?ml|toml|sql|sh))(?![\w/-])/g;

function looksLikeCode(line: string) {
  if (CODE_START.test(line)) return true;
  // Escaped newlines/tabs/quotes mean the model is quoting string literals.
  if (/\\[ntr"']/.test(line)) return true;
  if ((line.match(/`/g)?.length ?? 0) % 2 === 1) return true;
  const prose = line.replace(/`[^`]*`/g, "x");
  // Unbalanced brackets or quotes mean the line is a fragment of a larger snippet.
  for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]] as const) {
    if (prose.split(open).length !== prose.split(close).length) return true;
  }
  if ((prose.match(/"/g)?.length ?? 0) % 2 === 1 || /->|=>/.test(prose)) return true;
  const symbols = prose.match(/[{}[\]();=<>|&$\\]/g)?.length ?? 0;
  return symbols / Math.max(prose.length, 1) > 0.05 || /;\s*$/.test(prose);
}

function cleanMarkdown(line: string) {
  return line
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^(?:[-*+•]|\d{1,3}[.)])\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .trim()
    .replace(/:$/, "")
    .trim();
}

/** A line becomes one note; an overlong line keeps only its leading complete sentences. */
function toNote(line: string) {
  if (line.length <= NOTE_MAX_CHARS) return line;
  let note = "";
  for (const match of line.matchAll(/[^.!?…]+[.!?…]+(?:["'”’)\]]*)(?=\s|$)/g)) {
    const next = `${note}${match[0]}`;
    if (next.trim().length > NOTE_MAX_CHARS) break;
    note = next;
  }
  return note.trim() ? `${note.trim()} …` : undefined;
}

export function digestReasoning(raw: string, { truncated = false }: { truncated?: boolean } = {}): ReasoningDigest {
  let text = normalizeNewlines(raw);
  if (truncated) {
    // The worker drops the oldest text, so the window can start mid-sentence or mid-fence.
    const paragraph = text.indexOf("\n\n");
    text = paragraph >= 0 ? text.slice(paragraph + 2) : "";
  }
  // Only complete lines, plus complete sentences of the line still being written.
  const lastNewline = text.lastIndexOf("\n");
  const tail = text.slice(lastNewline + 1);
  const tailCut = lastSentenceCut(tail);
  const stable = text.slice(0, lastNewline + 1) + tail.slice(0, tailCut);

  const notes: string[] = [];
  const fileOrder: string[] = [];
  let inFence = false;
  for (const rawLine of stable.split("\n")) {
    if (FENCE.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const line = cleanMarkdown(rawLine);
    if (!line || looksLikeCode(line)) continue;
    const files = [...line.matchAll(FILE_PATH)].map((match) => match[1]!);
    const words = line.replace(/`[^`]*`/g, "x").split(/\s+/).filter(Boolean).length;
    if (words < 3 && files.length === 0) continue;
    const note = toNote(line);
    if (!note) continue;
    notes.push(note);
    for (const file of files) {
      const existing = fileOrder.indexOf(file);
      if (existing >= 0) fileOrder.splice(existing, 1);
      fileOrder.push(file);
    }
  }
  return { notes, files: fileOrder.reverse() };
}

/** Splits a note into plain text and `inline code` runs for rendering. */
export function noteSegments(note: string) {
  return note.split(/(`[^`]+`)/).filter(Boolean).map((part) => (
    part.startsWith("`") && part.endsWith("`") && part.length > 2
      ? { code: true, text: part.slice(1, -1) }
      : { code: false, text: part }
  ));
}

export function formatElapsed(milliseconds: number) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

/** Compact m:ss clock for timeline offsets. */
export function formatClock(milliseconds: number) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  return `${minutes}:${String(totalSeconds % 60).padStart(2, "0")}`;
}
