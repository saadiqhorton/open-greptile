import { expect, test } from "@playwright/test";
import type { APIRequestContext } from "@playwright/test";
import type { ReviewSettings } from "../review/policy.ts";
import { openSettingsSection } from "./settings-nav";

// customContext rules, files and entries saved through the organization form, read back after a reload, and restored in `finally`.

async function readOrganization(request: APIRequestContext): Promise<ReviewSettings | null> {
  const reply = await request.get("/api/settings");
  expect(reply.ok()).toBe(true);
  return (await reply.json() as { organizationReview?: ReviewSettings }).organizationReview ?? null;
}

async function saveOrganization(request: APIRequestContext, origin: string, review: ReviewSettings | null) {
  const saved = await request.patch("/api/settings", { headers: { Origin: origin }, data: { owner: "*", repo: "*", review } });
  expect(saved.ok()).toBe(true);
}

test("custom context rules, files and entries save through the demo API, survive a reload, and restore the originals", async ({ page, request }) => {
  const origin = new URL(process.env.DASHBOARD_DEMO_URL ?? "http://127.0.0.1:4317").origin;
  const originalOrganization = await readOrganization(request);

  try {
    await page.goto("/?page=settings");
    const organization = page.locator("#settings-organization-review");
    await expect(organization.getByRole("heading", { name: "Organization defaults" })).toBeVisible();
    await openSettingsSection(page, "Rules and context");

    await organization.getByRole("button", { name: "Add context rule" }).click();
    const rule = organization.getByRole("group", { name: "Context rule 1", exact: true });
    await rule.getByLabel("Context rule text").fill("Keep public API changes documented.");
    await rule.getByLabel("Context rule scope").fill("src/**");

    await organization.getByRole("button", { name: "Add context file" }).click();
    const file = organization.getByRole("group", { name: "Context file 1", exact: true });
    await file.getByLabel("Context file path").fill("docs/style-guide.md");
    await file.getByLabel("Context file description").fill("House style guide");
    await file.getByLabel("Context file scope").fill("src/**");

    await organization.getByRole("button", { name: "Add context entry" }).click();
    const entry = organization.getByRole("group", { name: "Context entry 1", exact: true });
    await entry.getByLabel("Context text").fill("The billing team owns src/billing.");
    await entry.getByLabel("Context scope").fill("src/billing/**");

    await organization.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(organization.getByRole("status")).toHaveText("Organization defaults saved.");
    expect((await readOrganization(request))?.customContext).toEqual({
      rules: [{ rule: "Keep public API changes documented.", scope: ["src/**"] }],
      files: [{ path: "docs/style-guide.md", description: "House style guide", scope: ["src/**"] }],
      other: [{ content: "The billing team owns src/billing.", scope: ["src/billing/**"] }],
    });

    await page.reload();
    await openSettingsSection(page, "Rules and context");
    const afterReload = page.locator("#settings-organization-review");
    const reloadedRule = afterReload.getByRole("group", { name: "Context rule 1", exact: true });
    await expect(reloadedRule.getByLabel("Context rule text")).toHaveValue("Keep public API changes documented.");
    await expect(reloadedRule.getByLabel("Context rule scope")).toHaveValue("src/**");
    const reloadedFile = afterReload.getByRole("group", { name: "Context file 1", exact: true });
    await expect(reloadedFile.getByLabel("Context file path")).toHaveValue("docs/style-guide.md");
    await expect(reloadedFile.getByLabel("Context file description")).toHaveValue("House style guide");
    const reloadedEntry = afterReload.getByRole("group", { name: "Context entry 1", exact: true });
    await expect(reloadedEntry.getByLabel("Context text")).toHaveValue("The billing team owns src/billing.");
    await expect(reloadedEntry.getByLabel("Context scope")).toHaveValue("src/billing/**");
  } finally {
    await saveOrganization(request, origin, originalOrganization);
  }
});
