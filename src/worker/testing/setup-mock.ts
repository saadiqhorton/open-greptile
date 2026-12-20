/**
 * A stand-in for every outside service the Setup page talks to, for tests and the
 * browser walkthrough. Nothing here reaches the real GitHub or Convex.
 *
 * - GitHub web: the manifest form (/settings/apps/new) and the install page
 *   (/apps/:slug/installations/new), each a one-button page that redirects back
 *   the way GitHub does.
 * - GitHub API: manifest conversion, /app, installations, installation tokens.
 *   App JWTs are verified against the key this mock handed out.
 * - Convex management API (/mgmt/...), deployment API (/api/v1/...) and the
 *   worker routes (/worker/...).
 * - Ollama (/api/chat), answering a schema-valid review with no findings, and
 *   /api/tags with ollamaModelNames (45 models, so a picker has to scroll).
 * - OpenAI and Anthropic model lists at /v1/models, told apart by their auth header.
 * - An OpenAI-compatible server (LM Studio or llama.cpp style) at /compat/v1: /models and
 *   /chat/completions. /compat-odd/v1/models answers a shape no list parser knows.
 * - OpenCode at /opencode/openai/v1: a public /models list shaped like the real one
 *   (chat, image and embedding types, free models) and /chat/completions behind the key.
 */

/** 45 Ollama models, including the owner's default. */
export const ollamaModelNames = [
  'deepseek-v4.1-flash:cloud', 'deepseek-r1:7b', 'deepseek-r1:14b', 'deepseek-r1:32b', 'deepseek-coder-v2:16b', 'gpt-oss:20b', 'gpt-oss:120b-cloud',
  'qwen2.5-coder:1.5b', 'qwen2.5-coder:7b', 'qwen2.5-coder:14b', 'qwen2.5-coder:32b', 'qwen3:4b', 'qwen3:8b', 'qwen3:14b', 'qwen3:30b', 'qwen3-coder:30b',
  'llama3.1:8b', 'llama3.1:70b', 'llama3.2:1b', 'llama3.2:3b', 'llama3.3:70b', 'codellama:7b', 'codellama:13b', 'codellama:34b',
  'mistral:7b', 'mistral-nemo:12b', 'mistral-small:24b', 'mixtral:8x7b', 'codestral:22b', 'devstral:24b', 'gemma2:9b', 'gemma2:27b',
  'gemma3:4b', 'gemma3:12b', 'gemma3:27b', 'phi3:3.8b', 'phi4:14b', 'granite-code:8b', 'granite3.3:8b', 'starcoder2:7b', 'starcoder2:15b',
  'command-r:35b', 'yi-coder:9b', 'nomic-embed-text:latest', 'kimi-k2:1t-cloud',
];
export const openaiTestKey = 'sk-test-openai-key-0123456789';
export const anthropicTestKey = 'sk-ant-test-key-0123456789';
export const opencodeTestKey = 'oc-test-key-0123456789';
import { generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SetupMock {
  origin: string;
  /** Pass as CONVEX_MANAGEMENT_API_URL. */
  managementUrl: string;
  teamToken: string;
  deployKey: string;
  appId: number;
  slug: string;
  installationId: number;
  webhookSecret: string;
  pem: string;
  /** Environment variables the worker set on the "deployment". */
  convexEnv: Map<string, string>;
  setConvexWorkerRoutesAvailable(available: boolean): void;
  /** Changes what the installation can reach, as if the owner edited it on GitHub. */
  setRepositories(names: string[], selection?: 'all' | 'selected'): void;
  /** Installation tokens handed out, and the token each repository-list request used. */
  issuedTokens: string[];
  repositoryListTokens: string[];
  /** Requests the OpenAI-compatible stand-in received. */
  compatRequests: Array<{ path: string; authorization?: string; session?: string; userAgent?: string; body?: unknown }>;
  calls: string[];
  close(): Promise<void>;
}

function body(req: IncomingMessage) {
  return new Promise<string>((done) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
  });
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

function page(res: ServerResponse, title: string, inner: string) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:sans-serif;padding:32px;background:#fff;color:#1f2328"><h1>${title}</h1>${inner}<p style="color:#59636e">Test stand-in for github.com; nothing is created.</p></body></html>`);
}

