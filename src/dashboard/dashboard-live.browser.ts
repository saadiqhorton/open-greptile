import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// The live panel exposes safe progress and the structured draft only. Provider
// reasoning must never reach the dashboard DOM or browser storage.
interface LivePayload {
  stage: string;
  phase: "waiting" | "content" | "repairing";
  content: string;
  updatedAt: number;
  startedAt: number;
  stageStartedAt: number;
  lastActivityAt: number;
  attempt?: number;
  repairAttempt: number;
  active: boolean;
  truncated: boolean;
  reviewerProgress?: {
    totalFiles: number;
    files: string[];
    activeFiles: string[];
    reviewedFileCount: number;
    reviewedFiles: string[];
    draftFindings: Array<{ path: string; line: number; severity: string; title: string; body: string; suggestion?: string }>;
    activeDiffs: Array<{ path: string; diff: string }>;
  };
}

function snapshot(overrides: Partial<LivePayload> = {}): LivePayload {
  const now = Date.now();
  return {
    stage: "model",
    phase: "waiting",
    content: "",
    updatedAt: now,
    startedAt: now - 5_000,
    stageStartedAt: now - 3_000,
    lastActivityAt: now - 5_000,
    attempt: 2,
    repairAttempt: 0,
    active: true,
    truncated: false,
    reviewerProgress: {
      totalFiles: 2,
      files: ["src/retry.ts", "src/orders.ts"],
      activeFiles: ["src/retry.ts"],
      reviewedFileCount: 0,
      reviewedFiles: [],
      draftFindings: [],
      activeDiffs: [{ path: "src/retry.ts", diff: "diff --git a/src/retry.ts b/src/retry.ts\n+return charge(order);" }],
    },
    ...overrides,
  };
}

/** Opens demo-1 as a running review whose live endpoint serves the current payload. */
async function openLive(
  page: Page,
  getPayload: () => LivePayload,
  options: { fail?: () => boolean } = {},
) {
  await page.route("**/api/history?*", async (route) => {
    const response = await route.fetch();
    const history = await response.json();
    Object.assign(history.jobs.find((job: { id: string }) => job.id === "demo-1"), {
      status: "running",
      attempts: 2,
      progress: { stage: "model", completed: ["fetch", "preflight", "index"], automatic: false },
    });
    await route.fulfill({ response, json: history });
  });
  await page.route("**/api/reviews/demo-1/live", async (route) => {
    if (options.fail?.()) {
      await route.fulfill({ status: 503, json: { error: "worker_unavailable" } });
      return;
    }
    await route.fulfill({ json: { ...getPayload(), updatedAt: Date.now() } });
  });
  await page.route("**/api/merge-status/demo-1", (route) => route.fulfill({ json: {
    state: "open", draft: false, mergeable: true, mergeState: "clean", baseBranch: "main", headBranch: "feature",
    headSha: "f".repeat(40), additions: 1, deletions: 1, changedFiles: 1, checks: [], checkedAt: Date.now(),
  } }));
  await page.goto("/?review=demo-1&tab=live");
  return page.locator("#live-panel-demo-1");
}

async function expectNoReasoningLeak(page: Page, secret: string) {
  const panel = page.locator("#live-panel-demo-1");
  await expect(panel).not.toContainText(secret);
  await expect(panel.locator(".live-notes, .live-note, .live-raw, .live-raw-text")).toHaveCount(0);
  const stored = await page.evaluate(() => {
    const values: string[] = [];
    for (let index = 0; index < window.sessionStorage.length; index++) {
      const key = window.sessionStorage.key(index);
      if (key) values.push(`${key} ${window.sessionStorage.getItem(key) ?? ""}`);
    }
    return values.join("\n");
  });
  expect(stored).not.toContain(secret);
  expect(stored).not.toContain("open-greptile:live-notes:");
}

