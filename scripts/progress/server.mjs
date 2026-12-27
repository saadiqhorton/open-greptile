#!/usr/bin/env node
// Local, read-only progress surface for OpenGreptile / Flowcheck work.
//
//   node scripts/progress/server.mjs [--port 4323]
//
// Binds 127.0.0.1 only. Serves exactly three UI files from this directory, one JSON
// snapshot at /api/progress, and the same snapshot as SSE events at /api/events. The
// snapshot reads only `.data/parity-progress/runtime.json` (written by the orchestrator on
// real events) and `.agentic/spec/parity-matrix.md`. Nothing is written, no subprocess is
// spawned, no process or git state is polled, and no other repository file is exposed.
//
// The visual-proof gallery adds two fixed, read-only views: /api/proofs describes exactly
// eight curated files under `.data/parity-progress/evidence/`, and /evidence/<id> serves one
// of them. Both are allowlists: a request id is a map key, never a path, so traversal,
// directory listing and any unlisted file (or a symlink) answer 404. No environment value,
// directory scan or user-supplied path reaches either route.

import {
  closeSync,
  createReadStream,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  statSync,
  watch,
} from "node:fs";
import { createServer } from "node:http";
import { pipeline } from "node:stream";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { SnapshotStore, snapshotFingerprint } from "./snapshot.mjs";
import { selectByteRange } from "../../src/worker/byte-range.ts";

const IS_CLI = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const HOST = "127.0.0.1";
const DEFAULT_PORT = 4323;
const MAX_CLIENTS = 32;
const MAX_PENDING_DIAGNOSTICS = 5;
const DEBOUNCE_MS = 120;
const HEARTBEAT_MS = 15_000;
const RETRY_MS = 2_000;
const MAX_PROOF_BYTES = 8 * 1024 * 1024;
const DEFAULT_EVIDENCE_DIR = ".data/parity-progress/evidence";

// The whole gallery: fixed, curated artifacts from observed runs. `file` is relative to
// the evidence directory and is the only path input this module accepts; the id, never
// the path, appears in URLs and in the manifest.
const PROOF_ASSETS = [
  {
    id: "real-model-recording",
    file: "journey-recording-real-model-v2.webm",
    mediaType: "video/webm",
    kind: "video",
    title: "Configured real-model Flowcheck recording",
    description: "OpenCode / DeepSeek V4.1 Flash planned and checked this actual Docker/browser run on a built v2 snapshot. Seek near 1:42 for Saved OpenGreptile. Local Git fixture; no GitHub publication.",
  },
  {
    id: "egress-boundary",
    file: "egress-allowed-browser.png",
    mediaType: "image/png",
    kind: "image",
    title: "Actual isolated-egress browser proof",
    description: "The allowed page reached through the managed proxy. The accompanying local Docker proof also verified direct bypass blocked, unlisted HTTP/CONNECT denied, and owned resources removed.",
  },
  {
    id: "configuration-phone",
    file: "shots/configuration/page-flowcheck-tab-configuration-repo-northstar-2fbilling-375.png",
    mediaType: "image/png",
    kind: "image",
    title: "Configuration tab, phone — 375 px",
    description: "Flowcheck configuration tab for the Northstar billing fixture, captured from the local dashboard.",
  },
  {
    id: "environments-desktop",
    file: "shots/environments/page-flowcheck-tab-environments-repo-northstar-2fbilling-1440.png",
    mediaType: "image/png",
    kind: "image",
    title: "Environments tab, desktop — 1440 px",
    description: "Flowcheck environments tab for the Northstar billing fixture, captured from the local dashboard.",
  },
  {
    id: "flows-phone",
    file: "shots/flows/page-flowcheck-tab-flows-repo-northstar-2fbilling-375.png",
    mediaType: "image/png",
    kind: "image",
    title: "Flows tab, phone — 375 px",
    description: "Flowcheck flows tab for the Northstar billing fixture, captured from the local dashboard.",
  },
  {
    id: "settings-desktop",
    file: "shots/settings/page-settings-1440.png",
    mediaType: "image/png",
    kind: "image",
    title: "Settings page, desktop — 1440 px",
    description: "Repository settings page, captured from the local dashboard.",
  },
  {
    id: "run-viewer",
    file: "flowcheck-viewer-latest.webp",
    mediaType: "image/webp",
    kind: "image",
    title: "Flowcheck run viewer",
    description: "Run viewer over the deterministic fixture journey, captured from the local dashboard.",
  },
  {
    id: "journey-recording",
    file: "journey-recording-driver-v1.webm",
    mediaType: "video/webm",
    kind: "video",
    title: "Recorded fixture journey",
    description: "Short WebM recording of the fixture journey in a real browser. Deterministic protocol fixture, not a live-model benchmark.",
  },
];
const PROOF_BY_ID = new Map(PROOF_ASSETS.map((asset) => [asset.id, asset]));

