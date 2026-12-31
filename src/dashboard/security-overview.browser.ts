import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { SecurityOverview } from "../worker/analytics-types.ts";

// The Security Overview page: the sidebar opens it, `/api/security` is answered from a fixture, and a finding opens its detail panel.

const day = (date: string, P0 = 0, P1 = 0, P2 = 0) => ({ date, P0, P1, P2 });

const fixture: SecurityOverview = {
  generatedAt: "2026-12-30T12:00:00.000Z",
  severities: [
    { severity: "P0", findings: 1, pullRequests: 1 },
    { severity: "P1", findings: 1, pullRequests: 1 },
    { severity: "P2", findings: 0, pullRequests: 0 },
  ],
  findingCount: 2,
  pullRequestCount: 2,
  repositories: [
    { repository: "octo/app", findings: 1 },
    { repository: "octo/api", findings: 1 },
  ],
  pullRequests: [
    { repository: "octo/app", number: 12, pullRequest: "https://github.com/octo/app/pull/12", title: "Log the login flow", findings: 1, worst: "P0" },
    { repository: "octo/api", number: 7, pullRequest: "https://github.com/octo/api/pull/7", title: "Add the search route", findings: 1, worst: "P1" },
  ],
  newByDay: [
    day("2026-12-17"), day("2026-12-18"), day("2026-12-19"), day("2026-12-20"), day("2026-12-21"), day("2026-12-22"), day("2026-12-23"),
    day("2026-12-24"), day("2026-12-25"), day("2026-12-26"), day("2026-12-27"), day("2026-12-28"), day("2026-12-29"),
    day("2026-12-30", 1, 0, 0),
  ],
  findings: [
    {
      id: "review-auth:0", repository: "octo/app", number: 12, pullRequest: "https://github.com/octo/app/pull/12", pullRequestTitle: "Log the login flow",
      path: "src/auth.ts", line: 40, severity: "P0", title: "Token leaks into logs",
      body: "The login path writes the bearer token to the request log before it is redacted.", category: "security", author: "ada",
      firstSeenAt: "2026-12-30T10:00:00.000Z", reviewId: "review-auth",
    },
    {
      id: "review-search:1", repository: "octo/api", number: 7, pullRequest: "https://github.com/octo/api/pull/7", pullRequestTitle: "Add the search route",
      path: "src/routes.ts", line: 3, severity: "P1", title: "Query string is concatenated into SQL",
      body: "The search term is joined into the SQL text instead of being bound as a parameter.", category: "security", author: "lin",
      firstSeenAt: "2026-12-28T09:00:00.000Z", reviewId: "review-search",
    },
  ],
};

async function routeSecurity(page: Page) {
  await page.route("**/api/security", (route) => route.fulfill({ json: fixture }));
}

test("the Security Overview opens from the sidebar and summarises open findings by severity", async ({ page }) => {
  await routeSecurity(page);
  await page.goto("/");
  await page.locator("#dashboard-sidebar").getByRole("button", { name: "Security", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Security Overview");
  await expect(page.locator(".analytics-metric", { hasText: "Open security findings" }).locator("dd")).toHaveText("2");
  await expect(page.locator(".analytics-metric", { hasText: "Affected pull requests" }).locator("dd")).toHaveText("2");

  const bySeverity = page.getByRole("region", { name: "Open findings by severity" });
  await expect(bySeverity.getByRole("row", { name: /P0/ })).toContainText("1");

  const newFindings = page.getByRole("region", { name: "New findings, last 14 days" });
  await expect(newFindings.getByRole("row")).toHaveCount(15);
  await expect(newFindings.getByRole("row", { name: /30 Dec/ })).toContainText("1");

  await expect(page.getByRole("region", { name: "Affected pull requests" }).getByRole("link", { name: /octo\/app #12/ })).toBeVisible();
});

test("selecting a finding explains why it was flagged and opens its review in the dashboard", async ({ page }) => {
  await routeSecurity(page);
  await page.goto("/?page=security");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Security Overview");

  const list = page.getByRole("list", { name: "Open security findings" });
  await list.getByRole("button", { name: /Query string is concatenated into SQL/ }).click();
  const detail = page.getByRole("article", { name: "Finding detail" });
  await expect(detail.getByRole("heading", { level: 3 })).toHaveText("Query string is concatenated into SQL");
  await expect(detail.getByRole("region", { name: "Why it was flagged" })).toContainText("bound as a parameter");

  await detail.getByRole("link", { name: "Open pull request review" }).click();
  await expect(page).toHaveURL(/review=review-search/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Review inbox");
});
