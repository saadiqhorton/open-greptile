import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";
import type { Journey, JourneyResult } from "../flowcheck/types";
import type { JourneyRunHistory } from "./flowcheck-admin-api";
import type { FlowcheckRunDetail } from "./flowcheck-api";

const repository = "northstar/billing";
const otherRepository = "northstar/web-console";
const finishedAt = Date.UTC(2026, 11, 20, 12);

function flow(id: string, title: string, repo = "billing"): Journey {
  return {
    id, title, owner: "northstar", repo, origin: "custom", author: "maintainer",
    description: "A saved flow with instructions edited after its archived runs.", goal: "Complete checkout",
    steps: [{ action: `Current edited instructions for ${title}`, checks: ["Current check"] }],
    createdAt: finishedAt - 100_000, updatedAt: finishedAt + 100_000,
  };
}

const checkout = flow("history-checkout", "Checkout history");
const returns = flow("history-returns", "Returns history");
const consoleFlow = flow("history-console", "Console history", "web-console");

function archived(journey: Journey, index: number): JourneyRunHistory {
  const result: JourneyResult = {
    journeyId: journey.id, title: `Archived ${journey.title} ${index}`, origin: journey.origin, status: "passed",
    steps: [{ action: `Archived action ${journey.id} ${index}`, startMs: 2000, checks: [{ text: `Archived check ${index}`, status: "passed", atMs: 3000 }] }],
    captions: [{ atMs: 2000, text: `Archived caption ${index}` }], durationMs: 10_000,
    ...(index === 51 ? {} : { video: `${journey.id}-${index}.webm` }),
  };
  return { runId: `${journey.id}-run-${index}`, prNumber: 200 + index, finishedAt: finishedAt + index * 1000, result };
}

const runs = Array.from({ length: 51 }, (_, index) => archived(checkout, 51 - index));
const returnsRun = archived(returns, 1);
const consoleRun = archived(consoleFlow, 1);

function detail(entry: JourneyRunHistory, journey: Journey, available = true): FlowcheckRunDetail {
  return {
    run: {
      id: entry.runId, owner: journey.owner, repo: journey.repo, number: entry.prNumber,
      head: "a".repeat(40), status: "passed", flowCount: 2, passedCount: 1, failedCount: 1,
      startedAt: entry.finishedAt - 10_000, finishedAt: entry.finishedAt, trigger: "pull_request",
      report: {
        // The failed other flow sorts first in the shared viewer. Neither it nor the run-detail
        // copy of this flow may replace the exact archived history snapshot.
        journeys: [
          { ...entry.result, journeyId: "unrelated-flow", title: "Unrelated failed flow", status: "failed" },
          { ...entry.result, steps: [{ action: "Run detail copy is not the archived snapshot", checks: [] }] },
        ],
        findings: [{ journeyId: "unrelated-flow", step: 0, check: 0, severity: "P1", title: "Unrelated finding", detail: "Must not appear in this history." }],
        blockers: [], attempts: 1,
      },
    },
    artifacts: available && entry.result.video ? [{ name: entry.result.video, bytes: 1024, contentType: "video/webm" }] : [],
  };
}

async function seedHistory(page: Page) {
  await page.route("**/api/flowcheck/journeys?*", async (route) => {
    const repo = new URL(route.request().url()).searchParams.get("repo");
    await route.fulfill({ json: { journeys: repo === "billing" ? [checkout, returns] : [consoleFlow], proposals: [] } });
  });
  for (const [journey, history] of [[checkout, runs], [returns, [returnsRun]], [consoleFlow, [consoleRun]]] as const) {
    await page.route(`**/api/flowcheck/journeys/${journey.id}/history`, (route) => route.fulfill({ json: { runs: history } }));
    for (const entry of history) {
      await page.route(`**/api/flowcheck/runs/${entry.runId}`, (route) => route.fulfill({ json: detail(entry, journey) }));
    }
  }
  // These tests inspect the real video element/consumer URL, not a pretend decoded recording.
  // Producer-backed playback is exercised by the retained dashboard inspection journey.
  await page.route("**/api/flowcheck/runs/*/artifacts/*", (route) => route.fulfill({ status: 204 }));
}

async function openHistory(page: Page) {
  await page.goto(`/?page=flowcheck&tab=flows&repo=${repository}`);
  await page.getByRole("button", { name: new RegExp(`^${checkout.title}`) }).click();
  await page.getByRole("tab", { name: "Runs", exact: true }).click();
  await expect(page.getByRole("region", { name: "Selected archived run" })).toBeVisible();
}

function runButton(page: Page, number: number) {
  return page.getByRole("button", { name: new RegExp(`^View run for PR #${number},`) });
}

function recording(page: Page) {
  return page.getByRole("region", { name: "Selected archived run" });
}

function holdResponse() {
  const requested = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  return {
    release: released.resolve,
    waiting: requested.promise,
    respond: async (route: Route, json: FlowcheckRunDetail) => {
      requested.resolve();
      await released.promise;
      await route.fulfill({ json });
    },
  };
}

