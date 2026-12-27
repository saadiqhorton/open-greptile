// OpenGreptile live progress client. Read-only: it never posts anything.
// Every value from the snapshot is rendered with textContent; no markup is interpolated.
const PAGE_SIZE = 50;
const LOAD_STEP = 50;
const EVENTS_STEP = 25;
const EVENTS_START = 25;
const MATRIX_STATUSES = ["pass", "todo", "blocked", "excluded"];
const MATRIX_LABELS = { all: "All", pass: "Pass", todo: "To do", blocked: "Blocked", excluded: "Excluded" };
const AGENT_STATES = new Set(["running", "completed", "failed", "blocked"]);
const CHECK_STATES = new Set(["running", "passed", "failed", "not_run"]);

const state = {
  snapshot: null,
  receivedAt: 0,
  connection: "connecting",
  attempts: 0,
  retryTimer: 0,
  source: null,
  matrixQuery: "",
  matrixStatus: "all",
  matrixVisible: PAGE_SIZE,
  eventsVisible: EVENTS_START,
  filtersSignature: "",
  signatures: {},
  readErrorShown: false,
  noticeKey: "",
  fetchFailed: false,
  proofs: null,
  proofsError: "",
  proofsRequest: null,
  proofsLoadedAt: 0,
};

const PROOF_KINDS = new Set(["image", "video"]);
// Only the two MIME types this gallery curates; a manifest entry that claims anything else
// is shown as text rather than embedded.
const PROOF_MEDIA = new Set(["image/png", "image/webp", "video/webm"]);
const PROOF_UNAVAILABLE = {
  missing: "File is not present on this machine.",
  symlink: "Refused: the entry is a symlink, not the curated file.",
  not_regular: "Refused: the entry is not a regular file.",
  too_large: "Refused: the file is larger than the 8 MiB gallery limit.",
  unreadable: "File exists but could not be read.",
};

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function text(value) {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(", ");
  if (typeof value === "object") return "";
  return String(value);
}

function number(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function time(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return date.toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return date.toISOString().slice(11, 19);
  }
}

// Same clock time as time(); the day is added when the stamp is not from today.
function eventTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const clock = time(value);
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return clock;
  try {
    return `${date.toLocaleDateString(undefined, { month: "short", day: "2-digit" })} ${clock}`;
  } catch {
    return date.toISOString().slice(0, 16).replace("T", " ");
  }
}

function dateTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return date.toLocaleString(undefined, { hour12: false, year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return date.toISOString();
  }
}

