import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { BuildStatus, EnvironmentBuild } from "../flowcheck/types";
import type { EnvironmentView } from "../worker/flowcheck-environment-routes";

// Only GitHub repositories exist, so the fixture repository is a GitHub owner/repo pair.
const owner = "northstar";
const repo = "web-console";
const environmentPath = "/api/flowcheck/environment";
const destination = `/?page=flowcheck&tab=environments&repo=${owner}/${repo}`;

async function readEnvironment(request: APIRequestContext): Promise<EnvironmentView> {
  const response = await request.get(`${environmentPath}?owner=${owner}&repo=${repo}`);
  expect(response.ok()).toBe(true);
  return response.json() as Promise<EnvironmentView>;
}

function buildRecord(status: BuildStatus): EnvironmentBuild {
  const startedAt = Date.UTC(2026, 11, 20, 12);
  return {
    id: `simulation-fixture-${status}`, owner, repo, status, log: "", configHash: "simulation-fixture",
    commit: "a".repeat(40), startedAt, ...(status === "building" ? {} : { finishedAt: startedAt + 65_000 }),
  };
}

/**
 * Serves the real GET view with only the build and simulation state replaced, so every other field
 * keeps its real shape. Writes pass through to the demo's real API. The newest matching route wins,
 * so a later call replaces the fixture for the next page load.
 */
async function serveEnvironment(page: Page, base: EnvironmentView, state: Pick<EnvironmentView, "needsBuild" | "builds" | "current" | "simulations">) {
  await page.route(
    (url) => url.pathname === environmentPath,
    async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      // The demo repository has no saved environment, which would show the guided setup instead.
      await route.fulfill({ status: 200, json: { ...base, configured: true, ...state } });
    },
  );
}

function simulateButton(page: Page) {
  return page.locator(".flowcheck-env").getByRole("tabpanel", { name: "Overview", exact: true })
    .getByRole("button", { name: "Run simulation", exact: true });
}

test.describe("Flowcheck simulation availability (FLOW-70)", () => {
  test("disables simulate with a reason when no matching build exists, when all simulations are used, and enables it with a matching build and simulations left", async ({ page, request }) => {
    const base = await readEnvironment(request);
    const simulations = { used: 4, limit: 5, runs: [] as EnvironmentView["simulations"]["runs"] };
    const ui = page.locator(".flowcheck-env");

    // 1. No matching build: the simulation needs a successful build of the saved settings.
    await serveEnvironment(page, base, { needsBuild: true, builds: [], current: null, simulations });
    await page.goto(destination);
    await expect(ui.getByText("Simulation needs a successful build of the saved settings.")).toBeVisible();
    await expect(simulateButton(page)).toBeDisabled();

    // 2. Matching build exists but all 5 simulations are used: the limit reason is shown.
    const succeeded = buildRecord("succeeded");
    await serveEnvironment(page, base, {
      needsBuild: false, builds: [succeeded], current: succeeded, simulations: { ...simulations, used: 5 },
    });
    await page.reload();
    await expect(ui.getByText(/^All 5 simulations for these settings are used/)).toBeVisible();
    await expect(simulateButton(page)).toBeDisabled();

    // 3. Matching build exists and simulations are left: no reason, control enabled.
    await serveEnvironment(page, base, { needsBuild: false, builds: [succeeded], current: succeeded, simulations });
    await page.reload();
    await expect(ui.getByText("4 of 5 used.")).toBeVisible();
    await expect(ui.getByText(/^Simulation needs a successful build/)).toHaveCount(0);
    await expect(ui.getByText(/^All 5 simulations/)).toHaveCount(0);
    await expect(simulateButton(page)).toBeEnabled();
  });
});
