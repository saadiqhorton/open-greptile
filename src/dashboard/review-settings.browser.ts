import { expect, test } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";
import type { ReviewSettings } from "../review/policy.ts";
import { openAdvanced, openSettingsSection, selectSettingsScope } from "./settings-nav";

// Organization defaults and a repository override saved through the demo API, read back after reloads, cleared, and restored in `finally`.

interface SettingsReply {
  organizationReview?: ReviewSettings;
  repositories: Array<{ owner: string; repo: string; review?: ReviewSettings }>;
}

async function readSettings(request: APIRequestContext): Promise<SettingsReply> {
  const reply = await request.get("/api/settings");
  expect(reply.ok()).toBe(true);
  return await reply.json() as SettingsReply;
}

async function saveReview(request: APIRequestContext, origin: string, owner: string, repo: string, review: ReviewSettings | null) {
  const saved = await request.patch("/api/settings", { headers: { Origin: origin }, data: { owner, repo, review } });
  expect(saved.ok()).toBe(true);
}

function repositorySection(page: Page, name: string) {
  return page.locator("article.repository-section").filter({ has: page.getByRole("heading", { name, exact: true }) });
}

test("TRIG-26 organization and repository review settings save through the demo API, survive a reload, clear, and restore the originals", async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const before = await readSettings(request);
  const repository = before.repositories[0];
  expect(repository, "the demo has at least one repository").toBeDefined();
  const name = `${repository.owner}/${repository.repo}`;
  const originalOrganization = before.organizationReview ?? null;
  const originalRepository = repository.review ?? null;

  try {
    await page.goto("/?page=settings");
    const organization = page.locator("#settings-organization-review");
    await expect(organization.getByRole("heading", { name: "Organization defaults" })).toBeVisible();
    // Each section is opened before its controls are touched; Advanced groups inside it are opened too.
    await openSettingsSection(page, "When reviews run");
    await openAdvanced(organization);
    await organization.getByLabel("Strictness").selectOption("3");
    await organization.getByLabel("Review draft pull requests").selectOption("skip");
    await openSettingsSection(page, "What gets posted");
    await openAdvanced(organization);
    await organization.getByLabel("Use worker default for comment types").uncheck();
    await organization.getByLabel("Style comments").uncheck();
    await organization.getByLabel("Instructions").fill("Prefer small, reversible changes.");
    await organization.getByLabel("Status check").selectOption("off");
    await organization.getByLabel("Status comments").selectOption("on");
    await organization.getByLabel("Summary text").selectOption("hidden");
    await openSettingsSection(page, "What gets skipped");
    await openAdvanced(organization);
    await organization.getByLabel("Skip labels").fill("skip-review\nbot");
    await organization.getByLabel("Ignore files").fill("*.snap\n!generated/keep.ts");
    await organization.getByLabel("Disabled labels").fill("wip\nno-review");
    await organization.getByLabel("Include labels").fill("ready-for-review");
    await organization.getByLabel("Exclude authors").fill("release-*\nexample-bot");
    await organization.getByLabel("Include authors").fill("alice\nbob");
    await organization.getByLabel("Exclude branches").fill("release/*");
    await organization.getByLabel("Include branches").fill("main\ndevelop");
    await organization.getByLabel("Ignore keywords").fill("skip-greptile\ndo not review");
    await organization.getByLabel("Include keywords").fill("feature");
    await organization.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(organization.getByRole("status")).toHaveText("Organization defaults saved.");
    const savedOrganization = (await readSettings(request)).organizationReview;
    expect(savedOrganization?.disabledLabels).toEqual(["wip", "no-review"]);
    expect(savedOrganization?.labels).toEqual(["ready-for-review"]);
    expect(savedOrganization?.excludeAuthors).toEqual(["release-*", "example-bot"]);
    expect(savedOrganization?.includeAuthors).toEqual(["alice", "bob"]);
    expect(savedOrganization?.excludeBranches).toEqual(["release/*"]);
    expect(savedOrganization?.includeBranches).toEqual(["main", "develop"]);
    expect(savedOrganization?.ignoreKeywords).toEqual(["skip-greptile", "do not review"]);
    expect(savedOrganization?.includeKeywords).toEqual(["feature"]);
    expect(savedOrganization?.statusCheck).toBe(false);
    expect(savedOrganization?.statusCommentsEnabled).toBe(true);

    await page.reload();
    const organizationAfterReload = page.locator("#settings-organization-review");
    await expect(organizationAfterReload.getByLabel("Strictness")).toHaveValue("3");
    await expect(organizationAfterReload.getByLabel("Review draft pull requests")).toHaveValue("skip");
    await expect(organizationAfterReload.getByLabel("Style comments")).not.toBeChecked();
    await expect(organizationAfterReload.getByLabel("Instructions")).toHaveValue("Prefer small, reversible changes.");
    await expect(organizationAfterReload.getByLabel("Skip labels")).toHaveValue("skip-review\nbot");
    await expect(organizationAfterReload.getByLabel("Ignore files")).toHaveValue("*.snap\n!generated/keep.ts");
    await expect(organizationAfterReload.getByLabel("Summary text")).toHaveValue("hidden");
    await expect(organizationAfterReload.getByLabel("Disabled labels")).toHaveValue("wip\nno-review");
    await expect(organizationAfterReload.getByLabel("Include labels")).toHaveValue("ready-for-review");
    await expect(organizationAfterReload.getByLabel("Exclude authors")).toHaveValue("release-*\nexample-bot");
    await expect(organizationAfterReload.getByLabel("Include authors")).toHaveValue("alice\nbob");
    await expect(organizationAfterReload.getByLabel("Exclude branches")).toHaveValue("release/*");
    await expect(organizationAfterReload.getByLabel("Include branches")).toHaveValue("main\ndevelop");
    await expect(organizationAfterReload.getByLabel("Ignore keywords")).toHaveValue("skip-greptile\ndo not review");
    await expect(organizationAfterReload.getByLabel("Include keywords")).toHaveValue("feature");
    await expect(organizationAfterReload.getByLabel("Status check")).toHaveValue("off");
    await expect(organizationAfterReload.getByLabel("Status comments")).toHaveValue("on");

    // The repository overrides the organization for strictness and comment types, and inherits everything else.
    await selectSettingsScope(page, name);
    await openSettingsSection(page, "When reviews run");
    const section = repositorySection(page, name);
    await section.getByLabel("Strictness").selectOption("1");
    await openSettingsSection(page, "What gets posted");
    await section.getByLabel("Use organization default for comment types").uncheck();
    await section.getByLabel("Logic comments").uncheck();
    await section.getByRole("button", { name: "Save settings" }).click();
    await expect(section.getByRole("status")).toHaveText("Settings saved.");

    await page.reload();
    await selectSettingsScope(page, name);
    await openSettingsSection(page, "When reviews run");
    const sectionAfterReload = repositorySection(page, name);
    await expect(sectionAfterReload.getByLabel("Strictness")).toHaveValue("1");
    await expect(sectionAfterReload.getByLabel("Logic comments")).not.toBeChecked();
    await expect(sectionAfterReload.getByLabel("Syntax comments")).toBeChecked();
    await expect(sectionAfterReload.getByLabel("Review draft pull requests")).toHaveValue("");
    await selectSettingsScope(page, "Organization defaults");
    await expect(page.locator("#settings-organization-review").getByLabel("Strictness")).toHaveValue("3");

    // The repository returns to the organization defaults.
    await selectSettingsScope(page, name);
    await sectionAfterReload.getByRole("button", { name: "Use organization review defaults" }).click();
    await expect(sectionAfterReload.getByRole("status")).toHaveText("Review settings now come from the organization defaults.");
    await page.reload();
    await selectSettingsScope(page, name);
    const sectionCleared = repositorySection(page, name);
    await expect(sectionCleared.getByLabel("Strictness")).toHaveValue("");
    await expect(sectionCleared.getByLabel("Use organization default for comment types")).toBeChecked();

    // Clearing the organization defaults empties the form after a reload.
    await selectSettingsScope(page, "Organization defaults");
    const organizationToClear = page.locator("#settings-organization-review");
    await organizationToClear.getByRole("button", { name: "Clear organization defaults" }).click();
    await expect(organizationToClear.getByRole("status")).toHaveText("Organization defaults cleared.");
    await page.reload();
    const organizationCleared = page.locator("#settings-organization-review");
    await expect(organizationCleared.getByLabel("Strictness")).toHaveValue("");
    await expect(organizationCleared.getByLabel("Instructions")).toHaveValue("");
    await expect(organizationCleared.getByLabel("Ignore files")).toHaveValue("");
    await expect(organizationCleared.getByLabel("Disabled labels")).toHaveValue("");
    await expect(organizationCleared.getByLabel("Include keywords")).toHaveValue("");
    await expect(organizationCleared.getByLabel("Status check")).toHaveValue("");
  } finally {
    await saveReview(request, origin, "*", "*", originalOrganization);
    await saveReview(request, origin, repository.owner, repository.repo, originalRepository);
  }
});

