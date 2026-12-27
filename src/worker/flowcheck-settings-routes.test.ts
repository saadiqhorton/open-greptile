import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { SettingsStore } from '../flowcheck/settings-store.ts';
import { AuditLog } from './audit-log.ts';
import { createFlowcheckSettingsRoutes, type ApiRequest, type SettingsRouteHandler } from './flowcheck-settings-routes.ts';
import type { RouteResult } from './flowcheck-routes.ts';

let now: number;
let audit: AuditLog;
let route: SettingsRouteHandler;

beforeEach(() => {
  now = 1000;
  const database = new DatabaseSync(':memory:');
  audit = new AuditLog(database);
  route = createFlowcheckSettingsRoutes({ settings: new SettingsStore(database), audit, now: () => now });
});

const orgRule = { id: 'release-branches', name: 'Release branches', branches: ['release/*'], labels: [], authors: [], paths: [] };
const repoRule = { id: 'docs-only', name: 'Docs', branches: [], labels: [], authors: [], paths: ['docs/**'] };

async function send(
  method: string,
  path: string,
  parts: { query?: Record<string, string>; body?: unknown; actor?: string } = {},
): Promise<RouteResult> {
  const request: ApiRequest = { method, path, query: parts.query ?? {}, body: parts.body, actor: parts.actor ?? 'dashboard' };
  const result = await route(request);
  if (!result) throw new Error(`no route for ${method} ${path}`);
  return result;
}

const settings = (scope: string) => send('GET', '/api/flowcheck/settings', { query: { scope } });
const saveSettings = (scope: string, overrides: unknown, actor?: string) =>
  send('PUT', '/api/flowcheck/settings', { body: { scope, overrides }, actor });

describe('flowcheck settings', () => {
  it('shows a repository its own rules on top of the organization rules it inherits', async () => {
    await saveSettings('*', { when: 'sometimes', rules: [orgRule] });
    await saveSettings('acme/web', { rules: [repoRule], events: ['opened'] });

    const { status, body } = await settings('acme/web');
    expect(status).toBe(200);
    expect(body).toMatchObject({
      overrides: { rules: [repoRule], events: ['opened'] },
      effective: { when: 'sometimes', rules: [orgRule, repoRule], events: ['opened'] },
      inheritedRules: [orgRule],
    });
  });

  it('inherits nothing for the organization itself', async () => {
    await saveSettings('*', { rules: [orgRule] });
    expect((await settings('*')).body).toMatchObject({ effective: { rules: [orgRule] }, inheritedRules: [] });
  });

  it('returns a repository to the organization when it saves {}', async () => {
    await saveSettings('*', { liveProgress: false });
    await saveSettings('acme/web', { liveProgress: true });
    expect((await settings('acme/web')).body).toMatchObject({ effective: { liveProgress: true } });

    const { status, body } = await saveSettings('acme/web', {});
    expect(status).toBe(200);
    expect(body).toMatchObject({ overrides: {}, effective: { liveProgress: false } });
  });

  it('records each change in the audit log with its actor, scope and time', async () => {
    now = 5000;
    await saveSettings('acme/web', { autoApprove: true, generatedFlows: 'run' }, 'alice');
    expect(audit.list().entries[0]).toMatchObject({
      actor: 'alice',
      action: 'flowcheck.settings.update',
      scope: 'acme/web',
      at: 5000,
      detail: { fields: 'autoApprove,generatedFlows' },
    });
  });

  it('refuses an invalid scope with 400 naming the field, and records nothing', async () => {
    const { status, body } = await saveSettings('acme', {});
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: 'invalid_scope', field: 'scope' });
    expect(audit.list().entries).toEqual([]);
  });

  it('refuses a missing scope on read', async () => {
    expect((await send('GET', '/api/flowcheck/settings')).body).toMatchObject({ error: 'invalid_scope', field: 'scope' });
  });

  it('refuses settings the schema rejects and keeps the previous ones', async () => {
    await saveSettings('acme/web', { autoApprove: true });
    const { status, body } = await saveSettings('acme/web', { when: 'never' });
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: 'invalid_settings', field: 'when' });
    expect((await settings('acme/web')).body).toMatchObject({ overrides: { autoApprove: true } });
    expect(audit.list().entries).toHaveLength(1);
  });

  it('refuses a body that is not an object', async () => {
    expect((await send('PUT', '/api/flowcheck/settings', { body: 'text' })).status).toBe(400);
  });
});

describe('flowcheck author preferences', () => {
  const preferences = () => send('GET', '/api/flowcheck/author-preferences');
  const setPreference = (login: string, value: unknown) =>
    send('PUT', '/api/flowcheck/author-preferences', { body: { login, value } });

  it('lists the authors who opted out', async () => {
    expect((await preferences()).body).toEqual({ preferences: [] });
    const { status, body } = await setPreference('octocat', 'off');
    expect(status).toBe(200);
    expect(body).toEqual({ preferences: [{ login: 'octocat', value: 'off' }] });
  });

  it('puts an author back to default when saved as default', async () => {
    await setPreference('octocat', 'off');
    expect((await setPreference('octocat', 'default')).body).toEqual({ preferences: [] });
  });

  it('treats logins without case as one author, and audits the change against the organization', async () => {
    await setPreference('Octocat', 'off');
    expect((await preferences()).body).toEqual({ preferences: [{ login: 'Octocat', value: 'off' }] });
    await setPreference('OCTOCAT', 'default');
    expect((await preferences()).body).toEqual({ preferences: [] });
    expect(audit.list().entries[0]).toMatchObject({
      action: 'flowcheck.settings.update',
      scope: '*',
      target: 'author:OCTOCAT',
      detail: { preference: 'default' },
    });
  });

  it('refuses a value other than default or off, naming the field, and records nothing', async () => {
    const { status, body } = await setPreference('octocat', 'on');
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: 'invalid_preference', field: 'value' });
    expect(audit.list().entries).toEqual([]);
  });

  it('refuses text that is not a GitHub login', async () => {
    expect((await setPreference('bad login', 'off')).body).toMatchObject({ error: 'invalid_login', field: 'login' });
  });

  it('refuses a body that is not an object', async () => {
    expect((await send('PUT', '/api/flowcheck/author-preferences', { body: null })).body).toEqual({ error: 'invalid_request' });
  });
});

describe('route matching', () => {
  it('leaves paths and methods it does not own to other route modules', async () => {
    expect(await route({ method: 'GET', path: '/api/flowcheck/environment', query: {}, body: undefined, actor: 'a' })).toBeUndefined();
    expect(await route({ method: 'DELETE', path: '/api/flowcheck/settings', query: {}, body: undefined, actor: 'a' })).toBeUndefined();
  });
});
