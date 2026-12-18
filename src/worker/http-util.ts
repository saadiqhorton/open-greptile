import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';
import { WorkerError } from './github.ts';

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

export async function parseBody<T>(req: IncomingMessage, schema: z.ZodType<T>) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new WorkerError('invalid_request');
  const bytes = await rawBody(req, 128_000);
  try {
    return schema.parse(JSON.parse(bytes.toString()));
  } catch {
    throw new WorkerError('invalid_request');
  }
}
