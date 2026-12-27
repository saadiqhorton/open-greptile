import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EgressProxy,
  READY_LINE,
  parseAllowedDomains,
  startEgressProxy,
  startEgressProxyCli,
} from '../../../docker/flowcheck/egress-proxy.mjs';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup?.();
  }
});

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

async function startTarget(): Promise<number> {
  const server = http.createServer((req, res) => {
    if (req.url === '/x') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('target-body');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const port = await listen(server);
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return port;
}

async function startProxy(allowedDomains: string[]): Promise<EgressProxy> {
  const proxy = await startEgressProxy({ allowedDomains });
  cleanups.push(() => proxy.close());
  return proxy;
}

interface Reply {
  status: number;
  body: string;
}

function getThroughProxy(proxyPort: number, path: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: proxyPort, method: 'GET', path, agent: false },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function openTunnel(
  proxyPort: number,
  authority: string,
): Promise<{ status: number; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1', () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let buffered = '';
    const onData = (chunk: Buffer) => {
      buffered += chunk.toString('latin1');
      if (!buffered.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      resolve({ status: Number(buffered.split(' ')[1]), socket });
    };
    socket.on('data', onData);
    socket.on('error', reject);
    socket.on('close', () => reject(new Error('tunnel closed before reply')));
  });
}

describe('startEgressProxy', () => {
  it('reports a loopback url for the bound port', async () => {
    const proxy = await startProxy(['127.0.0.1']);
    expect(proxy.port).toBeGreaterThan(0);
    expect(proxy.url).toBe(`http://127.0.0.1:${proxy.port}`);
  });

  it('forwards plain HTTP requests to allowed hosts', async () => {
    const target = await startTarget();
    const proxy = await startProxy(['127.0.0.1']);
    const reply = await getThroughProxy(proxy.port, `http://127.0.0.1:${target}/x`);
    expect(reply).toEqual({ status: 200, body: 'target-body' });
  });

  it('returns 403 for plain HTTP requests to disallowed hosts', async () => {
    const proxy = await startProxy(['127.0.0.1']);
    const reply = await getThroughProxy(proxy.port, 'http://example.com/');
    expect(reply.status).toBe(403);
  });

  it('tunnels CONNECT requests to allowed hosts', async () => {
    const target = await startTarget();
    const proxy = await startProxy(['127.0.0.1']);
    const { status, socket } = await openTunnel(proxy.port, `127.0.0.1:${target}`);
    expect(status).toBe(200);

    const body = new Promise<string>((resolve) => {
      let data = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        data += chunk;
        if (data.includes('target-body')) resolve(data);
      });
    });
    socket.write('GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    expect(await body).toContain('target-body');
    socket.destroy();
  });

  it('returns 403 for CONNECT requests to disallowed hosts', async () => {
    const proxy = await startProxy(['127.0.0.1']);
    const { status } = await openTunnel(proxy.port, 'example.com:443');
    expect(status).toBe(403);
  });

  it('matches wildcard entries for subdomains only', { timeout: 20_000 }, async () => {
    const proxy = await startProxy(['*.example.com']);
    expect((await getThroughProxy(proxy.port, 'http://example.com/')).status).toBe(403);
    expect((await openTunnel(proxy.port, 'example.com:443')).status).toBe(403);
    // Allowed by the allowlist; the upstream dial then fails (port 1), so the reply is 502, not 403.
    expect((await openTunnel(proxy.port, 'a.example.com:1')).status).toBe(502);
  });

  it('rejects malformed requests with 400', async () => {
    const proxy = await startProxy(['127.0.0.1']);
    const reply = await getThroughProxy(proxy.port, '/relative');
    expect(reply.status).toBe(400);
  });

  it('rejects invalid allowed domains', async () => {
    await expect(startEgressProxy({ allowedDomains: [''] })).rejects.toThrow();
    await expect(startEgressProxy({ allowedDomains: ['example.com/path'] })).rejects.toThrow();
    await expect(startEgressProxy({ allowedDomains: ['example.com:443'] })).rejects.toThrow();
  });

  it('close() ends open tunnels, resolves, and stops accepting connections', async () => {
    const target = await startTarget();
    const proxy = await startEgressProxy({ allowedDomains: ['127.0.0.1'] });
    const { status, socket } = await openTunnel(proxy.port, `127.0.0.1:${target}`);
    expect(status).toBe(200);
    const tunnelClosed = new Promise<void>((resolve) => socket.once('close', () => resolve()));

    await expect(proxy.close()).resolves.toBeUndefined();
    await tunnelClosed;
    await expect(getThroughProxy(proxy.port, 'http://127.0.0.1/')).rejects.toThrow();
  });
});

describe('parseAllowedDomains', () => {
  it('accepts a JSON array of hostnames and wildcards', () => {
    expect(parseAllowedDomains('["127.0.0.1","*.example.com"]')).toEqual([
      '127.0.0.1',
      '*.example.com',
    ]);
  });

  it('rejects a missing, empty, malformed or non-array value', () => {
    expect(() => parseAllowedDomains(undefined)).toThrow();
    expect(() => parseAllowedDomains('')).toThrow();
    expect(() => parseAllowedDomains('not json')).toThrow();
    expect(() => parseAllowedDomains('{"a":1}')).toThrow();
    expect(() => parseAllowedDomains('[]')).toThrow();
  });

  it('rejects entries that are not bare hostnames', () => {
    expect(() => parseAllowedDomains('["example.com/path"]')).toThrow();
    expect(() => parseAllowedDomains('["example.com:443"]')).toThrow();
    expect(() => parseAllowedDomains('[""]')).toThrow();
    expect(() => parseAllowedDomains('[42]')).toThrow();
  });
});

describe('startEgressProxyCli', () => {
  function captureStdout(): { writes: string[]; stream: { write(chunk: string): boolean } } {
    const writes: string[] = [];
    return {
      writes,
      stream: {
        write(chunk: string): boolean {
          writes.push(chunk);
          return true;
        },
      },
    };
  }

  it('prints the ready line only after the proxy is listening', async () => {
    const { writes, stream } = captureStdout();
    const proxy = await startEgressProxyCli({
      env: { FLOWCHECK_ALLOWED_DOMAINS: '["127.0.0.1"]' },
      host: '127.0.0.1',
      port: 0,
      stdout: stream,
    });
    cleanups.push(() => proxy.close());

    expect(writes).toEqual([`${READY_LINE}\n`]);
    expect(proxy.port).toBeGreaterThan(0);
    // The line is a readiness signal: the proxy is already serving when it is written.
    const reply = await getThroughProxy(proxy.port, 'http://example.com/');
    expect(reply.status).toBe(403);
  });

  it('rejects an invalid allowlist without printing the ready line', async () => {
    const { writes, stream } = captureStdout();
    await expect(
      startEgressProxyCli({ env: {}, host: '127.0.0.1', port: 0, stdout: stream }),
    ).rejects.toThrow();
    await expect(
      startEgressProxyCli({
        env: { FLOWCHECK_ALLOWED_DOMAINS: '[]' },
        host: '127.0.0.1',
        port: 0,
        stdout: stream,
      }),
    ).rejects.toThrow();
    expect(writes).toEqual([]);
  });
});
