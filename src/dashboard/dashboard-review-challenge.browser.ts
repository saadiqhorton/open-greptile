import { expect, test } from "@playwright/test";
import { showInbox } from "./browser-helpers";
import type { Page, Route } from "@playwright/test";

// T08 review challenge: hostile URL params, history `limit` edge cases, paging
// past the 26 demo jobs with a mocked history, and back/forward after loading more.

const params = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);
const selectedRow = (page: Page) => page.locator('.inbox-row[data-selected="true"]');

interface MockJob { id: string; [key: string]: unknown }

/** A worker whose history holds `total` completed jobs, capped at 100 like Convex `jobs.history`. */
async function mockHistory(page: Page, total: number, options: { delayMs?: number } = {}) {
  const limits: number[] = [];
  const jobs: MockJob[] = Array.from({ length: total }, (_, index) => ({
    id: `job-${index}`, generation: 1, owner: "acme", repo: index % 2 ? "api" : "web", number: 1000 - index, head: "a".repeat(40),
    installationId: 1, status: "completed", createdAt: Date.now() - (index + 1) * 60_000, updatedAt: Date.now() - index * 60_000,
    attempts: 1, findingCount: index % 3, title: `Change number ${index}`, author: "dev", changedFiles: 2,
  }));
  await page.route("**/api/history*", async (route: Route) => {
    const url = new URL(route.request().url());
    const requested = Number(url.searchParams.get("limit"));
    const limit = Number.isInteger(requested) && requested >= 1 ? Math.min(requested, 100) : 20;
    limits.push(limit);
    if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const window = jobs.slice(0, 100);
    await route.fulfill({ json: { jobs: window.slice(0, limit), hasMore: window.length > limit, worker: { mode: "preview", provider: "ollama", active: true, configured: true, demo: true } } });
  });
  await page.route(/\/api\/reviews\/job-\d+$/, (route) => route.fulfill({ json: { summary: "Mock **summary**", verdict: "clean", confidence: 5, findings: [], outsideDiff: [], filesReviewed: 2 } }));
  await page.route(/\/api\/merge-status|\/api\/repos\/.*\/merge/, (route) => route.fulfill({ status: 404, json: { error: "not_found" } }));
  return limits;
}

test.describe("hostile URL params", () => {
  const cases: Array<[string, string]> = [
    ["unknown tab", "/?review=demo-1&tab=admin"],
    ["upper-case tab", "/?review=demo-1&tab=CHAT"],
    ["prototype-ish tab", "/?review=demo-1&tab=__proto__"],
    ["tab without review", "/?tab=chat"],
    ["unknown page", "/?page=admin"],
    ["page and review", "/?page=settings&review=demo-1&tab=chat"],
    ["empty review", "/?review="],
    ["space in review", "/?review=%20"],
    ["script in review", "/?review=%3Cscript%3Ewindow.__pwned=1%3C/script%3E"],
    ["path traversal", "/?review=../../api/settings"],
    ["encoded slash", "/?review=a%2Fb"],
    ["null byte", "/?review=demo-1%00"],
    ["malformed percent", "/?review=%E0%A4%A"],
    ["overlong review", `/?review=${"a".repeat(101)}`],
    ["unicode review", "/?review=%E6%97%A5%E6%9C%AC"],
    ["repeated review", "/?review=demo-2&review=demo-3"],
    ["unknown review", "/?review=does-not-exist&tab=tour"],
    ["junk params", "/?__proto__=1&constructor=2&foo[]=3&limit=999999"],
    ["hash only", "/#demo-1"],
  ];
  for (const [name, url] of cases) {
    test(`${name}: ${url.slice(0, 50)}`, async ({ page }) => {
      const errors: string[] = [];
      const requested: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("request", (request) => requested.push(new URL(request.url()).pathname));
      await page.goto(url);
      const settings = new URL(page.url()).searchParams.get("page") === "settings";
      if (settings) {
        await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
      } else {
        await expect(page.getByRole("heading", { level: 1 })).toHaveText("Review inbox");
        await expect(selectedRow(page)).toHaveCount(1);
        await expect(page.locator(".pr-title")).toBeVisible();
      }
      // The URL ends up holding only valid state.
      const finalParams = params(page);
      if (finalParams.review) expect(finalParams.review).toMatch(/^[\w-]{1,100}$/);
      if (finalParams.page) expect(finalParams.page).toBe("settings");
      // Garbage ids never reach the review API.
      const reviewCalls = requested.filter((path) => path.startsWith("/api/reviews/"));
      for (const path of reviewCalls) expect(path).toMatch(/^\/api\/reviews\/[\w-]{1,100}(\/(tour|chat|files|live))?$/);
      expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
      expect(errors).toEqual([]);
      // A reload of the normalized URL is stable.
      const normalized = page.url();
      await page.reload();
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      if (!settings) await expect(selectedRow(page)).toHaveCount(1);
      expect(page.url()).toBe(normalized);
    });
  }

  test("an encoded valid id selects that review and the hash is preserved", async ({ page }) => {
    await page.goto("/?review=demo%2D1&tab=tour#section");
    await expect(page.locator(".pr-title")).toHaveText("Preserve query state across navigation");
    await expect(page.getByRole("tab", { name: "Tour" })).toHaveAttribute("aria-selected", "true");
    await page.getByRole("tab", { name: "Chat" }).click();
    await expect.poll(() => new URL(page.url()).hash).toBe("#section");
    expect(params(page)).toEqual({ review: "demo-1", tab: "chat" });
  });

  test("a tab param for a view the review cannot show falls back to PR overview", async ({ page }) => {
    const history = await (await page.request.get("/api/history")).json() as { jobs: Array<{ id: string; status: string }> };
    const queued = history.jobs.find((job) => job.status === "queued")!;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`/?review=${queued.id}&tab=chat`);
    await expect(selectedRow(page)).toContainText("web-console#91");
    await expect(page.getByRole("tab", { name: "PR overview" })).toHaveAttribute("aria-selected", "true");
    // The tab asked for has no content yet, so the overview stays selected; Flowcheck is
    // still reachable because it does not need a stored review.
    await expect(page.getByRole("tab", { name: "Flowcheck" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Findings" })).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Chat" })).toHaveCount(0);
    // Reload keeps it, and selecting a completed review works afterwards.
    await page.reload();
    await expect(selectedRow(page)).toContainText("web-console#91");
    await page.getByRole("button", { name: /northstar\/billing #142/ }).click();
    await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "false");
    expect(errors).toEqual([]);
  });
});

