import { expect, test } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";
import { z } from "zod";
import { openAdvanced, openSettingsSection } from "./settings-nav";

const Origin = new URL(process.env.DASHBOARD_DEMO_URL ?? "http://127.0.0.1:4317").origin;

const SettingsBody = z.object({ organizationReview: z.record(z.string(), z.unknown()).nullish() });
const FlowcheckBody = z.object({ overrides: z.record(z.string(), z.unknown()) });

async function readReview(request: APIRequestContext): Promise<Record<string, unknown>> {
  const response = await request.get("/api/settings");
  expect(response.ok()).toBe(true);
  return SettingsBody.parse(await response.json()).organizationReview ?? {};
}

async function readFlowcheckOverrides(request: APIRequestContext, scope: string): Promise<Record<string, unknown>> {
  const response = await request.get("/api/flowcheck/settings", { params: { scope } });
  expect(response.ok()).toBe(true);
  return FlowcheckBody.parse(await response.json()).overrides;
}

async function saveReview(request: APIRequestContext, review: Record<string, unknown> | undefined) {
  const response = await request.patch("/api/settings", { headers: { Origin }, data: { owner: "*", repo: "*", review: review ?? null } });
  expect(response.ok()).toBe(true);
}

async function saveOrganizationDefaults(page: Page) {
  const form = page.locator("#settings-organization-review");
  await form.getByRole("button", { name: "Save organization defaults" }).click();
  await expect(page.getByText("Organization defaults saved.")).toBeVisible();
}

test("review output section controls round-trip through organization defaults", async ({ page, request }) => {
  const original = await readReview(request);
  try {
    await saveReview(request, { ...original, shouldUpdateDescription: true });
    await page.goto("/?page=settings");
    await expect(page.locator("#settings-organization-review")).toBeVisible();
    await openSettingsSection(page, "What gets posted");
    await openAdvanced(page.locator("#settings-organization-review"));

    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Summary block included/ }).selectOption("no");
    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Summary block collapsible/ }).selectOption("yes");
    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Summary block open by default/ }).selectOption("no");
    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Findings block included/ }).selectOption("yes");
    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Issues table block included/ }).selectOption("no");
    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Confidence block included/ }).selectOption("yes");
    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Confidence block open by default/ }).selectOption("yes");
    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Diagram block included/ }).selectOption("no");
    await saveOrganizationDefaults(page);

    await expect
      .poll(async () => {
        const saved = await readReview(request);
        return {
          summary: saved.summarySection,
          findings: saved.findingsSection,
          issues: saved.issuesTableSection,
          confidence: saved.confidenceScoreSection,
          diagram: saved.sequenceDiagramSection,
          keep: saved.shouldUpdateDescription,
        };
      })
      .toEqual({
        summary: { included: false, collapsible: true, defaultOpen: false },
        findings: { included: true },
        issues: { included: false },
        confidence: { included: true, defaultOpen: true },
        diagram: { included: false },
        keep: true,
      });

    await page.reload();
    await openSettingsSection(page, "What gets posted");
    await openAdvanced(page.locator("#settings-organization-review"));
    await expect(page.locator("#settings-organization-review").getByRole("combobox", { name: /^Summary block included/ })).toHaveValue("no");
    await expect(page.locator("#settings-organization-review").getByRole("combobox", { name: /^Diagram block included/ })).toHaveValue("no");
  } finally {
    await saveReview(request, original);
  }
});

