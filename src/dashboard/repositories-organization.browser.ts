import { expect, test } from "@playwright/test";
import type { APIRequestContext } from "@playwright/test";
import type { ReviewSettings } from "../review/policy.ts";

// REPO-3: a repository with no enabled key of its own inherits the organization default. With the organization
// disabled, the Repositories page shows those repositories as Disabled, and Enable all turns them on. Restored in `finally`.

const origin = new URL(process.env.DASHBOARD_DEMO_URL ?? "http://127.0.0.1:4317").origin;

interface Repo { owner: string; repo: string; review?: ReviewSettings }
interface SettingsReply { organizationReview?: ReviewSettings; repositories: Repo[] }

async function readSettings(request: APIRequestContext): Promise<SettingsReply> {
  const reply = await request.get("/api/settings");
  expect(reply.ok()).toBe(true);
  return await reply.json() as SettingsReply;
}

async function saveReview(request: APIRequestContext, owner: string, repo: string, review: ReviewSettings | null) {
  const saved = await request.patch("/api/settings", { headers: { Origin: origin }, data: { owner, repo, review } });
  expect(saved.ok()).toBe(true);
}

test("REPO-3 Enable all turns on repositories that only the organization default disables, then restores", async ({ page }) => {
  const original = await readSettings(page.request);
  expect(original.repositories.length).toBeGreaterThan(0);
  const originalOrganization = original.organizationReview ?? null;
  try {
    // Drop each repository's own enabled key so it inherits the organization value; keep its other keys.
    for (const repo of original.repositories) {
      const inherited: ReviewSettings = { ...repo.review };
      delete inherited.enabled;
      await saveReview(page.request, repo.owner, repo.repo, Object.keys(inherited).length > 0 ? inherited : null);
    }
    await saveReview(page.request, "*", "*", { ...originalOrganization, enabled: false });

    await page.goto("/");
    await page.locator("#dashboard-sidebar").getByRole("button", { name: "Repositories", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Repositories");
    await expect(page.locator(".repository-status[data-status='disabled']")).toHaveCount(original.repositories.length);

    await page.getByRole("button", { name: "Enable all", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText(/^Enabled \d+ repositor(y|ies)\.$/);
    await expect(page.locator(".repository-status[data-status='disabled']")).toHaveCount(0);

    const after = await readSettings(page.request);
    for (const repo of after.repositories) expect(repo.review?.enabled).toBe(true);
  } finally {
    for (const repo of original.repositories) await saveReview(page.request, repo.owner, repo.repo, repo.review ?? null);
    await saveReview(page.request, "*", "*", originalOrganization);
  }
});
