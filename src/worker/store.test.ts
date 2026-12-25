import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as StoreModule from "./store.ts";
import type { StoredReview } from "./types.ts";

// store.ts reads `dataDir` from the worker config at import time, so each test
// gets its own directory and a freshly evaluated module graph. A static import
// cannot work here: it would freeze the first test's DATA_DIR for the whole file.
const state = { dataDir: "", previousDataDir: process.env.DATA_DIR };
let store: typeof StoreModule;

beforeEach(async () => {
  state.dataDir = mkdtempSync(join(tmpdir(), "worker-store-"));
  process.env.DATA_DIR = state.dataDir;
  vi.resetModules();
  store = await import("./store.ts");
});

afterEach(() => {
  if (state.previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = state.previousDataDir;
  rmSync(state.dataDir, { recursive: true, force: true });
});

function review(overrides: Partial<StoredReview> = {}): StoredReview {
  return {
    summary: "A charge can be retried.",
    verdict: "findings",
    confidence: 2,
    findings: [
      { path: "src/a.ts", line: 1, side: "RIGHT", severity: "P1", title: "Retry is unsafe", body: "b" },
    ],
    outsideDiff: [],
    filesReviewed: 1,
    ...overrides,
  };
}

describe("durable preview flag", () => {
  it("round-trips a preview review with its summary and findings", () => {
    const key = "acme/app/7:abc123";
    const stored = review({
      durablePreview: true,
      findings: [
        { path: "src/charge.ts", line: 42, side: "RIGHT", severity: "P0", title: "Retry double-charges", body: "b" },
        { path: "src/b.ts", line: 7, side: "LEFT", severity: "P2", title: "Naming", body: "b" },
      ],
    });

    store.saveReview(key, stored);
    const loaded = store.loadReview(key);

    expect(loaded?.durablePreview).toBe(true);
    expect(loaded?.summary).toBe(stored.summary);
    expect(loaded?.findings).toEqual(stored.findings);
    expect(store.isDurablePreview(key)).toBe(true);
  });

  it("loads a review saved without the flag as an ordinary review", () => {
    const key = "acme/app/8:def456";
    const stored = review();

    store.saveReview(key, stored);
    const loaded = store.loadReview(key);

    expect(loaded).toBeDefined();
    expect(loaded?.durablePreview).toBeUndefined();
    expect(loaded?.summary).toBe(stored.summary);
    expect(store.isDurablePreview(key)).toBe(false);
  });

  it("reports no preview for an id that was never stored", () => {
    expect(store.loadReview("acme/app/9:missing")).toBeUndefined();
    expect(() => store.isDurablePreview("acme/app/9:missing")).not.toThrow();
    expect(store.isDurablePreview("acme/app/9:missing")).toBe(false);
  });

  it("follows the newest review when the same key is saved again", () => {
    const key = "acme/app/10:ghi789";

    store.saveReview(key, review({ durablePreview: true, summary: "first pass" }));
    expect(store.isDurablePreview(key)).toBe(true);

    store.saveReview(key, review({ summary: "second pass" }));
    const loaded = store.loadReview(key);

    expect(loaded?.summary).toBe("second pass");
    expect(loaded?.durablePreview).toBeUndefined();
    expect(store.isDurablePreview(key)).toBe(false);
  });
});

describe("stored review migration (P1-05)", () => {
  const legacyReview = {
    summary: "A charge can be retried.",
    verdict: "findings",
    confidence: 2,
    findings: [
      { path: "src/a.ts", line: 1, side: "RIGHT", severity: "critical", title: "P0 finding", body: "b" },
      { path: "src/b.ts", line: 2, side: "RIGHT", severity: "high", title: "P1 finding", body: "b" },
      { path: "src/c.ts", line: 3, side: "RIGHT", severity: "medium", title: "P2 finding", body: "b" },
      { path: "src/d.ts", line: 4, side: "RIGHT", severity: "low", title: "Low finding", body: "b" },
    ],
    outsideDiff: [{ path: "src/e.ts", line: 5, severity: "high", title: "Outside", body: "b" }],
    filesReviewed: 4,
  };

  it("maps a review stored before P1-05 when it is loaded", () => {
    // The store creates its tables on first use; a direct sqlite insert needs them.
    store.initializeStore();
    const db = new DatabaseSync(join(state.dataDir, "worker.sqlite"));
    db.prepare("INSERT OR REPLACE INTO reviews VALUES (?, ?)").run("legacy-review", JSON.stringify(legacyReview));
    db.close();

    const loaded = store.loadReview("legacy-review");
    expect(loaded?.findings.map(({ severity }) => severity)).toEqual(["P0", "P1", "P2", "P2"]);
    expect(loaded?.outsideDiff[0].severity).toBe("P1");
    expect(loaded?.summary).toBe(legacyReview.summary);
  });

  it("stores badge facts by pull request, not by the coordinator history window", () => {
    store.saveBadge("acme", "app", 7, { verdict: "findings", findings: 2, highest: "P1" });
    expect(store.loadBadge("ACME", "App", 7)).toEqual({ verdict: "findings", findings: 2, highest: "P1" });
    expect(store.loadBadge("acme", "app", 8)).toBeUndefined();
  });

  it("saves failure reasons when an existing database has an additional nullable column", () => {
    store.initializeStore();
    const db = new DatabaseSync(join(state.dataDir, "worker.sqlite"));
    db.exec("ALTER TABLE failure_reasons ADD COLUMN repo TEXT");
    db.close();

    store.saveFailureReason("legacy-job", "provider request timed out");
    expect(store.loadFailureReason("legacy-job")).toBe("provider request timed out");
  });

  it("saves reviews and filter reasons when a database shared with another worker version has extra columns", () => {
    // The live database had reviews (id, result, repo, saved_at) and filter_reasons (id, reason, repo),
    // and positional inserts failed every review at save: "table reviews has 4 columns but 2 values were supplied".
    store.initializeStore();
    const db = new DatabaseSync(join(state.dataDir, "worker.sqlite"));
    db.exec("ALTER TABLE reviews ADD COLUMN repo TEXT; ALTER TABLE reviews ADD COLUMN saved_at INTEGER; ALTER TABLE filter_reasons ADD COLUMN repo TEXT");
    db.close();

    store.saveReview("shared-review", review());
    expect(store.loadReview("shared-review")?.summary).toBe(review().summary);
    store.saveFilterReason("shared-job", "draft pull request");
    expect(store.loadFilterReason("shared-job")).toBe("draft pull request");
  });
});
