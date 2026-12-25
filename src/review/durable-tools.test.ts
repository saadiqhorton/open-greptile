import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  changedDiffLines, evidenceFromTools, inventoryPage, snapshotReviewTools,
  type DiffLine, type InventoryEntry,
} from "./durable-tools.ts";
import { Repository, type BlobEntry, type Patch } from "./git.ts";

const directories: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** Patch whose changed lines are the given codes, numbered from 1 on the right side. */
function patchFixture(path: string, codes: string[], leftCodes: string[] = []): Patch {
  return {
    file: { path, basePath: path, status: "M" },
    text: "",
    right: new Map(codes.map((code, index) => [index + 1, code])),
    left: new Map(leftCodes.map((code, index) => [index + 1, code])),
  };
}

function changedFixture(path: string, codes: string[]) {
  return new Map<string, DiffLine[]>([[path, changedDiffLines(patchFixture(path, codes))]]);
}

/** Real git repository holding the given files at HEAD, plus the tree of that commit. */
function repositoryFixture(files: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), "durable-tools-"));
  directories.push(directory);
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args,
  ], { cwd: directory, encoding: "utf8" }).trim();
  git("init", "--quiet");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(directory, path, ".."), { recursive: true });
    writeFileSync(join(directory, path), text);
  }
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  return { directory, head: git("rev-parse", "HEAD") };
}

interface Tool {
  name: string;
  execute(input: unknown, signal?: AbortSignal): Promise<unknown>;
}

function toolNamed(tools: Tool[], name: string): Tool {
  const found = tools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
}

function reviewTools(directory: string, tree: Map<string, BlobEntry>, changed = new Map<string, DiffLine[]>()) {
  const handle = snapshotReviewTools({ inventory: [], changed, tree, repositoryPath: directory });
  closers.push(() => handle.close());
  return handle.tools;
}

interface Page {
  files: InventoryEntry[];
  nextOffset: number | null;
}

type DiffPage = { kind: string; path: string; start: number; end: number; lines: DiffLine[]; nextOffset: number | null };
type SourcePage = { kind: string; snippets: Array<{ path: string; start: number; content: string }> };

describe("evidenceFromTools", () => {
  it("marks a path complete after out-of-order and overlapping reads cover every changed line", () => {
    const changed = changedFixture("src/a.ts", ["alpha", "beta", "gamma", "delta"]);
    const evidence = evidenceFromTools([
      { kind: "diff", path: "src/a.ts", start: 2, end: 4 },
      { kind: "diff", path: "src/a.ts", start: 0, end: 2 },
      { kind: "diff", path: "src/a.ts", start: 1, end: 3 },
    ], changed);
    expect(evidence.complete.has("src/a.ts")).toBe(true);
    expect((evidence.shown.get("src/a.ts") ?? []).map((line) => line.code).sort())
      .toEqual(["alpha", "beta", "delta", "gamma"]);
  });

  it("keeps a partially read path out of complete and shows only the served lines", () => {
    const changed = changedFixture("src/a.ts", ["alpha", "beta", "gamma", "delta"]);
    const evidence = evidenceFromTools([{ kind: "diff", path: "src/a.ts", start: 0, end: 2 }], changed);
    expect(evidence.complete.has("src/a.ts")).toBe(false);
    expect((evidence.shown.get("src/a.ts") ?? []).map((line) => line.code)).toEqual(["alpha", "beta"]);
  });

  it("repeated reads of the same range do not count as full coverage", () => {
    const changed = changedFixture("src/a.ts", ["alpha", "beta", "gamma", "delta"]);
    const evidence = evidenceFromTools([
      { kind: "diff", path: "src/a.ts", start: 0, end: 2 },
      { kind: "diff", path: "src/a.ts", start: 0, end: 2 },
    ], changed);
    expect(evidence.complete.has("src/a.ts")).toBe(false);
    expect((evidence.shown.get("src/a.ts") ?? []).map((line) => line.code)).toEqual(["alpha", "beta"]);
  });

  it("ignores a range that runs past the changed line count", () => {
    const changed = changedFixture("src/a.ts", ["alpha", "beta", "gamma", "delta"]);
    const beyond = evidenceFromTools([{ kind: "diff", path: "src/a.ts", start: 0, end: 99 }], changed);
    expect(beyond.complete.has("src/a.ts")).toBe(false);
    expect(beyond.shown.get("src/a.ts")).toEqual([]);

    const mixed = evidenceFromTools([
      { kind: "diff", path: "src/a.ts", start: 0, end: 2 },
      { kind: "diff", path: "src/a.ts", start: 0, end: 99 },
    ], changed);
    expect(mixed.complete.has("src/a.ts")).toBe(false);
    expect((mixed.shown.get("src/a.ts") ?? []).map((line) => line.code)).toEqual(["alpha", "beta"]);
  });

  it("carries source snippets through and leaves unread paths empty", () => {
    const changed = new Map([
      ...changedFixture("src/a.ts", ["alpha"]),
      ...changedFixture("src/b.ts", ["beta"]),
    ]);
    const evidence = evidenceFromTools([
      { kind: "diff", path: "src/a.ts", start: 0, end: 1 },
      { kind: "source", snippets: [{ path: "src/b.ts", start: 7, content: "export const beta = 1;" }] },
    ], changed);
    expect([...evidence.complete]).toEqual(["src/a.ts"]);
    expect(evidence.shown.get("src/b.ts")).toEqual([]);
    expect(evidence.snippets).toEqual([{ path: "src/b.ts", start: 7, content: "export const beta = 1;" }]);
  });
});

