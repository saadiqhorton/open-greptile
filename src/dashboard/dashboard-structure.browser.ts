import { expect, test } from "@playwright/test";
import { showInbox } from "./browser-helpers";
import { openSettingsSection, selectSettingsScope } from "./settings-nav";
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

test("inbox bulk actions rerun and publish visible selected reviews with live status", async ({ page }) => {
  const rerunCalls: string[] = [];
  const publishCalls: string[] = [];
  let holdRerun = false;
  let markStarted: (() => void) | undefined;
  let releaseRerun: (() => void) | undefined;
  const rerunStarted = new Promise<void>((resolve) => { markStarted = resolve; });
  const rerunReleased = new Promise<void>((resolve) => { releaseRerun = resolve; });
  await page.route("**/api/rerun", async (route) => {
    const { id } = route.request().postDataJSON() as { id: string };
    rerunCalls.push(id);
    if (holdRerun && id === "demo-0") {
      holdRerun = false;
      markStarted?.();
      await rerunReleased;
    }
    if (id === "demo-1") return route.fulfill({ status: 500, json: { error: "boom" } });
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/publish", async (route) => {
    const { id } = route.request().postDataJSON() as { id: string };
    publishCalls.push(id);
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  await expect(page.locator(".selected-count")).toHaveText("0 selected");
  await expect(page.getByRole("region", { name: "Bulk actions" })).toHaveCount(0);
  const select142 = page.getByRole("checkbox", { name: "Select northstar/billing #142" });
  const select88 = page.getByRole("checkbox", { name: "Select northstar/web-console #88" });
  await select142.check();
  await select88.check();
  await expect(page.locator(".selected-count")).toHaveText("2 selected");

  const bulk = page.getByRole("region", { name: "Bulk actions" });
  await expect(bulk).toBeVisible();
  const rerun = bulk.getByRole("button", { name: "Rerun selected reviews" });
  const publish = bulk.getByRole("button", { name: "Publish selected reviews" });
  const clear = bulk.getByRole("button", { name: "Clear selection" });
  await expect(rerun).toBeEnabled();
  await expect(publish).toBeEnabled();

  // Only #142 is a completed, unpublished review with findings; #88 is already published.
  await publish.click();
  await expect.poll(() => publishCalls).toEqual(["demo-0"]);
  await expect(page.getByRole("status")).toHaveText("Publish selected: 1 succeeded, 0 failed.");
  await expect(select142).toBeChecked();
  await expect(select88).toBeChecked();

  // Rerun every visible selected job, disabling controls while the requests run.
  holdRerun = true;
  await rerun.click();
  await rerunStarted;
  await expect(rerun).toBeDisabled();
  await expect(publish).toBeDisabled();
  await expect(clear).toBeDisabled();
  await expect(select142).toBeDisabled();
  releaseRerun?.();
  await expect.poll(() => rerunCalls).toEqual(["demo-0", "demo-1"]);
  await expect(page.getByRole("status")).toHaveText("Rerun selected: 1 succeeded, 1 failed.");
  await expect(rerun).toBeEnabled();

  await clear.click();
  await expect(page.locator(".selected-count")).toHaveText("0 selected");
  await expect(page.getByRole("region", { name: "Bulk actions" })).toHaveCount(0);
  await expect(select142).not.toBeChecked();
  await expect(select88).not.toBeChecked();
});

test("inbox bulk actions ignore hidden selections and disable publish when none are eligible", async ({ page }) => {
  const rerunCalls: string[] = [];
  const publishCalls: string[] = [];
  await page.route("**/api/rerun", async (route) => {
    rerunCalls.push((route.request().postDataJSON() as { id: string }).id);
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/publish", async (route) => {
    publishCalls.push((route.request().postDataJSON() as { id: string }).id);
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  const select142 = page.getByRole("checkbox", { name: "Select northstar/billing #142" });
  const select88 = page.getByRole("checkbox", { name: "Select northstar/web-console #88" });
  await select142.check();
  await select88.check();
  await expect(page.locator(".selected-count")).toHaveText("2 selected");

  // Search hides #142; only #88 is visible and selected. Actions must not touch the hidden selection.
  await page.getByRole("searchbox", { name: "Search reviews" }).fill("#88");
  await expect(page.locator(".inbox-row")).toHaveCount(1);
  await expect(page.locator(".selected-count")).toHaveText("1 selected");
  const bulk = page.getByRole("region", { name: "Bulk actions" });
  const publish = bulk.getByRole("button", { name: "Publish selected reviews" });
  const rerun = bulk.getByRole("button", { name: "Rerun selected reviews" });
  await expect(publish).toBeDisabled();
  await expect(rerun).toBeEnabled();
  await rerun.click();
  await expect.poll(() => rerunCalls).toEqual(["demo-1"]);
  await expect(page.getByRole("status")).toHaveText("Rerun selected: 1 succeeded, 0 failed.");
  expect(publishCalls).toEqual([]);

  // Clearing the search restores the saved hidden checkbox instead of silently dropping it.
  await page.getByRole("searchbox", { name: "Search reviews" }).fill("");
  await expect(page.locator(".inbox-row")).toHaveCount(20);
  await expect(page.locator(".selected-count")).toHaveText("2 selected");
  await expect(select142).toBeChecked();
  await expect(select88).toBeChecked();

  // The bulk bar wraps within the inbox on a phone and never causes horizontal overflow.
  await page.setViewportSize({ width: 375, height: 812 });
  await showInbox(page);
  await expect(bulk).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  for (const button of await bulk.getByRole("button").all()) {
    const box = (await button.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
  }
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
  await openSettingsSection(page, "Rules and context");
  await expect(page.getByRole("tab", { name: "northstar/web-console" })).toBeVisible();
  await selectSettingsScope(page, "northstar/web-console");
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
  // Wait until the stored review has loaded and added its views, then read the count from the
  // page: the labels, their order and the count belong to the dashboard, not this test.
  await expect.poll(() => tabs.count()).toBeGreaterThan(2);
  const count = await tabs.count();

  async function expectActive(index: number) {
    for (let tab = 0; tab < count; tab++) {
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

  // Walk right once around the list, then left back to the start: every tab, including any
  // added by the dashboard, is selected once and both ends wrap. The arrow keys move from the
  // selected tab, so the walk starts there rather than at a fixed index.
  const start = await tabs.evaluateAll((nodes) => nodes.findIndex((node) => node.getAttribute("aria-selected") === "true"));
  expect(start).toBeGreaterThanOrEqual(0);
  await tabs.nth(start).focus();
  await expect(tabs.nth(start)).toBeFocused();
  for (let step = 1; step <= count; step++) {
    await page.keyboard.press("ArrowRight");
    await expectActive((start + step) % count);
  }
  for (let step = 1; step <= count; step++) {
    await page.keyboard.press("ArrowLeft");
    await expectActive((start - step + count) % count);
  }
  // Home and End must leave the tablist usable whichever way the dashboard binds them: focus
  // stays on a tab, exactly one tab keeps the roving tabindex and its own visible panel.
  const read = () => tablist.evaluate((list) => {
    const items = [...list.querySelectorAll<HTMLElement>('[role="tab"]')];
    const selected = items.findIndex((item) => item.getAttribute("aria-selected") === "true");
    const item = items[selected];
    const panel = item ? document.getElementById(item.getAttribute("aria-controls") ?? "") : null;
    return {
      selected,
      focused: items.indexOf(document.activeElement as HTMLElement),
      roving: item ? item.getAttribute("tabindex") : null,
      panelVisible: panel ? !panel.hidden : false,
      panelLabelled: Boolean(item && panel && panel.getAttribute("aria-labelledby") === item.id),
    };
  });
  for (const key of ["Home", "End", "ArrowDown"]) {
    await page.keyboard.press(key);
    await expect.poll(() => tablist.evaluate((list) => list.contains(document.activeElement))).toBe(true);
    const state = await read();
    expect(state.selected).toBeGreaterThanOrEqual(0);
    expect(state.focused).toBe(state.selected);
    expect(state.roving).toBe("0");
    expect(state.panelVisible).toBe(true);
    expect(state.panelLabelled).toBe(true);
    await expectActive(state.selected);
  }
});

test("PR overview shows GitHub details and real review stages before findings are ready", async ({ page }) => {
  let running = true;
  let stage = "index";
  await page.route("**/api/history?*", async (route) => {
    const response = await route.fetch();
    const history = await response.json();
    if (running) Object.assign(history.jobs.find((job: { id: string }) => job.id === "demo-1"), {
      status: "running",
      progress: { stage, completed: stage === "index" ? ["fetch", "preflight"] : ["fetch", "preflight", "index"], automatic: false },
    });
    await route.fulfill({ response, json: history });
  });
  await page.route("**/api/merge-status/demo-1", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: {
      ...await response.json(),
      description: "Preserves the **selected tab** across navigation.",
      files: [{ filename: "src/routes.ts", status: "modified", additions: 4, deletions: 1 }],
    } });
  });
  await page.goto("/?review=demo-1");
  const overview = page.getByRole("tab", { name: "PR overview" });
  await expect(overview).toHaveAttribute("aria-selected", "true");
  await overview.click();
  await expect(page.getByText("selected tab", { exact: true })).toBeVisible();
  await expect(page.getByRole("list", { name: "Changed files" })).toContainText("src/routes.ts");
  await expect(page.getByRole("link", { name: /View files on GitHub/ })).toHaveAttribute("href", /\/pull\/88\/files$/);
  await expect(page.locator(".merge-check-list")).toContainText("Unit tests");
  const progress = page.getByRole("region", { name: "OpenGreptile review progress" });
  await expect(progress.locator('[aria-current="step"]')).toContainText("Prepare review context");
  await expect(progress.getByText("Publish to GitHub")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /Findings/ })).toHaveCount(0);

  stage = "model";
  await page.getByRole("button", { name: "Refresh reviews" }).click();
  await expect(progress.locator('[aria-current="step"]')).toContainText("Run the AI review");
  running = false;
  await page.getByRole("button", { name: "Refresh reviews" }).click();
  await expect(page.getByRole("tab", { name: /Findings/ })).toBeVisible();
  await expect(overview).toHaveAttribute("aria-selected", "true");
  await expect(progress).toHaveCount(0);
});

test("a running review Live tab shows reviewer activity and stops when done", async ({ page }) => {
  let running = true;
  let liveHits = 0;
  let livePayload = {
    stage: "model", phase: "waiting", reasoning: "", content: "",
    updatedAt: Date.now(), startedAt: Date.now() - 4_000, stageStartedAt: Date.now() - 2_000,
    attempt: 1, repairAttempt: 0, active: true, truncated: false,
  };
  await page.route("**/api/history?*", async (route) => {
    const response = await route.fetch();
    const history = await response.json();
    if (running) Object.assign(history.jobs.find((job: { id: string }) => job.id === "demo-1"), {
      status: "running",
      progress: { stage: "model", completed: ["fetch", "preflight", "index"], automatic: false },
    });
    await route.fulfill({ response, json: history });
  });
  await page.route("**/api/reviews/demo-1/live", async (route) => {
    liveHits++;
    await route.fulfill({ json: { ...livePayload, updatedAt: Date.now() } });
  });
  await page.route("**/api/merge-status/demo-1", (route) => route.fulfill({ json: {
    state: "open", draft: false, mergeable: true, mergeState: "clean", baseBranch: "main", headBranch: "feature",
    headSha: "f".repeat(40), additions: 1, deletions: 1, changedFiles: 1, checks: [], checkedAt: Date.now(),
  } }));

  await page.goto("/?review=demo-1&tab=live");
  const liveTab = page.getByRole("tab", { name: "Live" });
  await expect(liveTab).toHaveAttribute("aria-selected", "true");
  const panel = page.locator("#live-panel-demo-1");
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Reviewer activity" })).toBeVisible();
  await expect(panel.locator(".live-model-status")).toHaveText("Waiting");
  await expect(panel.locator(".live-model-state")).toHaveText("Waiting for the reviewer to start");
  await expect(panel.locator(".live-model-state")).toHaveAttribute("role", "status");

  livePayload = { ...livePayload, phase: "content", content: '{"summary":"Retried orders can be charged twice."}' };
  await expect(panel.locator(".live-draft-summary-text")).toHaveText("Retried orders can be charged twice.", { timeout: 3_000 });
  await expect(panel.locator(".live-model-status")).toHaveText("Drafting");
  await expect(panel.locator(".live-model-state")).toContainText("Drafting the review");
  await expect(panel.locator(".live-raw, .live-raw-text")).toHaveCount(0);

  // Keyboard tab navigation includes the Live tab while running. Live keeps its dashboard
  // position (after Flowcheck), so walk from overview to Live's real index instead of assuming
  // the tab next to overview.
  const overviewTab = page.getByRole("tab", { name: "PR overview" });
  const tablist = page.getByRole("tablist", { name: "Pull request review views" });
  const labels = await tablist.getByRole("tab").evaluateAll((nodes) => nodes.map((node) => node.textContent?.trim() ?? ""));
  const overviewIndex = labels.indexOf("PR overview");
  const liveIndex = labels.indexOf("Live");
  expect(overviewIndex).toBeGreaterThanOrEqual(0);
  expect(liveIndex).toBeGreaterThan(overviewIndex);
  await overviewTab.click();
  await expect(overviewTab).toHaveAttribute("aria-selected", "true");
  await overviewTab.focus();
  for (let index = overviewIndex + 1; index <= liveIndex; index++) {
    await page.keyboard.press("ArrowRight");
    await expect(tablist.getByRole("tab").nth(index)).toBeFocused();
    await expect(tablist.getByRole("tab").nth(index)).toHaveAttribute("aria-selected", "true");
  }
  await expect(liveTab).toBeFocused();
  await expect(liveTab).toHaveAttribute("aria-selected", "true");

  // The live layout stays within a phone viewport.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(panel).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // Completing the review removes the Live tab and stops polling.
  running = false;
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "Refresh reviews" }).click();
  await expect(page.getByRole("tab", { name: "Live" })).toHaveCount(0);
  await expect(page.locator("#live-panel-demo-1")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "PR overview" })).toHaveAttribute("aria-selected", "true");
  const hitsAfterCompletion = liveHits;
  await page.waitForTimeout(1_500);
  expect(liveHits).toBe(hitsAfterCompletion);
});

