import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Repository } from "./git.ts";
import {
  createEmbedder, embeddingProviderFromEnv, indexSnapshot, searchSemantic, semanticChunks, SemanticIndex,
  type Embedder,
} from "./semantic.ts";

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** Deterministic bag-of-words embedder that records every text it sees. */
function fakeEmbedder(id = "fake:words", dimensions = 64) {
  const calls: Array<{ texts: string[]; purpose: string }> = [];
  const embedder: Embedder = {
    id,
    batchSize: 3,
    async embed(texts, purpose) {
      calls.push({ texts, purpose });
      return texts.map((text) => {
        const vector = new Float32Array(dimensions);
        for (const word of text.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
          let hash = 7;
          for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
          vector[hash % dimensions] += 1;
        }
        vector[dimensions - 1] += 0.01;
        return vector;
      });
    },
  };
  return { embedder, calls, embeddedPaths: () => calls.filter((call) => call.purpose === "document")
    .flatMap((call) => call.texts.map((text) => text.split("\n")[0])) };
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "semantic-test-"));
  directories.push(directory);
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args,
  ], { cwd: directory, encoding: "utf8" }).trim();
  const write = (path: string, text: string) => writeFileSync(join(directory, path), text);
  git("init", "--quiet");
  mkdirSync(join(directory, "src"));
  write("src/invoice.ts", "export function invoiceTotal(lines) {\n  // sum invoice lines and add sales tax\n  return lines.reduce((sum, line) => sum + line.amount, 0) * 1.2;\n}\n");
  write("src/login.ts", "export function verifyPassword(user, password) {\n  // compare password hash for login session\n  return user.hash === password;\n}\n");
  write("src/notes.md", "Release notes about deployment pipelines.\n");
  write("greptile.json", JSON.stringify({ ignorePatterns: "src/ignored.ts" }));
  write("src/ignored.ts", "export const ignoredByPolicy = 'ignored invoice tax';\n");
  write(".env", "PRIVATE_TOKEN=must-not-embed\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "first");
  return { directory, git, write, head: () => git("rev-parse", "HEAD") };
}

const SNAPSHOT = "snap-main";

function rows(indexPath: string) {
  const db = new DatabaseSync(indexPath);
  try {
    return {
      files: db.prepare("SELECT path, oid FROM semantic_files ORDER BY path").all() as Array<{ path: string; oid: string }>,
      members: db.prepare("SELECT path, oid FROM snapshot_files WHERE snapshot = ? ORDER BY path").all(SNAPSHOT) as
        Array<{ path: string; oid: string }>,
      chunks: db.prepare("SELECT path, start, content, length(embedding) AS bytes FROM semantic_chunks ORDER BY path, start").all() as
        Array<{ path: string; start: number; content: string; bytes: number }>,
      meta: Object.fromEntries(db.prepare("SELECT key, value FROM semantic_meta").all().map(({ key, value }) => [key, value])),
    };
  } finally {
    db.close();
  }
}

