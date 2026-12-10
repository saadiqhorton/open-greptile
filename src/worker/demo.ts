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
  // Older reviews: they push the history past one 20-job inbox page so "Load more" and deep links to page two can be exercised.
  ['web-console', 79, 'completed', 0, 4102, 'Debounce saved search requests', 'alex-owens', 2],
  ['billing', 78, 'completed', 1, 4101, 'Round tax totals per line item', 'jules-kim', 3],
  ['web-console', 77, 'completed', 0, 4100, 'Show empty state for archived projects', 'sam-rivera', 2],
  ['billing', 76, 'completed', 0, 4099, 'Rename invoice status enum values', 'maria-chen', 5],
  ['web-console', 75, 'completed', 2, 4098, 'Cache avatar thumbnails in the browser', 'alex-owens', 4],
  ['billing', 74, 'completed', 0, 4097, 'Add currency to payout CSV export', 'jules-kim', 2],
  ['web-console', 73, 'completed', 0, 4096, 'Lazy-load the activity timeline', 'sam-rivera', 3],
  ['billing', 72, 'completed', 1, 4095, 'Validate webhook timestamps from the processor', 'maria-chen', 2],
  ['web-console', 71, 'completed', 0, 4094, 'Trim whitespace in project names', 'alex-owens', 1],
  ['billing', 70, 'completed', 0, 4093, 'Log reconciliation batch sizes', 'jules-kim', 2],
  ['web-console', 69, 'completed', 0, 4092, 'Keep sidebar scroll position on route change', 'sam-rivera', 2],
  ['billing', 68, 'completed', 0, 4091, 'Split invoice renderer into sections', 'maria-chen', 6],
  ['web-console', 67, 'completed', 1, 4090, 'Escape labels in the chart tooltip', 'alex-owens', 2],
  ['billing', 66, 'completed', 0, 4089, 'Add index for customer ledger lookups', 'jules-kim', 2],
  ['web-console', 65, 'completed', 0, 4088, 'Upgrade date picker locale data', 'sam-rivera', 3],
  ['billing', 64, 'completed', 0, 4087, 'Document the refund state machine', 'maria-chen', 1],
  ['web-console', 63, 'completed', 0, 4086, 'Prefetch project settings on hover', 'alex-owens', 2],
  ['billing', 62, 'completed', 1, 4085, 'Reject negative credit note amounts', 'jules-kim', 3],
  ['web-console', 61, 'completed', 0, 4084, 'Use stable keys in the members table', 'sam-rivera', 2],
  ['billing', 60, 'completed', 2, 4083, 'Retry ledger sync after a lock timeout', 'maria-chen', 4],
].map(([repo, number, status, findingCount, reviewId, title, author, changedFiles], index) => ({
  id: `demo-${index}`, generation: 1, owner: 'northstar', repo: String(repo), number: Number(number), head: 'f'.repeat(40),
  installationId: 1, status: String(status), createdAt: now - (index + 1) * 3_600_000, updatedAt: now - index * 3_600_000,
  findingCount: typeof findingCount === 'number' ? findingCount : undefined, reviewId: typeof reviewId === 'number' ? reviewId : undefined,
  title: String(title), author: String(author), changedFiles: Number(changedFiles), baseBranch: 'main',
  errorCode: status === 'failed' ? 'provider_unavailable' : undefined,
}));

export function demoReview(job: Job): ReviewResult {
  const findings: ReviewResult['findings'] = [
    { path: 'src/orders/reconcile.ts', line: 74, side: 'RIGHT', severity: 'P1', title: 'A retried order can be charged twice', body: 'The queue retries reconcileOrder after an acknowledgement timeout. The previous request used the order ID as its idempotency key. The new call uses the attempt ID, so a retry creates a distinct charge.', suggestion: 'Use the stable order ID as the payment idempotency key.' },
    { path: 'src/orders/record.ts', line: 32, side: 'RIGHT', severity: 'P2', title: 'A zero-amount adjustment becomes undefined', body: 'The normalization step drops zero before the ledger adapter validates the amount. Zero is a valid adjustment when a previously recorded discount is cleared.', suggestion: 'Use a nullish check so a numeric zero is preserved.' },
  ];
  const extras = job.findingCount ? { diagram: demoDiagram, draftTests: demoDraftTests } : {};
  return {
    summary: job.findingCount
      ? 'Reviewed the changed workflow and its callers. The findings below describe behavior that can **regress**:\n\n- `reconcileOrder` now keys payments by attempt, not by order\n- amount normalization drops a numeric zero'
      : 'Reviewed the changed files and relevant callers without finding an actionable regression.',
    verdict: job.findingCount ? 'findings' : 'clean', confidence: job.findingCount ? 3 : 5, findings: findings.slice(0, job.findingCount ?? 0), outsideDiff: [], filesReviewed: 5, ...extras,
  };
}

// P1-08: a multi-file change gets a sequence diagram; the renderer falls back to
// text when a model returns something unsafe or oversized.
const demoDiagram = `sequenceDiagram
  participant Q as Retry queue
  participant R as reconcileOrder
  participant P as Payment provider
  participant L as Ledger
  Q->>R: retry(order-42, attempt 2)
  R->>P: charge(idempotencyKey)
  P-->>R: charge accepted
  R->>L: recordAdjustment(amount)
  L-->>R: recorded`;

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
