import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmbedder, indexSnapshot, searchSemantic, semanticChunks, type Embedder } from "./semantic.ts";
import { sourceAllowed, SourceIndex } from "./context.ts";
import { Repository } from "./git.ts";

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function words(dimensions = 16, id = "fake:w") {
  const calls: Array<{ texts: string[]; purpose: string }> = [];
  const embedder: Embedder = {
    id, batchSize: 4,
    async embed(texts, purpose) {
      calls.push({ texts, purpose });
      return texts.map((text) => {
        const vector = new Float32Array(dimensions);
        for (const word of text.toLowerCase().match(/[a-z]{3,}/g) ?? []) vector[word.length % dimensions] += 1;
        vector[0] += 0.5;
        return vector;
      });
    },
  };
  return { embedder, calls };
}

type Files = Record<string, string | Buffer>;

function repo(files: Files) {
  const directory = mkdtempSync(join(tmpdir(), "semantic-challenge-"));
  directories.push(directory);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=F", "-c", "user.email=f@example.invalid", ...args], { cwd: directory, encoding: "utf8" }).trim();
  git("init", "--quiet");
  const write = (more: Files) => {
    for (const [path, content] of Object.entries(more)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), content);
    }
  };
  write(files);
  git("add", "-A");
  git("commit", "--quiet", "--allow-empty", "-m", "c");
  return {
    directory, git,
    commit(more: Files) {
      write(more);
      git("add", "-A");
      git("commit", "--quiet", "--allow-empty", "-m", "c2");
    },
    index: join(directory, "i.sqlite"),
  };
}

function stored(path: string) {
  const db = new DatabaseSync(path);
  try {
    return {
      files: db.prepare("SELECT path FROM snapshot_files WHERE snapshot = ? ORDER BY path").all(SNAPSHOT).map((row) => String(row.path)),
      // The vector cache is keyed by blob oid, so a chunk's path comes from the snapshot's membership row.
      chunks: db.prepare(
        "SELECT f.path AS path, c.content AS content FROM snapshot_files f JOIN semantic_chunks c ON c.oid = f.oid" +
        " WHERE f.snapshot = ? ORDER BY f.path, c.start",
      ).all(SNAPSHOT) as Array<{ path: string; content: string }>,
    };
  } finally { db.close(); }
}

const SNAPSHOT = "snap";

const run = (r: ReturnType<typeof repo>, embedder: Embedder, extra: object = {}) =>
  indexSnapshot({ repositoryPath: r.directory, head: "HEAD", indexPath: r.index, snapshot: SNAPSHOT, embedder, ...extra });

