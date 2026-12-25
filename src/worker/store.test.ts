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

describe("finding states (T01)", () => {
  const finding = {
    url: "https://github.com/acme/app/pull/7#discussion_r1",
    path: "src/charge.ts",
    title: "Retry double-charges",
    severity: "P0",
    resolved: false,
    lineChanged: false,
  };

  it("round-trips a state and upserts by url", () => {
    store.saveFindingStates("Acme/App", [{ ...finding, state: "open" }, { ...finding, state: "open" }]);
    expect(store.listFindingStates("acme/app")).toEqual([
      expect.objectContaining({ url: finding.url, state: "open", resolved: false, lineChanged: false, severity: "P0" }),
    ]);

    store.saveFindingStates("acme/app", [{ ...finding, state: "addressed", resolved: true }]);
    const rows = store.listFindingStates("acme/app");

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "addressed", resolved: true });
    expect(rows[0].observedAt).toBeGreaterThan(0);
  });

  it("keeps repos apart and returns an empty list for an unknown repo", () => {
    store.saveFindingStates("acme/app", [{ ...finding, state: "dismissed" }]);

    expect(store.listFindingStates("acme/other")).toEqual([]);
    expect(store.listFindingStates("acme/app")[0]).toMatchObject({ state: "dismissed" });
  });
});

describe("learned preferences (T03)", () => {
  it("round-trips preferences and deletes one by key", () => {
    store.savePreferences("acme/app", [
      { key: "area:src", statement: "Keep reviewing src changes closely", evidence: 3 },
      { key: "type:style", statement: "Raise fewer style comments", evidence: 2 },
    ]);

    expect(store.listPreferences("acme/app").map(({ key, evidence }) => [key, evidence]))
      .toEqual([["area:src", 3], ["type:style", 2]]);

    store.deletePreference("acme/app", "area:src");
    expect(store.listPreferences("acme/app")).toEqual([
      expect.objectContaining({ key: "type:style", statement: "Raise fewer style comments", evidence: 2 }),
    ]);
    expect(store.listPreferences("acme/app")[0].updatedAt).toBeGreaterThan(0);
  });

  it("upserts an existing key instead of duplicating it", () => {
    store.savePreferences("acme/app", [{ key: "area:src", statement: "first", evidence: 1 }]);
    store.savePreferences("acme/app", [{ key: "area:src", statement: "second", evidence: 4 }]);

    expect(store.listPreferences("acme/app")).toEqual([expect.objectContaining({ key: "area:src", statement: "second", evidence: 4 })]);
  });

  it("persists the manual flag a maintainer's edit carries", () => {
    store.savePreferences("acme/app", [{ key: "area:src", statement: "Prefer small focused helpers", evidence: 3, manual: true }]);
    store.savePreferences("acme/app", [{ key: "type:style", statement: "Raise fewer style comments", evidence: 1 }]);

    expect(store.listPreferences("acme/app").map(({ key, statement, manual }) => [key, statement, manual])).toEqual([
      ["area:src", "Prefer small focused helpers", true],
      ["type:style", "Raise fewer style comments", false],
    ]);
  });

  it("remembers a manual deletion and forgets it once the key is saved again", () => {
    store.savePreferences("acme/app", [{ key: "area:src", statement: "Keep reviewing src changes closely", evidence: 2, manual: true }]);
    expect(store.isPreferenceKeyManual("acme/app", "area:src")).toBe(false);

    store.deletePreference("acme/app", "area:src");
    expect(store.listPreferences("acme/app")).toEqual([]);
    expect(store.isPreferenceKeyManual("Acme/App", "area:src")).toBe(true);

    store.savePreferences("acme/app", [{ key: "area:src", statement: "Keep reviewing src changes closely", evidence: 2, manual: true }]);
    expect(store.isPreferenceKeyManual("acme/app", "area:src")).toBe(false);
  });

  it("does not leave a tombstone for a derived row the review drops", () => {
    // Only a maintainer's own statement is worth remembering a deletion for; a
    // derived one is expected to come back when the evidence does.
    store.savePreferences("acme/app", [{ key: "area:src", statement: "Keep reviewing src changes closely", evidence: 2 }]);
    store.deletePreference("acme/app", "area:src");

    expect(store.isPreferenceKeyManual("acme/app", "area:src")).toBe(false);
  });

  it("deletes this pull request's pending finding states only", () => {
    const state = (url: string) => ({
      url, path: "src/charge.ts", title: "Bad total", resolved: false, lineChanged: false, state: "open" as const,
    });
    const own = "pending:acme/app#7:src/charge.ts:bad total";
    store.saveFindingStates("acme/app", [
      state(own),
      state("pending:acme/app#8:src/charge.ts:bad total"),
      state("pending:acme/other#7:src/charge.ts:bad total"),
      state("https://github.com/acme/app/pull/7#discussion_r1"),
    ]);

    expect(store.deleteFindingStatesByPrefix("Acme/App", "pending:acme/app#7:")).toBe(1);
    expect(store.listFindingStates("acme/app").map(({ url }) => url).sort()).toEqual([
      "https://github.com/acme/app/pull/7#discussion_r1",
      "pending:acme/app#8:src/charge.ts:bad total",
      "pending:acme/other#7:src/charge.ts:bad total",
    ]);
    // A second sweep finds nothing left to remove.
    expect(store.deleteFindingStatesByPrefix("acme/app", "pending:acme/app#7:")).toBe(0);
  });

  it("leaves one row per finding after a posted finding gets its real URL", () => {
    // What a review writes when GitHub has not handed back the discussion URL yet.
    store.saveFindingStates("acme/app", [{
      url: "pending:acme/app#7:src/charge.ts:bad total",
      path: "src/charge.ts", title: "Bad total", severity: "P1",
      resolved: false, lineChanged: false, state: "open",
    }]);

    // The next review reads the thread, so the real URL is known: the placeholder
    // goes before the reconciled row is written.
    expect(store.deleteFindingStatesByPrefix("acme/app", "pending:acme/app#7:")).toBe(1);
    store.saveFindingStates("acme/app", [{
      url: "https://github.com/acme/app/pull/7#discussion_r1",
      path: "src/charge.ts", title: "Bad total", severity: "P1",
      resolved: true, lineChanged: false, state: "addressed",
    }]);

    expect(store.listFindingStates("acme/app")).toEqual([
      expect.objectContaining({
        url: "https://github.com/acme/app/pull/7#discussion_r1", path: "src/charge.ts", title: "Bad total", state: "addressed",
      }),
    ]);
  });

  it("treats LIKE wildcards in the prefix as literal characters", () => {
    // A repository name may hold `_`, which LIKE would read as "any character",
    // so a prefix has to be escaped before it selects rows.
    const state = (url: string) => ({
      url, path: "src/charge.ts", title: "Bad total", resolved: false, lineChanged: false, state: "open" as const,
    });
    store.saveFindingStates("acme/my_app", [state("pending:acme/my_app#7:src/a.ts:bad")]);
    store.saveFindingStates("acme/myXapp", [state("pending:acme/myXapp#7:src/a.ts:bad")]);

    expect(store.deleteFindingStatesByPrefix("acme/my_app", "pending:acme/my_app#7:")).toBe(1);
    expect(store.listFindingStates("acme/my_app")).toEqual([]);
    expect(store.listFindingStates("acme/myXapp")).toHaveLength(1);
  });
});