test("review output header, footer, summary-only, and confidence controls persist", async ({ page, request }) => {
  const original = await readReview(request);
  try {
    await saveReview(request, { ...original, shouldUpdateDescription: true });
    await page.goto("/?page=settings");
    await expect(page.locator("#settings-organization-review")).toBeVisible();
    await openSettingsSection(page, "What gets posted");
    await openAdvanced(page.locator("#settings-organization-review"));

    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Hide footer/ }).selectOption("on");
    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Update summary only/ }).selectOption("on");
    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Required confidence score/ }).selectOption("3");
    await page.locator("#settings-organization-review").getByLabel("Comment header").fill("Automated review by OpenGreptile");
    await saveOrganizationDefaults(page);

    await expect
      .poll(async () => {
        const saved = await readReview(request);
        return {
          hideFooter: saved.hideFooter,
          updateSummaryOnly: saved.updateSummaryOnly,
          requiredConfidenceScore: saved.requiredConfidenceScore,
          commentHeader: saved.commentHeader,
          keep: saved.shouldUpdateDescription,
        };
      })
      .toEqual({
        hideFooter: true,
        updateSummaryOnly: true,
        requiredConfidenceScore: 3,
        commentHeader: "Automated review by OpenGreptile",
        keep: true,
      });

    await page.reload();
    await openSettingsSection(page, "What gets posted");
    await openAdvanced(page.locator("#settings-organization-review"));
    await expect(page.locator("#settings-organization-review").getByRole("combobox", { name: /^Hide footer/ })).toHaveValue("on");
    await expect(page.locator("#settings-organization-review").getByLabel("Comment header")).toHaveValue("Automated review by OpenGreptile");

    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Hide footer/ }).selectOption("");
    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Update summary only/ }).selectOption("");
    await page.locator("#settings-organization-review").getByRole("combobox", { name: /^Required confidence score/ }).selectOption("");
    await page.locator("#settings-organization-review").getByLabel("Comment header").fill("");
    await saveOrganizationDefaults(page);

    await expect
      .poll(async () => {
        const saved = await readReview(request);
        return {
          hideFooter: "hideFooter" in saved,
          updateSummaryOnly: "updateSummaryOnly" in saved,
          requiredConfidenceScore: "requiredConfidenceScore" in saved,
          commentHeader: "commentHeader" in saved,
        };
      })
      .toEqual({ hideFooter: false, updateSummaryOnly: false, requiredConfidenceScore: false, commentHeader: false });
  } finally {
    await saveReview(request, original);
  }
});

test("reviews can be turned off for the organization and the setting persists", async ({ page, request }) => {
  const original = await readReview(request);
  try {
    await page.goto("/?page=settings");
    const form = page.locator("#settings-organization-review");
    await form.getByRole("combobox", { name: /^Reviews enabled/ }).selectOption("off");
    await saveOrganizationDefaults(page);
    await expect.poll(async () => (await readReview(request)).enabled).toBe(false);

    await page.reload();
    await expect(form.getByRole("combobox", { name: /^Reviews enabled/ })).toHaveValue("off");
  } finally {
    await saveReview(request, original);
  }
});

test("the Prompt To Fix With AI setting persists", async ({ page, request }) => {
  const original = await readReview(request);
  try {
    await page.goto("/?page=settings");
    const form = page.locator("#settings-organization-review");
    await openSettingsSection(page, "What gets posted");
    await openAdvanced(form);
    await form.getByRole("combobox", { name: /^Prompt To Fix With AI/ }).selectOption("off");
    await saveOrganizationDefaults(page);
    await expect.poll(async () => (await readReview(request)).fixWithAI).toBe(false);

    await page.reload();
    await openSettingsSection(page, "What gets posted");
    await openAdvanced(form);
    await expect(form.getByRole("combobox", { name: /^Prompt To Fix With AI/ })).toHaveValue("off");
  } finally {
    await saveReview(request, original);
  }
});

/** The page opens on a repository, whose controls are locked while they follow the organization. */
async function chooseAllRepositories(page: Page) {
  await page.getByRole("combobox", { name: "Scope", exact: true }).selectOption({ label: "All repositories" });
  await expect(page.getByRole("checkbox", { name: /^Same as all repositories/ })).toHaveCount(0);
}

test("flowcheck include-in-auto-approve override persists", async ({ page, request }) => {
  const scope = "*";
  const originalOverrides = await readFlowcheckOverrides(request, scope);
  const next = originalOverrides.autoApprove !== true;
  try {
    await page.goto("/?page=flowcheck");
    await page.getByRole("tab", { name: "Settings", exact: true }).click();
    await chooseAllRepositories(page);
    await page.getByLabel("Include results in auto-approve").setChecked(next);
    await page.getByRole("button", { name: "Save Flowcheck settings" }).click();

    await expect
      .poll(async () => (await readFlowcheckOverrides(request, scope)).autoApprove)
      .toBe(next);

    await page.reload();
    await page.getByRole("tab", { name: "Settings", exact: true }).click();
    await chooseAllRepositories(page);
    await expect(page.getByLabel("Include results in auto-approve")).toBeChecked({ checked: next });
  } finally {
    const response = await request.put("/api/flowcheck/settings", { headers: { Origin }, data: { scope, overrides: originalOverrides } });
    expect(response.ok()).toBe(true);
  }
});