function age(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${String(hours % 24).padStart(2, "0")}h`;
}

function hash(value) {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function list(values) {
  return Array.isArray(values) ? values.filter((value) => value !== null && value !== undefined && value !== "") : [];
}
function runtimeUnknown(snapshot) {
  return Boolean(snapshot && snapshot.sources && snapshot.sources.runtime === "invalid");
}


// The matrix writes "-" (or "—") for an empty cell; do not show it as a note.
function noteText(value) {
  const plain = text(value).trim();
  return plain === "-" || plain === "—" ? "" : plain;
}

function statusCounts(rows) {
  const counts = { pass: 0, todo: 0, blocked: 0, excluded: 0, total: rows.length };
  for (const row of rows) {
    if (row && typeof row.status === "string" && row.status in counts) counts[row.status] += 1;
  }
  return counts;
}

function emptyItem(message) {
  return el("li", "empty", message);
}

// ---- Connection and freshness -------------------------------------------------

function setConnection(mode) {
  state.connection = mode;
  const wrap = $("connection");
  const label = $("connection-text");
  wrap.dataset.state = mode;
  $("retry").hidden = mode === "open";
  if (mode === "open") label.textContent = "Live";
  else if (mode === "connecting") label.textContent = state.attempts > 0 ? "Reconnecting…" : "Connecting…";
  else label.textContent = "Disconnected";
  renderFreshness();
}

function renderFreshness() {
  const node = $("freshness");
  const snapshot = state.snapshot;
  if (!snapshot) {
    const down = state.connection === "closed" || state.fetchFailed;
    const retrying = !down && state.connection === "connecting" && state.attempts > 0;
    node.dataset.stale = down ? "true" : "false";
    node.textContent = down
      ? "No snapshot yet. The progress server is not responding."
      : retrying
        ? "No snapshot yet — reconnecting…"
        : "Waiting for the first snapshot…";
    node.title = "";
    return;
  }

  const updated = time(snapshot.updatedAt);
  const measured = Date.parse(snapshot.updatedAt);
  const parts = [];
  if (runtimeUnknown(snapshot)) parts.push("Runtime data unavailable; current run state is unknown");
  else if (snapshot.waiting === true) parts.push("Waiting for the orchestrator to write runtime.json");
  else if (!updated) parts.push("Snapshot has no run timestamp");
  else parts.push(`Run updated ${updated}${Number.isFinite(measured) ? ` · ${age(Math.max(0, Date.now() - measured))} ago` : ""}`);

  if (state.connection !== "open") parts.push("last known snapshot, stream disconnected");

  const stale = snapshot.stale === true || state.connection !== "open";
  if (snapshot.stale === true) parts.push(text(snapshot.staleReason) || "the source file is stale");
  node.dataset.stale = stale ? "true" : "false";
  node.textContent = parts.join(" · ");
  node.title = state.receivedAt ? `Received ${dateTime(state.receivedAt)}` : "";
}

function showNotice(message, kind, key) {
  const node = $("notice");
  if (!message) {
    if (!node.hidden) node.hidden = true;
    if (node.textContent) node.textContent = "";
    delete node.dataset.kind;
    state.noticeKey = "";
    return;
  }
  if (state.noticeKey === key && node.textContent === message) return;
  node.textContent = message;
  node.dataset.kind = kind || "info";
  // Errors interrupt; a server diagnostic is informational.
  node.setAttribute("role", kind === "error" ? "alert" : "status");
  node.hidden = false;
  state.noticeKey = key || "";
}

function clearNoticeFor(keys) {
  if (keys.includes(state.noticeKey)) showNotice("");
}

// ---- Rendering: run and agents -------------------------------------------------

function renderRun() {
  const snapshot = state.snapshot;
  const run = snapshot && typeof snapshot.run === "object" && snapshot.run ? snapshot.run : {};
  const waitingNote = snapshot && snapshot.waiting === true;
  const phaseId = $("run-phase");
  const fields = [
    ["run-phase", text(run.phase)],
    ["run-wave", waveText(run)],
    ["run-workers", text(run.workers)],
    ["run-branch", text(run.branch)],
    ["run-orchestrator", text(run.orchestrator)],
  ];
  for (const [id, value] of fields) {
    const node = $(id);
    node.textContent = value || "—";
    node.dataset.empty = value ? "false" : "true";
    node.title = value || "";
  }
  if (runtimeUnknown(snapshot) && !text(run.phase)) {
    phaseId.textContent = "Runtime state unknown";
    phaseId.dataset.empty = "false";
  } else if (waitingNote && !text(run.phase)) {
    phaseId.textContent = "Waiting for runtime.json";
    phaseId.dataset.empty = "false";
  }
}


function waveText(run) {
  const current = number(run.wave);
  const cap = number(run.maxWaves);
  if (current !== null && cap !== null) return `Wave ${current} of ${cap}`;
  if (current !== null) return `Wave ${current}`;
  if (cap !== null) return `Cap ${cap}`;
  return "";
}

function agentItem(agent) {
  const li = el("li", "agent");
  const rawState = text(agent.state).toLowerCase();
  const known = AGENT_STATES.has(rawState);
  const agentState = rawState || "unknown";
  li.dataset.state = known ? agentState : "unknown";

  const name = text(agent.name) || text(agent.id) || "Unnamed agent";
  li.append(el("span", "agent-name", name));

  const model = text(agent.model);
  // An unrecognised state is shown as reported rather than relabelled.
  const stateLabel = el("span", "agent-state", agentState);
  if (known) stateLabel.dataset.state = agentState;
  li.append(stateLabel);

  if (model) li.append(el("span", "agent-model", model));

  const started = text(agent.startedAt);
  const finished = text(agent.finishedAt);
  const metaBits = [];
  if (text(agent.id) && text(agent.id) !== name) metaBits.push(text(agent.id));
  if (started && time(started)) metaBits.push(`started ${time(started)}`);
  if (finished && time(finished)) metaBits.push(`finished ${time(finished)}`);
  const startMs = Date.parse(started);
  const endMs = finished ? Date.parse(finished) : Number.NaN;
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) metaBits.push(`took ${age(endMs - startMs)}`);
  if (metaBits.length) li.append(el("span", "agent-meta", metaBits.join(" · ")));

  const summary = text(agent.summary);
  if (summary) li.append(el("p", "agent-summary", summary));

  const paths = list(agent.ownedPaths).map(text).filter(Boolean);
  if (paths.length) {
    const wrap = el("div", "agent-paths");
    for (const path of paths) wrap.append(el("code", "path", path));
    li.append(wrap);
  }
  return li;
}

function renderAgents() {
  const agents = list(state.snapshot && state.snapshot.agents);
  const signature = state.snapshot ? hash(JSON.stringify(agents)) : "waiting";
  if (state.signatures.agents === signature) return;
  state.signatures.agents = signature;

  const active = [];
  const finished = [];
  for (const agent of agents) {
    const value = agent && typeof agent === "object" ? agent : {};
    if (text(value.state).toLowerCase() === "running") active.push(value);
    else finished.push(value);
  }
  // Running agents first, then most recently started.
  const byRecent = (a, b) => (Date.parse(text(b.startedAt)) || 0) - (Date.parse(text(a.startedAt)) || 0);
  active.sort(byRecent);
  finished.sort(byRecent);

  const activeList = $("agents-active");
  const doneList = $("agents-done");
  activeList.replaceChildren();
  doneList.replaceChildren();
  const unknown = runtimeUnknown(state.snapshot);
  if (!state.snapshot) {
    activeList.append(emptyItem("Waiting for the first snapshot…"));
    doneList.append(emptyItem("Waiting for the first snapshot…"));
    return;
  }
  const agentsReported = Array.isArray(state.snapshot.agents);
  if (active.length === 0) activeList.append(emptyItem(unknown ? "Runtime data unavailable; active agents are unknown." : agentsReported ? "No agents running right now." : "Active agents not yet reported."));
  else active.forEach((agent) => activeList.append(agentItem(agent)));
  if (finished.length === 0) doneList.append(emptyItem(unknown ? "Runtime data unavailable; completed agents are unknown." : agentsReported ? "No finished agents yet." : "Completed agents not yet reported."));
  else finished.forEach((agent) => doneList.append(agentItem(agent)));

  $("active-count").textContent = active.length ? String(active.length) : "";
  $("done-count").textContent = finished.length ? String(finished.length) : "";
  $("agents-count").textContent = agents.length ? `${agents.length} total` : unknown ? "Unknown" : "Not yet reported";
}

// ---- Checks and blockers -------------------------------------------------------

function renderChecks() {
  const checks = list(state.snapshot && state.snapshot.checks);
  const signature = state.snapshot ? hash(JSON.stringify(checks)) : "waiting";
  if (state.signatures.checks === signature) return;
  state.signatures.checks = signature;

  const node = $("checks-list");
  node.replaceChildren();
  if (!state.snapshot) { node.append(emptyItem("Waiting for the first snapshot…")); return; }
  if (checks.length === 0) node.append(emptyItem(runtimeUnknown(state.snapshot) ? "Runtime data unavailable; checks are unknown." : "No checks reported yet."));
  for (const check of checks) {
    const value = check && typeof check === "object" ? check : {};
    const li = el("li", "check");
    const rawState = text(value.state).toLowerCase();
    const known = CHECK_STATES.has(rawState);
    const checkState = rawState || "not_run";
    li.dataset.state = known ? checkState : "unknown";
    li.append(el("span", "check-label", text(value.label) || text(value.id) || "Unnamed check"));
    // Never invent a state: an unrecognised value is shown as reported.
    const badge = el("span", "check-state", checkState.replace(/_/g, " "));
    if (known) badge.dataset.state = checkState;
    li.append(badge);
    const meta = [];
    if (text(value.id) && text(value.id) !== text(value.label)) meta.push(text(value.id));
    const at = text(value.at);
    if (at && time(at)) meta.push(`at ${time(at)}`);
    const detail = text(value.detail);
    if (detail) meta.push(detail);
    if (meta.length) li.append(el("span", "check-detail", meta.join(" · ")));
    node.append(li);
  }
  $("checks-count").textContent = checks.length ? `${checks.length} reported` : runtimeUnknown(state.snapshot) ? "Unknown" : "Not yet reported";
}

function renderBlockers() {
  const blockers = list(state.snapshot && state.snapshot.blockers);
  const signature = state.snapshot ? hash(JSON.stringify(blockers)) : "waiting";
  if (state.signatures.blockers === signature) return;
  state.signatures.blockers = signature;

  const node = $("blockers-list");
  node.replaceChildren();
  if (!state.snapshot) { node.append(emptyItem("Waiting for the first snapshot…")); return; }
  if (blockers.length === 0) { node.append(emptyItem(runtimeUnknown(state.snapshot) ? "Runtime data unavailable; blockers are unknown." : "No blockers reported yet.")); $("blockers-count").textContent = runtimeUnknown(state.snapshot) ? "Unknown" : "Not yet reported"; return; }
  for (const blocker of blockers) {
    const value = blocker && typeof blocker === "object" ? blocker : {};
    const li = el("li", "blocker");
    li.append(el("p", "blocker-message", text(value.message) || text(value.id) || "Unnamed blocker"));
    const id = text(value.id);
    if (id) li.append(el("span", "blocker-id", id));
    node.append(li);
  }
  $("blockers-count").textContent = `${blockers.length} open`;
}

// ---- Events -------------------------------------------------------------------

function renderEvents() {
  const events = list(state.snapshot && state.snapshot.events);
  const availability = runtimeUnknown(state.snapshot) ? "unknown" : state.snapshot?.waiting ? "waiting" : "ready";
  const signature = state.snapshot ? `${availability}|${state.eventsVisible}|${hash(JSON.stringify(events))}` : "waiting";
  $("events-count").textContent = availability === "unknown" ? "Unknown" : events.length ? `${events.length} recorded` : "";
  const more = $("events-more");
  const remaining = Math.max(0, events.length - state.eventsVisible);
  more.hidden = !state.snapshot || remaining === 0;
  more.textContent = `Show ${Math.min(EVENTS_STEP, remaining)} earlier events`;
  if (state.signatures.events === signature) return;
  state.signatures.events = signature;

  const node = $("events-list");
  node.replaceChildren();
  if (!state.snapshot) { node.append(emptyItem("Waiting for the first snapshot…")); return; }
  if (events.length === 0) {
    node.append(emptyItem(availability === "unknown"
      ? "Runtime data unavailable; events are unknown."
      : availability === "waiting"
        ? "Events have not been reported yet."
        : "No run events yet. Events appear as the orchestrator starts tasks and checks."));
    return;
  }
  const visible = events.slice(-state.eventsVisible).reverse();
  for (const event of visible) {
    const value = event && typeof event === "object" ? event : {};
    const li = el("li", "event");
    const stamp = el("time", null, eventTime(value.at) || "—");
    if (text(value.at) && !Number.isNaN(Date.parse(value.at))) stamp.dateTime = new Date(value.at).toISOString();
    li.append(stamp);
    const body = el("div", "event-body");
    if (text(value.type)) body.append(el("span", "event-type", text(value.type)));
    body.append(el("p", "event-message", text(value.message) || "—"));
    li.append(body);
    li.title = dateTime(value.at);
    node.append(li);
  }
}

// ---- Matrix -------------------------------------------------------------------

function matrixData() {
  const matrix = state.snapshot && state.snapshot.matrix && typeof state.snapshot.matrix === "object" ? state.snapshot.matrix : null;
  const rows = list(matrix && matrix.rows).map((row) => (row && typeof row === "object" ? row : {})).map((row) => ({
    id: text(row.id),
    feature: text(row.feature),
    featureFull: text(row.featureFull) || text(row.feature),
    status: text(row.status).toLowerCase(),
    notes: noteText(row.notes),
    notesFull: noteText(row.notesFull) || noteText(row.notes),
  }));
  const reported = matrix && matrix.counts && typeof matrix.counts === "object" ? matrix.counts : null;
  const fallback = statusCounts(rows);
  const counts = { ...fallback };
  if (reported) {
    for (const key of ["todo", "pass", "excluded", "blocked", "total"]) {
      const value = number(reported[key]);
      if (value !== null) counts[key] = value;
    }
  }
  return { rows, counts };
}

function filteredRows(rows) {
  const query = state.matrixQuery.trim().toLowerCase();
  return rows.filter((row) => {
    if (state.matrixStatus !== "all" && row.status !== state.matrixStatus) return false;
    if (!query) return true;
    return row.id.toLowerCase().includes(query)
      || row.feature.toLowerCase().includes(query)
      || row.featureFull.toLowerCase().includes(query)
      || row.status.includes(query)
      || row.notes.toLowerCase().includes(query)
      || row.notesFull.toLowerCase().includes(query);
  });
}

function renderFilters(counts, total) {
  const present = MATRIX_STATUSES.filter((key) => counts[key] > 0);
  if (state.matrixStatus !== "all" && !present.includes(state.matrixStatus)) present.push(state.matrixStatus);
  const keys = ["all", ...MATRIX_STATUSES.filter((key) => present.includes(key))];
  const signature = keys.join("|");
  const node = $("matrix-filters");
  node.hidden = total === 0;
  if (signature !== state.filtersSignature) {
    const focusedStatus = document.activeElement && document.activeElement.closest
      ? document.activeElement.closest("#matrix-filters button")?.dataset.status
      : "";
    state.filtersSignature = signature;
    node.replaceChildren();
    for (const key of keys) {
      const button = el("button");
      button.type = "button";
      button.dataset.status = key;
      button.setAttribute("aria-pressed", state.matrixStatus === key ? "true" : "false");
      button.textContent = MATRIX_LABELS[key] || key;
      button.addEventListener("click", () => {
        state.matrixStatus = key;
        state.matrixVisible = PAGE_SIZE;
        syncFilterPressed();
        renderMatrix(true);
      });
      node.append(button);
    }
    if (focusedStatus && keys.includes(focusedStatus)) {
      node.querySelector(`[data-status="${focusedStatus}"]`)?.focus();
    }
  }
  for (const button of node.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", button.dataset.status === state.matrixStatus ? "true" : "false");
  }
}

function syncFilterPressed() {
  for (const button of $("matrix-filters").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", button.dataset.status === state.matrixStatus ? "true" : "false");
  }
}

function renderMatrix(force) {
  const { rows, counts } = matrixData();
  const total = rows.length;
  const countsNode = $("matrix-counts");
  countsNode.replaceChildren();
  countsNode.hidden = total === 0;
  if (total > 0) {
    for (const key of ["pass", "todo", "blocked", "excluded"]) {
      const span = el("span");
      span.dataset.status = key;
      span.append(el("b", null, String(counts[key] || 0)));
      span.append(document.createTextNode(MATRIX_LABELS[key] || key));
      countsNode.append(span);
    }
  }
  $("matrix-total").textContent = total ? `${total} rows` : "";
  $("matrix-tools").hidden = total === 0;

  renderFilters(counts, total);

  const filtered = filteredRows(rows);
  const shownCount = Math.min(state.matrixVisible, filtered.length);
  const shown = filtered.slice(0, shownCount);
  const tableWrap = $("matrix-table-wrap");
  const emptyNode = $("matrix-empty");
  const more = $("matrix-more");
  const summary = $("matrix-summary");

  if (!state.snapshot) {
    tableWrap.hidden = true;
    emptyNode.hidden = false;
    emptyNode.textContent = "Waiting for the first snapshot…";
    more.hidden = true;
    summary.textContent = "Waiting for the first snapshot…";
    $("matrix-foot").hidden = false;
    return;
  }

  if (total === 0) {
    tableWrap.hidden = true;
    emptyNode.hidden = false;
    emptyNode.textContent = "No parity rows yet. They appear once the matrix is read.";
    more.hidden = true;
    summary.textContent = "";
    $("matrix-foot").hidden = true;
    return;
  }
  $("matrix-foot").hidden = false;

  if (filtered.length === 0) {
    tableWrap.hidden = true;
    emptyNode.hidden = false;
    emptyNode.textContent = state.matrixQuery
      ? `No rows match “${state.matrixQuery}”. Clear the search or choose another status.`
      : `No rows with status ${MATRIX_LABELS[state.matrixStatus] || state.matrixStatus}.`;
    more.hidden = true;
    summary.textContent = `No rows shown of ${total} total.`;

    return;
  }

  tableWrap.hidden = false;
  emptyNode.hidden = true;

  const signature = `${state.matrixStatus}|${state.matrixQuery}|${shownCount}|${total}|${hash(shown.map((row) => `${row.id}\u0001${row.status}\u0001${row.notes}\u0001${row.feature}`).join("\u0002"))}`;
  if (force || state.signatures.matrix !== signature) {
    state.signatures.matrix = signature;
    const body = $("matrix-rows");
    body.replaceChildren();
    for (const row of shown) {
      const tr = el("tr");
      const id = el("td", "id", row.id || "—");
      // The full string stays in the DOM for screen readers, find-in-page and copying;
      // CSS clamps it to a few lines and the title shows the rest on hover.
      const feature = el("td", "feature");
      const featureText = row.featureFull || row.feature;
      feature.append(el("div", "clamp", featureText || "—"));
      if (featureText) feature.title = featureText;
      const status = el("td", "status", row.status || "—");
      if (row.status) status.dataset.status = row.status;
      // An empty note stays empty; the dash in the matrix means "nothing recorded".
      const notes = el("td", "notes");
      const notesText = row.notesFull || row.notes;
      if (notesText) notes.append(el("div", "clamp", notesText));
      if (notesText) notes.title = notesText;
      else notes.dataset.empty = "true";
      tr.append(id, feature, status, notes);
      body.append(tr);
    }
  }

  more.hidden = shownCount >= filtered.length;
  const remaining = filtered.length - shownCount;
  more.textContent = `Load ${Math.min(LOAD_STEP, remaining)} more rows`;
  const filtering = filtered.length !== total;
  const where = filtering
    ? `matching ${state.matrixQuery.trim() ? `“${state.matrixQuery.trim()}”` : MATRIX_LABELS[state.matrixStatus] || state.matrixStatus}`
    : "rows";
  summary.textContent = `Showing ${shownCount} of ${filtered.length} ${where}${filtering ? ` · ${total} total` : ""}.`;
}

// ---- Visual proofs -------------------------------------------------------------

// Only a same-origin /evidence/<id> URL from the manifest is ever put in src/href; a
// manifest that tried to send the page elsewhere is ignored rather than followed.
function proofUrl(value) {
  const raw = text(value);
  if (!/^\/evidence\/[a-z0-9][a-z0-9-]{0,63}$/.test(raw)) return "";
  return raw;
}

function formatBytes(value) {
  const bytes = number(value);
  if (bytes === null || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round(bytes / (1024 * 102.4)) / 10} MB`;
}

