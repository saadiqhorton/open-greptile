import { expect, test } from "@playwright/test";
import type { APIRequestContext } from "@playwright/test";
import type { ReviewSettings } from "../review/policy.ts";
import { openAdvanced, openSettingsSection } from "./settings-nav";

// Review tier, Auto cap, and tier rules saved on the organization defaults through the demo API, read back after reloads, cleared, and restored in `finally`.

interface SettingsReply {
  organizationReview?: ReviewSettings;
}

async function readSettings(request: APIRequestContext): Promise<SettingsReply> {
  const reply = await request.get("/api/settings");
  expect(reply.ok()).toBe(true);
  return await reply.json() as SettingsReply;
}

async function saveReview(request: APIRequestContext, origin: string, review: ReviewSettings | null) {
  const saved = await request.patch("/api/settings", { headers: { Origin: origin }, data: { owner: "*", repo: "*", review } });
  expect(saved.ok()).toBe(true);
}

test("TIER-10 review tier and Auto cap save through the demo API, survive a reload, clear, and restore the originals", async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const originalOrganization = (await readSettings(request)).organizationReview ?? null;

  try {
    await page.goto("/?page=settings");
    const organization = page.locator("#settings-organization-review");
    await expect(organization.getByRole("heading", { name: "Organization defaults" })).toBeVisible();

    // Auto gives the Auto cap control; a cap of Plus lets Auto pick Base or Plus.
    await organization.getByRole("combobox", { name: "Review tier", exact: true }).selectOption("AUTO");
    await organization.getByRole("combobox", { name: "Auto may use up to", exact: true }).selectOption("PLUS");
    await organization.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(organization.getByRole("status")).toHaveText("Organization defaults saved.");
    const saved = (await readSettings(request)).organizationReview;
    expect(saved?.effort).toBe("AUTO");
    expect(saved?.autoMaxTier).toBe("PLUS");

    await page.reload();
    const afterReload = page.locator("#settings-organization-review");
    await expect(afterReload.getByRole("combobox", { name: "Review tier", exact: true })).toHaveValue("AUTO");
    await expect(afterReload.getByRole("combobox", { name: "Auto may use up to", exact: true })).toHaveValue("PLUS");

    // None stops automatic reviews, so the Auto cap is hidden and is not saved.
    await afterReload.getByRole("combobox", { name: "Review tier", exact: true }).selectOption("NONE");
    await expect(afterReload.getByRole("combobox", { name: "Auto may use up to", exact: true })).toHaveCount(0);
    await afterReload.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(afterReload.getByRole("status")).toHaveText("Organization defaults saved.");
    const savedNone = (await readSettings(request)).organizationReview;
    expect(savedNone?.effort).toBe("NONE");
    expect(savedNone?.autoMaxTier).toBeUndefined();

    // Inheriting the tier clears both keys after a reload.
    await page.reload();
    const noneAfterReload = page.locator("#settings-organization-review");
    await expect(noneAfterReload.getByRole("combobox", { name: "Review tier", exact: true })).toHaveValue("NONE");
    await noneAfterReload.getByRole("combobox", { name: "Review tier", exact: true }).selectOption("");
    await expect(noneAfterReload.getByRole("combobox", { name: "Auto may use up to", exact: true })).toHaveValue("");
    await noneAfterReload.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(noneAfterReload.getByRole("status")).toHaveText("Organization defaults saved.");
    const cleared = (await readSettings(request)).organizationReview;
    expect(cleared?.effort).toBeUndefined();
    expect(cleared?.autoMaxTier).toBeUndefined();

    await page.reload();
    const inheritedAfterReload = page.locator("#settings-organization-review");
    await expect(inheritedAfterReload.getByRole("combobox", { name: "Review tier", exact: true })).toHaveValue("");
  } finally {
    await saveReview(request, origin, originalOrganization);
  }
});

