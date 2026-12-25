import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// Guards the per-repository memory panel in Settings: learned preferences can be
// edited and deleted, finding states are labelled, the retention window saves on
// blur, and deleting a repository's data prints the worker's counts and reloads
// both lists. The demo worker serves the page and its settings list; every memory,
// retention and repo-data request is stubbed so the tests never write demo data.

const PREFERENCE = {
  key: "src",
  statement: "Prefer explicit error returns in src",
  evidence: 3,
  updatedAt: 0,
};

const FINDING = {
  url: "https://github.com/o/r/pull/1#c1",
  path: "src/a.ts",
  title: "Bad total",
  state: "addressed",
  observedAt: 0,
};

const COUNTS = { reviews: 3, states: 1, preferences: 1, feedback: 0, knowledge: 0, overviews: 0 };

interface PreferenceBody {
  owner: string;
  repo: string;
  key: string;
  statement: string;
}

interface MemoryRequests {
  /** `GET /api/memory` calls; the panel makes one per load. */
  gets: number;
  patches: PreferenceBody[];
  deletes: Array<{ owner: string; repo: string; key: string }>;
  retentionDays: Array<{ days: number }>;
  repoDataDeletes: Array<{ owner: string; repo: string }>;
}

/** Stubs the three memory routes and records every verb the panel sends. */
async function stubMemory(page: Page, log: MemoryRequests) {
  await page.route("**/api/memory**", async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      log.gets += 1;
      await route.fulfill({ json: { preferences: [PREFERENCE], findings: [FINDING] } });
      return;
    }
    if (method === "PATCH") {
      const payload = route.request().postDataJSON() as PreferenceBody;
      log.patches.push(payload);
      await route.fulfill({ json: { ...PREFERENCE, key: payload.key, statement: payload.statement } });
      return;
    }
    log.deletes.push(route.request().postDataJSON() as { owner: string; repo: string; key: string });
    await route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/retention", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({ json: { days: 30 } });
      return;
    }
    const payload = route.request().postDataJSON() as { days: number };
    log.retentionDays.push(payload);
    await route.fulfill({ json: { days: payload.days } });
  });
  await page.route("**/api/repo-data", async (route) => {
    log.repoDataDeletes.push(route.request().postDataJSON() as { owner: string; repo: string });
    await route.fulfill({ json: COUNTS });
  });
}

/** Opens Settings and the memory panel of the `northstar/web-console` card. */
async function openMemory(page: Page) {
  await page.goto("/?page=settings");
  const repository = page.locator(".repository-section")
    .filter({ has: page.getByRole("heading", { name: "northstar/web-console" }) });
  await repository.getByRole("button", { name: "Review memory" }).click();
  const panel = repository.locator(".memory-panel");
  return {
    panel,
    preferences: panel.getByRole("region", { name: "Learned preferences" }),
    findings: panel.getByRole("region", { name: "Recent finding states" }),
    retention: panel.getByRole("region", { name: "Retention and data" }),
  };
}

test("memory panel lists a preference with its evidence and a labelled finding state", async ({ page }) => {
  const log: MemoryRequests = { gets: 0, patches: [], deletes: [], retentionDays: [], repoDataDeletes: [] };
  await stubMemory(page, log);
  const { preferences, findings } = await openMemory(page);

  await expect(preferences.getByText(PREFERENCE.statement)).toBeVisible();
  await expect(preferences.getByText("evidence ×3")).toBeVisible();
  await expect(preferences.getByRole("button", { name: "Edit" })).toBeVisible();
  await expect(preferences.getByRole("button", { name: "Delete" })).toBeVisible();

  // The finding row keeps its path and title and carries its state chip.
  await expect(findings.getByText("src/a.ts")).toBeVisible();
  await expect(findings.getByText("Bad total")).toBeVisible();
  await expect(findings.getByText("Addressed", { exact: true })).toBeVisible();
  expect(log.gets).toBe(1);
});

test("editing a preference PATCHes the owner, repo, key and new statement", async ({ page }) => {
  const log: MemoryRequests = { gets: 0, patches: [], deletes: [], retentionDays: [], repoDataDeletes: [] };
  await stubMemory(page, log);
  const { preferences } = await openMemory(page);

  await preferences.getByRole("button", { name: "Edit" }).click();
  const input = preferences.getByLabel("Statement for src");
  await expect(input).toHaveValue(PREFERENCE.statement);
  await input.fill("Prefer one error type per module");
  await preferences.getByRole("button", { name: "Save" }).click();

  await expect.poll(() => log.patches).toEqual([{
    owner: "northstar",
    repo: "web-console",
    key: "src",
    statement: "Prefer one error type per module",
  }]);
  await expect(preferences.getByText("Prefer one error type per module")).toBeVisible();
  await expect(preferences.getByText(PREFERENCE.statement)).toHaveCount(0);
  // The saved row keeps the evidence count it was learned from.
  await expect(preferences.getByText("evidence ×3")).toBeVisible();
});

test("deleting a preference sends the key and removes the row", async ({ page }) => {
  const log: MemoryRequests = { gets: 0, patches: [], deletes: [], retentionDays: [], repoDataDeletes: [] };
  await stubMemory(page, log);
  const { preferences } = await openMemory(page);

  await expect(preferences.getByText(PREFERENCE.statement)).toBeVisible();
  await preferences.getByRole("button", { name: "Delete" }).click();

  await expect.poll(() => log.deletes).toEqual([{ owner: "northstar", repo: "web-console", key: "src" }]);
  await expect(preferences.getByText(PREFERENCE.statement)).toHaveCount(0);
  await expect(preferences.getByText("No preferences learned yet.")).toBeVisible();
});

test("the retention window saves zero days on blur and confirms it", async ({ page }) => {
  const log: MemoryRequests = { gets: 0, patches: [], deletes: [], retentionDays: [], repoDataDeletes: [] };
  await stubMemory(page, log);
  const { panel, retention } = await openMemory(page);

  const input = retention.getByLabel("Keep review history for N days");
  await expect(input).toHaveValue("30");

  await input.fill("0");
  await input.blur();

  await expect.poll(() => log.retentionDays).toEqual([{ days: 0 }]);
  await expect(panel.locator(".message.success-message")).toContainText("kept forever");
  await expect(input).toHaveValue("0");
});

test("deleting a repository's data asks for confirmation, prints the counts and reloads both lists", async ({ page }) => {
  const log: MemoryRequests = { gets: 0, patches: [], deletes: [], retentionDays: [], repoDataDeletes: [] };
  await stubMemory(page, log);
  page.on("dialog", (dialog) => void dialog.accept());
  const { panel, retention } = await openMemory(page);

  await expect.poll(() => log.gets).toBe(1);
  await retention.getByRole("button", { name: "Delete this repository's data" }).click();

  await expect.poll(() => log.repoDataDeletes).toEqual([{ owner: "northstar", repo: "web-console" }]);
  const notice = panel.locator(".message.success-message");
  await expect(notice).toContainText("3 reviews");
  await expect(notice).toContainText("1 finding states");
  await expect(notice).toContainText("1 preferences");
  await expect(notice).toContainText("0 feedback entries");
  await expect(notice).toContainText("0 knowledge entries");
  await expect(notice).toContainText("0 overviews");

  // The panel reloads its lists after the deletion.
  await expect.poll(() => log.gets).toBe(2);
});
