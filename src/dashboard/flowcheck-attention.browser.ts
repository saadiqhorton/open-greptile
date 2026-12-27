import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { EnvironmentBlocker, Journey, JourneyResult, StepOutcome } from "../flowcheck/types";
import type { JourneyRunHistory } from "./flowcheck-admin-api";
import type { EnvironmentView } from "../worker/flowcheck-environment-routes";

// Only the flowcheck admin endpoints behind the Attention tab and the Flows tree are stubbed. Everything else,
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

const failing = flow("attention-checkout", "Checkout payment");
const passing = flow("attention-profile", "Profile settings");

function runOf(journey: Journey, status: JourneyResult["status"], steps: StepOutcome[]): JourneyRunHistory {
  const result: JourneyResult = {
    journeyId: journey.id, title: journey.title, origin: journey.origin, status, steps, captions: [], durationMs: 9000,
  };
  return { runId: `${journey.id}-run`, prNumber: 301, finishedAt, result };
}

const failedRun = runOf(failing, "failed", [{
  action: "Submit the order", startMs: 1000,
  checks: [
    { text: "Order heading is visible", status: "passed", atMs: 1500 },
    { text: "Payment is captured once", status: "failed", severity: "P1", observed: "Two payment captures were recorded.", atMs: 2500 },
  ],
}]);
const passedFailingRun = runOf(failing, "passed", [{
  action: "Submit the order", startMs: 1000,
  checks: [{ text: "Payment is captured once", status: "passed", atMs: 2500 }],
}]);
const passedRun = runOf(passing, "passed", [{
  action: "Save the display name", checks: [{ text: "Saved name survives reload", status: "passed" }],
}]);

const openBlocker: EnvironmentBlocker = {
  id: "blocker-payment-key", runId: "attention-checkout-run", kind: "missing_variable",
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

async function stubAttention(page: Page, histories: Record<string, JourneyRunHistory[]>, blockers: EnvironmentBlocker[]) {
  await page.route("**/api/flowcheck/journeys?*", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ json: { journeys: [failing, passing], proposals: [] } });
  });
  for (const journey of [failing, passing]) {
    await page.route(`**/api/flowcheck/journeys/${journey.id}/history`, (route) => route.fulfill({ json: { runs: histories[journey.id] ?? [] } }));
  }
  await page.route("**/api/flowcheck/environment?*", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ json: environment(blockers) });
  });
}

async function openAttention(page: Page) {
  await page.goto(`/?page=flowcheck&repo=${repository}&tab=attention`);
  await expect(page.getByRole("heading", { name: "Failing flows", exact: true })).toBeVisible();
}

function failingSection(page: Page) {
  return page.locator(".flowcheck-attention-section > section", { has: page.getByRole("heading", { name: "Failing flows", exact: true }) });
}

function blockerSection(page: Page) {
  return page.locator(".flowcheck-attention-section > section", { has: page.getByRole("heading", { name: /^Open blockers/ }) });
}

test.describe("Flowcheck attention", () => {
  test("FLOWCHECK-ATTENTION-FAILING lists only the flow whose latest run failed", async ({ page }) => {
    await stubAttention(page, { [failing.id]: [failedRun], [passing.id]: [passedRun] }, []);
    await openAttention(page);
    const card = failingSection(page).getByRole("button", { name: /Checkout payment/ });
    await expect(card).toHaveCount(1);
    await expect(card).toContainText("1 of 2 checks failed");
    await expect(card).toContainText("Payment is captured once");
    await expect(failingSection(page).getByRole("button", { name: /Profile settings/ })).toHaveCount(0);
    await expect(page.getByText("No flow is failing.", { exact: true })).not.toBeVisible();
  });

  test("FLOWCHECK-ATTENTION-NONE shows the empty message when every flow passed", async ({ page }) => {
    await stubAttention(page, { [failing.id]: [passedFailingRun], [passing.id]: [passedRun] }, []);
    await openAttention(page);
    await expect(failingSection(page).getByText("No flow is failing.", { exact: true })).toBeVisible();
    await expect(failingSection(page).getByRole("button")).toHaveCount(0);
  });

  test("FLOWCHECK-ATTENTION-BLOCKERS lists an open blocker and hides the empty message", async ({ page }) => {
    await stubAttention(page, { [failing.id]: [passedFailingRun], [passing.id]: [passedRun] }, [openBlocker]);
    await openAttention(page);
    const section = blockerSection(page);
    await expect(section.getByText(openBlocker.message, { exact: true })).toBeVisible();
    await expect(section).toContainText("Seen 2 times");
    await expect(page.getByText("No open blockers.", { exact: true })).not.toBeVisible();
  });

  test("FLOWCHECK-ATTENTION-BLOCKERS shows the empty message with zero blockers", async ({ page }) => {
    await stubAttention(page, { [failing.id]: [passedFailingRun], [passing.id]: [passedRun] }, []);
    await openAttention(page);
    await expect(blockerSection(page).getByText("No open blockers.", { exact: true })).toBeVisible();
  });

  test("FLOWCHECK-ATTENTION-OPEN opens the failing flow in the tree", async ({ page }) => {
    await stubAttention(page, { [failing.id]: [failedRun], [passing.id]: [passedRun] }, []);
    await openAttention(page);
    await failingSection(page).getByRole("button", { name: /Checkout payment/ }).click();
    const tree = page.getByRole("list", { name: "Flows", exact: true });
    await expect(tree.getByRole("button", { name: /^Checkout payment/ })).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByText("Checkout payment", { exact: true })).toBeVisible();
  });
});
