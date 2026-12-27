import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { showInbox } from "./browser-helpers";

// Keyboard shortcuts pressed for real in demo mode. Uses read-only demo fixtures:
// demo-25 (billing #60) has findings and a chat tab, and the inbox lists the completed reviews first.

const SHORTCUT_KEYS = ["J / K", "H / L", "/", "⇧O", "⌘A", "⇧C", "⇧S", "F", "R", "← / →", "⌘B", "?"];

async function openReviewRoute(page: Page, route: string, title: string) {
  await page.goto(route);
  await showInbox(page);
  await expect(page.locator(".pr-title")).toHaveText(title);
}

function selectedTabIndex(tabs: Locator) {
  return tabs.evaluateAll((nodes) => nodes.findIndex((node) => node.getAttribute("aria-selected") === "true"));
}

function selectedRowIndex(rows: Locator) {
  return rows.evaluateAll((nodes) => nodes.findIndex((node) => node.getAttribute("data-selected") === "true"));
}

test("Shift+C switches the review view to Chat with PR", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
  const chatTab = page.getByRole("tab", { name: "Chat" });
  await expect(chatTab).toHaveAttribute("aria-selected", "false");
  await expect(page.getByLabel("Ask about this pull request")).toBeHidden();

  await page.keyboard.press("Shift+C");

  await expect(chatTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Ask about this pull request")).toBeVisible();
  await expect(page.locator("#chat-panel-demo-25")).toBeVisible();
});

test("the keyboard shortcuts menu opens with ? and lists every shortcut row", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
  const menu = page.getByRole("region", { name: "Keyboard shortcuts" });
  await expect(menu).toHaveCount(0);
  const menuButton = page.getByRole("button", { name: "Keyboard shortcuts" });
  await expect(menuButton).toHaveAttribute("aria-expanded", "false");

  await page.keyboard.press("?");

  await expect(menu).toBeVisible();
  await expect(menuButton).toHaveAttribute("aria-expanded", "true");
  await expect(menu.locator("dt")).toHaveText(SHORTCUT_KEYS);
  await expect(menu.locator("dd").first()).toHaveText("Next / previous pull request");

  await page.keyboard.press("?");
  await expect(menu).toHaveCount(0);
});

test("the keyboard shortcuts menu lists its rows when opened from the top bar", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
  await page.getByRole("button", { name: "Keyboard shortcuts" }).click();
  const menu = page.getByRole("region", { name: "Keyboard shortcuts" });
  await expect(menu.locator("dt")).toHaveText(SHORTCUT_KEYS);
});

test("the keyboard shortcuts menu lists only the global shortcuts on Settings", async ({ page }) => {
  await page.goto("/?page=settings");
  await expect(page.locator(".top-title")).toHaveText("Settings");
  await page.getByRole("button", { name: "Keyboard shortcuts" }).click();
  const menu = page.getByRole("region", { name: "Keyboard shortcuts" });
  await expect(menu.locator("dt")).toHaveText(["⌘B", "?"]);
});

test("the keyboard shortcuts menu drops chat shortcuts while the question box has focus", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25&tab=chat", "Retry ledger sync after a lock timeout");
  await page.getByRole("button", { name: "Keyboard shortcuts" }).click();
  const menu = page.getByRole("region", { name: "Keyboard shortcuts" });
  await expect(menu.locator("dt")).toHaveText(SHORTCUT_KEYS);

  await page.getByLabel("Ask about this pull request").focus();

  await expect(menu.locator("dt")).toHaveText(["⌘B", "?"]);
});

test("/ focuses the review search box", async ({ page }) => {
  await page.goto("/");
  await showInbox(page);
  const search = page.getByRole("searchbox", { name: "Search reviews" });
  await expect(search).not.toBeFocused();

  await page.keyboard.press("/");

  await expect(search).toBeFocused();
});

test("Control+B toggles the sidebar and keeps the state after reload", async ({ page }) => {
  await page.goto("/");
  await showInbox(page);
  const shell = page.locator(".app-shell");
  const sidebar = page.locator(".side-nav");
  await expect(shell).toHaveAttribute("data-nav", "open");
  await expect(sidebar).toBeVisible();

  await page.keyboard.press("Control+b");

  await expect(shell).toHaveAttribute("data-nav", "closed");
  await expect(sidebar).toBeHidden();
  expect(await page.evaluate(() => window.localStorage.getItem("ogr-nav"))).toBe("closed");
  await page.reload();
  await expect(shell).toHaveAttribute("data-nav", "closed");
  await expect(sidebar).toBeHidden();

  await page.keyboard.press("Meta+b");

  await expect(shell).toHaveAttribute("data-nav", "open");
  await expect(sidebar).toBeVisible();
  expect(await page.evaluate(() => window.localStorage.getItem("ogr-nav"))).toBe("open");
});