test("history limit edge cases never fail and stay within 1..100", async ({ request }) => {
  const count = async (query: string) => {
    const response = await request.get(`/api/history${query}`);
    expect(response.status(), query).toBe(200);
    const body = await response.json() as { jobs: unknown[]; hasMore: boolean };
    expect(body.hasMore, query).toBe(body.jobs.length < 26);
    return body.jobs.length;
  };
  // Invalid values fall back to one page.
  for (const value of ["0", "-1", "-0", "NaN", "abc", "", " ", "1.5", "2.5", "Infinity", "-Infinity", "null", "undefined", "[]", "%00", "1,2", "%E2%82%AC"]) {
    expect(await count(`?limit=${value}`), value).toBe(20);
  }
  // Valid values, including the cap.
  expect(await count("?limit=1")).toBe(1);
  expect(await count("?limit=25")).toBe(25);
  expect(await count("?limit=26")).toBe(26);
  expect(await count("?limit=100")).toBe(26);
  expect(await count("?limit=101")).toBe(26);
  expect(await count("?limit=1000000000")).toBe(26);
  expect(await count("?limit=1e9")).toBe(26);
  expect(await count("?limit=99999999999999999999999")).toBe(26);
  // First value wins, other params are ignored.
  expect(await count("?limit=3&limit=50")).toBe(3);
  expect(await count("?limit[]=3&foo=bar")).toBe(20);
  expect(await count("")).toBe(20);
});

test("history limit is capped at 100 when the history is longer", async ({ page }) => {
  // The worker's cap is applied before Convex data is sliced; the mock mirrors it, so assert the contract the client relies on.
  const limits = await mockHistory(page, 250);
  await page.goto("/");
  const rows = page.locator(".inbox-row");
  await expect(rows).toHaveCount(20);
  const loadMore = page.getByRole("button", { name: "Load more reviews" });
  for (const expected of [40, 60, 80, 100]) {
    await loadMore.click();
    await expect(rows).toHaveCount(expected);
  }
  // At the Convex window the control goes away rather than asking for a limit the worker would clamp.
  await expect(loadMore).toHaveCount(0);
  await page.waitForTimeout(5500);
  expect(Math.max(...limits)).toBe(100);
  await expect(rows).toHaveCount(100);
});

test("a deep link beyond the first pages loads pages until found", async ({ page }) => {
  const limits = await mockHistory(page, 250);
  await page.goto("/?review=job-95&tab=chat");
  await expect(selectedRow(page)).toContainText("Change number 95");
  await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  expect(params(page)).toEqual({ review: "job-95", tab: "chat" });
  expect([...new Set(limits)]).toEqual([20, 40, 60, 80, 100]);
});

