import { createHash } from 'node:crypto';
import { ApiProblem } from './problem.ts';

/**
 * Cursor pagination for v1 lists. A cursor is `v1.` plus base64url of `<offset>.<scope tag>`.
 * The scope tag is a hash of the list name, filters and organization, so a cursor from
 * another list, organization or filter set is rejected. It is opaque to clients, at most
 * 64 characters, and the `v1.` prefix lets a future encoding reject old cursors cleanly.
 */
export type PageOptions = {
  pageSize?: string;
  cursor?: string;
  defaultSize: number;
  max: number;
  scope: string;
};

const cursorPrefix = 'v1.';
const maxCursorLength = 64;

function scopeTag(scope: string) {
  return createHash('sha256').update(scope).digest('hex').slice(0, 24);
}

function pageSizeOf(raw: string | undefined, defaultSize: number, max: number) {
  if (raw === undefined) return defaultSize;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    throw new ApiProblem(400, 'bad_request', 'Invalid request', 'pageSize must be a positive integer.');
  }
  return Math.min(Number(raw), max);
}

function offsetOf(cursor: string, scope: string) {
  const invalid = new ApiProblem(400, 'invalid_cursor', 'Invalid cursor', 'Restart the list by omitting cursor.');
  if (cursor.length > maxCursorLength || !cursor.startsWith(cursorPrefix)) throw invalid;
  const encoded = cursor.slice(cursorPrefix.length);
  const payload = Buffer.from(encoded, 'base64url').toString('utf8');
  // Strict decode: re-encoding must give back exactly what was sent.
  if (Buffer.from(payload, 'utf8').toString('base64url') !== encoded) throw invalid;
  const match = /^(0|[1-9]\d{0,12})\.([0-9a-f]{24})$/.exec(payload);
  if (!match || match[2] !== scopeTag(scope)) throw invalid;
  return Number(match[1]);
}

export function paginate<T>(items: T[], options: PageOptions): { items: T[]; nextCursor: string | null } {
  const size = pageSizeOf(options.pageSize, options.defaultSize, options.max);
  const offset = options.cursor === undefined ? 0 : offsetOf(options.cursor, options.scope);
  const next = offset + size;
  return {
    items: items.slice(offset, next),
    nextCursor: next < items.length ? `${cursorPrefix}${Buffer.from(`${next}.${scopeTag(options.scope)}`).toString('base64url')}` : null,
  };
}
