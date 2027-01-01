import { expect, test } from "@playwright/test";
import { SANDBOX_IMAGE } from "../flowcheck/sandbox/image";
import type { EnvironmentConfig, RunSettingsOverrides } from "../flowcheck/types";
import { showInbox } from "./browser-helpers";
import { openSettingsSection, selectSettingsScope } from "./settings-nav";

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
  await openSettingsSection(page, "Model and publishing");
  await expect(page.getByRole("tab", { name: "northstar/billing" })).toBeVisible();
  await selectSettingsScope(page, "northstar/billing");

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
  // The URL (?page=settings) restores the settings page on reload; the scope is picked again.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await openSettingsSection(page, "Model and publishing");
  await expect(page.getByRole("tab", { name: "northstar/billing" })).toBeVisible();
  await selectSettingsScope(page, "northstar/billing");
  await expect(repository.getByLabel("Model provider")).toHaveValue("openai");
  await expect(repository.getByLabel("Publication mode")).toHaveValue("automatic");

  await repository.getByLabel("Model provider").selectOption("");
  await repository.getByLabel("Publication mode").selectOption("");
  await repository.getByRole("button", { name: "Save settings" }).click();
  await expect(repository.getByText("Settings saved.")).toBeVisible();
  await page.reload();
  // The URL (?page=settings) restores the settings page on reload; the scope is picked again.
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Settings");
  await openSettingsSection(page, "Model and publishing");
  await expect(page.getByRole("tab", { name: "northstar/billing" })).toBeVisible();
  await selectSettingsScope(page, "northstar/billing");
  await expect(repository.getByLabel("Model provider")).toHaveValue("");
  await expect(repository.getByLabel("Publication mode")).toHaveValue("");

  await openSettingsSection(page, "Rules and context");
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

