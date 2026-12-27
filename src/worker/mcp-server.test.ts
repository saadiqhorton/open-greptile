import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createApiKey, revokeApiKey } from './api-v1/keys.ts';
import { handleMcpHttp, maxMcpBodyBytes, untrustedContentGuidance } from './mcp-server.ts';
import { McpToolError, type McpTool } from './mcp-tools/types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const echo: McpTool = {
  name: 'echo',
  description: 'Echo the text back.',
  input: { text: z.string().max(20) },
  readOnly: true,
  handler: async (args) => ({ echoed: args.text }),
};

const missing: McpTool = {
  name: 'missing_review',
  description: 'Always fails with a tool error.',
  input: {},
  readOnly: true,
  handler: async () => {
    throw new McpToolError('review_not_found', 'No review has that id.');
  },
};

const broken: McpTool = {
  name: 'broken',
  description: 'Throws an unexpected error.',
  input: {},
  readOnly: true,
  handler: async () => {
    throw new Error('secret internals at /var/lib/worker');
  },
};

const tools = [echo, missing, broken];
const servers: Server[] = [];
let secret = '';
let keyId = '';

/** The JSON-RPC envelope fields these tests read. The body is parsed from the wire, so its shape is asserted here. */
type RpcBody = {
  id?: unknown;
  error?: { code: number; message: string };
  result?: {
    instructions?: string;
    capabilities?: Record<string, unknown>;
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
    contentGuidance?: string;
  };
};

type Reply = { status: number; headers: Headers; body: RpcBody | undefined };

beforeEach(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-server-'));
  const created = createApiKey({ name: 'mcp test', expiresInDays: 30, creator: 'test' });
  secret = created.secret;
  keyId = created.key.id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
  }
  rmSync(state.dataDir, { recursive: true, force: true });
});

async function startServer(toolList: McpTool[] = tools): Promise<string> {
  const server = createServer((req, res) => {
    void handleMcpHttp(req, res, toolList);
  });
  servers.push(server);
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => resolve());
  await promise;
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}

async function send(url: string, method: string, raw: string | undefined, auth: string | null = `Bearer ${secret}`): Promise<Reply> {
  const headers: Record<string, string> = { accept: 'application/json, text/event-stream' };
  if (raw !== undefined) headers['content-type'] = 'application/json';
  if (auth !== null) headers.authorization = auth;
  const response = await fetch(url, { method, headers, body: raw });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) as RpcBody : undefined };
}

function post(url: string, payload: unknown, auth?: string | null): Promise<Reply> {
  return send(url, 'POST', JSON.stringify(payload), auth === undefined ? `Bearer ${secret}` : auth);
}

describe('MCP HTTP server', () => {
  it('rejects a missing bearer key with 401 and JSON-RPC -32000 (MCP-6, MCP-8)', async () => {
    const url = await startServer();
    const reply = await post(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, null);
    expect(reply.status).toBe(401);
    expect(reply.headers.get('www-authenticate')).toBe('Bearer');
    expect(reply.body).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32000 } });
  });

  it('rejects unknown and revoked API keys with 401 (MCP-6)', async () => {
    const url = await startServer();
    const unknown = await post(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'Bearer og_unknownkey');
    expect(unknown.status).toBe(401);

    expect(revokeApiKey(keyId)).toBe(true);
    const revoked = await post(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(revoked.status).toBe(401);
    expect(revoked.body?.error?.code).toBe(-32000);
  });

  it('returns parse error -32700 for a body that is not JSON (MCP-8)', async () => {
    const url = await startServer();
    const reply = await send(url, 'POST', '{not json');
    expect(reply.status).toBe(400);
    expect(reply.body?.error?.code).toBe(-32700);
  });

  it('returns invalid request -32600 for JSON that is not a JSON-RPC message (MCP-8)', async () => {
    const url = await startServer();
    const reply = await post(url, { id: 1, method: 'tools/list' });
    expect(reply.status).toBe(400);
    expect(reply.body?.error?.code).toBe(-32600);
  });

  it('returns method not found -32601 for an unknown method (MCP-8)', async () => {
    const url = await startServer();
    const reply = await post(url, { jsonrpc: '2.0', id: 2, method: 'resources/nope' });
    expect(reply.body).toMatchObject({ id: 2, error: { code: -32601 } });
  });

  it('returns invalid params -32602 for an unknown tool and for bad arguments (MCP-8)', async () => {
    const url = await startServer();
    const unknownTool = await post(url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'nope', arguments: {} } });
    expect(unknownTool.body).toMatchObject({ id: 3, error: { code: -32602 } });

    const badArgs = await post(url, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'echo', arguments: { text: 5 } } });
    expect(badArgs.body).toMatchObject({ id: 4, error: { code: -32602 } });
  });

  it('advertises untrusted-content instructions in initialize (MCP-68)', async () => {
    const url = await startServer();
    const reply = await post(url, {
      jsonrpc: '2.0',
      id: 5,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    });
    expect(reply.status).toBe(200);
    expect(reply.body?.result?.instructions).toContain(untrustedContentGuidance);
    expect(reply.body?.result?.capabilities).toHaveProperty('tools');
  });

  it('calls a tool with the org-bound API key and returns its JSON with contentGuidance (MCP-6, MCP-68)', async () => {
    const url = await startServer();
    const reply = await post(url, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } });
    expect(reply.status).toBe(200);
    expect(reply.body?.result?.isError).toBeUndefined();
    expect(JSON.parse(reply.body?.result?.content?.[0]?.text ?? 'null')).toEqual({ echoed: 'hi' });
    expect(reply.body?.result?.contentGuidance).toBe(untrustedContentGuidance);
  });

  it('returns a McpToolError as an isError text result, not a protocol error (MCP-8)', async () => {
    const url = await startServer();
    const reply = await post(url, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'missing_review', arguments: {} } });
    expect(reply.body?.error).toBeUndefined();
    expect(reply.body?.result?.isError).toBe(true);
    expect(reply.body?.result?.content).toEqual([{ type: 'text', text: 'review_not_found: No review has that id.' }]);
  });

  it('hides unexpected tool error text behind a generic isError result (MCP-8)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const url = await startServer();
    const reply = await post(url, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'broken', arguments: {} } });
    expect(reply.body?.result?.isError).toBe(true);
    const text = reply.body?.result?.content?.[0]?.text ?? '';
    expect(text).toMatch(/^internal_error: /);
    expect(text).not.toContain('secret internals');
  });

  it('refuses bodies over the size limit with 413 (MCP-8)', async () => {
    const url = await startServer();
    const padded = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: { pad: 'x'.repeat(maxMcpBodyBytes) } });
    const reply = await send(url, 'POST', padded);
    expect(reply.status).toBe(413);
    expect(reply.body?.error?.code).toBe(-32000);
  });

  it('refuses non-POST methods with 405 (MCP-8)', async () => {
    const url = await startServer();
    const reply = await send(url, 'GET', undefined);
    expect(reply.status).toBe(405);
    expect(reply.headers.get('allow')).toBe('POST');
    expect(reply.body?.error?.code).toBe(-32000);
  });
});
