import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { openSettingsSection, selectSettingsScope } from "./settings-nav";

// Guards the per-repository memory panel in Settings: learned preferences can be
// edited and deleted, finding states are labelled, the retention window saves on
// blur, and deleting a repository's data prints the worker's counts and reloads
// both lists. The demo worker serves the page and its settings list; every memory,
// retention and repo-data request is stubbed so the tests never write demo data.
// The last test guards the same labels on a finding card in the review pane.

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
  // The memory panel lives in "Rules and context" under the repository's scope tab.
  await openSettingsSection(page, "Rules and context");
  await expect(page.getByRole("tab", { name: "northstar/web-console" })).toBeVisible();
  await selectSettingsScope(page, "northstar/web-console");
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

/**
 * Stubs the demo review so that its threads are all resolved — no `unresolved` list and no
 * `findingStates`, the way the worker leaves a review it did not reconcile — and one finding
 * remains on the card list. The review payload is fetched from the demo worker and patched, so
 * the test tracks the demo fixture instead of duplicating it.
 */
async function stubResolvedReview(page: Page, patch: (review: Record<string, unknown>) => Record<string, unknown>) {
  await page.route("**/api/reviews/demo-1", async (route) => {
    const response = await route.fetch();
    const review = await response.json() as Record<string, unknown>;
    delete review.unresolved;
    delete review.findingStates;
    await route.fulfill({ response, json: patch(review) });
  });
}

test("a review with no unresolved threads still labels its finding card from the memory list", async ({ page, request }) => {
  const review = await (await request.get("/api/reviews/demo-1")).json() as { findings: Array<{ path: string; title: string }> };
  const finding = review.findings[0];
  expect(finding, "the demo review has a finding to label").toBeTruthy();
  const memoryRequests: string[] = [];

  await stubResolvedReview(page, (patched) => patched);
  await page.route("**/api/memory**", async (route) => {
    memoryRequests.push(route.request().url());
    await route.fulfill({ json: { preferences: [], findings: [{
      url: "https://github.com/northstar/web-console/pull/88#c1",
      path: finding.path,
      title: finding.title,
      state: "addressed",
      observedAt: 0,
    }] } });
  });

  await page.goto("/?review=demo-1");
  const card = page.locator(".findings .finding-card").first();
  await expect(card).toContainText(finding.title);
  // The finding's card carries the state the memory route reported, though the review itself has none.
  await expect(card.locator(".memory-state")).toHaveText("Addressed");

  await expect.poll(() => memoryRequests).toHaveLength(1);
  const query = new URL(memoryRequests[0]).searchParams;
  expect(query.get("owner")).toBe("northstar");
  expect(query.get("repo")).toBe("web-console");
});

test("another pull request's open finding does not relabel a resolved one here", async ({ page, request }) => {
  // The memory list covers the whole repository. #88's finding was addressed; a later #99 review
  // flagged the same path and title and recorded it open. The card must keep #88's own state.
  const review = await (await request.get("/api/reviews/demo-1")).json() as { findings: Array<{ path: string; title: string }> };
  const finding = review.findings[0];
  expect(finding, "the demo review has a finding to label").toBeTruthy();

  await stubResolvedReview(page, (patched) => patched);
  await page.route("**/api/memory**", async (route) => {
    await route.fulfill({ json: { preferences: [], findings: [
      { url: "https://github.com/northstar/web-console/pull/99#c1", path: finding.path, title: finding.title, state: "open", observedAt: 3000 },
      { url: "https://github.com/northstar/web-console/pull/88#c1", path: finding.path, title: finding.title, state: "addressed", observedAt: 1000 },
    ] } });
  });

  await page.goto("/?review=demo-1");
  const card = page.locator(".findings .finding-card").first();
  await expect(card).toContainText(finding.title);
  await expect(card.locator(".memory-state")).toHaveText("Addressed");
});

