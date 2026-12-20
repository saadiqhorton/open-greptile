import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { convexManagementUrl } from './config-schema.ts';
import { redact } from './redact.ts';

/**
 * One-click Convex setup, using only documented Convex interfaces:
 *
 * - Management API (api.convex.dev/v1, `Authorization: Bearer <team access token>`):
 *   GET /token_details, GET /teams/{id}/projects, POST /teams/{id}/create_project,
 *   GET /projects/{id}/list_deployments, POST /projects/{id}/create_deployment,
 *   POST /deployments/{name}/create_deploy_key.
 * - Deployment API (`<deployment>.convex.cloud/api/v1`, `Authorization: Convex <deploy key>`):
 *   POST /update_environment_variables.
 * - The Convex CLI's `convex deploy`, which runs without prompts when CONVEX_DEPLOY_KEY
 *   is set, to push this repository's convex/ functions.
 *
 * With a team access token the worker finds or creates the project and its
 * production deployment and mints its own deploy key; with a deploy key it uses
 * that deployment as it is.
 */

type Env = Record<string, string | undefined>;

export class ConvexSetupError extends Error {}

export const projectName = 'open-greptile';
const deployKeyActions = ['deployment:deploy', 'deployment:env:view', 'deployment:env:write'];

export type Credential =
  | { kind: 'deploy-key'; deployKey: string; deploymentName: string }
  | { kind: 'team-token'; token: string };

/**
 * Tells a deploy key from a team access token. Deploy keys carry their deployment:
 * `prod:<name>|…`, `dev:<name>|…`, or an admin key `<name>|…`.
 */
export function readCredential(value: string): Credential {
  const text = value.trim();
  if (!text || text.length > 2000 || /\s/.test(text)) throw new ConvexSetupError('That does not look like a Convex key. Paste the whole value, without spaces.');
  const bar = text.indexOf('|');
  if (bar === -1) return { kind: 'team-token', token: text };
  const prefix = text.slice(0, bar);
  if (prefix.startsWith('preview:') || prefix.startsWith('project:')) {
    throw new ConvexSetupError('That is a preview or project key. Use a production deploy key, or a team access token.');
  }
  const name = prefix.replace(/^(prod|dev):/, '');
  if (!/^[a-z0-9-]{3,64}$/.test(name)) throw new ConvexSetupError('The deploy key does not name a deployment this worker recognises.');
  return { kind: 'deploy-key', deployKey: text, deploymentName: name };
}

/** HTTP actions (the worker routes) live on the deployment's .convex.site host. */
export function siteUrlFor(deploymentUrl: string) {
  const url = new URL(deploymentUrl);
  if (url.hostname.endsWith('.convex.cloud')) url.hostname = url.hostname.replace(/\.convex\.cloud$/, '.convex.site');
  return url.origin;
}

export function deploymentUrlFor(name: string) {
  return `https://${name}.convex.cloud`;
}

async function managementCall(env: Env, token: string, path: string, init: { method?: string; body?: unknown } = {}) {
  const response = await fetch(`${convexManagementUrl(env)}${path}`, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(30_000),
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const message = (body as { message?: string } | undefined)?.message;
    if (response.status === 401 || response.status === 403) {
      throw new ConvexSetupError(`Convex refused the access token (${response.status}). Create a team access token in Convex (Team settings → Access tokens) and paste it again.`);
    }
    throw new ConvexSetupError(`Convex answered ${response.status} to ${path}${message ? `: ${message}` : ''}.`);
  }
  return body as Record<string, unknown> & unknown[];
}

