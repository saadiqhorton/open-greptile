// Read-only snapshot builder for the local OpenGreptile progress surface.
//
// Exactly two files are read: the orchestrator-written runtime JSON
// (.data/parity-progress/runtime.json) and the parity matrix markdown. Nothing is
// executed, no repository tree is walked, and no environment values are read.
// Malformed input is reported in `diagnostics`; when a file was readable earlier the
// last good data is served again with `stale: true` instead of inventing activity.

import { lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DEFAULT_RUNTIME_PATH = ".data/parity-progress/runtime.json";
export const DEFAULT_MATRIX_PATH = ".agentic/spec/parity-matrix.md";

const MAX_RUNTIME_BYTES = 2 * 1024 * 1024;
const MAX_MATRIX_BYTES = 8 * 1024 * 1024;
const MAX_MATRIX_ROWS = 5000;
const MAX_AGENTS = 64;
const MAX_CHECKS = 200;
const MAX_EVENTS = 200;
const MAX_BLOCKERS = 50;
const MAX_OWNED_PATHS = 50;
const MAX_DIAGNOSTICS = 24;
const FULL_TEXT_LIMIT = 1000;

const STATUSES = ["todo", "pass", "excluded", "blocked"];
const AGENT_STATES = new Set(["running", "completed", "failed", "blocked"]);
const CHECK_STATES = new Set(["running", "passed", "failed", "not_run"]);

export function resolvePaths(options = {}) {
  const root = options.root ? resolve(options.root) : PROJECT_ROOT;
  return {
    root,
    runtimePath: resolve(root, options.runtimePath ?? DEFAULT_RUNTIME_PATH),
    matrixPath: resolve(root, options.matrixPath ?? DEFAULT_MATRIX_PATH),
  };
}

function cleanText(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function clampText(value, max) {
  const text = cleanText(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

function trimTitle(value, max) {
  const text = cleanText(value);
  if (text.length <= max) return text;
  const cut = text.slice(0, Math.max(1, max - 1));
  const space = cut.lastIndexOf(" ");
  const head = space > max * 0.6 ? cut.slice(0, space) : cut;
  return `${head.trimEnd()}…`;
}

function asIso(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const time = Date.parse(text);
  if (Number.isNaN(time)) return null;
  return new Date(time).toISOString();
}

function emptyCounts() {
  return { todo: 0, pass: 0, excluded: 0, blocked: 0, total: 0 };
}

function emptyMatrix() {
  return { counts: emptyCounts(), rows: [] };
}

function defaultRun() {
  return { branch: null, orchestrator: null, workers: null, phase: null, wave: null, maxWaves: null };
}

// Unescapes `\|` to `|` and `\\` to `\` inside one cell.
function unescapeCell(cell) {
  let out = "";
  for (let index = 0; index < cell.length; index += 1) {
    const character = cell[index];
    if (character === "\\" && index + 1 < cell.length) {
      const next = cell[index + 1];
      if (next === "|" || next === "\\") {
        out += next;
        index += 1;
        continue;
      }
    }
    out += character;
  }
  return out;
}

// Splits one markdown table row into cells. A pipe is a separator only when it is not
// preceded by an odd number of backslashes, so escaped `\|` stays inside its cell.
function splitTableRow(line) {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  let trailingBackslashes = 0;
  for (let index = text.length - 1; index >= 0 && text[index] === "\\"; index -= 1) trailingBackslashes += 1;
  if (text.endsWith("|") && trailingBackslashes % 2 === 0) text = text.slice(0, -1);

  const cells = [];
  let current = "";
  let backslashes = 0;
  for (const character of text) {
    if (character === "|" && backslashes % 2 === 0) {
      cells.push(current);
      current = "";
      backslashes = 0;
      continue;
    }
    if (character === "\\") backslashes += 1;
    else backslashes = 0;
    current += character;
  }
  cells.push(current);
  return cells.map((cell) => unescapeCell(cell.trim())).map((cell) => cell.trim());
}

export function parseMatrix(markdown, options = {}) {
  const maxRows = Number.isFinite(options.maxRows) && options.maxRows > 0 ? Math.floor(options.maxRows) : MAX_MATRIX_ROWS;
  const diagnostics = [];
  const seen = new Set();
  const note = (message) => {
    const text = clampText(message, 240);
    if (!text || seen.has(text)) return;
    if (diagnostics.length >= MAX_DIAGNOSTICS) return;
    seen.add(text);
    diagnostics.push(text);
  };

  const counts = emptyCounts();
  const rows = [];
  if (typeof markdown !== "string") {
    note("matrix has no readable text");
    return { counts, rows, diagnostics };
  }

  let columns = null;
  let skipped = 0;

  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    const heading = /^#{1,6}\s+(.*)$/.exec(trimmed);
    if (heading) {
      columns = null;
      continue;
    }
    if (!trimmed.startsWith("|")) {
      columns = null;
      continue;
    }
    const cells = splitTableRow(trimmed);
    if (cells.length === 0 || cells.every((cell) => cell === "")) continue;
    const lowered = cells.map((cell) => cell.toLowerCase());
    const idIndex = lowered.indexOf("id");
    const featureIndex = lowered.indexOf("feature");
    const statusIndex = lowered.indexOf("status");
    const notesIndex = lowered.indexOf("notes");
    if (idIndex >= 0 && featureIndex >= 0 && statusIndex >= 0) {
      columns = { id: idIndex, feature: featureIndex, status: statusIndex, notes: notesIndex };
      continue;
    }
    if (!columns) continue;
    if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;

    const needed = Math.max(columns.id, columns.feature, columns.status, columns.notes);
    if (cells.length <= needed) {
      skipped += 1;
      continue;
    }
    if (rows.length >= maxRows) {
      note(`matrix has more than ${maxRows} rows; the rest are not shown`);
      break;
    }

    const featureFull = clampText(cells[columns.feature], FULL_TEXT_LIMIT);
    const notesFull = columns.notes >= 0 ? clampText(cells[columns.notes], FULL_TEXT_LIMIT) : "";
    const rawStatus = clampText(cells[columns.status], 40).toLowerCase();
    const status = STATUSES.includes(rawStatus) ? rawStatus : rawStatus || "unknown";
    if (!STATUSES.includes(status)) note(`matrix has a row with unknown status "${rawStatus || "(empty)"}"`);
    else counts[status] += 1;
    counts.total += 1;

    rows.push({
      id: clampText(cells[columns.id], 40) || `row-${rows.length + 1}`,
      feature: trimTitle(featureFull, 160),
      featureFull,
      status,
      notes: trimTitle(notesFull, 400),
      notesFull,
    });
  }

  if (skipped > 0) note(`${skipped} matrix row${skipped === 1 ? "" : "s"} skipped because of missing cells`);
  if (rows.length === 0) note("matrix has no table rows");
  return { counts, rows, diagnostics };
}

function readTextFile(path, maxBytes, root) {
  try {
    // lstat, not stat: a symlink planted at the fixed path must not redirect this reader
    // at some other file on the machine.
    const stats = lstatSync(path);
    if (!stats.isFile()) return { error: "is not a regular file" };
    if (stats.size > maxBytes) return { error: `is larger than ${Math.floor(maxBytes / (1024 * 1024))} MiB` };
    const text = readFileSync(path, "utf8");
    // A leading BOM would break both JSON.parse and the first table header.
    return { text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
  } catch (error) {
    if (error && error.code === "ENOENT") return { missing: true };
    const code = error && typeof error.code === "string" ? error.code : "error";
    let message = error && typeof error.message === "string" ? error.message : String(error);
    if (root && root !== "/") message = message.split(root).join(".");
    message = message.replace(/\s+/g, " ").trim();
    return { error: clampText(`${code}: ${message}`, 200) };
  }
}

// Returns { values, fatal }. `fatal` marks a payload that cannot be trusted to describe the
// run at all: not a JSON object, or no usable `updatedAt` (the one field the contract makes
// mandatory). The caller then re-serves the last good snapshot with `stale`. Everything
// else is field-level: the bad field is dropped, the rest stays live, and the problem is
// reported in `diagnostics`.
function normalizeRuntime(raw, note) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    note("runtime.json must contain a JSON object");
    return { values: null, fatal: true };
  }
  if (!asIso(raw.updatedAt)) {
    note(raw.updatedAt === undefined || raw.updatedAt === null ? "updatedAt is missing" : "updatedAt is not a valid ISO timestamp");
    return { values: null, fatal: true };
  }

  const readText = (value, max, field) => {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
      note(`${field} must be a string`);
      return null;
    }
    return clampText(value, max) || null;
  };
  const readCount = (value, field) => {
    if (value === undefined || value === null) return null;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      note(`${field} must be a non-negative number`);
      return null;
    }
    return Math.floor(value);
  };
  const readWorkers = (value, field) => {
    if (value === undefined || value === null) return null;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
    if (typeof value === "string") {
      const text = clampText(value, 160);
      return text || null;
    }
    note(`${field} must be a non-negative number or a short description`);
    return null;
  };
  const readTimestamp = (value, field) => {
    if (value === undefined || value === null) return null;
    const iso = asIso(value);
    if (!iso) note(`${field} is not a valid ISO timestamp`);
    return iso;
  };

  const values = {
    updatedAt: readTimestamp(raw.updatedAt, "updatedAt"),
    run: defaultRun(),
    agents: [],
    checks: [],
    events: [],
    blockers: [],
  };

  if (raw.run !== undefined && raw.run !== null) {
    if (typeof raw.run !== "object" || Array.isArray(raw.run)) {
      note("run must be an object");
    } else {
      values.run = {
        branch: readText(raw.run.branch, 200, "run.branch"),
        orchestrator: readText(raw.run.orchestrator, 120, "run.orchestrator"),
        workers: readWorkers(raw.run.workers, "run.workers"),
        phase: readText(raw.run.phase, 80, "run.phase"),
        wave: readCount(raw.run.wave, "run.wave"),
        maxWaves: readCount(raw.run.maxWaves, "run.maxWaves"),
      };
    }
  }

  let truncatedPaths = 0;
  if (raw.agents !== undefined && raw.agents !== null) {
    if (!Array.isArray(raw.agents)) {
      note("agents must be an array");
    } else {
      if (raw.agents.length > MAX_AGENTS) note(`agents are capped to the first ${MAX_AGENTS}`);
      for (const [index, entry] of raw.agents.slice(0, MAX_AGENTS).entries()) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          note(`agents[${index}] must be an object`);
          continue;
        }
        const id = readText(entry.id, 120, `agents[${index}].id`);
        if (!id) {
          note(`agents[${index}] has no id`);
          continue;
        }
        const rawState = typeof entry.state === "string" ? entry.state.trim().toLowerCase() : "";
        if (!AGENT_STATES.has(rawState)) {
          note(`agents[${index}].state must be running, completed, failed or blocked`);
        }
        const ownedPaths = [];
        if (Array.isArray(entry.ownedPaths)) {
          for (const item of entry.ownedPaths.slice(0, MAX_OWNED_PATHS)) {
            if (typeof item !== "string") continue;
            const owned = clampText(item, 300);
            if (owned) ownedPaths.push(owned);
          }
          if (entry.ownedPaths.length > MAX_OWNED_PATHS) truncatedPaths += 1;
        } else if (entry.ownedPaths !== undefined && entry.ownedPaths !== null) {
          note(`agents[${index}].ownedPaths must be an array`);
        }
        values.agents.push({
          id,
          name: readText(entry.name, 120, `agents[${index}].name`) ?? id,
          model: readText(entry.model, 120, `agents[${index}].model`),
          state: AGENT_STATES.has(rawState) ? rawState : "unknown",
          startedAt: readTimestamp(entry.startedAt, `agents[${index}].startedAt`),
          finishedAt: readTimestamp(entry.finishedAt, `agents[${index}].finishedAt`),
          summary: readText(entry.summary, 400, `agents[${index}].summary`),
          ownedPaths,
        });
      }
    }
  }

  if (truncatedPaths > 0) {
    note(`ownedPaths are capped to ${MAX_OWNED_PATHS} per agent (${truncatedPaths} agent${truncatedPaths === 1 ? "" : "s"} truncated)`);
  }

  if (raw.checks !== undefined && raw.checks !== null) {
    if (!Array.isArray(raw.checks)) {
      note("checks must be an array");
    } else {
      if (raw.checks.length > MAX_CHECKS) note(`checks are capped to the first ${MAX_CHECKS}`);
      for (const [index, entry] of raw.checks.slice(0, MAX_CHECKS).entries()) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          note(`checks[${index}] must be an object`);
          continue;
        }
        const id = readText(entry.id, 120, `checks[${index}].id`);
        if (!id) {
          note(`checks[${index}] has no id`);
          continue;
        }
        const rawState = typeof entry.state === "string" ? entry.state.trim().toLowerCase() : "";
        if (!CHECK_STATES.has(rawState)) {
          note(`checks[${index}].state must be running, passed, failed or not_run`);
        }
        values.checks.push({
          id,
          label: readText(entry.label, 160, `checks[${index}].label`) ?? id,
          state: CHECK_STATES.has(rawState) ? rawState : "unknown",
          at: readTimestamp(entry.at, `checks[${index}].at`),
          detail: readText(entry.detail, 300, `checks[${index}].detail`),
        });
      }
    }
  }

  if (raw.events !== undefined && raw.events !== null) {
    if (!Array.isArray(raw.events)) {
      note("events must be an array");
    } else {
      const start = Math.max(0, raw.events.length - MAX_EVENTS);
      if (start > 0) note(`events are capped to the latest ${MAX_EVENTS}`);
      for (let index = start; index < raw.events.length; index += 1) {
        const entry = raw.events[index];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          note(`events[${index}] must be an object`);
          continue;
        }
        const message = readText(entry.message, 500, `events[${index}].message`);
        if (!message) continue;
        values.events.push({
          at: readTimestamp(entry.at, `events[${index}].at`),
          type: readText(entry.type, 60, `events[${index}].type`) ?? "event",
          message,
        });
      }
    }
  }

  if (raw.blockers !== undefined && raw.blockers !== null) {
    if (!Array.isArray(raw.blockers)) {
      note("blockers must be an array");
    } else {
      if (raw.blockers.length > MAX_BLOCKERS) note(`blockers are capped to the first ${MAX_BLOCKERS}`);
      for (const [index, entry] of raw.blockers.slice(0, MAX_BLOCKERS).entries()) {
        if (typeof entry === "string") {
          const message = clampText(entry, 400);
          if (message) values.blockers.push({ id: `blocker-${index + 1}`, message });
          continue;
        }
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          note(`blockers[${index}] must be an object or string`);
          continue;
        }
        const message = readText(entry.message, 400, `blockers[${index}].message`);
        if (!message) continue;
        values.blockers.push({
          id: readText(entry.id, 120, `blockers[${index}].id`) ?? `blocker-${index + 1}`,
          message,
        });
      }
    }
  }

  return { values, fatal: false };
}

