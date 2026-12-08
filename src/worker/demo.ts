import type { Job } from './types.ts';
import type { ReviewResult } from '../review/index.ts';

const now = Date.now();
export const demoJobs: Job[] = [
  ['billing', 142, 'completed', 2, undefined, 'Make payment reconciliation idempotent', 'maria-chen', 4],
  ['web-console', 88, 'completed', 1, 4231, 'Preserve query state across navigation', 'sam-rivera', 6],
  ['billing', 139, 'completed', 0, undefined, 'Add ledger export for monthly close', 'jules-kim', 3],
  ['web-console', 91, 'queued', undefined, undefined, 'Improve keyboard navigation in command menu', 'sam-rivera', 2],
  ['web-console', 80, 'failed', undefined, undefined, 'Retry failed image uploads', 'alex-owens', 5],
  ['billing', 137, 'superseded', undefined, undefined, 'Add refund event reconciliation', 'maria-chen', 4],
].map(([repo, number, status, findingCount, reviewId, title, author, changedFiles], index) => ({
  id: `demo-${index}`, generation: 1, owner: 'northstar', repo: String(repo), number: Number(number), head: 'f'.repeat(40),
  installationId: 1, status: String(status), createdAt: now - (index + 1) * 3_600_000, updatedAt: now - index * 3_600_000,
  findingCount: typeof findingCount === 'number' ? findingCount : undefined, reviewId: typeof reviewId === 'number' ? reviewId : undefined,
  title: String(title), author: String(author), changedFiles: Number(changedFiles), baseBranch: 'main',
  errorCode: status === 'failed' ? 'provider_unavailable' : undefined,
}));

export function demoReview(job: Job): ReviewResult {
  const findings: ReviewResult['findings'] = [
    { path: 'src/orders/reconcile.ts', line: 74, side: 'RIGHT', severity: 'high', title: 'A retried order can be charged twice', body: 'The queue retries reconcileOrder after an acknowledgement timeout. The previous request used the order ID as its idempotency key. The new call uses the attempt ID, so a retry creates a distinct charge.', suggestion: 'Use the stable order ID as the payment idempotency key.' },
    { path: 'src/orders/record.ts', line: 32, side: 'RIGHT', severity: 'medium', title: 'A zero-amount adjustment becomes undefined', body: 'The normalization step drops zero before the ledger adapter validates the amount. Zero is a valid adjustment when a previously recorded discount is cleared.', suggestion: 'Use a nullish check so a numeric zero is preserved.' },
  ];
  const extras = job.findingCount ? { diagram: demoDiagram, draftTests: demoDraftTests } : {};
  return {
    summary: job.findingCount
      ? 'Reviewed the changed workflow and its callers. The findings below describe behavior that can **regress**:\n\n- `reconcileOrder` now keys payments by attempt, not by order\n- amount normalization drops a numeric zero'
      : 'Reviewed the changed files and relevant callers without finding an actionable regression.',
    verdict: job.findingCount ? 'findings' : 'clean', confidence: job.findingCount ? 3 : 5, findings: findings.slice(0, job.findingCount ?? 0), outsideDiff: [], filesReviewed: 5, ...extras,
  };
}

const demoDiagram = `flowchart LR
  Queue[Retry queue] --> Reconcile[reconcileOrder]
  Reconcile --> Charge[Payment provider]
  Reconcile --> Record[recordAdjustment]
  Record --> Ledger[(Ledger)]`;

const demoDraftTests = `import { describe, expect, it } from "vitest";
import { reconcileOrder } from "../src/orders/reconcile";

describe("reconcileOrder", () => {
  it("reuses the order ID as the idempotency key on retry", async () => {
    const charges: string[] = [];
    const pay = async (key: string) => { charges.push(key); };
    await reconcileOrder({ id: "order-42", attempt: 1 }, pay);
    await reconcileOrder({ id: "order-42", attempt: 2 }, pay);
    expect(new Set(charges).size).toBe(1); // one charge per order
  });
});`;