test("PR overview shows GitHub screenshots and pull request comments", async ({ page }) => {
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const blockedRequests: string[] = [];
  page.on("request", (request) => { if (request.url().includes("tracker.example")) blockedRequests.push(request.url()); });
  await page.route("https://github.com/user-attachments/assets/**", (route) => route.fulfill({ status: 200, contentType: "image/png", body: pixel }));
  await page.route("https://avatars.githubusercontent.com/**", (route) => route.fulfill({ status: 200, contentType: "image/png", body: pixel }));
  await page.route("https://tracker.example/**", (route) => route.fulfill({ status: 200, contentType: "image/png", body: pixel }));
  await page.route("**/api/merge-status/demo-1", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: {
      ...await response.json(),
      author: "octocat",
      authorAvatarUrl: "https://avatars.githubusercontent.com/u/1",
      description: [
        "Fixes checkout navigation.",
        "![Checkout screenshot](https://github.com/user-attachments/assets/shot.png)",
        "![Tracker pixel](https://tracker.example/pixel.png)",
        `<img alt="HTML screenshot" src="https://github.com/user-attachments/assets/html.png" onerror="window.__pwned='html'">`,
        `<img alt="Credential screenshot" src="https://tracker.example@github.com/user-attachments/assets/cred.png">`,
        `<img alt="Port screenshot" src="https://github.com:8443/user-attachments/assets/port.png">`,
        `<table background="https://tracker.example/bg.png"><tr><td>background</td></tr></table>`,
        `<track src="https://tracker.example/track.vtt">`,
      ].join("\n\n"),
      comments: [
        {
          id: "c1", kind: "comment", author: "reviewer", avatarUrl: "https://avatars.githubusercontent.com/u/2",
          body: "Here is what I saw:\n\n![Comment screenshot](https://github.com/user-attachments/assets/comment.png)",
          url: "https://github.com/northstar/web-console/pull/88#issuecomment-1", createdAt: 1_700_000_000_000,
        },
        {
          id: "c2", kind: "review_comment", author: "maintainer", body: "Inline note on this line",
          url: "https://github.com/northstar/web-console/pull/88#discussion_r5", createdAt: 1_700_000_060_000,
          path: "src/orders/reconcile.ts", line: 74,
        },
      ],
    } });
  });
  await page.goto("/?review=demo-1&tab=overview");
  const overview = page.locator("#overview-panel-demo-1");
  await expect(overview.getByRole("img", { name: "Checkout screenshot" })).toHaveAttribute("src", "https://github.com/user-attachments/assets/shot.png");
  await expect(overview.getByRole("img", { name: "HTML screenshot" })).toHaveAttribute("src", "https://github.com/user-attachments/assets/html.png");
  await expect(overview.getByRole("img", { name: "HTML screenshot" })).not.toHaveAttribute("onerror", /.*/);
  await expect(overview.getByRole("img", { name: "Comment screenshot" })).toHaveAttribute("src", "https://github.com/user-attachments/assets/comment.png");
  await expect(overview.locator('img[alt="Tracker pixel"]')).toHaveCount(0);
  await expect(overview.locator('img[alt="Credential screenshot"], img[alt="Port screenshot"]')).toHaveCount(0);
  await expect(overview.locator("track, [background]")).toHaveCount(0);
  await page.waitForTimeout(250);
  expect(blockedRequests).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: string }).__pwned)).toBeUndefined();
  const comments = overview.getByRole("list", { name: "Pull request comments" });
  await expect(comments).toContainText("reviewer");
  await expect(comments).toContainText("Here is what I saw");
  await expect(comments).toContainText("maintainer");
  await expect(comments).toContainText("src/orders/reconcile.ts:74");
  await expect(comments).toContainText("Inline note on this line");
  await expect(comments.getByRole("link", { name: "View on GitHub ↗" })).toHaveCount(2);
  await expect(comments.getByRole("link", { name: "View on GitHub ↗" }).first())
    .toHaveAttribute("href", "https://github.com/northstar/web-console/pull/88#issuecomment-1");
});

