import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { AnalyticsReport, BugRow } from "../worker/analytics-types.ts";

// The Analytics page driven by its own fixture: `/api/analytics` honours comma-joined and repeated filters, and the
// chart days are counted from the same bugs, so a severity filter changes the chart as well as the table.

const bugs: BugRow[] = [
  { repository: "octo/app", number: 12, pullRequest: "https://github.com/octo/app/pull/12", pullRequestTitle: "Harden cache", path: "src/auth.ts", line: 40, severity: "P0", security: false, status: "open", title: "Token leaks into logs", author: "ada", createdAt: "2026-12-26T10:00:00Z" },
  { repository: "octo/app", number: 12, pullRequest: "https://github.com/octo/app/pull/12", pullRequestTitle: "Harden cache", path: "src/cache.ts", line: 8, severity: "P1", security: false, status: "addressed", title: "Race in cache refresh", author: "ada", createdAt: "2026-12-26T11:00:00Z" },
  { repository: "octo/api", number: 7, pullRequest: "https://github.com/octo/api/pull/7", pullRequestTitle: "Routes", path: "src/routes.ts", line: 3, severity: "P2", security: false, status: "open", title: "Unused import", author: "lin", createdAt: "2026-12-27T09:00:00Z" },
];

const fixture: AnalyticsReport = {
  from: "2026-12-01",
  to: "2026-12-27",
  summary: { pullRequests: 2, reviews: 4, findings: 3, repositories: 2, addressed: 1, addressedRate: 0.5 },
  days: [
    { date: "2026-12-26", reviews: 2, findings: { P0: 1, P1: 1, P2: 0 } },
    { date: "2026-12-27", reviews: 2, findings: { P0: 0, P1: 0, P2: 1 } },
  ],
  addressedDays: [
    { date: "2026-12-26", tracked: 2, addressed: 1 },
    { date: "2026-12-27", tracked: 0, addressed: 0 },
  ],
  addressedRepositories: [{ repository: "octo/app", tracked: 2, addressed: 1, rate: 0.5 }],
  repositories: [
    { repository: "octo/app", reviews: 3, findings: 2 },
    { repository: "octo/api", reviews: 1, findings: 1 },
  ],
  contributors: [
    { author: "ada", pullRequests: 2, repositories: ["octo/app"] },
    { author: "lin", pullRequests: 1, repositories: ["octo/api"] },
  ],
  findings: [],
  bugs,
  reactions: { upvotes: 0, downvotes: 0, ratio: null, mostUpvoted: [] },
  activity: {
    mergedPullRequests: 2,
    days: [
      { date: "2026-12-26", pullRequests: 2, reviews: 2, comments: [2, 1] },
      { date: "2026-12-27", pullRequests: 1, reviews: 2, comments: [0, 1] },
    ],
    pullRequests: [
      { repository: "octo/app", number: 12, title: "Race in cache refresh", reviews: 2, comments: 2 },
      { repository: "octo/api", number: 7, title: "Unused import", reviews: 1, comments: 1 },
    ],
  },
  options: { repositories: ["octo/api", "octo/app"], authors: ["ada", "lin"] },
};

/** The fixture narrowed by the filters the worker applies; the chart days count the bugs that remain. */
function answer(params: URLSearchParams): AnalyticsReport {
  const repositories = params.get("repository")?.split(",") ?? [];
  const authors = params.get("author")?.split(",") ?? [];
  const severity = params.get("severity");
  const status = params.get("status");
  const security = params.get("security") === "true";
  const kept = bugs.filter((bug) => (!repositories.length || repositories.includes(bug.repository))
    && (!authors.length || authors.includes(bug.author))
    && (!severity || bug.severity === severity)
    && (!status || bug.status === status)
    && (!security || bug.security));
  const countOn = (date: string, level: BugRow["severity"]) => kept.filter((bug) => bug.createdAt.startsWith(date) && bug.severity === level).length;
  const days = fixture.days.map((day) => ({
    date: day.date,
    reviews: day.reviews,
    findings: { P0: countOn(day.date, "P0"), P1: countOn(day.date, "P1"), P2: countOn(day.date, "P2") },
  }));
  return {
    ...fixture,
    from: params.get("from") ?? "",
    to: params.get("to") ?? "",
    days,
    bugs: kept,
    summary: { ...fixture.summary, findings: kept.length },
  };
}

