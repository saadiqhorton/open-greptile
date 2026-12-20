import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

// T07: Markdown, diagrams and highlighted draft tests in demo mode. Uses the
// read-only web-console #88 fixture, so it does not depend on test order.

async function openWebConsole88(page: Page) {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Pull requests" })).toBeVisible();
  await page.getByRole("button", { name: /northstar\/web-console #88/ }).click();
  await expect(page.locator(".pr-title")).toHaveText("Preserve query state across navigation");
}

const malicious = [
  "Safe **bold** text.",
  "<script>window.__pwned = 'script'</script>",
  "<img src=x onerror=\"window.__pwned = 'img'\">",
  "<a href=\"javascript:window.__pwned = 'href'\">raw js link</a>",
  "[markdown js link](javascript:window.__pwned='md')",
  "<a href=\"https://example.com/ok\" onclick=\"window.__pwned = 'click'\" style=\"color: red\">external link</a>",
  "<style>body { display: none }</style>",
  "<iframe src=\"https://example.com\"></iframe>",
  "<form action=\"https://example.com\"><input name=\"token\"></form>",
  "<svg><script>window.__pwned = 'svg'</script></svg>",
  "![tracking](https://example.com/pixel.png)",
].join("\n\n");

async function expectNeutralized(page: Page, container: Locator) {
  await expect(container.locator("strong")).toHaveText("bold");
  expect(await container.locator("script, img, iframe, style, form, input, svg").count()).toBe(0);
  const unsafe = await container.evaluate((root) => [...root.querySelectorAll("*")].flatMap((node) => [...node.attributes]
    .filter((attribute) => attribute.name.startsWith("on") || attribute.name === "style" || /^\s*javascript:/i.test(attribute.value))
    .map((attribute) => `${node.tagName}[${attribute.name}=${attribute.value}]`)));
  expect(unsafe).toEqual([]);
  const external = container.getByRole("link", { name: "external link" });
  await expect(external).toHaveAttribute("href", "https://example.com/ok");
  await expect(external).toHaveAttribute("rel", "noopener noreferrer");
  await expect(external).toHaveAttribute("target", "_blank");
  await expect(container.getByRole("link", { name: /js link/ })).toHaveCount(0);
  await container.getByText("raw js link").click();
  await container.getByText("markdown js link").click();
  expect(await page.evaluate(() => (window as unknown as { __pwned?: string }).__pwned)).toBeUndefined();
}

test("the PR summary renders Markdown", async ({ page }) => {
  await openWebConsole88(page);
  const summary = page.locator(".review-summary");
  await expect(summary.locator("strong")).toHaveText("regress");
  await expect(summary.locator("li")).toHaveCount(2);
  await expect(summary.locator("li code").first()).toHaveText("reconcileOrder");
  expect(await summary.evaluate((node) => node.tagName)).toBe("DIV");
});

test("finding cards show P-level severity as coloured text", async ({ page }) => {
  await openWebConsole88(page);
  const card = page.locator(".finding-card").first();
  await expect(card).toHaveAttribute("data-severity", "P1");
  await expect(card.locator(".sev")).toHaveText("P1 high");
  await expect(card.locator(".sev")).toHaveCSS("color", "rgb(255, 157, 66)");
});

test("the code tour renders headings and lists", async ({ page }) => {
  await openWebConsole88(page);
  await page.getByRole("tab", { name: "Tour" }).click();
  await page.getByRole("button", { name: "Generate code tour" }).click();
  const tour = page.locator(".tour-content");
  await expect(tour.getByRole("heading", { level: 2 })).toHaveText("PR #88 · northstar/web-console");
  // A file heading the diff also has becomes an anchor row that links into the diff (P1-04).
  const section = tour.locator(".tour-section[data-path='src/orders/reconcile.ts']");
  await expect(section.locator(".tour-section-head code")).toHaveText("src/orders/reconcile.ts");
  await expect(section.getByRole("button", { name: /View in diff/ })).toBeVisible();
  await expect(section.locator("ul > li")).toContainText("A retried order can be charged twice (P1, line 74)");
  expect(await tour.evaluate((node) => node.textContent)).not.toContain("##");
});

test("chat answers render Markdown and user messages stay plain text", async ({ page }) => {
  await openWebConsole88(page);
  await page.getByRole("tab", { name: "Chat" }).click();
  const chat = page.locator("#chat-panel-demo-1");
  await chat.getByLabel("Ask about this pull request").fill("**not bold** from the user");
  await chat.getByRole("button", { name: "Ask" }).click();
  await expect(chat.locator(".chat-message.user p")).toHaveText("**not bold** from the user");
  const answer = chat.locator(".chat-message.assistant .chat-answer");
  // Two summary bullets, then one bullet per finding.
  await expect(answer.locator("li")).toHaveCount(3);
  const finding = answer.locator("li").last();
  await expect(finding.locator("strong")).toHaveText("P1");
  await expect(finding.locator("code")).toHaveText("src/orders/reconcile.ts:74");
});

test("the diagram renders as an image, with the source available", async ({ page }) => {
  await openWebConsole88(page);
  const diagram = page.locator(".review-diagram");
  await expect(diagram.getByRole("heading", { name: "Change diagram" })).toBeVisible();
  const image = diagram.locator("img.diagram-image");
  await expect(image).toBeVisible({ timeout: 15_000 });
  await expect(image).toHaveAttribute("src", /^data:image\/svg\+xml/);
  const size = await image.evaluate(async (node: HTMLImageElement) => { await node.decode(); return { width: node.naturalWidth, height: node.naturalHeight }; });
  expect(size.width).toBeGreaterThan(100);
  expect(size.height).toBeGreaterThan(20);
  const svg = decodeURIComponent((await image.getAttribute("src"))!.replace(/^data:image\/svg\+xml;charset=utf-8,/, ""));
  expect(svg).toContain("reconcileOrder");
  expect(svg).not.toContain("<foreignObject");
  const enlarge = diagram.getByRole("button", { name: "Enlarge diagram" });
  await enlarge.click();
  const viewer = page.getByRole("dialog", { name: "Change diagram" });
  await expect(viewer.getByRole("img")).toHaveAttribute("src", (await image.getAttribute("src"))!);
  await viewer.getByLabel("Diagram zoom").selectOption("200");
  expect(await viewer.getByRole("region").evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(viewer).toBeHidden();
  await expect(enlarge).toBeFocused();
  await enlarge.click();
  await expect(viewer.getByLabel("Diagram zoom")).toHaveValue("100");
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(enlarge).toBeFocused();
  await diagram.getByText("Diagram source").click();
  await expect(diagram.locator("details pre")).toContainText("Retry queue");
  // The demo PR changes several files, so its summary diagram is a sequence diagram (P1-08).
  await expect(diagram.locator("details pre")).toContainText("sequenceDiagram");
  // The rendered diagram adds no inline styles or stylesheets to the page.
  expect(await page.locator("#root [style]").count()).toBe(0);
  expect(await page.evaluate(() => document.querySelectorAll('link[rel="stylesheet"], style').length)).toBe(1);
});

test("an invalid diagram falls back to its source", async ({ page }) => {
  await page.route("**/api/reviews/demo-1", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), diagram: "flowchart LR\n  A -->" } });
  });
  await openWebConsole88(page);
  const diagram = page.locator(".review-diagram");
  await expect(diagram.getByText("The diagram could not be rendered. Showing its source.")).toBeVisible({ timeout: 15_000 });
  await expect(diagram.locator("pre")).toHaveText("flowchart LR\n  A -->");
  await expect(diagram.locator("img")).toHaveCount(0);
  expect(await page.locator("body > [id^='dreview-diagram'], body > [id^='review-diagram']").count()).toBe(0);
});

