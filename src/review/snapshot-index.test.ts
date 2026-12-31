import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { INDEX_SNAPSHOTS, retrieveContext, snapshotKey, SourceIndex, type ContextSnippet } from "./context.ts";
import { Repository } from "./git.ts";
import { indexSnapshot, searchSemantic, SemanticIndex, type Embedder } from "./semantic.ts";

// T09: review context, PR chat and the code tour each sync an index to their own PR head. Before this
// fix both indexes kept one chunk set per repository, so two heads of one repository overwrote each
// other and a request could be served the other head's snippets.

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const ALPHA = "export function alphaWidgetRate() {\n  return 120;\n}\n";
const BETA = "export function betaWidgetTotal() {\n  return 240;\n}\n";

/** One repository with two heads: each adds a file the other does not have. */
function twoHeads() {
  const directory = mkdtempSync(join(tmpdir(), "snapshot-index-"));
  directories.push(directory);
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args,
  ], { cwd: directory, encoding: "utf8" }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(join(directory, path, ".."), { recursive: true });
    writeFileSync(join(directory, path), text);
  };
  git("init", "--quiet");
  write("shared.ts", "export const sharedHelper = 1;\n");
  write("common.ts", 'export const commonHelper = "base";\n');
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const base = git("rev-parse", "HEAD");
  // Each head also rewrites common.ts, so a leaked row is visible in the snippet text itself.
  git("checkout", "--quiet", "-b", "alpha");
  write("alpha-only.ts", ALPHA);
  write("common.ts", 'export const commonHelper = "alpha";\n');
  git("add", ".");
  git("commit", "--quiet", "-m", "alpha");
  const alpha = git("rev-parse", "HEAD");
  git("checkout", "--quiet", base);
  git("checkout", "--quiet", "-b", "beta");
  write("beta-only.ts", BETA);
  write("common.ts", 'export const commonHelper = "beta";\n');
  git("add", ".");
  git("commit", "--quiet", "-m", "beta");
  const beta = git("rev-parse", "HEAD");
  return { directory, base, alpha, beta };
}

const pathsOf = (snippets: ContextSnippet[]) => snippets.map((snippet) => snippet.path).sort();

/** Embedder with no notion of meaning: every text is the same vector. */
function flatEmbedder() {
  const calls: string[] = [];
  const embedder: Embedder = {
    id: "fake:flat",
    batchSize: 32,
    async embed(texts) {
      calls.push(...texts);
      return texts.map(() => Float32Array.of(1, 0.5));
    },
  };
  return { embedder, calls };
}