/** Routes `/api/analytics` and records each request's query so the tests can check what was sent. */
async function routeAnalytics(page: Page) {
  const requests: URLSearchParams[] = [];
  await page.route("**/api/analytics?**", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    requests.push(params);
    await route.fulfill({ json: answer(params) });
  });
  return requests;
}

function metric(page: Page, name: string) {
  return page.locator(".analytics-metric", { hasText: name }).locator("dd");
}

/** Opens a multi-select and ticks the named choices. */
async function chooseFrom(page: Page, label: string, names: string[]) {
  const group = page.getByRole("group", { name: label, exact: true });
  await page.locator("details.analytics-multi", { has: page.locator(".analytics-multi-label", { hasText: label }) }).locator("summary").click();
  for (const name of names) await group.getByRole("checkbox", { name, exact: true }).check();
}

test("STAT-9 the period and the filters stay in the URL across a reload", async ({ page }) => {
  const requests = await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await expect(metric(page, "Findings")).toHaveText("3");

  const period = page.getByRole("combobox", { name: /^Time period/ });
  await expect(period.locator("option")).toHaveText(["This week", "This month", "This quarter", "This year", "All time", "Custom"]);
  await period.selectOption("custom");
  await page.getByLabel("From", { exact: true }).fill("2026-12-01");
  await page.getByLabel("To", { exact: true }).fill("2026-12-27");
  await chooseFrom(page, "Repository", ["octo/app"]);
  await expect(page).toHaveURL(/period=custom/);
  await expect(page).toHaveURL(/from=2026-12-01/);
  await expect(page).toHaveURL(/repository=octo%2Fapp|repository=octo\/app/);
  expect(requests.at(-1)?.get("repository")).toBe("octo/app");

  await page.reload();
  await expect(page.getByRole("combobox", { name: /^Time period/ })).toHaveValue("custom");
  await expect(page.getByLabel("From", { exact: true })).toHaveValue("2026-12-01");
  await expect(page.getByLabel("To", { exact: true })).toHaveValue("2026-12-27");
  await expect(page.getByRole("group", { name: "Repository", exact: true, includeHidden: true }).getByRole("checkbox", { name: "octo/app", exact: true, includeHidden: true })).toBeChecked();
});

test("STAT-6 the author filter selects several authors at once", async ({ page }) => {
  const requests = await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await expect(metric(page, "Findings")).toHaveText("3");

  await chooseFrom(page, "Author", ["ada", "lin"]);
  await expect(page.locator("details.analytics-multi", { has: page.locator(".analytics-multi-label", { hasText: "Author" }) }).locator("summary")).toContainText("2 selected");
  expect(requests.at(-1)?.get("author")).toBe("ada,lin");
  await expect(metric(page, "Findings")).toHaveText("3");
});

test("STAT-7 the repository filter selects several repositories at once", async ({ page }) => {
  const requests = await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await expect(metric(page, "Findings")).toHaveText("3");

  await chooseFrom(page, "Repository", ["octo/app", "octo/api"]);
  expect(requests.at(-1)?.get("repository")?.split(",").sort()).toEqual(["octo/api", "octo/app"]);
  await expect(metric(page, "Findings")).toHaveText("3");
});

