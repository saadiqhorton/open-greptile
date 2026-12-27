import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { RESERVED_ENV_NAMES, RESERVED_ENV_PREFIXES } from '../config.ts';
import { networkPolicySchema } from '../network-policy.ts';
import { SANDBOX_IMAGE } from '../sandbox/image.ts';
import type {
  BlockerKind,
  BuildStatus,
  EnvironmentBlocker,
  EnvironmentBuild,
  EnvironmentConfig,
  EnvironmentVariable,
  FlowBlocker,
  NetworkPolicy,
} from '../types.ts';

export const variableNamePattern = /^[A-Z_][A-Z0-9_]{0,63}$/;
export const MAX_VARIABLES = 100;

const DEFAULT_BUILD_LIMIT = 20;
const MAX_BUILD_LIMIT = 100;

export class EnvironmentStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentStoreError';
  }
}

export const environmentConfigSchema = z.strictObject(
  {
    setupScript: z.string({ error: 'must be a string' }).max(100_000, 'must be at most 100000 characters'),
    setupInstructions: z.string({ error: 'must be a string' }).max(32_000, 'must be at most 32000 characters'),
    buildNetwork: networkPolicySchema,
    reviewNetwork: networkPolicySchema,
  },
  'must be a JSON object',
);

type ConfigRow = { config_json: string };

type VariableRow = { name: string; value: string; secret: number };

type BuildRow = {
  id: string;
  owner: string;
  repo: string;
  config_hash: string;
  commit_sha: string;
  status: string;
  image: string | null;
  log: string;
  started_at: number;
  finished_at: number | null;
};

type BlockerRow = {
  id: string;
  owner: string;
  repo: string;
  run_id: string;
  kind: string;
  message: string;
  status: string;
  first_seen_at: number;
  last_seen_at: number;
  seen_count: number;
};

/** Environments, variables, builds and blockers. Owner and repo compare without case. */
export class EnvironmentStore {
  readonly #db: DatabaseSync;
  /**
   * The sandbox artifact every build starts from. Part of `configHash`, so a snapshot built from an
   * older base image (for example an earlier driver channel without the egress proxy) never matches
   * the current configuration and is rebuilt instead of being reused.
   */
  readonly baseImage: string;

