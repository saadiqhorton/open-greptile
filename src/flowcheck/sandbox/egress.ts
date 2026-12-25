import http from 'node:http';
import net from 'node:net';

export interface EgressProxy {
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface EgressProxyOptions {
  allowedDomains: string[];
  host?: string;
  port?: number;
}

const VALID_DOMAIN = /^(\*\.)?[a-z0-9_-]+(\.[a-z0-9_-]+)*$/;
const AUTHORITY = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+):(\d{1,5})$/i;

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

function normalizeAllowlist(allowedDomains: string[]): string[] {
  return allowedDomains.map((entry) => {
    if (entry.length === 0) throw new Error('egress: allowed domain is empty');
    if (entry.includes('/') || entry.includes(':')) {
      throw new Error('egress: allowed domain must be a bare hostname');
    }
    const rule = normalizeHostname(entry);
    if (!VALID_DOMAIN.test(rule)) throw new Error('egress: allowed domain is invalid');
    return rule;
  });
}

function isAllowed(rules: readonly string[], hostname: string): boolean {
  return rules.some((rule) => {
    if (!rule.startsWith('*.')) return rule === hostname;
    const suffix = rule.slice(1);
    return hostname.length > suffix.length && hostname.endsWith(suffix);
  });
}

function parseTargetUrl(raw: string | undefined): URL | null {
  if (raw === undefined) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === 'http:' && url.hostname !== '' ? url : null;
}

function parseAuthority(authority: string): { hostname: string; port: number } | null {
  const match = AUTHORITY.exec(authority);
  if (!match) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65535) return null;
  return { hostname: normalizeHostname(match[1]), port };
}

function sendText(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
  res.end(`${text}\n`);
}

function rejectSocket(socket: net.Socket, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => {
    socket.destroy();
  });
}

export async function startEgressProxy(options: EgressProxyOptions): Promise<EgressProxy> {
  const rules = normalizeAllowlist(options.allowedDomains);
  const host = options.host ?? '0.0.0.0';
  const port = options.port ?? 0;
  const agent = new http.Agent({ keepAlive: false });
  const sockets = new Set<net.Socket>();
  const upstreams = new Set<http.ClientRequest>();
  const server = http.createServer();

  server.on('connection', (socket: net.Socket) => {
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
    const client = socket as net.Socket;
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

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  const { port: boundPort } = server.address() as net.AddressInfo;
  const urlHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  let closing: Promise<void> | undefined;

  return {
    url: `http://${urlHost}:${boundPort}`,
    port: boundPort,
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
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
