import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApiKey, type ApiKeyRole } from './api-v1/keys.ts';
import { handleMcpHttp } from './mcp-server.ts';
import { catalogTools } from './mcp-tools/catalog.ts';
import type { McpDeps } from './mcp-tools/types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({ get dataDir() { return state.dataDir; } }));

const deps: McpDeps = { repositories: async () => [], jobs: async () => [] };
let server: Server;
let url = '';

beforeAll(async () => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-roles-'));
  server = createServer((req, res) => void handleMcpHttp(req, res, catalogTools(deps)));
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no port');
  url = `http://127.0.0.1:${address.port}/mcp`;
});

afterAll(() => {
  server.close();
  rmSync(state.dataDir, { recursive: true, force: true });
});

async function createRule(role: ApiKeyRole) {
  const { secret } = createApiKey({ name: role, expiresInDays: 30, creator: 'owner@example.test', role });
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'create_custom_rule', arguments: { type: 'CUSTOM_INSTRUCTION', body: 'Prefer early returns' } } }),
  });
  return (await response.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
}

describe('API key roles over MCP (API-19)', () => {
  it('API-19 refuses a viewer key a writing MCP tool and lets a member key use it', async () => {
    const viewer = await createRule('VIEWER');
    expect(viewer.result.isError).toBe(true);
    expect(viewer.result.content[0]!.text).toContain('permission_required');
    const member = await createRule('MEMBER');
    expect(member.result.isError).toBeUndefined();
  });
});
