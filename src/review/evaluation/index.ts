import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** A fixture is pinned to immutable git objects; the merge base is explicit. */
export interface Snapshot {
  id: string;
  repository: string;
  base: string;
  head: string;
  kind: "performance" | "quality";
}

export interface ExpectedEvidence {
  id: string;
  path: string;
  line: number;
  description: string;
}

export interface FixtureLabels {
  fixture: string;
  expected: ExpectedEvidence[];
  cleanControl?: boolean;
}

export interface ReplayRecord {
  snapshot: Snapshot;
  engineRevision: string;
  policy: string;
  provider: { kind: string; model: string; settings: Record<string, string | number | boolean> };
  budget: { requests: number; tokens?: number; timeMs?: number };
  result: { verdict: "clean" | "findings" | "incomplete"; findings: Array<{ path: string; line: number; title: string }> };
  metrics: { elapsedMs: number; providerCalls: number; tokens?: number; retries: number; repeatedWork: number; toolReads: number; excludedFiles: number; incomplete: boolean };
}

export interface FindingAssessment {
  fixture: string;
  missed: ExpectedEvidence[];
  unsupported: ReplayRecord["result"]["findings"];
  badCitations: ReplayRecord["result"]["findings"];
  falseClean: boolean;
  cleanControlFailed: boolean;
}

/** Verify local objects before replay; this never fetches missing refs. */
export async function assertSnapshot(repo: string, snapshot: Snapshot): Promise<void> {
  for (const [name, ref] of [["base", snapshot.base], ["head", snapshot.head]] as const) {
    let resolved: string;
    try {
      ({ stdout: resolved } = await exec("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], { cwd: repo }));
    } catch {
      throw new Error(`Snapshot ${snapshot.id}: ${name} ${ref} is not available locally`);
    }
    if (resolved.trim() !== ref) throw new Error(`Snapshot ${snapshot.id}: ${name} must be pinned to a full commit SHA`);
  }
}

/** Count the engine's planned review requests from local commit objects. */
export async function countSnapshotBatches(repoPath: string, base: string, head: string): Promise<number> {
  await assertSnapshot(repoPath, { id: "baseline", repository: repoPath, base, head, kind: "performance" });
  const { runReview } = await import("../index.ts");
  const indexPath = await mkdtemp(join(tmpdir(), "open-greptile-eval-"));
  const stop = new Error("evaluation stopped before provider request");
  let count = 0;
  try {
    await runReview({
      repositoryPath: repoPath,
      base,
      head,
      provider: { kind: "openai-compatible", model: "offline-count-only", baseUrl: "http://127.0.0.1:1/v1" },
      indexPath: join(indexPath, "index.sqlite"),
      onModelBatchProgress: (progress) => { count = progress.total; throw stop; },
    });
  } catch (error) {
    if (error !== stop) throw error;
  } finally {
    await rm(indexPath, { recursive: true, force: true });
  }
  return count;
}

export function assess(record: ReplayRecord, labels: FixtureLabels): FindingAssessment {
  const matches = (a: { path: string; line: number }, b: { path: string; line: number }) => a.path === b.path && a.line === b.line;
  const missed = labels.expected.filter((expected) => !record.result.findings.some((finding) => matches(expected, finding)));
  const badCitations = record.result.findings.filter((finding) => !Number.isInteger(finding.line) || finding.line < 1 || !finding.path);
  const unsupported = labels.cleanControl ? record.result.findings : record.result.findings.filter((finding) => !labels.expected.some((expected) => matches(finding, expected)));
  return { fixture: labels.fixture, missed, unsupported, badCitations, falseClean: labels.expected.length > 0 && record.result.verdict === "clean",
    cleanControlFailed: labels.cleanControl === true && record.result.verdict !== "clean" };
}

export interface PairedSummary { median: number; min: number; max: number; values: number[] }

export function summarizePairedRuns(values: number[]): PairedSummary {
  if (values.length < 5) throw new Error("Performance comparison requires at least five paired runs");
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return { median: sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2, min: sorted[0]!, max: sorted.at(-1)!, values: sorted };
}

export const ORIGINAL_PERFORMANCE_SNAPSHOTS: Snapshot[] = [
  { id: "pr-22", repository: ".", base: "08bd22d3d53d855ca58c60ef27491fbe310f6520", head: "6aeccd46afe88864cae89c06addac7970fe9365f", kind: "performance" },
  { id: "pr-23", repository: ".", base: "08bd22d3d53d855ca58c60ef27491fbe310f6520", head: "698ed4a28d7c84bbb3f1a7d4f2dfb3f77f62b8fb", kind: "performance" },
  { id: "pr-24", repository: ".", base: "08bd22d3d53d855ca58c60ef27491fbe310f6520", head: "4361d90a3de96b77238709d81881fea0c808e1ef", kind: "performance" },
];
