import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import type { FlowcheckRun, JourneyResult } from "../flowcheck/types";
import type { FlowcheckRunDetail } from "./flowcheck-api";
import { showInbox } from "./browser-helpers";

// Only the external archived report/artifact boundary is faked. These cases exercise the
// normal review-detail consumer; a 204 artifact is not evidence of decoded video/playback.
const failed: JourneyResult = {
  journeyId: "viewer-checkout", title: "Archived checkout", origin: "custom", status: "failed",
  video: "viewer-checkout.webm", durationMs: 12_000, captions: [{ atMs: 1000, text: "Inspect the archived checkout" }],
  steps: [
    {
      action: "Archived checkout: inspect the submitted order", startMs: 1000,
      checks: [
        { text: "Order heading is visible", status: "passed", atMs: 1500 },
        { text: "Payment is captured once", status: "failed", severity: "P1", observed: "Two payment captures were recorded.", atMs: 2500 },
        { text: "Receipt includes the tax breakdown", status: "failed", severity: "P2", observed: "The tax row was missing from the receipt.", atMs: 3500 },
        { text: "Preview account can sign in", status: "blocked", reason: "Preview sign-in is unavailable; restore the preview account before retrying." },
        { text: "Confirmation email arrives", status: "not_attempted" },
      ],
    },
    { action: "Archived checkout: inspect the confirmation email", checks: [{ text: "Email links to this order", status: "not_attempted" }] },
  ],
};
const incomplete: JourneyResult = {
  journeyId: "viewer-returns", title: "Archived returns", origin: "generated", status: "incomplete",
  video: "viewer-returns.webm", durationMs: 7000, captions: [],
  steps: [
    { action: "Archived returns: open the return form", startMs: 500, checks: [{ text: "Return service accepts the request", status: "blocked", reason: "Return service is unavailable." }] },
    { action: "Archived returns: inspect the shipping label", checks: [{ text: "Shipping label can be downloaded", status: "not_attempted" }] },
  ],
};
const passed: JourneyResult = {
  journeyId: "viewer-profile", title: "Archived profile", origin: "custom", status: "passed",
  video: "viewer-profile.webm", durationMs: 5000, captions: [],
  steps: [{ action: "Archived profile: save the display name", startMs: 500, checks: [{ text: "Saved display name survives reload", status: "passed", atMs: 1500 }] }],
};
const run: FlowcheckRun = {
  id: "viewer-archived-run", owner: "northstar", repo: "billing", number: 142, head: "a".repeat(40),
  status: "failed", flowCount: 3, passedCount: 1, failedCount: 1, trigger: "pull_request",
  startedAt: Date.UTC(2026, 11, 20, 12), finishedAt: Date.UTC(2026, 11, 20, 12, 1),
  report: {
    // Deliberately not display order: the consumer must prioritize failed/incomplete flows.
    journeys: [passed, failed, incomplete], findings: [], blockers: [], attempts: 1,
  },
};
const detail: FlowcheckRunDetail = {
  run,
  artifacts: [failed, incomplete, passed].map((journey) => ({ name: journey.video!, contentType: "video/webm", bytes: 1024 })),
};

function viewer(page: Page) {
  return page.getByRole("region", { name: "Flow results", exact: true });
}
function flowButton(page: Page, journey: JourneyResult) {
  return viewer(page).getByRole("list", { name: "Flows", exact: true }).getByRole("button", { name: `${journey.title} ${journey.status === "incomplete" ? "Incomplete" : journey.status === "failed" ? "Failed" : "Passed"}`, exact: true });
}
function steps(page: Page, journey = failed) {
  return viewer(page).getByRole("list", { name: `Steps of ${journey.title}`, exact: true });
}
function checkButton(page: Page, text: string, journey = failed) {
  return steps(page, journey).getByRole("button", { name: new RegExp(text) });
}
function params(page: Page) {
  return Object.fromEntries(new URL(page.url()).searchParams);
}

