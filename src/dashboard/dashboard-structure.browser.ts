import { expect, test } from "@playwright/test";
import { showInbox } from "./browser-helpers";
import type { Page } from "@playwright/test";

// Guards for the T06 component split: the DOM, ARIA wiring and computed styles
// must match the single-file dashboard. Uses only read-only demo fixtures
// (web-console #88 and billing #139), so it does not depend on test order.

async function openPullRequest(page: Page, name: RegExp, title: string) {
  await page.goto("/");
  await showInbox(page);
  await expect(page.getByRole("heading", { name: "Pull requests" })).toBeVisible();
  await page.getByRole("button", { name }).click();
  await expect(page.locator(".pr-title")).toHaveText(title);
  await expect(page.locator(".merge-gate").first().locator(".badge")).toHaveText("No merge conflict detected");
}

async function gateStyles(page: Page) {
  return page.locator(".merge-status-grid").evaluate((grid) => {
    const style = getComputedStyle(grid);
    return {
      grid: {
        borderTop: style.borderTopWidth,
        borderBottom: style.borderBottomWidth,
        borderLeft: style.borderLeftWidth,
        borderRight: style.borderRightWidth,
        radius: style.borderTopLeftRadius,
        background: style.backgroundColor,
      },
      gates: [...grid.children].map((gate) => {
        const gateStyle = getComputedStyle(gate);
        const box = gate.getBoundingClientRect();
        return {
          paddingLeft: gateStyle.paddingLeft,
          paddingRight: gateStyle.paddingRight,
          paddingTop: gateStyle.paddingTop,
          borderRight: gateStyle.borderRightWidth,
          borderBottom: gateStyle.borderBottomWidth,
          x: Math.round(box.x),
          y: Math.round(box.y),
        };
      }),
    };
  });
}

test("readiness gates sit in one hairline band on desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openPullRequest(page, /northstar\/web-console #88/, "Preserve query state across navigation");
  await expect(page.locator(".merge-gate .gate-label")).toHaveText(["Conflicts", "CI checks", "Approvals"]);
  await expect(page.locator(".merge-gate .badge")).toHaveText(["No merge conflict detected", "1 passing", "Rules in GitHub"]);

  const { grid, gates } = await gateStyles(page);
  // The grid wrapper dissolves into the band; the band owns the hairlines and no gate has a box of its own.
  expect(grid).toMatchObject({ borderLeft: "0px", borderRight: "0px", radius: "0px", background: "rgba(0, 0, 0, 0)" });
  expect(gates.map((gate) => gate.borderRight)).toEqual(["0px", "0px", "0px"]);
  expect(gates.map((gate) => gate.borderBottom)).toEqual(["0px", "0px", "0px"]);
  expect(new Set(gates.map((gate) => gate.y)).size).toBe(1);
  expect(gates[0].x).toBeLessThan(gates[1].x);
  expect(gates[1].x).toBeLessThan(gates[2].x);
  const band = await page.locator(".merge-status").evaluate((node) => {
    const style = getComputedStyle(node);
    return { top: style.borderTopWidth, bottom: style.borderBottomWidth, radius: style.borderTopLeftRadius, shadow: style.boxShadow, x: Math.round(node.getBoundingClientRect().x + parseFloat(style.paddingLeft)) };
  });
  expect(band).toMatchObject({ top: "1px", bottom: "1px", radius: "0px", shadow: "none" });
  expect(gates[0].x).toBe(band.x);
});

