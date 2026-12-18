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
 * - Ollama (/api/chat), answering a schema-valid review with no findings.
 */
import { generateKeyPairSync, verify } from 'node:crypto';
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
      if (req.method === 'GET' && path === `/app/installations/${state.installationId}`) return json(res, 200, { id: state.installationId, account: { login: 'owner' } });
      if (req.method === 'POST' && path === `/app/installations/${state.installationId}/access_tokens`) {
        return json(res, 201, { token: `ghs_${'a'.repeat(36)}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      }
      return json(res, 404, { message: 'Not Found' });
    }
    if (req.method === 'GET' && path === '/installation/repositories') return json(res, 200, { total_count: 2, repositories: [] });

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
      if (req.headers.authorization !== `Bearer ${state.convexEnv.get('WORKER_TOKEN')}`) return json(res, 401, { error: 'unauthorized' });
      return json(res, 200, path === '/worker/history' ? [] : null);
    }

    // Ollama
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
    webhookSecret: state.webhookSecret, pem, convexEnv: state.convexEnv, calls: state.calls,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