describe("keyword index snapshots", () => {
  it("serves each head only its own snippets when two heads interleave on one index file", async () => {
    const repo = twoHeads();
    const path = join(repo.directory, "keywords.sqlite");
    const repository = new Repository(repo.directory);
    const alpha = new SourceIndex(path, snapshotKey(repo.alpha));
    const beta = new SourceIndex(path, snapshotKey(repo.beta));
    try {
      // Request A syncs and searches; request B then syncs the same file; request A reads again.
      await alpha.update(repository, await repository.tree(repo.alpha));
      expect(pathsOf(alpha.search(["alphaWidgetRate"], ""))).toEqual(["alpha-only.ts"]);
      await beta.update(repository, await repository.tree(repo.beta));
      expect(pathsOf(beta.search(["betaWidgetTotal"], ""))).toEqual(["beta-only.ts"]);
      // A's head does not lose its rows when the other head syncs.
      expect(pathsOf(alpha.search(["alphaWidgetRate"], ""))).toEqual(["alpha-only.ts"]);
      expect(alpha.search(["betaWidgetTotal"], "")).toEqual([]);
      expect(beta.search(["alphaWidgetRate"], "")).toEqual([]);
    } finally {
      alpha.close();
      beta.close();
    }
  });

  it("keeps both heads through interleaved updates, and review context follows the request's own head", async () => {
    const repo = twoHeads();
    const path = join(repo.directory, "keywords.sqlite");
    const repository = new Repository(repo.directory);
    const alpha = new SourceIndex(path, snapshotKey(repo.alpha));
    const beta = new SourceIndex(path, snapshotKey(repo.beta));
    try {
      // Updates interleave at the blob reads inside update(); no other ordering matters.
      await Promise.all([
        alpha.update(repository, await repository.tree(repo.alpha)),
        beta.update(repository, await repository.tree(repo.beta)),
      ]);
      // Both heads contain common.ts, with different text: each request reads its own head's version.
      const sharedAlpha = alpha.search(["commonHelper"], "");
      const sharedBeta = beta.search(["commonHelper"], "");
      expect(sharedAlpha).toHaveLength(1);
      expect(sharedBeta).toHaveLength(1);
      expect(sharedAlpha[0].content).toContain('"alpha"');
      expect(sharedBeta[0].content).toContain('"beta"');
      // The changed file is still excluded, as in a review, and the other head's file is not in this snapshot.
      expect(await retrieveContext({
        index: alpha, keyword: [{ terms: ["alphaWidgetRate"], exclude: "alpha-only.ts" }], maxSnippets: 4, maxChars: 10_000,
      })).toEqual([]);
      expect(await retrieveContext({
        index: beta, keyword: [{ terms: ["betaWidgetTotal"], exclude: "beta-only.ts" }], maxSnippets: 4, maxChars: 10_000,
      })).toEqual([]);
      expect(pathsOf(alpha.search(["sharedHelper"], ""))).toEqual(["shared.ts"]);
      expect(pathsOf(beta.search(["sharedHelper"], ""))).toEqual(["shared.ts"]);
    } finally {
      alpha.close();
      beta.close();
    }
  });

  it("drops the least recently used snapshots so one repository's index file stays bounded", async () => {
    const repo = twoHeads();
    const path = join(repo.directory, "keywords.sqlite");
    const repository = new Repository(repo.directory);
    const tree = await repository.tree(repo.alpha);
    const total = INDEX_SNAPSHOTS + 2;
    for (let index = 0; index < total; index++) {
      const index_ = new SourceIndex(path, "snap-" + index);
      try {
        await index_.update(repository, tree);
      } finally {
        index_.close();
      }
    }
    const kept = new SourceIndex(path, "snap-" + (total - 1));
    const evicted = new SourceIndex(path, "snap-0");
    try {
      expect(pathsOf(kept.search(["alphaWidgetRate"], ""))).toEqual(["alpha-only.ts"]);
      // An evicted snapshot is re-synced by its next request; it never reads another snapshot's rows.
      expect(evicted.search(["alphaWidgetRate"], "")).toEqual([]);
    } finally {
      kept.close();
      evicted.close();
    }
    const db = new DatabaseSync(path);
    try {
      expect(db.prepare("SELECT COUNT(*) AS snapshots FROM index_snapshots").get()?.snapshots).toBe(INDEX_SNAPSHOTS);
    } finally {
      db.close();
    }
  });

  it("rebuilds a keyword index file written before snapshots were recorded", async () => {
    const repo = twoHeads();
    const path = join(repo.directory, "legacy.sqlite");
    const legacy = new DatabaseSync(path);
    legacy.exec(
      "CREATE TABLE indexed_files (path TEXT PRIMARY KEY, oid TEXT NOT NULL);" +
      "CREATE VIRTUAL TABLE source_chunks USING fts5(path UNINDEXED, start UNINDEXED, content);",
    );
    legacy.prepare("INSERT INTO source_chunks(path, start, content) VALUES (?, ?, ?)").run("stale.ts", 1, ALPHA);
    legacy.close();

    const repository = new Repository(repo.directory);
    const index = new SourceIndex(path, snapshotKey(repo.beta));
    try {
      await index.update(repository, await repository.tree(repo.beta));
      expect(index.search(["alphaWidgetRate"], "")).toEqual([]);
      expect(pathsOf(index.search(["betaWidgetTotal"], ""))).toEqual(["beta-only.ts"]);
    } finally {
      index.close();
    }
  });

  it("uses WAL for a file-backed keyword index and keeps in-memory indexes working", () => {
    const repo = twoHeads();
    const path = join(repo.directory, "journal.sqlite");
    const index = new SourceIndex(path, "snap");
    index.close();
    const db = new DatabaseSync(path);
    try {
      expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    } finally {
      db.close();
    }
    const memory = new SourceIndex();
    try {
      expect(memory.search(["alphaWidgetRate"], "")).toEqual([]);
    } finally {
      memory.close();
    }
  });
});

