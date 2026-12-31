import { DatabaseSync } from "node:sqlite";
import { INDEX_SNAPSHOTS, indexableFiles, sourceAllowed, tableColumns, type ContextSnippet } from "./context.ts";
import { Repository, type BlobEntry } from "./git.ts";
import { ReviewPolicy, type ReviewSettings } from "./policy.ts";
import { ReviewEngineError } from "./types.ts";

// Semantic index of a repository snapshot. Chunks, vectors and the per-file
// content hashes stay in a SQLite file in the worker data dir. Nothing here
// talks to the coordinator.

const CHUNK_LINES = 40;
const CHUNK_OVERLAP = 8;
const MAX_CHUNK_CHARS = 3000;
const MAX_QUERY_CHARS = 2000;
const FILE_GROUP = 24;
const PARALLEL_BLOB_READS = 12;
const REQUEST_TIMEOUT = 2 * 60 * 1000;
// Bump when chunking changes, so stored chunks are rebuilt.
// 2: long lines are split instead of truncated, and vectors no longer include the path (T11).
const CHUNKER_VERSION = "2";

export type EmbeddingProvider =
  | { kind: "ollama"; model: string; baseUrl?: string; apiKey?: string }
  | { kind: "openai"; model: string; baseUrl?: string; apiKey: string };

export type EmbeddingPurpose = "document" | "query";

export interface Embedder {
  /** Identity of the vector space. A change triggers a full re-embed. */
  readonly id: string;
  /** Texts sent per request. */
  readonly batchSize: number;
  embed(texts: string[], purpose: EmbeddingPurpose, signal?: AbortSignal): Promise<Float32Array[]>;
}

export interface SemanticHit extends ContextSnippet {
  /** Cosine similarity, -1 to 1. */
  score: number;
}

export interface SemanticUpdateStats {
  /** Files selected for the index in this snapshot. */
  files: number;
  /** Files whose chunks were (re)embedded in this run. */
  embedded: number;
  /** Files skipped because their content hash was unchanged. */
  unchanged: number;
  /** Files whose chunks were removed because they left the snapshot. */
  removed: number;
  /** Chunks embedded in this run. */
  chunks: number;
  /** True when the time budget ran out; the rest is embedded on the next update. */
  incomplete: boolean;
}

const DEFAULT_MODELS = { ollama: "nomic-embed-text", openai: "text-embedding-3-small" } as const;
const DEFAULT_BASE_URLS = { ollama: "http://127.0.0.1:11434", openai: "https://api.openai.com/v1" } as const;

function isLoopbackHost(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "::1" || name.startsWith("127.");
}

/**
 * The host an API key would be sent to over cleartext http, or undefined when the request is https or stays on
 * the loopback interface. A key on the wire in cleartext can be read by anything on the path, so the worker
 * reports this once at startup instead of sending it silently (T11).
 */
export function cleartextEmbeddingHost(provider: EmbeddingProvider): string | undefined {
  if (!provider.apiKey) return undefined;
  let url: URL;
  try {
    url = new URL(provider.baseUrl || DEFAULT_BASE_URLS[provider.kind]);
  } catch {
    // An unparseable base URL is reported by the request that uses it.
    return undefined;
  }
  if (url.protocol !== "http:" || isLoopbackHost(url.hostname)) return undefined;
  return url.host;
}

/**
 * Reads `EMBEDDING_PROVIDER` and related settings. Unset, empty or `none`
 * disables semantic indexing. Throws on an unknown provider or a missing
 * OpenAI key so a typo is reported instead of silently ignored.
 */
export function embeddingProviderFromEnv(env: Record<string, string | undefined>): EmbeddingProvider | undefined {
  const kind = env.EMBEDDING_PROVIDER?.trim().toLowerCase();
  if (!kind || kind === "none") return undefined;
  const model = env.EMBEDDING_MODEL?.trim();
  const baseUrl = env.EMBEDDING_BASE_URL?.trim();
  const apiKey = env.EMBEDDING_API_KEY?.trim();
  if (kind === "ollama") {
    return {
      kind,
      model: model || DEFAULT_MODELS.ollama,
      baseUrl: baseUrl || env.OLLAMA_URL || undefined,
      apiKey: apiKey || undefined,
    };
  }
  if (kind === "openai") {
    const key = apiKey || env.OPENAI_API_KEY;
    if (!key) throw new Error("EMBEDDING_PROVIDER=openai needs EMBEDDING_API_KEY or OPENAI_API_KEY");
    return { kind, model: model || DEFAULT_MODELS.openai, baseUrl: baseUrl || env.OPENAI_BASE_URL || undefined, apiKey: key };
  }
  throw new Error("EMBEDDING_PROVIDER must be ollama, openai or none");
}

