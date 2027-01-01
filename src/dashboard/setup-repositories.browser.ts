import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { startSetupMock, type SetupMock } from "../worker/testing/setup-mock.ts";
import { startLiveWorker, type LiveWorker } from "../worker/testing/live-worker.ts";
import { selectSettingsScope } from "./settings-nav";

// A live worker with a configured GitHub App, against a stand-in GitHub that reaches 32 repositories.
const repositories = (count: number) => Array.from({ length: count }, (_, index) => `owner/service-${String(index + 1).padStart(2, "0")}${index % 5 === 0 ? "-private" : ""}`);

test.describe("repositories the GitHub App reaches", () => {
  let mock: SetupMock;
  let worker: LiveWorker;
  let keyDir: string;
  test.beforeAll(async () => {
    mock = await startSetupMock();
    mock.setRepositories(repositories(32), "selected");
    keyDir = mkdtempSync(join(tmpdir(), "og-key-"));
    writeFileSync(join(keyDir, "app.pem"), mock.pem, { mode: 0o600 });
    mock.convexEnv.set("WORKER_TOKEN", "c".repeat(64));
    worker = await startLiveWorker({
      root: process.cwd(),
      env: {
        GITHUB_API_URL: mock.origin, GITHUB_APP_ID: String(mock.appId), GITHUB_INSTALLATION_ID: String(mock.installationId),
        GITHUB_PRIVATE_KEY_FILE: join(keyDir, "app.pem"), GITHUB_WEBHOOK_SECRET: "w".repeat(40), GITHUB_BOT_LOGIN: `${mock.slug}[bot]`,
        CONVEX_SITE_URL: mock.origin, WORKER_TOKEN: "c".repeat(64),
      },
    });
  });
  test.afterAll(async () => {
    await worker?.stop();
    await mock?.close();
    rmSync(keyDir, { recursive: true, force: true });
  });

  async function open(page: Page, destination = "setup") {
    const [name, value] = worker.cookie.split("=");
    await page.context().addCookies([{ name, value, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Strict" }]);
    await page.goto(`${worker.origin}/?page=${destination}`);
    return page.locator("#setup-github .setup-repos");
  }

  test("shows the count, the mode and a scrolling list, links to GitHub to manage access, and refreshes", async ({ page }) => {
    const section = await open(page);
    await expect(section.getByRole("status")).toHaveText("32 repositories · Only selected repositories");
    const list = section.getByRole("list", { name: "Repositories on owner" });
    await expect(list.getByRole("listitem")).toHaveCount(32);
    await expect(list.getByRole("listitem").first()).toContainText("private");
    expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight + 100)).toBe(true);
    // Bring the list onto the screen first; then only its own scrolling decides what shows.
    await list.scrollIntoViewIfNeeded();
    const last = list.getByRole("link", { name: "owner/service-32" });
    await expect(last).not.toBeInViewport();
    await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect(last).toBeInViewport();
    await expect(section.getByRole("link", { name: "Manage on GitHub" })).toHaveAttribute("href", "https://github.com/settings/installations/42");
    await expect(section.getByRole("link", { name: "Manage on GitHub" })).toHaveAttribute("target", "_blank");

    // The owner changes access on GitHub; Refresh shows it.
    mock.setRepositories(repositories(33), "all");
    await section.getByRole("button", { name: "Refresh" }).click();
    await expect(section.getByRole("status")).toHaveText("33 repositories · All repositories");
    expect(await page.content()).not.toMatch(/ghs_/);
  });

  test("fits a phone screen", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    const section = await open(page);
    await expect(section.getByRole("status")).toContainText("repositories");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test("Settings stays usable when Convex returns 404 and recovers when the queue is available", async ({ page }) => {
    mock.setConvexWorkerRoutesAvailable(false);
    try {
      await open(page, "settings");
      await expect(page.getByRole("alert")).toContainText("Convex review queue");
      await expect(page.locator(".worker-card")).toContainText("Convex unavailable");
      // The repositories sit under the "When reviews run" section; with more than five, the scope picker chooses one.
      await selectSettingsScope(page, "owner/service-01-private");
      await expect(page.getByRole("heading", { name: "owner/service-01" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Setup", exact: true }).first()).toBeVisible();
      await page.getByRole("link", { name: "Check Convex setup" }).click();
      await expect(page.locator("#setup-convex")).toBeInViewport();
      await page.goBack();
      await expect(page.getByRole("alert")).toContainText("Convex review queue");

      mock.setConvexWorkerRoutesAvailable(true);
      await expect(page.getByRole("alert")).toHaveCount(0, { timeout: 8000 });
      await expect(page.locator(".worker-card")).toContainText("Connected");
    } finally {
      mock.setConvexWorkerRoutesAvailable(true);
    }
  });
});