describe("semantic index challenges: content selection", () => {
  it("handles renames, duplicate content, binary, empty, huge, CRLF and unicode files", async () => {
    const same = "export const sameContent = 'identical';\n";
    const r = repo({
      "a/one.ts": same, "b/two.ts": same,
      "bin.ts": Buffer.from([0x61, 0, 0x62, 0xff, 0xfe]),
      "empty.ts": "",
      "huge.ts": "export const x = 1;\n".repeat(20_000),
      "crlf.ts": "export const a = 1;\r\nexport const b = 2;\r\n",
      "uni.ts": "export const naive = '日本語 🚀 emoji';\n",
      "latin1.ts": Buffer.from("export const caf\xe9 = 1;\n", "latin1"),
    });
    const fake = words();
    const stats = await run(r, fake.embedder);
    const db = stored(r.index);
    expect(db.files).toContain("a/one.ts");
    expect(db.files).toContain("b/two.ts");
    expect(db.files).not.toContain("empty.ts");
    expect(db.files).not.toContain("huge.ts");
    expect(db.chunks.filter((chunk) => chunk.path === "bin.ts")).toEqual([]);
    expect(db.chunks.filter((chunk) => chunk.path === "latin1.ts")).toEqual([]);
    expect(db.chunks.find((chunk) => chunk.path === "uni.ts")?.content).toContain("日本語 🚀");
    expect(db.chunks.find((chunk) => chunk.path === "crlf.ts")?.content).toContain("a = 1");
    expect(stats.incomplete).toBe(false);

    r.git("mv", "a/one.ts", "a/renamed.ts");
    r.git("commit", "--quiet", "-m", "mv");
    fake.calls.length = 0;
    const again = await run(r, fake.embedder);
    // The content is unchanged, so its vectors move with the file instead of being embedded again (T11).
    expect(again).toMatchObject({ embedded: 0, removed: 1 });
    expect(fake.calls).toEqual([]);
    expect(stored(r.index).files).toContain("a/renamed.ts");
    expect(stored(r.index).files).not.toContain("a/one.ts");
    expect(stored(r.index).chunks.filter((chunk) => chunk.path === "a/renamed.ts")).toHaveLength(1);
  });

  it("never embeds secret-looking files or files under dot or secrets directories", async () => {
    const secret = "TOP_SECRET_VALUE_xyz";
    const r = repo({
      ".env": secret, ".env.json": `{"k":"${secret}"}`, "config/.env.yaml": `k: ${secret}`,
      "secrets/a.ts": secret, "config/secrets.yaml": `k: ${secret}`, "credentials.json": `{"k":"${secret}"}`,
      "service-account.json": `{"private_key":"${secret}"}`,
      "gcp/prod-service-account.json": `{"private_key":"${secret}"}`,
      "config/service_account_key.json": `{"private_key":"${secret}"}`,
      "id_rsa.md": secret, "deploy/server.key": secret, "cert.pem": secret, ".npmrc": secret, ".github/x.yml": secret,
      "node_modules/x/index.js": secret, "src/ok.ts": "export const ok = 1;\n",
    });
    const fake = words();
    await run(r, fake.embedder);
    expect(JSON.stringify(fake.calls)).not.toContain(secret);
    expect(stored(r.index).files).toEqual(["src/ok.ts"]);
  });

  it("treats service-account json files as secrets in both indexes", async () => {
    const secret = "serviceAccountPrivateKeyValue";
    // A service account key is a well-known credential filename, so it is filtered like credentials.json. A
    // TypeScript file of the same name is source, not a key.
    const r = repo({
      "service-account.json": `{"private_key":"${secret}"}`,
      "deploy/gcp-service-account.json": `{"private_key":"${secret}"}`,
      "infra/service_account.json": `{"private_key":"${secret}"}`,
      "src/service-account.ts": "export const token = 'not-a-key';\n",
    });
    expect(sourceAllowed("service-account.json")).toBe(false);
    expect(sourceAllowed("deploy/gcp-service-account.json")).toBe(false);
    expect(sourceAllowed("infra/service_account.json")).toBe(false);
    expect(sourceAllowed("infra/service-accounts.json")).toBe(false);
    expect(sourceAllowed("src/service-account.ts")).toBe(true);

    const fake = words();
    await run(r, fake.embedder);
    expect(JSON.stringify(fake.calls)).not.toContain(secret);
    expect(stored(r.index).files).toEqual(["src/service-account.ts"]);

    // The keyword (FTS5) index shares the same filter.
    const keyword = new SourceIndex(join(r.directory, "keywords.sqlite"), SNAPSHOT);
    try {
      const repository = new Repository(r.directory);
      await keyword.update(repository, await repository.tree("HEAD"));
      expect(keyword.search([secret], "")).toEqual([]);
      expect(keyword.search(["token"], "").map(({ path }) => path)).toEqual(["src/service-account.ts"]);
    } finally {
      keyword.close();
    }
  });

  it("stores odd paths verbatim", async () => {
    const r = repo({ "src/a%2f..%2fetc.ts": "export const a = 1;\n", "src/we ird\"name.ts": "export const b = 2;\n" });
    await run(r, words().embedder);
    expect(stored(r.index).files).toEqual(["src/a%2f..%2fetc.ts", "src/we ird\"name.ts"]);
  });

  it("chunks long lines within the character cap and does not split surrogate pairs", () => {
    const [chunk] = semanticChunks("a.ts", "a" + "🚀".repeat(3000));
    expect(chunk.content.length).toBeLessThanOrEqual(3000);
    // A lone surrogate serializes to an escape that some embedding servers reject.
    expect(/[\ud800-\udbff]$/.test(chunk.content)).toBe(false);
  });
});

