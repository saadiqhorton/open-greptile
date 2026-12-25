import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTreeWritable } from './checkout.ts';

let root: string;
let outside: string;

const mode = (path: string) => statSync(path).mode & 0o777;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flowcheck-tree-'));
  outside = mkdtempSync(join(tmpdir(), 'flowcheck-outside-'));
  mkdirSync(join(root, 'app', 'nested'), { recursive: true });
  writeFileSync(join(root, 'app', 'nested', 'file.txt'), 'x');
  chmodSync(join(root, 'app', 'nested', 'file.txt'), 0o600);
  chmodSync(join(root, 'app', 'nested'), 0o755);
  writeFileSync(join(outside, 'host.txt'), 'host');
  chmodSync(join(outside, 'host.txt'), 0o600);
  symlinkSync(join(outside, 'host.txt'), join(root, 'app', 'link.txt'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('makeTreeWritable', () => {
  it('makes nested directories and files writable', async () => {
    await makeTreeWritable(root);
    expect(mode(join(root, 'app', 'nested'))).toBe(0o777);
    expect(mode(join(root, 'app', 'nested', 'file.txt')) & 0o666).toBe(0o666);
  });

  it('never changes a file outside the tree through a symlink', async () => {
    await makeTreeWritable(root);
    expect(mode(join(outside, 'host.txt'))).toBe(0o600);
  });
});