test("rules and summary options save through the demo API, survive a reload, and restore the originals", async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const originalOrganization = (await readSettings(request)).organizationReview ?? null;

  try {
    // Seed fields the form does not show. The save below must keep them.
    await saveReview(request, origin, "*", "*", {
      nitpickLevel: "high",
      summaryTarget: "both",
      defaultIgnores: false,
      filters: { title: ["WIP"] },
      rules: [{ id: "named-exports", rule: "Prefer named exports.", scope: ["src/**"], severity: "low", enabled: true }],
      disabledRules: ["legacy-rule"],
    });

    await page.goto("/?page=settings");
    const organization = page.locator("#settings-organization-review");
    await openSettingsSection(page, "Rules and context");
    const rule1 = organization.getByRole("group", { name: "Rule 1", exact: true });
    await expect(rule1.getByLabel("Rule id")).toHaveValue("named-exports");
    await expect(rule1.getByLabel("Rule scope")).toHaveValue("src/**");
    await expect(organization.getByLabel("Disabled rule ids")).toHaveValue("legacy-rule");

    // Edit the first rule, add a second one and disable it, and change the summary options.
    await rule1.getByLabel("Rule text").fill("Prefer named exports over default exports.");
    await rule1.getByLabel("Rule severity").selectOption("high");
    await rule1.getByLabel("Rule scope").fill("src/**\n**/*.tsx");
    await organization.getByRole("button", { name: "Add rule" }).click();
    const rule2 = organization.getByRole("group", { name: "Rule 2", exact: true });
    await rule2.getByLabel("Rule id").fill("small-handlers");
    await rule2.getByLabel("Rule text").fill("Keep request handlers under 40 lines.");
    await rule2.getByLabel("Rule enabled").uncheck();
    await organization.getByLabel("Disabled rule ids").fill("legacy-rule\nold-rule");
    await openSettingsSection(page, "What gets posted");
    await openAdvanced(organization);
    await organization.getByLabel("Summary text").selectOption("hidden");
    await organization.getByLabel("Text section collapsed").selectOption("collapsed");
    await organization.getByLabel("Summary badge").selectOption("hidden");
    await organization.getByLabel("Summary target").selectOption("description");
    await organization.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(organization.getByRole("status")).toHaveText("Organization defaults saved.");

    const saved = (await readSettings(request)).organizationReview;
    expect(saved?.rules).toEqual([
      { id: "named-exports", rule: "Prefer named exports over default exports.", scope: ["src/**", "**/*.tsx"], severity: "high", enabled: true },
      { id: "small-handlers", rule: "Keep request handlers under 40 lines.", enabled: false },
    ]);
    expect(saved?.disabledRules).toEqual(["legacy-rule", "old-rule"]);
    expect(saved?.summary).toEqual({ text: { enabled: false, collapsed: true }, badge: false, target: "description" });
    expect(saved?.nitpickLevel).toBe("high");
    expect(saved?.summaryTarget).toBe("both");
    expect(saved?.defaultIgnores).toBe(false);
    expect(saved?.filters?.title).toEqual(["WIP"]);

    await page.reload();
    await openSettingsSection(page, "Rules and context");
    const afterReload = page.locator("#settings-organization-review");
    const reloadedRule1 = afterReload.getByRole("group", { name: "Rule 1", exact: true });
    await expect(reloadedRule1.getByLabel("Rule text")).toHaveValue("Prefer named exports over default exports.");
    await expect(reloadedRule1.getByLabel("Rule severity")).toHaveValue("high");
    await expect(reloadedRule1.getByLabel("Rule scope")).toHaveValue("src/**\n**/*.tsx");
    const reloadedRule2 = afterReload.getByRole("group", { name: "Rule 2", exact: true });
    await expect(reloadedRule2.getByLabel("Rule id")).toHaveValue("small-handlers");
    await expect(reloadedRule2.getByLabel("Rule enabled")).not.toBeChecked();
    await expect(afterReload.getByLabel("Disabled rule ids")).toHaveValue("legacy-rule\nold-rule");
    await openSettingsSection(page, "What gets posted");
    await openAdvanced(afterReload);
    await expect(afterReload.getByLabel("Summary text")).toHaveValue("hidden");
    await expect(afterReload.getByLabel("Text section collapsed")).toHaveValue("collapsed");
    await expect(afterReload.getByLabel("Summary badge")).toHaveValue("hidden");
    await expect(afterReload.getByLabel("Summary target")).toHaveValue("description");
  } finally {
    await saveReview(request, origin, "*", "*", originalOrganization);
  }
});