  constructor(db: DatabaseSync, baseImage = SANDBOX_IMAGE) {
    this.#db = db;
    this.baseImage = baseImage;
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS environments (
        owner TEXT NOT NULL COLLATE NOCASE, repo TEXT NOT NULL COLLATE NOCASE,
        config_json TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, repo)
      );
      CREATE TABLE IF NOT EXISTS environment_variables (
        owner TEXT NOT NULL COLLATE NOCASE, repo TEXT NOT NULL COLLATE NOCASE,
        name TEXT NOT NULL, value TEXT NOT NULL, secret INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner, repo, name)
      );
      CREATE TABLE IF NOT EXISTS environment_builds (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL COLLATE NOCASE, repo TEXT NOT NULL COLLATE NOCASE,
        config_hash TEXT NOT NULL, commit_sha TEXT NOT NULL, status TEXT NOT NULL, image TEXT,
        log TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS environment_builds_repo ON environment_builds (owner, repo, config_hash, started_at);
      CREATE TABLE IF NOT EXISTS environment_blockers (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL COLLATE NOCASE, repo TEXT NOT NULL COLLATE NOCASE,
        run_id TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, seen_count INTEGER NOT NULL,
        UNIQUE (owner, repo, kind, message)
      );
    `);
  }

  getConfig(owner: string, repo: string): EnvironmentConfig | undefined {
    const row = this.#db.prepare('SELECT config_json FROM environments WHERE owner = ? AND repo = ?')
      .get(owner, repo) as ConfigRow | undefined;
    return row && environmentConfigSchema.parse(JSON.parse(row.config_json));
  }

  saveConfig(owner: string, repo: string, config: EnvironmentConfig, now: number): void {
    const parsed = parseConfig(config);
    this.#db.prepare(`
      INSERT INTO environments (owner, repo, config_json, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (owner, repo) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at
    `).run(owner, repo, JSON.stringify(parsed), now);
  }

  deleteEnvironment(owner: string, repo: string): void {
    this.#db.exec('BEGIN');
    try {
      for (const table of ['environments', 'environment_variables', 'environment_builds', 'environment_blockers']) {
        this.#db.prepare(`DELETE FROM ${table} WHERE owner = ? AND repo = ?`).run(owner, repo);
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  setVariable(owner: string, repo: string, variable: { name: string; value: string; secret: boolean }, now: number): void {
    const { name, value, secret } = variable;
    if (!variableNamePattern.test(name)) {
      throw new EnvironmentStoreError('variable name is invalid');
    }
    if (RESERVED_ENV_NAMES.has(name) || RESERVED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      throw new EnvironmentStoreError('variable name is reserved');
    }
    // The env file writer rejects these too, so refuse them before anything is persisted or hashed.
    if (/[\n\r\0]/.test(value)) {
      throw new EnvironmentStoreError('variable value must not contain line breaks or NUL characters');
    }
    const exists = this.#db.prepare('SELECT 1 FROM environment_variables WHERE owner = ? AND repo = ? AND name = ?')
      .get(owner, repo, name) !== undefined;
    const total = (this.#db.prepare('SELECT COUNT(*) AS total FROM environment_variables WHERE owner = ? AND repo = ?')
      .get(owner, repo) as { total: number }).total;
    if (!exists && total >= MAX_VARIABLES) {
      throw new EnvironmentStoreError(`an environment has at most ${MAX_VARIABLES} variables`);
    }
    this.#db.prepare(`
      INSERT INTO environment_variables (owner, repo, name, value, secret, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (owner, repo, name) DO UPDATE SET
        value = excluded.value, secret = excluded.secret, updated_at = excluded.updated_at
    `).run(owner, repo, name, value, secret ? 1 : 0, now);
  }

  deleteVariable(owner: string, repo: string, name: string): boolean {
    return this.#db.prepare('DELETE FROM environment_variables WHERE owner = ? AND repo = ? AND name = ?')
      .run(owner, repo, name).changes > 0;
  }

  /** Secret values are left out. */
  listVariables(owner: string, repo: string): EnvironmentVariable[] {
    return this.#variableRows(owner, repo).map((row) =>
      row.secret === 1 ? { name: row.name, secret: true } : { name: row.name, secret: false, value: row.value },
    );
  }

  /** Every value, secrets included. For the setup script only. */
  readVariableValues(owner: string, repo: string): Record<string, string> {
    return Object.fromEntries(this.#variableRows(owner, repo).map((row) => [row.name, row.value]));
  }

  /**
   * Hash of the setup script, build network, variables and the base sandbox image. Throws when the
   * environment has no config. The base image is part of it because a snapshot built from an older
   * sandbox artifact cannot serve the current driver or egress proxy: the hash changes with the tag,
   * so old builds stop matching and are rebuilt rather than reused.
   */
  configHash(owner: string, repo: string): string {
    const config = this.getConfig(owner, repo);
    if (config === undefined) {
      throw new EnvironmentStoreError('environment has no config');
    }
    const hash = createHash('sha256');
    hash.update(JSON.stringify({
      baseImage: this.baseImage,
      setupScript: config.setupScript,
      buildNetwork: networkKey(config.buildNetwork),
      variables: this.#variableRows(owner, repo).map((row) => [row.name, row.value, row.secret === 1]),
    }));
    return hash.digest('hex');
  }

  /**
   * Hash of everything a simulation validates: the build config hash (which already includes the
   * base sandbox image) plus the setup instructions. Editing the instructions gives a fresh
   * validation quota, while a reviewNetwork change (which does not rebuild the image) keeps the
   * same quota. Throws when the environment has no config.
   */
  simulationHash(owner: string, repo: string): string {
    const config = this.getConfig(owner, repo);
    if (config === undefined) {
      throw new EnvironmentStoreError('environment has no config');
    }
    const hash = createHash('sha256');
    hash.update(JSON.stringify({ build: this.configHash(owner, repo), setupInstructions: config.setupInstructions }));
    return hash.digest('hex');
  }

  saveBuild(build: EnvironmentBuild): void {
    this.#db.prepare(`
      INSERT INTO environment_builds (id, owner, repo, config_hash, commit_sha, status, image, log, started_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        owner = excluded.owner, repo = excluded.repo, config_hash = excluded.config_hash,
        commit_sha = excluded.commit_sha, status = excluded.status, image = excluded.image,
        log = excluded.log, started_at = excluded.started_at, finished_at = excluded.finished_at
    `).run(
      build.id,
      build.owner,
      build.repo,
      build.configHash,
      build.commit,
      build.status,
      build.image ?? null,
      build.log,
      build.startedAt,
      build.finishedAt ?? null,
    );
  }

  /** Newest first. `limit` defaults to 20 and is capped at 100. */
  listBuilds(owner: string, repo: string, limit = DEFAULT_BUILD_LIMIT): EnvironmentBuild[] {
    const bounded = Math.min(Math.max(Math.trunc(limit), 1), MAX_BUILD_LIMIT);
    const rows = this.#db.prepare(`
      SELECT * FROM environment_builds WHERE owner = ? AND repo = ?
      ORDER BY started_at DESC, rowid DESC LIMIT ?
    `).all(owner, repo, bounded) as BuildRow[];
    return rows.map(toBuild);
  }

  getBuild(id: string): EnvironmentBuild | undefined {
    const row = this.#db.prepare('SELECT * FROM environment_builds WHERE id = ?').get(id) as BuildRow | undefined;
    return row && toBuild(row);
  }

  /** Builds with the given status, oldest first. */
  buildsWithStatus(status: BuildStatus): EnvironmentBuild[] {
    const rows = this.#db.prepare(
      'SELECT * FROM environment_builds WHERE status = ? ORDER BY started_at ASC, rowid ASC',
    ).all(status) as BuildRow[];
    return rows.map(toBuild);
  }

  /** Succeeded builds that still hold an image, newest first. */
  snapshots(owner: string, repo: string): { id: string; image: string }[] {
    return this.#db.prepare(`
      SELECT id, image FROM environment_builds
      WHERE owner = ? AND repo = ? AND status = 'succeeded' AND image IS NOT NULL
      ORDER BY started_at DESC, rowid DESC
    `).all(owner, repo) as { id: string; image: string }[];
  }

  /** Forgets a build's image. The build itself stays in the history. */
  clearImage(id: string): void {
    this.#db.prepare('UPDATE environment_builds SET image = NULL WHERE id = ?').run(id);
  }

  /** The newest succeeded build that still has its image and whose config hash equals the current one. */
  currentBuild(owner: string, repo: string): EnvironmentBuild | undefined {
    if (this.getConfig(owner, repo) === undefined) {
      return undefined;
    }
    const row = this.#db.prepare(`
      SELECT * FROM environment_builds
      WHERE owner = ? AND repo = ? AND config_hash = ? AND status = 'succeeded' AND image IS NOT NULL
      ORDER BY started_at DESC, rowid DESC LIMIT 1
    `).get(owner, repo, this.configHash(owner, repo)) as BuildRow | undefined;
    return row && toBuild(row);
  }

  /** A repeated blocker raises its count and last-seen time. A resolved one reopens; a skipped one stays skipped. */
  recordBlocker(owner: string, repo: string, runId: string, blocker: FlowBlocker, now: number): EnvironmentBlocker {
    this.#db.prepare(`
      INSERT INTO environment_blockers (id, owner, repo, run_id, kind, message, status, first_seen_at, last_seen_at, seen_count)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, 1)
      ON CONFLICT (owner, repo, kind, message) DO UPDATE SET
        run_id = excluded.run_id,
        last_seen_at = excluded.last_seen_at,
        seen_count = seen_count + 1,
        status = CASE WHEN status = 'resolved' THEN 'open' ELSE status END
    `).run(randomUUID(), owner, repo, runId, blocker.kind, blocker.message, now, now);
    const row = this.#db.prepare(
      'SELECT * FROM environment_blockers WHERE owner = ? AND repo = ? AND kind = ? AND message = ?',
    ).get(owner, repo, blocker.kind, blocker.message) as BlockerRow;
    return toBlocker(row);
  }

  listBlockers(owner: string, repo: string): EnvironmentBlocker[] {
    const rows = this.#db.prepare(
      'SELECT * FROM environment_blockers WHERE owner = ? AND repo = ? ORDER BY last_seen_at DESC, id ASC',
    ).all(owner, repo) as BlockerRow[];
    return rows.map(toBlocker);
  }

  setBlockerStatus(id: string, status: EnvironmentBlocker['status']): boolean {
    return this.#db.prepare('UPDATE environment_blockers SET status = ? WHERE id = ?').run(status, id).changes > 0;
  }

  #variableRows(owner: string, repo: string): VariableRow[] {
    return this.#db.prepare(
      'SELECT name, value, secret FROM environment_variables WHERE owner = ? AND repo = ? ORDER BY name ASC',
    ).all(owner, repo) as VariableRow[];
  }
}

function parseConfig(input: unknown): EnvironmentConfig {
  const result = environmentConfigSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue.path.length > 0 ? issue.path.map(String).join('.') : 'config';
    throw new EnvironmentStoreError(`environment ${where} ${issue.message}`);
  }
  return result.data;
}

function networkKey(network: NetworkPolicy): NetworkPolicy {
  return { internet: network.internet, domains: network.domains, custom: network.custom };
}

function toBuild(row: BuildRow): EnvironmentBuild {
  return {
    id: row.id,
    owner: row.owner,
    repo: row.repo,
    configHash: row.config_hash,
    commit: row.commit_sha,
    status: row.status as BuildStatus,
    ...(row.image !== null && { image: row.image }),
    log: row.log,
    startedAt: row.started_at,
    ...(row.finished_at !== null && { finishedAt: row.finished_at }),
  };
}

function toBlocker(row: BlockerRow): EnvironmentBlocker {
  return {
    id: row.id,
    runId: row.run_id,
    kind: row.kind as BlockerKind,
    message: row.message,
    status: row.status as EnvironmentBlocker['status'],
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    count: row.seen_count,
  };
}
