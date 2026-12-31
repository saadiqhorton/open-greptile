import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { showInbox } from "./browser-helpers";

// Screenshot baselines of the demo dashboard (P1-12). DM Sans and Space Mono are bundled, so text renders the same
// everywhere; the clock-dependent dates is masked. To accept an
// intended visual change, run `npm run test:browser -- dashboard-visual --update-snapshots` and
// commit the new PNGs.
const widths = [
  { name: "375", width: 375, height: 812 },
  { name: "900", width: 900, height: 900 },
  { name: "1440", width: 1440, height: 900 },
];

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(150);
}

const masks = (page: Page) => [page.locator("time"), page.locator("code, pre")];

for (const { name, width, height } of widths) {
  test(`inbox and review pane at ${name}px match the baseline`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/");
    await showInbox(page);
    await expect(page.locator(".inbox-row")).toHaveCount(20);
    await expect(page.getByRole("tab", { name: /Findings/ })).toBeVisible();
    // The readiness band fills in from its own request; wait for it so the frame is complete.
    await expect(page.locator(".merge-gate").first().locator(".badge")).not.toHaveText(/Checking|Unavailable/);
    await settle(page);
    await expect(page).toHaveScreenshot(`inbox-${name}.png`, { mask: masks(page), maxDiffPixelRatio: 0.03 });
  });
}

test("first-run empty state at 1440px matches the baseline", async ({ page }) => {
  await page.route("**/api/history*", (route) => route.fulfill({ json: { jobs: [], hasMore: false, worker: { demo: true, configured: false, active: true } } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "No reviews yet" })).toBeVisible();
  await settle(page);
  await expect(page).toHaveScreenshot("first-run-1440.png", { maxDiffPixelRatio: 0.03 });
});

// The findings view: header, readiness band, summary and the finding cards, at desktop and at the 390 px mobile reference.
// The desktop frame is 1520 px wide, not 1440: at 1440 the PR title sits within a pixel of its wrap point, so it wraps
// under one machine's text rendering and not another's. The file name keeps "1440" as the desktop label.
for (const { name, width, height } of [{ name: "1440", width: 1520, height: 900 }, { name: "390", width: 390, height: 844 }]) {
  test(`findings view at ${name}px matches the baseline`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/?review=demo-1");
    await expect(page.locator(".finding-card").first()).toBeVisible();
    await expect(page.locator(".merge-gate").first().locator(".badge")).not.toHaveText("Checking…");
    await settle(page);
    await expect(page).toHaveScreenshot(`findings-${name}.png`, { mask: masks(page), maxDiffPixelRatio: 0.03 });
  });
}

// The code view: file tree, unified diff with two number columns and the anchored finding.
for (const { name, width, height } of [{ name: "1440", width: 1520, height: 900 }, { name: "390", width: 390, height: 844 }]) {
  test(`code view at ${name}px matches the baseline`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/?review=demo-1&tab=diff");
    await expect(page.locator(".diff-panel .diff-file").first()).toBeVisible();
    await expect(page.locator(".diff-panel .diff-row").first()).toBeVisible();
    await settle(page);
    await expect(page).toHaveScreenshot(`code-${name}.png`, { mask: masks(page), maxDiffPixelRatio: 0.03 });
  });
}
