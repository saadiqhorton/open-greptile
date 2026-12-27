import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { showInbox } from "./browser-helpers";

// Parity rows UI-4, UI-9, UI-13, UI-20 and UI-25, pressed for real in demo mode.
// demo-25 (billing #60) has findings and a diff. The tour uses demo-1: the journey tests rerun demo-0, which leaves it queued.

async function openReviewRoute(page: Page, route: string, title: string) {
  await page.goto(route);
  await showInbox(page);
  await expect(page.locator(".pr-title")).toHaveText(title);
}

test("select context mode adds a finding and a file header to the chat context", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
  await page.getByRole("tab", { name: /^Findings/ }).click();
  const select = page.getByRole("button", { name: "Select context" });
  await select.click();
  await expect(select).toHaveAttribute("aria-pressed", "true");

  await page.locator(".finding-card").first().locator(".finding-body").click();
  await page.getByRole("tab", { name: /^Code/ }).click();
  await expect(page.locator(".diff-file-head").first()).toBeVisible();
  await page.locator(".diff-file-head").first().click();

  await page.getByRole("tab", { name: "Chat" }).click();
  await expect(page.getByRole("list", { name: "Chat context" }).locator("li")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(select).toHaveAttribute("aria-pressed", "false");
});

test("the code tour shows the changed code beside each step", async ({ page }) => {
  await page.goto("/?review=demo-1&tab=tour");
  await page.getByRole("button", { name: /^(Generate code tour|Regenerate tour)$/ }).click();
  const section = page.locator(".tour-section[data-path]").first();
  await expect(section).toBeVisible();
  await expect(section.locator(".tour-step-code")).toBeVisible();
  expect(await section.locator(".tour-code-row").count()).toBeGreaterThan(0);
});

test("Control+A selects every shown pull request outside a text field", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
  await page.locator(".inbox-head-row span[title='Pull request']").click();
  await page.keyboard.press("Control+A");
  await expect(page.getByRole("checkbox", { name: "Select all shown pull requests" })).toBeChecked();
  await expect(page.locator(".inbox-row").first().locator(".row-check")).toBeChecked();
});

test("Left and Right move between tour steps", async ({ page }) => {
  await page.goto("/?review=demo-1&tab=tour");
  await page.getByRole("button", { name: /^(Generate code tour|Regenerate tour)$/ }).click();
  const steps = page.getByRole("group", { name: "Tour steps" }).getByRole("status");
  await expect(steps).toHaveText(/^Step 1 of \d+$/);
  await page.keyboard.press("ArrowRight");
  await expect(steps).toHaveText(/^Step 2 of \d+$/);
  await page.keyboard.press("ArrowLeft");
  await expect(steps).toHaveText(/^Step 1 of \d+$/);
});

test("Shift+O switches the inbox between open and closed pull requests", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
  const open = page.getByRole("button", { name: /^Open/ });
  const closed = page.getByRole("button", { name: /^Closed/ });
  await expect(open).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Shift+O");
  await expect(closed).toHaveAttribute("aria-pressed", "true");
  await expect(open).toHaveAttribute("aria-pressed", "false");
});