test("live reviewer view shows file coverage, the active diff and draft findings without exposing reasoning", async ({ page }) => {
  const privateReasoning = "PRIVATE_REASONING_SENTINEL_CHECKING_RETRY_PATH";
  await page.addInitScript((secret) => {
    window.sessionStorage.setItem("open-greptile:live-notes:demo-1", secret);
  }, privateReasoning);
  let payload = Object.assign(snapshot(), { reasoning: privateReasoning });
  const panel = await openLive(page, () => payload);

  await expect(panel.locator(".live-model-status")).toHaveText("Reviewing");
  await expect(panel.locator(".live-elapsed")).toBeVisible();
  await expect(panel.locator(".live-model-state")).toHaveText("Examining src/retry.ts");
  await expect(panel.getByRole("heading", { name: "Changed files" })).toBeVisible();
  await expect(panel.locator(".live-review-count")).toHaveText("0 of 2 reviewed");
  const fileRows = panel.locator(".live-review-file-list li");
  await expect(fileRows).toHaveCount(2);
  await expect(fileRows.nth(0)).toContainText("src/retry.ts");
  await expect(fileRows.nth(0)).toContainText("Reviewing");
  await expect(fileRows.nth(1)).toContainText("src/orders.ts");
  await expect(fileRows.nth(1)).toContainText("Waiting");
  await expect(panel.locator(".live-active-diff pre")).toContainText("return charge(order);");
  await expect(panel.getByRole("heading", { name: "Draft findings" })).toBeVisible();
  await expect(panel.locator(".live-review-draft")).toContainText("No draft findings yet.");

  // A recent activity timestamp yields a safe status; reasoning is absent even
  // when a legacy/misbehaving endpoint includes a reasoning property.
  payload = { ...payload, lastActivityAt: Date.now() - 5_000 };
  await expect(panel.locator(".live-now-detail")).toContainText(/Last reviewer activity [5-6]s ago\./);
  await expectNoReasoningLeak(page, privateReasoning);

  // The final stream is parsed into a draft only as complete fields arrive.
  payload = { ...payload, content: '{"summary":"Retried orders can be ' };
  await expect(panel.locator(".live-model-status")).toHaveText("Reviewing");
  await expect(panel.locator(".live-model-state")).toHaveText("Examining src/retry.ts");
  await expect(panel.locator(".live-now")).not.toContainText('{"summary"');

  payload = { ...payload, content: '{"summary":"Retried orders can be charged twice. The retry' };
  await expect(panel.locator(".live-review-draft")).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Draft findings" })).toBeVisible();
  await expect(panel.locator(".live-draft-summary-text")).toHaveText("Retried orders can be charged twice.");
  await expect(panel.locator(".live-review-draft")).not.toContainText('{"summary"');
  await expect(panel.locator(".live-review-draft")).not.toContainText("The retry");

  payload = {
    ...payload,
    content: '{"summary":"Retried orders can be charged twice.","findings":[{"path":"src/retry.ts","line":42,"side":"RIGHT","severity":"P1","title":"Duplicate charge","body":"The retry uses a new idempotency key. Next',
  };
  await expect(panel.locator(".live-draft-finding")).toHaveCount(1);
  await expect(panel.locator(".live-draft-finding .sev")).toHaveText("P1 high");
  await expect(panel.locator(".live-draft-location")).toHaveText("src/retry.ts:42");
  await expect(panel.locator(".live-draft-finding-title")).toHaveText("Duplicate charge");
  await expect(panel.locator(".live-draft-finding-detail")).toHaveText("The retry uses a new idempotency key.");
  await expect(panel.locator(".live-draft-finding-detail")).not.toContainText("Next");
  await expect(panel.locator(".live-model-state")).toHaveText("Drafting the review · 1 finding");

  payload = {
    ...payload,
    content: JSON.stringify({
      summary: "Retried orders can be charged twice.",
      findings: [
        { path: "src/retry.ts", line: 42, side: "RIGHT", severity: "P1", title: "Duplicate charge", body: "The retry uses a new idempotency key.", suggestion: "const key = `order:${order.id}`;" },
        { path: "src/orders.ts", line: 18, side: "RIGHT", severity: "P2", title: "Missing audit log", body: "The retry path skips the audit entry.", suggestion: "await recordRetry(order.id);" },
      ],
      diagram: null,
      draftTests: null,
    }),
  };
  await expect(panel.locator(".live-draft-finding")).toHaveCount(2);
  await expect(panel.locator(".live-draft-finding-detail")).toHaveText([
    "The retry uses a new idempotency key.",
    "The retry path skips the audit entry.",
  ]);
  await expect(panel.locator(".live-draft-finding-suggestion")).toHaveCount(2);
  const visibleDraft = await panel.locator(".live-review-draft").innerText();
  expect(visibleDraft.split("Retried orders can be charged twice.").length - 1).toBe(1);
  expect(visibleDraft).not.toContain('{"summary"');
  expect(visibleDraft).not.toContain('"findings"');
  expect(visibleDraft).not.toContain('"body"');
  await expectNoReasoningLeak(page, privateReasoning);
});

test("the model activity status warns after 30 seconds without a response", async ({ page }) => {
  let payload = snapshot({ lastActivityAt: Date.now() - 10_000 });
  const panel = await openLive(page, () => payload);
  await expect(panel.locator(".live-model-status")).toHaveText("Reviewing");
  await expect(panel.locator(".live-model-state")).toHaveText("Examining src/retry.ts");
  await expect(panel.locator(".live-now-detail")).toContainText(/Last reviewer activity 1\ds ago\./);

  payload = { ...payload, lastActivityAt: Date.now() - 31_000 };
  await expect(panel.locator(".live-model-status")).toHaveText("Stalled");
  await expect(panel.locator(".live-model-state")).toHaveText(/No reviewer activity for 3\d+s/);
  await expect(panel.locator(".live-now-detail")).toHaveText("The review has stopped reporting activity.");
  await expect(panel.locator(".live-now")).not.toContainText(/stage \d+ of \d+/i);
});

