import { expect, test, type Page } from "@playwright/test";
import { ollamaModelNames, startSetupMock, type SetupMock } from "../worker/testing/setup-mock.ts";
import { startLiveWorker, type LiveWorker } from "../worker/testing/live-worker.ts";

// The demo has no Setup page, so these tests start their own live worker and stand-in providers.
const root = process.cwd();

async function signedIn(page: Page, worker: LiveWorker) {
  const [name, value] = worker.cookie.split("=");
  await page.context().addCookies([{ name, value, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Strict" }]);
  await page.goto(`${worker.origin}/?page=setup`);
  await page.locator("#setup-model").waitFor();
}

test.describe("model picker", () => {
  let mock: SetupMock;
  let worker: LiveWorker;
  test.beforeAll(async () => {
    mock = await startSetupMock();
    worker = await startLiveWorker({ root });
  });
  test.afterAll(async () => {
    await worker?.stop();
    await mock?.close();
  });

  test("opens, searches, scrolls and picks a model with the keyboard", async ({ page }) => {
    await signedIn(page, worker);
    const step = page.locator("#setup-model");
    await expect(step.getByRole("textbox", { name: /Ollama address/ })).toHaveValue("http://192.168.1.100:11434");
    const trigger = step.getByRole("button", { name: /Model/ });
    await expect(trigger).toHaveText(/deepseek-v4\.1-flash:cloud/);

    await step.getByRole("textbox", { name: /Ollama address/ }).fill(mock.origin);
    await trigger.click();
    const list = step.getByRole("listbox");
    await expect(step.getByRole("status").filter({ hasText: "models" })).toHaveText(`${ollamaModelNames.length} of ${ollamaModelNames.length} models`);
    await expect(step.getByRole("listbox").getByRole("option", { name: /deepseek-v4\.1-flash:cloud/ })).toHaveAttribute("aria-selected", "true");

    // The list really scrolls: the last model starts below the fold and comes into view.
    const last = step.getByRole("listbox").getByRole("option").last();
    expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight + 100)).toBe(true);
    await expect(last).not.toBeInViewport();
    await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    await expect(last).toBeInViewport();

    const search = step.getByRole("combobox", { name: /Search or type/ });
    await expect(search).toBeFocused();
    await search.fill("qwen3:14");
    await expect(step.getByRole("listbox").getByRole("option")).toHaveCount(2);
    await expect(step.getByRole("listbox").getByRole("option").first()).toHaveText(/qwen3:14b/);
    await search.press("Enter");
    await expect(list).toBeHidden();
    await expect(trigger).toHaveText(/qwen3:14b/);
    await expect(trigger).toBeFocused();

    // Arrow keys move through the list and Escape closes it.
    await trigger.press("ArrowDown");
    await search.press("End");
    await expect(step.locator('[role="option"][data-active="true"]')).toBeInViewport();
    await search.press("Escape");
    await expect(list).toBeHidden();

    await step.getByRole("button", { name: "Save" }).click();
    await expect(step.locator(".success-message")).toContainText("Saved");
    const status = await worker.call("/api/setup");
    expect(JSON.parse(status.body).model.ollamaModel.value).toBe("qwen3:14b");
  });

  test("keeps a typed model name working when the list cannot be fetched", async ({ page }) => {
    await signedIn(page, worker);
    const step = page.locator("#setup-model");
    await step.getByRole("textbox", { name: /Ollama address/ }).fill("http://127.0.0.1:1");
    await step.getByRole("button", { name: /Model/ }).click();
    await expect(step.getByRole("status").filter({ hasText: "Could not reach" })).toContainText("Could not reach the Ollama server at http://127.0.0.1:1");
    await step.getByRole("combobox", { name: /Search or type/ }).fill("my-own-model:latest");
    await expect(step.getByRole("listbox").getByRole("option")).toHaveText(/Use “my-own-model:latest”/);
    await step.getByRole("combobox", { name: /Search or type/ }).press("Enter");
    await expect(step.getByRole("button", { name: /Model/ })).toHaveText(/my-own-model:latest/);
  });

  test("connects an OpenAI-compatible server: lists its models and warns about a key over http", async ({ page }) => {
    await signedIn(page, worker);
    const step = page.locator("#setup-model");
    await step.locator("select").selectOption("openai-compatible");
    await step.getByRole("textbox", { name: /Base URL/ }).fill(`${mock.origin}/compat/v1`);
    await expect(step.getByRole("note").filter({ hasText: "unencrypted" })).toHaveCount(0);
    await step.getByRole("button", { name: /Model/ }).click();
    await expect(step.getByRole("status").filter({ hasText: / of \d+ models/ })).toHaveText("3 of 3 models");
    await step.getByRole("combobox", { name: /Search or type/ }).fill("coder");
    await step.getByRole("combobox", { name: /Search or type/ }).press("Enter");
    await expect(step.getByRole("button", { name: /Model/ })).toHaveText(/qwen2\.5-coder-7b-instruct/);
    await step.getByLabel(/API key/).fill("local-key-0123456789");
    await expect(step.getByRole("note").filter({ hasText: "unencrypted" })).toContainText("the API key travels unencrypted");
    await step.getByRole("button", { name: "Save" }).click();
    await expect(step.locator(".success-message")).toContainText("Saved");
    const status = JSON.parse((await worker.call("/api/setup")).body);
    expect(status.model.compatibleModel.value).toBe("qwen2.5-coder-7b-instruct");
    expect(JSON.stringify(status)).not.toContain("local-key-0123456789");
    await step.getByRole("button", { name: "Test" }).click();
    await expect(step.locator(".success-message")).toContainText("The model answered", { timeout: 20_000 });
  });

  test("fits a phone screen with the list open", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await signedIn(page, worker);
    const step = page.locator("#setup-model");
    // The worker is shared with the tests above, which may have saved another provider.
    await step.locator("select").selectOption("ollama");
    await step.getByRole("textbox", { name: /Ollama address/ }).fill(mock.origin);
    await step.getByRole("button", { name: /Model/ }).click();
    await expect(step.getByRole("listbox").getByRole("option").first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});

test.describe("settings from .env", () => {
  let mock: SetupMock;
  let worker: LiveWorker;
  test.beforeAll(async () => {
    mock = await startSetupMock();
    worker = await startLiveWorker({ root, envFile: `MODEL_PROVIDER=ollama\nOLLAMA_URL=${mock.origin}\nOLLAMA_MODEL=deepseek-v4.1-flash:cloud\n` });
  });
  test.afterAll(async () => {
    await worker?.stop();
    await mock?.close();
  });

  test("says which fields .env locks, and why", async ({ page }) => {
    await signedIn(page, worker);
    const step = page.locator("#setup-model");
    await expect(step.getByRole("note")).toContainText("MODEL_PROVIDER, OLLAMA_URL, OLLAMA_MODEL are set in .env, which overrides this page");
    await expect(step.getByRole("note")).toContainText("remove those lines from .env and restart the worker");
    await expect(step.getByText("Set in .env", { exact: true })).toHaveCount(3);
    await expect(step.locator("select")).toBeDisabled();
    await expect(step.getByRole("textbox", { name: /Ollama address/ })).toBeDisabled();
    await expect(step.getByRole("button", { name: /Model/ })).toBeDisabled();
    await expect(page.locator("#setup-github").getByRole("note")).toHaveCount(0);
    await expect(page.locator("#setup-convex").getByRole("note")).toHaveCount(0);
  });
});

test.describe("OpenCode", () => {
  let mock: SetupMock;
  let worker: LiveWorker;
  test.beforeAll(async () => {
    mock = await startSetupMock();
    // The stand-in replaces https://opencode.ai/inference/openai/v1; it is plain http, so the key warning shows.
    worker = await startLiveWorker({ root, env: { OPENCODE_BASE_URL: `${mock.origin}/opencode/openai/v1` } });
  });
  test.afterAll(async () => {
    await worker?.stop();
    await mock?.close();
  });

  test("takes a key, lists paid chat models, picks one and passes Test", async ({ page }) => {
    await signedIn(page, worker);
    const step = page.locator("#setup-model");
    await step.locator("select").first().selectOption("opencode");
    await expect(step.locator("select").first().locator("option:checked")).toHaveText("OpenCode");
    await expect(step.locator("select").nth(1).locator("option")).toHaveText(["Zen (pay as you go)", "Go (subscription)"]);
    await expect(step.getByText("The Go tier (Go, Go Plus or Go Teams) is set in the OpenCode Console.")).toBeVisible();
    await expect(step.getByRole("link", { name: "OpenCode Console" })).toHaveAttribute("href", "https://opencode.ai/console");
    await step.getByLabel(/API key/).fill("oc-test-key-0123456789");
    await expect(step.getByRole("note").filter({ hasText: "unencrypted" })).toBeVisible();
    await step.getByRole("button", { name: "Save" }).click();
    await expect(step.locator(".error-message")).toContainText("Choose or type the OpenCode model");
    await step.getByRole("button", { name: /Model/ }).click();
    await expect(step.getByRole("status").filter({ hasText: / of \d+ models/ })).toHaveText("5 of 5 models");
    await expect(step.getByRole("listbox").getByRole("option", { name: /deepseek-v4\.1-flash-free|big-pickle|gpt-image/ })).toHaveCount(0);
    await step.getByRole("combobox", { name: /Search or type/ }).fill("kimi");
    await step.getByRole("combobox", { name: /Search or type/ }).press("Enter");
    await expect(step.getByRole("button", { name: /Model/ })).toHaveText(/kimi-k3/);
    await step.getByRole("button", { name: "Save" }).click();
    await expect(step.locator(".success-message")).toContainText("Saved");
    const status = await worker.call("/api/setup");
    expect(status.body).not.toContain("oc-test-key-0123456789");
    expect(JSON.parse(status.body).model).toMatchObject({ opencodeModel: { value: "kimi-k3" }, opencodeKey: { set: true } });
    await step.getByRole("button", { name: "Test" }).click();
    await expect(step.locator(".success-message")).toContainText("The model answered", { timeout: 20_000 });
    // Go keeps its own key: switching plans shows Go as not saved yet.
    await step.locator("select").nth(1).selectOption("go");
    await expect(step.getByText(/Global region/)).toBeVisible();
    await expect(step.getByLabel(/API key/)).toHaveAttribute("placeholder", "From the OpenCode Console");
    await expect(page.getByText(/Zen/).filter({ hasText: "OpenCode Zen" })).toHaveCount(0);
  });
});