describe("inventoryPage", () => {
  const changedEntries = (count: number): InventoryEntry[] => Array.from({ length: count }, (_, index) => ({
    path: `src/file-${String(index).padStart(3, "0")}.ts`, kind: "changed", status: "M", lines: index + 1,
  }));

  function follow(inventory: InventoryEntry[]) {
    const pages: Array<{ offset: number; page: Page }> = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = inventoryPage(inventory, offset);
      pages.push({ offset, page });
      offset = page.nextOffset;
      if (pages.length > inventory.length + 2) throw new Error("inventory paging did not terminate");
    }
    return pages;
  }

  it("serves at most 40 files per page and chains to every entry exactly once", () => {
    const inventory = changedEntries(45);
    const pages = follow(inventory);
    expect(pages).toHaveLength(2);
    expect(pages[0].page.files).toHaveLength(40);
    expect(pages[0].page.nextOffset).toBe(40);
    expect(pages[1].page.files).toHaveLength(5);
    expect(pages[1].page.nextOffset).toBeNull();
    expect(pages.flatMap(({ page }) => page.files)).toEqual(inventory);
  });

  it("ends with a null nextOffset exactly at the last entry", () => {
    expect(inventoryPage(changedEntries(40), 0).nextOffset).toBeNull();
    const over = inventoryPage(changedEntries(41), 0);
    expect(over.files).toHaveLength(40);
    expect(over.nextOffset).toBe(40);
    expect(inventoryPage(changedEntries(41), 40).files).toHaveLength(1);
  });

  it("keeps each page inside the serialized byte bound and still reaches every entry", () => {
    const inventory: InventoryEntry[] = Array.from({ length: 7 }, (_, index) => ({
      path: `src/${index}.ts`, kind: "excluded", reason: "r".repeat(3_000),
    }));
    const pages = follow(inventory);
    expect(pages[0].page.files).toHaveLength(2);
    expect(pages[0].page.nextOffset).toBe(2);
    for (const { page } of pages) {
      const bytes = page.files.reduce((total, file) => total + Buffer.byteLength(JSON.stringify(file)) + 1, 0);
      expect(bytes).toBeLessThanOrEqual(8_000);
    }
    expect(pages.flatMap(({ page }) => page.files)).toEqual(inventory);
  });

  it("returns an empty page past the end and advances one oversized entry", () => {
    expect(inventoryPage(changedEntries(3), 3)).toEqual({ files: [], nextOffset: null });
    const oversized: InventoryEntry[] = [
      { path: "src/huge.ts", kind: "excluded", reason: "r".repeat(9_000) },
      { path: "src/next.ts", kind: "changed", status: "M", lines: 1 },
    ];
    const page = inventoryPage(oversized, 0);
    expect(page.files).toEqual([oversized[0]]);
    expect(page.nextOffset).toBe(1);
    expect(inventoryPage(oversized, 1)).toEqual({ files: [oversized[1]], nextOffset: null });
  });
});