test("repair attempts keep safe progress and the final draft without exposing reasoning", async ({ page }) => {
  const privateReasoning = "PRIVATE_REPAIR_REASONING_SENTINEL";
  let payload = snapshot({
    content: JSON.stringify({ summary: 'Initial draft <img src=x onerror="window.__pwned=1"> is unsafe.', findings: [], diagram: null, draftTests: null }),
    truncated: true,
  });
  const panel = await openLive(page, () => payload);

  await expect(panel.locator(".live-draft-summary-text")).toHaveText('Initial draft <img src=x onerror="window.__pwned=1"> is unsafe.');
  await expect(panel.locator("img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();

  payload = snapshot({ phase: "repairing", repairAttempt: 1, startedAt: payload.startedAt });
  await expect(panel.locator(".live-model-status")).toHaveText("Updating draft");
  await expect(panel.locator(".live-model-state")).toHaveText("Updating the review draft");
  await expect(panel.locator(".live-review-draft")).toContainText("Unverified");

  payload = { ...payload, lastActivityAt: Date.now() - 31_000 };
  await expect(panel.locator(".live-model-status")).toHaveText("Stalled");
  await expect(panel.locator(".live-model-state")).toHaveText(/No reviewer activity for 3\d+s/);

  payload = { ...payload, lastActivityAt: Date.now() - 4_000 };
  await expect(panel.locator(".live-model-status")).toHaveText("Updating draft");
  await expect(panel.locator(".live-model-state")).toHaveText("Updating the review draft");
  await expect(panel.locator(".live-now-detail")).toContainText(/Last reviewer activity [4-5]s ago\./);
  const repairedContent = JSON.stringify({ summary: "Corrected summary.", findings: [], diagram: null, draftTests: null });
  payload = { ...payload, phase: "content", content: repairedContent };
  await expect(panel.locator(".live-model-status")).toHaveText("Drafting");
  await expect(panel.locator(".live-draft-summary-text")).toHaveText("Corrected summary.");
  payload = { ...payload, reasoning: privateReasoning } as LivePayload & { reasoning: string };
  await expectNoReasoningLeak(page, privateReasoning);
});

test("live output recovers from a polling error without losing the draft", async ({ page }) => {
  let failing = false;
  let payload = snapshot({ content: '{"summary":"Working summary."}' });
  const panel = await openLive(page, () => payload, { fail: () => failing });

  await expect(panel.locator(".live-model-status")).toHaveText("Drafting");
  await expect(panel.locator(".live-draft-summary-text")).toHaveText("Working summary.");

  failing = true;
  await expect(panel.locator(".live-model-status")).toHaveText("Reconnecting", { timeout: 3_000 });
  await expect(panel.locator(".live-model-state")).toHaveText("Lost contact with the reviewer");
  await expect(panel.locator(".live-model-error")).toContainText("Reconnecting automatically");
  await expect(panel.locator(".live-draft-summary-text")).toHaveText("Working summary.");

  failing = false;
  payload = { ...payload, content: '{"summary":"Recovered summary."}', lastActivityAt: Date.now() };
  await expect(panel.locator(".live-model-status")).toHaveText("Drafting", { timeout: 3_000 });
  await expect(panel.locator(".live-model-error")).toHaveCount(0);
  await expect(panel.locator(".live-draft-summary-text")).toHaveText("Recovered summary.");
});

test("live draft and status card stay readable without horizontal overflow on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const longToken = "a".repeat(220);
  const payload = snapshot({
    content: JSON.stringify({
      summary: "Retries can charge the same order twice.",
      findings: [{
        path: "src/retry.ts", line: 42, side: "RIGHT", severity: "P1", title: "Duplicate charge",
        body: `The retry key changes per attempt: ${longToken}`,
        suggestion: `const key = "${longToken}";`,
      }],
      diagram: null,
      draftTests: null,
    }),
  });
  const panel = await openLive(page, () => payload);

  await expect(panel.locator(".live-model-status")).toHaveText("Drafting");
  await expect(panel.locator(".live-draft-summary-text")).toBeVisible();
  await expect(panel.locator(".live-draft-finding")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  for (const selector of [".live-now", ".live-review-file-list", ".live-review-draft"]) {
    const box = await panel.locator(selector).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(375);
  }
  await expect(panel.locator(".live-now")).not.toContainText(longToken);
  await expect(panel.locator(".live-review-draft")).toContainText(longToken);
  await expectNoReasoningLeak(page, "PRIVATE_MOBILE_REASONING_SENTINEL");
});

test("the PR overview links to the Live tab without embedding model output", async ({ page }) => {
  await openLive(page, () => snapshot());
  await page.goto("/?review=demo-1&tab=overview");
  const overview = page.locator("#overview-panel-demo-1");
  await expect(overview.getByRole("heading", { name: "Reviewer activity" })).toHaveCount(0);
  await expect(overview.locator(".live-note, .live-raw")).toHaveCount(0);
  await overview.getByRole("button", { name: "Open live output" }).click();
  await expect(page.getByRole("tab", { name: "Live" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#live-panel-demo-1").getByRole("heading", { name: "Reviewer activity" })).toBeVisible();
});