test("PR overview screenshots open an accessible zoomable viewer and return focus", async ({ page }) => {
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  await page.route("https://github.com/user-attachments/assets/**", (route) => route.fulfill({ status: 200, contentType: "image/png", body: pixel }));
  await page.route("**/api/merge-status/demo-1", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: {
      ...await response.json(),
      description: "Fixes **checkout** navigation.\n\n![Checkout screenshot](https://github.com/user-attachments/assets/shot.png)",
      comments: [{
        id: "c1", kind: "comment", author: "reviewer",
        body: "Here is what I saw:\n\n![Comment screenshot](https://github.com/user-attachments/assets/comment.png)",
        url: "https://github.com/northstar/web-console/pull/88#issuecomment-1", createdAt: 1_700_000_000_000,
      }],
    } });
  });
  await page.goto("/?review=demo-1&tab=overview");
  const overview = page.locator("#overview-panel-demo-1");
  const descriptionShot = overview.getByRole("img", { name: "Checkout screenshot" });
  await expect(descriptionShot).toHaveAttribute("tabindex", "0");
  await expect(descriptionShot).toHaveAttribute("aria-haspopup", "dialog");

  // Clicking opens the native dialog with the same trusted screenshot.
  await descriptionShot.click();
  const viewer = page.getByRole("dialog", { name: "Screenshot: Checkout screenshot" });
  await expect(viewer).toBeVisible();
  const enlarged = viewer.getByRole("img", { name: "Checkout screenshot" });
  await expect(enlarged).toHaveAttribute("src", "https://github.com/user-attachments/assets/shot.png");
  await viewer.getByLabel("Screenshot zoom").selectOption("200");
  await expect(enlarged).toHaveAttribute("data-zoom", "200");
  expect(await viewer.getByRole("region", { name: "Scrollable screenshot" }).evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toBeHidden();
  await expect(descriptionShot).toBeFocused();

  // Keyboard Enter opens a comment screenshot; Escape closes it and restores focus.
  const commentShot = overview.getByRole("img", { name: "Comment screenshot" });
  // The trigger is only focusable once its effect has run, so wait for that before focusing it.
  await expect(commentShot).toHaveAttribute("tabindex", "0");
  await commentShot.focus();
  await expect(commentShot).toBeFocused();
  await page.keyboard.press("Enter");
  const commentViewer = page.getByRole("dialog", { name: "Screenshot: Comment screenshot" });
  await expect(commentViewer).toBeVisible();
  await expect(commentViewer.getByRole("img", { name: "Comment screenshot" }))
    .toHaveAttribute("src", "https://github.com/user-attachments/assets/comment.png");
  await page.keyboard.press("Escape");
  await expect(commentViewer).toBeHidden();
  await expect(commentShot).toBeFocused();

  // Space opens it again; a backdrop click closes it and returns focus.
  await page.keyboard.press("Space");
  await expect(commentViewer).toBeVisible();
  await page.mouse.click(2, 2);
  await expect(commentViewer).toBeHidden();
  await expect(commentShot).toBeFocused();

  // At phone width the dialog stays inside the viewport and the page does not scroll sideways.
  await page.setViewportSize({ width: 375, height: 800 });
  await commentShot.focus();
  await expect(commentShot).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(commentViewer).toBeVisible();
  const box = (await commentViewer.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
  await page.keyboard.press("Escape");
  await expect(commentViewer).toBeHidden();
  await expect(commentShot).toBeFocused();
});