describe("read_diff", () => {
  const codes = Array.from({ length: 120 }, (_, index) => `const value${index} = "${"x".repeat(100)}";`);

  it("errors for an offset at or past the end and for an unknown path", async () => {
    const changed = changedFixture("src/large.ts", codes);
    const tools = reviewTools("/nonexistent-repository", new Map(), changed);
    const readDiff = toolNamed(tools, "read_diff");
    const lines = changed.get("src/large.ts") ?? [];
    for (const offset of [lines.length, lines.length + 5]) {
      expect(await readDiff.execute({ path: "src/large.ts", offset })).toEqual({
        error: "No changed source at that path and offset",
      });
    }
    expect(await readDiff.execute({ path: "src/absent.ts", offset: 0 })).toEqual({
      error: "No changed source at that path and offset",
    });
  });

  it("serves every changed line exactly once when following nextOffset from zero", async () => {
    const changed = changedFixture("src/large.ts", codes);
    const tools = reviewTools("/nonexistent-repository", new Map(), changed);
    const readDiff = toolNamed(tools, "read_diff");
    const pages: DiffPage[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await readDiff.execute({ path: "src/large.ts", offset }) as DiffPage;
      expect(page.kind).toBe("diff");
      expect(page.path).toBe("src/large.ts");
      expect(page.start).toBe(offset);
      pages.push(page);
      offset = page.nextOffset;
      if (pages.length > 20) throw new Error("read_diff paging did not terminate");
    }
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(page.end).toBe(page.start + page.lines.length);
      expect(page.lines.length).toBeGreaterThan(0);
      const bytes = page.lines.reduce((total, line) => total + Buffer.byteLength(JSON.stringify(line)) + 1, 0);
      expect(bytes).toBeLessThanOrEqual(8_000);
    }
    const served = pages.flatMap((page) => page.lines);
    expect(served).toEqual(changed.get("src/large.ts"));
  });

  it("rejects a malformed offset instead of serving from it", async () => {
    const changed = changedFixture("src/large.ts", codes);
    const readDiff = toolNamed(reviewTools("/nonexistent-repository", new Map(), changed), "read_diff");
    for (const input of [{ path: "src/large.ts", offset: -1 }, { path: "src/large.ts", offset: 1.5 }, { path: "" }]) {
      expect(await readDiff.execute(input)).toEqual({ error: "Invalid tool arguments" });
    }
  });
});

