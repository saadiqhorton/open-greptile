import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";
import type { AnalyticsReport, AnalyticsQuery } from "../worker/analytics-types.ts";

// The Analytics page: the sidebar opens it, `/api/analytics` is answered from a fixture that honours the filters, and the filters drive the request.

const fixture: AnalyticsReport = {
  from: "2026-12-01",
  to: "2026-12-27",
  summary: { pullRequests: 3, reviews: 4, findings: 3, repositories: 2, addressed: 1, addressedRate: 0.5 },
  days: [
    { date: "2026-12-26", reviews: 2, findings: { P0: 1, P1: 1, P2: 0 } },
    { date: "2026-12-27", reviews: 2, findings: { P0: 0, P1: 0, P2: 1 } },
  ],
  repositories: [
    { repository: "octo/app", reviews: 3, findings: 2 },
    { repository: "octo/api", reviews: 1, findings: 1 },
  ],
  contributors: [
    { author: "ada", pullRequests: 2, repositories: ["octo/app"] },
    { author: "lin", pullRequests: 1, repositories: ["octo/api"] },
  ],
  findings: [
    { repository: "octo/app", number: 12, path: "src/auth.ts", line: 40, severity: "P0", title: "Token leaks into logs", author: "ada", createdAt: "2026-12-26T10:00:00Z" },
    { repository: "octo/app", number: 12, path: "src/cache.ts", line: 8, severity: "P1", title: "Race in cache refresh", author: "ada", createdAt: "2026-12-26T11:00:00Z" },
    { repository: "octo/api", number: 7, path: "src/routes.ts", line: 3, severity: "P2", title: "Unused import", author: "lin", createdAt: "2026-12-27T09:00:00Z" },
  ],
  addressedDays: [
    { date: "2026-12-26", tracked: 2, addressed: 1 },
    { date: "2026-12-27", tracked: 0, addressed: 0 },
  ],
  addressedRepositories: [
    { repository: "octo/app", tracked: 2, addressed: 1, rate: 0.5 },
  ],
  bugs: [
    { repository: "octo/app", number: 12, pullRequest: "https://github.com/octo/app/pull/12", pullRequestTitle: "", path: "src/auth.ts", line: 40, severity: "P0", security: false, status: "open", title: "Token leaks into logs", author: "ada", createdAt: "2026-12-26T10:00:00Z" },
    { repository: "octo/app", number: 12, pullRequest: "https://github.com/octo/app/pull/12", pullRequestTitle: "", path: "src/cache.ts", line: 8, severity: "P1", security: false, status: "open", title: "Race in cache refresh", author: "ada", createdAt: "2026-12-26T11:00:00Z" },
    { repository: "octo/api", number: 7, pullRequest: "https://github.com/octo/api/pull/7", pullRequestTitle: "", path: "src/routes.ts", line: 3, severity: "P2", security: false, status: "open", title: "Unused import", author: "lin", createdAt: "2026-12-27T09:00:00Z" },
  ],
  reactions: { upvotes: 0, downvotes: 0, ratio: null, mostUpvoted: [] },
  activity: {
    mergedPullRequests: 2,
    days: [{ date: "2026-12-26", pullRequests: 2, reviews: 2, comments: [2, 1] }],
    pullRequests: [{ repository: "octo/app", number: 12, title: "Race in cache refresh", reviews: 2, comments: 2 }],
  },
  options: { repositories: ["octo/api", "octo/app"], authors: ["ada", "lin"] },
};

/** Answers from the fixture, narrowed by the same filters the worker applies. */
function answer(query: AnalyticsQuery): AnalyticsReport {
  const findings = fixture.findings.filter((finding) =>
    (!query.repository || finding.repository === query.repository)
    && (!query.author || finding.author === query.author)
    && (!query.severity || finding.severity === query.severity));
  const bugs = fixture.bugs.filter((bug) => findings.some((finding) => finding.title === bug.title));
  return { ...fixture, from: query.from ?? "", to: query.to ?? "", findings, bugs, summary: { ...fixture.summary, findings: findings.length } };
}

function queryOf(route: Route): AnalyticsQuery {
  const params = new URL(route.request().url()).searchParams;
  return {
    ...(params.get("from") ? { from: params.get("from")! } : {}),
    ...(params.get("to") ? { to: params.get("to")! } : {}),
    ...(params.get("repository") ? { repository: params.get("repository")! } : {}),
    ...(params.get("author") ? { author: params.get("author")! } : {}),
    ...(params.get("severity") ? { severity: params.get("severity") as AnalyticsQuery["severity"] } : {}),
  };
}

/** Routes `/api/analytics`; setting `failNext` makes the next request answer 500 once. */
async function routeAnalytics(page: Page) {
  const requests: AnalyticsQuery[] = [];
  const state = { failNext: false };
  await page.route("**/api/analytics?**", async (route) => {
    const query = queryOf(route);
    requests.push(query);
    if (state.failNext) {
      state.failNext = false;
      await route.fulfill({ status: 500, json: { error: "Analytics store unavailable" } });
      return;
    }
    await route.fulfill({ json: answer(query) });
  });
  return { requests, state };
}

