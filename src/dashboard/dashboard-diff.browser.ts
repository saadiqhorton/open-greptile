import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// The full diff, the line-anchored findings and the deep links, on the read-only
// demo fixtures: billing #142 (demo-0) has two findings inside the diff and one
// outside it, web-console #88 (demo-1) has one finding.
// Run before dashboard.browser.ts, which publishes and reruns demo-1.

async function diffTab(page: Page, review = "demo-0", viewport = { width: 1440, height: 900 }) {
  await page.setViewportSize(viewport);
  await page.goto(`/?review=${review}&tab=diff`);
  const panel = page.locator(`#diff-panel-${review}`);
  // The first review of a run also pays for the bundle and fonts, so allow a slow machine.
  await expect(panel).toBeVisible({ timeout: 15_000 });
  await expect(panel.locator(".diff-file").first()).toBeVisible({ timeout: 15_000 });
  return panel;
}

test("the full diff shows a file tree and a syntax-highlighted unified diff", async ({ page }) => {
  const panel = await diffTab(page);
  await expect(page.locator(".diff-tree-item")).toHaveCount(5);
  await expect(panel.locator(".diff-file")).toHaveCount(5);
  await expect(panel.locator(".diff-tree-path")).toHaveText([
    "src/ledger/ledger.ts",
    "src/orders/reconcile.test.ts",
    "src/orders/reconcile.ts",
    "src/orders/record.ts",
    "src/orders/retry-queue.ts",
  ]);
  await expect(panel.locator(".diff-tree-item .diff-file-status")).toHaveText(["M", "A", "M", "M", "R"]);
  await expect(panel.locator(".diff-tree-stats")).toHaveText(["+6 −1", "+18 −0", "+69 −5", "+20 −4", "+2 −2"]);
  // A real patch, with hunk headers and both sides of every line.
  await expect(panel.locator(".diff-row[data-kind='hunk']").first()).toContainText("@@");
  await expect(panel.locator(".diff-row[data-kind='add']").first()).toBeVisible();
  await expect(panel.locator(".diff-row[data-kind='delete']").first()).toBeVisible();
  // Highlighting uses the same tokens as the rest of the dashboard.
  await expect(panel.locator(".diff-row[data-kind='add'] .hljs-keyword").first()).toBeVisible();
  // The page itself does not scroll sideways; only the diff body may.
  const width = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  expect(width.scroll).toBe(width.viewport);
  expect(new URL(page.url()).searchParams.get("tab")).toBe("diff");
});

test("the code workspace resizes all three side panels by pointer drag and remembers their widths", async ({ page }) => {
  await diffTab(page);
  const navigation = page.getByRole("separator", { name: "Resize navigation" });
  const inbox = page.getByRole("separator", { name: "Resize review inbox" });
  const files = page.getByRole("separator", { name: "Resize changed files" });

  async function drag(separator: typeof files, deltaX: number) {
    const box = (await separator.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + 24;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + deltaX, y, { steps: 4 });
    await page.mouse.up();
  }

  await drag(navigation, 16);
  await expect(navigation).toHaveAttribute("aria-valuenow", "192");
  await drag(inbox, -16);
  await expect(inbox).toHaveAttribute("aria-valuenow", "376");
  await drag(files, 60);
  await expect(files).toHaveAttribute("aria-valuenow", "276");

  await page.reload();
  await expect(navigation).toHaveAttribute("aria-valuenow", "192");
  await expect(inbox).toHaveAttribute("aria-valuenow", "376");
  await expect(files).toHaveAttribute("aria-valuenow", "276");

  // The separators are not in the tab order and keyboard keys do not resize them.
  for (const separator of [navigation, inbox, files]) {
    await expect(separator).not.toHaveAttribute("tabindex");
    await expect(separator).toHaveAttribute("title", /Drag to resize.*Double-click to reset/);
    expect(await separator.getAttribute("title")).not.toContain("arrow");
    await separator.evaluate((node) => (node as HTMLElement).focus());
    await expect(separator).not.toBeFocused();
  }
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Home");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(navigation).toHaveAttribute("aria-valuenow", "192");
  await expect(inbox).toHaveAttribute("aria-valuenow", "376");
  await expect(files).toHaveAttribute("aria-valuenow", "276");

  // Double-click still resets a dragged panel to its default width.
  await files.dblclick();
  await expect(files).toHaveAttribute("aria-valuenow", "216");
  await navigation.dblclick();
  await expect(navigation).toHaveAttribute("aria-valuenow", "176");

  await page.setViewportSize({ width: 375, height: 800 });
  await expect(navigation).toBeHidden();
  await expect(inbox).toBeHidden();
  await expect(files).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
});

