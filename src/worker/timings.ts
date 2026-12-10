import { performance } from 'node:perf_hooks';
import { recentTimings, saveTimings } from './store.ts';
import type { ReviewStage } from '../review/types.ts';
import type { Job } from './types.ts';

/**
 * Stage timings for one review (P2-01).
 *
 * "About three minutes" was an assumption before this. Every completed review
 * now records how long each stage took. The numbers stay on the worker, in the
 * same SQLite file as the reviews: Convex keeps job metadata only, and a timing
 * record carries no source, path or finding.
 */
export const stages = ['fetch', 'index', 'model', 'publish'] as const;
export type { ReviewStage };

export type StageTimings = Partial<Record<ReviewStage, number>> & {
  /** Wall-clock review time. Falls back to the stage sum for rows without it. */
  total?: number;
};

/** The review budget the README quotes. A slower review is logged and counted. */
export const slowReviewMs = 180_000;

/**
 * Nearest-rank percentile: the smallest value that at least `fraction` of the
 * samples are at or below, so every reported number is a real measurement.
 */
export function percentile(values: readonly number[], fraction: number): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(Math.min(1, Math.max(0, fraction)) * sorted.length);
  return sorted[Math.max(0, rank - 1)];
}

export interface StageStats {
  p50?: number;
  p95?: number;
}

export interface TimingSummary {
  reviews: number;
  slowReviews: number;
  /** Milliseconds. A stage that no review recorded is absent instead of zero. */
  stages: Record<ReviewStage | 'total', StageStats>;
}

/** The sum of the recorded stages, which is what a row without a wall clock has. */
export function stageSum(timings: StageTimings): number {
  return stages.reduce((sum, stage) => sum + (timings[stage] ?? 0), 0);
}

export function rowTotal(timings: StageTimings): number {
  return timings.total ?? stageSum(timings);
}

export function summarizeTimings(rows: readonly StageTimings[]): TimingSummary {
  const buckets = new Map<ReviewStage | 'total', number[]>();
  for (const stage of [...stages, 'total'] as const) buckets.set(stage, []);
  let slowReviews = 0;
  for (const row of rows) {
    for (const stage of stages) {
      const value = row[stage];
      if (value !== undefined) buckets.get(stage)!.push(value);
    }
    const elapsed = rowTotal(row);
    buckets.get('total')!.push(elapsed);
    if (elapsed > slowReviewMs) slowReviews++;
  }
  const summary = {} as Record<ReviewStage | 'total', StageStats>;
  for (const [stage, values] of buckets) {
    if (!values.length) continue;
    summary[stage] = { p50: percentile(values, 0.5), p95: percentile(values, 0.95) };
  }
  return { reviews: rows.length, slowReviews, stages: summary };
}

/** Tracks the worker's own stages and collects the review engine's, in order. */
export function stageTimer(now: () => number = () => performance.now()) {
  const timings: StageTimings = {};
  const startedAt = now();
  let mark = startedAt;
  return {
    timings,
    /** Closes the stage that started at the previous mark. */
    lap(stage: ReviewStage) {
      const at = now();
      timings[stage] = Math.round(at - mark);
      mark = at;
    },
    /**
     * The review engine reports a stage this timer did not wrap, so it cannot
     * advance the boundary. Reset it before the next `lap()` instead, or the
     * next stage would include the engine's work a second time.
     */
    record(stage: ReviewStage, ms: number) {
      timings[stage] = Math.round(ms);
    },
    /** Starts the next stage now. Call it before a stage that follows engine work. */
    mark() {
      mark = now();
    },
    /** Wall-clock time since the review started, for the total. */
    elapsed() {
      return Math.round(now() - startedAt);
    },
  };
}

/**
 * Persists one review's timings and warns when it went over the budget. The
 * warning names the pull request and the stages only; no source may appear in a
 * log line.
 */
export function recordReviewTimings(job: Job, timings: StageTimings) {
  const recorded: StageTimings = { ...timings, total: rowTotal(timings) };
  saveTimings(`${job.id}:${job.generation}`, job, recorded);
  const elapsed = recorded.total ?? 0;
  if (elapsed > slowReviewMs) {
    const breakdown = stages
      .filter((stage) => timings[stage] !== undefined)
      .map((stage) => `${stage} ${Math.round((timings[stage] ?? 0) / 100) / 10}s`)
      .join(', ');
    console.warn(
      `Review of ${job.owner}/${job.repo}#${job.number} took ${Math.round(elapsed / 1000)}s, over the ${slowReviewMs / 1000}s budget (${breakdown}).`,
    );
  }
  return recorded;
}

/** The recent window `GET /api/stats` reports over. */
export function timingStats(limit = 200): TimingSummary {
  return summarizeTimings(recentTimings(limit));
}