export async function startSetupMock(): Promise<SetupMock> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const appPublicKey = publicKey;
  const state = {
    teamToken: 'team-token-for-tests-0123456789',
    deployKey: 'prod:happy-otter-123|deploy-key-for-tests-0123456789',
    appId: 424242,
    slug: 'open-greptile-test',
    installationId: 42,
    webhookSecret: 'whsec'.repeat(8),
    convexEnv: new Map<string, string>(),
    convexWorkerRoutesAvailable: true,
    repositories: ['owner/api', 'owner/web'] as string[],
    selection: 'selected' as 'all' | 'selected',
    issuedTokens: [] as string[],
    repositoryListTokens: [] as string[],
    compatRequests: [] as Array<{ path: string; authorization?: string; session?: string; userAgent?: string; body?: unknown }>,
    calls: [] as string[],
    /** The redirect and setup URLs from the last manifest, as GitHub would remember them. */
    manifest: undefined as { redirect_url: string; setup_url: string } | undefined,
  };

  const validJwt = (req: IncomingMessage) => {
    const token = /^bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const parts = token?.split('.');
    if (!parts || parts.length !== 3) return false;
    const ok = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), appPublicKey, Buffer.from(parts[2], 'base64url'));
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as { iss?: unknown };
    return ok && String(claims.iss) === String(state.appId);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const path = url.pathname;
    const text = await body(req);
    state.calls.push(`${req.method} ${path}`);
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    // GitHub web
    if (req.method === 'POST' && (path === '/settings/apps/new' || /^\/organizations\/[^/]+\/settings\/apps\/new$/.test(path))) {
      const manifest = JSON.parse(new URLSearchParams(text).get('manifest') ?? '{}');
      state.manifest = manifest;
      const back = `${manifest.redirect_url}?code=good-code&state=${encodeURIComponent(url.searchParams.get('state') ?? '')}`;
      return page(res, 'Create GitHub App for you', `<p>Name: <b>${manifest.name}</b></p><p>Webhook: ${manifest.hook_attributes?.url}</p><p>Permissions: ${JSON.stringify(manifest.default_permissions)}</p><p><a id="create" href="${back}" style="display:inline-block;padding:8px 16px;background:#1f883d;color:#fff;border-radius:6px;text-decoration:none">Create GitHub App for ${manifest.name}</a></p>`);
    }
    if (req.method === 'GET' && /^\/apps\/[^/]+\/installations\/new$/.test(path)) {
      const setupUrl = state.manifest?.setup_url ?? '/';
      const back = `${setupUrl}?installation_id=${state.installationId}&setup_action=install&state=${encodeURIComponent(url.searchParams.get('state') ?? '')}`;
      return page(res, `Install ${state.slug}`, `<p>All repositories</p><p><a id="install" href="${back}" style="display:inline-block;padding:8px 16px;background:#1f883d;color:#fff;border-radius:6px;text-decoration:none">Install</a></p>`);
    }

    // GitHub API
    if (req.method === 'POST' && path === '/app-manifests/good-code/conversions') {
      return json(res, 201, {
        id: state.appId, slug: state.slug, pem, webhook_secret: state.webhookSecret, client_id: 'Iv1.test', client_secret: 'client-secret',
        html_url: `${origin}/apps/${state.slug}`, owner: { login: 'owner' },
      });
    }
    if (req.method === 'POST' && path.startsWith('/app-manifests/')) return json(res, 404, { message: 'Not Found' });
    if (path === '/app' || path.startsWith('/app/')) {
      if (!validJwt(req)) return json(res, 401, { message: 'A JSON web token could not be decoded' });
      if (req.method === 'GET' && path === '/app') return json(res, 200, { id: state.appId, slug: state.slug, name: state.slug });
      if (req.method === 'GET' && path === '/app/installations') return json(res, 200, [{ id: state.installationId, account: { login: 'owner' } }]);
      if (req.method === 'GET' && path === `/app/installations/${state.installationId}`) {
        return json(res, 200, { id: state.installationId, account: { login: 'owner', type: 'User' }, repository_selection: state.selection, html_url: `https://github.com/settings/installations/${state.installationId}` });
      }
      if (req.method === 'POST' && path === `/app/installations/${state.installationId}/access_tokens`) {
        // A new token each time, as GitHub does; tests check which token a request used.
        const token = `ghs_${randomBytes(18).toString('hex')}`;
        state.issuedTokens.push(token);
        return json(res, 201, { token, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      }
      return json(res, 404, { message: 'Not Found' });
    }
    if (req.method === 'GET' && path === '/installation/repositories') {
      // Paginated like GitHub: per_page (max 100) and page.
      const token = /^(?:bearer|token) (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
      state.repositoryListTokens.push(token);
      if (!state.issuedTokens.includes(token)) return json(res, 401, { message: 'Bad credentials' });
      const perPage = Math.min(100, Number(url.searchParams.get('per_page') ?? 30));
      const pageNumber = Number(url.searchParams.get('page') ?? 1);
      const slice = state.repositories.slice((pageNumber - 1) * perPage, pageNumber * perPage);
      return json(res, 200, {
        total_count: state.repositories.length, repository_selection: state.selection,
        repositories: slice.map((fullName) => ({ id: 1000 + state.repositories.indexOf(fullName), name: fullName.split('/')[1], full_name: fullName, private: fullName.endsWith('-private'), html_url: `https://github.com/${fullName}`, owner: { login: fullName.split('/')[0] } })),
      });
    }

    // Convex management API
    if (path.startsWith('/mgmt/')) {
      if (req.headers.authorization !== `Bearer ${state.teamToken}`) return json(res, 401, { code: 'Unauthorized', message: 'Bad token' });
      if (req.method === 'GET' && path === '/mgmt/token_details') return json(res, 200, { type: 'teamToken', id: 1, teamId: 7, name: 'setup', createTime: 0 });
      if (req.method === 'GET' && path === '/mgmt/teams/7/projects') return json(res, 200, { items: [], pagination: { hasMore: false } });
      if (req.method === 'POST' && path === '/mgmt/teams/7/create_project') {
        return json(res, 200, { projectId: 11, id: 11, slug: 'open-greptile', deploymentName: 'happy-otter-123', deploymentUrl: origin });
      }
      if (req.method === 'POST' && path === '/mgmt/deployments/happy-otter-123/create_deploy_key') {
        const actions = (JSON.parse(text) as { allowedActions?: string[] }).allowedActions ?? [];
        if (!actions.includes('deployment:env:write')) return json(res, 400, { message: 'missing env:write' });
        return json(res, 200, { deployKey: state.deployKey });
      }
      return json(res, 404, { message: 'Not Found' });
    }

    // Convex deployment API
    if (req.method === 'POST' && path === '/api/v1/update_environment_variables') {
      if (req.headers.authorization !== `Convex ${state.deployKey}`) return json(res, 401, { message: 'Bad deploy key' });
      for (const change of (JSON.parse(text) as { changes: Array<{ name: string; value: string }> }).changes) state.convexEnv.set(change.name, change.value);
      return json(res, 200, { changes: [] });
    }
    // Convex worker routes
    if (req.method === 'POST' && path.startsWith('/worker/')) {
      if (!state.convexWorkerRoutesAvailable) return json(res, 404, { message: 'Not Found' });
      if (req.headers.authorization !== `Bearer ${state.convexEnv.get('WORKER_TOKEN')}`) return json(res, 401, { error: 'unauthorized' });
      return json(res, 200, path === '/worker/history' ? [] : null);
    }

    // Ollama
    if (req.method === 'GET' && path === '/api/tags') {
      return json(res, 200, { models: ollamaModelNames.map((name, index) => ({
        name, model: name, modified_at: '2026-12-01T00:00:00Z', size: 1_000_000 * (index + 1), digest: index.toString(16).padStart(64, '0'),
        details: { format: 'gguf', family: name.split(/[-:.]/)[0], parameter_size: name.split(':')[1] ?? 'latest', quantization_level: 'Q4_K_M' },
        ...(name.endsWith('cloud') ? { remote_model: name, remote_host: 'https://ollama.com:443' } : {}),
      })) });
    }
    // OpenAI-compatible server
    if (path.startsWith('/compat/v1/')) {
      state.compatRequests.push({ path, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), ...(text ? { body: JSON.parse(text) } : {}) });
      if (req.method === 'GET' && path === '/compat/v1/models') {
        return json(res, 200, { object: 'list', data: ['qwen2.5-coder-7b-instruct', 'llama-3.1-8b-instruct', 'mistral-small-3.2-24b'].map((id) => ({ id, object: 'model', created: 0, owned_by: 'organization_owner' })) });
      }
      if (req.method === 'POST' && path === '/compat/v1/chat/completions') {
        const request = JSON.parse(text) as { response_format?: { type?: string; json_schema?: { schema?: unknown } } };
        if (request.response_format?.type !== 'json_schema' || !request.response_format.json_schema?.schema) return json(res, 400, { error: { message: 'response_format json_schema required' } });
        return json(res, 200, { id: 'chatcmpl-1', object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ summary: 'Looks fine.', findings: [], diagram: null, draftTests: null }) } }] });
      }
      return json(res, 404, { error: { message: 'not found' } });
    }
    if (path.startsWith('/opencode/openai/v1/')) {
      state.compatRequests.push({
        path, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
        ...(typeof req.headers['x-opencode-session'] === 'string' ? { session: req.headers['x-opencode-session'] } : {}),
        ...(req.headers['user-agent'] ? { userAgent: req.headers['user-agent'] } : {}), ...(text ? { body: JSON.parse(text) } : {}),
      });
      if (req.method === 'GET' && path === '/opencode/openai/v1/models') {
        const model = (id: string, name: string, type: string) => ({ id, object: 'model', created: 0, owned_by: 'opencode', name, type });
        return json(res, 200, { object: 'list', data: [
          model('deepseek-v4.1-flash', 'DeepSeek V4.1 Flash 1214', 'chat'), model('claude-sonnet-5-5', 'Claude Sonnet 5.5', 'chat'),
          model('gpt-5.5', 'GPT 5.5', 'chat'), model('kimi-k3', 'Kimi K3', 'chat'), model('glm-5.3', 'GLM 5.3', 'chat'),
          model('big-pickle', 'Big Pickle', 'chat'), model('deepseek-v4.1-flash-free', 'DeepSeek V4.1 Flash Free', 'chat'),
          model('gpt-image-2.5-sunburst', 'GPT Image', 'image'), model('text-embedding-3-small', 'Embedding', 'embedding'), model('kokoro-82m', 'Kokoro', 'speech'),
        ] });
      }
      if (req.method === 'POST' && path === '/opencode/openai/v1/chat/completions') {
        if (req.headers.authorization !== `Bearer ${opencodeTestKey}`) return json(res, 401, { error: { message: 'Invalid API key', type: 'invalid_request_error' } });
        return json(res, 200, { id: 'chatcmpl-oc', object: 'chat.completion', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ summary: 'Looks fine.', findings: [], diagram: null, draftTests: null }) } }] });
      }
      return json(res, 404, { error: { message: 'not found' } });
    }
    if (req.method === 'GET' && path === '/compat-odd/v1/models') return json(res, 200, { result: ['something-else'] });
    // OpenAI and Anthropic model lists
    if (req.method === 'GET' && path === '/v1/models') {
      if (req.headers['x-api-key'] !== undefined) {
        if (req.headers['x-api-key'] !== anthropicTestKey || !req.headers['anthropic-version']) return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
        return json(res, 200, { data: [
          { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-09-21T00:00:00Z' },
          { type: 'model', id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', created_at: '2025-09-29T00:00:00Z' },
        ], has_more: false, first_id: 'claude-opus-5-5', last_id: 'claude-sonnet-4-5' });
      }
      if (req.headers.authorization !== `Bearer ${openaiTestKey}`) return json(res, 401, { error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } });
      return json(res, 200, { object: 'list', data: [
        { id: 'gpt-5-mini', object: 'model', created: 1, owned_by: 'openai' },
        { id: 'gpt-5', object: 'model', created: 1, owned_by: 'openai' },
        { id: 'text-embedding-3-small', object: 'model', created: 1, owned_by: 'openai' },
        { id: 'whisper-1', object: 'model', created: 1, owned_by: 'openai' },
      ] });
    }
    if (req.method === 'POST' && path === '/api/chat') {
      return json(res, 200, { message: { content: JSON.stringify({ summary: 'Looks fine.', findings: [], diagram: null, draftTests: null }) } });
    }
    json(res, 404, { message: 'mock: no route' });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin, managementUrl: `${origin}/mgmt`,
    teamToken: state.teamToken, deployKey: state.deployKey, appId: state.appId, slug: state.slug, installationId: state.installationId,
    webhookSecret: state.webhookSecret, pem, convexEnv: state.convexEnv, compatRequests: state.compatRequests, calls: state.calls,
    setConvexWorkerRoutesAvailable: (available) => { state.convexWorkerRoutesAvailable = available; },
    issuedTokens: state.issuedTokens, repositoryListTokens: state.repositoryListTokens,
    setRepositories: (names, selection) => { state.repositories = names; if (selection) state.selection = selection; },
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
