import { spawnSync } from 'node:child_process';
import { resolveCredentials } from './auth.ts';
import type { CliContext } from './context.ts';

export type ApiResult = { ok: true; body: unknown } | { ok: false; status: number; message: string };

// github.com/owner/repo as written by git remotes: https, ssh (`:`) or scp-like forms, optional `.git`.
const githubRemotePattern = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com[/:]|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

export type ApiMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

/**
 * Sends a request to a `/v1` path. Undefined query params are dropped; arrays repeat the key.
 * With `dryRun` the request is printed without its key, and nothing is sent.
 */
export async function apiRequest(
  context: CliContext,
  method: ApiMethod,
  path: string,
  options: { query?: Record<string, string | string[] | undefined>; body?: unknown; dryRun?: boolean } = {},
): Promise<ApiResult> {
  const credentials = await resolveCredentials(context);
  if (!credentials.ok) return { ok: false, status: 0, message: credentials.message };
  const { apiBaseUrl, apiKey } = credentials.value;
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(options.query ?? {})) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(name, item);
  }
  const suffix = params.toString() === '' ? '' : `?${params.toString()}`;
  const url = `${apiBaseUrl}${path}${suffix}`;
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  if (options.dryRun) {
    context.stdout(`${method} ${url}\nAuthorization: Bearer <API key>\n${payload === undefined ? '' : `Content-Type: application/json\n${payload}\n`}`);
    return { ok: true, body: undefined };
  }
  let response: Response;
  try {
    response = await context.fetch(url, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: payload,
      redirect: 'error',
    });
  } catch {
    return { ok: false, status: 0, message: `Could not reach ${apiBaseUrl}.` };
  }
  if (response.status === 401) return { ok: false, status: 401, message: 'The API key was rejected. Sign in again.' };
  if (!response.ok) return { ok: false, status: response.status, message: `${path} returned HTTP ${response.status}.` };
  // 204 No Content (a deleted rule) has no body to read.
  if (response.status === 204) return { ok: true, body: undefined };
  return { ok: true, body: await response.json() };
}

/** GET a `/v1` path with query params. */
export function apiGet(context: CliContext, path: string, query: Record<string, string | string[] | undefined> = {}): Promise<ApiResult> {
  return apiRequest(context, 'GET', path, { query });
}

export function printJson(context: CliContext, value: unknown): void {
  context.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

/** Runs git in `cwd`; returns undefined when git fails or is absent. */
export function git(cwd: string, args: string[]): string | undefined {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) return undefined;
  return result.stdout.trim();
}

/** The GitHub owner and repository of the `origin` remote, or undefined when there is none or it is not GitHub. */
export function githubRepoOf(cwd: string): { owner: string; repo: string } | undefined {
  const url = git(cwd, ['remote', 'get-url', 'origin']);
  const match = url === undefined ? null : githubRemotePattern.exec(url);
  return match ? { owner: match[1]!, repo: match[2]! } : undefined;
}
