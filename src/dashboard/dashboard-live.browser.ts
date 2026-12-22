import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// Live AI output puts the current activity, readable model notes and the
// structured review draft first. Reasoning only surfaces as complete prose
// notes; code, escapes and partial lines stay behind the collapsed raw trace. The worker route is mocked so every phase and failure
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

test("live output shows the current activity, readable notes and a structured Live draft instead of fragments", async ({ page }) => {
  let payload = snapshot();
  const panel = await openLive(page, () => payload);

  // Default view answers what work is happening now, with stage and context.
  await expect(panel.locator(".live-model-status")).toHaveText("Waiting");
  await expect(panel.locator(".live-now")).toContainText("stage 4 of 6 · run the ai review");
  await expect(panel.locator(".live-elapsed")).toBeVisible();
  await expect(panel.locator(".live-model-context")).toHaveText("Attempt 2");
  await expect(panel.locator(".live-model-state")).toHaveText("Waiting for the model");
  await expect(panel.locator(".live-draft")).toHaveCount(0);
  await expect(panel.locator(".live-raw")).toHaveCount(0);

  // An unfinished reasoning sentence is held back; the notes explain what to expect.
  payload = { ...payload, phase: "reasoning", reasoning: "Checking the retry path" };
  await expect(panel.locator(".live-model-status")).toHaveText("Analyzing");
  await expect(panel.locator(".live-model-state")).toHaveText("Reading the change");
  await waitForRawChars(panel, payload);
  await expect(panel.locator(".live-notes-empty")).toBeVisible();
  await expect(panel.locator(".live-notes")).not.toContainText("Checking the retry path");
  await expect(panel.locator(".live-draft")).toHaveCount(0);

  // Complete prose becomes a timestamped note; fenced code and escaped strings never do.
  payload = {
    ...payload,
    reasoning: "Checking the retry path in `src/retry.ts`. Next we inspect the ledger write.\n\n```ts\nconst key = `order:${id}`;\n```\n\nfixture: \"a\\nb\"\nThe ledger write happens after",
  };
  await waitForRawChars(panel, payload);
  await expect(panel.locator(".live-note")).toHaveCount(1);
  await expect(panel.locator(".live-note-text")).toHaveText("Checking the retry path in src/retry.ts. Next we inspect the ledger write.");
  await expect(panel.locator(".live-note-text code")).toHaveText("src/retry.ts");
  await expect(panel.locator(".live-note")).toHaveAttribute("data-latest", "true");
  await expect(panel.locator(".live-files code")).toHaveText(["retry.ts"]);
  await expect(panel.locator(".live-notes")).not.toContainText("const key");
  await expect(panel.locator(".live-notes")).not.toContainText("\\n");
  await expect(panel.locator(".live-notes")).not.toContainText("The ledger write happens after");
  await expect(panel.locator(".live-draft")).toHaveCount(0);
  await expect(panel.locator(".live-raw-body")).toBeHidden();

  // The final stream is parsed into a draft only as complete fields arrive.
  payload = { ...payload, phase: "content", content: '{"summary":"Retried orders can be ' };
  await expect(panel.locator(".live-model-status")).toHaveText("Drafting");
  await expect(panel.locator(".live-model-state")).toHaveText("Writing the review");
  await expect(panel.locator(".live-draft")).toHaveCount(0);
  await expect(panel.locator(".live-now")).not.toContainText('{"summary"');
  await expect(panel.locator(".live-now")).not.toContainText("Retried orders");

  payload = { ...payload, content: '{"summary":"Retried orders can be charged twice. The retry' };
  await expect(panel.locator(".live-draft")).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Live draft" })).toBeVisible();
  await expect(panel.locator(".live-draft-summary-text")).toHaveText("Retried orders can be charged twice.");
  await expect(panel.locator(".live-draft")).not.toContainText('{"summary"');
  await expect(panel.locator(".live-draft")).not.toContainText("The retry");

  // Finding fields populate their own cards as each JSON field closes.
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
  await expect(panel.locator(".live-model-state")).toHaveText("Writing the review · 1 finding so far");

  payload = {
    ...payload,
    content: JSON.stringify({
      summary: "Retried orders can be charged twice.",
      findings: [
        {
          path: "src/retry.ts", line: 42, side: "RIGHT", severity: "P1", title: "Duplicate charge",
          body: "The retry uses a new idempotency key.", suggestion: "const key = `order:${order.id}`;",
        },
        {
          path: "src/orders.ts", line: 18, side: "RIGHT", severity: "P2", title: "Missing audit log",
          body: "The retry path skips the audit entry.", suggestion: "await recordRetry(order.id);",
        },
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
  await expect(panel.locator(".live-draft-finding-suggestion").first()).toContainText("const key = `order:${order.id}`;");
  const visibleDraft = await panel.locator(".live-draft").innerText();
  expect(visibleDraft.split("Retried orders can be charged twice.").length - 1).toBe(1);
  expect(visibleDraft).not.toContain('{"summary"');
  expect(visibleDraft).not.toContain('"findings"');
  expect(visibleDraft).not.toContain('"body"');
  await expect(panel.locator(".live-model-entry")).toHaveCount(0);
});

test("repair attempts, truncation, and the collapsed raw trace stay safe and escaped", async ({ page }) => {
  const initialSummary = 'Initial draft <img src=x onerror="window.__pwned=\'content\'"> is unsafe.';
  let payload = snapshot({
    phase: "content",
    content: JSON.stringify({ summary: initialSummary, findings: [], diagram: null, draftTests: null }),
    truncated: true,
  });
  const panel = await openLive(page, () => payload);

  await expect(panel.locator(".live-draft-summary-text")).toHaveText(initialSummary);
  await expect(panel.locator(".live-model-truncated")).toContainText("Earlier output was trimmed");
  await expect(panel.locator("img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: string }).__pwned)).toBeUndefined();

  // A validation failure clears the draft and explains the repair phase.
  payload = snapshot({ phase: "repairing", repairAttempt: 1, startedAt: payload.startedAt });
  await expect(panel.locator(".live-model-status")).toHaveText("Repairing");
  await expect(panel.locator(".live-model-state")).toHaveText("Rewriting a rejected response");
  await expect(panel.locator(".live-now")).toContainText("repair attempt 1");
  await expect(panel.locator(".live-model-context")).toContainText("repair 1");
  await expect(panel.locator(".live-draft")).toHaveCount(0);
  await expect(panel.locator(".live-model-truncated")).toHaveCount(0);

  // Corrected reasoning streams again, but remains secondary behind the disclosure.
  const repairedReasoning = 'Checking <script>window.__pwned=\'reasoning\'</script> the schema field.\n\nStill working';
  payload = { ...payload, phase: "reasoning", reasoning: repairedReasoning };
  await expect(panel.locator(".live-model-status")).toHaveText("Analyzing");
  await expect(panel.locator(".live-model-state")).toHaveText("Reading the change");
  await expect(panel.locator(".live-model-context")).toContainText("repair 1");
  await expect(panel.locator(".live-note-repair")).toHaveText(/Repair attempt 1 started/);
  // The script-laden line reads as code, so it never becomes a note.
  await expect(panel.locator(".live-notes")).not.toContainText("Checking");
  await expect(panel.locator(".live-notes script")).toHaveCount(0);
  await expect(panel.locator(".live-draft")).toHaveCount(0);

  const repairedContent = JSON.stringify({ summary: "Corrected summary.", findings: [], diagram: null, draftTests: null });
  payload = { ...payload, phase: "content", content: repairedContent };
  await expect(panel.locator(".live-model-status")).toHaveText("Drafting");
  await expect(panel.locator(".live-draft-summary-text")).toHaveText("Corrected summary.");

  // Raw streams live behind the collapsed disclosure, with escapes intact and no injected elements.
  await expect(panel.locator(".live-raw-body")).toBeHidden();
  await panel.locator(".live-raw summary").click();
  await expect(panel.locator(".live-raw-body")).toBeVisible();
  await expect(panel.locator(".live-raw-section h5")).toHaveText([
    "Reasoning · repair attempt 1",
    "Response · repair attempt 1",
  ]);
  await expect(panel.locator(".live-raw-text")).toHaveText([repairedReasoning, repairedContent]);
  await expect(panel.locator(".live-raw-text").first()).toContainText("Still working");
  await expect(panel.locator(".live-raw-body script, .live-raw-body img")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: string }).__pwned)).toBeUndefined();
  await panel.locator(".live-raw summary").click();
  await expect(panel.locator(".live-raw-body")).toBeHidden();
});

test("live output recovers from a polling error without losing the draft", async ({ page }) => {
  let failing = false;
  let payload = snapshot({ phase: "content", content: '{"summary":"Working summary."}' });
  const panel = await openLive(page, () => payload, { fail: () => failing });

  await expect(panel.locator(".live-model-status")).toHaveText("Drafting");
  await expect(panel.locator(".live-draft-summary-text")).toHaveText("Working summary.");

  failing = true;
  await expect(panel.locator(".live-model-status")).toHaveText("Reconnecting", { timeout: 3_000 });
  await expect(panel.locator(".live-model-state")).toHaveText("Lost contact with the worker");
  await expect(panel.locator(".live-model-error")).toContainText("Retrying automatically");
  await expect(panel.locator(".live-draft-summary-text")).toHaveText("Working summary.");

  failing = false;
  payload = { ...payload, content: '{"summary":"Recovered summary."}' };
  await expect(panel.locator(".live-model-status")).toHaveText("Drafting", { timeout: 3_000 });
  await expect(panel.locator(".live-model-error")).toHaveCount(0);
  await expect(panel.locator(".live-draft-summary-text")).toHaveText("Recovered summary.");
});

test("live draft and status card stay readable without horizontal overflow on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const longToken = "a".repeat(220);
  const payload = snapshot({
    phase: "content",
    reasoning: `Checked the new retry contract. ${longToken}`,
    content: JSON.stringify({
      summary: "Retries can charge the same order twice.",
      findings: [{
        path: "src/retry.ts",
        line: 42,
        side: "RIGHT",
        severity: "P1",
        title: "Duplicate charge",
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
  await expect(panel.locator(".live-raw-body")).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  for (const selector of [".live-now", ".live-draft-finding"]) {
    const box = await panel.locator(selector).boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(375);
  }
  await expect(panel.locator(".live-now")).not.toContainText(longToken);

  await panel.locator(".live-raw summary").click();
  await expect(panel.locator(".live-raw-text")).toHaveCount(2);
  await expect(panel.locator(".live-raw-text").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await expect(panel.locator(".live-model-entry")).toHaveCount(0);
});

for (const viewport of [{ name: "desktop", width: 1280, height: 800 }, { name: "phone", width: 390, height: 844 }]) {
  test(`the model notes toggle stays put while notes stream in (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const lines = Array.from({ length: 60 }, (_, index) => index % 2
      ? `The idempotency key is rebuilt on attempt ${index}, so this order may be charged twice.`
      : `Checking how \`src/retry-${index}.ts\` handles retry ${index} before the ledger write commits.`);
    let count = 7;
    const panel = await openLive(page, () => snapshot({ phase: "reasoning", reasoning: `${lines.slice(0, count).join("\n")}\nStill reading` }));

    // Each poll adds one note, so the list below the toggle keeps changing.
    await page.route("**/api/reviews/demo-1/live", async (route) => {
      count = Math.min(lines.length, count + 1);
      await route.fulfill({ json: { ...snapshot({ phase: "reasoning", reasoning: `${lines.slice(0, count).join("\n")}\nStill reading` }), updatedAt: Date.now() } });
    });

    const toggle = panel.getByRole("button", { name: /^Model notes/ });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toContainText("Show all");
    await toggle.scrollIntoViewIfNeeded();
    const target = await toggle.boundingBox();
    expect(target!.height).toBeGreaterThanOrEqual(40);

    const sampleStable = async (expanded: boolean) => {
      const start = Number(await panel.locator(".live-notes-count").innerText());
      const reference = await toggle.boundingBox();
      for (let sample = 0; sample < 8; sample++) {
        await page.waitForTimeout(400);
        const box = await toggle.boundingBox();
        expect(Math.abs(box!.y - reference!.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(box!.x - reference!.x)).toBeLessThanOrEqual(1);
        expect(Math.abs(box!.height - reference!.height)).toBeLessThanOrEqual(1);
        await expect(toggle).toHaveAttribute("aria-expanded", String(expanded));
      }
      // Notes really did arrive during the sample window.
      expect(Number(await panel.locator(".live-notes-count").innerText())).toBeGreaterThan(start + 2);
    };

    await sampleStable(false);
    await expect(panel.locator(".live-note")).toHaveCount(5);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle).toContainText("Show recent");
    const total = Number(await panel.locator(".live-notes-count").innerText());
    expect(await panel.locator(".live-note").count()).toBeGreaterThanOrEqual(total);

    // Expanded stays expanded across polls, and the toggle still does not move.
    await sampleStable(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(panel.locator(".live-note")).toHaveCount(5);
  });
}

test("the PR overview links to the Live tab instead of embedding the model output", async ({ page }) => {
  await openLive(page, () => snapshot({ phase: "reasoning", reasoning: "Reading the change in api.ts. The auth check looks correct." }));
  await page.goto("/?review=demo-1&tab=overview");
  const overview = page.locator("#overview-panel-demo-1");
  await expect(overview.getByRole("heading", { name: "Live model output" })).toHaveCount(0);
  await expect(overview.locator(".live-note")).toHaveCount(0);
  await overview.getByRole("button", { name: "Open live output" }).click();
  await expect(page.getByRole("tab", { name: "Live" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#live-panel-demo-1").getByRole("heading", { name: "Live model output" })).toBeVisible();
});

test("expanded model notes stay in view, follow the newest note, and can jump back to it", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const lines = Array.from({ length: 60 }, (_, index) => `The idempotency key is rebuilt on attempt ${index}, so this order may be charged twice.`);
  let count = 20;
  const panel = await openLive(page, () => {
    count = Math.min(lines.length, count + 1);
    return snapshot({ phase: "reasoning", reasoning: `${lines.slice(0, count).join("\n")}\nStill reading` });
  });

  const toggle = panel.getByRole("button", { name: /^Model notes/ });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const list = panel.locator(".live-notes-list");
  const atBottom = () => list.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight < 2);
  await expect.poll(atBottom).toBe(true);
  const newest = await panel.locator(".live-note").last().boundingBox();
  const viewport = await list.boundingBox();
  expect(newest!.y + newest!.height).toBeLessThanOrEqual(viewport!.y + viewport!.height + 1);

  // Reading older notes stops the follow and offers a way back to the newest.
  await list.evaluate((node) => { node.scrollTop = 0; });
  const jump = panel.getByRole("button", { name: "Jump to latest" });
  await expect(jump).toBeVisible();
  const notesAtScroll = await panel.locator(".live-note").count();
  await page.waitForTimeout(1500);
  expect(await panel.locator(".live-note").count()).toBeGreaterThan(notesAtScroll);
  expect(await list.evaluate((node) => node.scrollTop)).toBe(0);

  await jump.click();
  await expect(jump).toBeHidden();
  await expect.poll(atBottom).toBe(true);
});
