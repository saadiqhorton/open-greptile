/**
 * Turns cumulative live model streams into stable, readable paragraphs.
 * Only complete sentences, lines or paragraphs are exposed; a trailing partial
 * stream chunk stays buffered until it reaches a safe boundary. Cumulative
 * snapshots mean the same input always produces the same output (no duplicate
 * or chunk artifacts).
 */

export interface StableProse {
  paragraphs: string[];
  pending: boolean;
}

export interface ContentParagraph {
  label: string;
  text: string;
}

export interface NormalizedContent {
  paragraphs: ContentParagraph[];
  pending: boolean;
  structured: boolean;
}

export interface LiveTraceParagraph {
  kind: "reasoning" | "content";
  label: string;
  text: string;
}

export interface LiveTrace {
  reasoning: StableProse;
  content: NormalizedContent;
  paragraphs: LiveTraceParagraph[];
  pending: boolean;
}

const SENTENCE_END = /[.!?…](?:["'”’)\]]*)(?=\s|$)/g;
const FIELD_LABELS: Record<string, string> = {
  summary: "Summary",
  title: "Finding",
  body: "Finding detail",
  suggestion: "Suggestion",
};

function normalizeNewlines(value: string) {
  return value.replace(/\r\n?/g, "\n");
}

function splitParagraphs(value: string) {
  return normalizeNewlines(value)
    .split(/\n[ \t]*\n+/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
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

interface ScannedString {
  key: string;
  value: string;
  closed: boolean;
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

/** Scans string values in partial or complete JSON, associating them with their object key. */
function scanJsonStringFields(raw: string): ScannedString[] {
  const fields: ScannedString[] = [];
  let index = 0;
  let lastKey: string | undefined;
  while (index < raw.length) {
    if (raw[index] !== "\"") {
      index++;
      continue;
    }
    const scanned = decodeJsonString(raw, index + 1);
    if (scanned.closed) {
      let after = scanned.end;
      while (after < raw.length && /\s/.test(raw[after]!)) after++;
      if (raw[after] === ":") {
        lastKey = scanned.value;
        index = after + 1;
        continue;
      }
      if (lastKey && lastKey in FIELD_LABELS) {
        fields.push({ key: lastKey, value: scanned.value, closed: true });
      }
      lastKey = undefined;
      index = scanned.end;
      continue;
    }
    if (lastKey && lastKey in FIELD_LABELS) {
      fields.push({ key: lastKey, value: scanned.value, closed: false });
    }
    break;
  }
  return fields;
}

/** Stable readable paragraphs from the final model content (usually streaming JSON). */
export function normalizeContent(raw: string): NormalizedContent {
  if (!raw.trim()) return { paragraphs: [], pending: false, structured: false };
  const fields = scanJsonStringFields(raw);
  if (fields.length > 0) {
    const paragraphs: ContentParagraph[] = [];
    let pending = false;
    for (const field of fields) {
      const label = FIELD_LABELS[field.key]!;
      if (field.closed) {
        for (const text of splitParagraphs(field.value)) paragraphs.push({ label, text });
      } else {
        const stable = normalizeProse(field.value);
        for (const text of stable.paragraphs) paragraphs.push({ label, text });
        pending = pending || stable.pending || !field.closed;
      }
    }
    if (fields.some((field) => !field.closed)) pending = true;
    return { paragraphs, pending, structured: true };
  }
  const trimmed = raw.trimStart();
  const looksStructured = trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith("```");
  if (looksStructured) {
    // Never surface raw braces, keys or partial JSON tokens as prose.
    return { paragraphs: [], pending: trimmed.length > 0, structured: true };
  }
  const prose = normalizeProse(raw);
  return {
    paragraphs: prose.paragraphs.map((text) => ({ label: "Model", text })),
    pending: prose.pending,
    structured: false,
  };
}

export function buildLiveTrace(reasoningRaw: string, contentRaw: string): LiveTrace {
  const reasoning = normalizeProse(reasoningRaw);
  const content = normalizeContent(contentRaw);
  const paragraphs: LiveTraceParagraph[] = [
    ...reasoning.paragraphs.map((text) => ({ kind: "reasoning" as const, label: "Thinking", text })),
    ...content.paragraphs.map(({ label, text }) => ({ kind: "content" as const, label, text })),
  ];
  return { reasoning, content, paragraphs, pending: reasoning.pending || content.pending };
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
