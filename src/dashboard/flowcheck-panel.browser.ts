import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { FlowcheckRun, FlowResult } from "../flowcheck/types";
import type { FlowcheckRunDetail } from "./flowcheck-api";

// Only the archived run API boundary is faked. The panel's own list, selection and detail
// consumers run for real. "Checkout" was retested in the latest run; "Search" was only tested
// by the earlier run, so the flows list must span both runs.
function flow(flowId: string, title: string, status: FlowResult["status"], message?: string): FlowResult {
  return {
    flowId, title, status, durationMs: 1000,
    attempts: [{ attempt: 1, status, artifacts: [], ...(message ? { message } : {}) }],
  };
}

function run(id: string, startedAt: number, flows: FlowResult[]): FlowcheckRun {
  const failedCount = flows.filter((item) => item.status !== "passed").length;
  return {
    id, owner: "northstar", repo: "billing", number: 142, head: "b".repeat(40),
    status: "failed", flowCount: flows.length, passedCount: flows.length - failedCount, failedCount,
    trigger: "pull_request", startedAt, finishedAt: startedAt + 60_000,
    results: { setup: { status: "passed" }, flows },
  };
}

const earlier = run("flowcheck-run-earlier", Date.UTC(2026, 11, 20, 12), [
  flow("checkout", "Checkout", "passed"),
  flow("search", "Search", "failed", "Search results never appeared."),
]);
const latest = run("flowcheck-run-latest", Date.UTC(2026, 11, 21, 12), [
  flow("checkout", "Checkout", "failed", "Payment button stayed disabled."),
]);

function panel(page: Page) {
  return page.getByRole("region", { name: "Flowcheck", exact: true });
}
function testedFlows(page: Page) {
  return panel(page).getByRole("list", { name: "Flows tested for this pull request", exact: true });
}

async function readFlowcheckPanel(page: Page, selection = "") {
  const detailOf = (item: FlowcheckRun): FlowcheckRunDetail => ({ run: item, artifacts: [] });
  await page.route("**/api/flowcheck/runs?*", (route) => route.fulfill({ json: { runs: [latest, earlier] } }));
  await page.route(`**/api/flowcheck/runs/${latest.id}`, (route) => route.fulfill({ json: detailOf(latest) }));
  await page.route(`**/api/flowcheck/runs/${earlier.id}`, (route) => route.fulfill({ json: detailOf(earlier) }));
  await page.route("**/api/flowcheck/candidates?*", (route) => route.fulfill({ json: { candidates: [] } }));
  await page.goto(`/?review=demo-0&tab=flowcheck${selection}`);
  await expect(page.getByRole("tab", { name: "Flowcheck", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(testedFlows(page)).toBeVisible();
}

test.describe("Flowcheck flows across runs", () => {
  test("lists every flow tested across the pull request's runs, not only the latest run", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await readFlowcheckPanel(page);
    await expect(testedFlows(page).getByRole("button")).toHaveText([/^Checkout/, /^Search/]);
    await expect(testedFlows(page).getByRole("button", { name: /^Search/ })).toContainText("Failed");
  });

  test("opens the run that tested a flow when the Flowcheck link names that flow", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await readFlowcheckPanel(page, "&flow=search");
    await expect(testedFlows(page).getByRole("button", { name: /^Search/ })).toHaveAttribute("aria-current", "true");
    await expect(panel(page).locator('li[data-selected="true"]')).toContainText("Search");
    await expect(panel(page).getByText("Search results never appeared.", { exact: true })).toBeVisible();
    // The earlier run's Checkout passed; the latest run's Checkout failed.
    await expect(panel(page).locator("li.flowcheck-flow").filter({ hasText: "Checkout" }).getByText("Passed", { exact: true })).toBeVisible();
    await expect(panel(page).getByText("Showing the newest run that tested this flow", { exact: false })).toBeVisible();
  });

  test("opens the older run when a tested flow from it is clicked in the Flowcheck tab", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await readFlowcheckPanel(page);
    await testedFlows(page).getByRole("button", { name: /^Search/ }).click();
    await expect(page).toHaveURL(/[?&]flow=search(&|$)/);
    await expect(panel(page).locator('li[data-selected="true"]')).toContainText("Search");
    await expect(panel(page).getByText("Search results never appeared.", { exact: true })).toBeVisible();
  });

  test("keeps the tested flows list inside a 375px viewport without horizontal overflow", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await readFlowcheckPanel(page);
    const bounds = await testedFlows(page).boundingBox();
    expect(bounds, "The tested flows list must have rendered geometry").not.toBeNull();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(375);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