describe("semantic index", () => {
  it("embeds source chunks into the data dir and skips unchanged files by content hash", async () => {
    const repo = fixture();
    const indexPath = join(repo.directory, "semantic.sqlite");
    const fake = fakeEmbedder();
    const first = await indexSnapshot({ repositoryPath: repo.directory, head: "HEAD", indexPath, snapshot: SNAPSHOT, embedder: fake.embedder });

    expect(first).toMatchObject({ files: 4, embedded: 4, unchanged: 0, removed: 0, chunks: 4, incomplete: false });
    const stored = rows(indexPath);
    expect(stored.files.map((file) => file.path)).toEqual(["greptile.json", "src/invoice.ts", "src/login.ts", "src/notes.md"]);
    expect(stored.chunks.every((chunk) => chunk.bytes === 64 * 4)).toBe(true);
    expect(stored.meta).toMatchObject({ model: "fake:words", dimensions: "64" });
    // Policy-ignored and secret files are never embedded.
    expect(fake.embeddedPaths()).not.toContain("src/ignored.ts");
    expect(JSON.stringify(fake.calls)).not.toContain("must-not-embed");
    // Batches respect the embedder's batch size.
    expect(fake.calls.every((call) => call.texts.length <= 3)).toBe(true);

    fake.calls.length = 0;
    const again = await indexSnapshot({ repositoryPath: repo.directory, head: "HEAD", indexPath, snapshot: SNAPSHOT, embedder: fake.embedder });
    expect(again).toMatchObject({ embedded: 0, unchanged: 4, removed: 0, chunks: 0 });
    expect(fake.calls).toHaveLength(0);

    repo.write("src/login.ts", "export function verifyToken(token) {\n  return token.length > 0;\n}\n");
    unlinkSync(join(repo.directory, "src/notes.md"));
    repo.git("add", "-A");
    repo.git("commit", "--quiet", "-m", "second");
    const changed = await indexSnapshot({ repositoryPath: repo.directory, head: "HEAD", indexPath, snapshot: SNAPSHOT, embedder: fake.embedder });
    expect(changed).toMatchObject({ files: 3, embedded: 1, unchanged: 2, removed: 1 });
    expect(fake.embeddedPaths()).toEqual(["src/login.ts"]);
    const after = rows(indexPath);
    expect(after.chunks.map((chunk) => chunk.path)).toEqual(["greptile.json", "src/invoice.ts", "src/login.ts"]);
    expect(after.chunks.find((chunk) => chunk.path === "src/login.ts")?.content).toContain("verifyToken");
    expect(after.chunks.some((chunk) => chunk.content.includes("verifyPassword"))).toBe(false);
    expect(after.members.find((file) => file.path === "src/login.ts")?.oid)
      .toBe(repo.git("rev-parse", "HEAD:src/login.ts"));
  });

  it("re-embeds everything when the model changes", async () => {
    const repo = fixture();
    const indexPath = join(repo.directory, "semantic.sqlite");
    await indexSnapshot({ repositoryPath: repo.directory, head: "HEAD", indexPath, snapshot: SNAPSHOT, embedder: fakeEmbedder().embedder });
    const other = fakeEmbedder("fake:other", 32);
    // A query against a model the index was not built with returns nothing.
    expect(await searchSemantic(indexPath, other.embedder, "invoice tax", 8, { snapshot: SNAPSHOT })).toEqual([]);
    const stats = await indexSnapshot({ repositoryPath: repo.directory, head: "HEAD", indexPath, snapshot: SNAPSHOT, embedder: other.embedder });
    expect(stats).toMatchObject({ embedded: 4, unchanged: 0 });
    const stored = rows(indexPath);
    expect(stored.meta).toMatchObject({ model: "fake:other", dimensions: "32" });
    expect(stored.chunks.every((chunk) => chunk.bytes === 32 * 4)).toBe(true);
  });

  it("returns the most similar chunks first and honors exclusions", async () => {
    const repo = fixture();
    const indexPath = join(repo.directory, "semantic.sqlite");
    const fake = fakeEmbedder();
    await indexSnapshot({ repositoryPath: repo.directory, head: "HEAD", indexPath, snapshot: SNAPSHOT, embedder: fake.embedder });

    const hits = await searchSemantic(indexPath, fake.embedder, "sales tax on invoice lines", 2, { snapshot: SNAPSHOT });
    expect(hits[0]).toMatchObject({ path: "src/invoice.ts", start: 1 });
    expect(hits[0].content).toContain("invoiceTotal");
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
    expect(fake.calls.at(-1)?.purpose).toBe("query");

    const excluded = await searchSemantic(indexPath, fake.embedder, "sales tax on invoice lines", 5, { exclude: ["src/invoice.ts"], snapshot: SNAPSHOT });
    expect(excluded.map((hit) => hit.path)).not.toContain("src/invoice.ts");
    expect(await searchSemantic(join(repo.directory, "empty.sqlite"), fake.embedder, "anything", 8, { snapshot: SNAPSHOT })).toEqual([]);
  });

  it("keeps already-embedded groups when the provider fails and resumes on the next update", async () => {
    const repo = fixture();
    const indexPath = join(repo.directory, "semantic.sqlite");
    const failing: Embedder = { id: "fake:words", batchSize: 3, embed: async () => { throw new Error("down"); } };
    await expect(indexSnapshot({ repositoryPath: repo.directory, head: "HEAD", indexPath, snapshot: SNAPSHOT, embedder: failing })).rejects.toThrow("down");
    expect(rows(indexPath).files).toEqual([]);
    const stats = await indexSnapshot({ repositoryPath: repo.directory, head: "HEAD", indexPath, snapshot: SNAPSHOT, embedder: fakeEmbedder().embedder });
    expect(stats.embedded).toBe(4);
  });

  it("stops at the time budget without losing progress", async () => {
    const repo = fixture();
    const indexPath = join(repo.directory, "semantic.sqlite");
    const index = new SemanticIndex(indexPath, fakeEmbedder().embedder, SNAPSHOT);
    try {
      const repository = new Repository(repo.directory);
      const stats = await index.update(repository, await repository.tree("HEAD"), { budgetMs: 0 });
      expect(stats).toMatchObject({ embedded: 0, incomplete: true });
    } finally {
      index.close();
    }
  });

  it("chunks files into overlapping line windows", () => {
    const content = Array.from({ length: 100 }, (_, line) => "line " + (line + 1)).join("\n");
    const chunks = semanticChunks("a.ts", content);
    expect(chunks.map((chunk) => chunk.start)).toEqual([1, 33, 65]);
    expect(chunks[1].content.split("\n")[0]).toBe("line 33");
    expect(semanticChunks("b.ts", "\n\n")).toEqual([]);
  });
});

