import { expect, test } from "@playwright/test";

// Parity UI behaviour pressed for real in demo mode, on demo-25 (demo-0 is rerun by the journey tests, which leaves it queued).

test("UI-23 R toggles the reviewed state of the hovered diff file", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?review=demo-25&tab=diff");
  const file = page.locator(".diff-file[data-path]").first();
  await expect(file).toBeVisible({ timeout: 15_000 });
  await expect(file).toHaveAttribute("data-reviewed", "false");

  await file.hover();
  await page.keyboard.press("r");
  await expect(file).toHaveAttribute("data-reviewed", "true");
  await expect(file.locator(".diff-file-reviewed")).toHaveText("Reviewed");
  await expect(page.locator(".diff-tree-item").first()).toHaveAttribute("data-reviewed", "true");

  await page.keyboard.press("r");
  await expect(file).toHaveAttribute("data-reviewed", "false");
  await expect(file.locator(".diff-file-reviewed")).toHaveCount(0);
});
