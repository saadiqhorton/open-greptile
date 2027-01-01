import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { requirePermission, verifyApiKey, type ApiKeyRecord, type ApiPermission } from './keys.ts';
import { consumeRateLimit } from './rate-limit.ts';
import { ApiProblem, sendProblem } from './problem.ts';

export type ApiRoute = {
  method: string;
  /** Pattern such as `/v1/x/:id`; each `:name` segment matches one path segment. */
  path: string;
  bodyLimit?: number;
  /** Checked against the key's role after routing and before the body is read; a missing permission is 403 permission_required. */
  permission?: ApiPermission;
  /** Use z.strictObject for object bodies; undeclared keys are refused either way. */
  body?: z.ZodType;
  query?: z.ZodType;
  handler: (ctx: { key: ApiKeyRecord; params: Record<string, string>; query: unknown; body: unknown }) => Promise<{ status: number; body?: unknown; headers?: Record<string, string> }>;
};

/** API-18: general JSON bodies on /v1 are limited to 50 MB unless a route sets its own `bodyLimit`. */
const defaultBodyLimit = 50_000_000;
const retryAfterSeconds = 5;

/** Checks the bearer key, then routes, then the body and query. Every failure is an RFC 9457 problem. */
export async function handleApiV1(req: IncomingMessage, res: ServerResponse, routes: ApiRoute[]): Promise<void> {
  const instance = req.url ?? '/';
  try {
    const key = authenticate(req);
    // API-73: every response to an authenticated request carries the key's rate-limit headers.
    for (const [name, value] of Object.entries(consumeRateLimit(key.id))) res.setHeader(name, value);
    const url = new URL(req.url ?? '/', 'http://localhost');
    const match = findRoute(routes, req.method ?? '', url.pathname);
    if (!match) {
      throw new ApiProblem(404, 'unknown_endpoint', 'Unknown endpoint', `No ${req.method ?? ''} ${url.pathname} endpoint exists.`);
    }
    const { route, params } = match;
    if (route.permission !== undefined) requirePermission(key, route.permission);
    const body = await readJsonBody(req, res, route.bodyLimit ?? defaultBodyLimit);
    // A repeated key (?status=a&status=b) arrives as a list; schemas that expect one value reject it.
    const entries = [...new Set(url.searchParams.keys())].map((name) => {
      const values = url.searchParams.getAll(name);
      return [name, values.length === 1 ? values[0] : values] as const;
    });
    const query = validate(route.query, Object.fromEntries(entries), 'query');
    const result = await route.handler({ key, params, query, body: validate(route.body, body, 'body') });
    sendResult(res, result);
  } catch (error) {
    // Drain any unread request body so the client receives the response instead of a reset.
    req.resume();
    if (error instanceof ApiProblem) {
      if (error.status === 401) res.setHeader('www-authenticate', 'Bearer');
      for (const [name, value] of Object.entries(error.headers ?? {})) res.setHeader(name, value);
      sendProblem(res, error, instance);
      return;
    }
    console.error('API v1 request failed:', error);
    if (res.headersSent) {
      res.end();
      return;
    }
    res.setHeader('retry-after', String(retryAfterSeconds));
    sendProblem(res, new ApiProblem(500, 'internal_server_error', 'Internal server error', 'Retry safe requests with exponential backoff, starting after the Retry-After delay.'), instance);
  }
}

function authenticate(req: IncomingMessage): ApiKeyRecord {
  const match = /^Bearer (og_[A-Za-z0-9_-]+)$/i.exec(req.headers.authorization ?? '');
  const key = match ? verifyApiKey(match[1]) : undefined;
  if (!key) {
    throw new ApiProblem(401, 'unauthorized', 'Unauthorized', 'The API key is missing, malformed, unknown, expired or revoked.');
  }
  return key;
}

function findRoute(routes: ApiRoute[], method: string, pathname: string) {
  for (const route of routes) {
    if (route.method !== method) continue;
    const params = matchPath(route.path, pathname);
    if (params) return { route, params };
  }
  return undefined;
}

function matchPath(pattern: string, pathname: string): Record<string, string> | undefined {
  const want = pattern.split('/');
  const got = pathname.split('/');
  if (want.length !== got.length) return undefined;
  const params: Record<string, string> = {};
  for (let index = 0; index < want.length; index += 1) {
    const segment = want[index];
    if (segment.startsWith(':')) {
      let value: string;
      try {
        value = decodeURIComponent(got[index]);
      } catch {
        return undefined;
      }
      if (value === '') return undefined;
      params[segment.slice(1)] = value;
    } else if (segment !== got[index]) {
      return undefined;
    }
  }
  return params;
}

/**
 * Reads the body within the limit. Any Content-Encoding is refused before reading; a
 * non-empty body must be application/json. Returns undefined for an empty body.
 */
async function readJsonBody(req: IncomingMessage, res: ServerResponse, limit: number): Promise<unknown> {
  if (req.headers['content-encoding'] !== undefined) {
    throw new ApiProblem(415, 'unsupported_media_type', 'Unsupported media type', 'Compressed request bodies are not supported.');
  }
  const tooLarge = new ApiProblem(413, 'payload_too_large', 'Payload too large', `The request body is larger than ${limit} bytes.`);
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    res.setHeader('connection', 'close');
    throw tooLarge;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer: Buffer = chunk;
    size += buffer.length;
    if (size > limit) {
      res.setHeader('connection', 'close');
      throw tooLarge;
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.length === 0) return undefined;
  const mediaType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new ApiProblem(415, 'unsupported_media_type', 'Unsupported media type', 'Send the request body as application/json.');
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new ApiProblem(400, 'bad_request', 'Invalid request body', 'The body is not valid JSON.');
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks a body or query against its schema. Keys the schema does not declare are
 * unknown_field even when the schema is not strict; anything else that fails is bad_request.
 */
function validate(schema: z.ZodType | undefined, value: unknown, what: 'body' | 'query'): unknown {
  if (!schema) {
    if (value === undefined || (isPlainObject(value) && Object.keys(value).length === 0)) return undefined;
    if (isPlainObject(value)) {
      throw new ApiProblem(400, 'unknown_field', 'Unknown field', `The ${what} field "${Object.keys(value)[0]}" is not accepted here.`);
    }
    throw new ApiProblem(400, 'bad_request', 'Invalid request', `The ${what} is not accepted here.`);
  }
  if (schema instanceof z.ZodObject && isPlainObject(value)) {
    const shape: Record<string, unknown> = schema.shape;
    const unknown = Object.keys(value).find((name) => !(name in shape));
    if (unknown !== undefined) {
      throw new ApiProblem(400, 'unknown_field', 'Unknown field', `The ${what} field "${unknown}" is not accepted here.`);
    }
  }
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
  throw new ApiProblem(400, 'bad_request', 'Invalid request', `${where}${issue?.message ?? `The ${what} is invalid.`}`);
}

function sendResult(res: ServerResponse, result: { status: number; body?: unknown; headers?: Record<string, string> }) {
  for (const [name, value] of Object.entries(result.headers ?? {})) res.setHeader(name, value);
  if (result.body === undefined) {
    res.writeHead(result.status);
    res.end();
    return;
  }
  const json = JSON.stringify(result.body);
  res.writeHead(result.status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(json),
  });
  res.end(json);
}
