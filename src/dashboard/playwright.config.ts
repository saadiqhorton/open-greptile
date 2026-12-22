import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const demoUrl = process.env.DASHBOARD_DEMO_URL ?? "http://127.0.0.1:4317";

export default defineConfig({
  testDir: ".",
  testMatch: "*.browser.ts",
  workers: 1,
  // One baseline set for every platform: Inter is bundled, and the unstable regions are masked.
  snapshotPathTemplate: "{testDir}/__screenshots__/{arg}{ext}",
  use: {
    baseURL: demoUrl,
    // Keep a trace for failing tests so CI failures can be read step by step.
    trace: "retain-on-failure",
    launchOptions: {
      executablePath: process.env.DASHBOARD_CHROMIUM_PATH,
    },
  },
  webServer: process.env.DASHBOARD_DEMO_URL ? undefined : {
    command: "npm run demo:free",
    cwd: root,
    url: demoUrl,
    env: {
      DASHBOARD_HOST: "127.0.0.1",
      DASHBOARD_PORT: "4317",
      DATA_DIR: process.env.DASHBOARD_DEMO_DATA_DIR ?? resolve(root, ".data/browser-demo"),
    },
  },
});
