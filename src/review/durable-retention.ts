import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { withDurableSessionLock } from "./durable-runtime.ts";

const dayMs = 86_400_000;
const lastSweep = new Map<string, number>();
const sidecars = ["-wal", "-shm", "-journal"];
const dataFiles = ["session.sqlite", "session.budget.sqlite"];
/** Every file a sweep reclaims. The lock is included because it is the only thing left after a partial sweep. */
const sessionFiles = [...dataFiles, "session.lock.sqlite"];

/** Default retention window, in days. */
export const defaultRetentionDays = 30;

/**
 * Parses a configured retention window. An absent or non-numeric value falls back to the default,
 * `0` disables expiry entirely, and anything else is clamped to a sane range.
 */
export function retentionDays(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return defaultRetentionDays;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return defaultRetentionDays;
  // Exactly zero is the documented "never expire" switch; every other value is a positive window.
  if (parsed === 0) return 0;
  const days = Math.round(parsed);
  return Math.min(Math.max(days, 1), 3650);
}

export async function expireDurableReviews(root: string, now = Date.now(), days = defaultRetentionDays) {
  // A window of 0 keeps every session: the sweep is off, not fast.
  if (days <= 0) return;
  if (now - (lastSweep.get(root) ?? 0) < dayMs) return;
  lastSweep.set(root, now);
  const cutoff = now - days * dayMs;
  const sessions = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of sessions) {
    // A Dirent that is a symbolic link reports neither directory nor file, but being explicit keeps a
    // symlinked session from ever being followed or removed.
    if (entry.isSymbolicLink() || !entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const directory = join(root, entry.name);
    if (!await expired(directory, cutoff, sessionFiles)) continue;
    // A session whose lock cannot be taken exclusively is in flight; the throw is the skip signal.
    await withDurableSessionLock(directory, async () => {
      // Taking the lock creates a fresh lock file, so only the data files can still prove staleness.
      if (!await expired(directory, cutoff, dataFiles)) return;
      for (const name of sessionFiles) {
        for (const suffix of [...sidecars, ""]) {
          await rm(join(directory, name + suffix), { force: true });
        }
      }
      // Only removes the directory when nothing else was left behind.
      await rmdir(directory).catch(() => undefined);
    }).catch(() => undefined);
  }
}

/** A session is expired when the newest of its existing sqlite files is older than the cutoff. */
async function expired(directory: string, cutoff: number, names: readonly string[]) {
  let newest: number | undefined;
  for (const name of names) {
    for (const suffix of [...sidecars, ""]) {
      const metadata = await lstat(join(directory, name + suffix)).catch(() => undefined);
      if (metadata?.isFile() !== true) continue;
      if (newest === undefined || metadata.mtimeMs > newest) newest = metadata.mtimeMs;
    }
  }
  return newest !== undefined && newest < cutoff;
}
