import type { Job } from './types.ts';
import type { ReviewDiff, ReviewResult } from '../review/index.ts';
import type { StageTimings } from './timings.ts';
import type { Repository } from '../review/git.ts';
import { ReviewPolicy, type ReviewSettings } from '../review/policy.ts';
import { CONFIG_FILE, CONFIG_FOLDER } from '../review/config-folder.ts';

const now = Date.now();
export const demoJobs: Job[] = [
  ['billing', 142, 'completed', 3, undefined, 'Make payment reconciliation idempotent', 'maria-chen', 4],
  ['web-console', 88, 'completed', 1, 4231, 'Preserve query state across navigation', 'sam-rivera', 6],
  ['billing', 139, 'completed', 0, undefined, 'Add ledger export for monthly close', 'jules-kim', 3],
  ['web-console', 91, 'queued', undefined, undefined, 'Improve keyboard navigation in command menu', 'sam-rivera', 2],
  ['web-console', 80, 'failed', undefined, undefined, 'Retry failed image uploads', 'alex-owens', 5],
  ['billing', 137, 'filtered', undefined, undefined, 'Bump the lockfile and reformat generated fixtures', 'dependabot[bot]', 4],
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
  // One demo job finished as `filtered`, so the inbox has a row that explains a filter (P2-03).
  filterReason: status === 'filtered' ? 'author: dependabot[bot]' : undefined,
}));

/**
 * Demo stage timings (P2-01). Demo mode runs no model, so these rows are a
 * fixture rather than a measurement: they mirror a measured run of the real
 * pipeline on a fixture repository (git fetch, SQLite index, fake provider) so
 * `GET /api/stats` and the report have the same shape as a live worker.
 */
export const demoTimings: StageTimings[] = [
  { fetch: 4210, index: 1840, model: 61_200, publish: 1310 },
  { fetch: 2860, index: 940, model: 42_800, publish: 980 },
  { fetch: 7320, index: 3110, model: 96_400, publish: 2240 },
  { fetch: 1980, index: 620, model: 28_400, publish: 760 },
  { fetch: 3540, index: 1220, model: 51_900, publish: 1180 },
  { fetch: 6120, index: 2480, model: 88_700, publish: 1910 },
  { fetch: 2410, index: 780, model: 35_600, publish: 890 },
  { fetch: 5080, index: 1560, model: 72_300, publish: 1470 },
  { fetch: 3120, index: 1010, model: 47_100, publish: 1050 },
  { fetch: 4470, index: 2130, model: 64_800, publish: 1620 },
  { fetch: 2640, index: 850, model: 39_200, publish: 940 },
  { fetch: 5890, index: 2740, model: 82_500, publish: 2030 },
];

/**
 * The policy the demo rule tester reads (P2-06). A live worker reads
 * `.opengreptile/config.json` from the repository's own clone; demo mode has no
 * checkout, so it loads this fixture through the same ReviewPolicy loader.
 */
const demoPolicyConfig = {
  commentTypes: ['logic', 'syntax'],
  nitpickLevel: 'low',
  rules: [
    { id: 'money', rule: 'Never use floating point arithmetic for money.', scope: ['src/**'], severity: 'high' },
    { id: 'docs', rule: 'Document every exported symbol.', scope: ['docs/**'], severity: 'low' },
  ],
};

export async function demoPolicy(defaults: readonly ReviewSettings[] = []): Promise<ReviewPolicy> {
  const path = `${CONFIG_FOLDER}/${CONFIG_FILE}`;
  const tree = new Map([[path, { path, oid: 'demo', size: JSON.stringify(demoPolicyConfig).length }]]);
  const repository = { blob: async () => JSON.stringify(demoPolicyConfig) } as unknown as Repository;
  const policy = new ReviewPolicy();
  await policy.load(repository, tree, defaults);
  return policy;
}