const UI_ROUTES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/client.js", { file: "client.js", type: "text/javascript; charset=utf-8" }],
]);

const BASE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Content-Security-Policy": [
    "default-src 'none'",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "media-src 'self'",
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; "),
};

export function parsePort(argv) {
  let port = DEFAULT_PORT;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    let value = null;
    if (argument === "--port") value = argv[index + 1] ?? "";
    else if (argument.startsWith("--port=")) value = argument.slice("--port=".length);
    else continue;
    if (!/^\d{1,5}$/.test(value)) return { error: `invalid --port value "${value}"` };
    port = Number(value);
    if (port < 1 || port > 65535) return { error: `--port must be between 1 and 65535, not ${value}` };
  }
  return { port };
}

function nearestExistingDirectory(start) {
  let current = start;
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      if (statSync(current).isDirectory()) return current;
    } catch {
      /* walk up */
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

// Watches one input path. Directories are watched instead of files so an atomic write
// (temp file + rename over the target) still fires, and so a file that does not exist yet
// is noticed when it appears. Missing directories are found through their nearest existing
// ancestor; each event re-checks and re-attaches one level closer as the path is created.
function watchInput(targetPath, onChange) {
  const targetDir = dirname(targetPath);
  const targetName = basename(targetPath);
  let watcher = null;
  let watchedDir = null;
  let retryTimer = null;
  let stopped = false;

  const closeWatcher = () => {
    if (watcher) {
      try {
        watcher.close();
      } catch {
        /* already closed */
      }
      watcher = null;
    }
    watchedDir = null;
  };

  const scheduleRetry = () => {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      attach();
    }, RETRY_MS);
    if (typeof retryTimer.unref === "function") retryTimer.unref();
  };

  const attach = () => {
    if (stopped) return;
    const directory = nearestExistingDirectory(targetDir);
    if (!directory) {
      scheduleRetry();
      return;
    }
    if (directory === watchedDir && watcher) return;
    closeWatcher();
    // When the target directory does not exist yet, only the path segment that leads to it
    // matters; sibling churn (database files and the like) must not refresh the snapshot.
    const nextSegment = directory === targetDir ? null : relative(directory, targetDir).split(sep)[0];
    try {
      watcher = watch(directory, { persistent: true }, (_event, changed) => {
        if (changed !== null) {
          const name = String(changed);
          if (nextSegment !== null && name !== nextSegment) return;
          if (nextSegment === null && name !== targetName) return;
        }
        attach();
        onChange();
      });
    } catch {
      scheduleRetry();
      return;
    }
    watchedDir = directory;
    watcher.on("error", () => {
      closeWatcher();
      scheduleRetry();
    });
  };

  attach();

  return {
    stop() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      closeWatcher();
    },
    get directory() {
      return watchedDir;
    },
  };
}

// Reads one curated proof file. The manifest must never claim a file that is absent,
// oversized or reachable through a symlink: those report an honest status instead. The
// returned metadata carries only the capture time, size and type — never a filesystem path.
function inspectProofAsset(asset, evidenceDir) {
  const filePath = join(evidenceDir, asset.file);
  const base = {
    id: asset.id,
    kind: asset.kind,
    mediaType: asset.mediaType,
    title: asset.title,
    description: asset.description,
    url: `/evidence/${asset.id}`,
    available: false,
    status: "missing",
    capturedAt: null,
    bytes: null,
  };
  let stats;
  try {
    stats = lstatSync(filePath);
  } catch (error) {
    base.status = error && error.code === "ENOENT" ? "missing" : "unreadable";
    return base;
  }
  // A symlink (or a device/fifo) is refused even when it points at a plausible image: only
  // the curated file itself is evidence.
  if (stats.isSymbolicLink()) return { ...base, status: "symlink" };
  if (!stats.isFile()) return { ...base, status: "not_regular" };
  if (stats.size > MAX_PROOF_BYTES) return { ...base, status: "too_large", bytes: stats.size };
  const captured = stats.mtime instanceof Date && !Number.isNaN(stats.mtime.getTime()) ? stats.mtime.toISOString() : null;
  return { ...base, available: true, status: "available", capturedAt: captured, bytes: stats.size };
}