function proofCaptured(value) {
  const raw = text(value);
  if (!raw || !Number.isFinite(Date.parse(raw))) return "";
  return dateTime(raw);
}

function proofMedia(asset) {
  const url = proofUrl(asset.url);
  const kind = text(asset.kind).toLowerCase();
  const mediaType = text(asset.mediaType).toLowerCase();
  if (!url || !PROOF_KINDS.has(kind) || !PROOF_MEDIA.has(mediaType)) return null;
  const title = text(asset.title) || text(asset.id) || "Local capture";
  if (kind === "video") {
    const video = el("video");
    video.controls = true;
    video.preload = "metadata";
    video.playsInline = true;
    video.src = url;
    video.setAttribute("aria-label", title);
    // Shown only by a browser without WebM support, so the file stays reachable.
    const fallback = el("a", null, "Open the recording");
    fallback.href = url;
    video.append(fallback);
    return video;
  }
  const image = el("img");
  image.src = url;
  image.alt = title;
  image.loading = "lazy";
  image.decoding = "async";
  return image;
}

function proofItem(asset) {
  const value = asset && typeof asset === "object" ? asset : {};
  const id = text(value.id) || "capture";
  const title = text(value.title) || id;
  const description = text(value.description);
  const available = value.available === true && text(value.status) === "available";
  const url = proofUrl(value.url);
  const captured = proofCaptured(value.capturedAt);
  const status = text(value.status) || (available ? "available" : "missing");

  const li = el("li", "proof");
  li.dataset.available = available ? "true" : "false";
  li.dataset.id = id;

  const figure = el("figure", "proof-figure");
  if (available && url) {
    const media = proofMedia(value);
    if (media) {
      if (media.tagName === "IMG") {
        // Thumbnail links to the full-size file; a keyboard user reaches it with Tab and
        // the image keeps its own alt text.
        const link = el("a", "proof-media");
        link.href = url;
        link.append(media);
        figure.append(link);
      } else {
        const wrap = el("div", "proof-media proof-media-video");
        wrap.append(media);
        figure.append(wrap);
      }
    } else {
      const note = el("div", "proof-placeholder");
      note.append(el("span", null, "This entry cannot be previewed here; open the file directly."));
      if (url) {
        const link = el("a", null, "Open capture");
        link.href = url;
        note.append(link);
      }
      figure.append(note);
    }
  } else {
    const note = el("div", "proof-placeholder");
    note.append(el("span", null, PROOF_UNAVAILABLE[status] || "Capture is not available on this machine."));
    note.append(el("code", null, status));
    figure.append(note);
  }

  figure.append(el("figcaption", "proof-title", title));
  if (description) figure.append(el("p", "proof-description", description));

  const meta = [];
  const type = text(value.mediaType);
  if (type) meta.push(type);
  if (captured) meta.push(`captured ${captured}`);
  const bytes = formatBytes(value.bytes);
  if (bytes) meta.push(bytes);
  if (!available) meta.push("unavailable");
  if (meta.length) figure.append(el("p", "proof-meta", meta.join(" · ")));

  li.append(figure);
  return li;
}