export function demoReview(job: Job): ReviewResult {
  const findings: ReviewResult['findings'] = [
    { path: 'src/orders/reconcile.ts', line: 74, side: 'RIGHT', severity: 'P1', title: 'A retried order can be charged twice', body: 'The queue retries reconcileOrder after an acknowledgement timeout. The previous request used the order ID as its idempotency key. The new call uses the attempt ID, so a retry creates a distinct charge.', suggestion: 'Use the stable order ID as the payment idempotency key.' },
    { path: 'src/orders/record.ts', line: 32, side: 'RIGHT', severity: 'P2', title: 'A zero-amount adjustment becomes undefined', body: 'The normalization step drops zero before the ledger adapter validates the amount. Zero is a valid adjustment when a previously recorded discount is cleared.', suggestion: 'Use a nullish check so a numeric zero is preserved.' },
  ];
  // The flagship demo review also cites a file the PR does not change, so the
  // "outside diff" group has something in it (P1-03).
  const outsideDiff: ReviewResult['outsideDiff'] = job.number === 142 ? [demoOutsideFinding] : [];
  const extras = job.findingCount ? { diagram: demoDiagram, draftTests: demoDraftTests } : {};
  return {
    summary: job.findingCount
      ? 'Reviewed the changed workflow and its callers. The findings below describe behavior that can **regress**:\n\n- `reconcileOrder` now keys payments by attempt, not by order\n- amount normalization drops a numeric zero'
      : 'Reviewed the changed files and relevant callers without finding an actionable regression.',
    verdict: job.findingCount ? 'findings' : 'clean', confidence: job.findingCount ? 3 : 5, findings: findings.slice(0, job.findingCount ?? 0), outsideDiff, filesReviewed: 5, diff: demoDiff, ...extras,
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

// The flagship demo review also cites a file the PR does not change, so the
// "outside diff" group has something in it (P1-03).
const demoOutsideFinding = {
  path: 'src/ledger/summary.ts',
  line: 18,
  severity: 'P2' as const,
  title: 'The monthly summary counts a retried charge twice',
  body: 'The summary sums every ledger entry in the month. A retried order that is charged twice now contributes both charges, so the close is overstated. This file is not part of the pull request; the reviewer read it as context.',
  suggestion: 'Group entries by order ID and keep the newest attempt before summing.',
};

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

// A real unified diff, generated with git from a fixture repository. Demo mode
// needs it so the diff viewer, the line anchors, the deep links and the tour
// links are all exercised without a live pull request (P1-01 to P1-04).
// The two findings of this review cite src/orders/reconcile.ts line 74 and
// src/orders/record.ts line 32, both of which are inside these hunks.
const demoDiff: ReviewDiff = {
  files: [
  {
    path: "src/ledger/ledger.ts",
    status: "M",
    additions: 6,
    deletions: 1,
    patch: `diff --git a/src/ledger/ledger.ts b/src/ledger/ledger.ts
index 7490637..c7c2ee2 100644
--- a/src/ledger/ledger.ts
+++ b/src/ledger/ledger.ts
@@ -7,7 +7,12 @@ export const ledger = {
     return entries.find((entry) => entry.orderId === orderId);
   },
   async recordAdjustment(settlement: Settlement): Promise<void> {
-    entries.push({ orderId: settlement.orderId, amount: settlement.amount, chargeId: settlement.chargeId });
+    entries.push({
+      orderId: settlement.orderId,
+      amount: settlement.amount,
+      chargeId: settlement.chargeId,
+      attempt: settlement.attempt,
+    });
   },
   async appendEntry(entry: LedgerEntry): Promise<LedgerEntry> {
     entries.push(entry);`,
  },
  {
    path: "src/orders/reconcile.test.ts",
    status: "A",
    additions: 18,
    deletions: 0,
    patch: `diff --git a/src/orders/reconcile.test.ts b/src/orders/reconcile.test.ts
new file mode 100644
index 0000000..23d6546
--- /dev/null
+++ b/src/orders/reconcile.test.ts
@@ -0,0 +1,18 @@
+import { describe, expect, it } from "vitest";
+import { reconcileOrder } from "./reconcile";
+
+describe("reconcileOrder", () => {
+  it("charges an order once when the queue retries it", async () => {
+    const charges: string[] = [];
+    const pay = {
+      async charge({ amount, idempotencyKey }: { amount: number; idempotencyKey: string }) {
+        charges.push(idempotencyKey);
+        return { id: "charge-1", amount };
+      },
+    };
+    const order = { id: "order-42", attempt: 1, lines: [{ amount: 1200, quantity: 1 }] };
+    await reconcileOrder(order as never, pay as never);
+    await reconcileOrder({ ...order, attempt: 2 } as never, pay as never);
+    expect(new Set(charges).size).toBe(1);
+  });
+});`,
  },
  {
    path: "src/orders/reconcile.ts",
    status: "M",
    additions: 69,
    deletions: 5,
    patch: `diff --git a/src/orders/reconcile.ts b/src/orders/reconcile.ts
index 9f2f465..2dd2abe 100644
--- a/src/orders/reconcile.ts
+++ b/src/orders/reconcile.ts
@@ -1,5 +1,5 @@
 import { ledger } from "../ledger/ledger";
-import { queue } from "./queue";
+import { queue } from "./retry-queue";
 import type { Order, PaymentClient, Settlement } from "./types";
 
 const MAX_ATTEMPTS = 5;
@@ -18,23 +18,73 @@ function isRetryable(error: unknown): boolean {
   return error instanceof Error && /timeout|429|503/.test(error.message);
 }
 
+function settlementKey(settlement: Settlement): string {
+  return \`\${settlement.orderId}:\${settlement.chargeId}\`;
+}
+
 async function recordSettlement(settlement: Settlement): Promise<void> {
   const existing = await ledger.findAdjustment(settlement.orderId);
-  if (existing && existing.chargeId === settlement.chargeId) return;
+  if (existing && settlementKey(existing) === settlementKey(settlement)) return;
   await ledger.recordAdjustment({
     orderId: settlement.orderId,
     amount: settlement.amount,
     chargeId: settlement.chargeId,
+    attempt: settlement.attempt,
   });
 }
 
+export interface SettlementLogEntry {
+  orderId: string;
+  attempt: number;
+  status: "charged" | "duplicate" | "queued";
+}
+
+const settlementLog: SettlementLogEntry[] = [];
+
+/**
+ * Records what happened to one order so support can answer "was this charged
+ * twice?" without replaying the ledger. The log is bounded: it keeps the last
+ * 500 entries of the process lifetime.
+ */
+export function recordSettlementLog(entry: SettlementLogEntry): void {
+  settlementLog.push(entry);
+  if (settlementLog.length > 500) settlementLog.shift();
+}
+
+export function recentSettlements(orderId: string): SettlementLogEntry[] {
+  return settlementLog.filter((entry) => entry.orderId === orderId);
+}
+
+// A retry reaches this module from the queue webhook while the nightly batch
+// may be reconciling the same order. Both calls read the ledger before the
+// charge is made: \`findAdjustment\` only matches a settlement of the same
+// attempt, so the attempt number below decides whether a retry looks like a
+// fresh order. The payment provider is the last line of defence, and it only
+// deduplicates a request that repeats the key it was given.
 export async function reconcileOrder(order: Order, pay: PaymentClient): Promise<ReconcileResult> {
   const total = settlementTotal(order);
   const recorded = await ledger.findAdjustment(order.id);
-  if (recorded) return { orderId: order.id, chargeId: recorded.chargeId, amount: recorded.amount };
+  if (recorded && recorded.attempt === order.attempt) {
+    return { orderId: order.id, chargeId: recorded.chargeId, amount: recorded.amount };
+  }
 
-  const charge = await pay.charge({ amount: total, idempotencyKey: order.id });
-  await recordSettlement({ orderId: order.id, amount: total, chargeId: charge.id });
+  let charge;
+  try {
+    const idempotencyKey = \`\${order.id}:\${order.attempt}\`;
+    charge = await pay.charge({ amount: total, idempotencyKey });
+  } catch (error) {
+    if (!isRetryable(error)) throw error;
+    await queue.retry({ ...order, attempt: order.attempt + 1 });
+    return { orderId: order.id, chargeId: "", amount: total };
+  }
+
+  const settlement: Settlement = {
+    orderId: order.id,
+    amount: total,
+    chargeId: charge.id,
+    attempt: order.attempt,
+  };
+  await recordSettlement(settlement);
   return { orderId: order.id, chargeId: charge.id, amount: total };
 }
 
@@ -45,3 +95,17 @@ export async function reconcileBatch(batch: Order[], pay: PaymentClient): Promis
   }
   return results;
 }
+
+export async function retryFailedSettlements(pay: PaymentClient): Promise<number> {
+  const pending = await queue.pending(MAX_ATTEMPTS);
+  let settled = 0;
+  for (const order of pending) {
+    try {
+      await reconcileOrder(order, pay);
+      settled += 1;
+    } catch (error) {
+      if (!isRetryable(error)) throw error;
+    }
+  }
+  return settled;
+}`,
  },
  {
    path: "src/orders/record.ts",
    status: "M",
    additions: 20,
    deletions: 4,
    patch: `diff --git a/src/orders/record.ts b/src/orders/record.ts
index 9952d2d..9b40875 100644
--- a/src/orders/record.ts
+++ b/src/orders/record.ts
@@ -7,16 +7,32 @@ export interface NormalizedAdjustment {
   reason: string;
 }
 
+const REASON_BY_KIND: Record<Adjustment["kind"], string> = {
+  discount: "discount cleared",
+  refund: "refund issued",
+  correction: "manual correction",
+};
+
 function describeReason(adjustment: Adjustment): string {
-  if (adjustment.kind === "discount") return "discount cleared";
-  if (adjustment.kind === "refund") return "refund issued";
-  return "manual correction";
+  return REASON_BY_KIND[adjustment.kind] ?? "manual correction";
 }
 
+// A zero adjustment is how a cleared discount reaches the ledger: the order
+// keeps its original total, and the ledger entry records the reversal. The
+// adapter validates \`amount\` with \`typeof amount === "number"\` so a zero is
+// accepted, but nothing downstream can tell a zero from a missing amount, so
+// the two must stay distinct here.
+
+/**
+ * The ledger adapter rejects a missing amount but accepts any finite number,
+ * including zero. Normalization runs before that validation, so whatever this
+ * function returns is what the adapter sees.
+ */
 export function normalizeAdjustment(adjustment: Adjustment): NormalizedAdjustment {
+  const amount = adjustment.amount || undefined;
   return {
     orderId: adjustment.orderId,
-    amount: adjustment.amount,
+    amount: amount as number,
     reason: describeReason(adjustment),
   };
 }`,
  },
  {
    path: "src/orders/retry-queue.ts",
    basePath: "src/orders/queue.ts",
    status: "R",
    additions: 2,
    deletions: 2,
    patch: `diff --git a/src/orders/queue.ts b/src/orders/retry-queue.ts
similarity index 67%
rename from src/orders/queue.ts
rename to src/orders/retry-queue.ts
index 48f8cb4..31fb398 100644
--- a/src/orders/queue.ts
+++ b/src/orders/retry-queue.ts
@@ -6,7 +6,7 @@ export const queue = {
   async retry(order: Order): Promise<void> {
     retries.push(order);
   },
-  async pending(): Promise<Order[]> {
-    return retries.splice(0);
+  async pending(limit = 25): Promise<Order[]> {
+    return retries.splice(0, limit);
   },
 };`,
  },
  ],
  skipped: 0,
};

