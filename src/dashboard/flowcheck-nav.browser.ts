import { expect, test } from "@playwright/test";
import type { APIRequestContext } from "@playwright/test";
import type { RunSettingsOverrides } from "../flowcheck/types.ts";
import { openSettingsSection } from "./settings-nav";

// FLOW-34: Flowcheck leaves the sidebar while every repository has it off, and the settings page links back to its configuration.

async function saveOverrides(request: APIRequestContext, origin: string, scope: string, overrides: RunSettingsOverrides) {
  const saved = await request.put("/api/flowcheck/settings", { headers: { Origin: origin }, data: { scope, overrides } });
  expect(saved.ok()).toBe(true);
}

test("the Flowcheck item leaves the sidebar while every repository has it off and returns after it is turned back on", async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const settings: { repositories: Array<{ owner: string; repo: string }> } = await (await request.get("/api/settings")).json();
  const repositoryScopes = settings.repositories.map((repository) => `${repository.owner}/${repository.repo}`);
  const scopes = ["*", ...repositoryScopes];
  // Every scope's saved overrides are captured before anything changes, so `finally` can put back exactly what was there.
  const before = new Map<string, RunSettingsOverrides>();
  for (const scope of scopes) {
    const reply: { overrides: RunSettingsOverrides } = await (await request.get(`/api/flowcheck/settings?scope=${encodeURIComponent(scope)}`)).json();
    before.set(scope, reply.overrides);
  }

  try {
    // Organization off; no repository may turn it on. An undefined `enabled` is dropped from the JSON body, so that scope inherits again.
    await saveOverrides(request, origin, "*", { ...before.get("*"), enabled: false });
    for (const scope of repositoryScopes) await saveOverrides(request, origin, scope, { ...before.get(scope), enabled: undefined });

    await page.goto("/");
    const sidebar = page.locator("#dashboard-sidebar");
    const flowcheckNav = sidebar.getByRole("button", { name: "Flowcheck", exact: true });
    await expect(flowcheckNav).toHaveCount(0);
    await expect(sidebar.getByRole("button", { name: "Settings", exact: true })).toBeVisible();

    await sidebar.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
    await openSettingsSection(page, "Defaults");
    const turnOn =page.getByRole("link", { name: "Open Flowcheck configuration" });
    await expect(turnOn).toBeVisible();
    await turnOn.click();
    await expect(page).toHaveURL(/page=flowcheck/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Flowcheck");
    await expect(page.getByRole("tab", { name: "Settings", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(flowcheckNav).toHaveCount(0);

    // The direct URL still opens the configuration while the item is hidden.
    await page.goto("/?page=flowcheck&tab=configuration");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Flowcheck");
    await expect(page.locator(".flowcheck-configuration")).toBeVisible();

    // Re-enable for all repositories from the organization scope; the nav must update without a reload.
    const configuration = page.locator(".flowcheck-configuration");
    await configuration.getByRole("combobox", { name: "Scope", exact: true }).selectOption({ label: "All repositories" });
    // The organization form has no "Same as all repositories" checkboxes, which is the signal it has loaded.
    await expect(configuration.getByRole("checkbox", { name: /^Same as all repositories/ })).toHaveCount(0);
    const enabled = configuration.getByRole("checkbox", { name: "Enable Flowcheck", exact: true });
    await expect(enabled).not.toBeChecked();
    await enabled.check();
    await configuration.getByRole("button", { name: "Save Flowcheck settings" }).click();
    await expect(page.getByText("Flowcheck settings saved.")).toBeVisible();
    await expect.poll(async () => {
      const reply: { overrides: RunSettingsOverrides } = await (await request.get("/api/flowcheck/settings?scope=*")).json();
      return reply.overrides.enabled;
    }).toBe(true);
    await expect(flowcheckNav).toBeVisible({ timeout: 15_000 });

    // Settings no longer offers the link once Flowcheck is back in the navigation.
    await sidebar.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
    await expect(page.getByRole("link", { name: "Open Flowcheck configuration" })).toHaveCount(0);
  } finally {
    for (const scope of scopes) await saveOverrides(request, origin, scope, before.get(scope)!);
  }
});