describe("embedding providers", () => {
  it("is disabled unless EMBEDDING_PROVIDER is set", () => {
    expect(embeddingProviderFromEnv({})).toBeUndefined();
    expect(embeddingProviderFromEnv({ EMBEDDING_PROVIDER: "none", OPENAI_API_KEY: "key" })).toBeUndefined();
    expect(() => embeddingProviderFromEnv({ EMBEDDING_PROVIDER: "voyage" })).toThrow();
    expect(() => embeddingProviderFromEnv({ EMBEDDING_PROVIDER: "openai" })).toThrow();
  });

  it("reuses the existing Ollama and OpenAI settings", () => {
    expect(embeddingProviderFromEnv({ EMBEDDING_PROVIDER: "ollama", OLLAMA_URL: "http://gpu:11434" }))
      .toEqual({ kind: "ollama", model: "nomic-embed-text", baseUrl: "http://gpu:11434", apiKey: undefined });
    expect(embeddingProviderFromEnv({
      EMBEDDING_PROVIDER: "ollama", EMBEDDING_BASE_URL: "https://ollama.com", EMBEDDING_API_KEY: "cloud", EMBEDDING_MODEL: "m",
    })).toEqual({ kind: "ollama", model: "m", baseUrl: "https://ollama.com", apiKey: "cloud" });
    expect(embeddingProviderFromEnv({ EMBEDDING_PROVIDER: "OpenAI", OPENAI_API_KEY: "sk", OPENAI_BASE_URL: "https://proxy/v1" }))
      .toEqual({ kind: "openai", model: "text-embedding-3-small", baseUrl: "https://proxy/v1", apiKey: "sk" });
  });

  it("calls Ollama /api/embed with task prefixes and an optional bearer key", async () => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      return Response.json({ embeddings: body.input.map(() => [1, 0]) });
    });
    vi.stubGlobal("fetch", fetch);
    const local = createEmbedder({ kind: "ollama", model: "nomic-embed-text" });
    expect(local.id).toBe("ollama:nomic-embed-text");
    expect(await local.embed(["a", "b"], "document")).toHaveLength(2);
    expect(fetch.mock.calls[0][0]).toBe("http://127.0.0.1:11434/api/embed");
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({
      model: "nomic-embed-text", input: ["search_document: a", "search_document: b"],
    });
    expect((fetch.mock.calls[0][1].headers as Record<string, string>).authorization).toBeUndefined();

    const cloud = createEmbedder({ kind: "ollama", model: "nomic-embed-text", baseUrl: "https://ollama.com/", apiKey: "secret" });
    await cloud.embed(["q"], "query");
    expect(fetch.mock.calls[1][0]).toBe("https://ollama.com/api/embed");
    expect((fetch.mock.calls[1][1].headers as Record<string, string>).authorization).toBe("Bearer secret");
    expect(JSON.parse(String(fetch.mock.calls[1][1].body)).input).toEqual(["search_query: q"]);
  });

  it("calls OpenAI /embeddings and orders vectors by index", async () => {
    const fetch = vi.fn(async () => Response.json({ data: [{ index: 1, embedding: [0, 2] }, { index: 0, embedding: [3, 0] }] }));
    vi.stubGlobal("fetch", fetch);
    const embedder = createEmbedder({ kind: "openai", model: "text-embedding-3-small", apiKey: "sk" });
    const vectors = await embedder.embed(["first", "second"], "document");
    expect([...vectors[0]]).toEqual([3, 0]);
    expect([...vectors[1]]).toEqual([0, 2]);
    expect(fetch).toHaveBeenCalledWith("https://api.openai.com/v1/embeddings", expect.objectContaining({ redirect: "error" }));
    expect(JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body)))
      .toEqual({ model: "text-embedding-3-small", input: ["first", "second"] });
  });

  it("maps provider failures to engine error codes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 401 })));
    const embedder = createEmbedder({ kind: "openai", model: "m", apiKey: "bad" });
    await expect(embedder.embed(["x"], "query")).rejects.toMatchObject({ code: "provider_credentials" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ embeddings: [[1, "x"]] })));
    await expect(createEmbedder({ kind: "ollama", model: "m" }).embed(["x"], "query")).rejects.toMatchObject({ code: "provider_response" });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("refused"); }));
    await expect(createEmbedder({ kind: "ollama", model: "m" }).embed(["x"], "query")).rejects.toMatchObject({ code: "provider_unavailable" });
  });
});
