import type { Locator, Page } from "@playwright/test";

/** Sections in the Settings sub-navigation, by the label the user sees. */
export type SettingsSectionLabel =
  | "Worker and API keys"
  | "When reviews run"
  | "Model and publishing"
  | "What gets posted"
  | "Who can approve"
  | "What gets skipped"
  | "Rules and context"
  | "Defaults"
  | "Rule tester";

/** Opens a Settings section from the left sub-navigation. The page must already show Settings. */
export async function openSettingsSection(page: Page, label: SettingsSectionLabel): Promise<void> {
  await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: label, exact: true }).click();
}

/**
 * Picks whose settings the review sections show: "Organization defaults" or a repository such as
 * "northstar/billing". Unsaved edits in the scopes you leave are kept.
 */
export async function selectSettingsScope(page: Page, scope: "Organization defaults" | (string & {})): Promise<void> {
  await page.getByRole("tablist", { name: "Settings scope" }).or(page.getByLabel("Settings for")).first().waitFor();
  const tab = page.getByRole("tab", { name: new RegExp(`^${scope.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`) });
  if (await tab.count()) {
    await tab.click();
    return;
  }
  await page.getByLabel("Settings for").selectOption({ label: scope });
}

/** Opens the collapsed Advanced group inside a settings card or section, if it is closed. */
export async function openAdvanced(container: Locator): Promise<void> {
  const advanced = container.locator("details.settings-advanced:visible");
  for (const group of await advanced.all()) {
    if (!(await group.evaluate((element) => (element as HTMLDetailsElement).open))) await group.locator("summary").click();
  }
}
