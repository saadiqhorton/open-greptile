import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import type { Journey, JourneyDraft } from "../flowcheck/types";

const owner = "northstar";
const repo = "billing";
const repository = `${owner}/${repo}`;
const journeysPath = "/api/flowcheck/journeys";

/** Current values of every matching field, in document order. */
function fieldValues(fields: Locator): Promise<string[]> {
  return fields.evaluateAll((elements) => elements.map((element) => (element as HTMLInputElement | HTMLTextAreaElement).value));
}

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

function draftFor(title: string, steps: JourneyDraft["steps"] = [{ action: "Open the saved page", checks: ["The page is visible"] }]): JourneyDraft {
  return { title, description: "A visitor completes the saved flow.", goal: "The final screen confirms success.", startingPoint: "/start", steps };
}

async function openFlows(page: Page, id?: string) {
  await page.goto(`/?page=flowcheck&tab=flows&repo=${repository}${id ? `&flow=${id}` : ""}`);
  await expect(page.getByRole("button", { name: "New flow", exact: true })).toBeVisible();
}

async function fillBasics(editor: Locator, draft: JourneyDraft) {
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

test.describe("Flowcheck saved flow editor", () => {
  test("New flow validates accessible fields, persists reordered instructions, edits, and deletes only the selected flow", async ({ page, request, baseURL }) => {
    const prefix = `editor-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    const title = `${prefix}checkout`;
    const draft = draftFor(title);
    const writes: string[] = [];
    page.on("request", (entry) => {
      if (new URL(entry.url()).pathname === journeysPath && entry.method() === "POST") writes.push(entry.url());
    });
    try {
      const untouched = await seedFlow(request, origin, draftFor(`${prefix}unrelated control`));
      await openFlows(page);
      await page.getByRole("button", { name: "New flow", exact: true }).click();
      const editor = page.getByRole("form", { name: "New flow", exact: true });
      const titleField = editor.getByRole("textbox", { name: "Title", exact: true });
      await expect(editor).toBeVisible();
      await expect(editor.getByRole("button", { name: "Remove step 1", exact: true })).toBeDisabled();
      await expect(editor.getByRole("button", { name: "Move step 1 up", exact: true })).toBeDisabled();
      await expect(editor.getByRole("button", { name: "Move step 1 down", exact: true })).toBeDisabled();
      await editor.getByRole("button", { name: "Save flow", exact: true }).click();
      await expect(titleField).toBeFocused();
      for (const [name, description] of [
        ["Title", "Enter a title."],
        ["Description", "Describe what the flow covers."],
        ["Goal", "Say what a passing run shows."],
        ["Action", "Describe what to do in this step."],
      ]) {
        const field = editor.getByRole("textbox", { name, exact: true });
        await expect(field).toHaveAttribute("aria-invalid", "true");
        await expect(field).toHaveAccessibleDescription(description);
      }
      await expect(editor.getByRole("alert")).toBeVisible();
      await fillBasics(editor, { ...draft, title: `${prefix}${"x".repeat(121 - prefix.length)}` });
      await fillStep(editor, 0, "Open checkout", "  Checkout is visible  \n\n Total is correct ");
      await editor.getByRole("button", { name: "Save flow", exact: true }).click();
      await expect(titleField).toHaveAccessibleDescription("Use 120 characters or fewer.");
      expect(writes).toEqual([]);
      expect((await storedFlows(request)).filter((flow) => flow.title.startsWith(prefix))).toEqual([untouched]);
      await titleField.fill(title);
      await editor.getByRole("button", { name: "Add step", exact: true }).click();
      await fillStep(editor, 1, "Discard this temporary action", "Discard this temporary check");
      await editor.getByRole("button", { name: "Add step", exact: true }).click();
      await fillStep(editor, 2, "Confirm the order", " Order is saved \n Receipt is visible ");
      await editor.getByRole("button", { name: "Move step 3 up", exact: true }).click();
      await editor.getByRole("button", { name: "Move step 2 up", exact: true }).click();
      await editor.getByRole("button", { name: "Remove step 3", exact: true }).click();
      const createdSteps = [
        { action: "Confirm the order", checks: ["Order is saved", "Receipt is visible"] },
        { action: "Open checkout", checks: ["Checkout is visible", "Total is correct"] },
      ];
      await expect.poll(() => fieldValues(editor.getByRole("textbox", { name: "Action", exact: true }))).toEqual(createdSteps.map((step) => step.action));
      await saveFlow(page, editor);
      const created = (await storedFlows(request)).find((flow) => flow.title === title)!;
      expect(created).toMatchObject({ ...draft, steps: createdSteps, origin: "custom" });
      const instructions = page.getByRole("tabpanel", { name: "Instructions", exact: true });
      await expect(instructions.getByText(draft.description, { exact: true })).toBeVisible();
      await expect(instructions.getByText(draft.goal, { exact: true })).toBeVisible();
      await expect(instructions.getByText(draft.startingPoint!, { exact: true })).toBeVisible();
      await expect(instructions.locator(".flowcheck-flow-step-action")).toHaveText(createdSteps.map((step) => step.action));
      await expect(instructions.getByRole("list", { name: "Checks for step 1", exact: true }).getByRole("listitem")).toHaveText(createdSteps[0]!.checks);
      await expect(instructions.getByRole("list", { name: "Checks for step 2", exact: true }).getByRole("listitem")).toHaveText(createdSteps[1]!.checks);
      await expect(instructions).not.toContainText("Discard this temporary");

      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const editing = page.getByRole("form", { name: "Edit flow", exact: true });
      await expect(editing.getByRole("textbox", { name: "Checks, one per line", exact: true }).nth(0)).toHaveValue(createdSteps[0]!.checks.join("\n"));
      const revised = { ...draft, title: `${prefix}revised checkout`, description: "The revised checkout journey.", goal: "The revised receipt is shown.", startingPoint: "" };
      await fillBasics(editing, revised);
      await editing.getByRole("button", { name: "Move step 1 down", exact: true }).click();
      await editing.getByRole("button", { name: "Remove step 2", exact: true }).click();
      await expect(editing.getByRole("button", { name: "Remove step 1", exact: true })).toBeDisabled();
      await fillStep(editing, 0, "Open the revised checkout", "Revised checkout is visible\nRevised total is correct");
      const revisedSteps = [{ action: "Open the revised checkout", checks: ["Revised checkout is visible", "Revised total is correct"] }];
      await saveFlow(page, editing);
      const persisted = (await storedFlows(request)).find((flow) => flow.id === created.id)!;
      expect(persisted).toMatchObject({ title: revised.title, description: revised.description, goal: revised.goal, steps: revisedSteps });
      expect(persisted).not.toHaveProperty("startingPoint");
      await page.reload();
      await page.getByRole("button", { name: `${revised.title} Custom · 1 step`, exact: true }).click();
      await expect(instructions.getByText(revised.description, { exact: true })).toBeVisible();
      await expect(instructions.getByText(revised.goal, { exact: true })).toBeVisible();
      await expect(instructions.locator(".flowcheck-flow-step-action")).toHaveText([revisedSteps[0]!.action]);
      await expect(instructions.getByRole("list", { name: "Checks for step 1", exact: true }).getByRole("listitem")).toHaveText(revisedSteps[0]!.checks);
      await expect(instructions).not.toContainText("Starting point");
      await page.getByRole("button", { name: "Delete", exact: true }).click();
      const confirmation = page.getByRole("group", { name: "Confirm delete", exact: true });
      await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
      expect((await storedFlows(request)).find((flow) => flow.id === created.id)).toEqual(persisted);
      await page.getByRole("button", { name: "Delete", exact: true }).click();
      await confirmation.getByRole("button", { name: "Delete flow", exact: true }).click();
      await expect(page.getByRole("status").filter({ hasText: "Flow deleted." })).toBeVisible();
      await expect(page.getByRole("button", { name: `${revised.title} Custom · 1 step`, exact: true })).toHaveCount(0);
      const remaining = await storedFlows(request);
      expect(remaining.some((flow) => flow.id === created.id)).toBe(false);
      expect(remaining.find((flow) => flow.id === untouched.id)).toEqual(untouched);
    } finally {
      await cleanupFlows(request, origin, prefix);
    }
  });

  test("the 100-step editor boundary preserves ordered actions and checks after removing and adding a step", async ({ page, request, baseURL }) => {
    const prefix = `editor-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    const steps = Array.from({ length: 100 }, (_, index) => ({ action: `Action ${index + 1}`, checks: [`Check ${index + 1}`] }));
    try {
      const flow = await seedFlow(request, origin, draftFor(`${prefix}step limit`, steps));
      await openFlows(page, flow.id);
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const editor = page.getByRole("form", { name: "Edit flow", exact: true });
      const actions = editor.getByRole("textbox", { name: "Action", exact: true });
      await expect(actions).toHaveCount(100);
      await expect(editor.getByRole("button", { name: "Add step", exact: true })).toBeDisabled();
      await expect(editor.getByRole("button", { name: "Move step 100 down", exact: true })).toBeDisabled();
      await editor.getByRole("button", { name: "Remove step 50", exact: true }).click();
      await expect(actions).toHaveCount(99);
      await editor.getByRole("button", { name: "Add step", exact: true }).click();
      await expect(actions).toHaveCount(100);
      await expect(editor.getByRole("button", { name: "Add step", exact: true })).toBeDisabled();
      await editor.getByRole("button", { name: "Save flow", exact: true }).click();
      await expect(actions.nth(99)).toHaveAttribute("aria-invalid", "true");
      await expect(actions.nth(99)).toBeFocused();
      expect((await storedFlows(request)).find((entry) => entry.id === flow.id)).toEqual(flow);
      await fillStep(editor, 99, "Replacement action", "Replacement first check\nReplacement second check");
      await editor.getByRole("button", { name: "Move step 100 up", exact: true }).click();
      const expectedSteps = steps.filter((_, index) => index !== 49);
      expectedSteps.splice(98, 0, { action: "Replacement action", checks: ["Replacement first check", "Replacement second check"] });
      await saveFlow(page, editor);
      expect((await storedFlows(request)).find((entry) => entry.id === flow.id)?.steps).toEqual(expectedSteps);
      await expect(page.getByRole("tabpanel", { name: "Instructions", exact: true }).locator(".flowcheck-flow-step-action")).toHaveText(expectedSteps.map((step) => step.action));
    } finally {
      await cleanupFlows(request, origin, prefix);
    }
  });

  test("a real stale edit reports the conflict, preserves unsaved input, and allows recovery without overwriting newer instructions", async ({ page, request, baseURL }) => {
    const prefix = `editor-${randomUUID()}-`;
    const origin = new URL(baseURL!).origin;
    try {
      const flow = await seedFlow(request, origin, draftFor(`${prefix}conflict`));
      await openFlows(page, flow.id);
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const editor = page.getByRole("form", { name: "Edit flow", exact: true });
      const unsaved = { ...draftFor(`${prefix}unsaved title`), description: "Unsaved description", goal: "Unsaved goal", startingPoint: "/unsaved" };
      await fillBasics(editor, unsaved);
      await fillStep(editor, 0, "Unsaved action", "Unsaved check one\nUnsaved check two");
      await editor.getByRole("button", { name: "Add step", exact: true }).click();
      await fillStep(editor, 1, "Unsaved second action", "Unsaved second check");
      await editor.getByRole("button", { name: "Move step 2 up", exact: true }).click();
      const newer = draftFor(`${prefix}newer server title`, [{ action: "Newer server action", checks: ["Newer server check"] }]);
      const external = await request.put(`${journeysPath}/${flow.id}`, {
        headers: { Origin: origin }, data: { draft: newer, expectedUpdatedAt: flow.updatedAt },
      });
      expect(external.status()).toBe(200);
      const latest = ((await external.json()) as { journey: Journey }).journey;
      expect(latest.updatedAt).not.toBe(flow.updatedAt);
      const conflict = page.waitForResponse((response) => new URL(response.url()).pathname === `${journeysPath}/${flow.id}` && response.request().method() === "PUT");
      await editor.getByRole("button", { name: "Save flow", exact: true }).click();
      expect((await conflict).status()).toBe(409);
      await expect(editor.getByRole("alert")).toHaveText("The journey was changed by someone else. Reload it and try again.");
      await expect(editor.getByRole("button", { name: "Save flow", exact: true })).toBeEnabled();
      for (const [name, value] of [["Title", unsaved.title], ["Description", unsaved.description], ["Goal", unsaved.goal], ["Starting point (optional)", unsaved.startingPoint]]) {
        await expect(editor.getByRole("textbox", { name, exact: true })).toHaveValue(value);
      }
      await expect.poll(() => fieldValues(editor.getByRole("textbox", { name: "Action", exact: true }))).toEqual(["Unsaved second action", "Unsaved action"]);
      await expect.poll(() => fieldValues(editor.getByRole("textbox", { name: "Checks, one per line", exact: true }))).toEqual(["Unsaved second check", "Unsaved check one\nUnsaved check two"]);
      expect((await storedFlows(request)).find((entry) => entry.id === flow.id)).toEqual(latest);
      await editor.getByRole("button", { name: "Cancel", exact: true }).click();
      await openFlows(page, flow.id);
      const instructions = page.getByRole("tabpanel", { name: "Instructions", exact: true });
      await expect(instructions.locator(".flowcheck-flow-step-action")).toHaveText(["Newer server action"]);
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(editor.getByRole("textbox", { name: "Title", exact: true })).toHaveValue(newer.title);
      await editor.getByRole("textbox", { name: "Goal", exact: true }).fill("Recovered edit after reloading the newer instructions.");
      await saveFlow(page, editor);
      expect((await storedFlows(request)).find((entry) => entry.id === flow.id)).toMatchObject({ ...newer, goal: "Recovered edit after reloading the newer instructions." });
    } finally {
      await cleanupFlows(request, origin, prefix);
    }
  });
});
