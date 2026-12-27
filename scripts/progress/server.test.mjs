import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProgressServer } from './server.mjs';

const bytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
let root;
let app;
let url;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'opengreptile-gallery-range-'));
  const evidence = join(root, '.data/parity-progress/evidence');
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, 'journey-recording-real-model-v2.webm'), bytes);
  app = createProgressServer({ root, port: 0 });
  const address = await app.start();
  url = `http://127.0.0.1:${address.port}/evidence/real-model-recording`;
});

afterEach(async () => {
  await app?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

describe('curated recording byte ranges', () => {
  it.each([
    ['bytes=2-5', 2, 5],
    ['bytes=30-', 30, 35],
    ['bytes=-5', 31, 35],
    ['bytes=33-999', 33, 35],
  ])('serves exactly the requested bounded slice for %s', async (range, start, end) => {
    const response = await fetch(url, { headers: { Range: range } });
    const body = Buffer.from(await response.arrayBuffer());
    expect(response.status).toBe(206);
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('content-range')).toBe(`bytes ${start}-${end}/${bytes.length}`);
    expect(Number(response.headers.get('content-length'))).toBe(end - start + 1);
    expect(body).toEqual(bytes.subarray(start, end + 1));
  });

  it.each(['bytes=36-', 'bytes=8-3', 'bytes=-0', 'bytes=0-1,4-5', 'items=0-1'])('refuses an unsatisfiable or unsupported range %s', async range => {
    const response = await fetch(url, { headers: { Range: range } });
    await response.arrayBuffer();
    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe(`bytes */${bytes.length}`);
  });

  it('serves the complete recording without a range', async () => {
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });

  it('returns full-file metadata and no body for HEAD, ignoring Range', async () => {
    const response = await fetch(url, { method: 'HEAD', headers: { Range: 'bytes=2-5' } });
    expect(response.status).toBe(200);
    expect(Number(response.headers.get('content-length'))).toBe(bytes.length);
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });

  it('does not apply a range when its If-Range validator cannot be confirmed', async () => {
    const response = await fetch(url, { headers: { Range: 'bytes=2-5', 'If-Range': '"unknown-version"' } });
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });
});