/** Finds or creates the open-greptile project and its production deployment, then mints a deploy key for it. */
export async function provisionWithTeamToken(env: Env, token: string) {
  const details = await managementCall(env, token, '/token_details');
  let projectId: number | undefined = typeof details.projectId === 'number' ? details.projectId : undefined;
  let deploymentName: string | undefined;
  let deploymentUrl: string | undefined;
  if (projectId === undefined) {
    const teamId = details.teamId;
    if (typeof teamId !== 'number') throw new ConvexSetupError('Convex did not say which team this token belongs to. Use a team access token.');
    const projects = await managementCall(env, token, `/teams/${teamId}/projects`);
    const items = Array.isArray(projects.items) ? projects.items as Array<{ id?: unknown; slug?: unknown; name?: unknown }> : [];
    const existing = items.find((item) => item.slug === projectName || item.name === projectName);
    if (existing && typeof existing.id === 'number') {
      projectId = existing.id;
    } else {
      const created = await managementCall(env, token, `/teams/${teamId}/create_project`, { method: 'POST', body: { projectName, deploymentType: 'prod' } });
      if (typeof created.projectId !== 'number' || typeof created.deploymentName !== 'string' || typeof created.deploymentUrl !== 'string') {
        throw new ConvexSetupError('Convex created the project but did not return its deployment.');
      }
      projectId = created.projectId;
      deploymentName = created.deploymentName;
      deploymentUrl = created.deploymentUrl;
    }
  }
  if (!deploymentName) {
    const deployments = await managementCall(env, token, `/projects/${projectId}/list_deployments`);
    const list = Array.isArray(deployments) ? deployments as Array<{ name?: unknown; deploymentUrl?: unknown; deploymentType?: unknown; isDefault?: unknown }> : [];
    let production = list.find((item) => item.deploymentType === 'prod' && item.isDefault) ?? list.find((item) => item.deploymentType === 'prod');
    if (!production) {
      production = await managementCall(env, token, `/projects/${projectId}/create_deployment`, { method: 'POST', body: { type: 'prod' } }) as unknown as typeof production;
    }
    if (typeof production?.name !== 'string' || typeof production.deploymentUrl !== 'string') {
      throw new ConvexSetupError('Convex did not return a production deployment for the project.');
    }
    deploymentName = production.name;
    deploymentUrl = production.deploymentUrl;
  }
  const key = await managementCall(env, token, `/deployments/${encodeURIComponent(deploymentName)}/create_deploy_key`, {
    method: 'POST', body: { name: 'open-greptile-worker', allowedActions: deployKeyActions },
  });
  if (typeof key.deployKey !== 'string') throw new ConvexSetupError('Convex did not return a deploy key.');
  return { deploymentName, deploymentUrl: deploymentUrl!, deployKey: key.deployKey };
}

/** Sets deployment environment variables through the deployment API. Values are never logged. */
export async function setDeploymentEnv(deploymentUrl: string, deployKey: string, values: Record<string, string>) {
  const response = await fetch(`${deploymentUrl.replace(/\/+$/, '')}/api/v1/update_environment_variables`, {
    method: 'POST',
    headers: { authorization: `Convex ${deployKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ changes: Object.entries(values).map(([name, value]) => ({ name, value })) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.ok) return;
  if (response.status === 401 || response.status === 403) {
    throw new ConvexSetupError(`Convex refused to set environment variables (${response.status}). The deploy key needs the "Write environment variables" permission; paste a team access token instead and the worker will mint one that has it.`);
  }
  throw new ConvexSetupError(`Convex answered ${response.status} when setting environment variables.`);
}

export type PushResult = { status: 'pushed' } | { status: 'skipped'; reason: string };

/**
 * Pushes this repository's convex/ functions with the Convex CLI. The key goes only
 * into the child's environment. CONVEX_PUSH=off skips it, for people who deploy
 * convex/ themselves.
 */
export async function pushFunctions(env: Env, deployKey: string, root = process.cwd()): Promise<PushResult> {
  if (env.CONVEX_PUSH === 'off') return { status: 'skipped', reason: 'CONVEX_PUSH=off: the functions are deployed separately.' };
  if (!existsSync(resolve(root, 'convex', 'http.ts'))) return { status: 'skipped', reason: 'this install has no convex/ folder to push.' };
  let cli: string;
  try {
    const convexPackage = createRequire(resolve(root, 'package.json')).resolve('convex/package.json');
    cli = resolve(dirname(convexPackage), 'bin/main.js');
  } catch {
    return { status: 'skipped', reason: 'the Convex CLI is not installed here.' };
  }
  if (!existsSync(cli)) return { status: 'skipped', reason: 'the Convex CLI is not installed here.' };
  const childEnv: Env = { ...process.env, CONVEX_DEPLOY_KEY: deployKey };
  delete childEnv.CONVEX_DEPLOYMENT;
  const output = await new Promise<{ code: number | null; text: string }>((done) => {
    const child = spawn(process.execPath, [cli, 'deploy', '--typecheck', 'disable', '--codegen', 'disable'], {
      cwd: root, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let text = '';
    const keep = (chunk: Buffer) => { text = (text + chunk.toString()).slice(-4000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => child.kill('SIGTERM'), 5 * 60_000);
    child.on('close', (code) => { clearTimeout(timer); done({ code, text }); });
    child.on('error', (error) => { clearTimeout(timer); done({ code: -1, text: error.message }); });
  });
  if (output.code !== 0) {
    const tail = redact(output.text, { ...env, CONVEX_DEPLOY_KEY: deployKey }).trim().split('\n').slice(-4).join(' ');
    throw new ConvexSetupError(`Pushing the Convex functions failed: ${tail || `exit ${output.code}`}`);
  }
  return { status: 'pushed' };
}
