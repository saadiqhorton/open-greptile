import { expect, test } from "@playwright/test";
import type { Page, Route } from "@playwright/test";

// T10: capped model output, the 100-review inbox window, and Markdown tables that
// keep their own styling instead of inheriting the legacy app table rules.
// Oversized payloads are deliberately larger than the caps in `markdown.ts` and
// `MermaidDiagram.tsx`; the demo fixtures are small, so the routes are mocked.

const prTitle = "Preserve query state across navigation";

/** Serves the web-console #88 review (demo-1) with one field replaced. */
async function openReview(page: Page, patch: (review: Record<string, unknown>) => Record<string, unknown>) {
  await page.route("**/api/reviews/demo-1", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: patch(await response.json() as Record<string, unknown>) });
  });
  await page.goto("/?review=demo-1");
  await expect(page.locator(".pr-title")).toHaveText(prTitle);
}

async function openTour(page: Page, tour: string) {
  await page.route("**/api/reviews/demo-1/tour", (route) => route.fulfill({ json: { tour } }));
  await page.goto("/?review=demo-1&tab=tour");
  await expect(page.locator(".pr-title")).toHaveText(prTitle);
  await page.getByRole("button", { name: "Generate code tour" }).click();
  await expect(page.getByRole("button", { name: "Regenerate tour" })).toBeEnabled();
  return page.locator(".tour-content");
}

/** Resolves "frozen" when the page cannot answer within `ms`. */
function responsiveness(page: Page, ms: number) {
  return Promise.race([
    page.evaluate(() => 1 + 1),
    new Promise<string>((resolve) => setTimeout(() => resolve("frozen"), ms)),
  ]);
}

interface MockJob { id: string; [key: string]: unknown }

/** A worker whose history holds `total` jobs, capped at 100 like Convex `jobs.history`. */
async function mockHistory(page: Page, total: number) {
  const jobs: MockJob[] = Array.from({ length: total }, (_, index) => ({
    id: `job-${index}`, generation: 1, owner: "acme", repo: index % 2 ? "api" : "web", number: 1000 - index, head: "a".repeat(40),
    installationId: 1, status: "completed", createdAt: Date.now() - (index + 1) * 60_000, updatedAt: Date.now() - index * 60_000,
    attempts: 1, findingCount: index % 3, title: `Change number ${index}`, author: "dev", changedFiles: 2,
  }));
  await page.route("**/api/history*", async (route: Route) => {
    const requested = Number(new URL(route.request().url()).searchParams.get("limit"));
    const limit = Number.isInteger(requested) && requested >= 1 ? Math.min(requested, 100) : 20;
    const window = jobs.slice(0, 100);
    await route.fulfill({ json: { jobs: window.slice(0, limit), hasMore: window.length > limit, worker: { mode: "preview", provider: "ollama", active: true, configured: true, demo: true } } });
  });
  await page.route(/\/api\/reviews\/job-\d+$/, (route) => route.fulfill({ json: { summary: "Mock **summary**", verdict: "clean", confidence: 5, findings: [], outsideDiff: [], filesReviewed: 2 } }));
  await page.route(/\/api\/merge-status|\/api\/repos\/.*\/merge/, (route) => route.fulfill({ status: 404, json: { error: "not_found" } }));
}

