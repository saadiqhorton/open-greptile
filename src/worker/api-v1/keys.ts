import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../config.ts';
import { ApiProblem } from './problem.ts';

/**
 * API keys for /v1/. Only a SHA-256 hash of each secret is stored, in DATA_DIR, written
 * 0600 with an atomic rename. The secret is returned once, at creation.
 */
export type ApiKeyRole = 'VIEWER' | 'MEMBER' | 'ADMIN';
export type ApiKeyRecord = {
  id: string;
  name: string;
  creator: string;
  role: ApiKeyRole;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
};
type StoredKey = ApiKeyRecord & { secretHash: string };

const expiryDays = [30, 90, 365] as const;
const dayMs = 24 * 60 * 60 * 1000;
export const apiKeyFileName = 'api-keys.json';
export const apiKeyRoles: readonly ApiKeyRole[] = ['VIEWER', 'MEMBER', 'ADMIN'];

/** Named permissions a role grants. A route names the one it needs; see requirePermission. */
export type ApiPermission = 'reviews:create' | 'custom-rules:read' | 'custom-rules:manage' | 'repos:manage' | 'review-settings:manage' | 'organization:admin';
const rolePermissions: Record<ApiKeyRole, readonly ApiPermission[]> = {
  VIEWER: ['custom-rules:read'],
  MEMBER: ['reviews:create', 'custom-rules:read', 'custom-rules:manage'],
  ADMIN: ['reviews:create', 'custom-rules:read', 'custom-rules:manage', 'repos:manage', 'review-settings:manage', 'organization:admin'],
};

/** Viewers only read; members also create reviews and manage custom rules; admins hold every permission. */
export function requirePermission(key: ApiKeyRecord, permission: ApiPermission): void {
  if (rolePermissions[key.role].includes(permission)) return;
  const problem = new ApiProblem(403, 'permission_required', 'Permission required', `This API key lacks the ${permission} permission.`);
  problem.permission = permission;
  throw problem;
}

function hashSecret(secret: string) {
  return createHash('sha256').update(secret).digest('hex');
}

function publicRecord({ secretHash: _hash, ...record }: StoredKey): ApiKeyRecord {
  return record;
}

/** A missing file is an empty store; a damaged one throws so requests fail closed (500). */
function readStore(): StoredKey[] {
  const path = join(dataDir, apiKeyFileName);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let value: { version?: number; keys?: unknown };
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON.`);
  }
  if (value.version !== 1 || !Array.isArray(value.keys)) throw new Error(`${path} is damaged.`);
  // A role this build does not know is damaged data; refusing it keeps every route closed.
  if ((value.keys as StoredKey[]).some((key) => !apiKeyRoles.includes(key.role))) throw new Error(`${path} is damaged.`);
  // Tighten a file someone loosened by hand; it holds key hashes.
  if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  return value.keys as StoredKey[];
}

function writeStore(keys: StoredKey[]) {
  const path = join(dataDir, apiKeyFileName);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, JSON.stringify({ version: 1, keys, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}

export function createApiKey(input: { name: string; expiresInDays: 30 | 90 | 365 | null; creator: string; role?: ApiKeyRole }): { key: ApiKeyRecord; secret: string } {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 100) {
    throw new ApiProblem(400, 'bad_request', 'Invalid request', 'name must be 1 to 100 characters.');
  }
  if (input.expiresInDays !== null && !expiryDays.includes(input.expiresInDays)) {
    throw new ApiProblem(400, 'bad_request', 'Invalid request', 'expiresInDays must be 30, 90, 365 or null.');
  }
  const now = Date.now();
  const secret = `og_${randomBytes(32).toString('base64url')}`;
  const record: ApiKeyRecord = {
    id: randomUUID(),
    name,
    creator: input.creator,
    role: input.role ?? 'ADMIN',
    createdAt: now,
    expiresAt: input.expiresInDays === null ? null : now + input.expiresInDays * dayMs,
    revokedAt: null,
  };
  writeStore([...readStore(), { ...record, secretHash: hashSecret(secret) }]);
  return { key: record, secret };
}

export function listApiKeys(): ApiKeyRecord[] {
  return readStore().map(publicRecord);
}

/** Returns false when no key has that id. Revoking twice keeps the first revocation time. */
export function revokeApiKey(id: string): boolean {
  const keys = readStore();
  const target = keys.find((key) => key.id === id);
  if (!target) return false;
  if (target.revokedAt === null) {
    target.revokedAt = Date.now();
    writeStore(keys);
  }
  return true;
}

/** The key for a secret, or undefined when unknown, expired or revoked. */
export function verifyApiKey(secret: string): ApiKeyRecord | undefined {
  const hash = hashSecret(secret);
  const key = readStore().find((candidate) => candidate.secretHash === hash);
  if (!key || key.revokedAt !== null) return undefined;
  if (key.expiresAt !== null && key.expiresAt <= Date.now()) return undefined;
  return publicRecord(key);
}