test("PR overview does not claim there are no comments when they could not be loaded", async ({ page }) => {
  await page.route("**/api/merge-status/demo-1", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: {
      ...await response.json(),
      description: "   ",
      comments: [],
      commentsUnavailable: true,
    } });
  });
  await page.goto("/?review=demo-1&tab=overview");
  const overview = page.locator("#overview-panel-demo-1");
  await expect(overview.getByText("No description was provided.")).toBeVisible();
  await expect(overview.getByText("Some GitHub comments could not be loaded. Open the PR on GitHub to see all of them.")).toBeVisible();
  await expect(overview.getByText("No comments on this pull request yet.")).toHaveCount(0);
  await expect(overview.getByRole("heading", { name: "Conversation" })).toBeVisible();
});

test("an incomplete review without verified findings shows the incomplete state, not the clean state", async ({ page }) => {
  await page.route("**/api/reviews/demo-1", async (route) => {
    const response = await route.fetch();
    const review = await response.json();
    await route.fulfill({ response, json: {
      ...review,
      summary: "Changed the value. 1 model finding(s) lacked verified source citations. 1 changed file(s) were outside the review limits.",
      verdict: "incomplete",
      confidence: 4,
      findings: [],
      outsideDiff: [],
    } });
  });
  await page.goto("/?review=demo-1");
  const panel = page.locator("#review-panel-demo-1");
  await expect(panel.getByText("Review incomplete", { exact: true })).toBeVisible();
  await expect(panel.getByText("No verified findings are available for this review, and coverage was incomplete. Review the summary notes above and rerun before merging.")).toBeVisible();
  await expect(panel.locator(".findings-heading p")).toHaveText("No verified findings available");
  await expect(panel.getByText("Nothing to fix from this review")).toHaveCount(0);
  await expect(panel.getByText(/found no actionable regressions/)).toHaveCount(0);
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
  const statusHeading = page.locator(".inbox-head-row div span").nth(1);
  await expect(statusHeading).toHaveCSS("white-space", "nowrap");
  expect(await statusHeading.evaluate((heading) => heading.scrollWidth <= heading.clientWidth)).toBe(true);
  await page.locator(".review-board").evaluate((board) => board.style.setProperty("--inbox-width", "220px"));
  for (const heading of await page.locator(".inbox-head-row div span").all()) {
    await expect(heading).toHaveCSS("white-space", "nowrap");
    expect(await heading.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  }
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
  await expect(page.locator(".worker-card")).toContainText("Demo mode");

  await openSettingsSection(page, "Worker and API keys");
  await expect(page.getByRole("heading", { level: 2, name: "Worker and API keys" })).toBeVisible();
  const workerDefaults = page.locator(".worker-overview");
  await expect(workerDefaults).toBeVisible();
  await expect(workerDefaults).toContainText("Connection");
  await expect(workerDefaults).toContainText("Default provider");
  await expect(workerDefaults).toContainText("Default publication");

  await openSettingsSection(page, "Rules and context");
  await expect(page.getByRole("tab", { name: "northstar/web-console" })).toBeVisible();
  await selectSettingsScope(page, "northstar/web-console");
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
  await expect(repository.getByRole("button", { name: "Save context" })).toBeEnabled();

  await toggle.click();
  await expect(toggle).toHaveText("Edit knowledge base");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(repository.locator(".knowledge-form")).toHaveCount(0);

  await page.getByRole("button", { name: "Reviews", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Review inbox");
  await expect(page.getByRole("button", { name: "Refresh reviews" })).toBeVisible();
});

test("settings use two repository columns on desktop and stack on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?page=settings");
  await openSettingsSection(page, "When reviews run");
  await expect(page.getByRole("tab", { name: "northstar/billing" })).toBeVisible();
  await selectSettingsScope(page, "northstar/billing");
  // The repository's review fields share one two-column grid; only the selected scope's fields are visible.
  const fields = page.locator('.repository-section:visible .settings-pane[data-section="run"] > fieldset.flowcheck-settings > label');
  await expect(fields.nth(1)).toBeVisible();

  const positions = () => fields.evaluateAll((elements) => elements.slice(0, 2).map((element) => {
    const { x, y } = element.getBoundingClientRect();
    return { x, y };
  }));
  let [first, second] = await positions();
  expect(second.y).toBe(first.y);
  expect(second.x).toBeGreaterThan(first.x);
  await openSettingsSection(page, "Rule tester");
  await expect(page.getByRole("heading", { name: "Rule tester" })).toBeInViewport();

  await page.setViewportSize({ width: 375, height: 800 });
  await openSettingsSection(page, "When reviews run");
  await expect(fields.nth(1)).toBeVisible();
  [first, second] = await positions();
  expect(second.x).toBe(first.x);
  expect(second.y).toBeGreaterThan(first.y);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
});