async function readFlowcheckPanel(page: Page, selection = "") {
  await page.route("**/api/flowcheck/runs?*", (route) => route.fulfill({ json: { runs: [run] } }));
  await page.route(`**/api/flowcheck/runs/${run.id}`, (route) => route.fulfill({ json: detail }));
  await page.route("**/api/flowcheck/candidates?*", (route) => route.fulfill({ json: { candidates: [] } }));
  await page.route(`**/api/flowcheck/runs/${run.id}/artifacts/*`, (route) => route.fulfill({ status: 204 }));
  await page.goto(`/?review=demo-0&tab=flowcheck${selection}`);
  await expect(page.getByRole("tab", { name: /^Flowcheck/ })).toHaveAttribute("aria-selected", "true");
  await expect(viewer(page).getByLabel(`Recording of ${failed.title}`, { exact: true })).toHaveAttribute("src", `/api/flowcheck/runs/${run.id}/artifacts/${failed.video}`);
}

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  expect(bounds, "The consumer control must have rendered geometry").not.toBeNull();
  return bounds!;
}

// Observe real bubbling key events after React's handler, without replacing that handler
// or claiming that an unavailable media file decoded or played.
async function pressWithoutCancellation(target: Locator, key: string) {
  await target.evaluate((element) => {
    delete (element as HTMLElement).dataset.viewerKeyPrevented;
    document.addEventListener("keydown", (event) => {
      if (event.target === element) (element as HTMLElement).dataset.viewerKeyPrevented = String(event.defaultPrevented);
    }, { once: true });
  });
  await target.press(key);
  await expect(target).toHaveAttribute("data-viewer-key-prevented", "false");
}

