import { mkdir, mkdtemp, rm, stat, symlink, utimes, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { defaultRetentionDays, expireDurableReviews, retentionDays } from "./durable-retention.ts";

const dayMs = 86_400_000;
const roots: string[] = [];
const outside: string[] = [];

afterEach(async () => {
  for (const directory of roots.splice(0)) await rm(directory, { recursive: true, force: true });
  for (const directory of outside.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function root() {
  const directory = await mkdtemp(join(tmpdir(), "durable-retention-"));
  roots.push(directory);
  return directory;
}

/** A session name is the 64-character hex session ID the runtime derives. */
function sessionName(seed: string) {
  return seed.repeat(64 / seed.length).slice(0, 64);
}

const sessionFiles = ["session.sqlite", "session.budget.sqlite", "session.lock.sqlite"];

async function session(parent: string, name: string, age = 40 * dayMs) {
  const directory = join(parent, name);
  await mkdir(directory, { recursive: true });
  const when = new Date(Date.now() - age);
  for (const file of sessionFiles) {
    const path = join(directory, file);
    await writeFile(path, "");
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      await writeFile(path + suffix, "");
      await utimes(path + suffix, when, when);
    }
    await utimes(path, when, when);
  }
  return directory;
}

async function exists(path: string) {
  return lstat(path).then(() => true, () => false);
}

describe("expireDurableReviews", () => {
  it("reclaims an expired session completely and leaves fresh and unrelated directories alone", async () => {
    const parent = await root();
    const now = Date.now();
    const stale = await session(parent, sessionName("a1"));
    const fresh = await session(parent, sessionName("b2"), 0);
    const unrelated = join(parent, "notes");
    await mkdir(unrelated);

    await expireDurableReviews(parent, now);

    expect(await exists(stale)).toBe(false);
    expect(await exists(join(fresh, "session.sqlite"))).toBe(true);
    expect(await exists(unrelated)).toBe(true);
  });

  it("sweeps a session whose session.sqlite was already removed", async () => {
    const parent = await root();
    const now = Date.now();
    const directory = await session(parent, sessionName("c3"));
    await rm(join(directory, "session.sqlite"), { force: true });

    await expireDurableReviews(parent, now);

    expect(await exists(directory)).toBe(false);
  });

  it("never follows or removes a symlinked entry out of the root", async () => {
    const parent = await root();
    const target = await mkdtemp(join(tmpdir(), "durable-retention-target-"));
    outside.push(target);
    const name = sessionName("d4");
    await symlink(target, join(parent, name), "dir");
    await symlink(join(target, "keep.txt"), join(parent, sessionName("e5")), "file");
    await writeFile(join(target, "keep.txt"), "keep");

    await expireDurableReviews(parent, Date.now());

    expect(await exists(join(parent, name))).toBe(true);
    expect(await exists(join(parent, sessionName("e5")))).toBe(true);
    expect(await exists(join(target, "keep.txt"))).toBe(true);
  });

  it("skips a session whose lock is held and sweeps it once the lock is released", async () => {
    const parent = await root();
    const now = Date.now();
    const directory = await session(parent, sessionName("f6"));
    const lockPath = join(directory, "session.lock.sqlite");
    const lock = new DatabaseSync(lockPath, { timeout: 0 });
    lock.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
    try {
      await expireDurableReviews(parent, now);
      expect(await exists(join(directory, "session.sqlite"))).toBe(true);
    } finally {
      lock.exec("ROLLBACK");
      lock.close();
    }

    await expireDurableReviews(parent, now + dayMs);

    expect(await exists(directory)).toBe(false);
  });

  it("performs no additional removal within the once-per-day guard", async () => {
    const parent = await root();
    const now = Date.now();
    await expireDurableReviews(parent, now);
    const directory = await session(parent, sessionName("a7"));

    await expireDurableReviews(parent, now);

    expect(await exists(join(directory, "session.sqlite"))).toBe(true);
    expect((await stat(join(directory, "session.budget.sqlite"))).isFile()).toBe(true);
  });

  it("reclaims a session older than the default window but keeps one inside it", async () => {
    const parent = await root();
    const now = Date.now();
    const stale = await session(parent, sessionName("c1"), (defaultRetentionDays + 1) * dayMs);
    const fresh = await session(parent, sessionName("c2"), (defaultRetentionDays - 1) * dayMs);

    await expireDurableReviews(parent, now);

    expect(await exists(stale)).toBe(false);
    expect(await exists(join(fresh, "session.sqlite"))).toBe(true);
  });

  it("removes nothing when retention is disabled", async () => {
    const parent = await root();
    const now = Date.now();
    const stale = await session(parent, sessionName("b8"), 400 * dayMs);

    await expireDurableReviews(parent, now, 0);

    expect(await exists(join(stale, "session.sqlite"))).toBe(true);
    expect(await exists(join(stale, "session.budget.sqlite"))).toBe(true);
    expect(await exists(join(stale, "session.lock.sqlite"))).toBe(true);
  });

  it("separates a session outside the given window from one inside it", async () => {
    const parent = await root();
    const now = Date.now();
    const stale = await session(parent, sessionName("c9"), 10 * dayMs);
    const fresh = await session(parent, sessionName("d0"), 4 * dayMs);

    await expireDurableReviews(parent, now, 7);

    expect(await exists(stale)).toBe(false);
    expect(await exists(join(fresh, "session.sqlite"))).toBe(true);
    expect(await exists(join(fresh, "session.budget.sqlite"))).toBe(true);
  });
});

describe("retentionDays", () => {
  it("defaults when the value is absent", () => {
    expect(retentionDays(undefined)).toBe(30);
  });

  it("treats zero as never expire", () => {
    expect(retentionDays("0")).toBe(0);
  });

  it("clamps an oversized window", () => {
    expect(retentionDays("9999")).toBe(3650);
  });

  it("falls back on a non-numeric value", () => {
    expect(retentionDays("abc")).toBe(30);
  });

  it("accepts an ordinary window", () => {
    expect(retentionDays("7")).toBe(7);
    expect(retentionDays("3650")).toBe(3650);
  });
});