test("draft tests render as highlighted code", async ({ page }) => {
  await openWebConsole88(page);
  const tests = page.locator(".review-draft-tests");
  await tests.getByText("Draft tests").click();
  const code = tests.locator("pre.code-block code.hljs");
  await expect(code).toContainText('it("reuses the order ID as the idempotency key on retry"');
  await expect(code.locator(".hljs-keyword").first()).toBeVisible();
  await expect(code.locator(".hljs-string").first()).toBeVisible();
  await expect(code.locator(".hljs-comment")).toHaveText("// one charge per order");
  const colors = await code.evaluate((node) => {
    const token = (name: string) => {
      const probe = document.createElement("span");
      probe.style.color = `var(${name})`;
      document.body.append(probe);
      const value = getComputedStyle(probe).color;
      probe.remove();
      return value;
    };
    return {
      keyword: getComputedStyle(node.querySelector(".hljs-keyword")!).color,
      expectedKeyword: token("--code-keyword"),
      string: getComputedStyle(node.querySelector(".hljs-string")!).color,
      expectedString: token("--code-string"),
    };
  });
  expect(colors.keyword).toBe(colors.expectedKeyword);
  expect(colors.string).toBe(colors.expectedString);
});

test("malicious Markdown in chat, tour and summary is neutralized", async ({ page }) => {
  await page.route("**/api/reviews/demo-1", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), summary: malicious } });
  });
  await page.route("**/api/reviews/demo-1/tour", (route) => route.fulfill({ json: { tour: malicious } }));
  await page.route("**/api/reviews/demo-1/chat", (route) => route.fulfill({ json: { answer: malicious } }));
  await openWebConsole88(page);

  await expectNeutralized(page, page.locator(".review-summary"));

  await page.getByRole("tab", { name: "Tour" }).click();
  await page.getByRole("button", { name: "Generate code tour" }).click();
  await expectNeutralized(page, page.locator(".tour-content"));

  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("button", { name: "Walk me through this PR" }).click();
  await expectNeutralized(page, page.locator(".chat-message.assistant .chat-answer"));
  await expect(page.locator("body")).toBeVisible();
});