export function createEmbedder(provider: EmbeddingProvider): Embedder {
  const baseUrl = (provider.baseUrl || DEFAULT_BASE_URLS[provider.kind]).replace(/\/+$/, "");
  // nomic-embed-text was trained with task prefixes.
  const prefixes = /nomic-embed/i.test(provider.model)
    ? { document: "search_document: ", query: "search_query: " }
    : { document: "", query: "" };
  return {
    id: provider.kind + ":" + provider.model,
    batchSize: provider.kind === "ollama" ? 32 : 128,
    async embed(texts, purpose, signal) {
      if (!texts.length) return [];
      const input = texts.map((text) => prefixes[purpose] + text);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (provider.apiKey) headers.authorization = "Bearer " + provider.apiKey;
      const url = baseUrl + (provider.kind === "ollama" ? "/api/embed" : "/embeddings");
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT);
      let result: Response;
      try {
        result = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ model: provider.model, input }),
          redirect: "error",
          signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        });
      } catch {
        signal?.throwIfAborted();
        throw new ReviewEngineError("provider_unavailable");
      }
      if (!result.ok) {
        await result.body?.cancel();
        if (result.status === 401 || result.status === 403) throw new ReviewEngineError("provider_credentials");
        if (result.status === 429 || result.status === 402) throw new ReviewEngineError("provider_quota");
        if (result.status >= 500) throw new ReviewEngineError("provider_unavailable");
        throw new ReviewEngineError("provider_response");
      }
      let vectors: unknown;
      try {
        const data = await result.json();
        vectors = provider.kind === "ollama"
          ? data.embeddings
          : Array.isArray(data.data)
            ? [...data.data].sort((a: { index: number }, b: { index: number }) => a.index - b.index)
              .map((item: { embedding: unknown }) => item.embedding)
            : undefined;
      } catch {
        signal?.throwIfAborted();
        throw new ReviewEngineError("provider_response");
      }
      if (!Array.isArray(vectors) || vectors.length !== texts.length) throw new ReviewEngineError("provider_response");
      return vectors.map((vector) => {
        if (!Array.isArray(vector) || !vector.length || !vector.every((value) => typeof value === "number" && Number.isFinite(value))) {
          throw new ReviewEngineError("provider_response");
        }
        return Float32Array.from(vector);
      });
    },
  };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Splits `text` into pieces of at most `limit` characters without dropping any of it. A piece ends on a line
 * break when one keeps a useful part of the budget, so chunk boundaries stay readable for retrieval. A single
 * line over the limit (a minified bundle or a generated table) is cut at the limit; a hard cut never separates
 * a surrogate pair, because a lone surrogate is invalid JSON text for embedding servers.
 */