test("a deep link past the 100-job window stops paging and falls back", async ({ page }) => {
  const limits = await mockHistory(page, 250);
  await page.goto("/?review=job-120&tab=tour");
  await expect(page.locator(".inbox-row")).toHaveCount(100);
  await expect(selectedRow(page)).toHaveCount(1);
  await expect.poll(() => params(page).review).not.toBe("job-120");
  expect(params(page).tab).toBeUndefined();
  await page.waitForTimeout(6000);
  // It terminated: no request above the cap, and no endless paging.
  expect(Math.max(...limits)).toBe(100);
  expect(limits.filter((limit) => limit === 100).length).toBeLessThan(6);
});

test("double-clicking Load more loads one page, not two", async ({ page }) => {
  const limits = await mockHistory(page, 250, { delayMs: 600 });
  await page.goto("/");
  const rows = page.locator(".inbox-row");
  await expect(rows).toHaveCount(20);
  await page.getByRole("button", { name: "Load more reviews" }).dblclick();
  await expect(rows).toHaveCount(40);
  await page.waitForTimeout(800);
  await expect(rows).toHaveCount(40);
  expect(limits).not.toContain(60);
});

test("Load more works from the keyboard and moves focus to the first new row", async ({ page }) => {
  await page.goto("/");
  const rows = page.locator(".inbox-row");
  await expect(rows).toHaveCount(20);
  const loadMore = page.getByRole("button", { name: "Load more reviews" });
  await loadMore.focus();
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(26);
  await expect(rows.nth(20).locator(".inbox-row-main")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(rows.nth(20).locator(".inbox-open-github")).toBeFocused();
  // Space activates the row button too.
  const target = rows.nth(21);
  const label = (await target.locator(".inbox-row-top strong, .inbox-pr-number").allInnerTexts()).join("").replace(/\s+/g, "");
  await target.locator(".inbox-row-main").focus();
  await page.keyboard.press("Space");
  await expect(selectedRow(page).locator(".inbox-row-top")).toContainText(label.split("#")[0].split("/")[1]);
  await expect(page.locator(".pr-repository")).toContainText(`#${label.split("#")[1]}`);
});

test("a failed history request while loading more keeps the loaded rows and shows the error", async ({ page }) => {
  await mockHistory(page, 250);
  await page.goto("/");
  await expect(page.locator(".inbox-row")).toHaveCount(20);
  await page.unroute("**/api/history*");
  await page.route("**/api/history*", (route) => route.fulfill({ status: 500, json: { error: "boom" } }));
  await page.getByRole("button", { name: "Load more reviews" }).click();
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(page.locator(".inbox-row")).toHaveCount(20);
});

test("back and forward keep the loaded pages and the matching selection", async ({ page }) => {
  await page.goto("/");
  const rows = page.locator(".inbox-row");
  await expect(rows).toHaveCount(20);
  await page.getByRole("button", { name: "Load more reviews" }).click();
  await expect(rows).toHaveCount(26);
  await rows.nth(25).locator(".inbox-row-main").click();
  await expect.poll(() => params(page).review).toBe("demo-25");
  await expect(page.locator(".pr-title")).toHaveText("Retry ledger sync after a lock timeout");

  await page.goBack();
  await expect(rows).toHaveCount(26);
  await expect.poll(() => params(page).review).not.toBe("demo-25");
  await expect(selectedRow(page)).toHaveCount(1);
  await page.goForward();
  await expect(page.locator(".pr-title")).toHaveText("Retry ledger sync after a lock timeout");
  await expect(selectedRow(page)).toContainText("northstar/billing#60");
  await expect(rows).toHaveCount(26);

  // Back past the app entirely and forward again restores the deep link, even after a reload in between.
  await page.reload();
  await expect(page.locator(".pr-title")).toHaveText("Retry ledger sync after a lock timeout");
  await page.goBack();
  await expect(selectedRow(page)).toHaveCount(1);
  await page.goForward();
  await expect(page.locator(".pr-title")).toHaveText("Retry ledger sync after a lock timeout");
});

test("tab changes survive a trip through settings and back", async ({ page }) => {
  await page.goto("/?review=demo-1&tab=tour");
  await page.getByRole("tab", { name: "Chat" }).click();
  await expect.poll(() => params(page)).toEqual({ review: "demo-1", tab: "chat" });
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await page.goBack();
  await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  expect(params(page)).toEqual({ review: "demo-1", tab: "chat" });
  // Repeated nav clicks do not stack history entries.
  const before = await page.evaluate(() => history.length);
  await page.getByRole("button", { name: "Reviews", exact: true }).click();
  await page.getByRole("button", { name: "Reviews", exact: true }).click();
  expect(await page.evaluate(() => history.length)).toBe(before);
});

test("search after loading more filters every loaded page and keeps the URL sane", async ({ page }) => {
  await page.goto("/");
  const rows = page.locator(".inbox-row");
  await expect(rows).toHaveCount(20);
  await page.getByRole("button", { name: "Load more reviews" }).click();
  await expect(rows).toHaveCount(26);
  const search = page.getByRole("searchbox", { name: "Search reviews" });
  await search.fill("#6");
  // #60-#69 on page two, plus nothing else.
  const count = await rows.count();
  expect(count).toBeGreaterThan(0);
  await expect(selectedRow(page)).toHaveCount(1);
  await expect(page.locator(".inbox-heading p")).toHaveText(`${count} of 26 reviews`);
  const selected = params(page).review;
  expect(selected).toMatch(/^demo-\d+$/);
  // Clearing the search keeps the selection (the URL is the source of truth) and the loaded rows.
  await search.fill("");
  await expect(rows).toHaveCount(26);
  expect(params(page).review).toBe(selected);
  // A search that matches nothing shows the empty state and leaves the URL valid.
  await search.fill("no-such-repo-xyz");
  await expect(page.getByText("No matching pull requests")).toBeVisible();
  await expect(page.locator(".inbox-load-more")).toHaveCount(0);
});

test("load more when the search matches no new rows keeps focus usable and does not steal it later", async ({ page }) => {
  const limits = await mockHistory(page, 250);
  await page.goto("/");
  const rows = page.locator(".inbox-row");
  await expect(rows).toHaveCount(20);
  const search = page.getByRole("searchbox", { name: "Search reviews" });
  // "#99x" matches jobs 1-10 only; the next page (#980 and below) adds no match.
  await search.fill("#99");
  await expect(rows).toHaveCount(10);
  const loadMore = page.getByRole("button", { name: "Load more reviews" });
  await loadMore.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => limits.includes(40)).toBe(true);
  await expect(loadMore).toBeEnabled();
  await expect(rows).toHaveCount(10);
  // Focus stays on the control the user used (or another control), not on <body>.
  expect.soft(await page.evaluate(() => document.activeElement?.tagName), "focus fell to <body> after Load more with no new matching rows").not.toBe("BODY");
  // Clearing the search afterwards must not make focus jump into the list.
  await search.fill("");
  await expect(rows).toHaveCount(40);
  expect(await page.evaluate(() => document.activeElement?.classList.contains("inbox-row-main"))).toBe(false);
});

