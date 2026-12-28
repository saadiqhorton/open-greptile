import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { EnvironmentBlocker, Journey, JourneyResult, StepOutcome } from "../flowcheck/types";
import type { JourneyRunHistory } from "./flowcheck-admin-api";
import type { EnvironmentView } from "../worker/flowcheck-environment-routes";

// Only the flowcheck admin endpoints behind the Flows tree and the Attention tab are stubbed. Everything else,
// including /api/settings, still goes to the demo server, which supplies northstar/billing.
const repository = "northstar/billing";
const finishedAt = Date.UTC(2026, 11, 20, 12);

function flow(id: string, title: string): Journey {
  return {
    id, title, owner: "northstar", repo: "billing", origin: "custom", author: "maintainer",
    description: "A saved flow checked on every pull request.", goal: "Complete the saved path",
    steps: [{ action: `Open ${title}`, checks: ["The result is visible"] }],
    createdAt: finishedAt - 100_000, updatedAt: finishedAt - 50_000,
  };
}

const failing = flow("review-fix-checkout", "Checkout payment");
const passing = flow("review-fix-profile", "Profile settings");

function runOf(journey: Journey, status: JourneyResult["status"], steps: StepOutcome[]): JourneyRunHistory {
  const result: JourneyResult = {
    journeyId: journey.id, title: journey.title, origin: journey.origin, status, steps, captions: [], durationMs: 9000,
  };
  return { runId: `${journey.id}-run`, prNumber: 302, finishedAt, result };
}

const failedRun = runOf(failing, "failed", [{
  action: "Submit the order", startMs: 1000,
  checks: [{ text: "Payment is captured once", status: "failed", severity: "P1", observed: "Two payment captures were recorded.", atMs: 2500 }],
}]);
const passedRun = runOf(passing, "passed", [{
  action: "Save the display name", checks: [{ text: "Saved name survives reload", status: "passed" }],
}]);

const openBlocker: EnvironmentBlocker = {
  id: "blocker-review-fix", runId: "review-fix-checkout-run", kind: "missing_variable",
  message: "PAYMENT_KEY is not set for the preview environment", status: "open",
  firstSeenAt: finishedAt - 60_000, lastSeenAt: finishedAt, count: 2,
};

function environment(blockers: EnvironmentBlocker[]): EnvironmentView {
  return {
    config: {
      setupScript: "", setupInstructions: "",
      buildNetwork: { internet: true, domains: "trusted", custom: [] },
      reviewNetwork: { internet: false, domains: "trusted", custom: [] },
    },
    configured: true, variables: [], builds: [], blockers, current: null, needsBuild: false,
    simulations: { used: 0, limit: 0, runs: [] },
  };
}

interface Stubs {
  /** A list of runs, or `"missing"` for a history request that fails with 404 (for example, a flow deleted in another tab). */
  histories: Record<string, JourneyRunHistory[] | "missing">;
  blockers?: EnvironmentBlocker[];
  /** When set, the environment request fails with this status. */
  environmentStatus?: number;
}

async function stubFlowcheck(page: Page, stubs: Stubs) {
  await page.route("**/api/flowcheck/journeys?*", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ json: { journeys: [failing, passing], proposals: [] } });
  });
  for (const journey of [failing, passing]) {
    await page.route(`**/api/flowcheck/journeys/${journey.id}/history`, (route) => {
      const history = stubs.histories[journey.id] ?? [];
      if (history === "missing") return route.fulfill({ status: 404, json: { error: "Flow not found" } });
      return route.fulfill({ json: { runs: history } });
    });
  }
  await page.route("**/api/flowcheck/environment?*", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (stubs.environmentStatus) return route.fulfill({ status: stubs.environmentStatus, json: { error: "Environment unavailable" } });
    return route.fulfill({ json: environment(stubs.blockers ?? []) });
  });
}

function blockerSection(page: Page) {
  return page.locator(".flowcheck-attention-section > section", { has: page.getByRole("heading", { name: /^Open blockers/ }) });
}

function failingSection(page: Page) {
  return page.locator(".flowcheck-attention-section > section", { has: page.getByRole("heading", { name: "Failing flows", exact: true }) });
}

test.describe("Flowcheck review fixes", () => {
  test("FLOWCHECK-REVIEW-FIX-DRAFT keeps an open new-flow draft reachable after switching tabs", async ({ page }) => {
    await stubFlowcheck(page, { histories: { [failing.id]: [failedRun], [passing.id]: [passedRun] } });
    await page.goto(`/?page=flowcheck&repo=${repository}&tab=flows`);
    await page.getByRole("button", { name: "New flow", exact: true }).click();
    const draft = page.getByRole("form", { name: "New flow", exact: true });
    await expect(draft).toBeVisible();

    await page.getByRole("tab", { name: "Previous runs", exact: true }).click();
    await expect(page.getByRole("form", { name: "New flow", exact: true })).toHaveCount(0);

    await page.getByRole("tab", { name: "Flows", exact: true }).click();
    await expect(page.getByRole("form", { name: "New flow", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save flow", exact: true })).toBeVisible();
  });

  test("FLOWCHECK-REVIEW-FIX-BLOCKER-ERROR says blockers could not load instead of reporting none", async ({ page }) => {
    await stubFlowcheck(page, { histories: { [failing.id]: [passedRun], [passing.id]: [passedRun] }, environmentStatus: 500 });
    await page.goto(`/?page=flowcheck&repo=${repository}&tab=attention`);
    await expect(blockerSection(page).getByText("Could not load blockers.", { exact: true })).toBeVisible();
    await expect(page.getByText("No open blockers.", { exact: true })).toHaveCount(0);
  });

  test("FLOWCHECK-REVIEW-FIX-HISTORY-ERROR still shows blockers when one flow's history fails", async ({ page }) => {
    await stubFlowcheck(page, {
      histories: { [failing.id]: "missing", [passing.id]: [passedRun] },
      blockers: [openBlocker],
    });
    await page.goto(`/?page=flowcheck&repo=${repository}&tab=attention`);
    await expect(blockerSection(page).getByText(openBlocker.message, { exact: true })).toBeVisible();
    await expect(page.getByText("Could not load history for 1 flow, so they may be missing here.", { exact: true })).toBeVisible();
    await expect(failingSection(page).getByRole("button", { name: /Checkout payment/ })).toHaveCount(0);
  });

  test("FLOWCHECK-REVIEW-FIX-HISTORY-OK keeps the failing list when every history loads", async ({ page }) => {
    await stubFlowcheck(page, { histories: { [failing.id]: [failedRun], [passing.id]: [passedRun] }, blockers: [] });
    await page.goto(`/?page=flowcheck&repo=${repository}&tab=attention`);
    await expect(failingSection(page).getByRole("button", { name: /Checkout payment/ })).toHaveCount(1);
    await expect(page.getByText("Could not load history", { exact: false })).toHaveCount(0);
  });
});