export function splitChunkText(text: string, limit = MAX_CHUNK_CHARS): string[] {
  const pieces: string[] = [];
  for (let start = 0; start < text.length;) {
    if (text.length - start <= limit) {
      pieces.push(text.slice(start));
      break;
    }
    // A piece may end on a line break only when that break keeps at least half the budget, so a short header
    // line followed by a minified line does not cost a whole request slot.
    const newline = text.lastIndexOf("\n", start + limit - 1) + 1;
    let end = newline > start && newline - start >= limit / 2 ? newline : start + limit;
    if (isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
    // A limit of one character cannot avoid a lone surrogate; never stall on it.
    if (end <= start) end = start + limit;
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}

/**
 * Splits a file into overlapping line windows, and a window that is over the character cap into several
 * pieces. A piece keeps the line number it starts on, so a hit in a minified file still points at its line.
 */
export function semanticChunks(path: string, content: string): ContextSnippet[] {
  const lines = content.split("\n");
  const chunks: ContextSnippet[] = [];
  for (let line = 0; line < lines.length; line += CHUNK_LINES - CHUNK_OVERLAP) {
    let linesIntoPiece = 0;
    for (const text of splitChunkText(lines.slice(line, line + CHUNK_LINES).join("\n"))) {
      if (text.trim()) chunks.push({ path, start: line + 1 + linesIntoPiece, content: text });
      linesIntoPiece += text.split("\n").length - 1;
    }
    if (line + CHUNK_LINES >= lines.length) break;
  }
  return chunks;
}

function normalize(vector: Float32Array): Float32Array {
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (!norm || !Number.isFinite(norm)) throw new ReviewEngineError("provider_response");
  const result = new Float32Array(vector.length);
  for (let index = 0; index < vector.length; index++) result[index] = vector[index] / norm;
  return result;
}

function toBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

function fromBlob(blob: Uint8Array): Float32Array {
  // Copy so the Float32Array view is 4-byte aligned.
  return new Float32Array(blob.slice().buffer);
}

export class SemanticIndex {
  private readonly db: DatabaseSync;
  private readonly embedder: Embedder;
  private readonly snapshot: string;

  constructor(path: string, embedder: Embedder, snapshot: string) {
    this.embedder = embedder;
    this.snapshot = snapshot;
    this.db = new DatabaseSync(path);
    // WAL (T09): review, chat and tour open this file at the same time, so a reader should not wait for a
    // writer. The writes are short transactions and busy_timeout covers the rest.
    this.db.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;" +
      "CREATE TABLE IF NOT EXISTS semantic_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
      // seq is a monotone use counter, not a timestamp, so pruning order is deterministic when two
      // snapshots are touched in the same millisecond.
      "CREATE TABLE IF NOT EXISTS snapshot_meta (snapshot TEXT PRIMARY KEY, seq INTEGER NOT NULL);",
    );
    const cachedColumns = tableColumns(this.db, "semantic_files");
    if (cachedColumns.size && (!cachedColumns.has("oid") || cachedColumns.has("path"))) {
      // Before T11 the cache was keyed by (path, blob oid), so a renamed file was re-embedded and the embedded
      // text carried the path; before T09 the file held one chunk set per repository. An index is a cache, so
      // drop it and let the next update rebuild it.
      this.db.exec("DROP TABLE IF EXISTS semantic_files; DROP TABLE IF EXISTS semantic_chunks; DROP TABLE IF EXISTS snapshot_files;");
    }
    this.db.exec(
      // Content-addressed cache: one set of vectors per blob oid, shared by every path and every snapshot
      // that contains that content, so a new head embeds only what it changed and a pure rename moves the
      // membership row instead of calling the provider (T11).
      "CREATE TABLE IF NOT EXISTS semantic_files (oid TEXT NOT NULL, PRIMARY KEY (oid));" +
      // `piece` is the chunk's ordinal in the blob, because several pieces of one minified line start on the
      // same line number (T11).
      "CREATE TABLE IF NOT EXISTS semantic_chunks (oid TEXT NOT NULL, piece INTEGER NOT NULL, start INTEGER NOT NULL, " +
      "content TEXT NOT NULL, embedding BLOB NOT NULL, PRIMARY KEY (oid, piece));" +
      // Which files belong to which snapshot. Searches read only their own snapshot's rows, and the path a
      // hit is reported under comes from here, not from the cache.
      "CREATE TABLE IF NOT EXISTS snapshot_files (snapshot TEXT NOT NULL, path TEXT NOT NULL, oid TEXT NOT NULL, PRIMARY KEY (snapshot, path));" +
      "CREATE INDEX IF NOT EXISTS snapshot_files_oid ON snapshot_files(oid);",
    );
  }

  close(): void {
    this.db.close();
  }

  private meta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM semantic_meta WHERE key = ?").get(key);
    return row ? String(row.value) : undefined;
  }

  private transaction(run: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** True when the stored vectors were made by this embedder. */
  matchesEmbedder(): boolean {
    return this.meta("model") === this.embedder.id && this.meta("chunker") === CHUNKER_VERSION;
  }

  /**
   * Brings this snapshot's part of the index in line with `tree`. Files whose blob oid already has vectors,
   * from this snapshot, another retained snapshot, or another path with the same content, are reused
   * instead of embedded, so a pure rename moves the membership row. The rest of the changed files are
   * embedded. Files that left the snapshot lose their membership row. Progress is committed per file
   * group, so a failure or an exhausted `budgetMs` keeps what was already embedded.
   */
  async update(
    repository: Repository,
    tree: Map<string, BlobEntry>,
    options: { allowed?: (path: string) => boolean; signal?: AbortSignal; budgetMs?: number } = {},
  ): Promise<SemanticUpdateStats> {
    // The budget cancels the embeddings in flight, not just the next group: one embedding request is
    // allowed two minutes, which is longer than a dashboard request waits for its answer.
    const budget = options.budgetMs === undefined ? undefined : AbortSignal.timeout(Math.max(1, options.budgetMs));
    const signal = budget && options.signal ? AbortSignal.any([budget, options.signal]) : budget ?? options.signal;
    const deadline = options.budgetMs === undefined ? Infinity : Date.now() + options.budgetMs;
    if (!this.matchesEmbedder()) {
      this.transaction(() => {
        this.db.exec(
          "DELETE FROM semantic_chunks; DELETE FROM semantic_files; DELETE FROM snapshot_files;" +
          "DELETE FROM snapshot_meta; DELETE FROM semantic_meta;",
        );
        const setMeta = this.db.prepare("INSERT INTO semantic_meta(key, value) VALUES (?, ?)");
        setMeta.run("model", this.embedder.id);
        setMeta.run("chunker", CHUNKER_VERSION);
      });
    }
    // Register the snapshot and prune before any progress is committed. Retention only considers the
    // snapshots it knows, so a build that fails half way must already be evictable, or a provider that
    // keeps failing on new heads would grow the file without limit.
    this.touch();
    const files = indexableFiles(tree, options.allowed ?? sourceAllowed);
    const selected = new Set(files.map((file) => file.path));
    const previous = new Map(this.db.prepare("SELECT path, oid FROM snapshot_files WHERE snapshot = ?").all(this.snapshot)
      .map(({ path, oid }) => [String(path), String(oid)]));
    const cached = new Set(this.db.prepare("SELECT oid FROM semantic_files").all().map(({ oid }) => String(oid)));
    const stale = [...previous.keys()].filter((path) => !selected.has(path));
    const reuse = files.filter((file) => previous.get(file.path) !== file.oid && cached.has(file.oid));
    if (reuse.length || stale.length) {
      this.transaction(() => {
        const remove = this.db.prepare("DELETE FROM snapshot_files WHERE snapshot = ? AND path = ?");
        const upsert = this.db.prepare("INSERT OR REPLACE INTO snapshot_files(snapshot, path, oid) VALUES (?, ?, ?)");
        for (const path of stale) remove.run(this.snapshot, path);
        for (const file of reuse) upsert.run(this.snapshot, file.path, file.oid);
      });
    }
    const modified = files.filter((file) => previous.get(file.path) !== file.oid && !cached.has(file.oid));
    const stats: SemanticUpdateStats = {
      files: files.length, embedded: 0, unchanged: files.length - modified.length,
      removed: stale.length, chunks: 0, incomplete: false,
    };

    for (let offset = 0; offset < modified.length; offset += FILE_GROUP) {
      options.signal?.throwIfAborted();
      if (Date.now() >= deadline) {
        stats.incomplete = true;
        break;
      }
      const group = modified.slice(offset, offset + FILE_GROUP);
      const updates: Array<{ file: BlobEntry; chunks: ContextSnippet[] }> = [];
      for (let read = 0; read < group.length; read += PARALLEL_BLOB_READS) {
        updates.push(...await Promise.all(group.slice(read, read + PARALLEL_BLOB_READS).map(async (file) => {
          const content = await repository.blob(file);
          return { file, chunks: content === undefined ? [] : semanticChunks(file.path, content) };
        })));
      }
      // One vector set per blob, not per file: two files with the same content (or one file after a pure
      // rename) share it, so the provider is called once for that content.
      const blobs = new Map<string, ContextSnippet[]>();
      const members: Array<{ path: string; oid: string }> = [];
      for (const { file, chunks: fileChunks } of updates) {
        members.push({ path: file.path, oid: file.oid });
        if (!blobs.has(file.oid)) blobs.set(file.oid, fileChunks);
      }
      const chunks = [...blobs.values()].flat();
      const vectors: Float32Array[] = [];
      try {
        for (let batch = 0; batch < chunks.length; batch += this.embedder.batchSize) {
          // The vector describes the chunk's content only, so it stays valid when the file is renamed.
          const texts = chunks.slice(batch, batch + this.embedder.batchSize).map((chunk) => chunk.content);
          const embedded = await this.embedder.embed(texts, "document", signal);
          if (embedded.length !== texts.length) throw new ReviewEngineError("provider_response");
          vectors.push(...embedded.map(normalize));
        }
      } catch (error) {
        // An aborted caller is a real abort; an exhausted budget just stops this run and keeps the
        // groups already committed, which the next request continues.
        if (options.signal?.aborted) throw error;
        if (budget?.aborted) {
          stats.incomplete = true;
          break;
        }
        throw error;
      }
      const stored = this.meta("dimensions");
      const dimensions = vectors[0]?.length ?? Number(stored ?? 0);
      if (vectors.some((vector) => vector.length !== dimensions)) throw new ReviewEngineError("provider_response");
      if (stored !== undefined && vectors.length && Number(stored) !== dimensions) {
        // The model kept its name but changed size (for example a re-pulled Ollama model). Vectors of two sizes
        // cannot be compared, so start over instead of failing on every changed file from now on.
        this.transaction(() => this.db.exec("DELETE FROM semantic_chunks; DELETE FROM semantic_files; DELETE FROM snapshot_files; DELETE FROM semantic_meta WHERE key = 'dimensions';"));
        return this.update(repository, tree, { ...options, budgetMs: options.budgetMs === undefined ? undefined : Math.max(0, deadline - Date.now()) });
      }

      this.transaction(() => {
        if (vectors.length) this.db.prepare("INSERT OR IGNORE INTO semantic_meta(key, value) VALUES ('dimensions', ?)").run(String(dimensions));
        const insert = this.db.prepare(
          "INSERT OR REPLACE INTO semantic_chunks(oid, piece, start, content, embedding) VALUES (?, ?, ?, ?, ?)",
        );
        const markFile = this.db.prepare("INSERT OR IGNORE INTO semantic_files(oid) VALUES (?)");
        const member = this.db.prepare("INSERT OR REPLACE INTO snapshot_files(snapshot, path, oid) VALUES (?, ?, ?)");
        let vector = 0;
        for (const [oid, fileChunks] of blobs) {
          markFile.run(oid);
          fileChunks.forEach((chunk, piece) => insert.run(oid, piece, chunk.start, chunk.content, toBlob(vectors[vector++])));
        }
        for (const { path, oid } of members) member.run(this.snapshot, path, oid);
      });
      stats.embedded += updates.length;
      stats.chunks += chunks.length;
    }
    this.touch();
    return stats;
  }

  /** Records this snapshot as the most recently used one, and keeps the file's disk use bounded. */
  private touch(): void {
    this.transaction(() => {
      this.db.prepare(
        "INSERT INTO snapshot_meta(snapshot, seq) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM snapshot_meta)) " +
        "ON CONFLICT(snapshot) DO UPDATE SET seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM snapshot_meta)",
      ).run(this.snapshot);
      this.retain();
    });
  }

  /**
   * Keeps this snapshot and the most recently used others, then deletes vectors no retained snapshot
   * references, so the file's disk use stays bounded. A pruned snapshot is rebuilt on its next request.
   */
  private retain(): void {
    const stale = this.db.prepare(
      "SELECT snapshot FROM snapshot_meta WHERE snapshot <> ? ORDER BY seq DESC LIMIT -1 OFFSET ?",
    ).all(this.snapshot, INDEX_SNAPSHOTS - 1).map((row) => String(row.snapshot));
    const members = this.db.prepare("DELETE FROM snapshot_files WHERE snapshot = ?");
    const forget = this.db.prepare("DELETE FROM snapshot_meta WHERE snapshot = ?");
    for (const snapshot of stale) {
      members.run(snapshot);
      forget.run(snapshot);
    }
    this.db.exec(
      "DELETE FROM semantic_chunks WHERE NOT EXISTS (" +
      "SELECT 1 FROM snapshot_files f WHERE f.oid = semantic_chunks.oid);" +
      "DELETE FROM semantic_files WHERE NOT EXISTS (" +
      "SELECT 1 FROM snapshot_files f WHERE f.oid = semantic_files.oid);",
    );
  }

  /**
   * Returns the `k` chunks of this snapshot most similar to `query` by cosine similarity. Returns
   * nothing when the snapshot has no chunks or the index was built by another embedder.
   */
  async search(
    query: string,
    k = 8,
    options: { exclude?: Iterable<string>; signal?: AbortSignal } = {},
  ): Promise<SemanticHit[]> {
    const text = query.trim().slice(0, MAX_QUERY_CHARS);
    if (!text || k <= 0 || !this.matchesEmbedder()) return [];
    if (!this.db.prepare("SELECT 1 FROM snapshot_files WHERE snapshot = ? LIMIT 1").get(this.snapshot)) return [];
    const [raw] = await this.embedder.embed([text], "query", options.signal);
    if (!raw) throw new ReviewEngineError("provider_response");
    const target = normalize(raw);
    const exclude = new Set(options.exclude ?? []);
    // The hit's path comes from the snapshot's membership row, so a renamed file is reported under its new
    // path while the cached vectors stay keyed by content.
    const best: Array<{ id: number; path: string; score: number }> = [];
    const rows = this.db.prepare(
      "SELECT c.rowid AS id, f.path AS path, c.embedding AS embedding" +
      " FROM snapshot_files f JOIN semantic_chunks c ON c.oid = f.oid WHERE f.snapshot = ?",
    ).iterate(this.snapshot);
    for (const row of rows) {
      const path = String(row.path);
      if (exclude.has(path)) continue;
      const vector = fromBlob(row.embedding as Uint8Array);
      if (vector.length !== target.length) continue;
      let score = 0;
      for (let index = 0; index < vector.length; index++) score += vector[index] * target[index];
      if (best.length < k || score > best[best.length - 1].score) {
        best.push({ id: Number(row.id), path, score });
        best.sort((first, second) => second.score - first.score);
        if (best.length > k) best.pop();
      }
    }
    const select = this.db.prepare("SELECT start, content FROM semantic_chunks WHERE rowid = ?");
    return best.map(({ id, path, score }) => {
      const row = select.get(id)!;
      return { path, start: Number(row.start), content: String(row.content), score };
    });
  }
}

/**
 * Indexes the snapshot at `head` under `snapshot`, honoring the repository's review policy
 * (ignore patterns) read from `policyRef` (or `base`, or `head`).
 */
export async function indexSnapshot(options: {
  repositoryPath: string;
  head: string;
  base?: string;
  policyRef?: string;
  indexPath: string;
  /** Snapshot identity, from `snapshotKey` in `context.ts`. Different heads must use different keys. */
  snapshot: string;
  embedder: Embedder;
  signal?: AbortSignal;
  budgetMs?: number;
  /** Dashboard review settings under the repository's config, so their ignore patterns keep files out too. */
  settingsDefaults?: readonly ReviewSettings[];
}): Promise<SemanticUpdateStats> {
  const repository = new Repository(options.repositoryPath, options.signal);
  const head = await repository.resolve(options.head);
  const policyRef = await repository.resolve(options.policyRef ?? options.base ?? options.head);
  const [tree, policyTree] = await Promise.all([repository.tree(head), repository.tree(policyRef)]);
  const policy = new ReviewPolicy();
  await policy.load(repository, policyTree, options.settingsDefaults);
  const index = new SemanticIndex(options.indexPath, options.embedder, options.snapshot);
  try {
    return await index.update(repository, tree, {
      allowed: (path) => policy.allowed(path), signal: options.signal, budgetMs: options.budgetMs,
    });
  } finally {
    index.close();
  }
}

/** Opens the index at `indexPath`, runs one query against `snapshot` and closes it. */
export async function searchSemantic(
  indexPath: string,
  embedder: Embedder,
  query: string,
  k = 8,
  options: { exclude?: Iterable<string>; signal?: AbortSignal; snapshot: string },
): Promise<SemanticHit[]> {
  const index = new SemanticIndex(indexPath, embedder, options.snapshot);
  try {
    return await index.search(query, k, options);
  } finally {
    index.close();
  }
}
