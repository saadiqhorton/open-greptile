import type { Page } from "@playwright/test";

/** On the stacked layout (<= 900 px) the inbox is a disclosure above the review: open it. A no-op on desktop. */
export async function showInbox(page: Page) {
  // The board renders after the first history response; the rows exist (hidden or not) once it has.
  await page.locator(".inbox-row").first().waitFor({ state: "attached" });
  const toggle = page.locator(".list-toggle");
  if (await toggle.isVisible() && (await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
}