test("Markdown over the size cap is shown as source, not formatted", async ({ page }) => {
  test.setTimeout(120_000);
  // 50k `<b>` tags is the case from the T07 review: about 8.6 s of main-thread time, 45 s on a slow machine.
  const enormous = "<b>bold</b>".repeat(50_000);
  await openReview(page, (review) => ({ ...review, summary: enormous }));

  const summary = page.locator(".review-summary");
  const note = summary.locator(".markdown-capped-note");
  await expect(note).toContainText("too large to format");
  await expect(note).toContainText(String(enormous.length));
  // Nothing was parsed into elements: the markup stays literal text, so the page is still small and responsive.
  expect(await summary.locator("b").count()).toBe(0);
  expect(await summary.locator("*").count()).toBeLessThan(12);
  expect(await responsiveness(page, 5_000)).toBe(2);

  const source = summary.locator("pre.markdown-capped-source");
  await expect(source).toContainText("<b>bold</b>");
  const preview = (await source.textContent())!;
  expect(preview.length, "preview is truncated").toBeLessThan(enormous.length);
  expect(preview.endsWith("…")).toBe(true);

  // "Show all" reveals the rest of the raw text, and still nothing is formatted.
  await summary.getByRole("button", { name: `Show all ${enormous.length} characters` }).click();
  await expect.poll(async () => (await source.textContent())!.length).toBe(enormous.length);
  expect(await summary.locator("b").count()).toBe(0);
  expect(await responsiveness(page, 5_000)).toBe(2);
  await summary.getByRole("button", { name: "Show less" }).click();
  await expect.poll(async () => (await source.textContent())!.length).toBeLessThan(enormous.length);
});

test("Markdown under the cap still renders formatted, including in the tour and chat", async ({ page }) => {
  // 12,000 characters: long for a review summary, but well inside the cap.
  const long = "A **bold** line of prose with `code` in it.\n\n".repeat(250);
  await openReview(page, (review) => ({ ...review, summary: long }));
  const summary = page.locator(".review-summary");
  await expect(summary.locator("strong").first()).toHaveText("bold");
  await expect(summary.locator(".markdown-capped-note")).toHaveCount(0);
  expect(await summary.locator("strong").count()).toBeGreaterThan(200);

  const tour = await openTour(page, long);
  await expect(tour.locator("strong").first()).toHaveText("bold");
  expect(await tour.locator("strong").count()).toBeGreaterThan(200);
  await expect(tour.locator(".markdown-capped-note")).toHaveCount(0);
});

test("a tour over the cap falls back to source too", async ({ page }) => {
  const enormous = `## Files\n\n${"- `src/a-long-path.ts` changed in a way worth explaining.\n".repeat(1_500)}`;
  expect(enormous.length).toBeGreaterThan(20_000);
  const tour = await openTour(page, enormous);
  await expect(tour.locator(".markdown-capped-note")).toContainText("too large to format");
  expect(await tour.locator("li").count()).toBe(0);
  await expect(tour.locator("pre.markdown-capped-source")).toContainText("src/a-long-path.ts");
  expect(await responsiveness(page, 5_000)).toBe(2);
});

test("a diagram over the cap falls back to source without loading Mermaid", async ({ page }) => {
  const huge = "flowchart LR\n" + Array.from({ length: 6_000 }, (_, index) => `  N${index} --> N${index + 1}`).join("\n");
  const mermaidChunks: string[] = [];
  page.on("request", (request) => {
    if (/mermaid/i.test(new URL(request.url()).pathname)) mermaidChunks.push(request.url());
  });
  await openReview(page, (review) => ({ ...review, diagram: huge }));
  const figure = page.locator(".review-diagram figure.diagram");
  await expect(figure).toHaveAttribute("data-state", "oversized");
  await expect(figure.locator(".diagram-note")).toContainText("too large to draw");
  const preview = figure.locator("pre.code-block").first();
  await expect(preview).toContainText("flowchart LR");
  expect((await preview.textContent())!.length, "the page only holds a preview of the source").toBeLessThan(5_000);
  await expect(figure.locator("img")).toHaveCount(0);
  // The whole source stays one click away.
  await expect(figure.locator("details pre")).toHaveText(huge);
  expect(await responsiveness(page, 5_000)).toBe(2);
  expect(await page.locator("#root [style]").count()).toBe(0);
  expect(mermaidChunks).toEqual([]);
});