test.describe("Flowcheck history inspection", () => {
  test("selects earlier recordings with archived steps and keeps all 51 results", async ({ page }) => {
    await seedHistory(page);
    await openHistory(page);
    const selected = recording(page);
    // The newest result has no video, so default to the newest recorded entry without autoplay.
    await expect(runButton(page, 250)).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("list", { name: "Archived flow runs" }).getByRole("button")).toHaveCount(51);
    await expect(selected.locator("video")).toHaveAttribute("src", `/api/flowcheck/runs/${runs[1]!.runId}/artifacts/${runs[1]!.result.video}`);
    await expect(selected.getByRole("slider", { name: "Recording position", exact: true })).toBeVisible();
    await expect(selected.locator("video")).not.toHaveAttribute("autoplay", "");
    await runButton(page, 202).click();
    await expect(runButton(page, 202)).toHaveAttribute("aria-current", "true");
    await expect(selected.locator("video")).toHaveAttribute("src", `/api/flowcheck/runs/${checkout.id}-run-2/artifacts/${checkout.id}-2.webm`);
    await expect(selected.getByRole("list", { name: "Steps of Archived Checkout history 2" })).toContainText(`Archived action ${checkout.id} 2`);
    await expect(selected).not.toContainText("Current edited instructions");
    await expect(selected).not.toContainText("Run detail copy");
    await expect(selected).not.toContainText("Unrelated failed flow");
    await expect(selected).not.toContainText("Unrelated finding");
    await selected.getByRole("button", { name: `Step 1: Archived action ${checkout.id} 2`, exact: true }).click();
    await expect(selected.getByRole("button", { name: `Step 1: Archived action ${checkout.id} 2`, exact: true })).toHaveAttribute("aria-current", "step");
    await runButton(page, 201).click();
    await expect(selected.locator("video")).toHaveAttribute("src", `/api/flowcheck/runs/${checkout.id}-run-1/artifacts/${checkout.id}-1.webm`);
  });

  test("shows no-recording, expired, and retryable run errors at 375px", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 900 });
    await seedHistory(page);
    const expired = runs.find((run) => run.prNumber === 202)!;
    const unavailable = runs.find((run) => run.prNumber === 203)!;
    let fail = true;
    await page.route(`**/api/flowcheck/runs/${expired.runId}`, (route) => route.fulfill({ json: detail(expired, checkout, false) }));
    await page.route(`**/api/flowcheck/runs/${unavailable.runId}`, (route) => route.fulfill(fail ? { status: 404 } : { json: detail(unavailable, checkout) }));
    await openHistory(page);
    await runButton(page, 251).click();
    await expect(recording(page)).toContainText("This flow has no recording.");
    await expect(recording(page).locator("video")).toHaveCount(0);
    await runButton(page, 202).click();
    await expect(recording(page)).toContainText("Recording expired. Recordings are kept for 30 days.");
    await expect(recording(page)).toContainText(`Archived action ${checkout.id} 2`);
    await runButton(page, 203).click();
    await expect(recording(page).getByRole("alert")).toHaveText("Flowcheck request failed (HTTP 404).");
    fail = false;
    await recording(page).getByRole("button", { name: "Try loading recording again" }).click();
    await expect(recording(page).locator("video")).toHaveAttribute("src", `/api/flowcheck/runs/${unavailable.runId}/artifacts/${unavailable.result.video}`);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test("ignores late run details after quick run, flow, tab, and repository changes", async ({ page }) => {
    await seedHistory(page);
    await openHistory(page);
    const old = runs.find((run) => run.prNumber === 202)!;
    const held = holdResponse();
    await page.route(`**/api/flowcheck/runs/${old.runId}`, (route) => held.respond(route, detail(old, checkout)));
    await runButton(page, 202).click();
    await held.waiting;
    await expect(recording(page).getByRole("status")).toHaveText("Loading recording…");
    await runButton(page, 250).click();
    await expect(recording(page)).toContainText(`Archived action ${checkout.id} 50`);
    const late = page.waitForResponse((response) => response.url().endsWith(`/runs/${old.runId}`));
    held.release();
    await late;
    await expect(recording(page)).toContainText(`Archived action ${checkout.id} 50`);
    await expect(recording(page)).not.toContainText(`Archived action ${checkout.id} 2`);

    const heldFlow = holdResponse();
    await page.route(`**/api/flowcheck/runs/${old.runId}`, (route) => heldFlow.respond(route, detail(old, checkout)));
    await runButton(page, 202).click();
    await heldFlow.waiting;
    await page.getByRole("button", { name: new RegExp(`^${returns.title}`) }).click();
    await expect(page.getByRole("tab", { name: "Instructions", exact: true })).toHaveAttribute("aria-selected", "true");
    await page.getByRole("tab", { name: "Runs", exact: true }).click();
    await expect(recording(page)).toContainText(`Archived action ${returns.id} 1`);
    const lateFlow = page.waitForResponse((response) => response.url().endsWith(`/runs/${old.runId}`));
    heldFlow.release();
    await lateFlow;
    await expect(recording(page)).toContainText(`Archived action ${returns.id} 1`);
    await expect(recording(page)).not.toContainText("Checkout history");

    await page.getByRole("button", { name: new RegExp(`^${checkout.title}`) }).click();
    await page.getByRole("tab", { name: "Runs", exact: true }).click();
    await expect(runButton(page, 250)).toHaveAttribute("aria-current", "true");
    const heldTab = holdResponse();
    await page.route(`**/api/flowcheck/runs/${old.runId}`, (route) => heldTab.respond(route, detail(old, checkout)));
    await runButton(page, 202).click();
    await heldTab.waiting;
    await page.getByRole("tab", { name: "Instructions", exact: true }).click();
    const lateTab = page.waitForResponse((response) => response.url().endsWith(`/runs/${old.runId}`));
    heldTab.release();
    await lateTab;
    await expect(recording(page)).toHaveCount(0);
    await page.getByRole("tab", { name: "Runs", exact: true }).click();
    await expect(recording(page)).toContainText(`Archived action ${checkout.id} 50`);

    const heldRepo = holdResponse();
    await page.route(`**/api/flowcheck/runs/${old.runId}`, (route) => heldRepo.respond(route, detail(old, checkout)));
    await runButton(page, 202).click();
    await heldRepo.waiting;
    await page.getByRole("combobox", { name: "Repository", exact: true }).selectOption(otherRepository);
    await expect(recording(page)).toHaveCount(0);
    await page.getByRole("button", { name: new RegExp(`^${consoleFlow.title}`) }).click();
    await page.getByRole("tab", { name: "Runs", exact: true }).click();
    await expect(recording(page)).toContainText(`Archived action ${consoleFlow.id} 1`);
    const lateRepo = page.waitForResponse((response) => response.url().endsWith(`/runs/${old.runId}`));
    heldRepo.release();
    await lateRepo;
    await expect(recording(page)).toContainText(`Archived action ${consoleFlow.id} 1`);
    await expect(recording(page)).not.toContainText("Checkout history");
  });

  test("opens archived recordings when repository capitalization differs from the run", async ({ page }) => {
    await seedHistory(page);
    const reply = detail(runs[1]!, checkout);
    reply.run.owner = "NorthStar";
    reply.run.repo = "Billing";
    await page.route(`**/api/flowcheck/runs/${reply.run.id}`, (route) => route.fulfill({ json: reply }));
    await openHistory(page);
    await expect(recording(page).locator("video")).toHaveAttribute(
      "src", `/api/flowcheck/runs/${runs[1]!.runId}/artifacts/${runs[1]!.result.video}`,
      { timeout: 5000 },
    );
    await expect(recording(page).getByRole("alert")).toHaveCount(0);
  });

  test("opens report editor links for a case-equivalent repository", async ({ page }) => {
    await seedHistory(page);
    await page.goto(`/?page=flowcheck&tab=flows&repo=NorthStar%2FBilling&flow=${checkout.id}&edit=1`);
    const editor = page.getByRole("form", { name: "Edit flow" });
    await expect(editor.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(checkout.title, { timeout: 5000 });
    await expect(editor.getByRole("textbox", { name: "Action", exact: true })).toHaveValue(`Current edited instructions for ${checkout.title}`);
  });

  test("opens case-equivalent editor links to a repository other than the first", async ({ page }) => {
    await seedHistory(page);
    await page.goto(`/?page=flowcheck&tab=flows&repo=NorthStar%2FWeb-Console&flow=${consoleFlow.id}&edit=1`);
    await expect(page.getByRole("combobox", { name: "Repository", exact: true })).toHaveValue(otherRepository);
    const editor = page.getByRole("form", { name: "Edit flow" });
    await expect(editor.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(consoleFlow.title);
    await expect(editor.getByRole("textbox", { name: "Action", exact: true })).toHaveValue(`Current edited instructions for ${consoleFlow.title}`);
  });

  test("report Edit flow links open the intended saved editor without replacing archived history", async ({ page }) => {
    await seedHistory(page);
    await page.goto(`/?page=flowcheck&tab=flows&repo=${repository}&flow=${checkout.id}&edit=1`);
    const editor = page.getByRole("form", { name: "Edit flow" });
    await expect(editor.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(checkout.title);
    await expect(editor.getByRole("textbox", { name: "Action", exact: true })).toHaveValue(`Current edited instructions for ${checkout.title}`);
    await editor.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("tab", { name: "Runs", exact: true }).click();
    await runButton(page, 202).click();
    await expect(recording(page)).toContainText(`Archived action ${checkout.id} 2`);
    await expect(recording(page)).not.toContainText("Current edited instructions");
    await page.getByRole("combobox", { name: "Repository", exact: true }).selectOption(otherRepository);
    await expect(editor).toHaveCount(0);
    await expect(recording(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: new RegExp(`^${consoleFlow.title}`) })).toBeVisible();
  });
});
