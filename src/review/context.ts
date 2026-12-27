import { DatabaseSync } from "node:sqlite";
import { posix } from "node:path";
import type { BlobEntry, Patch, Repository } from "./git.ts";
import { isKnowledgeNote } from "./config-folder.ts";

const MAX_INDEX_FILE = 128 * 1024;
const MAX_INDEX_BYTES = 12 * 1024 * 1024;
const MAX_INDEX_FILES = 1800;
const MAX_RULE_BYTES = 10 * 1024;
const CHUNK_LINES = 24;
const PARALLEL_BLOB_READS = 12;
const SOURCE_EXTENSION = /\.(?:astro|c|cc|clj|cpp|cs|dart|ex|exs|go|graphql|h|hcl|hpp|html|java|js|json|jsx|kt|lua|md|mjs|php|proto|py|rb|rs|scala|sh|sql|svelte|swift|toml|ts|tsx|vue|xml|yaml|yml|zig)$/i;
const SKIP_INDEX = /(?:^|\/)(?:\.[^/]+|node_modules|vendor|dist|coverage|testdata|build|target|secrets?)(?:\/|$)|(?:^|\/)(?:package-lock\.json|.*\.lock|.*\.min\.js|.*\.pem|.*\.key)$/i;
// Shared by both indexes and by finding validation. `service-account*.json` is a Google Cloud service
// account key, so it is treated like `credentials*.json` (T11).
const SECRET_PATH = /(?:^|\/)(?:\.env(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|credentials(?:\.[^/]*)?|id_(?:rsa|ed25519)(?:\.[^/]*)?|\.npmrc|\.pypirc|\.netrc)(?:\/|$)|(?:^|\/)[^/]*service[-_]?accounts?[^/]*\.json$|\.(?:pem|pfx|key|p12|keystore)$/i;
const STOP_WORDS = new Set(
  "abstract async await boolean break catch class const constructor continue default delete element else enum error export false finally float function import integer interface length module namespace never null number object package private protected public readonly return static string super switch target throw true try typeof undefined unknown value values while yield".split(" "),
);

export function sourceAllowed(path: string): boolean {
  return !SECRET_PATH.test(path);
}

export function searchTerms(patch: Patch): string[] {
  const counts = new Map<string, number>();
  const unchanged = patch.text.split("\n").filter((line) => line.startsWith(" ") || line.startsWith("@@"));
  for (const line of [...patch.right.values(), ...patch.left.values(), ...unchanged]) {
    for (const word of line.match(/[A-Za-z][A-Za-z0-9_]*/g) ?? []) {
      if (word.length < 4 || word.length > 60 || STOP_WORDS.has(word.toLowerCase())) continue;
      counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  return [...counts].sort(([first, firstCount], [second, secondCount]) =>
    (Number(/[A-Z_]/.test(second)) - Number(/[A-Z_]/.test(first))) ||
      firstCount - secondCount || second.length - first.length,
  ).slice(0, 12).map(([word]) => word);
}

const QUESTION_STOP_WORDS = new Set(
  "about after also been before being both could does doing done each from have here into just like make more most much need only other over same should some such than that their them then there these they this those through very want were what when where which while will with would your".split(" "),
);

/** Keyword search terms from a natural-language question (PR chat). */
export function questionTerms(text: string): string[] {
  const terms = new Set<string>();
  for (const word of text.match(/[A-Za-z][A-Za-z0-9_]*/g) ?? []) {
    const lower = word.toLowerCase();
    if (word.length < 4 || word.length > 60 || STOP_WORDS.has(lower) || QUESTION_STOP_WORDS.has(lower)) continue;
    terms.add(word);
    if (terms.size >= 12) break;
  }
  return [...terms];
}

/** Source files eligible for indexing, within the per-file, byte and file-count limits. */
export function indexableFiles(tree: Map<string, BlobEntry>, allowed = sourceAllowed): BlobEntry[] {
  const selected: BlobEntry[] = [];
  let indexedBytes = 0;
  for (const file of tree.values()) {
    if (selected.length >= MAX_INDEX_FILES) break;
    if (file.size <= 0 || file.size > MAX_INDEX_FILE || !SOURCE_EXTENSION.test(file.path) ||
        SKIP_INDEX.test(file.path) || !sourceAllowed(file.path) || !allowed(file.path)) continue;
    if (indexedBytes + file.size > MAX_INDEX_BYTES) continue;
    selected.push(file);
    indexedBytes += file.size;
  }
  return selected;
}

export interface ContextSnippet {
  path: string;
  start: number;
  content: string;
}

/** Snapshots kept per index file. Older ones are pruned on update and re-synced on their next request. */
export const INDEX_SNAPSHOTS = 8;

/**
 * Identity of one indexed snapshot: the resolved head commit. Review, chat and the code tour each pass
 * their own, so two heads of one repository never share index rows (T09). The review policy only
 * filters which files of that commit are indexed, so it is not part of the key: a pull request whose
 * base branch moved still finds the snapshot its review indexed.
 */
export function snapshotKey(head: string): string {
  return head;
}

/** Column names of a table, empty when the table does not exist yet. */
export function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: unknown }>)
    .map((row) => String(row.name)));
}

