import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { expect, test } from "@playwright/test";
import { hashPassword } from "../worker/auth.ts";

const root = resolve(import.meta.dirname, "../..");
const password = "browser-journey-password";
let worker: ChildProcess | undefined;
let dataDir = "";
let dashboardUrl = "";

async function availablePort() {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a dashboard port");
  const { port } = address;
  await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
  return port;
}

test.beforeAll(async () => {
  const port = await availablePort();
  dataDir = await mkdtemp(join(tmpdir(), "open-greptile-login-e2e-"));
  dashboardUrl = `http://127.0.0.1:${port}`;
  worker = spawn(process.execPath, ["--experimental-strip-types", resolve(root, "src/worker/main.ts"), "--demo"], {
    cwd: root,
    env: {
      ...process.env,
      DASHBOARD_HOST: "127.0.0.1",
      DASHBOARD_PORT: String(port),
      DASHBOARD_AUTH: "password",
      DASHBOARD_USERNAME: "journey-owner",
      DASHBOARD_PASSWORD_HASH: await hashPassword(password, { logN: 14, r: 8, p: 1 }),
      DASHBOARD_SESSION_SECRET: "e2e-session-secret-that-is-long-enough-for-tests",
      DATA_DIR: dataDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  worker.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  worker.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  await new Promise<void>((resolveStart, rejectStart) => {
    const timeout = setTimeout(() => rejectStart(new Error(`Dashboard did not start. Output: ${output}`)), 15_000);
    worker?.on("error", (error) => {
      clearTimeout(timeout);
      rejectStart(error);
    });
    worker?.on("exit", (code) => {
      clearTimeout(timeout);
      rejectStart(new Error(`Dashboard exited before startup (code ${code}). Output: ${output}`));
    });
    worker?.stdout?.on("data", () => {
      if (output.includes(`Review dashboard listening on ${dashboardUrl}`)) {
        clearTimeout(timeout);
        resolveStart();
      }
    });
  });
});

test.afterAll(async () => {
  if (worker && worker.exitCode === null) {
    const exited = once(worker, "exit");
    worker.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolveStop) => setTimeout(resolveStop, 3_000))]);
    if (worker.exitCode === null) worker.kill("SIGKILL");
  }
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

test("signs in, finds a review, and inspects its findings", async ({ page }) => {
  await page.goto(`${dashboardUrl}/?review=demo-1`);
  await expect(page).toHaveURL(/\/login\?next=/);
  await expect(page.getByRole("heading", { name: "Sign in to the review dashboard" })).toBeVisible();

  await page.getByLabel("Username").fill("journey-owner");
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page).toHaveURL(/\?review=demo-1$/);
  await expect(page.getByRole("heading", { name: "Pull requests" })).toBeVisible();
  await expect(page.locator(".inbox-row")).toHaveCount(20);
  await expect(page.locator(".pr-title")).toHaveText("Preserve query state across navigation");
  await expect(page.getByRole("heading", { name: "Findings" })).toBeVisible();
  await expect(page.getByText("A retried order can be charged twice")).toBeVisible();
});
