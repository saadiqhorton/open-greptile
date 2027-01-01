import { expect, test } from "@playwright/test";
import type { APIRequestContext, Page } from "@playwright/test";
import { openSettingsSection } from "./settings-nav";

interface KeyRecord {
  id: string;
  name: string;
  revokedAt: number | null;
}

async function listKeys(request: APIRequestContext): Promise<KeyRecord[]> {
  const reply = await request.get("/api/api-keys");
  expect(reply.ok()).toBe(true);
  const body: unknown = await reply.json();
  if (typeof body !== "object" || body === null || !("keys" in body) || !Array.isArray(body.keys)) {
    throw new Error("The /api/api-keys reply did not list keys.");
  }
  return body.keys;
}

function whoami(request: APIRequestContext, secret: string) {
  return request.get("/v1/whoami", { headers: { Authorization: `Bearer ${secret}` } });
}

function keysSection(page: Page) {
  return page.locator("#settings-api-keys");
}

test("an API key is created with an expiry, shown once, works against the v1 API, and is revoked by an admin", async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const name = `Browser key ${Date.now()}`;
  let keyId: string | undefined;
  try {
    await page.goto("/?page=settings");
    await openSettingsSection(page, "Worker and API keys");
    const section = keysSection(page);
    await expect(section.getByRole("heading", { name: "API keys", exact: true })).toBeVisible();

    await section.getByLabel("Key name").fill(name);
    await section.getByRole("combobox", { name: /^Expiry/ }).selectOption("30");
    await section.getByRole("button", { name: "Create API key" }).click();

    // The secret is shown once, with copy and dismiss controls.
    const panel = page.getByRole("region", { name: "New API key", exact: true });
    await expect(panel).toBeVisible();
    await expect(panel).toContainText("Copy this secret now");
    const secret = ((await panel.locator("code").textContent()) ?? "").trim();
    expect(secret).toMatch(/^og_[A-Za-z0-9_-]{43}$/);
    await expect(panel.getByRole("button", { name: "Copy secret" })).toBeVisible();

    // The new key is listed as active with the chosen expiry, never with its secret.
    const row = section.locator("li").filter({ hasText: name });
    await expect(row).toContainText("Active");
    await expect(row.locator("dd").nth(3)).not.toHaveText("Never");
    await expect(section.getByText(secret)).toHaveCount(1);

    keyId = (await listKeys(request)).find((key) => key.name === name)?.id;
    expect(keyId).toBeDefined();

    // The secret authenticates against the v1 API.
    expect((await whoami(request, secret)).status()).toBe(200);

    // After a reload the secret is gone, and the key is still listed.
    await page.reload();
    await expect(section.getByRole("heading", { name: "API keys", exact: true })).toBeVisible();
    await expect(section.locator("li").filter({ hasText: name })).toBeVisible();
    await expect(page.getByText(secret)).toHaveCount(0);
    await expect(page.getByRole("region", { name: "New API key", exact: true })).toHaveCount(0);

    // An admin revokes the key from its row, after confirming.
    await section.getByRole("button", { name: `Revoke ${name}` }).click();
    await section.getByRole("group", { name: `Confirm revoking ${name}` }).getByRole("button", { name: "Confirm revoke" }).click();
    await expect(section.getByRole("status")).toHaveText(`Revoked ${name}.`);
    await expect(section.locator("li").filter({ hasText: name }).getByText("Revoked", { exact: true })).toBeVisible();

    // The revoked secret no longer authenticates.
    expect((await whoami(request, secret)).status()).toBe(401);
  } finally {
    if (keyId) await request.delete(`/api/api-keys/${keyId}`, { headers: { Origin: origin } });
  }
});

test("the API keys section fits a phone screen", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto("/?page=settings");
  await openSettingsSection(page, "Worker and API keys");
  const section = keysSection(page);
  await expect(section.getByLabel("Key name")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("a key created with the Viewer role is listed as Viewer and refused a review with permission_required", async ({ page, request, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const name = `Viewer key ${Date.now()}`;
  let keyId: string | undefined;
  try {
    await page.goto("/?page=settings");
    await openSettingsSection(page, "Worker and API keys");
    const section = keysSection(page);
    await section.getByLabel("Key name").fill(name);
    await section.getByRole("combobox", { name: "Role" }).selectOption("VIEWER");
    await section.getByRole("button", { name: "Create API key" }).click();

    const panel = page.getByRole("region", { name: "New API key", exact: true });
    await expect(panel).toBeVisible();
    const secret = ((await panel.locator("code").textContent()) ?? "").trim();

    const row = section.locator("li").filter({ hasText: name });
    await expect(row.getByText("Viewer", { exact: true })).toBeVisible();

    keyId = (await listKeys(request)).find((key) => key.name === name)?.id;
    expect(keyId).toBeDefined();

    // A viewer key reads, but creating a review is refused and the problem names the missing permission.
    const refused = await request.post("/v1/code-reviews", {
      headers: { Authorization: `Bearer ${secret}` },
      data: {},
    });
    expect(refused.status()).toBe(403);
    expect(await refused.json()).toMatchObject({ type: "permission_required", permission: "reviews:create" });
    expect((await whoami(request, secret)).status()).toBe(200);
  } finally {
    if (keyId) await request.delete(`/api/api-keys/${keyId}`, { headers: { Origin: origin } });
  }
});
