import { constants as fsConstants, lstatSync, type Dirent } from 'node:fs';
import { lstat, mkdir, open, readdir, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { Artifact } from './types.ts';

export const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;

const RUN_ID = /^[a-z0-9-]{8,64}$/;
// Longest screenshot: flow id (63) + '-' + attempt (up to 3 digits) + '-' + name (64) + '.png' = 136.
// 255 is the filesystem limit for one name.
const ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

const CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.log': 'text/plain',
};

export function contentTypeFor(name: string): string {
  return CONTENT_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';
}

function checkArtifactName(name: string): void {
  if (name.includes('..') || !ARTIFACT_NAME.test(name)) {
    throw new Error('invalid artifact name');
  }
}

export class EvidenceStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  runDir(runId: string): string {
    if (!RUN_ID.test(runId)) throw new Error('invalid run id');
    return join(this.root, runId);
  }

  async saveArtifact(runId: string, name: string, data: Uint8Array): Promise<Artifact> {
    const dir = this.runDir(runId);
    checkArtifactName(name);
    if (data.byteLength > MAX_ARTIFACT_BYTES) throw new Error('artifact too large');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, name), data, { mode: 0o600 });
    return { name, bytes: data.byteLength, contentType: contentTypeFor(name) };
  }

  resolveArtifact(runId: string, name: string): string {
    const dir = this.runDir(runId);
    checkArtifactName(name);
    const path = join(dir, name);
    let isFile = false;
    try {
      // lstat, not stat: a symlink written by sandbox code must not be followed to a host file.
      isFile = lstatSync(path).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) throw new Error('artifact not found');
    return path;
  }

  async listArtifacts(runId: string): Promise<Artifact[]> {
    const dir = this.runDir(runId);
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const files = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
    return Promise.all(
      files.map(async (name) => {
        const info = await lstat(join(dir, name));
        return { name, bytes: info.size, contentType: contentTypeFor(name) };
      }),
    );
  }

  async removeRun(runId: string): Promise<void> {
    await rm(this.runDir(runId), { recursive: true, force: true });
  }
}

/** An evidence file opened without following a symlink; the caller streams from it and closes it once. */
export type OpenedEvidenceFile = {
  handle: FileHandle;
  size: number;
  close(): Promise<void>;
};

/**
 * Opens an evidence file for reading without following a symlink, so sandbox output cannot point the worker at a
 * host file. The open handle is checked with fstat, so the size belongs to the file that will be read.
 */
export async function openEvidenceFile(path: string): Promise<OpenedEvidenceFile> {
  let handle: FileHandle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    throw new Error('artifact not found');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('artifact not found');
    let closing: Promise<void> | undefined;
    return {
      handle,
      size: info.size,
      close() {
        closing ??= handle.close();
        return closing;
      },
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** Reads an evidence file whole. Streaming callers use openEvidenceFile instead. */
export async function readEvidenceFile(path: string): Promise<Buffer> {
  const file = await openEvidenceFile(path);
  try {
    return await file.handle.readFile();
  } finally {
    await file.close();
  }
}
