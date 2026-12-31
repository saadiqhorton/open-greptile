import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { Journey, JourneyDraft } from "../flowcheck/types";

const owner = "northstar";
const repo = "billing";
const repository = `${owner}/${repo}`;
const journeysPath = "/api/flowcheck/journeys";

async function storedFlows(request: APIRequestContext): Promise<Journey[]> {
  const response = await request.get(`${journeysPath}?owner=${owner}&repo=${repo}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { journeys: Journey[] }).journeys;
}

async function seedFlow(request: APIRequestContext, origin: string, draft: JourneyDraft): Promise<Journey> {
  const response = await request.post(journeysPath, {
    headers: { Origin: origin }, data: { owner, repo, draft },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { journey: Journey }).journey;
}

async function cleanupFlows(request: APIRequestContext, origin: string, prefix: string) {
  // Only this test's random namespace is owned, including flows saved before a failing assertion.
  const owned = (await storedFlows(request)).filter((flow) => flow.title.startsWith(prefix));
  for (const flow of owned) {
    const response = await request.delete(`${journeysPath}/${flow.id}`, {
      headers: { Origin: origin }, data: {},
    });
    expect(response.status()).toBe(200);
  }
  expect((await storedFlows(request)).filter((flow) => flow.title.startsWith(prefix))).toEqual([]);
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

async function openPage(page: Page, extra = "") {
  await page.goto(`/?page=flowcheck&repo=${repository}${extra}`);
  await expect(page.getByRole("button", { name: "New flow", exact: true })).toBeVisible();
}

function tree(page: Page): Locator {
  return page.getByRole("list", { name: "Flows", exact: true });
}

async function fillBasics(editor: Locator, draft: Pick<JourneyDraft, "title" | "description" | "goal" | "startingPoint">) {
  await editor.getByRole("textbox", { name: "Title", exact: true }).fill(draft.title);
  await editor.getByRole("textbox", { name: "Description", exact: true }).fill(draft.description);
  await editor.getByRole("textbox", { name: "Goal", exact: true }).fill(draft.goal);
  await editor.getByRole("textbox", { name: "Starting point (optional)", exact: true }).fill(draft.startingPoint ?? "");
}

async function fillStep(editor: Locator, index: number, action: string, checks: string) {
  await editor.getByRole("textbox", { name: "Action", exact: true }).nth(index).fill(action);
  await editor.getByRole("textbox", { name: "Checks, one per line", exact: true }).nth(index).fill(checks);
}

async function saveFlow(page: Page, editor: Locator) {
  await editor.getByRole("button", { name: "Save flow", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Flow saved." })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Instructions", exact: true })).toHaveAttribute("aria-selected", "true");
}

test.describe("Flowcheck tree", () => {
  test("FLOWCHECK-TREE The landing page opens on Needs your attention with the rail visible and no failing flow or blocker", async ({ page, request, baseURL }) => {
    const prefix = `tree-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    try {
      await seedFlow(request, origin, draftFor(`${prefix}landing`));
      await openPage(page);
      await expect(page.getByRole("tab", { name: "Needs your attention", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByRole("complementary", { name: "Flowcheck tree", exact: true })).toBeVisible();
      await expect(tree(page).getByRole("button", { name: flowName(`${prefix}landing`), exact: true })).toBeVisible();
      const attention = page.getByRole("tabpanel", { name: "Needs your attention", exact: true });
      await expect(attention.getByText("No flow is failing.", { exact: true })).toBeVisible();
      await expect(attention.getByText("No open blockers.", { exact: true })).toBeVisible();
    } finally {
      await cleanupFlows(request, origin, prefix);
    }
  });

  test("FLOWCHECK-TREE Folders group their flows with a count, loose flows sit under Ungrouped flows, and search reopens matching folders", async ({ page, request, baseURL }) => {
    const prefix = `tree-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    const suffix = randomUUID().slice(0, 8);
    const folderA = `Refunds ${suffix}`;
    const folderB = `Payouts ${suffix}`;
    const alpha = `${prefix}alpha`;
    const beta = `${prefix}beta`;
    const gamma = `${prefix}gamma`;
    const loose = `${prefix}loose`;
    try {
      await seedFlow(request, origin, draftFor(alpha, folderA));
      await seedFlow(request, origin, draftFor(beta, folderA));
      await seedFlow(request, origin, draftFor(gamma, folderB));
      await seedFlow(request, origin, draftFor(loose));
      await openPage(page);
      const flows = tree(page);
      const folderButtonA = flows.getByRole("button", { name: folderName(folderA, 2) });
      const folderButtonB = flows.getByRole("button", { name: folderName(folderB, 1) });
      await expect(folderButtonA).toHaveAttribute("aria-expanded", "true");
      await expect(folderButtonB).toHaveAttribute("aria-expanded", "true");
      await expect(flows.getByRole("button", { name: flowName(alpha), exact: true })).toBeVisible();
      await expect(flows.getByRole("button", { name: flowName(beta), exact: true })).toBeVisible();
      await expect(flows.getByRole("button", { name: flowName(gamma), exact: true })).toBeVisible();
      await expect(flows.getByText("Ungrouped flows", { exact: true })).toBeVisible();
      await expect(flows.getByRole("button", { name: flowName(loose), exact: true })).toBeVisible();

      await folderButtonA.click();
      await expect(folderButtonA).toHaveAttribute("aria-expanded", "false");
      await expect(flows.getByRole("list", { name: `Flows in ${folderA}`, exact: true })).toHaveCount(0);
      await expect(flows.getByRole("button", { name: flowName(alpha), exact: true })).toHaveCount(0);
      await expect(flows.getByRole("button", { name: flowName(beta), exact: true })).toHaveCount(0);

      const search = page.getByRole("searchbox", { name: "Search flows", exact: true });
      await search.fill(alpha.slice(prefix.length));
      // The count follows the search: one of the folder's two flows matches.
      await expect(flows.getByRole("button", { name: folderName(folderA, 1) })).toHaveAttribute("aria-expanded", "true");
      await expect(flows.getByRole("button", { name: flowName(alpha), exact: true })).toBeVisible();
      await expect(flows.getByRole("button", { name: flowName(beta), exact: true })).toHaveCount(0);
      await expect(flows.getByRole("button", { name: folderName(folderB, 1) })).toHaveCount(0);
      await expect(flows.getByRole("button", { name: flowName(loose), exact: true })).toHaveCount(0);
      await expect(flows.getByText("Ungrouped flows", { exact: true })).toHaveCount(0);
    } finally {
      await cleanupFlows(request, origin, prefix);
    }
  });

  test("FLOWCHECK-TREE Choosing a flow shows its steps with no section tab selected, and Previous runs keeps the tree and the selected flow", async ({ page, request, baseURL }) => {
    const prefix = `tree-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    const title = `${prefix}steps`;
    const draft = draftFor(title, undefined, [{ action: "Open the saved page", checks: ["The page is visible"] }]);
    try {
      await seedFlow(request, origin, draft);
      await openPage(page);
      const row = tree(page).getByRole("button", { name: flowName(title), exact: true });
      await row.click();
      await expect(page).toHaveURL(/[?&]tab=flows(&|$)/);
      await expect(row).toHaveAttribute("aria-current", "true");
      const panel = page.getByRole("tabpanel", { name: "Flow", exact: true });
      await expect(panel.getByRole("heading", { name: title, exact: true })).toBeVisible();
      await expect(panel.getByText(draft.description, { exact: true })).toBeVisible();
      await expect(panel.getByRole("heading", { name: "Steps", exact: true })).toBeVisible();
      await expect(panel.getByText("Open the saved page", { exact: true })).toBeVisible();
      for (const label of ["Needs your attention", "Previous runs", "Environment", "Settings"]) {
        await expect(page.getByRole("tablist", { name: "Flowcheck sections", exact: true }).getByRole("tab", { name: label, exact: true })).toHaveAttribute("aria-selected", "false");
      }

      await page.getByRole("tab", { name: "Previous runs", exact: true }).click();
      await expect(page).toHaveURL(/[?&]tab=runs(&|$)/);
      await expect(page.getByRole("complementary", { name: "Flowcheck tree", exact: true })).toBeVisible();
      await expect(tree(page).getByRole("button", { name: flowName(title), exact: true })).toHaveAttribute("aria-current", "true");
    } finally {
      await cleanupFlows(request, origin, prefix);
    }
  });

  test("FLOWCHECK-TREE Previous runs shows No runs yet for a repository without runs, and Environment shows its panel", async ({ page }) => {
    // Other tests start runs and the demo keeps them, so this repository's list is stubbed empty.
    await page.route("**/api/flowcheck/runs?*", (route) => route.fulfill({ json: { runs: [] } }));
    await page.goto(`/?page=flowcheck&tab=runs&repo=${repository}`);
    const runs = page.getByRole("tabpanel", { name: "Previous runs", exact: true });
    await expect(page.getByRole("tab", { name: "Previous runs", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(runs.getByText("No runs yet", { exact: true })).toBeVisible();

    await page.getByRole("tab", { name: "Environment", exact: true }).click();
    await expect(page).toHaveURL(/[?&]tab=environments(&|$)/);
    await expect(
      page.getByRole("tablist", { name: "Environment views", exact: true })
        .or(page.getByRole("heading", { name: /^Set up this environment/ })),
    ).toBeVisible();
  });

  test("FLOWCHECK-TREE A flow saved with a folder name appears under a Checkout folder button in the tree", async ({ page, request, baseURL }) => {
    const prefix = `tree-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    const title = `${prefix}checkout flow`;
    const draft = { title, description: "A visitor pays for an order.", goal: "The receipt is shown.", startingPoint: "" };
    try {
      await openPage(page);
      await page.getByRole("button", { name: "New flow", exact: true }).click();
      const editor = page.getByRole("form", { name: "New flow", exact: true });
      await expect(editor).toBeVisible();
      await fillBasics(editor, draft);
      await editor.getByRole("textbox", { name: "Folder (optional)", exact: true }).fill("Checkout");
      await fillStep(editor, 0, "Place the order", "Receipt is visible");
      await saveFlow(page, editor);

      const flows = tree(page);
      const folderButton = flows.getByRole("button", { name: /^Checkout\s*\d+$/ });
      await expect(folderButton).toHaveAttribute("aria-expanded", "true");
      await expect(flows.getByRole("list", { name: "Flows in Checkout", exact: true }).getByRole("button", { name: flowName(title), exact: true })).toBeVisible();
      const stored = (await storedFlows(request)).find((flow) => flow.title === title);
      expect(stored).toMatchObject({ folder: "Checkout" });
    } finally {
      await cleanupFlows(request, origin, prefix);
    }
  });
});