test("the review settings fit a phone screen", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto("/?page=settings");
  const organization = page.locator("#settings-organization-review");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  const scopeTab = page.getByRole("tab", { name: "Organization defaults" });
  await expect(nav).toBeVisible();
  await expect(scopeTab).toBeVisible();

  // The section navigation and scope tabs must fit the phone width, and each visible section must not overflow it.
  const fitsPhone = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    for (const box of [await nav.boundingBox(), await scopeTab.boundingBox()]) {
      expect(box, "the navigation and scope tab are laid out").not.toBeNull();
      expect(box!.x + box!.width).toBeLessThanOrEqual(375);
    }
  };

  await openSettingsSection(page, "When reviews run");
  await openAdvanced(organization);
  await expect(organization.getByLabel("Strictness")).toBeVisible();
  await fitsPhone();

  await openSettingsSection(page, "What gets posted");
  await openAdvanced(organization);
  await expect(organization.getByLabel("Instructions")).toBeVisible();
  await fitsPhone();

  await openSettingsSection(page, "Rules and context");
  await expect(organization.getByRole("button", { name: "Add context rule" })).toBeVisible();
  await fitsPhone();
});

test("OUT-9 clean review summary setting saves through the demo API and restores the original", async ({ page, request }) => {
  const origin = new URL(process.env.DASHBOARD_DEMO_URL ?? "http://127.0.0.1:4317").origin;
  const originalOrganization = (await readSettings(request)).organizationReview ?? null;

  try {
    await page.goto("/?page=settings");
    const organization = page.locator("#settings-organization-review");
    await openSettingsSection(page, "What gets posted");
    await organization.getByRole("combobox", { name: /^Clean review summary/ }).selectOption("on");
    await organization.getByRole("button", { name: "Save organization defaults" }).click();
    await expect(organization.getByRole("status")).toHaveText("Organization defaults saved.");
    expect((await readSettings(request)).organizationReview?.postCleanSummary).toBe(true);
  } finally {
    await saveReview(request, origin, "*", "*", originalOrganization);
  }
});
