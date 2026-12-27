import { createSign, randomBytes } from 'node:crypto';
import { githubApiUrl, githubWebUrl } from './config-schema.ts';

/**
 * One-click GitHub App setup through GitHub's App manifest flow
 * (docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest):
 *
 * 1. The dashboard posts a manifest to github.com/settings/apps/new?state=… and the
 *    owner clicks "Create GitHub App" there.
 * 2. GitHub redirects to redirect_url with ?code=…&state=….
 * 3. The worker exchanges the code at POST /app-manifests/{code}/conversions for the
 *    App ID, private key and webhook secret (all within one hour).
 * 4. The owner installs the App; GitHub sends them to setup_url with
 *    ?installation_id=…, which the worker verifies with the App's own JWT.
 */

type Env = Record<string, string | undefined>;

export const appPermissions = { contents: 'read', pull_requests: 'write', checks: 'write', metadata: 'read' } as const;
export const appEvents = ['pull_request', 'pull_request_review_comment', 'issue_comment'] as const;

export class GithubSetupError extends Error {}

/** Unguessable, single-use, one-hour values that tie a GitHub redirect to a flow this dashboard started. */
export class PendingStates<T> {
  #states = new Map<string, { value: T; expires: number }>();
  readonly lifetimeMs: number;
  constructor(lifetimeMs = 60 * 60_000) {
    this.lifetimeMs = lifetimeMs;
  }
  create(value: T, now = Date.now()) {
    for (const [key, entry] of this.#states) if (entry.expires <= now) this.#states.delete(key);
    const state = randomBytes(24).toString('base64url');
    this.#states.set(state, { value, expires: now + this.lifetimeMs });
    return state;
  }
  take(state: string | null | undefined, now = Date.now()) {
    if (!state) return undefined;
    const entry = this.#states.get(state);
    if (!entry) return undefined;
    this.#states.delete(state);
    return entry.expires > now ? entry.value : undefined;
  }
}

export const appNamePattern = /^[A-Za-z0-9][\w .-]{0,33}$/;
const organizationPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export function defaultAppName() {
  return `open-greptile-${randomBytes(3).toString('hex')}`;
}

export function validWebhookUrl(value: string) {
  try {
    const url = new URL(value);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    return (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) && url.pathname === '/github/webhook' && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** The manifest GitHub turns into an App: private, the review permissions, subscribed events and worker webhook. */
export function buildManifest(options: { name: string; dashboardOrigin: string; webhookUrl: string }) {
  return {
    name: options.name,
    url: options.dashboardOrigin,
    description: 'Self-hosted pull request reviews by OpenGreptile.',
    hook_attributes: { url: options.webhookUrl, active: true },
    redirect_url: `${options.dashboardOrigin}/setup/github/created`,
    setup_url: `${options.dashboardOrigin}/setup/github/installed`,
    setup_on_update: true,
    public: false,
    request_oauth_on_install: false,
    default_permissions: { ...appPermissions },
    default_events: [...appEvents],
  };
}

/** Where the manifest form is posted: the owner's personal account, or an organization. */
export function manifestAction(env: Env, state: string, organization?: string) {
  const web = githubWebUrl(env);
  const path = organization ? `/organizations/${encodeURIComponent(organization)}/settings/apps/new` : '/settings/apps/new';
  return `${web}${path}?state=${encodeURIComponent(state)}`;
}

export function validOrganization(value: string) {
  return organizationPattern.test(value);
}

export function installUrl(env: Env, slug: string, state: string) {
  return `${githubWebUrl(env)}/apps/${encodeURIComponent(slug)}/installations/new?state=${encodeURIComponent(state)}`;
}

export interface CreatedApp {
  id: number;
  slug: string;
  pem: string;
  webhookSecret: string;
  htmlUrl?: string;
  owner?: string;
}

async function githubJson(response: Response, what: string) {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const message = (body as { message?: string } | undefined)?.message;
    throw new GithubSetupError(`GitHub answered ${response.status} to ${what}${message ? `: ${message}` : ''}.`);
  }
  return body;
}

/** Step 3: the one-hour code for the App's credentials. */
export async function convertManifestCode(env: Env, code: string): Promise<CreatedApp> {
  if (!/^[\w-]{1,100}$/.test(code)) throw new GithubSetupError('GitHub sent back a code this worker does not recognise.');
  const response = await fetch(`${githubApiUrl(env)}/app-manifests/${encodeURIComponent(code)}/conversions`, {
    method: 'POST',
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'open-greptile-setup' },
    signal: AbortSignal.timeout(20_000),
  });
  const body = await githubJson(response, 'the App credentials request') as Record<string, unknown> | undefined;
  const id = body?.id;
  const slug = body?.slug;
  const pem = body?.pem;
  const webhookSecret = body?.webhook_secret;
  if (typeof id !== 'number' || typeof slug !== 'string' || typeof pem !== 'string' || !pem.includes('PRIVATE KEY') || typeof webhookSecret !== 'string') {
    throw new GithubSetupError('GitHub created the App but its answer was missing the App ID, private key or webhook secret.');
  }
  const owner = (body?.owner as { login?: unknown } | undefined)?.login;
  return {
    id, slug, pem, webhookSecret,
    ...(typeof body?.html_url === 'string' ? { htmlUrl: body.html_url } : {}),
    ...(typeof owner === 'string' ? { owner } : {}),
  };
}

/** A ten-minute App JWT (RS256), as GitHub requires for /app endpoints. */
export function appJwt(appId: string | number, pem: string, now = Math.floor(Date.now() / 1000)) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 540, iss: String(appId) })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(pem).toString('base64url')}`;
}

export interface Installation { id: number; account: string }

function appHeaders(appId: string | number, pem: string) {
  return {
    accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'open-greptile-setup',
    authorization: `Bearer ${appJwt(appId, pem)}`,
  };
}

function toInstallation(value: unknown): Installation | undefined {
  const item = value as { id?: unknown; account?: { login?: unknown } } | undefined;
  return typeof item?.id === 'number' && typeof item.account?.login === 'string' ? { id: item.id, account: item.account.login } : undefined;
}

/** The App's installations. Only this App's own JWT can list them, so every id here is ours. */
export async function listInstallations(env: Env, appId: string | number, pem: string): Promise<Installation[]> {
  const response = await fetch(`${githubApiUrl(env)}/app/installations?per_page=100`, { headers: appHeaders(appId, pem), signal: AbortSignal.timeout(20_000) });
  const body = await githubJson(response, 'the installation list');
  return Array.isArray(body) ? body.map(toInstallation).filter((item): item is Installation => Boolean(item)) : [];
}

/** Confirms an installation id from a redirect really belongs to this App. */
export async function verifyInstallation(env: Env, appId: string | number, pem: string, installationId: number) {
  const response = await fetch(`${githubApiUrl(env)}/app/installations/${installationId}`, { headers: appHeaders(appId, pem), signal: AbortSignal.timeout(20_000) });
  if (response.status === 404) return undefined;
  return toInstallation(await githubJson(response, 'the installation check'));
}
