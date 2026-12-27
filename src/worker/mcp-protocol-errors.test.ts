import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createApiKey } from './api-v1/keys.ts';
import { handleMcpHttp } from './mcp-server.ts';
import type { McpTool } from './mcp-tools/types.ts';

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

let dataDir: string;
let secret = '';
let server: Server | undefined;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-protocol-'));
  state.dataDir = dataDir;
  secret = createApiKey({ name: 'mcp protocol test', expiresInDays: 30, creator: 'test' }).secret;
});

afterAll(async () => {
  if (server) {
    server.closeAllConnections();
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
  }
  rmSync(dataDir, { recursive: true, force: true });
});

async function startServer(tools: McpTool[]): Promise<string> {
  server = createServer((req, res) => {
    void handleMcpHttp(req, res, tools);
  });
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => resolve());
  await promise;
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}

describe('MCP protocol error codes on /mcp (MCP-8)', () => {
  it('returns internal error -32603 with HTTP 500 when the server cannot be built', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Two tools with one name make createMcpServer throw, which handleMcpHttp reports as -32603.
    const url = await startServer([echo, { ...echo }]);
    const response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }),
    });
    expect(response.status).toBe(500);
    const body = await response.json() as { jsonrpc: string; id: null; error: { code: number; message: string } };
    expect(body).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
    vi.restoreAllMocks();
  });
});
