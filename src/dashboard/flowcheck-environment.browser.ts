import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import type { EnvironmentBuild, EnvironmentConfig } from "../flowcheck/types";
import type { EnvironmentView } from "../worker/flowcheck-environment-routes";

const owner = "northstar";
const repo = "web-console";
const environmentPath = "/api/flowcheck/environment";
const query = `owner=${owner}&repo=${repo}`;
const destination = `/?page=flowcheck&tab=environments&repo=${owner}/${repo}`;

async function readEnvironment(request: APIRequestContext): Promise<EnvironmentView> {
  const response = await request.get(`${environmentPath}?${query}`);
  expect(response.ok()).toBe(true);
  return response.json() as Promise<EnvironmentView>;
}

async function saveConfig(request: APIRequestContext, origin: string, config: EnvironmentConfig) {
  const response = await request.put(environmentPath, { headers: { Origin: origin }, data: { owner, repo, config } });
  expect(response.ok()).toBe(true);
}

function requireCleanUnconfigured(view: EnvironmentView) {
  // DELETE removes the whole environment, not only its config. Never use it on somebody else's data.
  expect(view.configured, "The guide needs an isolated, unconfigured demo web-console environment").toBe(false);
  expect(view.variables).toEqual([]);
  expect(view.builds).toEqual([]);
  expect(view.blockers).toEqual([]);
}

async function restoreEnvironment(request: APIRequestContext, origin: string, before: EnvironmentView, ownedVariables: string[] = []) {
  for (const name of ownedVariables) {
    const current = await readEnvironment(request);
    if (!current.variables.some((variable) => variable.name === name)) continue;
    const response = await request.delete(`${environmentPath}/variable?${query}&name=${encodeURIComponent(name)}`, {
      headers: { Origin: origin }, data: {},
    });
    expect(response.ok()).toBe(true);
  }
  if (before.configured) {
    await saveConfig(request, origin, before.config);
  } else {
    // The caller checks this before its first write; a failed precondition must not delete anything.
    requireCleanUnconfigured(before);
    const current = await readEnvironment(request);
    expect(current.variables).toEqual(before.variables);
    expect(current.builds).toEqual(before.builds);
    expect(current.blockers).toEqual(before.blockers);
    const response = await request.delete(`${environmentPath}?${query}`, { headers: { Origin: origin }, data: {} });
    expect(response.ok()).toBe(true);
  }
  expect(await readEnvironment(request)).toEqual(before);
}

function environment(page: Page) {
  return page.locator(".flowcheck-env");
}

async function selectPanel(page: Page, name: "Overview" | "Build settings" | "Review settings") {
  await environment(page).getByRole("tab", { name, exact: true }).click();
  return environment(page).getByRole("tabpanel", { name, exact: true });
}

function network(panel: Locator) {
  return panel.getByRole("group", { name: "Network policy", exact: true });
}

function buildRecord(id: string, status: EnvironmentBuild["status"], log: string, offset = 0): EnvironmentBuild {
  const startedAt = Date.UTC(2026, 11, 20, 12) - offset;
  return {
    id, owner, repo, status, log, configHash: "browser-boundary-fixture", commit: (status === "failed" ? "b" : "a").repeat(40),
    startedAt, ...(status === "building" ? {} : { finishedAt: startedAt + 65_000 }),
  };
}