/**
 * FTS5 keyword index of one repository snapshot. One file per repository, and every row records the
 * snapshot it belongs to, so concurrent reviews, chat and tour requests on different heads of the same
 * repository read only their own chunks.
 */
export class SourceIndex {
  private readonly db: DatabaseSync;
  private readonly snapshot: string;

  constructor(path = ":memory:", snapshot = "default") {
    this.snapshot = snapshot;
    this.db = new DatabaseSync(path);
    // WAL (T09): review, chat and tour open this file at the same time, so a reader should not wait for
    // a writer. The writes are short transactions and busy_timeout covers the rest.
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    if (!tableColumns(this.db, "indexed_files").has("snapshot")) {
      // Before T09 the file held one chunk set per repository and a second head overwrote the first. An
      // index is a cache, so drop it and let the next update rebuild it.
      this.db.exec("DROP TABLE IF EXISTS source_chunks; DROP TABLE IF EXISTS indexed_files;");
    }
    this.db.exec(
      // seq is a monotone use counter, not a timestamp, so pruning order is deterministic when two
      // snapshots are touched in the same millisecond.
      "CREATE TABLE IF NOT EXISTS index_snapshots (snapshot TEXT PRIMARY KEY, seq INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS indexed_files (snapshot TEXT NOT NULL, path TEXT NOT NULL, oid TEXT NOT NULL, PRIMARY KEY (snapshot, path));" +
      "CREATE VIRTUAL TABLE IF NOT EXISTS source_chunks USING fts5(snapshot UNINDEXED, path UNINDEXED, start UNINDEXED, content);",
    );
  }

  close(): void {
    this.db.close();
  }