test("l and h move to the next and previous review tab", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
  const tabs = page.getByRole("tab");
  const count = await tabs.count();
  expect(count).toBeGreaterThan(2);
  const start = await selectedTabIndex(tabs);
  expect(start).toBeGreaterThanOrEqual(0);

  await page.keyboard.press("l");
  await expect(tabs.nth((start + 1) % count)).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(`[role="tabpanel"]:not([hidden])`).first()).toBeVisible();

  await page.keyboard.press("h");
  await expect(tabs.nth(start)).toHaveAttribute("aria-selected", "true");
});

test("j and k move to the next and previous pull request", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
  const rows = page.locator(".inbox-row");
  const start = await selectedRowIndex(rows);
  expect(start).toBeGreaterThanOrEqual(0);
  const startTitle = await page.locator(".pr-title").textContent();

  // demo-25 is the last inbox row, so step back with K first, then forward with J.
  await page.keyboard.press("k");
  await expect.poll(() => selectedRowIndex(rows)).toBe(start - 1);
  await expect(rows.nth(start - 1)).toHaveAttribute("data-selected", "true");
  await expect(page.locator(".pr-title")).not.toHaveText(startTitle ?? "");
  const previousTitle = await page.locator(".pr-title").textContent();

  await page.keyboard.press("j");
  await expect.poll(() => selectedRowIndex(rows)).toBe(start);
  await expect(page.locator(".pr-title")).toHaveText(startTitle ?? "");
  await expect(page.locator(".pr-title")).not.toHaveText(previousTitle ?? "");
});

test("Shift+S uses the focused finding as chat context", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
  const card = page.locator('.findings [tabindex="0"][aria-label]').first();
  await expect(card).toBeVisible();
  const title = await card.getAttribute("aria-label");
  expect(title).toBeTruthy();
  await card.focus();

  await page.keyboard.press("Shift+S");

  await expect(page.getByRole("status").filter({ hasText: `Chat context: ${title}` })).toBeVisible();

  await page.keyboard.press("Shift+C");
  await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".chat-context strong")).toHaveText(title ?? "");
  await expect(page.locator(".feature-view-heading .badge")).toHaveText("Finding context");
});

test("pressing Shift+S again clears the chat context", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
  const card = page.locator('.findings [tabindex="0"][aria-label]').first();
  const title = await card.getAttribute("aria-label");
  await card.focus();
  await page.keyboard.press("Shift+S");
  await expect(page.getByRole("status").filter({ hasText: `Chat context: ${title}` })).toBeVisible();
  await card.focus();

  await page.keyboard.press("Shift+S");

  await expect(page.getByRole("status").filter({ hasText: "Chat context cleared." })).toBeVisible();

  // Click the tab: Shift+C with the card still focused would attach that finding again.
  await page.getByRole("tab", { name: "Chat" }).click();
  await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".chat-context")).toHaveCount(0);
});

test("shortcut letters typed into the review search box are not handled as shortcuts", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25", "Retry ledger sync after a lock timeout");
  const tabs = page.getByRole("tab");
  const tabBefore = await selectedTabIndex(tabs);
  const search = page.getByRole("searchbox", { name: "Search reviews" });
  await search.click();

  await page.keyboard.type("jk?/l");

  await expect(search).toHaveValue("jk?/l");
  await expect(page.getByRole("region", { name: "Keyboard shortcuts" })).toHaveCount(0);
  // The search filters the list, so compare what a shortcut would have changed: the address and tab.
  expect(new URL(page.url()).searchParams.get("review")).toBe("demo-25");
  expect(new URL(page.url()).searchParams.get("tab")).toBeNull();
});

test("shortcut letters typed into the chat question box are not handled as shortcuts", async ({ page }) => {
  await openReviewRoute(page, "/?review=demo-25&tab=chat", "Retry ledger sync after a lock timeout");
  const question = page.getByLabel("Ask about this pull request");
  await expect(question).toBeVisible();
  await question.click();

  await page.keyboard.type("hl?Shift");

  await expect(question).toHaveValue("hl?Shift");
  await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("region", { name: "Keyboard shortcuts" })).toHaveCount(0);
});
