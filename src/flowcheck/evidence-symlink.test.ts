import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EvidenceStore, readEvidenceFile } from './evidence.ts';

const RUN = 'run-abcd1234';
let root: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flowcheck-ev-'));
  outside = mkdtempSync(join(tmpdir(), 'flowcheck-secret-'));
  writeFileSync(join(outside, 'host.txt'), 'host secret');
  mkdirSync(join(root, RUN), { recursive: true });
  writeFileSync(join(root, RUN, 'real.png'), 'png bytes');
  symlinkSync(join(outside, 'host.txt'), join(root, RUN, 'leak.txt'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('evidence symlinks', () => {
  it('does not resolve a symlink to a host file', () => {
    const store = new EvidenceStore(root);
    expect(() => store.resolveArtifact(RUN, 'leak.txt')).toThrow('artifact not found');
    expect(store.resolveArtifact(RUN, 'real.png')).toBe(join(root, RUN, 'real.png'));
  });

  it('does not read through a symlink', async () => {
    await expect(readEvidenceFile(join(root, RUN, 'leak.txt'))).rejects.toThrow('artifact not found');
    expect((await readEvidenceFile(join(root, RUN, 'real.png'))).toString('utf8')).toBe('png bytes');
  });

  it('lists only regular files', async () => {
    const names = (await new EvidenceStore(root).listArtifacts(RUN)).map((artifact) => artifact.name);
    expect(names).toEqual(['real.png']);
  });
});