test("a finding re-flagged by a later review shows the newer state", async ({ page, request }) => {
  // #88 resolved this finding, then a later review of #88 flagged the same path and title again
  // and recorded it open under a `pending:` row. The newest row of this pull request wins.
  const review = await (await request.get("/api/reviews/demo-1")).json() as { findings: Array<{ path: string; title: string }> };
  const finding = review.findings[0];
  expect(finding, "the demo review has a finding to label").toBeTruthy();

  await stubResolvedReview(page, (patched) => patched);
  await page.route("**/api/memory**", async (route) => {
    await route.fulfill({ json: { preferences: [], findings: [
      { url: "pending:northstar/web-console#88:src/a.ts:Bad total", path: finding.path, title: finding.title, state: "open", observedAt: 3000 },
      { url: "https://github.com/northstar/web-console/pull/88#c1", path: finding.path, title: finding.title, state: "addressed", observedAt: 1000 },
    ] } });
  });

  await page.goto("/?review=demo-1");
  const card = page.locator(".findings .finding-card").first();
  await expect(card).toContainText(finding.title);
  await expect(card.locator(".memory-state")).toHaveText("Open");
});

test("each finding state has its own chip", async ({ page, request }) => {
  // T02: open, addressed, dismissed and outdated must each render, with the state carried
  // for the stylesheet. The demo review has one finding, so the stub expands it to four.
  const base = await (await request.get("/api/reviews/demo-1")).json() as { findings: Array<Record<string, unknown>> };
  const sample = base.findings[0];
  expect(sample, "the demo review has a finding to copy").toBeTruthy();
  const states = ["open", "addressed", "dismissed", "outdated"] as const;
  const findings = states.map((state, index) => ({
    ...sample, title: `${sample.title} (${state})`, path: `src/orders/reconcile-${index}.ts`,
  }));

  await stubResolvedReview(page, (patched) => ({ ...patched, findings }));
  await page.route("**/api/memory**", async (route) => {
    await route.fulfill({ json: { preferences: [], findings: findings.map((finding, index) => ({
      url: `https://github.com/northstar/web-console/pull/88#c${index}`,
      path: finding.path, title: finding.title, state: states[index], observedAt: 4000 - index * 1000,
    })) } });
  });

  await page.goto("/?review=demo-1");
  const cards = page.locator(".findings .finding-card");
  await expect(cards).toHaveCount(4);
  const labels = ["Open", "Addressed", "Dismissed", "Outdated"];
  for (const index of labels.keys()) {
    await expect(cards.nth(index).locator(".memory-state")).toHaveText(labels[index]!);
    await expect(cards.nth(index).locator(".memory-state")).toHaveAttribute("data-state", states[index]!);
  }
});

test("a finding with no recorded state renders no chip", async ({ page, request }) => {
  const review = await (await request.get("/api/reviews/demo-1")).json() as { findings: Array<{ path: string; title: string }> };
  const finding = review.findings[0];
  expect(finding, "the demo review has a finding").toBeTruthy();

  await stubResolvedReview(page, (patched) => patched);
  await page.route("**/api/memory**", async (route) => {
    await route.fulfill({ json: { preferences: [], findings: [] } });
  });

  await page.goto("/?review=demo-1");
  const card = page.locator(".findings .finding-card").first();
  await expect(card).toContainText(finding.title);
  await expect(card.locator(".memory-state")).toHaveCount(0);
});

test("a review with no findings makes no memory request", async ({ page }) => {
  const memoryRequests: string[] = [];
  await stubResolvedReview(page, (review) => ({ ...review, verdict: "clean", findings: [], outsideDiff: [] }));
  await page.route("**/api/memory**", async (route) => {
    memoryRequests.push(route.request().url());
    await route.fulfill({ json: { preferences: [], findings: [] } });
  });

  await page.goto("/?review=demo-1");
  await expect(page.locator(".clean-review-state")).toBeVisible();
  // Nothing to label means nothing to ask for; the request would only arrive after this wait.
  await page.waitForTimeout(300);
  expect(memoryRequests).toEqual([]);
});