function renderProofs() {
  const grid = $("proofs-grid");
  const summary = $("proofs-summary");
  const count = $("proofs-count");

  if (state.proofsError) {
    count.textContent = "";
    summary.dataset.state = "unavailable";
    summary.textContent = `Visual proofs are unavailable: ${state.proofsError}. Progress above is unaffected.`;
    const signature = `error|${state.proofsError}`;
    if (state.signatures.proofs === signature) return;
    state.signatures.proofs = signature;
    grid.replaceChildren(emptyItem("No captures to show. The gallery needs /api/proofs and its curated evidence files; progress above is unaffected."));
    return;
  }

  if (!state.proofs) {
    count.textContent = "";
    summary.dataset.state = "loading";
    summary.textContent = "Loading local captures…";
    return;
  }

  const assets = list(state.proofs.assets);
  const available = assets.filter((asset) => asset && asset.available === true).length;
  const signature = hash(JSON.stringify(assets.map((asset) => [
    text(asset && asset.id),
    text(asset && asset.status),
    text(asset && asset.capturedAt),
    number(asset && asset.bytes),
  ])));
  count.textContent = assets.length ? `${available} of ${assets.length}` : "";
  const note = text(state.proofs.note);
  summary.dataset.state = available === assets.length && assets.length > 0 ? "ready" : "unavailable";
  summary.textContent = assets.length === 0
    ? "The proof manifest lists no captures."
    : `${available} of ${assets.length} curated local captures available${note ? ` · ${note}` : ""}`;
  if (state.signatures.proofs === signature) return;
  state.signatures.proofs = signature;
  // A refresh must not throw a keyboard user back to the top of the page: remember which
  // capture held focus and restore it onto the same capture afterwards.
  const focusedProof = document.activeElement && document.activeElement.closest
    ? document.activeElement.closest("#proofs-grid .proof")
    : null;
  const focusedId = focusedProof ? focusedProof.dataset.id : "";
  grid.replaceChildren();
  if (assets.length === 0) {
    grid.append(emptyItem("The proof manifest lists no captures."));
    return;
  }
  for (const asset of assets) grid.append(proofItem(asset));
  if (focusedId) {
    // The id comes from the manifest, so it is matched by comparison rather than pasted
    // into a selector string.
    const target = Array.from(grid.children).find((node) => node.dataset && node.dataset.id === focusedId);
    const reachable = target ? target.querySelector("a, video") : null;
    if (reachable) reachable.focus();
  }
}

