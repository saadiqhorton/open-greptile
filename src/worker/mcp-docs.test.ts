// Keeps convex/MCP.md in step with the auth paths convex/mcp.ts actually serves: the /mcp endpoint,
// the /mcp/consent approval page, OAuth with no preset header, and bearer keys minted by createApiKeyForUser.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const doc = read('convex/MCP.md');
const server = read('convex/mcp.ts');

describe('MCP connection documentation', () => {
  it('MCP-1 documents the header-less Claude Code OAuth setup and a shared .mcp.json example', () => {
    expect(server).toContain('consentUrl: `${env.CONVEX_SITE_URL}/mcp/consent`');
    expect(server).toContain('deviceFlow: false');
    expect(doc).toContain('/mcp/consent');
    expect(doc).toContain('claude mcp add --transport http open-greptile "https://YOUR-DEPLOYMENT.convex.site/mcp"\n');
    expect(doc).toContain('## Claude Code with OAuth and no header');
    expect(doc).toContain('`/mcp`');
    expect(doc).toContain('## Shared .mcp.json for Claude Code');
    expect(doc).toContain('`.mcp.json`');
    expect(doc).toContain('"type": "http"');
    expect(doc).toContain('"url": "https://YOUR-DEPLOYMENT.convex.site/mcp"');
    expect(doc).toContain('${OPEN_GREPTILE_MCP_KEY}');
  });

  it('MCP-3 documents Cursor setup with a url-based mcpServers entry', () => {
    expect(server).toContain('createApiKeyForUser');
    expect(doc).toContain('## Cursor');
    expect(doc).toContain('`.cursor/mcp.json`');
    expect(doc).toContain('"mcpServers": {\n    "opengreptile": {\n      "url": "https://YOUR-DEPLOYMENT.convex.site/mcp"');
    expect(doc).toContain('browser sign-in');
    expect(doc).toContain('"Authorization": "Bearer YOUR_MCP_KEY"');
  });

  it('MCP-69 documents VS Code setup through the command palette and an mcp.json servers entry', () => {
    expect(doc).toContain('## VS Code');
    expect(doc).toContain('**MCP: Add Server**');
    expect(doc).toContain('`.vscode/mcp.json`');
    expect(doc).toContain('"servers": {');
    expect(doc).toContain('"type": "http"');
    expect(doc).toContain('**Global** or **Workspace**');
  });
});
