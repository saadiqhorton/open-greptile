import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import type { z } from 'zod';
import type { OpenedEvidenceFile } from '../flowcheck/evidence.ts';
import { WorkerError } from './github.ts';
import { selectByteRange } from './byte-range.ts';

export function respond(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(data));
}

export async function rawBody(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new WorkerError('invalid_request');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function parseBody<T>(req: IncomingMessage, schema: z.ZodType<T>, limit = 128_000) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new WorkerError('invalid_request');
  const bytes = await rawBody(req, limit);
  try {
    return schema.parse(JSON.parse(bytes.toString()));
  } catch {
    throw new WorkerError('invalid_request');
  }
}


/**
 * Streams an already-opened evidence file with its real length and byte-range support, so a browser video can
 * seek. The handle is closed once the response finishes, the client aborts, or a read fails; the path is never
 * sent. `req` supplies the `Range` header and `HEAD`; the caller has already authorised the request.
 */
export async function sendEvidenceFile(
  req: IncomingMessage,
  res: ServerResponse,
  file: OpenedEvidenceFile,
  contentType: string,
): Promise<void> {
  const headers: Record<string, string> = {
    'content-type': contentType,
    'cache-control': 'no-store',
    'accept-ranges': 'bytes',
  };
  try {
    const selection = selectByteRange(req.headers.range, file.size);
    if (selection.kind === 'unsatisfiable') {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${file.size}`, 'content-length': '0' });
      res.end();
      return;
    }
    const range = selection.kind === 'partial' ? selection.range : { start: 0, end: file.size - 1 };
    const length = file.size === 0 ? 0 : range.end - range.start + 1;
    const status = selection.kind === 'partial' ? 206 : 200;
    res.writeHead(status, {
      ...headers,
      'content-length': String(length),
      ...(selection.kind === 'partial' ? { 'content-range': `bytes ${range.start}-${range.end}/${file.size}` } : {}),
    });
    if (req.method === 'HEAD' || length === 0) {
      res.end();
      return;
    }
    const stream = file.handle.createReadStream({ start: range.start, end: range.end, autoClose: false });
    try {
      // pipeline ends the response and surfaces a client abort, so the file is released on every exit.
      await pipeline(stream, res);
    } catch {
      stream.destroy();
      res.destroy();
    }
  } finally {
    await file.close();
  }
}