test("STAT-2 the severity filter narrows the bugs over time and P0 is described as must fix", async ({ page }) => {
  const requests = await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await page.getByRole("tab", { name: "Bugs Caught" }).click();
  await expect(page.getByRole("img", { name: "Findings per day by severity" })).toBeVisible();
  await expect(page.locator(".analytics-bar")).toHaveCount(3);
  await expect(page.getByText("P0: must fix before merge (security, data loss, severe crash risk)")).toBeVisible();
  await expect(page.getByText("P1: real defect in changed code")).toBeVisible();
  await expect(page.getByText("P2: non-blocking quality feedback")).toBeVisible();

  const severity = page.getByRole("combobox", { name: /^Severity/ });
  await expect(severity.locator("option", { hasText: "All Severity" })).toHaveCount(1);
  await severity.selectOption("P0");
  expect(requests.at(-1)?.get("severity")).toBe("P0");
  await expect(page.locator(".analytics-bar")).toHaveCount(1);
  await expect(page.locator(".analytics-bar")).toHaveAttribute("data-severity", "P0");
});

test("STAT-1 the addressed rate shows a trend line and a ranking of repositories by addressed rate", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await expect(page.getByRole("heading", { name: "Addressed rate over time" })).toBeVisible();
  await expect(page.getByRole("img", { name: "Addressed rate over time" })).toBeVisible();
  await expect(page.locator(".analytics-trend")).toHaveCount(1);
  await expect(metric(page, "Addressed rate")).toHaveText("50%");

  const ranking = page.getByRole("table", { name: "Repositories ranked by addressed rate" });
  await expect(ranking.getByRole("row", { name: /octo\/app/ })).toContainText("50%");
  await expect(page.getByRole("heading", { name: "Top repos by addressed rate" })).toBeVisible();
});

test("STAT-5 Export CSV downloads the current analytics data", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics&period=custom&from=2026-12-01&to=2026-12-27");
  await expect(metric(page, "Findings")).toHaveText("3");

  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe("opengreptile-findings-2026-12-01-2026-12-27.csv");
  const text = await readFile((await download.path())!, "utf8");
  expect(text.split("\r\n")[0]).toBe("Repository,Pull request,Finding,Severity,Security,Status,File,Line,Author,Date");
  expect(text).toContain("Token leaks into logs");
});

test("STAT-14 the bugs table shows the finding, severity, pull request link and status, with no author column", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await page.getByRole("tab", { name: "Bugs Caught" }).click();
  const table = page.getByRole("table", { name: "Findings in the selected period" });
  await expect(table.getByRole("columnheader")).toHaveText(["Finding", "Severity", "Pull request", "Status", "Date"]);
  await expect(table.getByRole("link", { name: "octo/app #12" }).first()).toHaveAttribute("href", "https://github.com/octo/app/pull/12");
  await expect(table.getByRole("row", { name: /Race in cache refresh/ })).toContainText("Addressed");
  await expect(table.getByRole("row", { name: /Token leaks into logs/ })).toContainText("Open");
});

test("STAT-15 search and the status, severity and security filters narrow the bugs list", async ({ page }) => {
  const requests = await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await page.getByRole("tab", { name: "Bugs Caught" }).click();
  const table = page.getByRole("table", { name: "Findings in the selected period" });
  await expect(table.getByRole("row")).toHaveCount(4);

  await page.getByLabel("Search findings").fill("Harden");
  await expect(table.getByRole("row")).toHaveCount(3);
  await page.getByLabel("Search findings").fill("lin");
  await expect(table.getByRole("row")).toHaveCount(2);
  await page.getByLabel("Search findings").fill("");

  await page.getByRole("combobox", { name: /^Status/ }).selectOption("addressed");
  expect(requests.at(-1)?.get("status")).toBe("addressed");
  await expect(table.getByRole("row")).toHaveCount(2);
  await page.getByRole("combobox", { name: /^Status/ }).selectOption("");

  await page.getByRole("checkbox", { name: "Security only" }).check();
  expect(requests.at(-1)?.get("security")).toBe("true");
  await expect(page.getByText("No findings in this period.")).toBeVisible();
});

