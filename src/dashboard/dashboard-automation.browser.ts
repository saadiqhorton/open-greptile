import { expect, test } from "@playwright/test";
import { showInbox } from "./browser-helpers";
import { openSettingsSection } from "./settings-nav";

// Phase 2 turns the reviewer into an automation: it reports stage timings, says
// why it skipped a pull request, and can show what its policy would post.

test("a filtered pull request shows the rule that skipped it", async ({ page }) => {
  await page.goto("/");
  await showInbox(page);
  const row = page.locator(".inbox-row", { hasText: "northstar/billing#137" });
  await expect(row.locator(".inbox-status")).toContainText("Filtered");
  await expect(row.locator(".inbox-row-byline")).toContainText("reason: author: dependabot[bot]");

  await row.locator(".inbox-row-main").click();
  const pane = page.locator(".review-pane");
  await expect(pane).toContainText("Not reviewed · author: dependabot[bot]");
  // A filtered row offers a rerun, and no findings or publish action.
  await expect(pane.getByRole("button", { name: "Rerun review" })).toBeVisible();
  await expect(pane.getByRole("button", { name: "Publish review" })).toHaveCount(0);
});

test("the stats endpoint reports p50 and p95 stage timings and no source", async ({ request }) => {
  const response = await request.get("/api/stats");
  expect(response.status()).toBe(200);
  const stats = await response.json() as {
    demo?: boolean; reviews: number; slowReviews: number; slowMs: number;
    stages: Record<string, { p50?: number; p95?: number }>;
  };
  expect(stats.demo).toBe(true);
  expect(stats.reviews).toBe(12);
  expect(stats.slowMs).toBe(180_000);
  for (const stage of ["fetch", "index", "model", "publish", "total"]) {
    expect(stats.stages[stage].p50, stage).toBeGreaterThan(0);
    expect(stats.stages[stage].p95, stage).toBeGreaterThanOrEqual(stats.stages[stage].p50!);
  }
  expect(stats.stages.total.p95).toBeLessThan(stats.slowMs);
  expect(JSON.stringify(stats)).not.toMatch(/src\/|diff --git|findings/);
});

test("the rule tester shows what would be posted for a sample diff", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  await openSettingsSection(page, "Rule tester");
  await page.getByRole("button", { name: "Test this diff" }).click();

  const preview = page.getByRole("region", { name: "What would be posted" });
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("src/orders/reconcile.ts");
  await expect(preview).toContainText("Minimum severity P1");
  await expect(preview).toContainText("Comment types logic, syntax");
  await expect(preview).toContainText("Never use floating point arithmetic for money.");

  // P2 is below the severity the rule sets, style comments are off, and the
  // posted sample is shown exactly as GitHub would receive it.
  const samples = preview.locator(".policy-samples");
  await expect(samples).toContainText("below the minimum severity P1");
  await expect(samples).toContainText("style comments are turned off");
  await expect(samples).toContainText("P1 · logic");
  await expect(preview.locator(".policy-comment")).toContainText("**P0 · Sample finding**");
});
