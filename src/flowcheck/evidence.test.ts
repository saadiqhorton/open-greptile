import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EvidenceStore, MAX_ARTIFACT_BYTES, contentTypeFor } from './evidence.ts';

const RUN = 'run-20260101';

let root: string;
let store: EvidenceStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'flowcheck-evidence-'));
  store = new EvidenceStore(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('EvidenceStore round trip', () => {
  it('saves, lists and resolves an artifact', async () => {
    const data = new TextEncoder().encode('hello');
    const saved = await store.saveArtifact(RUN, 'billing-1-screen.png', data);
    expect(saved).toEqual({ name: 'billing-1-screen.png', bytes: 5, contentType: 'image/png' });

    const listed = await store.listArtifacts(RUN);
    expect(listed).toEqual([{ name: 'billing-1-screen.png', bytes: 5, contentType: 'image/png' }]);

    const path = store.resolveArtifact(RUN, 'billing-1-screen.png');
    expect(path).toBe(join(root, RUN, 'billing-1-screen.png'));
    expect(await readFile(path, 'utf8')).toBe('hello');
  });

  it('creates the run directory and file with restrictive modes', async () => {
    await store.saveArtifact(RUN, 'a.txt', new Uint8Array([1]));
    const dirMode = (await stat(join(root, RUN))).mode & 0o777;
    const fileMode = (await stat(join(root, RUN, 'a.txt'))).mode & 0o777;
    expect(dirMode & 0o077).toBe(0);
    expect(fileMode & 0o077).toBe(0);
  });

  it('lists names sorted and ignores subdirectories', async () => {
    await store.saveArtifact(RUN, 'b.log', new Uint8Array(2));
    await store.saveArtifact(RUN, 'a.json', new Uint8Array(3));
    await store.saveArtifact(RUN, 'c.mp4', new Uint8Array(1));
    await mkdir(join(root, RUN, 'sub.d'));
    const names = (await store.listArtifacts(RUN)).map((a) => a.name);
    expect(names).toEqual(['a.json', 'b.log', 'c.mp4']);
  });

  it('returns an empty list when the run directory is missing', async () => {
    expect(await store.listArtifacts('run-missing-1')).toEqual([]);
  });

  it('throws artifact not found for a missing file', () => {
    expect(() => store.resolveArtifact(RUN, 'nope.png')).toThrow('artifact not found');
  });
});

describe('name and run id validation', () => {
  it.each(['../x', 'a/b', '.hidden', 'a..b', '', 'x'.repeat(129)])('rejects artifact name %j', async (name) => {
    await expect(store.saveArtifact(RUN, name, new Uint8Array(1))).rejects.toThrow('invalid artifact name');
    expect(() => store.resolveArtifact(RUN, name)).toThrow('invalid artifact name');
  });

  it.each(['short', 'UPPERCASE-RUN-1', 'run/../../etc', 'x'.repeat(65)])('rejects run id %j', async (runId) => {
    expect(() => store.runDir(runId)).toThrow('invalid run id');
    await expect(store.saveArtifact(runId, 'a.png', new Uint8Array(1))).rejects.toThrow('invalid run id');
  });

  it('accepts a run id at both length bounds', () => {
    expect(store.runDir('abcdefgh')).toBe(join(root, 'abcdefgh'));
    expect(store.runDir('a'.repeat(64))).toBe(join(root, 'a'.repeat(64)));
  });
});

describe('size limit', () => {
  it('rejects data larger than MAX_ARTIFACT_BYTES without writing', async () => {
    const fake = { byteLength: MAX_ARTIFACT_BYTES + 1 } as Uint8Array;
    await expect(store.saveArtifact(RUN, 'big.webm', fake)).rejects.toThrow('artifact too large');
    expect(await store.listArtifacts(RUN)).toEqual([]);
  });
});

describe('removeRun', () => {
  it('removes the run directory and is idempotent', async () => {
    await store.saveArtifact(RUN, 'a.txt', new Uint8Array(1));
    await store.removeRun(RUN);
    expect(await store.listArtifacts(RUN)).toEqual([]);
    await expect(store.removeRun(RUN)).resolves.toBeUndefined();
    await expect(store.removeRun('run-never-made')).resolves.toBeUndefined();
  });
});

describe('contentTypeFor', () => {
  it.each([
    ['shot.png', 'image/png'],
    ['photo.jpg', 'image/jpeg'],
    ['photo.jpeg', 'image/jpeg'],
    ['clip.webm', 'video/webm'],
    ['clip.mp4', 'video/mp4'],
    ['data.json', 'application/json'],
    ['notes.txt', 'text/plain'],
    ['run.log', 'text/plain'],
    ['blob.bin', 'application/octet-stream'],
    ['noext', 'application/octet-stream'],
  ])('maps %s to %s', (name, type) => {
    expect(contentTypeFor(name)).toBe(type);
  });
});