test("a small diagram still renders as an image", async ({ page }) => {
  await openReview(page, (review) => ({ ...review }));
  const figure = page.locator(".review-diagram figure.diagram");
  await expect(figure).toHaveAttribute("data-state", "ready", { timeout: 20_000 });
  await expect(figure.locator(".diagram-note")).toHaveCount(0);
  await expect(figure.locator("img.diagram-image")).toHaveAttribute("src", /^data:image\/svg\+xml/);
});

test("the inbox says it stops at the 100-review window", async ({ page }) => {
  await mockHistory(page, 250);
  await page.goto("/");
  const rows = page.locator(".inbox-row");
  const note = page.locator(".inbox-window-note");
  const loadMore = page.getByRole("button", { name: "Load more reviews" });
  await expect(rows).toHaveCount(20);
  // While more is one click away, nothing claims the list is complete.
  await expect(note).toHaveCount(0);
  await loadMore.click();
  await expect(rows).toHaveCount(40);
  await expect(note).toHaveCount(0);
  for (const count of [60, 80, 100]) {
    await loadMore.click();
    await expect(rows).toHaveCount(count);
  }
  // At the window the control is gone, and the note explains why.
  await expect(loadMore).toHaveCount(0);
  await expect(note).toContainText("Only the newest 100 reviews are shown");
  await expect(note).toContainText("older reviews are not listed here");
  // Searching or filtering the loaded window keeps the explanation.
  await page.getByRole("searchbox", { name: "Search reviews" }).fill("#99");
  await expect(note).toBeVisible();
  await page.getByRole("searchbox", { name: "Search reviews" }).fill("");
});

test("the window note stays hidden while the whole history fits", async ({ page }) => {
  // The demo history holds 26 jobs, so one more page is everything there is.
  await page.goto("/");
  await page.getByRole("button", { name: "Load more reviews" }).click();
  await expect(page.locator(".inbox-row")).toHaveCount(26);
  await expect(page.getByRole("button", { name: "Load more reviews" })).toHaveCount(0);
  await expect(page.locator(".inbox-window-note")).toHaveCount(0);
});

test("rendered Markdown tables keep their own styling, not the legacy table rules", async ({ page }) => {
  const tour = await openTour(page, [
    "| Finding | Severity |",
    "| --- | --- |",
    "| A retried order can be charged twice | high |",
  ].join("\n"));
  const header = tour.locator("table thead th").first();
  await expect(header).toHaveText("Finding");
  const style = await header.evaluate((node) => {
    const computed = getComputedStyle(node);
    return { textTransform: computed.textTransform, whiteSpace: computed.whiteSpace, fontSize: computed.fontSize, letterSpacing: computed.letterSpacing, background: computed.backgroundColor, padding: computed.padding };
  });
  // The legacy `thead th` rule made headers 9 px, uppercase, letter-spaced, on #f8faf7.
  expect(style.textTransform).toBe("none");
  expect(style.whiteSpace).toBe("normal");
  expect(style.fontSize).toBe("12px");
  expect(style.letterSpacing).toBe("normal");
  expect(style.background).toBe("rgba(0, 0, 0, 0)");
  // The `.markdown th` padding survives (the legacy rule used 9px 10px).
  expect(style.padding).toBe("5px 8px");
  // The header text itself is untouched, not uppercased by CSS.
  expect(await header.textContent()).toBe("Finding");
  // At the 720 px breakpoint the legacy `table { min-width: 530px }` rule must not return either.
  await page.setViewportSize({ width: 375, height: 900 });
  const narrow = await header.evaluate((node) => {
    const computed = getComputedStyle(node);
    return { textTransform: computed.textTransform, padding: computed.padding, tableWidth: getComputedStyle(node.closest("table")!).minWidth };
  });
  expect(narrow.textTransform).toBe("none");
  expect(narrow.padding).toBe("5px 8px");
  expect(narrow.tableWidth).toBe("0px");
  const overflow = await page.evaluate(() => { const pane = document.querySelector(".review-pane")!; return pane.scrollWidth - pane.clientWidth; });
  expect(overflow, "review pane horizontal overflow").toBeLessThanOrEqual(0);
});
