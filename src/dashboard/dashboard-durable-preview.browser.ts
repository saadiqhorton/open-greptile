import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// Guards for the Pi Durable preview guard: a review whose worker run had
// `durablePreview` set is read-only. The inbox must leave it out of bulk publish
// eligibility and the detail pane must say publishing is disabled instead of
// offering the button. Both components are driven from mocked history and review
// payloads, so the file does not depend on the demo fixtures.

const PREVIEW_ID = "durable-preview-7";
const CONTROL_ID = "durable-control-8";
const PREVIEW_NOTICE = "Pi Durable preview. Publishing is disabled for this review.";

const now = Date.UTC(2026, 0, 15, 9, 30);

/** One completed, unpublished, finding-bearing job in the demo history shape. */
function job(id: string, number: number, title: string, preview: boolean) {
  return {
    id,
    owner: "acme",
    repo: "api",
    number,
    head: `c0ffee${String(number).padStart(34, "0")}`,
    status: "completed",
    findingCount: 2,
    generation: 1,
    attempts: 1,
    createdAt: now - number * 60_000,
    updatedAt: now - number * 30_000,
    title,
    author: "octocat",
    changedFiles: 3,
    baseBranch: "main",
    ...(preview ? { durablePreview: true } : {}),
  };
}

/** A review body for `GET /api/reviews/:id`; the preview one is what the worker marks when the run was durable. */
function review(preview: boolean) {
  return {
    summary: "Tighten the request parser and cover the retry path.",
    verdict: "findings",
    confidence: 4,
    filesReviewed: 3,
    findings: [{
      path: "src/parser.ts",
      line: 42,
      severity: "P1",
      title: "Retry drops the last chunk",
      detail: "The retry path discards a partially read body.",
      side: "RIGHT" as const,
    }],
    outsideDiff: [],
    ...(preview ? { durablePreview: true } : {}),
  };
}

/**
 * Stub the inbox, both review payloads, the reviewed diff and merge status.
 * `publishCalls` collects the ids the dashboard asks the worker to publish.
 */
async function stubDashboard(page: Page, publishCalls: string[]) {
  await page.route("**/api/history*", (route) => route.fulfill({
    json: {
      jobs: [
        job(PREVIEW_ID, 7, "Durable preview change", true),
        job(CONTROL_ID, 8, "Control change", false),
      ],
      hasMore: false,
      worker: { mode: "preview", provider: "ollama", active: true, configured: true, demo: true },
    },
  }));
  await page.route(`**/api/reviews/${PREVIEW_ID}`, (route) => route.fulfill({ json: review(true) }));
  await page.route(`**/api/reviews/${CONTROL_ID}`, (route) => route.fulfill({ json: review(false) }));
  await page.route("**/api/reviews/**/files", (route) => route.fulfill({ json: { files: [], skipped: 0 } }));
  await page.route("**/api/merge-status/**", (route) => route.fulfill({ status: 404, json: { error: "not_found" } }));
  await page.route("**/api/publish", async (route) => {
    const body: unknown = route.request().postDataJSON();
    publishCalls.push(typeof body === "object" && body !== null && "id" in body ? String(body.id) : "malformed");
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/rerun", (route) => route.fulfill({ json: { ok: true } }));
}

const previewCheckbox = (page: Page) => page.getByRole("checkbox", { name: "Select acme/api #7" });
const controlCheckbox = (page: Page) => page.getByRole("checkbox", { name: "Select acme/api #8" });
const bulk = (page: Page) => page.getByRole("region", { name: "Bulk actions" });
const publishButton = (page: Page) => bulk(page).getByRole("button", { name: "Publish selected reviews" });
const detailPublish = (page: Page) => page.getByRole("button", { name: "Publish review" });

test("inbox bulk publish leaves a durable preview job out of eligibility", async ({ page }) => {
  const publishCalls: string[] = [];
  await stubDashboard(page, publishCalls);
  await page.goto("/");
  await expect(page.locator(".inbox-row")).toHaveCount(2);

  // The preview job alone is never publishable, so the action is disabled and says why.
  await previewCheckbox(page).check();
  await expect(page.locator(".selected-count")).toHaveText("1 selected");
  await expect(publishButton(page)).toBeVisible();
  await expect(publishButton(page)).toBeDisabled();
  await expect(publishButton(page)).toHaveAttribute("title", "No selected completed reviews with unpublished findings");

  // Adding the control job makes the action eligible; the preview job still must not be published.
  await controlCheckbox(page).check();
  await expect(page.locator(".selected-count")).toHaveText("2 selected");
  await expect(publishButton(page)).toBeEnabled();
  expect(publishCalls).toEqual([]);

  await publishButton(page).click();
  await expect.poll(() => publishCalls).toEqual([CONTROL_ID]);
  await expect(page.locator(".inbox-bulk-status")).toHaveText("Publish selected: 1 succeeded, 0 failed.");
  // The preview selection survives: the dashboard does not quietly drop it.
  await expect(previewCheckbox(page)).toBeChecked();
});

test("detail pane shows the durable preview notice and hides publish, while a control job shows it", async ({ page }) => {
  const publishCalls: string[] = [];
  await stubDashboard(page, publishCalls);
  await page.goto(`/?review=${PREVIEW_ID}`);
  await expect(page.locator(".pr-title")).toHaveText("Durable preview change");

  await expect(page.getByText(PREVIEW_NOTICE)).toBeVisible();
  await expect(detailPublish(page)).toHaveCount(0);

  // The same run's control job is a normal review: no notice, and the publish action is offered.
  await page.locator(`.inbox-row:has-text("#8") .inbox-row-main`).click();
  await expect(page.locator(".pr-title")).toHaveText("Control change");
  await expect(page.getByText(PREVIEW_NOTICE)).toHaveCount(0);
  await expect(detailPublish(page)).toBeVisible();
  expect(publishCalls).toEqual([]);
});

test("publishing is never requested for a durable preview job, including the bulk path", async ({ page }) => {
  const publishCalls: string[] = [];
  await stubDashboard(page, publishCalls);

  // Detail pane: no publish control exists in the selected review, and acting on the
  // pane's own buttons (rerun is present) never reaches the publish route.
  await page.goto(`/?review=${PREVIEW_ID}`);
  await expect(page.getByText(PREVIEW_NOTICE)).toBeVisible();
  const pane = page.getByRole("region", { name: "Selected pull request" });
  await expect(pane.getByRole("button", { name: /Publish/ })).toHaveCount(0);
  await pane.getByRole("button", { name: "Rerun review" }).click();
  await expect(page.getByText("Review queued.")).toBeVisible();
  expect(publishCalls).toEqual([]);

  // Bulk path: select both jobs, publish, and only the control id is ever sent.
  await previewCheckbox(page).check();
  await controlCheckbox(page).check();
  await publishButton(page).click();
  await expect.poll(() => publishCalls).toEqual([CONTROL_ID]);
  expect(publishCalls).not.toContain(PREVIEW_ID);

  // Selecting only the preview job after the fact still issues nothing, even under a forced click.
  await bulk(page).getByRole("button", { name: "Clear selection" }).click();
  await expect(bulk(page)).toHaveCount(0);
  await previewCheckbox(page).check();
  await expect(publishButton(page)).toBeDisabled();
  await publishButton(page).click({ force: true });
  await page.waitForTimeout(300);
  expect(publishCalls).toEqual([CONTROL_ID]);
});