describe("preferences created before the manual flag", () => {
  it("adds the column and keeps the rows", () => {
    // The shape before this ticket: a preferences table without `manual`, and a
    // preferences_deleted table that did not exist yet.
    const path = join(state.dataDir, "worker.sqlite");
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE preferences (
        repo TEXT NOT NULL, key TEXT NOT NULL, statement TEXT NOT NULL, evidence INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, PRIMARY KEY (repo, key)
      );
    `);
    legacy.prepare("INSERT INTO preferences VALUES (?, ?, ?, ?, ?)")
      .run("acme/app", "area:src", "Keep reviewing src changes closely", 3, 1_000);
    legacy.close();

    store.initializeStore();

    expect(store.listPreferences("acme/app")).toEqual([
      { key: "area:src", statement: "Keep reviewing src changes closely", evidence: 3, manual: false, updatedAt: 1_000 },
    ]);
    // The added column has a default, so a review can write a derived row.
    store.savePreferences("acme/app", [{ key: "type:style", statement: "Raise fewer style comments", evidence: 1 }]);
    expect(store.listPreferences("acme/app").map(({ key, manual }) => [key, manual]))
      .toEqual([["area:src", false], ["type:style", false]]);

    const reopened = new DatabaseSync(path);
    const columns = reopened.prepare("PRAGMA table_info(preferences)").all().map((row) => String(row.name));
    reopened.close();
    expect(columns).toContain("manual");
  });
});

describe("retention (T25)", () => {
  it("purges only reviews saved before the cutoff and reports the count", () => {
    const old = review({ summary: "old" });
    const recent = review({ summary: "recent" });
    store.saveReview("acme/app/7:1", old);
    store.saveReview("acme/app/7:2", recent);
    store.recordReviewSavedAt("acme/app/7:1");
    store.recordReviewSavedAt("acme/app/7:2");

    // Age one review by rewriting the timestamp the retention sweep reads.
    const db = new DatabaseSync(join(state.dataDir, "worker.sqlite"));
    db.prepare("UPDATE review_times SET saved_at = ? WHERE id = ?").run(1_000, "acme/app/7:1");
    db.close();

    expect(store.purgeReviewsBefore(2_000)).toBe(1);
    expect(store.loadReview("acme/app/7:1")).toBeUndefined();
    expect(store.loadReview("acme/app/7:2")?.summary).toBe("recent");
    expect(store.purgeReviewsBefore(2_000)).toBe(0);
  });

  it("deletes only the named repo's data and reports per-table counts", () => {
    store.saveReview("acme/app/7:1", review());
    store.saveReview("acme/other/7:1", review());
    store.saveTimings("acme/app/7:1", { owner: "acme", repo: "app", number: 7, head: "h" }, { total: 1000 });
    store.saveTimings("acme/other/7:1", { owner: "acme", repo: "other", number: 7, head: "h" }, { total: 1000 });
    store.recordReviewSavedAt("acme/app/7:1");
    store.recordReviewSavedAt("acme/other/7:1");
    store.saveFindingStates("acme/app", [{ url: "u1", path: "src/a.ts", title: "t", resolved: false, lineChanged: false, state: "open" }]);
    store.saveFindingStates("acme/other", [{ url: "u2", path: "src/a.ts", title: "t", resolved: false, lineChanged: false, state: "open" }]);
    store.savePreferences("acme/app", [{ key: "area:src", statement: "s", evidence: 1 }]);
    store.savePreferences("acme/other", [{ key: "area:src", statement: "s", evidence: 1 }]);
    store.reviewFeedback("acme", "app", [{ url: "u1", title: "t", path: "src/a.ts", up: 1, down: 0 }]);
    store.reviewFeedback("acme", "other", [{ url: "u2", title: "t", path: "src/a.ts", up: 1, down: 0 }]);
    store.setKnowledge("acme", "app", "notes");
    store.setKnowledge("acme", "other", "notes");
    store.saveOverview("acme", "app", "overview");
    store.saveOverview("acme", "other", "overview");
    store.saveSettings({ owner: "acme", repo: "app", mode: "automatic" });

    expect(store.deleteRepositoryData("Acme/App")).toEqual({
      reviews: 1, states: 1, preferences: 1, feedback: 1, knowledge: 1, overviews: 1,
    });
    expect(store.loadReview("acme/app/7:1")).toBeUndefined();
    expect(store.loadReview("acme/other/7:1")).toBeDefined();
    expect(store.listFindingStates("acme/other")).toHaveLength(1);
    expect(store.getKnowledge("acme", "app")).toBe("");
    // Repository settings are configuration, not data: deleting data keeps them.
    expect(store.settingsFor("acme", "app").mode).toBe("automatic");
  });

  it("round-trips a worker-wide setting", () => {
    expect(store.getWorkerSetting("retentionDays")).toBeUndefined();
    store.setWorkerSetting("retentionDays", "30");
    store.setWorkerSetting("retentionDays", "7");
    expect(store.getWorkerSetting("retentionDays")).toBe("7");
  });

  it("opens a database created by the older schema and reads it", () => {
    // The shape before this ticket: no finding_states, preferences, review_times
    // or worker_settings tables. Opening it must create what is missing and
    // leave the existing rows readable.
    const path = join(state.dataDir, "worker.sqlite");
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE reviews (id TEXT PRIMARY KEY, result TEXT NOT NULL);
      CREATE TABLE repositories (name TEXT PRIMARY KEY, settings TEXT NOT NULL);
      CREATE TABLE publications (id TEXT PRIMARY KEY, review_id INTEGER);
      CREATE TABLE feedback (repo TEXT NOT NULL, comment TEXT NOT NULL, title TEXT NOT NULL, path TEXT NOT NULL, up INTEGER NOT NULL, down INTEGER NOT NULL, PRIMARY KEY (repo, comment));
      CREATE TABLE overviews (name TEXT PRIMARY KEY, content TEXT NOT NULL);
      CREATE TABLE knowledge (name TEXT PRIMARY KEY, content TEXT NOT NULL);
      CREATE TABLE badges (name TEXT PRIMARY KEY, facts TEXT NOT NULL);
      CREATE TABLE filter_reasons (id TEXT PRIMARY KEY, reason TEXT NOT NULL);
      CREATE TABLE failure_reasons (id TEXT PRIMARY KEY, reason TEXT NOT NULL);
    `);
    legacy.prepare("INSERT INTO reviews VALUES (?, ?)").run("acme/app/7:1", JSON.stringify(review({ summary: "from before" })));
    legacy.prepare("INSERT INTO knowledge VALUES (?, ?)").run("acme/app", "old notes");
    legacy.close();

    expect(store.initializeStore()).toBeDefined();
    expect(store.loadReview("acme/app/7:1")?.summary).toBe("from before");
    expect(store.getKnowledge("acme", "app")).toBe("old notes");
    expect(store.listFindingStates("acme/app")).toEqual([]);
    expect(store.listPreferences("acme/app")).toEqual([]);
    expect(store.getWorkerSetting("retentionDays")).toBeUndefined();
    // The legacy row is backfilled with a fresh saved_at, so an old cutoff
    // leaves it and a future cutoff reclaims it.
    expect(store.purgeReviewsBefore(Date.now() - 60_000)).toBe(0);
    expect(store.loadReview("acme/app/7:1")?.summary).toBe("from before");
    expect(store.purgeReviewsBefore(Date.now() + 1_000)).toBe(1);
    expect(store.loadReview("acme/app/7:1")).toBeUndefined();
  });
});
