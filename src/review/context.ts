import { DatabaseSync } from "node:sqlite";
import { posix } from "node:path";
import type { BlobEntry, Patch, Repository } from "./git.ts";

const MAX_INDEX_FILE = 128 * 1024;
const MAX_INDEX_BYTES = 12 * 1024 * 1024;
const MAX_INDEX_FILES = 1800;
const MAX_RULE_BYTES = 10 * 1024;
const CHUNK_LINES = 24;
const PARALLEL_BLOB_READS = 12;
const SOURCE_EXTENSION = /\.(?:astro|c|cc|clj|cpp|cs|dart|ex|exs|go|graphql|h|hcl|hpp|html|java|js|json|jsx|kt|lua|md|mjs|php|proto|py|rb|rs|scala|sh|sql|svelte|swift|toml|ts|tsx|vue|xml|yaml|yml|zig)$/i;
const SKIP_INDEX = /(?:^|\/)(?:\.[^/]+|node_modules|vendor|dist|coverage|testdata|build|target|secrets?)(?:\/|$)|(?:^|\/)(?:package-lock\.json|.*\.lock|.*\.min\.js|.*\.pem|.*\.key)$/i;
const SECRET_PATH = /(?:^|\/)(?:\.env(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|credentials(?:\.[^/]*)?|id_(?:rsa|ed25519)(?:\.[^/]*)?|\.npmrc|\.pypirc|\.netrc)(?:\/|$)|\.(?:pem|pfx|key|p12|keystore)$/i;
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

export class SourceIndex {
  private readonly db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS indexed_files (path TEXT PRIMARY KEY, oid TEXT NOT NULL);" +
      "CREATE VIRTUAL TABLE IF NOT EXISTS source_chunks USING fts5(path UNINDEXED, start UNINDEXED, content);",
    );
  }

  close(): void {
    this.db.close();
  }

  async update(repository: Repository, tree: Map<string, BlobEntry>, allowed = sourceAllowed): Promise<void> {
    const previous = new Map(this.db.prepare("SELECT path, oid FROM indexed_files").all()
      .map(({ path, oid }) => [String(path), String(oid)]));
    const files = indexableFiles(tree, allowed);
    const selected = new Set(files.map((file) => file.path));
    const modified = files.filter((file) => previous.get(file.path) !== file.oid);
    if (!modified.length && selected.size === previous.size) return;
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
      const deleteChunks = this.db.prepare("DELETE FROM source_chunks WHERE path = ?");
      const deleteFile = this.db.prepare("DELETE FROM indexed_files WHERE path = ?");
      for (const path of previous.keys()) {
        if (selected.has(path)) continue;
        deleteChunks.run(path);
        deleteFile.run(path);
      }
      const insert = this.db.prepare("INSERT INTO source_chunks(path, start, content) VALUES (?, ?, ?)");
      const upsertFile = this.db.prepare("INSERT OR REPLACE INTO indexed_files(path, oid) VALUES (?, ?)");
      for (const { file, chunks } of updates) {
        deleteChunks.run(file.path);
        for (const chunk of chunks) insert.run(chunk.path, chunk.start, chunk.content);
        upsertFile.run(file.path, file.oid);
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
      "SELECT path, start, content FROM source_chunks WHERE source_chunks MATCH ? AND path <> ? ORDER BY rank LIMIT ?",
    ).all(query, exclude, limit * 3) as unknown as ContextSnippet[];
    const unique = new Map<string, ContextSnippet>();
    for (const row of rows) {
      if (!unique.has(row.path)) unique.set(row.path, row);
      if (unique.size >= limit) break;
    }
    return [...unique.values()];
  }
}

export async function rulesFor(
  repository: Repository,
  tree: Map<string, BlobEntry>,
  changedPaths: string[],
): Promise<Array<{ path: string; appliesTo: string[]; content: string }>> {
  const paths = new Map<string, Set<string>>();
  for (const changedPath of changedPaths) {
    let scope = posix.dirname(changedPath);
    while (true) {
      for (const name of ["AGENTS.md", "CLAUDE.md", ".greptile/rules.md", ".open-greptile/rules.md"]) {
        const path = posix.join(scope, name);
        if (tree.has(path)) {
          const targets = paths.get(path) ?? new Set();
          targets.add(changedPath);
          paths.set(path, targets);
        }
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
    size <= MAX_RULE_BYTES && allowed(path) && /^(?:README\.md|ARCHITECTURE\.md|docs\/(?:README|architecture|design)\.md|\.open-greptile\/knowledge\/[^/]+\.md)$/i.test(path));
  const knowledge = [];
  for (const entry of notes.slice(0, 8)) {
    const content = await repository.blob(entry);
    if (content?.trim()) knowledge.push({ title: entry.path, content });
  }
  return knowledge;
}
