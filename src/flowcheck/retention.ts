import type { EvidenceStore } from './evidence.ts';
import type { FlowcheckStore } from './store.ts';
import type { FlowcheckRun } from './types.ts';

export const EVIDENCE_RETENTION_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** True when a finished run is older than `days`. Running runs never expire. */
export function isEvidenceExpired(run: FlowcheckRun, now: number, days = EVIDENCE_RETENTION_DAYS): boolean {
  if (run.status === 'running' || run.finishedAt === undefined) return false;
  return now - run.finishedAt > days * DAY_MS;
}

/**
 * Deletes the evidence of finished runs older than `days`. The run record stays, so the dashboard
 * can still show the result. A deletion that fails is counted and retried by the next sweep.
 */
export async function purgeExpiredEvidence(input: {
  store: FlowcheckStore;
  evidence: EvidenceStore;
  now?: () => number;
  days?: number;
}): Promise<{ removed: number; failed: number }> {
  const now = input.now ? input.now() : Date.now();
  const days = input.days ?? EVIDENCE_RETENTION_DAYS;
  const cutoff = now - days * DAY_MS;

  let removed = 0;
  let failed = 0;
  for (const runId of input.store.finishedRunsWithEvidence(cutoff)) {
    try {
      await input.evidence.removeRun(runId);
      input.store.markEvidenceRemoved(runId, now);
      removed += 1;
    } catch {
      failed += 1;
    }
  }
  return { removed, failed };
}