test("each file collapses, and the file tree navigates with the keyboard", async ({ page }) => {
  const panel = await diffTab(page);
  const reconcile = panel.locator(".diff-file[data-path='src/orders/reconcile.ts']");
  await expect(reconcile.locator(".diff-lines")).toBeVisible();
  await reconcile.locator(".diff-file-toggle").click();
  await expect(reconcile.locator(".diff-lines")).toHaveCount(0);
  await expect(reconcile.locator(".diff-file-toggle")).toHaveAttribute("aria-expanded", "false");
  await reconcile.locator(".diff-file-toggle").click();
  await expect(reconcile.locator(".diff-lines")).toBeVisible();

  const items = page.locator(".diff-tree-item");
  await items.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await expect(items.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(items.nth(1)).toHaveAttribute("aria-expanded", "true");
  // ArrowLeft collapses the selected file, ArrowRight expands it again.
  await page.keyboard.press("ArrowLeft");
  await expect(items.nth(1)).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("ArrowRight");
  await expect(items.nth(1)).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("End");
  await expect(items.nth(4)).toBeFocused();
  await page.keyboard.press("Home");
  await expect(items.nth(0)).toBeFocused();
  // Enter opens the selected file, which the URL keeps.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.locator(".diff-file[data-path='src/orders/reconcile.test.ts']")).toHaveAttribute("data-selected", "true");
  expect(new URL(page.url()).searchParams.get("file")).toBe("src/orders/reconcile.test.ts");
});

test("findings render inside their file's diff at the cited line, and outside findings get their own group", async ({ page }) => {
  const panel = await diffTab(page);
  const reconcile = panel.locator(".diff-file[data-path='src/orders/reconcile.ts']");
  const reconcileFinding = reconcile.locator(".finding-card");
  await expect(reconcileFinding).toHaveCount(1);
  await expect(reconcileFinding.locator(".finding-location")).toHaveText("src/orders/reconcile.ts:74");
  await expect(reconcileFinding.locator(".finding-title")).toHaveText("A retried order can be charged twice");
  // The cited code is visible in the same file, above the card.
  await expect(reconcile.locator(".diff-row[data-line='74']")).toContainText("idempotencyKey");
  expect(await reconcile.locator(".diff-row[data-line='74']").evaluate((row) => {
    const card = row.closest(".diff-file")!.querySelector(".finding-card")!;
    return Boolean(row.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING);
  })).toBe(true);

  const record = panel.locator(".diff-file[data-path='src/orders/record.ts']");
  await expect(record.locator(".finding-card .finding-location")).toHaveText("src/orders/record.ts:32");
  await expect(record.locator(".diff-row[data-line='32']")).toContainText("adjustment.amount || undefined");

  // The third finding cites a file the pull request does not change.
  const outside = panel.locator(".diff-outside");
  await expect(outside.locator(".finding-card")).toHaveCount(1);
  await expect(outside.locator(".finding-location")).toHaveText("src/ledger/summary.ts:18");
  await expect(outside.locator(".finding-card .finding-outside")).toHaveText("Outside diff");
  await expect(panel.locator(".diff-tree-outside")).toHaveText("1 finding outside the diff");
});

test("a deep link to a file and line survives a reload", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?review=demo-0&tab=diff&file=src/orders/record.ts&line=32");
  await expect(page.locator("#diff-panel-demo-0 .diff-file").first()).toBeVisible();
  const record = page.locator(".diff-file[data-path='src/orders/record.ts']");
  await expect(record).toHaveAttribute("data-selected", "true");
  await expect(record.locator(".diff-file-toggle")).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".diff-tree-item[aria-selected='true']")).toContainText("src/orders/record.ts");
  // The line's finding is the scroll target and is on screen.
  await expect(record.locator(".finding-card")).toHaveAttribute("data-target", "finding");
  await expect(record.locator(".finding-card")).toBeInViewport();

  await page.reload();
  await expect(page.getByRole("tab", { name: /^Code/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".diff-file[data-path='src/orders/record.ts'] .finding-card")).toHaveAttribute("data-target", "finding");
  await expect(page.locator(".diff-file[data-path='src/orders/record.ts'] .finding-card")).toBeInViewport();
  const params = new URL(page.url()).searchParams;
  expect([params.get("tab"), params.get("file"), params.get("line")]).toEqual(["diff", "src/orders/record.ts", "32"]);
});