test("polling with a changed history does not drop the selected review or the loaded pages", async ({ page }) => {
  const limits = await mockHistory(page, 60);
  await page.goto("/?review=job-45");
  await expect(selectedRow(page)).toContainText("Change number 45");
  await page.waitForTimeout(5500);
  await expect(selectedRow(page)).toContainText("Change number 45");
  expect(limits.at(-1)).toBe(60);
});

for (const width of [375, 900, 1440]) {
  test(`at ${width}px the inbox, Load more and a hostile-width tour do not overflow the page`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.route("**/api/reviews/demo-1/tour", (route) => route.fulfill({ json: { tour: [
      "# A heading that is long enough to wrap on a very narrow phone screen without breaking",
      `https://example.com/${"very-long-path-segment/".repeat(20)}`,
      "```ts\n" + "const reallyLongIdentifier = someFunction(argumentNumberOne, argumentNumberTwo, argumentNumberThree, argumentNumberFour);\n".repeat(3) + "```",
      "| a | b | c | d | e | f | g | h |\n| - | - | - | - | - | - | - | - |\n" + "| 1111111111 | 2222222222 | 3333333333 | 4444444444 | 5555555555 | 6666666666 | 7777777777 | 8888888888 |\n".repeat(2),
      "`" + "inline-code-without-break-".repeat(12) + "`",
    ].join("\n\n") } }));
    await page.goto("/?review=demo-1&tab=tour");
    await page.getByRole("button", { name: "Generate code tour" }).click();
    await expect(page.locator(".tour-content h1")).toBeVisible();
    const overflow = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth - window.innerWidth, pane: (() => { const pane = document.querySelector(".review-pane")!; return pane.scrollWidth - pane.clientWidth; })() }));
    expect(overflow.doc, "document horizontal overflow").toBeLessThanOrEqual(0);
    expect(overflow.pane, "review pane horizontal overflow").toBeLessThanOrEqual(0);
    await page.screenshot({ path: `${process.env.CHALLENGE_SHOTS ?? "test-results"}/tour-${width}.png` });
    await page.goto("/");
    await showInbox(page);
    await page.getByRole("button", { name: "Load more reviews" }).scrollIntoViewIfNeeded();
    const button = page.getByRole("button", { name: "Load more reviews" });
    await expect(button).toBeVisible();
    const box = (await button.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(30);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  });
}