describe("semantic index challenges: embedder misbehaviour", () => {
  it("rejects wrong counts, NaN, infinity, zero and mixed-dimension vectors without writing", async () => {
    const r = repo({ "a.ts": "export const a = 1;\n", "b.ts": "export const b = 2;\n" });
    const bad: Array<[string, (texts: string[]) => Float32Array[]]> = [
      ["short", (texts) => texts.slice(1).map(() => Float32Array.of(1, 0))],
      ["long", (texts) => [...texts, ...texts].map(() => Float32Array.of(1, 0))],
      ["nan", (texts) => texts.map(() => Float32Array.of(Number.NaN, 1))],
      ["inf", (texts) => texts.map(() => Float32Array.of(Number.POSITIVE_INFINITY, 1))],
      ["zero", (texts) => texts.map(() => Float32Array.of(0, 0))],
      ["mixed", (texts) => texts.map((_, index) => index ? Float32Array.of(1, 0, 0) : Float32Array.of(1, 0))],
    ];
    for (const [name, make] of bad) {
      rmSync(r.index, { force: true });
      const embedder: Embedder = { id: "bad:" + name, batchSize: 8, embed: async (texts) => make(texts) };
      await expect(run(r, embedder), name).rejects.toMatchObject({ code: "provider_response" });
      expect(stored(r.index).chunks, name).toEqual([]);
      expect(stored(r.index).files, name).toEqual([]);
    }
  });

  it("recovers when the model keeps its name but changes dimension", async () => {
    const r = repo({ "a.ts": "export const a = 1;\n" });
    await run(r, words(16, "ollama:same").embedder);
    r.commit({ "b.ts": "export const b = 2;\n" });
    const changed = words(8, "ollama:same");
    const outcome = await run(r, changed.embedder).then(() => "ok", (error) => String(error.code));
    const again = await run(r, changed.embedder).then(() => "ok", (error) => String(error.code));
    expect(outcome === "ok" || again === "ok", `stuck: ${outcome} / ${again}`).toBe(true);
    const hits = await searchSemantic(r.index, changed.embedder, "export const", 5, { snapshot: SNAPSHOT });
    expect(hits.length).toBeGreaterThan(0);
  });

  it("aborts mid-batch, keeps committed groups only and resumes cleanly", async () => {
    const files: Files = {};
    for (let index = 0; index < 60; index++) files[`src/f${index}.ts`] = `export const v${index} = ${index};\n`;
    const r = repo(files);
    const controller = new AbortController();
    const fake = words();
    let seen = 0;
    const embedder: Embedder = {
      ...fake.embedder,
      async embed(texts, purpose, signal) {
        if (++seen === 8) controller.abort();
        signal?.throwIfAborted();
        return fake.embedder.embed(texts, purpose, signal);
      },
    };
    await expect(run(r, embedder, { signal: controller.signal })).rejects.toThrow();
    const partial = stored(r.index);
    expect(new Set(partial.chunks.map((chunk) => chunk.path))).toEqual(new Set(partial.files));
    expect(partial.files.length).toBeGreaterThan(0);
    expect(partial.files.length).toBeLessThan(60);
    const resumed = await run(r, fake.embedder);
    expect(resumed.unchanged).toBe(partial.files.length);
    expect(stored(r.index).files).toHaveLength(60);
  });

  it("serializes concurrent updates of one index file without corruption or duplicates", async () => {
    const files: Files = {};
    for (let index = 0; index < 30; index++) files[`src/f${index}.ts`] = `export const v${index} = ${index};\n`;
    const r = repo(files);
    const results = await Promise.allSettled([run(r, words().embedder), run(r, words().embedder), run(r, words().embedder)]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    const db = stored(r.index);
    expect(db.files).toHaveLength(30);
    expect(db.chunks).toHaveLength(30);
    const check = new DatabaseSync(r.index);
    expect(check.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    check.close();
  });

  it("search ignores vectors of another dimension and returns nothing for blank queries", async () => {
    const r = repo({ "a.ts": "export const alpha = 1;\n" });
    const fake = words(16);
    await run(r, fake.embedder);
    expect(await searchSemantic(r.index, fake.embedder, "   ", 8, { snapshot: SNAPSHOT })).toEqual([]);
    expect(await searchSemantic(r.index, fake.embedder, "alpha", 0, { snapshot: SNAPSHOT })).toEqual([]);
    const narrow: Embedder = { ...fake.embedder, embed: async (texts) => texts.map(() => Float32Array.of(1, 0)) };
    expect(await searchSemantic(r.index, narrow, "alpha", 8, { snapshot: SNAPSHOT })).toEqual([]);
    const nan: Embedder = { ...fake.embedder, embed: async (texts) => texts.map(() => new Float32Array(16).fill(Number.NaN)) };
    await expect(searchSemantic(r.index, nan, "alpha", 8, { snapshot: SNAPSHOT })).rejects.toMatchObject({ code: "provider_response" });
  });
});

describe("embedding provider security", () => {
  const sentinel = "sk-SENTINEL-do-not-leak";

  it("sends the key only to the configured URL, with redirects refused, and never in the body", async () => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) => Response.json({ data: JSON.parse(String(init.body)).input.map((_: string, index: number) => ({ index, embedding: [1, 0] })) }));
    vi.stubGlobal("fetch", fetch);
    await createEmbedder({ kind: "openai", model: "m", apiKey: sentinel, baseUrl: "https://proxy.example/v1///" }).embed(["x"], "document");
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://proxy.example/v1/embeddings");
    expect(init.redirect).toBe("error");
    expect(String(init.body)).not.toContain(sentinel);
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer " + sentinel);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("omits the Ollama authorization header when the key is unset or blank", async () => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) => Response.json({ embeddings: JSON.parse(String(init.body)).input.map(() => [1]) }));
    vi.stubGlobal("fetch", fetch);
    for (const apiKey of [undefined, ""]) {
      await createEmbedder({ kind: "ollama", model: "m", apiKey }).embed(["x"], "query");
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const call of fetch.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(Object.keys(call[1].headers as object).map((key) => key.toLowerCase())).not.toContain("authorization");
    }
  });

  it("does not leak the key or response bodies in thrown errors or logs", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const failures = [
      () => { throw new TypeError(`connect failed with Bearer ${sentinel}`); },
      () => new Response(`echo ${sentinel}`, { status: 401 }),
      () => new Response(`echo ${sentinel}`, { status: 500 }),
      () => new Response(`not json ${sentinel}`, { status: 200 }),
      () => Response.json({ error: sentinel }),
    ];
    for (const failure of failures) {
      vi.stubGlobal("fetch", vi.fn(async () => failure()));
      const error = await createEmbedder({ kind: "openai", model: "m", apiKey: sentinel }).embed(["x"], "document").catch((caught) => caught);
      expect(JSON.stringify({ message: error.message, stack: error.stack, code: error.code, error })).not.toContain(sentinel);
    }
    expect(JSON.stringify(spies.map((spy) => spy.mock.calls))).not.toContain(sentinel);
  });

  it("keeps the key out of the index file", async () => {
    const r = repo({ "a.ts": "export const a = 1;\n" });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => Response.json({ data: JSON.parse(String(init.body)).input.map((_: string, index: number) => ({ index, embedding: [1, 0.5] })) })));
    await run(r, createEmbedder({ kind: "openai", model: "m", apiKey: sentinel }));
    expect(readFileSync(r.index).includes(Buffer.from(sentinel))).toBe(false);
  });

  it("maps a refused redirect to provider_unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("unexpected redirect"); }));
    await expect(createEmbedder({ kind: "ollama", model: "m" }).embed(["x"], "query")).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it("rethrows an abort instead of reporting provider_unavailable", async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("aborted", "AbortError"); }));
    await expect(createEmbedder({ kind: "ollama", model: "m" }).embed(["x"], "query", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects dimension-less, non-array and string embeddings from the provider", async () => {
    for (const payload of [{ embeddings: [[]] }, { embeddings: "x" }, { embeddings: [["1"]] }, {}, { data: [{ index: 0 }] }]) {
      vi.stubGlobal("fetch", vi.fn(async () => Response.json(payload)));
      for (const kind of ["ollama", "openai"] as const) {
        await expect(createEmbedder({ kind, model: "m", apiKey: "k" }).embed(["x"], "query"), JSON.stringify(payload)).rejects.toMatchObject({ code: "provider_response" });
      }
    }
  });
});