// The caller owns an available descriptor; streaming closes it even on a client abort.
// Rechecking the opened file prevents a symlink swap after manifest inspection.
function openProofFile(asset, evidenceDir) {
  const filePath = join(evidenceDir, asset.file);
  let fd = null;
  let transferred = false;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(filePath, flags);
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { status: "not_regular" };
    if (stats.size > MAX_PROOF_BYTES) return { status: "too_large" };
    transferred = true;
    return { fd, bytes: stats.size, status: "available" };
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return { status: "missing" };
    if (error && (error.code === "ELOOP" || error.code === "EMLINK")) return { status: "symlink" };
    return { status: "unreadable" };
  } finally {
    if (fd !== null && !transferred) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

export function createProgressServer(options = {}) {
  const root = options.root ? resolve(options.root) : ROOT;
  const filesDir = options.filesDir ? resolve(options.filesDir) : HERE;
  const port = options.port ?? DEFAULT_PORT;
  const store = new SnapshotStore({ root, ...options.snapshot });
  const paths = store.paths();
  const evidenceDir = options.evidenceDir
    ? resolve(options.evidenceDir)
    : resolve(root, DEFAULT_EVIDENCE_DIR);
  const clients = new Set();
  const inputs = [];
  let heartbeatTimer = null;
  let debounceTimer = null;
  let shuttingDown = false;
  let lastFingerprint = null;

  const sendJson = (response, status, body) => {
    const payload = JSON.stringify(body);
    response.writeHead(status, {
      ...BASE_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(payload),
    });
    response.end(response.req?.method === "HEAD" ? undefined : payload);
  };

  const sendText = (response, status, text) => {
    response.writeHead(status, {
      ...BASE_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": Buffer.byteLength(text),
    });
    response.end(response.req?.method === "HEAD" ? undefined : text);
  };

  const safeSnapshot = () => {
    try {
      return { snapshot: store.refresh() };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  };

  // Built per request from fixed metadata plus one stat per curated file. Order is the
  // curated order; nothing is discovered by listing a directory.
  const proofManifest = () => {
    const assets = PROOF_ASSETS.map((asset) => inspectProofAsset(asset, evidenceDir));
    const available = assets.filter((asset) => asset.available).length;
    return {
      generatedAt: new Date().toISOString(),
      source: "curated local Flowcheck execution captures",
      note: "Observed dashboard, sandbox network, deterministic-fixture and configured-model captures. Not production or GitHub publication certification.",
      summary: { total: assets.length, available, unavailable: assets.length - available },
      assets,
    };
  };

  const writeChunk = (client, chunk) => {
    if (client.closed) return false;
    try {
      const writable = client.response.write(chunk);
      client.paused = !writable;
      return writable;
    } catch {
      closeClient(client);
      return false;
    }
  };

  // A slow reader keeps only the latest snapshot and a few diagnostics; the rest are
  // dropped rather than buffered. On drain, whatever was queued is written once.
  const flushPending = (client) => {
    if (client.closed || client.paused) return;
    const snapshot = client.pendingSnapshot;
    client.pendingSnapshot = null;
    if (snapshot) writeChunk(client, `event: progress\ndata: ${JSON.stringify(snapshot)}\n\n`);
    while (client.pendingDiagnostics.length > 0 && !client.paused) {
      const message = client.pendingDiagnostics.shift();
      writeChunk(client, `event: diagnostic\ndata: ${JSON.stringify({ message })}\n\n`);
    }
  };

  const sendEvent = (client, event, data) => {
    if (client.closed) return;
    const payload = typeof data === "string" ? data : JSON.stringify(data);
    if (client.paused) {
      // At most one queued snapshot and a few diagnostics: the queue cannot grow.
      if (event === "progress") client.pendingSnapshot = data;
      else if (client.pendingDiagnostics.length < MAX_PENDING_DIAGNOSTICS) client.pendingDiagnostics.push(data?.message ?? payload);
      return;
    }
    writeChunk(client, `event: ${event}\ndata: ${payload}\n\n`);
  };

  function closeClient(client) {
    if (client.closed) return;
    client.closed = true;
    client.pendingSnapshot = null;
    client.pendingDiagnostics.length = 0;
    clients.delete(client);
    try {
      client.response.end();
    } catch {
      /* already gone */
    }
  }

  const broadcast = () => {
    if (shuttingDown || clients.size === 0) return;
    const result = safeSnapshot();
    if (result.error) {
      for (const client of clients) sendEvent(client, "diagnostic", { message: `snapshot refresh failed: ${result.error}` });
      return;
    }
    const { snapshot } = result;
    const fingerprint = snapshotFingerprint(snapshot);
    if (fingerprint === lastFingerprint) return;
    lastFingerprint = fingerprint;
    for (const client of clients) sendEvent(client, "progress", snapshot);
  };

  const scheduleRefresh = () => {
    if (shuttingDown) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      broadcast();
    }, DEBOUNCE_MS);
    if (typeof debounceTimer.unref === "function") debounceTimer.unref();
  };

  const startInputs = () => {
    for (const inputPath of [paths.runtimePath, paths.matrixPath]) {
      inputs.push(watchInput(inputPath, scheduleRefresh));
    }
    store.refresh();
  };

  const stopInputs = () => {
    while (inputs.length > 0) {
      try {
        inputs.pop().stop();
      } catch {
        /* already stopped */
      }
    }
  };

  const openStream = (request, response) => {
    if (clients.size >= MAX_CLIENTS) {
      sendText(response, 503, "Too many progress streams\n");
      return;
    }

    response.writeHead(200, {
      ...BASE_HEADERS,
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    try {
      response.write("retry: 2000\n\n");
    } catch {
      response.end();
      return;
    }

    const client = {
      response,
      closed: false,
      paused: false,
      pendingSnapshot: null,
      pendingDiagnostics: [],
    };
    clients.add(client);

    const result = safeSnapshot();
    if (result.error) {
      sendEvent(client, "diagnostic", { message: `snapshot unavailable: ${result.error}` });
    } else {
      lastFingerprint = snapshotFingerprint(result.snapshot);
      sendEvent(client, "progress", result.snapshot);
    }

    response.on("drain", () => {
      client.paused = false;
      flushPending(client);
    });
    // The response closes when the browser disconnects or the server shuts down; the
    // request stream is not used for cleanup because a bodiless GET completes at once.
    response.on("close", () => closeClient(client));
    response.on("error", () => closeClient(client));
    void request;
  };

  const handleRequest = (request, response) => {
    const method = request.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") {
      response.writeHead(405, { ...BASE_HEADERS, Allow: "GET, HEAD", "Content-Length": 0 });
      response.end();
      return;
    }

    let pathname;
    try {
      pathname = new URL(request.url ?? "/", `http://${HOST}`).pathname;
    } catch {
      sendJson(response, 400, { error: "bad request target" });
      return;
    }

    if (pathname === "/api/progress") {
      const result = safeSnapshot();
      if (result.error) {
        sendJson(response, 500, { error: "snapshot unavailable", detail: result.error });
        return;
      }
      sendJson(response, 200, result.snapshot);
      return;
    }

    if (pathname === "/api/events") {
      if (method === "HEAD") {
        response.writeHead(200, { ...BASE_HEADERS, "Content-Type": "text/event-stream; charset=utf-8" });
        response.end();
        return;
      }
      openStream(request, response);
      return;
    }

    if (pathname === "/api/proofs") {
      sendJson(response, 200, proofManifest());
      return;
    }

    if (pathname.startsWith("/evidence/")) {
      const id = pathname.slice("/evidence/".length);
      const asset = PROOF_BY_ID.get(id);
      if (!asset) {
        // Also the answer for "..", an encoded slash, a directory prefix or a symlinked
        // path: only curated ids above exist, and an id is never joined into a path.
        sendText(response, 404, "Not found\n");
        return;
      }
      const result = openProofFile(asset, evidenceDir);
      if (result.status !== "available") {
        sendText(response, 404, `Proof asset unavailable: ${result.status}\n`);
        return;
      }
      // No validator is emitted, so an If-Range value cannot be confirmed. HEAD ignores Range.
      const rangeHeader = method === "GET" && request.headers["if-range"] === undefined
        ? request.headers.range : undefined;
      const selection = selectByteRange(rangeHeader, result.bytes);
      const headers = { ...BASE_HEADERS, "Content-Type": asset.mediaType, "Accept-Ranges": "bytes" };
      if (selection.kind === "unsatisfiable") {
        closeSync(result.fd);
        response.writeHead(416, { ...headers, "Content-Range": `bytes */${result.bytes}`, "Content-Length": "0" });
        response.end();
        return;
      }
      const range = selection.kind === "partial" ? selection.range : { start: 0, end: result.bytes - 1 };
      const length = result.bytes === 0 ? 0 : range.end - range.start + 1;
      response.writeHead(selection.kind === "partial" ? 206 : 200, {
        ...headers,
        "Content-Length": String(length),
        ...(selection.kind === "partial" ? { "Content-Range": `bytes ${range.start}-${range.end}/${result.bytes}` } : {}),
      });
      if (method === "HEAD" || length === 0) {
        closeSync(result.fd);
        response.end();
        return;
      }
      const stream = createReadStream("", { fd: result.fd, start: range.start, end: range.end, autoClose: true });
      pipeline(stream, response, (error) => {
        if (error) response.destroy();
      });
      return;
    }

    if (pathname === "/favicon.ico") {
      response.writeHead(204, BASE_HEADERS);
      response.end();
      return;
    }

    const route = UI_ROUTES.get(pathname);
    if (!route) {
      sendText(response, 404, "Not found\n");
      return;
    }

    let body;
    try {
      body = readFileSync(join(filesDir, route.file));
    } catch {
      sendText(response, 404, `Missing progress UI file: ${route.file}\n`);
      return;
    }

    response.writeHead(200, { ...BASE_HEADERS, "Content-Type": route.type, "Content-Length": body.length });
    response.end(method === "HEAD" ? undefined : body);
  };

  const server = createServer(handleRequest);
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  let resolveClosed = null;
  const closed = new Promise((resolvePromise) => {
    resolveClosed = resolvePromise;
  });

  const beginShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    stopInputs();
    for (const client of [...clients]) closeClient(client);
    server.close(() => resolveClosed?.());
    const force = setTimeout(() => resolveClosed?.(), 1500);
    if (typeof force.unref === "function") force.unref();
  };

  server.on("listening", () => {
    startInputs();
    heartbeatTimer = setInterval(() => {
      // Keepalive comment plus a cheap re-read of the two input files: a missed watcher
      // event on a network filesystem still reaches the page, and an unchanged snapshot
      // sends nothing because broadcast() compares fingerprints.
      // A comment keepalive, not a named event: a named event with no data is not
      // dispatched at all, and one with data would be read as a snapshot by clients.
      for (const client of [...clients]) {
        if (client.paused) continue;
        writeChunk(client, ": heartbeat\n\n");
      }
      broadcast();
    }, HEARTBEAT_MS);
    if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
    if (IS_CLI) {
      const address = server.address();
      const activePort = typeof address === "object" && address ? address.port : port;
      process.stdout.write(`OpenGreptile progress: http://${HOST}:${activePort}/\n`);
    }
  });

  let listening = false;
  server.on("error", (error) => {
    if (!listening) return; // the caller of start() reports listen failures
    const message = error?.code === "EADDRINUSE" ? `port ${port} is already in use` : (error?.message ?? String(error));
    process.stderr.write(`progress server failed: ${message}\n`);
    process.exitCode = 1;
    beginShutdown();
  });

  return {
    server,
    store,
    clients,
    paths,
    start() {
      return new Promise((resolveStart, rejectStart) => {
        const onError = (error) => rejectStart(error);
        server.once("error", onError);
        server.listen(port, HOST, () => {
          server.off("error", onError);
          listening = true;
          resolveStart(server.address());
        });
      });
    },
    stop() {
      beginShutdown();
      return closed;
    },
    close() {
      beginShutdown();
    },
  };
}

if (IS_CLI) {
  const parsed = parsePort(process.argv.slice(2));
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n`);
    process.exit(2);
  }
  const app = createProgressServer({ port: parsed.port });
  app.start().catch((error) => {
    const message = error?.code === "EADDRINUSE" ? `port ${parsed.port} is already in use` : (error?.message ?? String(error));
    process.stderr.write(`progress server failed: ${message}\n`);
    process.exit(1);
  });
  const terminate = () => {
    app.stop().then(() => process.exit(0));
  };
  process.on("SIGTERM", terminate);
  process.on("SIGINT", terminate);
  // A failure outside a request must still release the port and the watchers.
  const fail = (error) => {
    process.stderr.write(`progress server failed: ${error?.stack ?? error}\n`);
    app.stop().then(() => process.exit(1));
  };
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
}
