/**
 * Real HTTP behaviour of the evidence artifact transport: a real ephemeral Node server serves real files through
 * openEvidenceFile + sendEvidenceFile, so the bytes, length headers and range answers are what a browser sees.
 */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { contentTypeFor, openEvidenceFile } from '../flowcheck/evidence.ts';
import { respond, sendEvidenceFile } from './http-util.ts';

const VIDEO = 'webm-video-bytes';
const NAME = 'clip.webm';
const LAST = VIDEO.length - 1;

let root: string;
let outside: string;
let server: Server;
let port: number;
let closedFile: Promise<void>;
let releaseClosedFile: () => void;

/** Serves one file exactly as main.ts does: safe open, 404 when it cannot be opened, streamed bytes. */
function serveEvidence(req: IncomingMessage, res: ServerResponse) {
  return (async () => {
    if ((req.url ?? '/') !== '/' + NAME) return respond(res, 404, { error: 'artifact_not_found' });
    const opened = await openEvidenceFile(join(root, NAME)).catch(() => undefined);
    if (!opened) return respond(res, 404, { error: 'artifact_not_found' });
    await sendEvidenceFile(req, res, {
      ...opened,
      close: () => {
        releaseClosedFile();
        return opened.close();
      },
    }, contentTypeFor(NAME));
  })();
}

type Reply = { status: number; headers: IncomingMessage['headers']; body: Buffer };

function get(path: string, headers: Record<string, string> = {}): Promise<Reply> {
  const reply = Promise.withResolvers<Reply>();
  const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => reply.resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    res.on('error', reply.reject);
  });
  req.on('error', reply.reject);
  req.end();
  return reply.promise;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    void serveEvidence(req, res).catch(() => {
      if (!res.headersSent) respond(res, 500, { error: 'test_failure' });
      else res.destroy();
    });
  });
  const listening = Promise.withResolvers<number>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (address === null || typeof address === 'string') return listening.reject(new Error('no port'));
    listening.resolve(address.port);
  });
  port = await listening.promise;
});

afterAll(async () => {
  const stopped = Promise.withResolvers<void>();
  server.close((error) => (error ? stopped.reject(error) : stopped.resolve()));
  await stopped.promise;
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flowcheck-http-'));
  outside = mkdtempSync(join(tmpdir(), 'flowcheck-outside-'));
  const signal = Promise.withResolvers<void>();
  closedFile = signal.promise;
  releaseClosedFile = () => signal.resolve();
  writeFileSync(join(root, NAME), VIDEO);
  writeFileSync(join(outside, 'host.txt'), 'outside secret bytes');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('evidence artifact transport', () => {
  it('serves the whole file with its real type and length', async () => {
    const reply = await get('/' + NAME);
    expect(reply.status).toBe(200);
    expect(reply.body.toString()).toBe(VIDEO);
    expect(reply.headers['content-type']).toBe('video/webm');
    expect(reply.headers['content-length']).toBe(String(VIDEO.length));
    expect(reply.headers['accept-ranges']).toBe('bytes');
    expect(reply.headers['content-range']).toBeUndefined();
    expect(reply.headers['cache-control']).toBe('no-store');
  });

  it('serves an exact closed range as 206', async () => {
    const reply = await get('/' + NAME, { range: 'bytes=2-5' });
    expect(reply.status).toBe(206);
    expect(reply.body.toString()).toBe(VIDEO.slice(2, 6));
    expect(reply.headers['content-range']).toBe(`bytes 2-5/${VIDEO.length}`);
    expect(reply.headers['content-length']).toBe('4');
  });

  it('serves an open-ended range through the last byte', async () => {
    const reply = await get('/' + NAME, { range: 'bytes=4-' });
    expect(reply.status).toBe(206);
    expect(reply.body.toString()).toBe(VIDEO.slice(4));
    expect(reply.headers['content-range']).toBe(`bytes 4-${LAST}/${VIDEO.length}`);
  });

  it('serves a suffix range from the end', async () => {
    const reply = await get('/' + NAME, { range: 'bytes=-3' });
    expect(reply.status).toBe(206);
    expect(reply.body.toString()).toBe(VIDEO.slice(-3));
    expect(reply.headers['content-range']).toBe(`bytes ${LAST - 2}-${LAST}/${VIDEO.length}`);
  });

  it('clamps a range past the end and a suffix longer than the file', async () => {
    const tail = await get('/' + NAME, { range: 'bytes=12-999' });
    expect(tail.status).toBe(206);
    expect(tail.body.toString()).toBe(VIDEO.slice(12));
    expect(tail.headers['content-range']).toBe(`bytes 12-${LAST}/${VIDEO.length}`);
    const whole = await get('/' + NAME, { range: 'bytes=-999' });
    expect(whole.status).toBe(206);
    expect(whole.body.toString()).toBe(VIDEO);
    expect(whole.headers['content-range']).toBe(`bytes 0-${LAST}/${VIDEO.length}`);
  });

  it('answers 416 with the file size for ranges the file cannot satisfy', async () => {
    const past = await get('/' + NAME, { range: `bytes=${VIDEO.length}-` });
    expect(past.status).toBe(416);
    expect(past.headers['content-range']).toBe(`bytes */${VIDEO.length}`);
    expect(past.body.length).toBe(0);
  });

  it('serves an empty file whole and refuses any range on it', async () => {
    writeFileSync(join(root, NAME), '');
    const whole = await get('/' + NAME);
    expect(whole.status).toBe(200);
    expect(whole.body.length).toBe(0);
    expect(whole.headers['content-length']).toBe('0');
    const ranged = await get('/' + NAME, { range: 'bytes=0-' });
    expect(ranged.status).toBe(416);
    expect(ranged.headers['content-range']).toBe('bytes */0');
  });

  it.each(['items=0-1', 'bytes=abc', 'bytes=5-2', 'bytes=-0', 'bytes='])('refuses the malformed range %s', async (range) => {
    const reply = await get('/' + NAME, { range });
    expect(reply.status).toBe(416);
    expect(reply.headers['content-range']).toBe(`bytes */${VIDEO.length}`);
  });

  it('refuses a multi-range request instead of answering part of it', async () => {
    const reply = await get('/' + NAME, { range: 'bytes=0-1,4-5' });
    expect(reply.status).toBe(416);
    expect(reply.body.length).toBe(0);
  });

  it('does not follow a symlink to a host file', async () => {
    rmSync(join(root, NAME));
    symlinkSync(join(outside, 'host.txt'), join(root, NAME));
    const reply = await get('/' + NAME);
    expect(reply.status).toBe(404);
    expect(reply.body.toString()).not.toContain('outside secret');
    expect(reply.body.toString()).toContain('artifact_not_found');
  });

  it('closes the file when the client aborts mid-stream', async () => {
    // Big enough that the response cannot be buffered and finished before the abort lands.
    writeFileSync(join(root, NAME), Buffer.alloc(8 * 1024 * 1024, 7));
    const aborted = Promise.withResolvers<void>();
    const req = httpRequest({ host: '127.0.0.1', port, path: '/' + NAME, method: 'GET' }, (res) => {
      res.once('data', () => {
        req.destroy();
        aborted.resolve();
      });
    });
    req.on('error', aborted.reject);
    req.end();
    await aborted.promise;
    await closedFile;
  });
});