// One manifest read on startup, plus the bounded retry in refreshMissingProofs; the gallery
// has no stream and no polling timer of its own. The request is abortable and superseded by
// a newer load, and it never blocks progress.
async function fetchProofs() {
  if (state.proofsRequest) state.proofsRequest.abort();
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  state.proofsRequest = controller;
  try {
    const response = await fetch("/api/proofs", {
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: controller ? controller.signal : undefined,
    });
    if (!response.ok) throw new Error(`proof manifest returned ${response.status}`);
    const data = await response.json();
    if (controller && state.proofsRequest !== controller) return;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("proof manifest is not a JSON object");
    state.proofs = data;
    state.proofsError = "";
    state.proofsLoadedAt = Date.now();
  } catch (error) {
    if (controller && state.proofsRequest !== controller) return;
    if (error && error.name === "AbortError") return;
    state.proofs = null;
    state.proofsError = error instanceof Error ? error.message : String(error);
  } finally {
    // A superseded request must not clear the marker or repaint over its successor.
    if (!controller || state.proofsRequest === controller) {
      state.proofsRequest = null;
      renderProofs();
    }
  }
}

// A capture that was absent when the page loaded may be written later, so a progress
// snapshot retries the manifest at most once per half minute, and only while an entry is
// still unavailable. Everything else about the gallery stays static.
const PROOF_RETRY_MS = 30_000;

