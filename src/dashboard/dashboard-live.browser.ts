import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// Live AI output is a readable activity view first; raw stream text is a
// secondary disclosure. The worker route is mocked so every phase and failure
// state can be driven deterministically in the demo dashboard.

interface LivePayload {
  stage: string;
  phase: "waiting" | "reasoning" | "content" | "repairing";
  reasoning: string;
  content: string;
  updatedAt: number;
  startedAt: number;
  stageStartedAt: number;
  attempt?: number;
  repairAttempt: number;
  active: boolean;
  truncated: boolean;
}

function snapshot(overrides: Partial<LivePayload> = {}): LivePayload {
  const now = Date.now();
  return {
    stage: "model",
    phase: "waiting",
    reasoning: "",
    content: "",
    updatedAt: now,
    startedAt: now - 5_000,
    stageStartedAt: now - 3_000,
    attempt: 2,
    repairAttempt: 0,
    active: true,
    truncated: false,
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

async function waitForRawChars(panel: ReturnType<Page["locator"]>, payload: LivePayload) {
  await expect(panel.locator(".live-raw-count"))
    .toHaveText(`${(payload.reasoning.length + payload.content.length).toLocaleString()} chars`);
}

test("live output shows readable current thoughts and draft prose instead of raw chunks", async ({ page }) => {
  let payload = snapshot();
  const panel = await openLive(page, () => payload);

  // Default view answers what is happening now.
  await expect(panel.locator(".live-model-status")).toHaveText("Waiting");
  await expect(panel.locator(".live-model-stage")).toContainText("Stage 4 of 6 · Run the AI review");
  await expect(panel.locator(".live-model-context")).toContainText("Elapsed");
  await expect(panel.locator(".live-model-context")).toContainText("Attempt 2");
  await expect(panel.locator(".live-now-empty")).toContainText("Waiting for the first complete sentence or paragraph");

  // Partial reasoning stays buffered; a completed sentence appears.
  payload = { ...payload, phase: "reasoning", reasoning: "Checking the retry path" };
  await expect(panel.locator(".live-model-status")).toHaveText("Live");
  await expect(panel.getByText("Model is thinking through the change…")).toBeVisible();
  await waitForRawChars(panel, payload);
  await expect(panel.locator(".live-now-text")).toHaveCount(0);
  await expect(panel.locator(".live-now")).not.toContainText("Checking the retry path");

  payload = { ...payload, reasoning: "Checking the retry path." };
  await expect(panel.locator(".live-now-text")).toHaveText("Checking the retry path.");
  await expect(panel.locator(".live-now-eyebrow")).toHaveText("Current thought");

  // A trailing partial sentence is held back, then complete paragraphs stay readable.
  payload = { ...payload, reasoning: "Checking the retry path. Next we inspect the " };
  await waitForRawChars(panel, payload);
  await expect(panel.locator(".live-now-text")).toHaveText("Checking the retry path.");
  await expect(panel.locator(".live-now")).not.toContainText("Next we inspect");

  payload = { ...payload, reasoning: "Checking the retry path. Next we inspect the ledger write.\n\nSecond paragraph explains the fix." };
  await expect(panel.locator(".live-now-text")).toHaveText("Second paragraph explains the fix.");
  await expect(panel.locator(".live-recent-text")).toHaveText(["Checking the retry path. Next we inspect the ledger write."]);

  // Streaming JSON is normalized into complete summary sentences, never raw tokens.
  payload = { ...payload, phase: "content", content: '{"summary":"Retried orders can be ' };
  await waitForRawChars(panel, payload);
  await expect(panel.locator(".live-model-state")).toContainText("Model is writing the review");
  await expect(panel.locator(".live-now")).not.toContainText('{"summary"');
  await expect(panel.locator(".live-now")).not.toContainText("Retried orders");

  payload = { ...payload, content: '{"summary":"Retried orders can be charged twice. The retry' };
  await expect(panel.locator(".live-now-text")).toHaveText("Retried orders can be charged twice.");
  await expect(panel.locator(".live-now-eyebrow")).toHaveText("Review draft · Summary");
  await expect(panel.locator(".live-now")).not.toContainText('{"summary"');
  await expect(panel.locator(".live-now")).not.toContainText("The retry");

  payload = {
    ...payload,
    content: JSON.stringify({
      summary: "Retried orders can be charged twice.",
      findings: [{ title: "Duplicate charge", body: "The retry uses a new idempotency key." }],
      diagram: null,
      draftTests: null,
    }),
  };
  await expect(panel.locator(".live-now-text")).toHaveText("The retry uses a new idempotency key.");
  await expect(panel.locator(".live-now-eyebrow")).toHaveText("Review draft · Finding detail");
  await expect(panel.locator(".live-recent-text")).toHaveText([
    "Second paragraph explains the fix.",
    "Retried orders can be charged twice.",
    "Duplicate charge",
  ]);
  await expect(panel.locator(".live-now")).not.toContainText('{"summary"');
  await expect(panel.locator(".live-recent")).not.toContainText('{"summary"');
  await expect(panel.locator(".live-now")).not.toContainText('"findings"');
  await expect(panel.locator(".live-recent")).not.toContainText('"findings"');
  const visible = (await panel.locator(".live-now, .live-recent").allTextContents()).join(" ");
  expect(visible.split("Retried orders can be charged twice.").length - 1).toBe(1);
  await expect(panel.locator(".live-model-entry")).toHaveCount(0);
});

test("repair attempts, truncation, and the expandable raw trace stay safe and escaped", async ({ page }) => {
  const initialSummary = 'Initial draft <img src=x onerror="window.__pwned=\'content\'"> is unsafe.';
  let payload = snapshot({
    phase: "content",
    content: JSON.stringify({ summary: initialSummary, findings: [], diagram: null, draftTests: null }),
    truncated: true,
  });
  const panel = await openLive(page, () => payload);

  await expect(panel.locator(".live-now-text")).toHaveText(initialSummary);
  await expect(panel.locator(".live-model-note").last()).toContainText("trimmed to keep this preview bounded");
  await expect(panel.locator("img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: string }).__pwned)).toBeUndefined();

  // A validation failure switches to a clear repair phase and clears the draft.
  payload = snapshot({ phase: "repairing", repairAttempt: 1, startedAt: payload.startedAt });
  await expect(panel.locator(".live-model-status")).toHaveText("Repairing");
  await expect(panel.locator(".live-model-state")).toContainText("Repair attempt 1");
  await expect(panel.locator(".live-model-context")).toContainText("Repair 1");
  await expect(panel.locator(".live-now-eyebrow")).toHaveText("Repairing draft");
  await expect(panel.locator(".live-now-empty")).toContainText("Waiting for the corrected response");
  await expect(panel.locator(".live-now-text")).toHaveCount(0);
  await expect(panel.locator(".live-model-note").last()).not.toContainText("trimmed");

  // The corrected reasoning and content stream in again; old reasoning stays labeled as a repair.
  const repairedReasoning = 'Checking <script>window.__pwned=\'reasoning\'</script> the schema field.\n\nStill working';
  payload = { ...payload, phase: "reasoning", reasoning: repairedReasoning };
  await expect(panel.locator(".live-model-status")).toHaveText("Live");
  await expect(panel.locator(".live-now-text")).toHaveText("Checking <script>window.__pwned='reasoning'</script> the schema field.");
  await expect(panel.locator(".live-model-context")).toContainText("Repair 1");

  const repairedContent = JSON.stringify({ summary: "Corrected summary.", findings: [], diagram: null, draftTests: null });
  payload = { ...payload, phase: "content", content: repairedContent };
  await expect(panel.locator(".live-now-text")).toHaveText("Corrected summary.");

  // Raw streams live behind the disclosure, with escapes intact and no injected elements.
  await expect(panel.locator(".live-raw-body")).toBeHidden();
  await panel.locator(".live-raw summary").click();
  await expect(panel.locator(".live-raw-body")).toBeVisible();
  await expect(panel.locator(".live-raw-section h5")).toHaveText([
    "Reasoning · repair attempt 1",
    "Model content · repair attempt 1",
  ]);
  await expect(panel.locator(".live-raw-text")).toHaveText([repairedReasoning, repairedContent]);
  await expect(panel.locator(".live-raw-text").first()).toContainText("Still working");
  await expect(panel.locator(".live-raw-body script, .live-raw-body img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: string }).__pwned)).toBeUndefined();
  await panel.locator(".live-raw summary").click();
  await expect(panel.locator(".live-raw-body")).toBeHidden();
});

test("live output recovers from a polling error without losing the panel", async ({ page }) => {
  let failing = false;
  let payload = snapshot({ phase: "content", content: '{"summary":"Working summary."}' });
  const panel = await openLive(page, () => payload, { fail: () => failing });

  await expect(panel.locator(".live-model-status")).toHaveText("Live");
  await expect(panel.locator(".live-now-text")).toHaveText("Working summary.");

  failing = true;
  await expect(panel.locator(".live-model-status")).toHaveText("Unavailable", { timeout: 3_000 });
  await expect(panel.locator(".live-model-error")).toContainText("Live model output unavailable");
  await expect(panel.locator(".live-model-state")).toContainText("Live model output is unavailable");

  failing = false;
  payload = { ...payload, content: '{"summary":"Recovered summary."}' };
  await expect(panel.locator(".live-model-status")).toHaveText("Live", { timeout: 3_000 });
  await expect(panel.locator(".live-model-error")).toHaveCount(0);
  await expect(panel.locator(".live-now-text")).toHaveText("Recovered summary.");
});

test("live output is readable and disclosed without horizontal overflow on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const longToken = "a".repeat(220);
  const payload = snapshot({
    phase: "content",
    reasoning: `Checked the new retry contract. ${longToken}`,
    content: JSON.stringify({
      summary: "Retries can charge the same order twice.",
      findings: [{ title: "Duplicate charge", body: `The retry key changes per attempt: ${longToken}` }],
      diagram: null,
      draftTests: null,
    }),
  });
  const panel = await openLive(page, () => payload);

  await expect(panel.locator(".live-now-text")).toBeVisible();
  await expect(panel.locator(".live-model-status")).toHaveText("Live");
  await expect(panel.locator(".live-raw-body")).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  const nowBox = await panel.locator(".live-now").boundingBox();
  expect(nowBox).not.toBeNull();
  expect(nowBox!.x + nowBox!.width).toBeLessThanOrEqual(375);

  await panel.locator(".live-raw summary").click();
  await expect(panel.locator(".live-raw-text")).toHaveCount(2);
  await expect(panel.locator(".live-raw-text").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await expect(panel.locator(".live-model-entry")).toHaveCount(0);
});
