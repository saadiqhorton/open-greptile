import { expect, test } from "@playwright/test";
import { showInbox } from "./browser-helpers";

test("reviews, editor prompts, publishing, and reruns from the demo", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Pull requests" })).toBeVisible();
  // The demo has 26 jobs; the first inbox page holds 20.
  await expect(page.locator(".inbox-row")).toHaveCount(20);
  await page.getByRole("button", { name: /northstar\/billing #142/ }).click();
  await expect(page.getByRole("heading", { name: "Readiness" })).toBeVisible();
  await expect(page.locator(".pr-title")).toHaveText("Make payment reconciliation idempotent");
  await expect(page.getByText("Payment contract")).toBeVisible();
  await page.screenshot({ path: "/tmp/open-greptile-quality-inbox.png", fullPage: true });

  await page.getByRole("searchbox", { name: "Search reviews" }).fill("#142");
  await expect(page.locator(".inbox-row")).toHaveCount(1);
  await page.getByRole("button", { name: /northstar\/billing #142/ }).click();
  await expect(page.getByText("A retried order can be charged twice")).toBeVisible();

  await page.getByRole("tab", { name: "Tour" }).click();
  await page.getByRole("button", { name: "Generate code tour" }).click();
  await expect(page.locator(".tour-content")).toContainText("src/orders/reconcile.ts");
  await expect(page.getByText("Demo fixture").last()).toBeVisible();

  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("button", { name: "What should I fix first?" }).click();
  await expect(page.getByText("A retried order can be charged twice").last()).toBeVisible();
  await expect(page.getByText("demo fixture").last()).toBeVisible();
  await page.getByRole("tab", { name: /Findings/ }).click();

  await page.getByRole("button", { name: "Copy all fix prompts" }).click();
  await expect(page.getByText("Fix prompts copied.")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText()))
    .toContain("A retried order can be charged twice");

  await page.getByRole("button", { name: "Publish review" }).click();
  await expect(page.getByRole("status")).toHaveText("Review published.");
  await expect(page.getByRole("link", { name: "Open PR" }))
    .toHaveAttribute("href", "https://github.com/northstar/billing/pull/142#pullrequestreview-5000");

  await page.getByRole("button", { name: "Rerun review" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Review queued." })).toBeVisible();
  await expect(page.locator(".inbox-row").first()).toContainText("Queued");
  await expect(page.getByRole("link", { name: "Open PR" }))
    .toHaveAttribute("href", "https://github.com/northstar/billing/pull/142");
  await expect(page.getByText("A retried order can be charged twice")).toHaveCount(0);
});

test("repository settings and worker-local notes persist", async ({ page }) => {
  await page.route("**/api/knowledge?*", async (route) => {
    const response = await route.fetch();
    const notes = await response.json();
    await route.fulfill({ response, json: { ...notes, overview: "Billing jobs reconcile transactions." } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();

  const repository = page.locator(".repository-section")
    .filter({ has: page.getByRole("heading", { name: "northstar/billing" }) });
  const publication = repository.getByLabel("Publication mode");
  await expect(publication.locator('option[value=""]')).toHaveText("Worker default · Preview");
  await expect(publication).toHaveAccessibleDescription("Findings wait for you to publish them to GitHub.");
  await repository.getByLabel("Model provider").selectOption("openai");
  await publication.selectOption("automatic");
  await expect(publication).toHaveAccessibleDescription("After saving, eligible findings are posted to GitHub automatically.");
  await repository.getByRole("button", { name: "Save settings" }).click();
  await expect(repository.getByText("Settings saved.")).toBeVisible();
  await expect(publication).toHaveAccessibleDescription("Eligible findings are posted to GitHub automatically.");

  await page.reload();
  // The URL (?page=settings) restores the settings page on reload.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await expect(repository.getByLabel("Model provider")).toHaveValue("openai");
  await expect(repository.getByLabel("Publication mode")).toHaveValue("automatic");

  await repository.getByLabel("Model provider").selectOption("");
  await repository.getByLabel("Publication mode").selectOption("");
  await repository.getByRole("button", { name: "Save settings" }).click();
  await expect(repository.getByText("Settings saved.")).toBeVisible();
  await page.reload();
  // The URL (?page=settings) restores the settings page on reload.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await expect(repository.getByLabel("Model provider")).toHaveValue("");
  await expect(repository.getByLabel("Publication mode")).toHaveValue("");

  await repository.getByRole("button", { name: "Edit knowledge base" }).click();
  await repository.getByText("Generated repository overview").click();
  await expect(repository.getByText("Billing jobs reconcile transactions.")).toBeVisible();
  await repository.getByLabel("Repository context (Markdown)").fill("# Test notes");
  await repository.getByRole("button", { name: "Save context" }).click();
  await expect(repository.getByText("Knowledge base saved.")).toBeVisible();
  await repository.getByRole("button", { name: "Close knowledge base" }).click();
  await repository.getByRole("button", { name: "Edit knowledge base" }).click();
  await expect(repository.getByLabel("Repository context (Markdown)")).toHaveValue("# Test notes");
});

test("Flowcheck is set up per repository and its sandbox is visible in settings", async ({ page }) => {
  let sandboxState = "missing";
  await page.route("**/api/flowcheck/sandbox", (route) => route.fulfill({
    json: { docker: { available: true, version: "29.1.0" }, image: { name: "open-greptile-flowcheck:local", state: sandboxState } },
  }));
  await page.route("**/api/flowcheck/sandbox/build", (route) => {
    sandboxState = "building";
    return route.fulfill({ status: 202, json: { state: "building" } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings" }).click();

  const sandbox = page.locator(".flowcheck-sandbox");
  await expect(sandbox.getByRole("heading", { name: "Flowcheck sandbox" })).toBeVisible();
  await expect(sandbox).toContainText("Available · 29.1.0");
  await expect(sandbox).toContainText("Not built yet");
  await sandbox.getByRole("button", { name: "Build image now" }).click();
  await expect(sandbox).toContainText("Building…");
  await expect(sandbox.getByRole("button", { name: "Build image now" })).toHaveCount(0);

  const repository = page.locator(".repository-section")
    .filter({ has: page.getByRole("heading", { name: "northstar/billing" }) });
  const enabled = repository.getByLabel("Run Flowcheck on pull requests");
  await expect(enabled).toBeChecked();
  await repository.getByLabel("Start command").fill("npm run dev");
  await repository.getByLabel("Ready URL").fill("http://127.0.0.1:3000");
  await repository.getByLabel("Install command").fill("npm ci");
  await repository.getByLabel("Network").selectOption("allowlist");
  await repository.getByLabel("Allowed domains", { exact: true }).fill("registry.npmjs.org, api.stripe.com");
  await repository.getByRole("button", { name: "Save settings" }).click();
  await expect(repository.getByText("Settings saved.")).toBeVisible();

  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await expect(repository.getByLabel("Start command")).toHaveValue("npm run dev");
  await expect(repository.getByLabel("Ready URL")).toHaveValue("http://127.0.0.1:3000");
  await expect(repository.getByLabel("Install command")).toHaveValue("npm ci");
  await expect(repository.getByLabel("Network")).toHaveValue("allowlist");
  await expect(repository.getByLabel("Allowed domains", { exact: true })).toHaveValue("registry.npmjs.org, api.stripe.com");

  await enabled.uncheck();
  await expect(repository.getByLabel("Start command")).toBeDisabled();
  await repository.getByRole("button", { name: "Save settings" }).click();
  await expect(repository.getByText("Settings saved.")).toBeVisible();
  await page.reload();
  await expect(repository.getByLabel("Run Flowcheck on pull requests")).not.toBeChecked();

  await repository.getByLabel("Run Flowcheck on pull requests").check();
  for (const label of ["Start command", "Ready URL", "Install command"]) await repository.getByLabel(label).fill("");
  await repository.getByLabel("Network").selectOption("");
  await repository.getByRole("button", { name: "Save settings" }).click();
  await expect(repository.getByText("Settings saved.")).toBeVisible();
  await page.reload();
  await expect(repository.getByLabel("Run Flowcheck on pull requests")).toBeChecked();
  await expect(repository.getByLabel("Start command")).toHaveValue("");
  await expect(repository.getByLabel("Network")).toHaveValue("");
});

test("renders review details without document overflow on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await showInbox(page);
  await expect(page.getByRole("heading", { name: "Pull requests" })).toBeVisible();
  await page.getByRole("button", { name: /northstar\/web-console #88/ }).click();
  await expect(page.locator(".pr-title")).toHaveText("Preserve query state across navigation");
  const { layout, viewport } = await page.evaluate(() => ({
    layout: document.documentElement.scrollWidth,
    viewport: window.innerWidth,
  }));
  expect(layout).toBe(viewport);
});

test("filters merged pull requests without replacing the review outcome", async ({ page }) => {
  await page.route("**/api/history*", async (route) => {
    const response = await route.fetch();
    const history = await response.json();
    await route.fulfill({
      response,
      json: {
        ...history,
        jobs: history.jobs.map((job: { id: string; status?: string; findingCount?: number; reviewId?: number }) => ({
          ...job,
          ...(job.id === "demo-0" ? { status: "completed", findingCount: 3, reviewId: undefined } : {}),
          pullState: job.id === "demo-0" ? "merged" : job.id === "demo-1" ? "closed" : "open",
        })),
      },
    });
  });

  await page.goto("/");
  const open = page.getByRole("button", { name: /^Open/ });
  const closed = page.getByRole("button", { name: /^Closed/ });
  await expect(open).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: /northstar\/billing #142/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /northstar\/web-console #91/ })).toBeVisible();

  await closed.click();
  await expect(closed).toHaveAttribute("aria-pressed", "true");
  await expect(open).toHaveAttribute("aria-pressed", "false");
  const mergedRow = page.locator(".inbox-row").filter({ hasText: "#142" });
  await expect(mergedRow).toContainText("Merged");
  await expect(mergedRow).toContainText("3 findings");
  await mergedRow.getByRole("button").click();
  await expect(page.getByRole("button", { name: "Rerun review" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Publish review" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /northstar\/web-console #91/ })).toHaveCount(0);
  await expect(page.locator(".inbox-row").filter({ hasText: "#88" })).toContainText("Closed");
});

test("deep links open merged reviews from the Closed inbox", async ({ page }) => {
  await page.route("**/api/history*", async (route) => {
    const response = await route.fetch();
    const history = await response.json();
    await route.fulfill({
      response,
      json: {
        ...history,
        jobs: history.jobs.map((job: { id: string }) => ({
          ...job,
          pullState: job.id === "demo-0" ? "merged" : "open",
        })),
      },
    });
  });

  await page.goto("/?review=demo-0");
  await expect(page.getByRole("button", { name: /^Closed/ })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".pr-title")).toHaveText("Make payment reconciliation idempotent");
  await expect(page.getByRole("button", { name: "Rerun review" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Publish review" })).toHaveCount(0);
});

test("shows live merge checks, prior findings, and safe GitHub links", async ({ page }) => {
  await page.route("**/api/reviews/demo-1", async (route) => {
    const response = await route.fetch();
    const review = await response.json();
    await route.fulfill({
      response,
      json: {
        ...review,
        unresolved: [{ path: "src/checkout.ts", title: "An unresolved edge case", url: "https://github.com/northstar/web-console/pull/88#discussion_r42" }],
        checks: [
          { name: "Unit tests", status: "completed", conclusion: "success", url: "https://github.com/northstar/web-console/actions/runs/42" },
          { name: "External check", status: "in_progress", conclusion: null, url: "https://example.invalid/check" },
        ],
        diagram: "graph LR; A --> B",
        draftTests: "assert.equal(result, expected)",
      },
    });
  });
  await page.route("**/api/merge-status/demo-1", async (route) => {
    await route.fulfill({ json: {
      state: "open", draft: false, mergeable: true, mergeState: "clean", baseBranch: "main", headBranch: "feature/demo",
      headSha: "f".repeat(40), additions: 10, deletions: 3, changedFiles: 2,
      checks: [
        { name: "Unit tests", status: "completed", conclusion: "success", url: "https://github.com/northstar/web-console/actions/runs/42" },
        { name: "External check", status: "in_progress", conclusion: null, url: "https://example.invalid/check" },
      ], checkedAt: Date.now(),
    } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: /northstar\/web-console #88/ }).click();
  await expect(page.getByRole("heading", { name: "Unresolved from earlier reviews" })).toBeVisible();
  await expect(page.getByRole("link", { name: "An unresolved edge case" }))
    .toHaveAttribute("href", "https://github.com/northstar/web-console/pull/88#discussion_r42");
  await expect(page.getByRole("link", { name: "Unit tests" })).toBeVisible();
  await expect(page.getByRole("link", { name: "External check" })).toHaveCount(0);
  await expect(page.getByText("External check")).toBeVisible();
  await page.getByText("Diagram source").click();
  await expect(page.getByText("graph LR; A --> B")).toBeVisible();
  await page.getByText("Draft tests").click();
  await expect(page.getByText("assert.equal(result, expected)")).toBeVisible();
});

test("rejects requests from another host or origin", async ({ request, baseURL }) => {
  const wrongHost = await request.get("/api/history", { headers: { Host: "unauthorized.invalid" } });
  expect(wrongHost.status()).toBe(403);
  expect(await wrongHost.json()).toEqual({ error: "invalid_host" });

  const wrongOrigin = await request.post("/api/rerun", {
    headers: { Origin: "https://unauthorized.invalid" },
    data: { id: "demo-4" },
  });
  expect(wrongOrigin.status()).toBe(403);
  expect(await wrongOrigin.json()).toEqual({ error: "invalid_origin" });

  const malformed = await request.post("/api/rerun", {
    headers: { Origin: new URL(baseURL!).origin },
    data: { id: 42 },
  });
  expect(malformed.status()).toBe(400);
  expect(await malformed.json()).toEqual({ error: "invalid_request" });
});
