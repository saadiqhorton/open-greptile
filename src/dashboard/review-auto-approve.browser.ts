import { expect, test } from "@playwright/test";
import type { APIRequestContext } from "@playwright/test";
import type { ReviewSettings } from "../review/policy.ts";
import { openAdvanced, openSettingsSection } from "./settings-nav";

// Organization auto-approve controls saved through the demo API, read back after a reload, and restored in `finally`.

async function readOrganization(request: APIRequestContext): Promise<ReviewSettings | null> {
  const reply = await request.get("/api/settings");
  expect(reply.ok()).toBe(true);
  return ((await reply.json()) as { organizationReview?: ReviewSettings }).organizationReview ?? null;
}

async function saveOrganization(request: APIRequestContext, origin: string, review: ReviewSettings | null) {
  const saved = await request.patch("/api/settings", { headers: { Origin: origin }, data: { owner: "*", repo: "*", review } });
  expect(saved.ok()).toBe(true);
}

test("APPR-1: the organization auto-approve control turns approval on and off and reads back after a reload", async ({ page, request }) => {
  const origin = new URL(process.env.DASHBOARD_DEMO_URL ?? "http://127.0.0.1:4317").origin;
  const original = await readOrganization(request);

  try {
    await page.goto("/?page=settings");
    await openSettingsSection(page, "Who can approve");
    const organization = page.locator("#settings-organization-review");
    await organization.getByRole("combobox", { name: /^Auto-approve clean reviews/ }).selectOption("on");
    await organization.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(organization.getByRole("status")).toHaveText("Organization defaults saved.");
    expect((await readOrganization(request))?.autoApprove?.enabled).toBe(true);

    await page.reload();
    await openSettingsSection(page, "Who can approve");
    const reloaded = page.locator("#settings-organization-review");
    await expect(reloaded.getByRole("combobox", { name: /^Auto-approve clean reviews/ })).toHaveValue("on");
    await reloaded.getByRole("combobox", { name: /^Auto-approve clean reviews/ }).selectOption("off");
    await reloaded.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(reloaded.getByRole("status")).toHaveText("Organization defaults saved.");
    expect((await readOrganization(request))?.autoApprove?.enabled).toBe(false);
  } finally {
    await saveOrganization(request, origin, original);
  }
});

test("APPR-22 to APPR-29: the organization approval filters save as lists and keywords and read back after a reload", async ({ page, request }) => {
  const origin = new URL(process.env.DASHBOARD_DEMO_URL ?? "http://127.0.0.1:4317").origin;
  const original = await readOrganization(request);

  try {
    await page.goto("/?page=settings");
    await openSettingsSection(page, "Who can approve");
    const organization = page.locator("#settings-organization-review");
    await organization.getByRole("combobox", { name: /^Auto-approve clean reviews/ }).selectOption("on");
    await openAdvanced(organization);
    await organization.getByLabel("Approve only PRs that touch these paths").fill("src/**\ndocs/");
    await organization.getByLabel("Never approve PRs that touch these paths").fill("src/auth/");
    await organization.getByLabel("Approve only these authors").fill("alice\nbob");
    await organization.getByLabel("Never approve these authors").fill("release-*");
    await organization.getByLabel("Approve only these base branches").fill("main");
    await organization.getByLabel("Never approve these base branches").fill("release/*");
    await organization.getByLabel("Approve only with these labels").fill("ready");
    await organization.getByLabel("Never approve with these labels").fill("wip");
    await organization.getByLabel("Approve only these repositories").fill("acme/*");
    await organization.getByLabel("Never approve these repositories").fill("acme/legacy");
    await organization.getByLabel("Approve only when the title or description has").fill("feature");
    await organization.getByLabel("Never approve when the title or description has").fill("do not approve");
    await organization.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(organization.getByRole("status")).toHaveText("Organization defaults saved.");

    const saved = (await readOrganization(request))?.autoApprove;
    expect(saved).toEqual({
      enabled: true,
      filters: {
        includePaths: ["src/**", "docs/"],
        excludePaths: ["src/auth/"],
        includeAuthors: ["alice", "bob"],
        excludeAuthors: ["release-*"],
        includeBranches: ["main"],
        excludeBranches: ["release/*"],
        labels: ["ready"],
        disabledLabels: ["wip"],
        includeRepositories: ["acme/*"],
        excludeRepositories: ["acme/legacy"],
        includeKeywords: "feature",
        ignoreKeywords: "do not approve",
      },
    });

    await page.reload();
    await openSettingsSection(page, "Who can approve");
    const reloaded = page.locator("#settings-organization-review");
    await openAdvanced(reloaded);
    await expect(reloaded.getByLabel("Approve only PRs that touch these paths")).toHaveValue("src/**\ndocs/");
    await expect(reloaded.getByLabel("Never approve these repositories")).toHaveValue("acme/legacy");
    await expect(reloaded.getByLabel("Never approve when the title or description has")).toHaveValue("do not approve");
  } finally {
    await saveOrganization(request, origin, original);
  }
});

test("APPR-19 and APPR-21: the risk cap and risk definitions save as organization defaults and read back after a reload", async ({ page, request }) => {
  const origin = new URL(process.env.DASHBOARD_DEMO_URL ?? "http://127.0.0.1:4317").origin;
  const original = await readOrganization(request);

  try {
    await page.goto("/?page=settings");
    await openSettingsSection(page, "Who can approve");
    const organization = page.locator("#settings-organization-review");
    await organization.getByRole("combobox", { name: /^Cap risk level/ }).selectOption({ label: "Medium" });
    await openAdvanced(organization);
    await organization.getByLabel("Risk definitions").fill("Anything touching payments is high risk.");
    await organization.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(organization.getByRole("status")).toHaveText("Organization defaults saved.");
    const saved = (await readOrganization(request))?.autoApprove;
    expect(saved?.riskCeiling).toBe("medium");
    expect(saved?.riskDefinitions).toBe("Anything touching payments is high risk.");

    await page.reload();
    await openSettingsSection(page, "Who can approve");
    const reloaded = page.locator("#settings-organization-review");
    await openAdvanced(reloaded);
    await expect(reloaded.getByRole("combobox", { name: /^Cap risk level/ })).toHaveValue("medium");
    await expect(reloaded.getByLabel("Risk definitions")).toHaveValue("Anything touching payments is high risk.");
  } finally {
    await saveOrganization(request, origin, original);
  }
});
