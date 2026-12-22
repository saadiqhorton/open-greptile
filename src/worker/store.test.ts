import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// store.ts opens its database from the worker config at import time.
const state = vi.hoisted(() => ({ dataDir: "" }));
vi.mock("./config.ts", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  state.dataDir = mkdtempSync(joinPath(tmpdir(), "store-migration-"));
  return { dataDir: state.dataDir };
});

const { initializeStore, loadBadge, loadFailureReason, loadFilterReason, loadReview, saveBadge, saveFailureReason, saveFilterReason, saveReview } = await import("./store.ts");
const { DatabaseSync } = await import("node:sqlite");

afterAll(async () => {
  const { rmSync } = await import("node:fs");
  rmSync(state.dataDir, { recursive: true, force: true });
});

const stored = {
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

describe("stored review migration (P1-05)", () => {
  // The store creates its tables on first use; a direct sqlite insert needs them.
  beforeAll(() => initializeStore());

  it("maps a review stored before P1-05 when it is loaded", () => {
    const db = new DatabaseSync(join(state.dataDir, "worker.sqlite"));
    db.prepare("INSERT OR REPLACE INTO reviews VALUES (?, ?)").run("legacy-review", JSON.stringify(stored));
    db.close();

    const loaded = loadReview("legacy-review");
    expect(loaded?.findings.map(({ severity }) => severity)).toEqual(["P0", "P1", "P2", "P2"]);
    expect(loaded?.outsideDiff[0].severity).toBe("P1");
    expect(loaded?.summary).toBe(stored.summary);
  });

  it("stores badge facts by pull request, not by the coordinator history window", () => {
    saveBadge("acme", "app", 7, { verdict: "findings", findings: 2, highest: "P1" });
    expect(loadBadge("ACME", "App", 7)).toEqual({ verdict: "findings", findings: 2, highest: "P1" });
    expect(loadBadge("acme", "app", 8)).toBeUndefined();
  });

  it("saves failure reasons when an existing database has an additional nullable column", () => {
    const db = new DatabaseSync(join(state.dataDir, "worker.sqlite"));
    db.exec("ALTER TABLE failure_reasons ADD COLUMN repo TEXT");
    db.close();

    saveFailureReason("legacy-job", "provider request timed out");
    expect(loadFailureReason("legacy-job")).toBe("provider request timed out");
  });

  it("saves reviews and filter reasons when a database shared with another worker version has extra columns", () => {
    // The live database had reviews (id, result, repo, saved_at) and filter_reasons (id, reason, repo),
    // and positional inserts failed every review at save: "table reviews has 4 columns but 2 values were supplied".
    const db = new DatabaseSync(join(state.dataDir, "worker.sqlite"));
    db.exec("ALTER TABLE reviews ADD COLUMN repo TEXT; ALTER TABLE reviews ADD COLUMN saved_at INTEGER; ALTER TABLE filter_reasons ADD COLUMN repo TEXT");
    db.close();

    saveReview("shared-review", stored as never);
    expect(loadReview("shared-review")?.summary).toBe(stored.summary);
    saveFilterReason("shared-job", "draft pull request");
    expect(loadFilterReason("shared-job")).toBe("draft pull request");
  });
});
