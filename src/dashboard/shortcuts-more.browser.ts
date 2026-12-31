import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { showInbox } from "./browser-helpers";

// Parity rows UI-16, UI-27 and UI-29, pressed for real in demo mode.
// demo-0 (billing #142) has two findings inside its diff and one outside it, and a five-file diff. demo-25 (billing #60)
// has findings and an inbox. Both are read-only here: nothing is published or rerun.

async function openReviewRoute(page: Page, route: string, title: string) {
  await page.goto(route);
  await showInbox(page);
  await expect(page.locator(".pr-title")).toHaveText(title);
}

test.describe("shortcuts that act on the focused item", () => {
  test.beforeEach(async ({ context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  });

  test("F copies the focused finding's fix prompt and shows the same confirmation as its button", async ({ page }) => {
    await openReviewRoute(page, "/?review=demo-0", "A retried order can be charged twice");
    await page.getByRole("tab", { name: /^Findings/ }).click();
    const card = page.locator("#review-panel-demo-0 .finding-card").first();
    const title = await card.locator(".finding-title").textContent();
    await card.focus();

    await page.keyboard.press("f");

    await expect(page.locator(".review-detail .success-message")).toHaveText("Fix prompt copied.");
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain(title ?? "");
    expect(copied).toContain("Verify the review findings against the current code");
  });

  test("F copies the fix prompt of a finding anchored in the diff", async ({ page }) => {
    await page.goto("/?review=demo-0&tab=diff");
    await showInbox(page);
    const panel = page.locator("#diff-panel-demo-0");
    await expect(panel.locator(".diff-file").first()).toBeVisible({ timeout: 15_000 });
    const card = panel.locator(".diff-lines .finding-card").first();
    await expect(card).toBeVisible();
    const title = await card.locator(".finding-title").textContent();
    await card.focus();

    await page.keyboard.press("f");

    await expect(page.locator(".review-detail .success-message")).toHaveText("Fix prompt copied.");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(title ?? "");
  });

  test("Space selects and deselects the focused pull request row, and Enter still opens it", async ({ page }) => {
    await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
    const row = page.locator(".inbox-row").first();
    const check = row.locator(".row-check");
    const main = row.locator(".inbox-row-main");
    await expect(check).not.toBeChecked();

    await main.focus();
    await page.keyboard.press(" ");

    await expect(check).toBeChecked();
    await expect(row).toHaveAttribute("data-checked", "true");
    await expect(main).toBeFocused();

    await page.keyboard.press(" ");
    await expect(check).not.toBeChecked();
    await expect(row).toHaveAttribute("data-checked", "false");

    await page.keyboard.press("Enter");
    await expect(main).toHaveAttribute("aria-pressed", "true");
    await expect(check).not.toBeChecked();
  });

  test("Up and Down scroll the diff while focus is in it, and the file tree keeps its own arrows", async ({ page }) => {
    // A short window makes the five-file diff taller than the review pane, so there is something to scroll.
    await page.setViewportSize({ width: 1440, height: 480 });
    await page.goto("/?review=demo-0&tab=diff");
    await showInbox(page);
    const panel = page.locator("#diff-panel-demo-0");
    await expect(panel.locator(".diff-file").first()).toBeVisible({ timeout: 15_000 });
    const pane = page.locator(".review-pane");
    const scrollTop = () => pane.evaluate((node) => node.scrollTop);
    expect(await pane.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);

    // Focus in the file tree: ArrowDown moves the selected file and leaves the diff where it is.
    const items = page.locator(".diff-tree-item");
    await items.first().focus();
    await page.keyboard.press("ArrowDown");
    await expect(items.nth(1)).toBeFocused();
    await expect(items.nth(1)).toHaveAttribute("aria-selected", "true");
    expect(await scrollTop()).toBe(0);

    // Focus in the diff content: ArrowDown scrolls the pane down and ArrowUp scrolls it back.
    await page.locator(".diff-file-toggle").first().focus();
    const before = await scrollTop();
    await page.keyboard.press("ArrowDown");
    await expect.poll(scrollTop).toBeGreaterThan(before);
    const down = await scrollTop();
    await page.keyboard.press("ArrowUp");
    await expect.poll(scrollTop).toBeLessThan(down);
    await expect(items.nth(1)).toHaveAttribute("aria-selected", "true");
  });
});
