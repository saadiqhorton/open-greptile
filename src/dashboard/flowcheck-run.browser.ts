import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { FlowcheckRun, Journey, JourneyDraft, JourneyResult } from "../flowcheck/types";
import type { FlowcheckRunDetail } from "./flowcheck-api";
import { openSettingsSection } from "./settings-nav";

// The demo dashboard lists only northstar/billing and northstar/web-console, so the Flowcheck page can
// only be driven for those two. "Run all" counts every saved flow in its repository, so it gets
// web-console to itself; single-flow and folder runs are scoped by flow id and share billing by title prefix.
interface Repo {
  owner: string;
  repo: string;
}
const billing: Repo = { owner: "northstar", repo: "billing" };
const webConsole: Repo = { owner: "northstar", repo: "web-console" };
const journeysPath = "/api/flowcheck/journeys";
const runsPath = "/api/flowcheck/runs/on-demand";

function repoName(target: Repo): string {
  return `${target.owner}/${target.repo}`;
}

async function storedFlows(request: APIRequestContext, target: Repo): Promise<Journey[]> {
  const response = await request.get(`${journeysPath}?owner=${target.owner}&repo=${target.repo}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { journeys: Journey[] }).journeys;
}

async function seedFlow(request: APIRequestContext, origin: string, target: Repo, draft: JourneyDraft): Promise<Journey> {
  const response = await request.post(journeysPath, {
    headers: { Origin: origin }, data: { owner: target.owner, repo: target.repo, draft },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { journey: Journey }).journey;
}

async function cleanupFlows(request: APIRequestContext, origin: string, target: Repo, prefix: string) {
  // Only this test's random namespace is owned, including flows saved before a failing assertion.
  const owned = (await storedFlows(request, target)).filter((flow) => flow.title.startsWith(prefix));
  for (const flow of owned) {
    const response = await request.delete(`${journeysPath}/${flow.id}`, {
      headers: { Origin: origin }, data: {},
    });
    expect(response.status()).toBe(200);
  }
  expect((await storedFlows(request, target)).filter((flow) => flow.title.startsWith(prefix))).toEqual([]);
}

function draftFor(title: string, folder?: string, steps: JourneyDraft["steps"] = [{ action: "Open the saved page", checks: ["The page is visible"] }]): JourneyDraft {
  return { title, description: "A visitor completes the saved flow.", goal: "The final screen confirms success.", startingPoint: "/start", folder, steps };
}

/** The tree rows name a flow by its title, origin and step count. */
function flowName(title: string): string {
  return `${title} Custom · 1 step`;
}

/** A folder button reads its name and count together; the count may or may not be separated by a space. */
function folderName(folder: string, count: number): RegExp {
  return new RegExp(`^${folder}\\s*${count}$`);
}

async function openPage(page: Page, target: Repo, extra = "") {
  await page.goto(`/?page=flowcheck&repo=${repoName(target)}${extra}`);
  await expect(page.getByRole("button", { name: "New flow", exact: true })).toBeVisible();
}

function tree(page: Page): Locator {
  return page.getByRole("list", { name: "Flows", exact: true });
}

function rowOf(page: Page, title: string): Locator {
  return tree(page).locator("li.flowcheck-tree-flow", { has: page.getByRole("button", { name: flowName(title), exact: true }) });
}

function runStatus(page: Page): Locator {
  return page.getByRole("status").and(page.locator(".flowcheck-run-status"));
}

function chips(page: Page): Locator {
  return page.locator(".flowcheck-tree-chip");
}

async function runFlow(page: Page, title: string) {
  await tree(page).getByRole("button", { name: `Run flow ${title}`, exact: true }).click();
}

async function fillBasics(editor: Locator, draft: Pick<JourneyDraft, "title" | "description" | "goal" | "startingPoint">) {
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill(draft.title);
  await editor.getByRole("textbox", { name: "Description", exact: true }).fill(draft.description);
  await editor.getByRole("textbox", { name: "Goal", exact: true }).fill(draft.goal);
  await editor.getByRole("textbox", { name: "Starting point (optional)", exact: true }).fill(draft.startingPoint ?? "");
}

// Archived-viewer fixtures: only the external report/artifact boundary is faked.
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
function viewerFlowButton(page: Page, journey: JourneyResult) {
  return viewer(page).getByRole("list", { name: "Flows", exact: true }).getByRole("button", { name: `${journey.title} ${journey.status === "incomplete" ? "Incomplete" : journey.status === "failed" ? "Failed" : "Passed"}`, exact: true });
}
function steps(page: Page, journey = failed) {
  return viewer(page).getByRole("list", { name: `Steps of ${journey.title}`, exact: true });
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

test.describe("Flowcheck run", () => {
  test("FLOWCHECK-RUN-ALL Run all flows reports the run, marks every flow Passed, and Dismiss clears it", async ({ page, request, baseURL }) => {
    const prefix = `run-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    const alpha = `${prefix}alpha`;
    const beta = `${prefix}beta`;
    try {
      await seedFlow(request, origin, webConsole, draftFor(alpha));
      await seedFlow(request, origin, webConsole, draftFor(beta));
      await openPage(page, webConsole);
      await page.getByRole("button", { name: "Run all flows", exact: true }).click();
      // Each poll waits a second, so the running line stays up long enough to read.
      await expect(runStatus(page)).toContainText(/Running 2 flows on the default branch/, { timeout: 5000 });
      await expect(runStatus(page)).toHaveText("Run passed: 2 of 2 flows", { timeout: 15000 });
      for (const title of [alpha, beta]) {
        await expect(rowOf(page, title).locator(".flowcheck-tree-chip")).toHaveText("Passed");
      }
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      await expect(runStatus(page)).toHaveText("");
      await expect(chips(page)).toHaveCount(0);
    } finally {
      await cleanupFlows(request, origin, webConsole, prefix);
    }
  });

  test("FLOWCHECK-RUN-ONE Run flow on one row runs only that flow and shows one Passed chip", async ({ page, request, baseURL }) => {
    const prefix = `run-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    const first = `${prefix}first`;
    const second = `${prefix}second`;
    try {
      await seedFlow(request, origin, billing, draftFor(first));
      await seedFlow(request, origin, billing, draftFor(second));
      await openPage(page, billing);
      await runFlow(page, first);
      await expect(runStatus(page)).toHaveText("Run passed: 1 of 1 flows", { timeout: 15000 });
      await expect(chips(page).filter({ hasText: "Passed" })).toHaveCount(1);
      await expect(rowOf(page, first).locator(".flowcheck-tree-chip")).toHaveText("Passed");
    } finally {
      await cleanupFlows(request, origin, billing, prefix);
    }
  });

  test("FLOWCHECK-RUN-FOLDER Run folder runs its flows only, and the ungrouped flow gets no chip", async ({ page, request, baseURL }) => {
    const prefix = `run-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    const one = `${prefix}one`;
    const two = `${prefix}two`;
    const loose = `${prefix}loose`;
    try {
      await seedFlow(request, origin, billing, draftFor(one, "Auth"));
      await seedFlow(request, origin, billing, draftFor(two, "Auth"));
      await seedFlow(request, origin, billing, draftFor(loose));
      await openPage(page, billing);
      await tree(page).getByRole("button", { name: "Run folder Auth", exact: true }).click();
      await expect(runStatus(page)).toHaveText("Run passed: 2 of 2 flows", { timeout: 15000 });
      await expect(rowOf(page, one).locator(".flowcheck-tree-chip")).toHaveText("Passed");
      await expect(rowOf(page, two).locator(".flowcheck-tree-chip")).toHaveText("Passed");
      await expect(rowOf(page, loose).locator(".flowcheck-tree-chip")).toHaveCount(0);
    } finally {
      await cleanupFlows(request, origin, billing, prefix);
    }
  });

  test("FLOWCHECK-RUN-PREVIOUS A finished run appears in Previous runs as Default branch and Passed", async ({ page, request, baseURL }) => {
    const prefix = `run-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    const title = `${prefix}previous`;
    try {
      await seedFlow(request, origin, billing, draftFor(title));
      await openPage(page, billing);
      await runFlow(page, title);
      await expect(runStatus(page)).toHaveText("Run passed: 1 of 1 flows", { timeout: 15000 });
      await page.getByRole("tab", { name: "Previous runs", exact: true }).click();
      const row = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "Default branch", exact: true }) });
      await expect(row.getByRole("cell", { name: "Passed", exact: true }).first()).toBeVisible();
    } finally {
      await cleanupFlows(request, origin, billing, prefix);
    }
  });

  test("FLOWCHECK-RUN-HISTORY The flow's Runs tab lists the run with its origin, Default branch", async ({ page, request, baseURL }) => {
    const prefix = `run-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    const title = `${prefix}history`;
    try {
      await seedFlow(request, origin, billing, draftFor(title));
      await openPage(page, billing);
      await runFlow(page, title);
      await expect(runStatus(page)).toHaveText("Run passed: 1 of 1 flows", { timeout: 15000 });
      await rowOf(page, title).getByRole("button", { name: flowName(title), exact: true }).click();
      await page.getByRole("tablist", { name: "Flow sections", exact: true }).getByRole("tab", { name: "Runs", exact: true }).click();
      await expect(page.getByRole("list", { name: "Archived flow runs", exact: true })).toContainText("Default branch");
    } finally {
      await cleanupFlows(request, origin, billing, prefix);
    }
  });

  test("FLOWCHECK-RUN-API The on-demand endpoint refuses a run with no matching flows and a malformed owner", async ({ request, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    const noFlows = await request.post(runsPath, {
      headers: { Origin: origin }, data: { owner: billing.owner, repo: billing.repo, flowIds: ["no-such-flow"] },
    });
    expect(noFlows.status()).toBe(409);
    expect(await noFlows.json()).toEqual({ error: "no_flows" });

    const badOwner = await request.post(runsPath, {
      headers: { Origin: origin }, data: { owner: "bad owner!", repo: billing.repo, flowIds: ["no-such-flow"] },
    });
    expect(badOwner.status()).toBe(400);
  });

  test("FLOWCHECK-DETAIL The flow view shows its breadcrumb, opens on Instructions, and Edit moves to Settings and Cancel closes the form", async ({ page, request, baseURL }) => {
    const prefix = `run-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    const suffix = randomUUID().slice(0, 8);
    const folder = `Billing ${suffix}`;
    const title = `${prefix}detail`;
    try {
      await seedFlow(request, origin, billing, draftFor(title, folder));
      await openPage(page, billing);
      await rowOf(page, title).getByRole("button", { name: flowName(title), exact: true }).click();

      const breadcrumb = page.getByRole("navigation", { name: "Breadcrumb", exact: true });
      await expect(breadcrumb).toContainText(repoName(billing));
      await expect(breadcrumb).toContainText(folder);
      await expect(breadcrumb).toContainText(title);

      const sections = page.getByRole("tablist", { name: "Flow sections", exact: true });
      for (const label of ["Runs", "Instructions", "Settings"]) {
        await expect(sections.getByRole("tab", { name: label, exact: true })).toBeVisible();
      }
      await expect(sections.getByRole("tab", { name: "Instructions", exact: true })).toHaveAttribute("aria-selected", "true");

      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(sections.getByRole("tab", { name: "Settings", exact: true })).toHaveAttribute("aria-selected", "true");
      const form = page.getByRole("form", { name: "Edit flow", exact: true });
      await expect(form.getByRole("textbox", { name: "Title", exact: true })).toBeEditable();
      await form.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(form).toHaveCount(0);
    } finally {
      await cleanupFlows(request, origin, billing, prefix);
    }
  });

  test("FLOWCHECK-AGENT-SETUP A repository without an environment shows the agent setup prompt with Copy prompt", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(`/?page=flowcheck&repo=${repoName(webConsole)}`);
    await page.getByRole("tab", { name: "Environment", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Set up with an agent", exact: true })).toBeVisible();
    const prompt = page.getByRole("textbox", { name: "Agent setup prompt", exact: true });
    await expect(prompt).toHaveValue(new RegExp(repoName(webConsole).replace("/", "\\/")));
    await page.getByRole("button", { name: "Copy prompt", exact: true }).click();
    // Clipboard access can be refused by the browser; either outcome is a visible answer.
    const outcome = page.locator(".flowcheck-env-actions").getByRole("status");
    await expect(outcome).toHaveText(/^(Copied|Select the text and copy it\.)$/);
  });

  test("FLOWCHECK-SETTINGS-PAGE The settings page lists its sections and shows the Flowcheck configuration", async ({ page }) => {
    await page.goto("/?page=settings");
    const sections = page.getByRole("navigation", { name: "Settings sections", exact: true });
    const labels = [
      "Worker and API keys", "When reviews run", "Model and publishing", "What gets posted", "Who can approve",
      "What gets skipped", "Rules and context", "Defaults", "Rule tester",
    ] as const;
    for (const label of labels) {
      await expect(sections.getByRole("button", { name: label, exact: true })).toBeVisible();
    }
    await openSettingsSection(page, "Worker and API keys");
    await expect(page.locator("#settings-worker")).toBeVisible();
    await expect(page.locator("#settings-api-keys")).toBeVisible();
    await openSettingsSection(page, "Defaults");
    const flowcheck = page.locator("#settings-flowcheck");
    await expect(flowcheck.getByRole("heading", { name: "Flowcheck", exact: true })).toBeVisible();
    await expect(flowcheck.getByLabel("Enable Flowcheck", { exact: true })).toBeVisible();
    await openSettingsSection(page, "Rule tester");
    await expect(page.locator("#settings-rule-tester")).toBeVisible();
  });

  test("FLOWCHECK-PR-COLUMNS The archived viewer puts flows left of steps at 1800px and stacks steps below flows at 700px", async ({ page }) => {
    await page.setViewportSize({ width: 1800, height: 1000 });
    await readFlowcheckPanel(page);
    await expect(page.getByRole("list", { name: "Flows tested for this pull request", exact: true })).toHaveCount(0);
    const flowBox = await box(viewerFlowButton(page, failed));
    const stepsBox = await box(steps(page));
    await expect(steps(page)).toBeVisible();
    expect(flowBox.x + flowBox.width).toBeLessThanOrEqual(stepsBox.x);

    await page.setViewportSize({ width: 700, height: 900 });
    await readFlowcheckPanel(page);
    const narrowFlow = await box(viewerFlowButton(page, failed));
    const narrowSteps = await box(steps(page));
    expect(narrowSteps.y).toBeGreaterThan(narrowFlow.y + narrowFlow.height);
  });
});
