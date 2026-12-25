import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EvidenceStore } from './evidence.ts';

const RUN = 'run-abcd1234';
let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'flowcheck-names-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('long artifact names', () => {
  // The worst case the sandbox writes: a 63-character flow id, a 3-digit attempt, and a 64-character screenshot name.
  const worst = `${'f'.repeat(63)}-123-${'s'.repeat(64)}.png`;

  it('accepts and resolves the longest screenshot name the sandbox can write', async () => {
    const store = new EvidenceStore(root);
    await store.saveArtifact(RUN, worst, new Uint8Array([1, 2, 3]));
    expect(store.resolveArtifact(RUN, worst)).toBe(join(root, RUN, worst));
    expect((await store.listArtifacts(RUN)).map((artifact) => artifact.name)).toEqual([worst]);
  });

  it('still rejects names longer than the filesystem allows', async () => {
    await expect(new EvidenceStore(root).saveArtifact(RUN, `${'x'.repeat(256)}.png`, new Uint8Array())).rejects.toThrow('invalid artifact name');
  });
});
