import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { retrieveContext, searchTerms, snapshotKey, SourceIndex, type ContextSnippet, type SemanticSearch } from "./context.ts";
import { Repository } from "./git.ts";
import { answerPullRequestQuestion, runReview } from "./index.ts";
import { indexSnapshot, searchSemantic, type Embedder } from "./semantic.ts";

const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

// The related file shares no keyword with the diff or the chat question.
const LEDGER = "// reconcile journal balances at month end\nconst settleMonthlyBooks = (entries) => entries.length;\n";

/**
 * Fake embedder with a tiny "meaning": money-related words map to one
 * direction, everything else to another. Texts with no word in common end up
 * close when both are about money.
 */
const conceptEmbedder: Embedder = {
  id: "fake:concepts",
  batchSize: 8,
  async embed(texts) {
    return texts.map((text) => /rate|cents|pricing|books|journal|ledger|balance/i.test(text)
      ? Float32Array.from([1, 0.05])
      : Float32Array.from([0.05, 1]));
  },
};

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "retrieval-test-"));
  directories.push(directory);
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args,
  ], { cwd: directory, encoding: "utf8" }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(join(directory, path, ".."), { recursive: true });
    writeFileSync(join(directory, path), text);
  };
  git("init", "--quiet");
  write("lib/rates.ts", "export function calculateFinalRate() {\n  return 120;\n}\n");
  write("billing.ts", "import {calculateFinalRate} from './lib/rates';\nconst cents = calculateFinalRate();\n");
  write("accounting/ledger.ts", LEDGER);
  write("docs/setup.md", "Install dependencies and start the server.\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "baseline");
  const base = git("rev-parse", "HEAD");
  write("lib/rates.ts", "export function calculateFinalRate() {\n  return '120';\n}\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "change output type");
  return { repositoryPath: directory, base, head: git("rev-parse", "HEAD") };
}

async function semanticFor(changes: { repositoryPath: string; head: string; base?: string }) {
  const indexPath = join(changes.repositoryPath, "semantic.sqlite");
  const snapshot = snapshotKey(changes.head, changes.base);
  await indexSnapshot({ ...changes, indexPath, snapshot, embedder: conceptEmbedder });
  const queries: string[] = [];
  const search: SemanticSearch = (query, k, options) => {
    queries.push(query);
    return searchSemantic(indexPath, conceptEmbedder, query, k, { ...options, snapshot });
  };
  return { search, queries };
}

async function model(response: object) {
  const inputs: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, result) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    inputs.push(JSON.parse(JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content));
    result.setHeader("content-type", "application/json");
    result.end(JSON.stringify({ message: { content: JSON.stringify(response) } }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("bad server address");
  return { provider: { kind: "ollama" as const, model: "fixture", baseUrl: "http://127.0.0.1:" + address.port }, inputs };
}

const emptyReview = { summary: "Rate type changed.", verdict: "clean" as const, confidence: 4, findings: [], outsideDiff: [] };
const paths = (snippets: unknown) => (snippets as ContextSnippet[] | undefined ?? []).map((snippet) => snippet.path);

describe("hybrid retrieval", () => {
  it("adds a semantically related file that shares no keyword with the diff, which FTS alone misses", async () => {
    const changes = fixture();
    const semantic = await semanticFor(changes);
    const keywordOnly = await model({ summary: "ok", findings: [], diagram: null, draftTests: null });
    await runReview({ ...changes, provider: keywordOnly.provider, indexPath: join(changes.repositoryPath, "fts-a.sqlite") });
    expect(paths(keywordOnly.inputs[0].context)).toEqual(["billing.ts"]);

    const hybrid = await model({ summary: "ok", findings: [], diagram: null, draftTests: null });
    await runReview({
      ...changes, provider: hybrid.provider, semantic: semantic.search,
      indexPath: join(changes.repositoryPath, "fts-b.sqlite"),
    });
    const context = hybrid.inputs[0].context as ContextSnippet[];
    expect(paths(context)).toContain("accounting/ledger.ts");
    expect(context.find((snippet) => snippet.path === "accounting/ledger.ts")?.content).toBe(LEDGER);
    // The keyword hit keeps its place, the changed file is not repeated and billing.ts appears once.
    expect(paths(context)[0]).toBe("billing.ts");
    expect(paths(context)).not.toContain("lib/rates.ts");
    expect(paths(context).filter((path) => path === "billing.ts")).toHaveLength(1);
    // The review query is built from the diff and its changed symbols.
    expect(semantic.queries[0]).toContain("lib/rates.ts");
    expect(semantic.queries[0]).toContain("calculateFinalRate");
  });

  it("gives PR chat and the code tour the same hybrid source context", async () => {
    const changes = fixture();
    const semantic = await semanticFor(changes);
    const question = "What else depends on pricing?";

    const keywordOnly = await model({ answer: "ok" });
    await answerPullRequestQuestion({ ...changes, provider: keywordOnly.provider, review: emptyReview, question });
    expect(paths(keywordOnly.inputs[0].sourceContext)).not.toContain("accounting/ledger.ts");

    const chat = await model({ answer: "ok" });
    await answerPullRequestQuestion({ ...changes, provider: chat.provider, review: emptyReview, question, semantic: semantic.search });
    expect(paths(chat.inputs[0].sourceContext)).toContain("accounting/ledger.ts");
    expect(paths(chat.inputs[0].sourceContext)).not.toContain("lib/rates.ts");
    expect(semantic.queries.at(-1)).toBe(question);

    const tour = await model({ answer: "tour" });
    await answerPullRequestQuestion({
      ...changes, provider: tour.provider, review: emptyReview, question: "Write a tour.", semantic: semantic.search, searchFrom: "diff",
    });
    expect(paths(tour.inputs[0].sourceContext)).toEqual(expect.arrayContaining(["billing.ts", "accounting/ledger.ts"]));
    expect(semantic.queries.at(-1)).toContain("calculateFinalRate");
  });
});

describe("retrieveContext", () => {
  async function keywordIndex() {
    const changes = fixture();
    const repository = new Repository(changes.repositoryPath);
    const head = await repository.resolve(changes.head);
    const patch = (await Promise.all((await repository.changes(await repository.resolve(changes.base), head))
      .map(async (change) => repository.patch(changes.base, head, change))))[0];
    const index = new SourceIndex();
    await index.update(repository, await repository.tree(head));
    return { index, patch };
  }

  it("returns exactly the previous keyword-only context when no semantic search is given", async () => {
    const { index, patch } = await keywordIndex();
    try {
      const searches = [
        { terms: searchTerms(patch), exclude: patch.file.path },
        { terms: ["calculateFinalRate", "settleMonthlyBooks", "Install"], exclude: "" },
      ];
      // The pre-T05 assembly: dedupe by (path, start), then keep what fits in the character budget.
      const legacy = (maxChars: number) => {
        const contexts = new Map<string, ContextSnippet>();
        for (const { terms, exclude } of searches) {
          for (const match of index.search(terms, exclude)) contexts.set(JSON.stringify([match.path, match.start]), match);
        }
        let chars = 0;
        return [...contexts.values()].filter((snippet) => {
          if (chars + snippet.content.length > maxChars) return false;
          chars += snippet.content.length;
          return true;
        });
      };
      for (const maxChars of [12000, 90, 60]) {
        const current = await retrieveContext({ index, keyword: searches, perSearch: 4, maxSnippets: 8, maxChars });
        expect(current).toEqual(legacy(maxChars));
      }
      expect(legacy(12000).length).toBeGreaterThan(1);
    } finally {
      index.close();
    }
  });

  it("falls back to keyword hits with a warning when semantic search fails, and rethrows an abort", async () => {
    const { index, patch } = await keywordIndex();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const request = { index, keyword: [{ terms: searchTerms(patch), exclude: patch.file.path }], maxSnippets: 4, maxChars: 12000 };
      const expected = await retrieveContext(request);
      const failing: SemanticSearch = async () => {
        throw Object.assign(new Error("private source text"), { code: "provider_unavailable" });
      };
      await expect(retrieveContext({ ...request, semantic: { search: failing, query: "rates" } })).resolves.toEqual(expected);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("provider_unavailable"));
      expect(JSON.stringify(warn.mock.calls)).not.toContain("private source text");

      const controller = new AbortController();
      controller.abort();
      await expect(retrieveContext({ ...request, signal: controller.signal, semantic: { search: failing, query: "rates" } }))
        .rejects.toThrow();
    } finally {
      index.close();
    }
  });

  it("dedupes overlapping hits, drops changed and secret paths and stays within the budget", async () => {
    const { index, patch } = await keywordIndex();
    try {
      const hits: ContextSnippet[] = [
        { path: "lib/rates.ts", start: 1, content: "changed file" },
        { path: ".env", start: 1, content: "PRIVATE=1" },
        { path: "billing.ts", start: 2, content: "const cents = calculateFinalRate();" },
        { path: "accounting/ledger.ts", start: 1, content: LEDGER },
        { path: "accounting/ledger.ts", start: 2, content: "const settleMonthlyBooks = (entries) => entries.length;" },
        { path: "docs/setup.md", start: 1, content: "x".repeat(500) },
      ];
      const search: SemanticSearch = async () => hits;
      const result = await retrieveContext({
        index, keyword: [{ terms: searchTerms(patch), exclude: patch.file.path }],
        semantic: { search, query: "rates" }, changedPaths: ["lib/rates.ts"],
        maxSnippets: 4, maxChars: 300,
      });
      expect(result.map(({ path, start }) => [path, start])).toEqual([["billing.ts", 1], ["accounting/ledger.ts", 1]]);
      expect(result[0].content).toContain("import {calculateFinalRate}");
      expect(result.reduce((sum, snippet) => sum + snippet.content.length, 0)).toBeLessThanOrEqual(300);

      const capped = await retrieveContext({
        index, keyword: [{ terms: searchTerms(patch), exclude: patch.file.path }],
        semantic: { search, query: "rates" }, changedPaths: ["lib/rates.ts"], maxSnippets: 1, maxChars: 12000,
      });
      expect(capped.map(({ path }) => path)).toEqual(["billing.ts"]);
    } finally {
      index.close();
    }
  });
});