test("STAT-19 the summary shows the bugs count and the number of repositories they span", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await expect(metric(page, "Findings")).toHaveText("3");
  await expect(metric(page, "Repositories with bugs")).toHaveText("2");
});

test("STAT-21 the reviews metric is labelled Total reviews", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await expect(page.locator("dt", { hasText: /^Total reviews$/ })).toBeVisible();
  await expect(metric(page, "Total reviews")).toHaveText("4");
});

test("STAT-22 top contributors lists merged pull requests and the repositories each author shipped to", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await expect(page.getByRole("heading", { name: "Top contributors" })).toBeVisible();
  const table = page.getByRole("table", { name: "Contributors ranked by pull requests" });
  await expect(table.getByRole("columnheader", { name: "Merged pull requests" })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Repositories shipped to" })).toBeVisible();
  await expect(table.getByRole("row", { name: /ada/ })).toContainText("octo/app");
  await expect(table.getByRole("row", { name: /ada/ }).locator(".analytics-bars")).toHaveCount(1);
});

test("STAT-10 the analytics page splits into PR Reviews and Bugs Caught tabs", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics");
  const reviewsTab = page.getByRole("tab", { name: "PR Reviews" });
  const bugsTab = page.getByRole("tab", { name: "Bugs Caught" });
  await expect(reviewsTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { name: "PRs reviewed" })).toBeVisible();
  await bugsTab.click();
  await expect(bugsTab).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("table", { name: "Findings in the selected period" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "PRs reviewed" })).toHaveCount(0);
});

test("STAT-16 the Bugs Caught stat cards count all bugs, security issues and each severity", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await page.getByRole("tab", { name: "Bugs Caught" }).click();
  await expect(metric(page, "All bugs")).toHaveText("3");
  await expect(metric(page, "Security issues")).toHaveText("0");
  await expect(metric(page, "P0")).toHaveText("1");
  await expect(metric(page, "P1")).toHaveText("1");
  await expect(metric(page, "P2")).toHaveText("1");
});

test("STAT-17 the PRs reviewed chart switches metric and the comment metrics list the PRs with most comments", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await expect(page.getByRole("img", { name: "PRs reviewed per day" })).toBeVisible();
  const metricSelect = page.getByRole("combobox", { name: /^Metric/ });
  await metricSelect.selectOption("reviews");
  await expect(page.getByRole("img", { name: "Total reviews per day" })).toBeVisible();
  await metricSelect.selectOption("meanComments");
  await expect(page.getByRole("heading", { name: "PRs With Most Comments" })).toBeVisible();
  const ranking = page.getByRole("table", { name: "Pull requests ranked by comments" });
  await expect(ranking.getByRole("row", { name: /octo\/app #12/ })).toContainText("2");
  await metricSelect.selectOption("pulls");
  await expect(page.getByRole("heading", { name: "Top Repos by Review Count" })).toBeVisible();
});

test("STAT-20 Total PRs metric counts the merged pull requests in the period", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await expect(metric(page, "Total PRs")).toHaveText("2");
});

test("STAT-3 the see all bugs caught button opens the Bugs Caught tab from the repos leaderboard", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics");
  await expect(page.getByRole("heading", { name: "Repos with most bugs" })).toBeVisible();
  await page.getByRole("button", { name: "See all bugs caught" }).click();
  await expect(page.getByRole("tab", { name: "Bugs Caught" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("table", { name: "Findings in the selected period" })).toBeVisible();
});

test("STAT-6 the chosen pull request metric survives a change of period", async ({ page }) => {
  await routeAnalytics(page);
  await page.goto("/?page=analytics");
  const chosen = page.getByRole("combobox", { name: "Metric" });
  await chosen.selectOption("medianComments");
  await page.getByRole("combobox", { name: /^Time period/ }).selectOption("all");
  await expect(chosen).toHaveValue("medianComments");
});