describe("read_source", () => {
  const longLines = Array.from({ length: 80 }, (_, index) =>
    `const line${index} = "${String(index).padStart(3, "0")}${"x".repeat(400)}";`);
  let fixture: { directory: string; head: string } | undefined;
  beforeEach(() => { fixture = undefined; });
  const repository = () => (fixture ??= repositoryFixture({
    "src/alpha.ts": "export function alphaWidgetRate() {\n  return 120;\n}\n",
    "src/beta.ts": "export function betaWidgetRate() {\n  return 240;\n}\n",
    "src/long.ts": `${longLines.join("\n")}\n`,
  }));

  async function readSourceTool() {
    const tree = await new Repository(repository().directory).tree(repository().head);
    return { tree, readSource: toolNamed(reviewTools(repository().directory, tree), "read_source") };
  }

  it("refuses a path that is not in the provided tree", async () => {
    const { tree, readSource } = await readSourceTool();
    const partial = new Map(tree);
    expect(partial.has("src/long.ts")).toBe(true);
    partial.delete("src/long.ts");
    const narrowed = toolNamed(reviewTools(repository().directory, partial), "read_source");
    const served = await readSource.execute({ path: "src/long.ts", start: 1, count: 2 }) as SourcePage;
    expect(served.kind).toBe("source");
    expect(served.snippets).toEqual([{ path: "src/long.ts", start: 1, content: longLines.slice(0, 2).join("\n") }]);
    expect(await narrowed.execute({ path: "src/long.ts", start: 1, count: 2 }))
      .toEqual({ error: "Source is unavailable for this path" });
    expect(await readSource.execute({ path: "src/absent.ts", start: 1, count: 2 }))
      .toEqual({ error: "Source is unavailable for this path" });
  });

  it("refuses a blob larger than the readable limit", async () => {
    const { tree } = await readSourceTool();
    const oversized = new Map(tree);
    oversized.set("src/big.ts", { path: "src/big.ts", oid: "0".repeat(40), size: 128 * 1024 + 1 });
    const readSource = toolNamed(reviewTools(repository().directory, oversized), "read_source");
    expect(await readSource.execute({ path: "src/big.ts", start: 1, count: 1 }))
      .toEqual({ error: "Source is unavailable for this path" });
  });

  it("serves the requested range and clamps the page to the output bound", async () => {
    const { readSource } = await readSourceTool();
    const small = await readSource.execute({ path: "src/alpha.ts", start: 2, count: 2 }) as SourcePage;
    expect(small.kind).toBe("source");
    expect(small.snippets).toEqual([{ path: "src/alpha.ts", start: 2, content: "  return 120;\n}" }]);

    const clamped = await readSource.execute({ path: "src/long.ts", start: 3, count: 80 }) as SourcePage;
    const [snippet] = clamped.snippets;
    expect(snippet.path).toBe("src/long.ts");
    expect(snippet.start).toBe(3);
    const served = snippet.content.split("\n");
    expect(served.length).toBeLessThan(80);
    expect(served).toEqual(longLines.slice(2, 2 + served.length));
    expect(Buffer.byteLength(JSON.stringify(snippet)) + 1).toBeLessThanOrEqual(8_000);
    expect(Buffer.byteLength(snippet.content)).toBeGreaterThan(7_000);
  });

  it("rejects invalid arguments instead of reading anything", async () => {
    const { readSource } = await readSourceTool();
    const invalid = [
      { path: "src/alpha.ts", start: 0, count: 1 },
      { path: "src/alpha.ts", start: -3, count: 1 },
      { path: "src/alpha.ts", start: 1, count: 0 },
      { path: "src/alpha.ts", start: 1, count: 81 },
      { path: "", start: 1, count: 1 },
      { path: "src/alpha.ts", start: 1, count: 1, extra: true },
    ];
    for (const input of invalid) {
      expect(await readSource.execute(input)).toEqual({ error: "Invalid tool arguments" });
    }
  });
});

describe("search_source", () => {
  let fixture: { directory: string; head: string } | undefined;
  beforeEach(() => { fixture = undefined; });
  const repository = () => (fixture ??= repositoryFixture({
    "src/alpha.ts": "export function alphaWidgetRate() {\n  return 120;\n}\n",
    "src/beta.ts": "export function betaWidgetRate() {\n  return 240;\n}\n",
  }));

  it("returns only snippets whose path is in the provided tree", async () => {
    const tree = await new Repository(repository().directory).tree(repository().head);
    const partial = new Map(tree);
    partial.delete("src/beta.ts");
    const search = toolNamed(reviewTools(repository().directory, partial), "search_source");
    const result = await search.execute({ query: "How is alphaWidgetRate or betaWidgetRate computed?" }) as SourcePage;
    expect(result.kind).toBe("source");
    expect(result.snippets.length).toBeGreaterThan(0);
    for (const snippet of result.snippets) {
      expect(partial.has(snippet.path)).toBe(true);
      expect(snippet.path).not.toBe("src/beta.ts");
    }
    expect(result.snippets.some((snippet) => snippet.content.includes("alphaWidgetRate"))).toBe(true);
  });

  it("returns no snippets when the query has no searchable terms", async () => {
    const tree = await new Repository(repository().directory).tree(repository().head);
    const search = toolNamed(reviewTools(repository().directory, tree), "search_source");
    expect(await search.execute({ query: "the and of" })).toEqual({ kind: "source", snippets: [] });
  });
});