test("Flowcheck is configured per repository and its sandbox is visible in environments", async ({ page, request, baseURL }) => {
  // Sandbox status and its build are the only external calls here; they stay mocked so no real Docker runs.
  let sandboxState: "missing" | "building" = "missing";
  await page.route("**/api/flowcheck/sandbox", (route) => route.fulfill({
    json: { docker: { available: true, version: "29.1.0" }, image: { name: SANDBOX_IMAGE, state: sandboxState } },
  }));
  await page.route("**/api/flowcheck/sandbox/build", (route) => {
    sandboxState = "building";
    return route.fulfill({ status: 202, json: { state: "building" } });
  });

  // Everything the journey writes goes through the real admin API, so it captures the saved baseline first.
  const origin = new URL(baseURL!).origin;
  const repo = "northstar/billing";
  const other = "northstar/web-console";
  const settingsOf = async (scope: string): Promise<RunSettingsOverrides> =>
    ((await (await request.get(`/api/flowcheck/settings?scope=${encodeURIComponent(scope)}`)).json()) as { overrides: RunSettingsOverrides }).overrides;
  const saveScope = async (scope: string, overrides: RunSettingsOverrides) => {
    const saved = await request.put("/api/flowcheck/settings", { headers: { Origin: origin }, data: { scope, overrides } });
    expect(saved.ok()).toBe(true);
  };
  type EnvironmentReply = { configured: boolean; config: EnvironmentConfig };
  const environmentOf = async (): Promise<EnvironmentReply> =>
    (await (await request.get(`/api/flowcheck/environment?owner=northstar&repo=billing`)).json()) as EnvironmentReply;

  const organizationBefore = await settingsOf("*");
  const repositoryBefore = await settingsOf(repo);
  const environmentBefore = await environmentOf();
  // A unique value per run keeps every save a real change, whatever the demo database already holds.
  const suffix = Date.now().toString(36);
  const setupScript = `npm ci && npm run build # ${suffix}`;
  const instructions = `Start the app with npm run dev on port 3000. Run ${suffix}.`;
  const customDomain = `api-${suffix}.example.com`;

  try {
    // Both scopes start from "everything inherited", whatever an earlier run left behind.
    await saveScope("*", {});
    await saveScope(repo, {});
    if (!environmentBefore.configured) {
      // A saved environment makes the editor, rather than the guided wizard, the path this journey takes.
      const seeded = await request.put("/api/flowcheck/environment", {
        headers: { Origin: origin },
        data: { owner: "northstar", repo: "billing", config: environmentBefore.config },
      });
      expect(seeded.ok()).toBe(true);
    }
    await page.goto(`/?page=flowcheck&tab=configuration&repo=${repo}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Flowcheck");
    // The label wraps the select, so its text includes the options; the control's accessible name is what identifies it.
    const picker = page.getByRole("combobox", { name: "Repository", exact: true });
    await expect(picker).toHaveValue(repo);
    await expect(page.getByRole("tab", { name: "Settings", exact: true })).toHaveAttribute("aria-selected", "true");

    // Configuration: a repository follows the organization until it overrides a setting.
    const configuration = page.locator(".flowcheck-configuration");
    // The scope control's label also wraps its options; its accessible name is just "Scope".
    const scopeSelect = configuration.getByRole("combobox", { name: "Scope", exact: true });
    await expect(scopeSelect).toHaveValue(repo);
    const enabled = configuration.getByRole("checkbox", { name: "Enable Flowcheck", exact: true });
    // Each setting has its own inherit checkbox beside the control, so name the field rather than its position.
    // filter({ has }) resolves its inner locator from the page, so that one stays page-rooted.
    const inherits = configuration.locator(".flowcheck-config-field")
      .filter({ has: page.getByRole("checkbox", { name: "Enable Flowcheck", exact: true }) })
      .getByRole("checkbox", { name: /^Same as all repositories/ });
    await expect(inherits).toBeChecked();
    await expect(enabled).toBeChecked();
    await expect(enabled).toBeDisabled();
    await inherits.uncheck();
    await expect(enabled).toBeEnabled();
    await enabled.uncheck();
    await configuration.getByRole("button", { name: "Save Flowcheck settings" }).click();
    // The save is proven by what the admin API now stores for this scope, not by the page's notice.
    await expect.poll(async () => (await settingsOf(repo)).enabled).toBe(false);
    // The override landed on the repository scope, not on the organization default.
    expect((await settingsOf("*")).enabled).toBe(undefined);

    // The override survives a reload of the page it was saved on.
    await page.reload();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Flowcheck");
    // The form only renders once this scope's settings arrive, so wait for it before asserting what it shows.
    await expect(enabled).toBeVisible();
    await expect(inherits).not.toBeChecked();
    await expect(enabled).not.toBeChecked();

    // Another repository still inherits, so the override stayed with this one.
    await picker.selectOption(other);
    await expect(scopeSelect).toHaveValue(other);
    await expect(inherits).toBeChecked();
    await expect(enabled).toBeChecked();

    // Restoring inheritance drops the repository's own setting again.
    await picker.selectOption(repo);
    await expect(scopeSelect).toHaveValue(repo);
    await expect(inherits).not.toBeChecked();
    await inherits.check();
    await configuration.getByRole("button", { name: "Save Flowcheck settings" }).click();
    await expect.poll(async () => (await settingsOf(repo)).enabled).toBe(undefined);
    await page.reload();
    await expect(inherits).toBeChecked();
    await expect(enabled).toBeChecked();
    await expect(enabled).toBeDisabled();

    // Environments: the sandbox state comes from the mocked transport, never from Docker.
    const environmentsTab = page.getByRole("tab", { name: "Environment", exact: true });
    await environmentsTab.click();
    await expect(environmentsTab).toHaveAttribute("aria-selected", "true");
    const sandbox = page.locator(".flowcheck-sandbox");
    await expect(sandbox.getByRole("heading", { name: "Flowcheck sandbox" })).toBeVisible();
    // The rendered state follows the mocked status: Docker answers, and the image is not built yet.
    const image = sandbox.locator('dd[data-state]');
    await expect(image).toHaveAttribute("data-state", "missing");
    await expect(sandbox).toContainText("29.1.0");
    const build = sandbox.getByRole("button", { name: "Build image now" });
    await build.click();
    await expect(image).toHaveAttribute("data-state", "building");
    await expect(build).toHaveCount(0);

    // The page owns one repository selector; the environment below it does not repeat it.
    await expect(picker).toHaveCount(1);

    // The editor below a saved environment is the one under test here; the guided wizard is a separate path.
    await expect.poll(async () => (await environmentOf()).configured).toBe(true);
    const environment = page.locator(".flowcheck-env");
    await expect(environment.getByRole("tablist", { name: "Environment views" })).toBeVisible();
    await environment.getByRole("tab", { name: "Build settings" }).click();
    const buildPanel = environment.getByRole("tabpanel", { name: "Build settings" });
    await buildPanel.getByRole("button", { name: "Edit", exact: true }).click();
    await buildPanel.getByRole("textbox", { name: "Setup script", exact: true }).fill(setupScript);
    await buildPanel.getByRole("button", { name: "Save script" }).click();

    // The setup script is real saved state, not just a filled field.
    await expect.poll(async () => (await environmentOf()).config.setupScript).toBe(setupScript);

    await page.reload();
    await expect(page.getByRole("tab", { name: "Environment", exact: true })).toHaveAttribute("aria-selected", "true");
    await environment.getByRole("tab", { name: "Build settings" }).click();
    await expect(buildPanel.getByRole("textbox", { name: "Setup script", exact: true })).toHaveValue(setupScript);

    // Setup instructions are saved for the testing model.
    await environment.getByRole("tab", { name: "Review settings" }).click();
    const panel = environment.getByRole("tabpanel", { name: "Review settings" });
    await panel.getByRole("textbox", { name: "Setup instructions", exact: true }).fill(instructions);
    await panel.getByRole("button", { name: "Save instructions" }).click();
    await expect.poll(async () => (await environmentOf()).config.setupInstructions).toBe(instructions);

    // The review network saves on change. Internet access has to be on for the allowlist choices to render,
    // and a custom allowlist needs at least one domain.
    const network = panel.getByRole("group", { name: "Network policy", exact: true });
    await network.getByRole("checkbox", { name: "Allow internet access", exact: true }).check();
    await network.getByRole("radio", { name: "Custom", exact: true }).check();
    const domains = network.getByRole("textbox", { name: /^Custom domains/ });
    await domains.fill(customDomain);
    await domains.blur();
    await expect.poll(async () => (await environmentOf()).config.reviewNetwork).toEqual({
      internet: true, domains: "custom", custom: [customDomain],
    });

    const stored = await environmentOf();
    expect(stored.configured).toBe(true);
    expect(stored.config).toMatchObject({
      setupScript,
      setupInstructions: instructions,
      reviewNetwork: { internet: true, domains: "custom", custom: [customDomain] },
    });

    await page.reload();
    await expect(page.getByRole("tab", { name: "Environment", exact: true })).toHaveAttribute("aria-selected", "true");
    await environment.getByRole("tab", { name: "Review settings" }).click();
    await expect(panel.getByRole("textbox", { name: "Setup instructions", exact: true })).toHaveValue(instructions);
    await expect(panel.getByRole("group", { name: "Network policy", exact: true }).getByRole("radio", { name: "Custom", exact: true })).toBeChecked();
  } finally {
    await saveScope("*", organizationBefore);
    await saveScope(repo, repositoryBefore);
    if (environmentBefore.configured) {
      const restored = await request.put("/api/flowcheck/environment", {
        headers: { Origin: origin },
        data: { owner: "northstar", repo: "billing", config: environmentBefore.config },
      });
      expect(restored.ok()).toBe(true);
    } else {
      const removed = await request.delete("/api/flowcheck/environment?owner=northstar&repo=billing", {
        headers: { Origin: origin },
        data: {},
      });
      expect(removed.ok()).toBe(true);
    }
  }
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