// Config and variable CRUD below use the demo's real admin API and real validation. Only Docker's
// asynchronous build boundary/history is synthetic: demo mode intentionally refuses build POSTs.
// These tests do not certify Docker execution, log production, or snapshot creation/expiry.
test.describe("Flowcheck environment setup and inspection", () => {
  test("guides setup through real variable persistence, refuses invalid save without building, and recovers into an asynchronous build", async ({ page, request, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    const before = await readEnvironment(request);
    requireCleanUnconfigured(before);
    const suffix = `${Date.now().toString(36)}_${test.info().workerIndex}`.toUpperCase();
    const plainName = `OG_BROWSER_${suffix}`;
    const secretName = `${plainName}_SECRET`;
    const script = `npm ci\nnpm run build # environment-${suffix}`;
    const domain = `build-${suffix.toLowerCase().replaceAll("_", "-")}.example.com`;
    const requested = Promise.withResolvers<EnvironmentView>();
    const release = Promise.withResolvers<void>();
    let buildRequests = 0;
    await page.route(`**${environmentPath}/build`, async (route) => {
      buildRequests += 1;
      const saved = await readEnvironment(request);
      requested.resolve(saved);
      await release.promise;
      await route.fulfill({ status: 202, json: { ...saved, builds: [buildRecord("synthetic-guide-build", "building", "Installing dependencies…")] } });
    });
    page.on("request", (outgoing) => {
      if (new URL(outgoing.url()).pathname === `${environmentPath}/build` && outgoing.method() === "POST") {
        // Counted by the route above; observing the real UI request, not a payload echo.
      }
    });
    try {
      await page.setViewportSize({ width: 375, height: 900 });
      await page.goto(destination);
      const ui = environment(page);
      await expect(ui.getByRole("heading", { name: /step 1 of 3: Setup script/ })).toBeVisible();
      await ui.getByRole("textbox", { name: "Setup script", exact: true }).fill("x".repeat(100_001));
      await expect(ui.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
      await ui.getByRole("textbox", { name: "Setup script", exact: true }).fill(script);
      await ui.getByRole("button", { name: "Next", exact: true }).click();
      await expect(ui.getByRole("heading", { name: /step 2 of 3: Environment variables/ })).toBeFocused();
      await ui.getByRole("textbox", { name: "Name", exact: true }).fill("not-a-variable");
      await ui.getByRole("textbox", { name: "Value", exact: true }).fill("plain-fixture-value");
      await ui.getByRole("button", { name: "Add variable", exact: true }).click();
      await expect(ui.getByRole("alert")).toContainText("capital letters");
      expect((await readEnvironment(request)).variables).toEqual(before.variables);
      await ui.getByRole("textbox", { name: "Name", exact: true }).fill(plainName);
      await ui.getByRole("button", { name: "Add variable", exact: true }).click();
      await expect.poll(async () => (await readEnvironment(request)).variables.find((variable) => variable.name === plainName)).toEqual({ name: plainName, value: "plain-fixture-value", secret: false });
      await expect(ui.getByRole("button", { name: `Replace ${plainName}`, exact: true })).toBeVisible();
      await ui.getByRole("textbox", { name: "Name", exact: true }).fill(secretName);
      await ui.getByRole("textbox", { name: "Value", exact: true }).fill("private-boundary-fixture-value");
      await ui.getByRole("checkbox", { name: "Secret", exact: true }).check();
      await ui.getByRole("button", { name: "Add variable", exact: true }).click();
      await expect.poll(async () => (await readEnvironment(request)).variables.find((variable) => variable.name === secretName)).toEqual({ name: secretName, secret: true });
      const secretRow = ui.getByRole("listitem").filter({ has: page.getByRole("button", { name: `Replace ${secretName}`, exact: true }) });
      await expect(secretRow).toContainText("Secret, hidden");
      await expect(ui).not.toContainText("private-boundary-fixture-value");
      expect((await readEnvironment(request)).configured).toBe(false);
      await ui.getByRole("button", { name: "Next", exact: true }).click();
      await expect(ui.getByRole("heading", { name: /step 3 of 3: Network/ })).toBeFocused();
      await network(ui).getByRole("checkbox", { name: "Allow internet access", exact: true }).check();
      await network(ui).getByRole("radio", { name: "Custom", exact: true }).check();
      await expect(network(ui).getByRole("status")).toContainText("Add at least one domain");
      const domains = network(ui).getByRole("textbox", { name: /^Custom domains/ });
      await domains.fill("https://not-a-host.example.com/path");
      await domains.blur();
      await ui.getByRole("button", { name: "Save & build", exact: true }).click();
      await expect(ui.getByRole("alert")).toContainText("hostname");
      await expect(ui.getByRole("button", { name: "Save & build", exact: true })).toBeEnabled();
      expect(buildRequests).toBe(0);
      expect((await readEnvironment(request)).configured).toBe(false);
      await ui.getByRole("button", { name: "Back", exact: true }).click();
      await expect(ui.getByRole("button", { name: `Replace ${plainName}`, exact: true })).toBeVisible();
      await ui.getByRole("button", { name: "Back", exact: true }).click();
      await expect(ui.getByRole("textbox", { name: "Setup script", exact: true })).toHaveValue(script);
      await ui.getByRole("button", { name: "Next", exact: true }).click();
      await ui.getByRole("button", { name: "Next", exact: true }).click();
      await domains.fill(domain);
      await domains.blur();
      await ui.getByRole("button", { name: "Save & build", exact: true }).click();
      const savedAtBuildStart = await requested.promise;
      expect(savedAtBuildStart.configured).toBe(true);
      expect(savedAtBuildStart.config).toEqual({ ...before.config, setupScript: script, buildNetwork: { internet: true, domains: "custom", custom: [domain] } });
      expect(savedAtBuildStart.variables).toHaveLength(2);
      await expect(ui.getByRole("tab", { name: "Overview", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(ui.getByRole("button", { name: "Starting…", exact: true })).toBeDisabled();
      release.resolve();
      await expect(ui.getByRole("status").filter({ hasText: "A build is running" })).toBeVisible();
      await expect(ui.getByRole("button", { name: "Build", exact: true })).toBeDisabled();
      const overview = ui.getByRole("tabpanel", { name: "Overview", exact: true });
      await expect(overview.getByText("Building", { exact: true })).toBeVisible();
      await overview.getByText("Log", { exact: true }).click();
      await expect(overview.locator("pre")).toHaveText("Installing dependencies…");
      expect(buildRequests).toBe(1);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally {
      release.resolve();
      await page.close();
      await restoreEnvironment(request, origin, before, [plainName, secretName]);
    }
  });

  test("navigates all environment views and persists independently validated build and review networks", async ({ page, request, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    const before = await readEnvironment(request);
    if (!before.configured) requireCleanUnconfigured(before);
    const suffix = Date.now().toString(36);
    const seeded: EnvironmentConfig = {
      ...before.config, buildNetwork: { internet: true, domains: "all", custom: [] },
      reviewNetwork: { internet: false, domains: "all", custom: [] },
    };
    const buildPolicy = { internet: true, domains: "custom", custom: [`build-${suffix}.example.com`, "*.cdn.example.com"] };
    const reviewPolicy = { internet: true, domains: "custom", custom: [`review-${suffix}.example.com`] };
    try {
      await saveConfig(request, origin, seeded);
      await page.goto(destination);
      const ui = environment(page);
      const overviewTab = ui.getByRole("tab", { name: "Overview", exact: true });
      await expect(overviewTab).toHaveAttribute("aria-selected", "true");
      await overviewTab.focus();
      await overviewTab.press("ArrowRight");
      const buildTab = ui.getByRole("tab", { name: "Build settings", exact: true });
      await expect(buildTab).toBeFocused();
      await expect(buildTab).toHaveAttribute("aria-selected", "true");
      const build = ui.getByRole("tabpanel", { name: "Build settings", exact: true });
      await expect(build.getByRole("textbox", { name: "Setup script", exact: true })).toHaveAttribute("readonly", "");
      await expect(network(build).getByRole("checkbox", { name: "Allow internet access", exact: true })).toBeDisabled();
      await build.getByRole("button", { name: "Edit", exact: true }).click();
      await network(build).getByRole("radio", { name: "Custom", exact: true }).check();
      await expect(network(build).getByRole("status")).toContainText("Add at least one domain");
      expect((await readEnvironment(request)).config.buildNetwork).toEqual(seeded.buildNetwork);
      const buildDomains = network(build).getByRole("textbox", { name: /^Custom domains/ });
      await buildDomains.fill("https://invalid.example.com");
      await buildDomains.blur();
      await expect(network(build).getByRole("alert")).toContainText("hostname");
      expect((await readEnvironment(request)).config.buildNetwork).toEqual(seeded.buildNetwork);
      await expect(buildDomains).toHaveValue("https://invalid.example.com");
      await buildDomains.fill(`BUILD-${suffix.toUpperCase()}.EXAMPLE.COM, *.cdn.example.com\nbuild-${suffix}.example.com`);
      await buildDomains.blur();
      await expect.poll(async () => (await readEnvironment(request)).config.buildNetwork).toEqual(buildPolicy);
      await expect(network(build).getByRole("alert")).toHaveCount(0);
      expect((await readEnvironment(request)).config.reviewNetwork).toEqual(seeded.reviewNetwork);
      await buildTab.focus();
      await buildTab.press("ArrowRight");
      const reviewTab = ui.getByRole("tab", { name: "Review settings", exact: true });
      await expect(reviewTab).toBeFocused();
      await expect(build).toBeHidden();
      const review = ui.getByRole("tabpanel", { name: "Review settings", exact: true });
      await network(review).getByRole("checkbox", { name: "Allow internet access", exact: true }).check();
      await network(review).getByRole("radio", { name: "Custom", exact: true }).check();
      const reviewDomains = network(review).getByRole("textbox", { name: /^Custom domains/ });
      await reviewDomains.fill(reviewPolicy.custom.join("\n"));
      await reviewDomains.blur();
      await expect.poll(async () => (await readEnvironment(request)).config.reviewNetwork).toEqual(reviewPolicy);
      expect((await readEnvironment(request)).config.buildNetwork).toEqual(buildPolicy);
      const instructions = `Start the app on port 3000. Environment navigation ${suffix}.`;
      await review.getByRole("textbox", { name: "Setup instructions", exact: true }).fill(instructions);
      await review.getByRole("button", { name: "Save instructions", exact: true }).click();
      await expect.poll(async () => (await readEnvironment(request)).config.setupInstructions).toBe(instructions);
      await reviewTab.focus();
      await reviewTab.press("ArrowRight");
      await expect(overviewTab).toBeFocused();
      await expect(overviewTab).toHaveAttribute("aria-selected", "true");
      await overviewTab.press("ArrowLeft");
      await expect(reviewTab).toBeFocused();
      await page.reload();
      const reloadedBuild = await selectPanel(page, "Build settings");
      await expect(network(reloadedBuild).getByRole("textbox", { name: /^Custom domains/ })).toHaveValue(buildPolicy.custom.join("\n"));
      const reloadedReview = await selectPanel(page, "Review settings");
      await expect(network(reloadedReview).getByRole("textbox", { name: /^Custom domains/ })).toHaveValue(reviewPolicy.custom.join("\n"));
      await expect(reloadedReview.getByRole("textbox", { name: "Setup instructions", exact: true })).toHaveValue(instructions);
    } finally {
      await page.close();
      await restoreEnvironment(request, origin, before);
    }
  });

  test("keeps a failed script save editable, recovers it, and reports the real demo build refusal without inventing a build", async ({ page, request, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    const before = await readEnvironment(request);
    if (!before.configured) requireCleanUnconfigured(before);
    const script = `npm ci # saved-draft-${Date.now().toString(36)}`;
    try {
      await saveConfig(request, origin, before.config);
      await page.goto(destination);
      const build = await selectPanel(page, "Build settings");
      await build.getByRole("button", { name: "Edit", exact: true }).click();
      const input = build.getByRole("textbox", { name: "Setup script", exact: true });
      await input.fill(script);
      // A transport failure is injected only for this one request, not a fake successful save.
      // The following retry goes through the real API and its persistence is checked after reload.
      await page.route(`**${environmentPath}`, (route) => route.abort("failed"), { times: 1 });
      await build.getByRole("button", { name: "Save script", exact: true }).click();
      await expect(build.getByRole("alert")).toContainText("could not be sent");
      await expect(input).toHaveValue(script);
      expect((await readEnvironment(request)).config.setupScript).toBe(before.config.setupScript);
      await expect(build.getByRole("button", { name: "Save script", exact: true })).toBeEnabled();
      await build.getByRole("button", { name: "Save script", exact: true }).click();
      await expect.poll(async () => (await readEnvironment(request)).config.setupScript).toBe(script);
      await expect(build.getByRole("alert")).toHaveCount(0);
      await environment(page).getByRole("button", { name: "Build", exact: true }).click();
      await expect(environment(page).getByRole("alert")).toContainText("HTTP 409");
      await expect(environment(page).getByRole("button", { name: "Build", exact: true })).toBeEnabled();
      expect((await readEnvironment(request)).builds).toEqual(before.builds);
      await page.reload();
      const reloaded = await selectPanel(page, "Build settings");
      await expect(reloaded.getByRole("textbox", { name: "Setup script", exact: true })).toHaveValue(script);
    } finally {
      await page.close();
      await restoreEnvironment(request, origin, before);
    }
  });

  test("separates build attempt times, outcomes and logs including an expired snapshot and missing output", async ({ page, request, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    const before = await readEnvironment(request);
    if (!before.configured) requireCleanUnconfigured(before);
    const succeeded = buildRecord("synthetic-expired-snapshot", "succeeded", "Attempt one completed: dependencies cached.");
    const failed = buildRecord("synthetic-failed-attempt", "failed", "Attempt two failed: missing setup dependency.", 180_000);
    const cancelled = buildRecord("synthetic-cancelled-no-log", "cancelled", "", 360_000);
    const active = buildRecord("synthetic-active-no-log", "building", "", -180_000);
    // Missing image represents a retained succeeded attempt whose snapshot is no longer available.
    // Its inline log still exists: snapshot retention must not hide historical output.
    await page.route(`**${environmentPath}?*`, async (route) => {
      const response = await route.fetch();
      const actual = await response.json() as EnvironmentView;
      await route.fulfill({ response, json: { ...actual, builds: [active, succeeded, failed, cancelled] } });
    });
    try {
      await saveConfig(request, origin, before.config);
      await page.setViewportSize({ width: 375, height: 900 });
      await page.goto(destination);
      const overview = environment(page).getByRole("tabpanel", { name: "Overview", exact: true });
      const history = overview.locator("section").filter({ has: page.getByRole("heading", { name: "Build history", exact: true }) });
      const rows = history.getByRole("listitem");
      await expect(rows).toHaveCount(4);
      const successfulRow = rows.filter({ hasText: "Succeeded" });
      const failedRow = rows.filter({ hasText: "Failed" });
      const cancelledRow = rows.filter({ hasText: "Cancelled" });
      const activeRow = rows.filter({ hasText: "Building" });
      await expect(successfulRow.locator("time")).toHaveAttribute("datetime", new Date(succeeded.startedAt).toISOString());
      await expect(failedRow.locator("time")).toHaveAttribute("datetime", new Date(failed.startedAt).toISOString());
      await expect(successfulRow.locator("code")).toHaveAttribute("title", succeeded.commit);
      await expect(failedRow.locator("code")).toHaveAttribute("title", failed.commit);
      await expect(successfulRow).toContainText("Duration: 1m 5s");
      await expect(failedRow).toContainText("Duration: 1m 5s");
      await expect(activeRow).toContainText("Duration: not finished");
      await expect(successfulRow.locator("pre")).toBeHidden();
      await successfulRow.getByText("Log", { exact: true }).click();
      await expect(successfulRow.locator("pre")).toHaveText(succeeded.log);
      await expect(failedRow.locator("pre")).toBeHidden();
      await failedRow.getByText("Log", { exact: true }).click();
      await expect(failedRow.locator("pre")).toHaveText(failed.log);
      await expect(successfulRow.locator("pre")).toBeVisible();
      await successfulRow.getByText("Log", { exact: true }).click();
      await expect(successfulRow.locator("pre")).toBeHidden();
      await expect(failedRow.locator("pre")).toBeVisible();
      await expect(cancelledRow).toContainText(/no (build )?log|log (is )?(unavailable|not available|not recorded)/i);
      await expect(activeRow).toContainText(/waiting for (build )?(log|output)|no (build )?log.*yet/i);
      await expect(cancelledRow.locator("details")).toHaveCount(0);
      await expect(activeRow.locator("details")).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect((await readEnvironment(request)).builds).toEqual(before.builds);
    } finally {
      await page.close();
      await restoreEnvironment(request, origin, before);
    }
  });
});