test("readiness gates wrap at phone width without horizontal scroll", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await openPullRequest(page, /northstar\/web-console #88/, "Preserve query state across navigation");
  const { gates } = await gateStyles(page);
  expect(gates.map((gate) => gate.borderRight)).toEqual(["0px", "0px", "0px"]);
  const { layout, viewport } = await page.evaluate(() => ({ layout: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  expect(layout).toBe(viewport);
});

test("inbox row title and byline use the design tokens", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Pull requests" })).toBeVisible();

  const tokens = await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    return { secondary: root.getPropertyValue("--text-2").trim(), faint: root.getPropertyValue("--text-3").trim(), canvas: root.getPropertyValue("--canvas").trim() };
  });
  expect(tokens).toEqual({ secondary: "#a1a1aa", faint: "#7e7e88", canvas: "#0a0a0b" });

  const row = page.locator(".inbox-row").filter({ hasText: "northstar/web-console#88" });
  await expect(row.locator(".inbox-row-title")).toHaveText("Preserve query state across navigation");
  await expect(row.locator(".inbox-row-byline")).toHaveText("· sam-rivera · 6 files · Published");
  // A 52 px table row: title and meta on the left, outcome on the right.
  await expect(row.locator(".inbox-row-main > span")).toHaveClass(["inbox-row-title", "inbox-row-meta", "inbox-status"]);
  expect((await row.boundingBox())!.height).toBeLessThanOrEqual(56);

  const title = await row.locator(".inbox-row-title").evaluate((node) => {
    const style = getComputedStyle(node);
    return { color: style.color, fontSize: style.fontSize, overflow: style.overflowX, textOverflow: style.textOverflow, whiteSpace: style.whiteSpace };
  });
  expect(title).toEqual({ color: "rgb(237, 237, 239)", fontSize: "13px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });

  const byline = await row.locator(".inbox-row-byline").evaluate((node) => {
    const style = getComputedStyle(node);
    return { color: style.color, fontSize: style.fontSize };
  });
  expect(byline).toEqual({ color: "rgb(126, 126, 136)", fontSize: "11.5px" });

  // A long title is truncated on one line instead of wrapping.
  await page.setViewportSize({ width: 375, height: 812 });
  await showInbox(page);
  const truncation = await page.locator(".inbox-row-title").first().evaluate((node) => {
    node.textContent = "A very long pull request title that must not wrap onto a second line in the inbox row";
    return { scroll: node.scrollWidth, client: node.clientWidth, height: node.getBoundingClientRect().height };
  });
  expect(truncation.scroll).toBeGreaterThan(truncation.client);
  expect(truncation.height).toBeLessThan(20);
});

test("no element under the root has an inline style", async ({ page }) => {
  const inlineStyles = () => page.evaluate(() => [...document.querySelectorAll("#root [style]")]
    .filter((node) => node.getAttribute("style")?.trim())
    .map((node) => `${node.tagName.toLowerCase()}.${node.className}: ${node.getAttribute("style")}`));

  await openPullRequest(page, /northstar\/web-console #88/, "Preserve query state across navigation");
  expect(await inlineStyles()).toEqual([]);
  await page.getByRole("tab", { name: "Tour" }).click();
  await page.getByRole("button", { name: "Generate code tour" }).click();
  await expect(page.locator(".tour-content")).toContainText("src/orders/reconcile.ts");
  expect(await inlineStyles()).toEqual([]);
  await page.getByRole("tab", { name: "Chat" }).click();
  expect(await inlineStyles()).toEqual([]);

  await page.getByRole("button", { name: /northstar\/billing #139/ }).click();
  await expect(page.locator(".pr-title")).toHaveText("Add ledger export for monthly close");
  await expect(page.getByText("Nothing to fix from this review")).toBeVisible();
  expect(await inlineStyles()).toEqual([]);

  await page.getByRole("button", { name: "Settings" }).click();
  const repository = page.locator(".repository-section")
    .filter({ has: page.getByRole("heading", { name: "northstar/web-console" }) });
  await repository.getByRole("button", { name: "Edit knowledge base" }).click();
  await expect(repository.getByLabel("Repository context (Markdown)")).toBeVisible();
  expect(await inlineStyles()).toEqual([]);

  // The global stylesheet is loaded exactly once.
  expect(await page.evaluate(() => document.querySelectorAll('link[rel="stylesheet"], style').length)).toBe(1);
});

test("review tabs support arrow-key navigation with a roving tabindex", async ({ page }) => {
  await openPullRequest(page, /northstar\/web-console #88/, "Preserve query state across navigation");
  const tablist = page.getByRole("tablist", { name: "Pull request review views" });
  const tabs = tablist.getByRole("tab");
  await expect(tabs).toHaveText(["Findings 1", /^Code/, "Tour", "Chat"]);
  await expect(tabs.nth(0)).toHaveAttribute("id", "review-tab-demo-1");

  async function expectActive(index: number) {
    for (let tab = 0; tab < 4; tab++) {
      const selected = tab === index;
      await expect(tabs.nth(tab)).toHaveAttribute("aria-selected", String(selected));
      await expect(tabs.nth(tab)).toHaveAttribute("tabindex", selected ? "0" : "-1");
      const panelId = await tabs.nth(tab).getAttribute("aria-controls");
      const panel = page.locator(`[id="${panelId}"]`);
      await expect(panel).toHaveAttribute("role", "tabpanel");
      await expect(panel).toHaveAttribute("aria-labelledby", (await tabs.nth(tab).getAttribute("id"))!);
      if (selected) await expect(panel).toBeVisible();
      else await expect(panel).toBeHidden();
    }
    await expect(tabs.nth(index)).toBeFocused();
  }

  await tabs.nth(0).focus();
  await expect(tabs.nth(0)).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expectActive(1);
  await page.keyboard.press("ArrowRight");
  await expectActive(2);
  await page.keyboard.press("ArrowRight");
  await expectActive(3);
  await page.keyboard.press("ArrowRight");
  await expectActive(0);
  await page.keyboard.press("ArrowLeft");
  await expectActive(3);
  await page.keyboard.press("ArrowLeft");
  await expectActive(2);
  await page.keyboard.press("ArrowLeft");
  await expectActive(1);
  // Other keys do nothing.
  await page.keyboard.press("ArrowDown");
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
});

test("asking about a finding opens chat with the finding context", async ({ page }) => {
  await openPullRequest(page, /northstar\/web-console #88/, "Preserve query state across navigation");
  const finding = page.locator(".finding-card").first();
  await expect(finding.locator(".finding-location")).toHaveText("src/orders/reconcile.ts:74");
  await finding.getByRole("button", { name: "Ask in chat" }).click();

  await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  const chat = page.locator("#chat-panel-demo-1");
  await expect(chat).toBeVisible();
  await expect(chat.locator(".feature-view-heading .badge")).toHaveText("Finding context");
  await expect(chat.locator(".eyebrow")).toHaveText("REVIEW CONTEXT · northstar/web-console#88");
  await expect(chat.locator(".chat-context strong")).toHaveText("A retried order can be charged twice");
  await expect(chat.locator(".chat-context code")).toHaveText("src/orders/reconcile.ts:74");
  await expect(chat.locator(".chat-prompts button")).toHaveText(["Why is this a bug?", "Show me the safest fix", "What tests should cover it?"]);
  await expect(chat.getByLabel("Ask about this pull request")).toHaveValue("");
  await expect(chat.getByRole("button", { name: "Ask", exact: true })).toBeDisabled();

  // The finding index reaches the worker: the demo answers about the focused finding.
  await chat.getByRole("button", { name: "Why is this a bug?" }).click();
  await expect(chat.locator(".chat-message.user p")).toHaveText("Why is this a bug?");
  await expect(chat.locator(".chat-message.assistant .chat-answer")).toContainText("A retried order can be charged twice (src/orders/reconcile.ts:74)");
  await expect(chat.locator(".chat-message.assistant > span")).toHaveText("Review agent · demo fixture");
  await expect(chat.locator(".chat-prompts")).toHaveCount(0);
  await expect(chat.locator(".chat-welcome")).toHaveCount(0);
});

test("asking from the tour empty state prefills a full-PR chat", async ({ page }) => {
  await openPullRequest(page, /northstar\/web-console #88/, "Preserve query state across navigation");
  // Focus a finding first so the tour action has to clear it.
  await page.getByRole("button", { name: "Ask in chat" }).first().click();
  await expect(page.locator(".chat-context")).toBeVisible();

  await page.getByRole("tab", { name: "Tour" }).click();
  const tour = page.locator("#tour-panel-demo-1");
  await expect(tour.locator(".feature-empty strong")).toHaveText("Tour the change with repository context");
  await tour.getByRole("button", { name: "Ask in PR chat instead" }).click();

  await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  await expect(tour).toBeHidden();
  const chat = page.locator("#chat-panel-demo-1");
  await expect(chat.getByLabel("Ask about this pull request")).toHaveValue("Walk me through this pull request file by file.");
  await expect(chat.locator(".feature-view-heading .badge")).toHaveText("Full PR");
  await expect(chat.locator(".chat-context")).toHaveCount(0);
  await expect(chat.locator(".chat-prompts button")).toHaveText(["Walk me through this PR", "What should I fix first?", "What did the checks miss?"]);

  await chat.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(chat.locator(".chat-message.user p")).toHaveText("Walk me through this pull request file by file.");
  await expect(chat.locator(".chat-message.assistant .chat-answer")).toContainText("Findings to review:");
  await expect(chat.getByLabel("Ask about this pull request")).toHaveValue("");
});

test("inbox filters and search match the history counts", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Pull requests" })).toBeVisible();
  const { jobs } = await (await page.request.get("/api/history")).json() as { jobs: Array<{ status: string; findingCount?: number; repo: string }> };
  const expected = {
    All: jobs.length,
    "Needs attention": jobs.filter((job) => job.status === "failed" || (job.status === "completed" && (job.findingCount ?? 0) > 0)).length,
    "In progress": jobs.filter((job) => ["queued", "running", "leased", "retry"].includes(job.status)).length,
    Clean: jobs.filter((job) => job.status === "completed" && (job.findingCount ?? 0) === 0).length,
  };
  // The first page of the 26 demo jobs.
  expect(expected.All).toBe(20);

  const filters = page.locator(".inbox-filters");
  const rows = page.locator(".inbox-row");
  await expect(filters.getByRole("button")).toHaveText(Object.entries(expected).map(([label, count]) => `${label}${count}`));
  await expect(filters.getByRole("button", { name: /^All/ })).toHaveAttribute("aria-pressed", "true");

  for (const [label, count] of Object.entries(expected)) {
    await filters.getByRole("button", { name: new RegExp(`^${label}`) }).click();
    await expect(filters.getByRole("button", { name: new RegExp(`^${label}`) })).toHaveAttribute("aria-pressed", "true");
    await expect(filters.locator('button[aria-pressed="true"]')).toHaveCount(1);
    await expect(rows).toHaveCount(count);
    await expect(page.locator(".inbox-heading p")).toHaveText(`${count} of ${jobs.length} reviews`);
  }

  // Clean selects the clean completed review automatically.
  await expect(page.locator(".pr-title")).toHaveText("Add ledger export for monthly close");
  await expect(page.locator('.inbox-row[data-selected="true"]')).toContainText("northstar/billing#139");

  await filters.getByRole("button", { name: /^All/ }).click();
  const search = page.getByRole("searchbox", { name: "Search reviews" });
  await search.fill("WEB-CONSOLE");
  await expect(rows).toHaveCount(jobs.filter((job) => job.repo === "web-console").length);
  await search.fill("no-such-repo");
  await expect(rows).toHaveCount(0);
  await expect(page.locator(".inbox-empty strong")).toHaveText("No matching pull requests");
  await expect(page.locator(".review-select-state h3")).toHaveText("Select a pull request");
  await search.fill("");
  await expect(rows).toHaveCount(jobs.length);
});

test("settings show worker defaults and toggle the knowledge editor", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();
  const nav = page.getByRole("navigation", { name: "Dashboard" });
  await expect(nav.getByRole("button", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  await expect(nav.getByRole("button", { name: "Reviews" })).not.toHaveAttribute("aria-current");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await expect(page.getByRole("button", { name: "Refresh reviews" })).toHaveCount(0);
  await expect(page.locator(".settings-pairs dt")).toHaveText(["Connection", "Default provider", "Default publication"]);
  await expect(page.locator(".worker-card")).toContainText("Demo mode");

  const repository = page.locator(".repository-section")
    .filter({ has: page.getByRole("heading", { name: "northstar/web-console" }) });
  const toggle = repository.getByRole("button", { name: /knowledge base/ });
  await expect(toggle).toHaveText("Edit knowledge base");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(repository.locator(".knowledge-form")).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveText("Close knowledge base");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const editor = repository.getByLabel("Repository context (Markdown)");
  await expect(editor).toBeVisible();
  await expect(editor).toHaveAttribute("maxlength", "30000");
  await expect(editor).toHaveAttribute("rows", "7");
  await expect(repository.getByRole("button", { name: "Save context" })).toBeEnabled();

  await toggle.click();
  await expect(toggle).toHaveText("Edit knowledge base");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(repository.locator(".knowledge-form")).toHaveCount(0);

  await page.getByRole("button", { name: "Reviews" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Review inbox");
  await expect(page.getByRole("button", { name: "Refresh reviews" })).toBeVisible();
});

test("settings use two repository columns on desktop and stack on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?page=settings");
  const cards = page.locator(".repository-section");
  await expect(cards.nth(1)).toBeVisible();

  const positions = () => cards.evaluateAll((elements) => elements.slice(0, 2).map((element) => {
    const { x, y } = element.getBoundingClientRect();
    return { x, y };
  }));
  let [first, second] = await positions();
  expect(second.y).toBe(first.y);
  expect(second.x).toBeGreaterThan(first.x);
  await page.getByRole("link", { name: "Go to rule tester" }).click();
  await expect(page.getByRole("heading", { name: "Rule tester" })).toBeInViewport();

  await page.setViewportSize({ width: 375, height: 800 });
  [first, second] = await positions();
  expect(second.x).toBe(first.x);
  expect(second.y).toBeGreaterThan(first.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
});