test("TIER-15 tier rules save through the demo API, reorder, reject an incomplete rule, survive a reload, clear, and restore the originals", async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const originalOrganization = (await readSettings(request)).organizationReview ?? null;

  try {
    await page.goto("/?page=settings");
    const organization = page.locator("#settings-organization-review");
    await expect(organization.getByRole("heading", { name: "Organization defaults" })).toBeVisible();
    // Tier rules sit in the Advanced group of "When reviews run".
    await openSettingsSection(page, "When reviews run");
    await openAdvanced(organization);
    const rules = organization.getByRole("group", { name: "Tier rules", exact: true });

    // Rule 1 goes to Apex for the main branch; rule 2 goes to Plus for more than 30 changed files.
    await rules.getByRole("button", { name: "Add tier rule", exact: true }).click();
    const first = rules.getByRole("group", { name: "Tier rule 1", exact: true });
    await first.getByRole("combobox", { name: "Rule tier", exact: true }).selectOption("APEX");
    await first.getByRole("combobox", { name: "Condition kind", exact: true }).selectOption("targetBranch");
    await first.getByLabel("Condition value", { exact: true }).fill("main");

    await rules.getByRole("button", { name: "Add tier rule", exact: true }).click();
    const second = rules.getByRole("group", { name: "Tier rule 2", exact: true });
    await second.getByRole("combobox", { name: "Rule tier", exact: true }).selectOption("PLUS");
    await second.getByRole("combobox", { name: "Condition kind", exact: true }).selectOption("filesChanged");
    await second.getByLabel("Condition value", { exact: true }).fill("30");

    // Moving rule 2 up makes the Plus rule the first one checked.
    await rules.getByRole("button", { name: "Move tier rule 2 up", exact: true }).click();
    await expect(rules.getByRole("group", { name: "Tier rule 1", exact: true }).getByRole("combobox", { name: "Rule tier", exact: true })).toHaveValue("PLUS");

    // A rule with no conditions is rejected before any save reaches the API.
    await rules.getByRole("button", { name: "Add tier rule", exact: true }).click();
    const third = rules.getByRole("group", { name: "Tier rule 3", exact: true });
    await third.getByRole("button", { name: "Remove condition 1 from tier rule 3", exact: true }).click();
    await organization.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(organization.getByRole("alert")).toHaveText("Tier rule 3 needs at least one condition. Add a condition or remove the rule.");
    await rules.getByRole("button", { name: "Remove tier rule 3", exact: true }).click();
    await expect(rules.getByRole("group", { name: "Tier rule 3", exact: true })).toHaveCount(0);

    await organization.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(organization.getByRole("status")).toHaveText("Organization defaults saved.");
    const saved = (await readSettings(request)).organizationReview;
    expect(saved?.tierRules).toEqual([
      { tier: "PLUS", conditions: [{ type: "filesChanged", moreThan: 30 }] },
      { tier: "APEX", conditions: [{ type: "targetBranch", includes: ["main"] }] },
    ]);

    await page.reload();
    const afterReload = page.locator("#settings-organization-review");
    await openSettingsSection(page, "When reviews run");
    await openAdvanced(afterReload);
    const reloadedRules = afterReload.getByRole("group", { name: "Tier rules", exact: true });
    await expect(reloadedRules.getByText("2/200 tier rules")).toBeVisible();
    await expect(reloadedRules.getByRole("group", { name: "Tier rule 1", exact: true }).getByRole("combobox", { name: "Rule tier", exact: true })).toHaveValue("PLUS");
    await expect(reloadedRules.getByRole("group", { name: "Tier rule 1", exact: true }).getByLabel("Condition value", { exact: true })).toHaveValue("30");
    await expect(reloadedRules.getByRole("group", { name: "Tier rule 2", exact: true }).getByRole("combobox", { name: "Rule tier", exact: true })).toHaveValue("APEX");
    await expect(reloadedRules.getByRole("group", { name: "Tier rule 2", exact: true }).getByLabel("Condition value", { exact: true })).toHaveValue("main");

    // Removing every rule clears the setting after a save and reload.
    await reloadedRules.getByRole("button", { name: "Remove tier rule 1", exact: true }).click();
    await reloadedRules.getByRole("button", { name: "Remove tier rule 1", exact: true }).click();
    await afterReload.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(afterReload.getByRole("status")).toHaveText("Organization defaults saved.");
    expect((await readSettings(request)).organizationReview?.tierRules).toBeUndefined();

    await page.reload();
    await openSettingsSection(page, "When reviews run");
    await openAdvanced(page.locator("#settings-organization-review"));
    const clearedRules = page.locator("#settings-organization-review").getByRole("group", { name: "Tier rules", exact: true });
    await expect(clearedRules.getByText("0/200 tier rules")).toBeVisible();
    await expect(clearedRules.getByRole("group", { name: "Tier rule 1", exact: true })).toHaveCount(0);
  } finally {
    await saveReview(request, origin, originalOrganization);
  }
});