test("a tour file heading opens the diff at the finding", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?review=demo-0&tab=tour");
  await page.getByRole("button", { name: "Generate code tour" }).click();
  const section = page.locator(".tour-section[data-path='src/orders/reconcile.ts']");
  await expect(section).toBeVisible();
  await expect(section).toContainText("reconcileOrder");
  await expect(page.locator(".tour-section")).toHaveCount(2);
  // The heading links into the diff at the file's first finding.
  await section.getByRole("button", { name: /View in diff/ }).click();
  await expect(page.getByRole("tab", { name: /^Code/ })).toHaveAttribute("aria-selected", "true");
  const params = new URL(page.url()).searchParams;
  expect([params.get("tab"), params.get("file"), params.get("line")]).toEqual(["diff", "src/orders/reconcile.ts", "74"]);
  const finding = page.locator(".diff-file[data-path='src/orders/reconcile.ts'] .finding-card");
  await expect(finding).toHaveAttribute("data-target", "finding");
  await expect(finding).toBeInViewport();
  // The tour itself is still there, and its summary is unchanged.
  await page.getByRole("tab", { name: "Tour" }).click();
  await expect(page.locator(".tour-content")).toContainText("src/orders/reconcile.ts");
});

test("a chat reference jumps to the finding in the diff", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?review=demo-0&tab=chat");
  await page.getByRole("button", { name: "What should I fix first?" }).click();
  const links = page.locator(".chat-finding-link");
  await expect(links.first()).toHaveText("src/orders/reconcile.ts:74");
  await links.first().click();
  await expect(page.getByRole("tab", { name: /^Code/ })).toHaveAttribute("aria-selected", "true");
  const finding = page.locator(".diff-file[data-path='src/orders/reconcile.ts'] .finding-card");
  await expect(finding).toHaveAttribute("data-target", "finding");
  await expect(finding).toBeInViewport();
  const params = new URL(page.url()).searchParams;
  expect([params.get("tab"), params.get("file"), params.get("line")]).toEqual(["diff", "src/orders/reconcile.ts", "74"]);
});

test("the diff stays readable at 375 px without scrolling the page sideways", async ({ page }) => {
  const panel = await diffTab(page, "demo-0", { width: 375, height: 812 });
  const layout = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  expect(layout.scroll).toBe(layout.viewport);
  // The tree stacks above the diff instead of squeezing it.
  const tree = await panel.locator(".diff-tree").boundingBox();
  const file = await panel.locator(".diff-file").first().boundingBox();
  expect(tree).not.toBeNull();
  expect(file).not.toBeNull();
  expect(file!.y).toBeGreaterThan(tree!.y);
  // The file header and the finding are readable at phone width.
  await expect(panel.locator(".diff-file-toggle").first()).toBeVisible();
  const targeted = page.locator(".diff-file[data-path='src/orders/record.ts'] .finding-card");
  await expect(targeted).toBeVisible();
  await expect(targeted.locator(".finding-location")).toHaveText("src/orders/record.ts:32");
  expect(await targeted.boundingBox()).not.toBeNull();
});

test("a deep link to a file without a line still scrolls to that file", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?review=demo-0&tab=diff&file=src/orders/retry-queue.ts");
  const file = page.locator(".diff-file[data-path='src/orders/retry-queue.ts']");
  await expect(file).toHaveAttribute("data-selected", "true");
  await expect(file.locator(".diff-file-toggle")).toHaveAttribute("aria-expanded", "true");
  await expect(file).toBeInViewport();
  // The last file of the diff is reached, not left below the fold.
  const top = await file.evaluate((node) => node.getBoundingClientRect().top);
  expect(top).toBeLessThan(900);
});