function refreshMissingProofs() {
  if (state.proofsRequest || !state.proofs || state.proofsError) return;
  const assets = list(state.proofs.assets);
  if (!assets.some((asset) => !asset || asset.available !== true)) return;
  if (Date.now() - state.proofsLoadedAt < PROOF_RETRY_MS) return;
  fetchProofs();
}

// ---- Snapshot plumbing ---------------------------------------------------------

function applySnapshot(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Progress snapshot is not a JSON object");
  state.fetchFailed = false;
  state.snapshot = data;
  state.receivedAt = Date.now();
  $("main").setAttribute("aria-busy", "false");
  state.readErrorShown = false;
  clearNoticeFor(["fetch-error", "stream-parse"]);
  renderRun();
  renderAgents();
  renderChecks();
  renderBlockers();
  renderEvents();
  renderMatrix(false);
  renderFreshness();
  refreshMissingProofs();
  const diagnostics = list(data.diagnostics);
  const messages = diagnostics.map((item) => text(item && item.message)).filter(Boolean);
  if (messages.length && !state.noticeKey.startsWith("fetch-error") && !state.noticeKey.startsWith("stream-parse")) {
    const joined = messages.join(" · ");
    showNotice(`Progress server reports: ${joined}`, "info", `diagnostic:${joined}`);
  } else if (!messages.length && state.noticeKey.startsWith("diagnostic:")) {
    showNotice("");
  }
}