/** Opens a multi-select and ticks or clears one choice, then closes it again. */
async function choose(page: Page, label: string, name: string, checked: boolean) {
  const select = page.locator("details.analytics-multi", { has: page.locator(".analytics-multi-label", { hasText: label }) });
  await select.locator("summary").click();
  await select.getByRole("checkbox", { name, exact: true }).setChecked(checked);
  await select.locator("summary").click();
}

function metric(page: Page, name: string) {
  return page.locator(".analytics-metric", { hasText: name }).locator("dd");
}

test("the Analytics page opens from the sidebar and drives every filter through /api/analytics", async ({ page }) => {
  const { requests } = await routeAnalytics(page);
  await page.goto("/");
  await page.locator("#dashboard-sidebar").getByRole("button", { name: "Analytics", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Analytics");
  await expect(metric(page, "Findings")).toHaveText("3");

  await expect(page.getByRole("table", { name: "Repositories ranked by findings" })).toBeVisible();
  await expect(page.getByRole("table", { name: "Contributors ranked by pull requests" })).toBeVisible();
  await page.getByRole("tab", { name: "Bugs Caught" }).click();
  await expect(page.getByRole("img", { name: "Findings per day by severity" })).toBeVisible();
  await expect(page.getByRole("table", { name: "Findings in the selected period" }).getByRole("row")).toHaveCount(4);
  await expect(metric(page, "Addressed rate")).toHaveText("50%");

  // Repository filter.
  await choose(page, "Repository", "octo/app", true);
  await expect(metric(page, "Findings")).toHaveText("2");
  expect(requests.at(-1)?.repository).toBe("octo/app");

  // Author filter combines with the repository.
  await choose(page, "Author", "lin", true);
  await expect(metric(page, "Findings")).toHaveText("0");
  await expect(page.getByText("No findings in this period.")).toBeVisible();
  expect(requests.at(-1)).toMatchObject({ repository: "octo/app", author: "lin" });
  await choose(page, "Author", "lin", false);
  await choose(page, "Repository", "octo/app", false);

  // Severity filter.
  await page.getByRole("combobox", { name: /^Severity/ }).selectOption("P0");
  await expect(metric(page, "Findings")).toHaveText("1");
  expect(requests.at(-1)?.severity).toBe("P0");

  // Time period: All time sends no dates; This year sends a year-to-date start.
  await page.getByRole("combobox", { name: /^Severity/ }).selectOption("");
  await page.getByRole("combobox", { name: /^Time period/ }).selectOption("all");
  await expect.poll(() => requests.at(-1)).toEqual({});
  await page.getByRole("combobox", { name: /^Time period/ }).selectOption("year");
  await expect.poll(() => requests.at(-1)?.from).toMatch(/^\d{4}-01-01$/);

  // A custom range whose start is after its end is refused locally, with no request.
  await page.getByRole("combobox", { name: /^Time period/ }).selectOption("custom");
  await page.getByLabel("From", { exact: true }).fill("2026-12-20");
  await expect.poll(() => requests.at(-1)?.from).toBe("2026-12-20");
  const sent = requests.length;
  await page.getByLabel("To", { exact: true }).fill("2026-12-10");
  await expect(page.getByRole("alert")).toHaveText("The start date must be on or before the end date.");
  expect(requests.length).toBe(sent);
  await page.getByLabel("To", { exact: true }).fill("2026-12-27");
  await expect.poll(() => requests.at(-1)).toMatchObject({ from: "2026-12-20", to: "2026-12-27" });

  // The findings search narrows the rows without another request.
  await page.getByRole("combobox", { name: /^Time period/ }).selectOption("all");
  await expect(metric(page, "Findings")).toHaveText("3");
  const before = requests.length;
  await page.getByRole("searchbox", { name: "Search findings" }).fill("cache");
  await expect(page.getByText("1 of 3 shown")).toBeVisible();
  await expect(page.getByRole("cell", { name: "Race in cache refresh" })).toBeVisible();
  expect(requests.length).toBe(before);
  await page.getByRole("searchbox", { name: "Search findings" }).fill("nothing matches this");
  await expect(page.getByText("No findings match", { exact: false })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search findings" }).fill("");

  // The CSV export downloads the current findings.
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  expect((await download).suggestedFilename()).toMatch(/^opengreptile-findings-.*\.csv$/);
});

test("a failed request shows an error that retries and recovers", async ({ page }) => {
  const { state } = await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await expect(metric(page, "Findings")).toHaveText("3");

  state.failNext = true;
  await page.getByRole("combobox", { name: /^Severity/ }).selectOption("P2");
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("Analytics could not load");
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect(metric(page, "Findings")).toHaveText("1");
});

test.describe("phone layout", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the page fits the viewport without horizontal scrolling and keeps the findings readable", async ({ page }) => {
    await routeAnalytics(page);
    // The sidebar is hidden on phones, so the page is opened by its URL.
    await page.goto("/?page=analytics");
    await expect(metric(page, "Findings")).toHaveText("3");
    await page.getByRole("tab", { name: "Bugs Caught" }).click();
    await expect(page.getByRole("img", { name: "Findings per day by severity" })).toBeVisible();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    const row = page.getByRole("table", { name: "Findings in the selected period" }).locator("tbody tr").first();
    await expect(row.locator("td[data-label='Severity']")).toContainText("P0");
  });
});