// Builds one snapshot. `previous` is the hidden state returned on an earlier snapshot
// (via snapshotState); it is only used to re-serve the last good data with stale flags.
export function buildSnapshot(options = {}) {
  const paths = resolvePaths(options);
  const previous = options.previous ?? null;
  const previousRuntime = previous && previous.runtime && previous.runtime.ready ? previous.runtime : null;
  const previousMatrix = previous && previous.matrix && previous.matrix.ready ? previous.matrix : null;

  const diagnostics = [];
  const seen = new Set();
  let suppressed = 0;
  const note = (scope, message) => {
    const text = clampText(message, 240);
    if (!text) return;
    const key = `${scope}\u0000${text}`;
    if (seen.has(key)) return;
    if (diagnostics.length >= MAX_DIAGNOSTICS) {
      suppressed += 1;
      return;
    }
    seen.add(key);
    diagnostics.push({ scope, message: text });
  };

  const reasons = [];
  const reasonSeen = new Set();
  const addReason = (message) => {
    if (reasonSeen.has(message)) return;
    reasonSeen.add(message);
    reasons.push(message);
  };

  let runtimeValues = null;
  let runtimeSource = "missing";
  const runtimeRead = readTextFile(paths.runtimePath, MAX_RUNTIME_BYTES, paths.root);

  if (runtimeRead.text !== undefined) {
    let parsed = false;
    let raw = null;
    try {
      raw = JSON.parse(runtimeRead.text);
      parsed = true;
    } catch {
      note("runtime", "runtime.json is not valid JSON");
    }
    if (parsed) {
      const normalized = normalizeRuntime(raw, (message) => note("runtime", message));
      if (normalized.values && !normalized.fatal) {
        runtimeValues = normalized.values;
        runtimeSource = "live";
      }
    }
    if (!runtimeValues && previousRuntime) {
      runtimeValues = previousRuntime.values;
      runtimeSource = "stale";
      addReason("runtime.json could not be used; showing the last snapshot");
    } else if (!runtimeValues) {
      // The file exists but cannot be trusted: report that, do not claim the orchestrator
      // has not written anything yet.
      runtimeSource = "invalid";
    }
  } else if (runtimeRead.missing) {
    if (previousRuntime) {
      runtimeValues = previousRuntime.values;
      runtimeSource = "stale";
      addReason("runtime.json is missing; showing the last snapshot");
    }
  } else {
    note("runtime", `runtime.json ${runtimeRead.error}`);
    if (previousRuntime) {
      runtimeValues = previousRuntime.values;
      runtimeSource = "stale";
      addReason("runtime.json could not be read; showing the last snapshot");
    } else {
      runtimeSource = "invalid";
    }
  }

  let matrix = emptyMatrix();
  let matrixSource = "missing";
  const matrixRead = readTextFile(paths.matrixPath, MAX_MATRIX_BYTES, paths.root);

  if (matrixRead.text !== undefined) {
    const parsed = parseMatrix(matrixRead.text);
    for (const message of parsed.diagnostics) note("matrix", message);
    if (parsed.rows.length === 0 && previousMatrix && previousMatrix.rows.length > 0) {
      matrix = { counts: previousMatrix.counts, rows: previousMatrix.rows };
      matrixSource = "stale";
      addReason("parity matrix has no rows; showing the last snapshot");
    } else {
      matrix = { counts: parsed.counts, rows: parsed.rows };
      matrixSource = "live";
    }
  } else if (matrixRead.missing) {
    if (previousMatrix) {
      matrix = { counts: previousMatrix.counts, rows: previousMatrix.rows };
      matrixSource = "stale";
      addReason("parity matrix is missing; showing the last snapshot");
    }
  } else {
    note("matrix", `parity matrix ${matrixRead.error}`);
    if (previousMatrix) {
      matrix = { counts: previousMatrix.counts, rows: previousMatrix.rows };
      matrixSource = "stale";
      addReason("parity matrix could not be read; showing the last snapshot");
    }
  }

  if (suppressed > 0) diagnostics.push({ scope: "snapshot", message: `${suppressed} further problem(s) suppressed` });

  const snapshot = {
    updatedAt: runtimeValues && runtimeValues.updatedAt ? runtimeValues.updatedAt : null,
    generatedAt: new Date().toISOString(),
    stale: reasons.length > 0,
    staleReason: reasons.length > 0 ? reasons.join("; ") : null,
    waiting: runtimeSource === "missing",
    run: runtimeValues ? runtimeValues.run : defaultRun(),
    agents: runtimeValues ? runtimeValues.agents : [],
    checks: runtimeValues ? runtimeValues.checks : [],
    events: runtimeValues ? runtimeValues.events : [],
    blockers: runtimeValues ? runtimeValues.blockers : [],
    matrix: { counts: matrix.counts, rows: matrix.rows },
    sources: { runtime: runtimeSource, matrix: matrixSource },
    diagnostics,
  };

  const state = {
    runtime: runtimeValues ? { ready: true, values: runtimeValues } : { ready: false },
    matrix:
      matrixSource === "missing"
        ? { ready: false }
        : { ready: true, counts: matrix.counts, rows: matrix.rows },
  };
  Object.defineProperty(snapshot, "state", { value: state, enumerable: false, configurable: true });

  return snapshot;
}

export function snapshotState(snapshot) {
  return snapshot && snapshot.state ? snapshot.state : null;
}

// Stable identity of a snapshot for change detection: the wall clock of the build and
// the internal state are not part of it.
export function snapshotFingerprint(snapshot) {
  const { generatedAt: _generatedAt, ...rest } = snapshot;
  return JSON.stringify(rest);
}

export class SnapshotStore {
  constructor(options = {}) {
    this.options = {
      root: options.root,
      runtimePath: options.runtimePath,
      matrixPath: options.matrixPath,
    };
    this.state = null;
    this.snapshot = null;
  }

  paths() {
    return resolvePaths(this.options);
  }

  refresh() {
    const snapshot = buildSnapshot({ ...this.options, previous: this.state });
    this.state = snapshotState(snapshot);
    this.snapshot = snapshot;
    return snapshot;
  }

  current() {
    return this.snapshot;
  }
}