/** Never answers until its signal aborts, like a provider that hangs. */
function hangingEmbedder() {
  const embedder: Embedder = {
    id: "fake:hanging",
    batchSize: 4,
    embed: (_texts, _purpose, signal) => new Promise((_resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  };
  return embedder;
}

describe("semantic index snapshots", () => {
  it("keeps two heads apart while reusing the vectors of files both heads share", async () => {
    const repo = twoHeads();
    const path = join(repo.directory, "semantic.sqlite");
    const { embedder, calls } = flatEmbedder();
    const keyAlpha = snapshotKey(repo.alpha);
    const keyBeta = snapshotKey(repo.beta);

    const first = await indexSnapshot({
      repositoryPath: repo.directory, head: repo.alpha, base: repo.base, indexPath: path, snapshot: keyAlpha, embedder,
    });
    expect(first).toMatchObject({ files: 3, embedded: 3 });
    calls.length = 0;
    const second = await indexSnapshot({
      repositoryPath: repo.directory, head: repo.beta, base: repo.base, indexPath: path, snapshot: keyBeta, embedder,
    });
    // shared.ts is reused from the first head, so only the two files this head changes reach the provider.
    expect(second).toMatchObject({ files: 3, embedded: 2, unchanged: 1 });
    expect(calls.join("\n")).toContain("betaWidgetTotal");
    expect(calls.join("\n")).not.toContain("alphaWidgetRate");

    const forAlpha = await searchSemantic(path, embedder, "export function widget", 10, { snapshot: keyAlpha });
    const forBeta = await searchSemantic(path, embedder, "export function widget", 10, { snapshot: keyBeta });
    expect(pathsOf(forAlpha)).toEqual(["alpha-only.ts", "common.ts", "shared.ts"]);
    expect(pathsOf(forBeta)).toEqual(["beta-only.ts", "common.ts", "shared.ts"]);
    // A head that was never indexed gets nothing, rather than another head's chunks.
    expect(await searchSemantic(path, embedder, "export function widget", 10, { snapshot: snapshotKey(repo.base) }))
      .toEqual([]);
  });
  it("never sends a file the dashboard ignores to the embedding provider", async () => {
    const repo = twoHeads();
    const path = join(repo.directory, "ignored-semantic.sqlite");
    const { embedder, calls } = flatEmbedder();
    await indexSnapshot({
      repositoryPath: repo.directory, head: repo.alpha, base: repo.base, indexPath: path,
      snapshot: snapshotKey(repo.alpha), embedder, settingsDefaults: [{ ignorePatterns: "shared.ts" }],
    });
    expect(calls.join("\n")).toContain("commonHelper");
    expect(calls.join("\n")).not.toContain("sharedHelper");
  });


  it("moves the vectors of a pure rename instead of embedding it again", async () => {
    const directory = mkdtempSync(join(tmpdir(), "semantic-rename-"));
    directories.push(directory);
    const git = (...args: string[]) => execFileSync("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args,
    ], { cwd: directory, encoding: "utf8" }).trim();
    const write = (path: string, text: string) => {
      mkdirSync(join(directory, path, ".."), { recursive: true });
      writeFileSync(join(directory, path), text);
    };
    git("init", "--quiet");
    write("lib/rates.ts", "export function invoiceRate() {\n  return 120;\n}\n");
    write("lib/other.ts", "export const other = 1;\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "base");
    const before = git("rev-parse", "HEAD");
    git("mv", "lib/rates.ts", "lib/pricing.ts");
    git("commit", "--quiet", "-m", "rename");
    const after = git("rev-parse", "HEAD");

    const path = join(directory, "semantic.sqlite");
    const { embedder, calls } = flatEmbedder();
    const first = await indexSnapshot({ repositoryPath: directory, head: before, indexPath: path, snapshot: snapshotKey(before), embedder });
    expect(first).toMatchObject({ files: 2, embedded: 2 });
    const embeddedBefore = calls.length;

    // The head after the rename is a new snapshot whose file has an oid the cache already holds, so it
    // costs no provider call (before T11 the cache was keyed by (path, oid) and this re-embedded).
    const second = await indexSnapshot({ repositoryPath: directory, head: after, indexPath: path, snapshot: snapshotKey(after), embedder });
    expect(second).toMatchObject({ files: 2, embedded: 0, removed: 0 });
    expect(calls).toHaveLength(embeddedBefore);

    // Each snapshot reports the file under its own path, from one cached vector set.
    expect(pathsOf(await searchSemantic(path, embedder, "invoice rate", 10, { snapshot: snapshotKey(before) })))
      .toEqual(["lib/other.ts", "lib/rates.ts"]);
    expect(pathsOf(await searchSemantic(path, embedder, "invoice rate", 10, { snapshot: snapshotKey(after) })))
      .toEqual(["lib/other.ts", "lib/pricing.ts"]);
    const db = new DatabaseSync(path);
    try {
      // Two blob oids (the renamed file and other.ts), not one row set per path.
      expect(db.prepare("SELECT COUNT(*) AS files FROM semantic_files").get()?.files).toBe(2);
      expect(db.prepare("SELECT COUNT(*) AS members FROM snapshot_files").get()?.members).toBe(4);
      // Content in two files of one snapshot is embedded once and joined by oid.
      expect(db.prepare("SELECT COUNT(*) AS chunks FROM semantic_chunks").get()?.chunks).toBe(2);
    } finally {
      db.close();
    }
  });

  it("drops the vectors of evicted snapshots so one repository's index file stays bounded", async () => {
    const repo = twoHeads();
    const path = join(repo.directory, "semantic.sqlite");
    const { embedder } = flatEmbedder();
    const total = INDEX_SNAPSHOTS + 2;
    for (let index = 0; index < total; index++) {
      await indexSnapshot({
        repositoryPath: repo.directory, head: repo.alpha, base: repo.base, indexPath: path,
        snapshot: snapshotKey(repo.alpha + "-" + index), embedder,
      });
    }
    const first = await searchSemantic(path, embedder, "widget", 10, { snapshot: snapshotKey(repo.alpha + "-0") });
    const last = await searchSemantic(path, embedder, "widget", 10, { snapshot: snapshotKey(repo.alpha + "-" + (total - 1)) });
    expect(first).toEqual([]);
    expect(pathsOf(last)).toEqual(["alpha-only.ts", "common.ts", "shared.ts"]);
    const db = new DatabaseSync(path);
    try {
      expect(db.prepare("SELECT COUNT(*) AS snapshots FROM snapshot_meta").get()?.snapshots).toBe(INDEX_SNAPSHOTS);
      // Only the retained snapshot's files keep vectors; the evicted copies are gone.
      expect(db.prepare("SELECT COUNT(*) AS files FROM semantic_files").get()?.files).toBe(3);
    } finally {
      db.close();
    }
  });

  it("rebuilds a semantic index file written before snapshots were recorded", async () => {
    const repo = twoHeads();
    const path = join(repo.directory, "legacy-semantic.sqlite");
    const legacy = new DatabaseSync(path);
    legacy.exec(
      "CREATE TABLE semantic_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
      "CREATE TABLE semantic_files (path TEXT PRIMARY KEY, hash TEXT NOT NULL);" +
      "CREATE TABLE semantic_chunks (id INTEGER PRIMARY KEY, path TEXT NOT NULL, start INTEGER NOT NULL, " +
      "content TEXT NOT NULL, embedding BLOB NOT NULL);",
    );
    legacy.prepare("INSERT INTO semantic_files(path, hash) VALUES (?, ?)").run("stale.ts", "0".repeat(40));
    legacy.close();

    const { embedder } = flatEmbedder();
    const key = snapshotKey(repo.alpha);
    await expect(indexSnapshot({
      repositoryPath: repo.directory, head: repo.alpha, base: repo.base, indexPath: path, snapshot: key, embedder,
    })).resolves.toMatchObject({ files: 3, embedded: 3 });
    expect(pathsOf(await searchSemantic(path, embedder, "widget", 10, { snapshot: key })))
      .toEqual(["alpha-only.ts", "common.ts", "shared.ts"]);
  });

  it("stops at the budget while an embedding request is in flight and keeps the progress", async () => {
    const repo = twoHeads();
    const path = join(repo.directory, "semantic.sqlite");
    const key = snapshotKey(repo.alpha);
    const index = new SemanticIndex(path, hangingEmbedder(), key);
    try {
      const repository = new Repository(repo.directory);
      const started = Date.now();
      const stats = await index.update(repository, await repository.tree(repo.alpha), { budgetMs: 50 });
      expect(stats.incomplete).toBe(true);
      expect(stats.embedded).toBe(0);
      // The budget cancels the request instead of waiting out the provider timeout.
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      index.close();
    }
    // A caller's abort is still an abort, not a quiet stop.
    const controller = new AbortController();
    const aborted = new SemanticIndex(path, hangingEmbedder(), key);
    try {
      const repository = new Repository(repo.directory);
      setTimeout(() => controller.abort(), 20);
      await expect(aborted.update(repository, await repository.tree(repo.alpha), {
        budgetMs: 60_000, signal: controller.signal,
      })).rejects.toBeDefined();
    } finally {
      aborted.close();
    }
  }, 30_000);

  it("registers a snapshot before it can fail, so a failing provider cannot grow the file", async () => {
    const repo = twoHeads();
    const path = join(repo.directory, "semantic.sqlite");
    const failing: Embedder = {
      id: "fake:broken",
      batchSize: 4,
      embed: async () => { throw new Error("down"); },
    };
    const repository = new Repository(repo.directory);
    const tree = await repository.tree(repo.alpha);
    for (let index = 0; index < INDEX_SNAPSHOTS + 2; index++) {
      const index_ = new SemanticIndex(path, failing, "snap-" + index);
      try {
        await expect(index_.update(repository, tree)).rejects.toThrow("down");
      } finally {
        index_.close();
      }
    }
    const db = new DatabaseSync(path);
    try {
      // Every failed build registered itself, and retention still pruned the oldest.
      expect(db.prepare("SELECT COUNT(*) AS snapshots FROM snapshot_meta").get()?.snapshots).toBe(INDEX_SNAPSHOTS);
      expect(db.prepare("SELECT COUNT(*) AS members FROM snapshot_files").get()?.members).toBe(0);
    } finally {
      db.close();
    }
  });

  it("uses WAL for a file-backed semantic index", async () => {
    const repo = twoHeads();
    const path = join(repo.directory, "journal-semantic.sqlite");
    await indexSnapshot({
      repositoryPath: repo.directory, head: repo.alpha, base: repo.base, indexPath: path,
      snapshot: snapshotKey(repo.alpha), embedder: flatEmbedder().embedder,
    });
    const db = new DatabaseSync(path);
    try {
      expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    } finally {
      db.close();
    }
  });
});