  async update(repository: Repository, tree: Map<string, BlobEntry>, allowed = sourceAllowed): Promise<void> {
    const snapshot = this.snapshot;
    const previous = new Map(this.db.prepare("SELECT path, oid FROM indexed_files WHERE snapshot = ?").all(snapshot)
      .map(({ path, oid }) => [String(path), String(oid)]));
    const files = indexableFiles(tree, allowed);
    const selected = new Set(files.map((file) => file.path));
    const modified = files.filter((file) => previous.get(file.path) !== file.oid);
    const removed = [...previous.keys()].filter((path) => !selected.has(path));
    const updates: Array<{ file: BlobEntry; chunks: ContextSnippet[] }> = [];
    for (let offset = 0; offset < modified.length; offset += PARALLEL_BLOB_READS) {
      updates.push(...await Promise.all(modified.slice(offset, offset + PARALLEL_BLOB_READS).map(async (file) => {
        const content = await repository.blob(file);
        const chunks: ContextSnippet[] = [];
        const lines = content?.split("\n") ?? [];
        for (let line = 0; line < lines.length; line += CHUNK_LINES) {
          const chunk = lines.slice(line, line + CHUNK_LINES).join("\n");
          if (chunk.trim()) chunks.push({ path: file.path, start: line + 1, content: chunk });
        }
        return { file, chunks };
      })));
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const deleteChunks = this.db.prepare("DELETE FROM source_chunks WHERE snapshot = ? AND path = ?");
      const deleteFile = this.db.prepare("DELETE FROM indexed_files WHERE snapshot = ? AND path = ?");
      for (const path of removed) {
        deleteChunks.run(snapshot, path);
        deleteFile.run(snapshot, path);
      }
      const insert = this.db.prepare("INSERT INTO source_chunks(snapshot, path, start, content) VALUES (?, ?, ?, ?)");
      const upsertFile = this.db.prepare("INSERT OR REPLACE INTO indexed_files(snapshot, path, oid) VALUES (?, ?, ?)");
      for (const { file, chunks } of updates) {
        deleteChunks.run(snapshot, file.path);
        for (const chunk of chunks) insert.run(snapshot, chunk.path, chunk.start, chunk.content);
        upsertFile.run(snapshot, file.path, file.oid);
      }
      // Record this snapshot as the most recently used one, then drop the least recently used beyond the
      // retention limit so the file's disk use stays bounded.
      this.db.prepare(
        "INSERT INTO index_snapshots(snapshot, seq) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM index_snapshots)) " +
        "ON CONFLICT(snapshot) DO UPDATE SET seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM index_snapshots)",
      ).run(snapshot);
      const stale = this.db.prepare(
        "SELECT snapshot FROM index_snapshots WHERE snapshot <> ? ORDER BY seq DESC LIMIT -1 OFFSET ?",
      ).all(snapshot, INDEX_SNAPSHOTS - 1).map((row) => String(row.snapshot));
      const pruneChunks = this.db.prepare("DELETE FROM source_chunks WHERE snapshot = ?");
      const pruneFiles = this.db.prepare("DELETE FROM indexed_files WHERE snapshot = ?");
      const forget = this.db.prepare("DELETE FROM index_snapshots WHERE snapshot = ?");
      for (const other of stale) {
        pruneChunks.run(other);
        pruneFiles.run(other);
        forget.run(other);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  search(terms: string[], exclude: string, limit = 4): ContextSnippet[] {
    if (!terms.length) return [];
    const query = terms.map((term) => '"' + term.replaceAll('"', '""') + '"').join(" OR ");
    const rows = this.db.prepare(
      "SELECT path, start, content FROM source_chunks WHERE source_chunks MATCH ? AND snapshot = ? AND path <> ? ORDER BY rank LIMIT ?",
    ).all(query, this.snapshot, exclude, limit * 3) as unknown as ContextSnippet[];
    const unique = new Map<string, ContextSnippet>();
    for (const row of rows) {
      if (!unique.has(row.path)) unique.set(row.path, row);
      if (unique.size >= limit) break;
    }
    return [...unique.values()];
  }
}

/**
 * Semantic nearest-neighbour search, best match first. The worker supplies it
 * when an embedding provider is configured (see `src/worker/semantic.ts`).
 */
export type SemanticSearch = (
  query: string,
  k: number,
  options: { exclude?: Iterable<string>; signal?: AbortSignal },
) => Promise<ContextSnippet[]>;

export interface RetrievalRequest {
  /** Keyword (FTS5) index, already updated to the snapshot. */
  index: SourceIndex;
  /** Keyword searches run in order. Each returns up to `perSearch` snippets, one per file. */
  keyword: Array<{ terms: string[]; exclude: string }>;
  perSearch?: number;
  /** Optional semantic search and the natural-language or diff query for it. */
  semantic?: { search: SemanticSearch; query: string };
  /** Files in the diff. Semantic hits on them are dropped: the diff already shows them. */
  changedPaths?: Iterable<string>;
  /** Extra path filter for semantic hits (review policy). Secret-looking paths are always dropped. */
  allowed?: (path: string) => boolean;
  maxSnippets: number;
  maxChars: number;
  signal?: AbortSignal;
}

// Reciprocal rank fusion constant (Cormack et al.). Higher values flatten rank differences.
const RRF_K = 60;
const MAX_SEMANTIC_HITS = 12;
const MAX_SEMANTIC_QUERY = 2000;

function lineRange(snippet: ContextSnippet): [number, number] {
  return [snippet.start, snippet.start + snippet.content.split("\n").length - 1];
}

function overlaps(first: ContextSnippet, second: ContextSnippet): boolean {
  if (first.path !== second.path) return false;
  const [a, b] = lineRange(first);
  const [c, d] = lineRange(second);
  return a <= d && c <= b;
}

/**
 * The one retriever for review context, PR chat and the code tour.
 *
 * 1. Keyword hits: each search in `keyword` runs against the FTS5 index;
 *    results are deduplicated by (path, start) in first-seen order.
 * 2. Semantic hits (only when `semantic` is given): the top matches for the
 *    query, minus changed files, disallowed paths and hits that overlap a
 *    better-ranked semantic hit.
 * 3. Fusion: reciprocal rank fusion, score = sum of 1 / (60 + rank) over the
 *    lists a snippet appears in. A semantic hit on the same path with an
 *    overlapping line range as a keyword hit counts as that keyword snippet
 *    (its text is kept) and raises its score. Ties go to the keyword hit, so
 *    the two lists interleave keyword-first.
 * 4. Budget: snippets are taken in fused order while they fit in `maxChars`
 *    (a snippet that does not fit is skipped), up to `maxSnippets`.
 *
 * Without `semantic` the result is exactly the keyword hits in their original
 * order under the same budget. A failing semantic search is logged and the
 * keyword hits are returned; only an abort is rethrown.
 */
export async function retrieveContext(request: RetrievalRequest): Promise<ContextSnippet[]> {
  const keywordHits = new Map<string, ContextSnippet>();
  for (const { terms, exclude } of request.keyword) {
    for (const match of request.index.search(terms, exclude, request.perSearch ?? 4)) {
      const key = JSON.stringify([match.path, match.start]);
      if (!keywordHits.has(key)) keywordHits.set(key, match);
    }
  }
  const fused = [...keywordHits.values()].map((snippet, rank) => ({ snippet, score: 1 / (RRF_K + rank + 1), keyword: true }));

  const query = request.semantic?.query.trim().slice(0, MAX_SEMANTIC_QUERY);
  if (request.semantic && query && request.maxSnippets > 0) {
    const changed = new Set(request.changedPaths ?? []);
    let hits: ContextSnippet[] = [];
    try {
      hits = await request.semantic.search(query, Math.min(request.maxSnippets, MAX_SEMANTIC_HITS), {
        exclude: changed, signal: request.signal,
      });
    } catch (error) {
      if (request.signal?.aborted) throw error;
      const code = error instanceof Error && "code" in error ? String(error.code) : "search_failed";
      console.warn(`Semantic retrieval failed (${code}). Using keyword search only.`);
    }
    const kept: ContextSnippet[] = [];
    for (const hit of hits) {
      if (changed.has(hit.path) || !sourceAllowed(hit.path) || (request.allowed && !request.allowed(hit.path))) continue;
      if (kept.some((other) => overlaps(other, hit))) continue;
      kept.push(hit);
      const score = 1 / (RRF_K + kept.length);
      const existing = fused.find((entry) => entry.keyword && overlaps(entry.snippet, hit));
      if (existing) existing.score += score;
      else fused.push({ snippet: { path: hit.path, start: hit.start, content: hit.content }, score, keyword: false });
    }
    // Stable sort: on equal scores the keyword snippet (pushed first) stays ahead.
    fused.sort((first, second) => second.score - first.score);
  }

  const selected: ContextSnippet[] = [];
  let chars = 0;
  for (const { snippet } of fused) {
    if (selected.length >= request.maxSnippets) break;
    if (chars + snippet.content.length > request.maxChars) continue;
    selected.push(snippet);
    chars += snippet.content.length;
  }
  return selected;
}

/** Semantic query for a review: each changed path, its key identifiers and changed lines, within the query limit. */
export function diffQuery(patches: Patch[], maxChars = MAX_SEMANTIC_QUERY): string {
  if (!patches.length) return "";
  const share = Math.floor(maxChars / patches.length);
  return patches.map((patch) => [
    patch.file.path,
    searchTerms(patch).join(" "),
    ...patch.right.values(),
    ...patch.left.values(),
  ].map((line) => line.trim()).filter(Boolean).join("\n").slice(0, share)).join("\n").slice(0, maxChars);
}

// Agent rule files, each matched by the directory it scopes (capture 1; undefined for the root).
const RULE_FILE_PATTERNS = [
  /^(?:(.+)\/)?(?:AGENTS\.md|CLAUDE\.md|\.cursorrules|\.opengreptile\/rules\.md)$/,
  /^(?:(.+)\/)?\.claude\/rules\/(?:[^/]+\/)*[^/]+\.md$/,
  /^(?:(.+)\/)?\.cursor\/rules\/(?:[^/]+\/)*[^/]+\.mdc$/,
];

/** Agent rule files in the tree, grouped by the directory they scope ('.' for the root). */
function ruleFilesByScope(tree: Map<string, BlobEntry>): Map<string, string[]> {
  const byScope = new Map<string, string[]>();
  for (const path of tree.keys()) {
    const pattern = RULE_FILE_PATTERNS.find((candidate) => candidate.test(path));
    if (!pattern) continue;
    const scope = pattern.exec(path)![1] ?? ".";
    byScope.set(scope, [...(byScope.get(scope) ?? []), path]);
  }
  return byScope;
}

export async function rulesFor(
  repository: Repository,
  tree: Map<string, BlobEntry>,
  changedPaths: string[],
): Promise<Array<{ path: string; appliesTo: string[]; content: string }>> {
  const paths = new Map<string, Set<string>>();
  const byScope = ruleFilesByScope(tree);
  for (const changedPath of changedPaths) {
    let scope = posix.dirname(changedPath);
    while (true) {
      for (const path of byScope.get(scope) ?? []) {
        const targets = paths.get(path) ?? new Set();
        targets.add(changedPath);
        paths.set(path, targets);
      }
      if (scope === ".") break;
      scope = posix.dirname(scope);
    }
  }

  const rules = [];
  let bytes = 0;
  for (const [path, targets] of paths) {
    const entry = tree.get(path)!;
    if (entry.size > MAX_RULE_BYTES || bytes + entry.size > MAX_RULE_BYTES * 2) continue;
    const content = await repository.blob(entry);
    if (content?.trim()) {
      rules.push({ path, appliesTo: [...targets], content });
      bytes += entry.size;
    }
  }
  return rules;
}

export async function repositoryKnowledge(
  repository: Repository,
  tree: Map<string, BlobEntry>,
  allowed = sourceAllowed,
): Promise<Array<{ title: string; content: string }>> {
  const notes = [...tree.values()].filter(({ path, size }) =>
    size <= MAX_RULE_BYTES && allowed(path) && (isKnowledgeNote(path) || /^(?:README\.md|ARCHITECTURE\.md|docs\/(?:README|architecture|design)\.md)$/i.test(path)));
  const knowledge = [];
  for (const entry of notes.slice(0, 8)) {
    const content = await repository.blob(entry);
    if (content?.trim()) knowledge.push({ title: entry.path, content });
  }
  return knowledge;
}