async function fetchSnapshot() {
  const response = await fetch("/api/progress", { cache: "no-store", headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`Progress endpoint returned ${response.status}`);
  const data = await response.json();
  applySnapshot(data);
}

function connect() {
  if (state.retryTimer) { window.clearTimeout(state.retryTimer); state.retryTimer = 0; }
  if (state.source) state.source.close();
  setConnection("connecting");
  let source;
  try {
    source = new EventSource("/api/events");
  } catch (error) {
    setConnection("closed");
    showNotice(`Could not open the progress stream: ${error instanceof Error ? error.message : String(error)}. Retry when the local server is running.`, "error", "stream-parse");
    return;
  }
  state.source = source;

  source.onopen = () => {
    if (source !== state.source) return;
    const reconnected = state.attempts > 0;
    state.attempts = 0;
    setConnection("open");
    // A reconnect must not trust the last snapshot; a first open may beat the initial fetch.
    if (reconnected || !state.snapshot) fetchSnapshot().catch(() => {});
    // A gallery that failed while the server was down gets exactly one more bounded try.
    if (reconnected && !state.proofs) fetchProofs();
  };

  const onProgress = (event) => {
    if (source !== state.source) return;
    if (state.connection !== "open") setConnection("open");
    try {
      applySnapshot(JSON.parse(event.data));
    } catch {
      if (!state.readErrorShown) {
        state.readErrorShown = true;
        showNotice("The progress stream sent a message that could not be read. Showing the last good snapshot.", "error", "stream-parse");
      }
    }
  };

  source.addEventListener("progress", onProgress);
  source.addEventListener("diagnostic", (event) => {
    if (source !== state.source || !event.data) return;
    let message = "";
    try {
      const parsed = JSON.parse(event.data);
      message = text(parsed && parsed.message);
    } catch {
      message = text(event.data);
    }
    if (!message) return;
    if (state.noticeKey === "fetch-error" || state.noticeKey === "stream-parse") return;
    showNotice(`Progress server diagnostic: ${message}`, "info", `diagnostic:${message}`);
  });

  source.onerror = () => {
    if (source !== state.source) return;
    state.attempts += 1;
    if (source.readyState !== EventSource.CLOSED && state.attempts < 3 && !state.fetchFailed) {
      // The browser retries the stream itself for a moment; say so instead of claiming we are live.
      setConnection("connecting");
      return;
    }
    // Take over from the browser so the page can say it is disconnected and offer Retry.
    source.close();
    setConnection("closed");
    if (state.retryTimer) return;
    state.retryTimer = window.setTimeout(() => {
      state.retryTimer = 0;
      connect();
    }, Math.min(15000, 1500 * state.attempts));
  };
}

function bindControls() {
  let searchTimer = 0;
  $("matrix-search").addEventListener("input", (event) => {
    const value = event.target.value;
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      state.matrixQuery = value;
      state.matrixVisible = PAGE_SIZE;
      renderMatrix(true);
    }, 120);
  });

  $("matrix-more").addEventListener("click", () => {
    state.matrixVisible += LOAD_STEP;
    renderMatrix(false);
  });

  $("events-more").addEventListener("click", () => {
    state.eventsVisible += EVENTS_STEP;
    renderEvents();
  });

  $("retry").addEventListener("click", () => {
    state.attempts = 0;
    // Only a failed gallery is retried; a loaded one is static and must not blink.
    if (state.proofsError || !state.proofs) fetchProofs();
    fetchSnapshot()
      .then(() => { connect(); })
      .catch((error) => {
        state.fetchFailed = true;
        setConnection("closed");
        renderMatrix(true);
        showNotice(`Still cannot reach the progress endpoint: ${error instanceof Error ? error.message : String(error)}. The server reads .data/parity-progress/runtime.json; start scripts/progress/server.mjs.`, "error", "fetch-error");
      });
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.connection === "closed") connect();
  });
}

function tick() {
  renderFreshness();
}

bindControls();
renderMatrix(true);
renderProofs();
setConnection("connecting");
fetchProofs();
fetchSnapshot().catch((error) => {
  $("main").setAttribute("aria-busy", "false");
  state.fetchFailed = true;
  setConnection("closed");
  renderMatrix(true);
  showNotice(`Cannot load the progress snapshot: ${error instanceof Error ? error.message : String(error)}. Start the local server with node scripts/progress/server.mjs, then choose Retry now.`, "error", "fetch-error");
});
connect();
window.setInterval(tick, 1000);
