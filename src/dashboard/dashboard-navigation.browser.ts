import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// T08: deep links (page, review and tab in the URL) and inbox pagination.
// Uses read-only demo fixtures: 26 jobs, and demo-25 (billing #60) is on page two.

const params = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);

test("the history API pages jobs with a bounded limit", async ({ request }) => {
  const first = await (await request.get("/api/history")).json() as { jobs: Array<{ id: string }>; hasMore: boolean };
  expect(first.jobs).toHaveLength(20);
  expect(first.hasMore).toBe(true);
  expect(first.jobs[0].id).toBe("demo-0");

  const all = await (await request.get("/api/history?limit=40")).json() as { jobs: Array<{ id: string }>; hasMore: boolean };
  expect(all.jobs).toHaveLength(26);
  expect(all.hasMore).toBe(false);
  expect(all.jobs.slice(0, 20).map((job) => job.id)).toEqual(first.jobs.map((job) => job.id));

  for (const limit of ["0", "-5", "abc", "2.5", ""]) {
    expect((await (await request.get(`/api/history?limit=${limit}`)).json()).jobs).toHaveLength(20);
  }
  const capped = await (await request.get("/api/history?limit=100000")).json() as { jobs: unknown[]; hasMore: boolean };
  expect(capped.jobs).toHaveLength(26);
  expect(capped.hasMore).toBe(false);
});

test("load more appends older reviews and keeps keyboard focus", async ({ page }) => {
  await page.goto("/");
  const rows = page.locator(".inbox-row");
  await expect(rows).toHaveCount(20);
  await expect(page.locator(".inbox-heading p")).toHaveText("20 of 20 reviews");
  await expect(rows.filter({ hasText: "northstar/billing#60" })).toHaveCount(0);

  const loadMore = page.getByRole("button", { name: "Load more reviews" });
  await expect(loadMore).toHaveClass("button secondary");
  await loadMore.click();
  await expect(rows).toHaveCount(26);
  await expect(page.locator(".inbox-heading p")).toHaveText("26 of 26 reviews");
  await expect(loadMore).toHaveCount(0);
  // Focus moves to the first newly loaded row.
  await expect(rows.nth(20).locator(".inbox-row-main")).toBeFocused();
  await expect(rows.nth(25)).toContainText("northstar/billing#60");

  // Loaded pages stay loaded across the 5 s poll.
  await page.waitForTimeout(5500);
  await expect(rows).toHaveCount(26);
  // Search applies to every loaded page.
  await page.getByRole("searchbox", { name: "Search reviews" }).fill("#60");
  await expect(rows).toHaveCount(1);
});

test("a deep link restores an older review and its tab after reload", async ({ page }) => {
  await page.goto("/?review=demo-25&tab=chat");
  await expect(page.locator(".pr-title")).toHaveText("Retry ledger sync after a lock timeout");
  // The inbox loaded page two to find the review.
  await expect(page.locator(".inbox-row")).toHaveCount(26);
  await expect(page.locator('.inbox-row[data-selected="true"]')).toContainText("northstar/billing#60");
  await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#chat-panel-demo-25")).toBeVisible();
  expect(params(page)).toEqual({ review: "demo-25", tab: "chat" });

  await page.reload();
  await expect(page.locator(".pr-title")).toHaveText("Retry ledger sync after a lock timeout");
  await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");

  // Tab changes rewrite the URL.
  await page.getByRole("tab", { name: /Code tour/ }).click();
  await expect.poll(() => params(page)).toEqual({ review: "demo-25", tab: "tour" });
  await page.getByRole("tab", { name: /Review/ }).click();
  await expect.poll(() => params(page)).toEqual({ review: "demo-25" });
  await page.getByRole("button", { name: "Ask in PR chat" }).first().click();
  await expect.poll(() => params(page)).toEqual({ review: "demo-25", tab: "chat" });
});

test("back and forward move between selected reviews and pages", async ({ page }) => {
  await page.goto("/?review=demo-1&tab=tour");
  await expect(page.locator(".pr-title")).toHaveText("Preserve query state across navigation");
  await expect(page.getByRole("tab", { name: /Code tour/ })).toHaveAttribute("aria-selected", "true");

  await page.getByRole("button", { name: /northstar\/billing #139/ }).click();
  await expect(page.locator(".pr-title")).toHaveText("Add ledger export for monthly close");
  expect(params(page)).toEqual({ review: "demo-2" });
  await expect(page.getByRole("tab", { name: /Review/ })).toHaveAttribute("aria-selected", "true");

  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  expect(params(page)).toEqual({ page: "settings" });
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");

  await page.goBack();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Review inbox");
  await expect(page.locator(".pr-title")).toHaveText("Add ledger export for monthly close");
  await page.goBack();
  await expect(page.locator(".pr-title")).toHaveText("Preserve query state across navigation");
  await expect(page.getByRole("tab", { name: /Code tour/ })).toHaveAttribute("aria-selected", "true");
  await page.goForward();
  await expect(page.locator(".pr-title")).toHaveText("Add ledger export for monthly close");

  // Returning from settings through the nav keeps the last review.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Reviews" }).click();
  expect(params(page)).toEqual({ review: "demo-2" });
  await expect(page.locator(".pr-title")).toHaveText("Add ledger export for monthly close");
});

test("an unknown or missing review falls back to the automatic selection", async ({ page }) => {
  await page.goto("/?review=no-such-job&tab=chat");
  const selected = page.locator('.inbox-row[data-selected="true"]');
  await expect(selected).toHaveCount(1);
  // Every page was searched before falling back.
  await expect(page.locator(".inbox-row")).toHaveCount(26);
  await expect.poll(() => params(page).review).not.toBe("no-such-job");
  expect(params(page).tab).toBeUndefined();

  await page.goto("/");
  await expect(selected).toHaveCount(1);
  await expect.poll(() => params(page).review).toMatch(/^demo-\d+$/);
  const id = params(page).review;
  await page.reload();
  await expect(selected).toHaveCount(1);
  expect(params(page).review).toBe(id);
});