test("leaving a code tab before its diff arrives does not strand the viewer", async ({ page }) => {
  const diff = {
    files: [{ path: "src/a.ts", status: "M", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;" }],
    skipped: 0,
  };
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  await page.route("**/api/reviews/demo-1/files", async (route) => {
    calls += 1;
    try {
      // The first request is still open when the user leaves the tab, so the effect aborts it.
      if (calls === 1) await held;
      await route.fulfill({ json: diff });
    } catch {
      // The browser aborted the first request; that is the case under test.
    }
  });
  await page.goto("/?review=demo-1&tab=diff");
  await expect(page.locator("#diff-panel-demo-1")).toContainText("Loading the reviewed diff");
  await page.getByRole("tab", { name: /Findings/ }).click();
  release();
  await page.getByRole("tab", { name: /^Code/ }).click();
  await expect(page.locator("#diff-panel-demo-1 .diff-file")).toHaveCount(1, { timeout: 10000 });
  await expect(page.locator("#diff-panel-demo-1 .diff-row[data-kind='add']")).toContainText("const b = 2;");
  // The diff is fetched as soon as the review loads (the finding cards show their lines), so leaving the tab
  // early no longer aborts it; the viewer must still arrive.
  expect(calls).toBeGreaterThanOrEqual(1);
});

test("a review without a stored diff is explained, and the skipped count is shown", async ({ page }) => {
  await page.route("**/api/reviews/demo-2/files", (route) => route.fulfill({ json: { files: [], skipped: 0 } }));
  await page.goto("/?review=demo-2&tab=diff");
  await expect(page.locator("#diff-panel-demo-2")).toContainText("No diff was stored for this review");
  await expect(page.locator("#diff-panel-demo-2 .diff-tree")).toHaveCount(0);

  // The worker caps the diff; the pane says how many changed files it left out.
  await page.route("**/api/reviews/demo-6/files", (route) => route.fulfill({
    json: {
      files: [{ path: "src/a.ts", status: "M", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;" }],
      skipped: 4,
    },
  }));
  await page.goto("/?review=demo-6&tab=diff");
  await expect(page.locator("#diff-panel-demo-6 .diff-note")).toContainText("1 file in this diff, 4 changed files outside the review limits");
  await expect(page.locator("#diff-panel-demo-6 .diff-row[data-kind='add']")).toContainText("const b = 2;");
});

// A line wider than its pane soft-wraps inside the code column. Nothing is cut off, the number
// gutters stay on the first visual line, and the page does not grow sideways.
for (const { name, width } of [{ name: "390", width: 390 }, { name: "1440", width: 1440 }]) {
  test(`a long diff line wraps instead of clipping at ${name}px, in the Code tab and in a finding card`, async ({ page }) => {
    const panel = await diffTab(page, "demo-0", { width, height: 900 });
    const longText = `const value = ${"idempotencyKey_".repeat(12)}end;`;
    await panel.locator(".diff-row[data-kind='add'] .diff-code").first().evaluate((node, text) => { node.textContent = text; }, longText);
    await page.goto(`/?review=demo-0&tab=findings`);
    const snippetCode = page.locator(".finding-snippet .diff-row[data-kind='add'] .diff-code").first();
    await expect(snippetCode).toBeVisible({ timeout: 15_000 });
    await snippetCode.evaluate((node, text) => { node.textContent = text; }, longText);

    for (const code of [snippetCode]) {
      const box = await code.evaluate((node) => {
        const row = node.parentElement!;
        const gutter = row.querySelector(".diff-gutter")!.getBoundingClientRect();
        const rect = node.getBoundingClientRect();
        const pane = row.closest(".finding-snippet, .diff-body")!.getBoundingClientRect();
        return { clipped: node.scrollWidth > node.clientWidth + 1, right: rect.right, paneRight: pane.right, lines: Math.round(rect.height / parseFloat(getComputedStyle(node).lineHeight)), gutterTop: gutter.top, codeTop: rect.top };
      });
      expect(box.clipped).toBe(false);
      expect(box.right).toBeLessThanOrEqual(box.paneRight + 1);
      expect(box.lines).toBeGreaterThan(1);
      expect(Math.abs(box.gutterTop - box.codeTop)).toBeLessThan(6);
    }

    await page.goto(`/?review=demo-0&tab=diff`);
    const diffCode = page.locator("#diff-panel-demo-0 .diff-row[data-kind='add'] .diff-code").first();
    await expect(diffCode).toBeVisible({ timeout: 15_000 });
    await diffCode.evaluate((node, text) => { node.textContent = text; }, longText);
    const metrics = await diffCode.evaluate((node) => {
      const row = node.parentElement!;
      const gutter = row.querySelector(".diff-gutter")!.getBoundingClientRect();
      const rect = node.getBoundingClientRect();
      const body = row.closest(".diff-body")!;
      return { clipped: node.scrollWidth > node.clientWidth + 1, bodyOverflow: body.scrollWidth > body.clientWidth + 1, right: rect.right, bodyRight: body.getBoundingClientRect().right, tall: rect.height > parseFloat(getComputedStyle(node).lineHeight) * 1.5, gutterTop: gutter.top, codeTop: rect.top };
    });
    expect(metrics.clipped).toBe(false);
    expect(metrics.bodyOverflow).toBe(false);
    expect(metrics.right).toBeLessThanOrEqual(metrics.bodyRight + 1);
    expect(metrics.tall).toBe(true);
    expect(Math.abs(metrics.gutterTop - metrics.codeTop)).toBeLessThan(6);
    const page_ = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: window.innerWidth }));
    expect(page_.scroll).toBe(page_.viewport);
  });
}

test("the file tree shows each true path, at desktop and at 390px", async ({ page }) => {
  for (const width of [1440, 390]) {
    const panel = await diffTab(page, "demo-0", { width, height: 900 });
    const paths = panel.locator(".diff-tree-path");
    await expect(paths).toHaveText(["src/ledger/ledger.ts", "src/orders/reconcile.test.ts", "src/orders/reconcile.ts", "src/orders/record.ts", "src/orders/retry-queue.ts"]);
    for (const node of await paths.all()) {
      expect(await node.evaluate((el) => getComputedStyle(el).direction)).toBe("ltr");
      expect(await node.evaluate((el) => getComputedStyle(el).textOverflow)).not.toBe("ellipsis");
    }
  }
});
