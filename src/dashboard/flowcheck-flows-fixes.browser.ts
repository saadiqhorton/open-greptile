import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { Journey, JourneyDraft, JourneyResult } from "../flowcheck/types";
import type { JourneyRunHistory, JourneysView } from "./flowcheck-admin-api";

// The flow and proposal endpoints are stubbed with page.route, so these tests do not depend on demo data.
const repository = "northstar/billing";
const finishedAt = Date.UTC(2026, 11, 20, 12);

function draft(title: string): JourneyDraft {
  return {
    title, description: "A visitor completes the saved flow.", goal: "The final screen confirms success.",
    startingPoint: "/start", steps: [{ action: `Open ${title}`, checks: ["The page is visible"] }],
  };
}

const saved: Journey = {
  id: "fixes-checkout", title: "Checkout payment", owner: "northstar", repo: "billing", origin: "custom", author: "maintainer",
  description: "A saved flow checked on every pull request.", goal: "Complete the saved path",
  steps: [{ action: "Open checkout", checks: ["The result is visible"] }],
  createdAt: finishedAt - 100_000, updatedAt: finishedAt - 50_000,
};

const proposal: JourneysView["proposals"][number] = {
  id: "fixes-proposal", owner: "northstar", repo: "billing", prNumber: 412, head: "abc1234",
  contentHash: "hash-refund", seenAt: finishedAt, draft: draft("Refund flow"),
};

function finishedRun(runId: string): JourneyRunHistory {
  const result: JourneyResult = {
    journeyId: saved.id, title: saved.title, origin: saved.origin, status: "passed",
    steps: [{ action: "Open checkout", checks: [{ text: "The result is visible", status: "passed", atMs: 1000 }] }],
    captions: [], durationMs: 5000,
  };
  return { runId, prNumber: 0, finishedAt, result };
}

async function stubJourneys(page: Page, proposals: JourneysView["proposals"]) {
  await page.route("**/api/flowcheck/journeys?*", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return route.fulfill({ json: { journeys: [saved], proposals } satisfies JourneysView });
  });
}

test.describe("Flowcheck flows fixes", () => {
  test("FLOWCHECK-FLOWS-DISMISS-ERROR shows a failed dismissal in the rail on the attention tab", async ({ page }) => {
    await stubJourneys(page, [proposal]);
    await page.route(`**/api/flowcheck/proposals/${proposal.id}/dismiss?*`, (route) => route.fulfill({
      status: 500, json: { error: "dismiss_failed", message: "The proposal could not be dismissed. Try again." },
    }));
    await page.goto(`/?page=flowcheck&repo=${repository}&tab=attention`);
    await expect(page.getByRole("heading", { name: "Waiting for approval", exact: false })).toBeVisible();

    await page.getByRole("button", { name: "Dismiss Refund flow", exact: true }).click();

    const alert = page.getByRole("alert").filter({ hasText: "The proposal could not be dismissed. Try again." });
    await expect(alert).toBeVisible();
    // The error sits in the sidebar next to the proposal, not in the flow detail pane.
    await expect(page.locator(".flowcheck-flows-approval").getByRole("alert")).toHaveText("The proposal could not be dismissed. Try again.");
    await expect(page.getByRole("button", { name: "Dismiss Refund flow", exact: true })).toBeEnabled();
  });

  test("FLOWCHECK-FLOWS-HISTORY-REFRESH shows a run finished from Run this flow in an open Runs tab", async ({ page }) => {
    await stubJourneys(page, []);
    let archive: JourneyRunHistory[] = [];
    await page.route(`**/api/flowcheck/journeys/${saved.id}/history`, (route) => route.fulfill({ json: { runs: archive } }));
    await page.route("**/api/flowcheck/runs/on-demand", (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      // The run is archived on the server while it runs; the open Runs tab has already loaded an empty list.
      archive = [finishedRun("fixes-run-history")];
      return route.fulfill({ json: { runId: "fixes-on-demand" } });
    });
    await page.route("**/api/flowcheck/runs/fixes-on-demand", (route) => route.fulfill({
      json: {
        run: {
          id: "fixes-on-demand", owner: "northstar", repo: "billing", number: 0, head: "main", status: "passed",
          flowCount: 1, passedCount: 1, failedCount: 0, startedAt: finishedAt - 5000, finishedAt, trigger: "manual",
          report: { journeys: [finishedRun("fixes-run-history").result], findings: [], blockers: [], attempts: 1 },
        },
        artifacts: [],
      },
    }));

    await page.goto(`/?page=flowcheck&tab=flows&repo=${repository}&flow=${saved.id}`);
    await page.getByRole("tab", { name: "Runs", exact: true }).click();
    await expect(page.getByText("No runs yet", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Run this flow", exact: true }).click();

    await expect(page.getByText("Run passed: 1 of 1 flows", { exact: true })).toBeVisible();
    await expect(page.getByText("No runs yet", { exact: true })).not.toBeVisible();
    await expect(page.getByRole("list", { name: "Archived flow runs" })).toBeVisible();
  });
});