test.describe("Flowcheck archived viewer interactions", () => {
  test("distinguishes passed, P1/P2 failure, blocked reason and unattempted checks and restores a selected check", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await readFlowcheckPanel(page);
    // Each flow is an accordion header; the open flow's steps and checks sit inside it, so count only the headers.
    await expect(viewer(page).getByRole("list", { name: "Flows", exact: true }).locator("button.flow-viewer-flow")).toHaveText([
      /^Archived checkout.*Failed$/, /^Archived returns.*Incomplete$/, /^Archived profile.*Passed$/,
    ]);
    const cases = [
      ["Order heading is visible", "passed", "Passed"],
      ["Payment is captured once", "failed", /P1.*Failed/],
      ["Receipt includes the tax breakdown", "failed", /P2.*Failed/],
      ["Preview account can sign in", "blocked", "Blocked: Preview sign-in is unavailable; restore the preview account before retrying."],
      ["Confirmation email arrives", "not_attempted", "Not attempted"],
    ] as const;
    const colors = new Map<string, string>();
    for (const [text, status, label] of cases) {
      const button = checkButton(page, text);
      await expect(button).toHaveAttribute("data-status", status);
      await expect(button).toContainText(label);
      colors.set(status, await button.locator(".flow-viewer-outcome, .sev").first().evaluate((element) => getComputedStyle(element).color));
    }
    // Outcome words/status and rendered visual treatment must distinguish all four outcomes.
    expect(new Set(colors.values()).size).toBe(4);
    const p1 = checkButton(page, "Payment is captured once").getByText("P1", { exact: true });
    const p2 = checkButton(page, "Receipt includes the tax breakdown").getByText("P2", { exact: true });
    await expect(p1).toHaveAttribute("data-severity", "P1");
    await expect(p2).toHaveAttribute("data-severity", "P2");
    expect(await p1.evaluate((element) => getComputedStyle(element).color)).not.toBe(await p2.evaluate((element) => getComputedStyle(element).color));
    await expect(steps(page)).toContainText("Two payment captures were recorded.");
    await expect(steps(page)).toContainText("The tax row was missing from the receipt.");
    const blocked = checkButton(page, "Preview account can sign in");
    await blocked.click();
    await expect(blocked).toHaveAttribute("aria-current", "true");
    await expect(blocked).toBeFocused();
    await expect.poll(() => params(page)).toEqual({ review: "demo-0", tab: "flowcheck", flow: failed.journeyId, step: "1", check: "4" });
    await page.reload();
    await expect(checkButton(page, "Preview account can sign in")).toHaveAttribute("aria-current", "true");
    await expect(steps(page)).toContainText(failed.steps[0]!.action);
    await expect(steps(page, incomplete)).toHaveCount(0);
  });

  test("Up/Down move between archived flows, clear stale step/check URLs, retain focus and stop at both ends", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await readFlowcheckPanel(page, `&flow=${failed.journeyId}&step=1&check=2`);
    const selectedCheck = checkButton(page, "Payment is captured once");
    await selectedCheck.focus();
    await selectedCheck.press("ArrowUp");
    await expect(selectedCheck).toBeFocused();
    await expect(selectedCheck).toHaveAttribute("aria-current", "true");
    await expect.poll(() => params(page)).toEqual({ review: "demo-0", tab: "flowcheck", flow: failed.journeyId, step: "1", check: "2" });
    await selectedCheck.press("ArrowDown");
    await expect(flowButton(page, incomplete)).toBeFocused();
    await expect(flowButton(page, incomplete)).toHaveAttribute("aria-current", "true");
    await expect.poll(() => params(page)).toEqual({ review: "demo-0", tab: "flowcheck", flow: incomplete.journeyId });
    await expect(steps(page, incomplete)).toContainText("Return service is unavailable.");
    await expect(steps(page)).toHaveCount(0);
    await expect(viewer(page).getByLabel(`Recording of ${incomplete.title}`, { exact: true })).toHaveAttribute("src", `/api/flowcheck/runs/${run.id}/artifacts/${incomplete.video}`);
    await flowButton(page, incomplete).press("ArrowDown");
    await expect(flowButton(page, passed)).toBeFocused();
    await expect(steps(page, passed)).toContainText("Saved display name survives reload");
    await expect.poll(() => params(page)).toEqual({ review: "demo-0", tab: "flowcheck", flow: passed.journeyId });
    await flowButton(page, passed).press("ArrowDown");
    await expect(flowButton(page, passed)).toBeFocused();
    await expect.poll(() => params(page).flow).toBe(passed.journeyId);
    await flowButton(page, passed).press("ArrowUp");
    await expect(flowButton(page, incomplete)).toBeFocused();
    await flowButton(page, incomplete).press("ArrowUp");
    await expect(flowButton(page, failed)).toBeFocused();
    await expect(steps(page)).toContainText(failed.steps[0]!.action);
    await expect.poll(() => params(page)).toEqual({ review: "demo-0", tab: "flowcheck", flow: failed.journeyId });
  });

  test("Left/Right and Normal/Wide controls change actual recording geometry without losing selection or focus", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await readFlowcheckPanel(page);
    const selected = flowButton(page, failed);
    await selected.click();
    const initialURL = page.url();
    const recording = viewer(page).getByLabel(`Recording of ${failed.title}`, { exact: true });
    const widen = viewer(page).getByRole("button", { name: "Widen recording", exact: true });
    const original = await box(recording);
    const originalSteps = await box(steps(page));
    expect(originalSteps.x + originalSteps.width).toBeLessThanOrEqual(original.x);
    expect(originalSteps.y).toBeLessThan(original.y + original.height);
    await selected.press("ArrowRight");
    await expect(widen).toHaveAttribute("aria-pressed", "true");
    await expect(selected).toBeFocused();
    const expanded = await box(recording);
    expect(expanded.width).toBeGreaterThan(original.width * 1.4);
    expect(expanded.y + expanded.height).toBeLessThanOrEqual((await box(steps(page))).y);
    expect(page.url()).toBe(initialURL);
    await selected.press("ArrowLeft");
    await expect(widen).toHaveAttribute("aria-pressed", "false");
    await expect(selected).toBeFocused();
    expect((await box(recording)).width).toBeCloseTo(original.width, 0);
    await widen.click();
    await expect(widen).toHaveAttribute("aria-pressed", "true");
    expect((await box(recording)).width).toBeGreaterThan(original.width * 1.4);
    await widen.click();
    await expect(widen).toHaveAttribute("aria-pressed", "false");
    expect((await box(recording)).width).toBeCloseTo(original.width, 0);
    await expect(selected).toHaveAttribute("aria-current", "true");
    expect(page.url()).toBe(initialURL);
  });

  test("does not hijack modified arrows, review-search caret keys or focused native video controls", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await readFlowcheckPanel(page, `&flow=${failed.journeyId}&step=1&check=2`);
    const selected = checkButton(page, "Payment is captured once");
    await selected.focus();
    const initialURL = page.url();
    const widen = viewer(page).getByRole("button", { name: "Widen recording", exact: true });
    const recording = viewer(page).getByLabel(`Recording of ${failed.title}`, { exact: true });
    const originalWidth = (await box(recording)).width;
    for (const modifier of ["Shift", "Control", "Meta", "Alt"]) {
      for (const key of ["ArrowDown", "ArrowRight"]) await pressWithoutCancellation(selected, `${modifier}+${key}`);
      await expect(selected).toBeFocused();
      await expect(selected).toHaveAttribute("aria-current", "true");
      await expect(widen).toHaveAttribute("aria-pressed", "false");
      expect(page.url()).toBe(initialURL);
    }
    const timeline = viewer(page).getByRole("slider", { name: "Recording position", exact: true });
    await expect(timeline).toBeVisible();
    await expect(recording).not.toHaveAttribute("autoplay", "");
    await timeline.focus();
    // The timeline is a slider: Up and Down are left alone, while Left and Right seek the recording and are handled
    // (default prevented). Neither pair may move the selected check or the address.
    for (const key of ["ArrowDown", "ArrowUp"]) await pressWithoutCancellation(timeline, key);
    for (const key of ["ArrowRight", "ArrowLeft"]) await timeline.press(key);
    await expect(timeline).toBeFocused();
    await expect(widen).toHaveAttribute("aria-pressed", "false");
    await expect(selected).toHaveAttribute("aria-current", "true");
    expect(page.url()).toBe(initialURL);
    expect((await box(recording)).width).toBeCloseTo(originalWidth, 0);
    await showInbox(page);
    const search = page.getByRole("searchbox", { name: "Search reviews" });
    await search.fill("billing");
    await pressWithoutCancellation(search, "ArrowLeft");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("billing");
    expect(await search.evaluate((element) => (element as HTMLInputElement).selectionStart)).toBe(6);
    await pressWithoutCancellation(search, "ArrowDown");
    await expect(selected).toHaveAttribute("aria-current", "true");
    await expect(widen).toHaveAttribute("aria-pressed", "false");
    expect(page.url()).toBe(initialURL);
  });

  test("375px stacks readable archived steps and recording without overflow and keeps unreached checks selectable", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 1000 });
    await readFlowcheckPanel(page);
    const recording = viewer(page).getByLabel(`Recording of ${failed.title}`, { exact: true });
    const stepBounds = await box(steps(page));
    const recordingBounds = await box(recording);
    expect(stepBounds.y + stepBounds.height).toBeLessThanOrEqual(recordingBounds.y);
    for (const bounds of [stepBounds, recordingBounds]) {
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(375);
    }
    await checkButton(page, "Receipt includes the tax breakdown").click();
    await expect(checkButton(page, "Receipt includes the tax breakdown")).toHaveAttribute("aria-current", "true");
    await expect.poll(() => params(page)).toEqual({ review: "demo-0", tab: "flowcheck", flow: failed.journeyId, step: "1", check: "3" });
    await flowButton(page, incomplete).click();
    await expect(steps(page, incomplete)).toContainText("Blocked: Return service is unavailable.");
    const unreached = checkButton(page, "Shipping label can be downloaded", incomplete);
    await expect(unreached).toContainText("Not attempted");
    await unreached.click();
    await expect(unreached).toHaveAttribute("aria-current", "true");
    await expect(unreached).toBeFocused();
    await expect.poll(() => params(page)).toEqual({ review: "demo-0", tab: "flowcheck", flow: incomplete.journeyId, step: "2", check: "1" });
    await expect(viewer(page).getByRole("button", { name: "Step 2: Archived returns: inspect the shipping label (not reached)", exact: true })).toHaveAttribute("aria-current", "step");
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await viewer(page).evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  });
});
