import { expect, test } from "@playwright/test";
import type { APIRequestContext } from "@playwright/test";

// Settings → Repositories: the sidebar opens the page, and its Enable actions write each repository's review.enabled
// through the real demo API while keeping the repository's other review keys.

const origin = new URL(process.env.DASHBOARD_DEMO_URL ?? "http://127.0.0.1:4317").origin;

type Review = Record<string, unknown> & { enabled?: boolean };
interface Repo { owner: string; repo: string; review?: Review }

async function repositories(request: APIRequestContext): Promise<Repo[]> {
  const reply = await request.get("/api/settings");
  expect(reply.ok()).toBe(true);
  return ((await reply.json()) as { repositories: Repo[] }).repositories;
}

async function setReview(request: APIRequestContext, repo: Repo, review: Review | null) {
  const saved = await request.patch("/api/settings", { headers: { Origin: origin }, data: { owner: repo.owner, repo: repo.repo, review } });
  expect(saved.ok()).toBe(true);
}

test("REPO-3 Enable all turns every disabled repository back on through the demo API", async ({ page }) => {
  const original = await repositories(page.request);
  expect(original.length).toBeGreaterThan(1);
  try {
    // Start with the first repository disabled and keep a marker key on it to prove the save preserves it.
    const [first] = original;
    const firstReview = { ...first.review, enabled: false, autoReview: ["open"] } as Review;
    await setReview(page.request, first, firstReview);

    await page.goto("/");
    await page.locator("#dashboard-sidebar").getByRole("button", { name: "Repositories", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Repositories");
    await expect(page.locator(".repository-status[data-status='disabled']")).toHaveCount(1);

    await page.getByRole("button", { name: "Enable all", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText(/^Enabled \d+ repositor(y|ies)\.$/);
    await expect(page.locator(".repository-status[data-status='disabled']")).toHaveCount(0);

    const after = await repositories(page.request);
    // Unset means enabled, so only a repository that was off needs a write.
    for (const repo of after) expect(repo.review?.enabled).not.toBe(false);
    const savedFirst = after.find((repo) => repo.owner === first.owner && repo.repo === first.repo);
    expect(savedFirst?.review?.autoReview).toEqual(["open"]);
  } finally {
    for (const repo of original) await setReview(page.request, repo, repo.review ?? null);
  }
});
