// Canonical Flowcheck egress proxy.
//
// This file is the single proxy implementation, inside and outside the sandbox image. The
// sandbox image copies it to /opt/flowcheck/egress-proxy.mjs and the worker starts it with
// `node /opt/flowcheck/egress-proxy.mjs` in a dedicated proxy container, passing the
// allowlist as FLOWCHECK_ALLOWED_DOMAINS. Importing this module has no side effects and
// reads no process environment; only the direct command-line entry point does.
//
// Policy: plain HTTP requests and CONNECT tunnels are forwarded only to hostnames in the
// allowlist. Wildcards (`*.example.com`) match subdomains only, never the bare apex.
import http from 'node:http';
import net from 'node:net';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Printed on stdout exactly once, after the listening socket accepts connections. */
export const READY_LINE = 'flowcheck-egress-ready';
/** Port the proxy listens on inside the container. */
export const DEFAULT_PORT = 3128;

const VALID_DOMAIN = /^(\*\.)?[a-z0-9_-]+(\.[a-z0-9_-]+)*$/;
const AUTHORITY = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+):(\d{1,5})$/i;

function normalizeHostname(hostname) {
  return hostname.toLowerCase().replace(/\.$/, '');
}

function normalizeAllowlist(allowedDomains) {
  return allowedDomains.map((entry) => {
    if (typeof entry !== 'string') throw new Error('egress: allowed domain must be a string');
    if (entry.length === 0) throw new Error('egress: allowed domain is empty');
    if (entry.includes('/') || entry.includes(':')) {
      throw new Error('egress: allowed domain must be a bare hostname');
    }
    const rule = normalizeHostname(entry);
    if (!VALID_DOMAIN.test(rule)) throw new Error('egress: allowed domain is invalid');
    return rule;
  });
}

function isAllowed(rules, hostname) {
  return rules.some((rule) => {
    if (!rule.startsWith('*.')) return rule === hostname;
    const suffix = rule.slice(1);
    return hostname.length > suffix.length && hostname.endsWith(suffix);
  });
}

function parseTargetUrl(raw) {
  if (raw === undefined) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === 'http:' && url.hostname !== '' ? url : null;
}

function parseAuthority(authority) {
  const match = AUTHORITY.exec(authority);
  if (!match) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65535) return null;
  return { hostname: normalizeHostname(match[1]), port };
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
  res.end(`${text}\n`);
}

function rejectSocket(socket, status, text) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => {
    socket.destroy();
  });
}

/**
 * Starts the allowlist proxy. Rejects before listening when the allowlist is invalid, so a
 * bad policy never yields an open proxy.
 * @param {{ allowedDomains: string[], host?: string, port?: number }} options
 * @returns {Promise<import('./egress-proxy.d.mts').EgressProxy>}
 */
export async function startEgressProxy(options) {
  const rules = normalizeAllowlist(options.allowedDomains);
  const host = options.host ?? '0.0.0.0';
  const port = options.port ?? 0;
  const agent = new http.Agent({ keepAlive: false });
  const sockets = new Set();
  const upstreams = new Set();
  const server = http.createServer();

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  server.on('request', (req, res) => {
    const target = parseTargetUrl(req.url);
    if (!target) {
      sendText(res, 400, 'Bad Request');
      return;
    }
    const hostname = normalizeHostname(target.hostname);
    if (!isAllowed(rules, hostname)) {
      sendText(res, 403, 'Forbidden');
      return;
    }

    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    headers.host = target.host;

    const upstream = http.request(
      {
        hostname,
        port: target.port === '' ? 80 : Number(target.port),
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers,
        agent,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstreams.add(upstream);
    upstream.once('close', () => upstreams.delete(upstream));
    upstream.on('error', () => {
      if (res.headersSent) res.destroy();
      else sendText(res, 502, 'Bad Gateway');
    });
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
  });

  server.on('connect', (req, socket, head) => {
    const client = socket;
    client.on('error', () => client.destroy());

    const target = parseAuthority(req.url ?? '');
    if (!target) {
      rejectSocket(client, 400, 'Bad Request');
      return;
    }
    if (!isAllowed(rules, target.hostname)) {
      rejectSocket(client, 403, 'Forbidden');
      return;
    }

    const upstream = net.connect({ host: target.hostname, port: target.port });
    let connected = false;
    sockets.add(upstream);
    upstream.once('close', () => {
      sockets.delete(upstream);
      if (connected) client.destroy();
    });
    upstream.on('error', () => {
      if (!connected) rejectSocket(client, 502, 'Bad Gateway');
    });
    client.once('close', () => upstream.destroy());
    upstream.once('connect', () => {
      connected = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  const { port: boundPort } = server.address();
  const urlHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  let closing;

  return {
    url: `http://${urlHost}:${boundPort}`,
    port: boundPort,
    close() {
      closing ??= new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
        for (const socket of sockets) socket.destroy();
        for (const upstream of upstreams) upstream.destroy();
        agent.destroy();
      });
      return closing;
    },
  };
}

/**
 * Parses the container's FLOWCHECK_ALLOWED_DOMAINS value. It must be a JSON array holding at
 * least one bare hostname; anything else throws, so the proxy exits instead of opening up.
 * @param {string | undefined} raw
 * @returns {string[]}
 */
export function parseAllowedDomains(raw) {
  if (raw === undefined || raw.trim() === '') {
    throw new Error('FLOWCHECK_ALLOWED_DOMAINS is required');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('FLOWCHECK_ALLOWED_DOMAINS must be a JSON array of hostnames');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('FLOWCHECK_ALLOWED_DOMAINS must be a JSON array of hostnames');
  }
  if (parsed.length === 0) {
    throw new Error('FLOWCHECK_ALLOWED_DOMAINS must list at least one hostname');
  }
  return normalizeAllowlist(parsed);
}

/**
 * Command-line entry point used inside the proxy container: reads the allowlist from the
 * environment only, binds 0.0.0.0:3128, and prints READY_LINE after the socket is listening.
 * @param {{ env?: Record<string, string | undefined>, host?: string, port?: number, stdout?: { write(chunk: string): unknown } }} [options]
 * @returns {Promise<import('./egress-proxy.d.mts').EgressProxy>}
 */
export async function startEgressProxyCli(options = {}) {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const allowedDomains = parseAllowedDomains(env.FLOWCHECK_ALLOWED_DOMAINS);
  const proxy = await startEgressProxy({
    allowedDomains,
    host: options.host ?? '0.0.0.0',
    port: options.port ?? DEFAULT_PORT,
  });
  stdout.write(`${READY_LINE}\n`);
  return proxy;
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    const self = realpathSync(fileURLToPath(import.meta.url));
    return realpathSync(entry) === self;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  let proxy;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (proxy === undefined) {
      process.exit(0);
      return;
    }
    proxy.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  startEgressProxyCli().then(
    (started) => {
      if (stopping) return;
      proxy = started;
    },
    (err) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`flowcheck-egress: ${message}\n`);
      process.exit(1);
    },
  );
}
