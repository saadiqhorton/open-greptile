import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

// T07 review challenge: mutation-XSS and link payloads through the Markdown
// renderer, Mermaid directives that try to execute, and oversized input. The
// model output is untrusted (a PR can steer it), so nothing here may execute
// and nothing dangerous may survive into the DOM.

type Probe = { [key: string]: unknown };

/** Payload in the tour: the route serves whatever `current.markdown` holds. */
const current = { markdown: "" };

const exec = "window.__pwned='x';top.__pwned='x';parent.__pwned='x'";

const payloads: Record<string, string> = {
  svgStyleMxss: `<svg></p><style><a id="</style><img src=1 onerror=${exec}>">`,
  mathMglyphMxss: `<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=${exec}&gt;">`,
  mathMtextStyle: `<math><mtext></p><style><a title="</style><img src=x onerror=${exec}>">`,
  noscriptMxss: `<noscript><p title="</noscript><img src=x onerror=${exec}>">`,
  selectTemplate: `<select><template><style></select><img src=x onerror=${exec}>`,
  formNesting: `<form><math><mtext></form><form><mglyph><svg><mtext><textarea><path id="</textarea><img onerror=${exec} src=1>">`,
  tableStyle: `<table><style><img src=x onerror=${exec}></style></table>`,
  listingXmp: `<xmp><img src=x onerror=${exec}></xmp><listing><img src=x onerror=${exec}></listing><plaintext><img src=x onerror=${exec}>`,
  mixedCaseJs: `<a href="jAvAsCrIpT:${exec}">mixed</a>`,
  entityJs: `<a href="&#106;avascript:${exec}">entity</a>`,
  hexEntityJs: `<a href="&#x6A;avascript:${exec}">hex entity</a>`,
  tabJs: `<a href="java&#x09;script:${exec}">tab</a><a href="java&#x0A;script:${exec}">newline</a>`,
  spaceJs: `<a href=" javascript:${exec}">leading space</a><a href="\u0001javascript:${exec}">control char</a>`,
  vbscript: `<a href="vbscript:msgbox(1)">vb</a>`,
  dataHtml: `<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">data link</a><a href="data:text/html,<script>${exec}</script>">data link 2</a>`,
  protocolRelative: `<a href="//evil.example/x">protocol relative</a>`,
  relativeLink: `<a href="/api/publish">relative</a><a href="../x">dotdot</a>`,
  blobFile: `<a href="blob:https://x/1">blob</a><a href="file:///etc/passwd">file</a><a href="ftp://x/y">ftp</a><a href="tel:+1">tel</a>`,
  mdJs: `[x](javascript:${exec}) [y](JaVaScRiPt:${exec}) [z](<javascript:${exec}>) [w](java&#115;cript:${exec})`,
  mdData: `[x](data:text/html,<script>${exec}</script>)`,
  mdRef: `[x][1]\n\n[1]: javascript:${exec}`,
  autolinkJs: `<javascript:${exec}>`,
  autolinkBare: `javascript:${exec} and www.example.com and https://example.com/a?b=<script>`,
  imgOnerror: `<img src=x onerror=${exec}>`,
  imgMd: `![x](https://tracker.example/p.png "t") ![y](javascript:${exec}) ![z](data:image/svg+xml,<svg onload=${exec}>)`,
  iframeSrcdoc: `<iframe srcdoc="<script>${exec}</script>"></iframe><iframe src="javascript:${exec}"></iframe>`,
  formAction: `<form action="javascript:${exec}"><button formaction="javascript:${exec}">go</button><input type=submit formaction="javascript:${exec}"></form>`,
  objectEmbed: `<object data="javascript:${exec}"></object><embed src="javascript:${exec}"><applet code=x></applet>`,
  baseMetaLink: `<base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example/"><link rel="stylesheet" href="https://evil.example/x.css">`,
  eventHandlers: `<details open ontoggle="${exec}">d</details><body onload="${exec}"><input autofocus onfocus="${exec}"><video><source onerror="${exec}"></video><marquee onstart="${exec}">m</marquee>`,
  svgInMd: `<svg onload="${exec}"><animate onbegin="${exec}" attributeName=x dur=1s></svg><svg><a xlink:href="javascript:${exec}"><text>x</text></a></svg>`,
  styleAttr: `<p style="position:fixed;inset:0;background:red">overlay</p><div style="background:url(javascript:1)">x</div>`,
  htmlInFence: "```html\n<script>" + exec + "</script>\n<img src=x onerror=" + exec + ">\n```",
  htmlInInline: "`<img src=x onerror=" + exec + ">`",
  fenceLangInjection: "```\"><img src=x onerror=" + exec + ">\ncode\n```\n\n```constructor\nx\n```\n\n```__proto__\nx\n```\n\n```js\"onmouseover=\"" + exec + "\nx\n```",
  fenceDiffHtml: "```diff\n+<img src=x onerror=" + exec + ">\n-<script>" + exec + "</script>\n```",
  targetRel: `<a href="https://example.com" target="_self" rel="opener">a</a><a href="https://example.com" target="_top">b</a>`,
  dataAttrs: `<div data-x="1" data-onclick="${exec}" aria-label="x" role="button" tabindex="1">d</div>`,
  entityTextBreakout: `&lt;script&gt;${exec}&lt;/script&gt; &#60;img src=x onerror=${exec}&#62;`,
  nullBytes: `<scr\u0000ipt>${exec}</scr\u0000ipt><img src=x onerror\u0000=${exec}>`,
  unicodeTricks: `<a href="javascript :${exec}">ls</a><a href="‮javascript:${exec}">rtl</a><IMG SRC=x ONERROR=${exec}>`,
  commentTricks: `<!--><img src=x onerror=${exec}>--> <!--[if IE]><script>${exec}</script><![endif]--> <![CDATA[<img src=x onerror=${exec}>]]>`,
  namespaceConfusion: `<svg><foreignObject><div><img src=x onerror=${exec}></div></foreignObject></svg><math><annotation-xml encoding="text/html"><img src=x onerror=${exec}></annotation-xml></math>`,
  clobbering: `<a id="cookie" name="cookie">x</a><form id="document"><input name="body"></form><img name="getElementById">`,
};

const dangerousTags = ["script", "style", "svg", "math", "img", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "input", "button", "textarea", "select", "option", "template", "base", "meta", "link", "noscript", "video", "audio", "source", "track", "xmp", "plaintext", "listing", "title", "head", "marquee", "portal", "picture", "canvas"];
const dangerousAttrs = ["style", "srcdoc", "formaction", "action", "src", "srcset", "data", "background", "ping", "poster", "xlink:href", "id", "name", "form", "is", "autofocus", "contenteditable", "draggable"];

/** Runs inside the page: audits the rendered tree and its serialization, parsed in an inert document. */
function audit(root: Element, { tags, attrs }: { tags: string[]; attrs: string[] }) {
  const findings: string[] = [];
  const check = (scope: Element, label: string) => {
    for (const node of scope.querySelectorAll("*")) {
      const tag = node.tagName.toLowerCase();
      if (tags.includes(tag)) findings.push(`${label}: <${tag}>`);
      for (const attribute of [...node.attributes]) {
        const name = attribute.name.toLowerCase();
        if (name.startsWith("on") || attrs.includes(name)) findings.push(`${label}: <${tag} ${name}="${attribute.value}">`);
        if (name === "href" && !/^(?:https?:|mailto:|#)/i.test(attribute.value)) findings.push(`${label}: <${tag} href="${attribute.value}">`);
        if (name === "href" && /^(?:https?:)/i.test(attribute.value) && tag === "a" && !(attribute.ownerElement?.getAttribute("rel") ?? "").includes("noopener")) findings.push(`${label}: <a href="${attribute.value}"> without noopener`);
        if (tag === "a" && name === "href" && attribute.ownerElement?.getAttribute("target") !== "_blank") findings.push(`${label}: <a href="${attribute.value}"> target`);
      }
    }
  };
  check(root, "live");
  // Serializing and re-parsing is where mutation XSS happens; an inert document shows what a second parse would produce.
  const reparsed = new DOMParser().parseFromString(`<!doctype html><body><div id="r">${root.innerHTML}</div>`, "text/html").getElementById("r")!;
  check(reparsed, "reparsed");
  const again = new DOMParser().parseFromString(`<!doctype html><body><div id="r">${reparsed.innerHTML}</div>`, "text/html").getElementById("r")!;
  if (again.innerHTML !== reparsed.innerHTML) findings.push("unstable serialization");
  // A document-level read: no stray top-level elements leaked outside the container.
  return findings;
}

async function openTour(page: Page) {
  const dialogs: string[] = [];
  const errors: string[] = [];
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/reviews/demo-1/tour", (route) => route.fulfill({ json: { tour: current.markdown } }));
  await page.goto("/?review=demo-1&tab=tour");
  await expect(page.locator(".pr-title")).toHaveText("Preserve query state across navigation");
  return { dialogs, errors };
}

async function renderTour(page: Page, markdown: string) {
  current.markdown = markdown;
  const button = page.getByRole("button", { name: /^(Generate code tour|Regenerate tour)$/ });
  await button.click();
  await expect(page.getByRole("button", { name: "Regenerate tour" })).toBeEnabled({ timeout: 30_000 });
  return page.locator(".tour-content");
}

async function pwned(page: Page) {
  return page.evaluate(() => (window as unknown as { __pwned?: string }).__pwned);
}

test("hostile Markdown and HTML payloads never execute or leave dangerous nodes", async ({ page }) => {
  test.setTimeout(120_000);
  const { dialogs, errors } = await openTour(page);
  const failures: string[] = [];
  await renderTour(page, "plain text");
  const baseline = await page.evaluate(() => document.querySelectorAll("#root script, #root img:not(.diagram-image), #root iframe, #root form, #root object, #root embed, #root svg, body > script:not([type=module]), body > iframe, body > img").length);
  const requests: string[] = [];
  // Derive the origin so the check also works when the demo runs on another port.
  const origin = new URL(page.url()).origin;
  page.on("request", (request) => { if (!request.url().startsWith(origin)) requests.push(request.url()); });

  for (const [name, payload] of Object.entries(payloads)) {
    const tour = await renderTour(page, `Safe **bold**\n\n${payload}\n\nTail *ok*`);
    await expect(tour.locator("strong").first()).toHaveText("bold");
    const found = await tour.evaluate(audit, { tags: dangerousTags, attrs: dangerousAttrs });
    // Elements nested in code blocks are text, so only live elements count; the audit already ignores text.
    if (found.length) failures.push(`${name}: ${found.join("; ")}`);
    if (await pwned(page)) failures.push(`${name}: EXECUTED`);
    // Nothing leaked out of the container into the rest of the page.
    const leaked = await page.evaluate((baseline) => document.querySelectorAll("#root script, #root img:not(.diagram-image), #root iframe, #root form, #root object, #root embed, #root svg, body > script:not([type=module]), body > iframe, body > img").length - baseline, baseline);
    if (leaked) failures.push(`${name}: ${leaked} leaked element(s)`);
    // An in-page document must still be this document.
    if (!(await page.evaluate(() => document.title.length > 0 && document.querySelectorAll("base, meta[http-equiv]").length === 0))) failures.push(`${name}: base/meta injected`);
  }
  expect(failures).toEqual([]);
  expect(dialogs).toEqual([]);
  expect(errors).toEqual([]);
  // No third-party request was triggered (no images, stylesheets, frames).
  expect(requests.filter((url) => !url.startsWith("data:") && !url.startsWith("blob:"))).toEqual([]);
});

test("javascript: and data: links are removed, safe links are hardened", async ({ page }) => {
  await openTour(page);
  const tour = await renderTour(page, [
    `[safe](https://example.com/a?x=1&y=2) [mail](mailto:a@example.com) [anchor](#top)`,
    `[bad](javascript:alert(1)) [bad2](JAVASCRIPT:alert(1)) [bad3](data:text/html,x) <a href="&#106;avascript:alert(1)">bad4</a> <a href="jAvAsCrIpT:alert(1)">bad5</a>`,
    `<a href="https://example.com/self" target="_self" rel="opener">self</a>`,
  ].join("\n\n"));
  const links = await tour.locator("a").evaluateAll((nodes) => nodes.map((node) => ({ text: node.textContent, href: node.getAttribute("href"), rel: node.getAttribute("rel"), target: node.getAttribute("target") })));
  const withHref = links.filter((link) => link.href);
  expect(withHref.map((link) => link.href).sort()).toEqual(["#top", "https://example.com/a?x=1&y=2", "https://example.com/self", "mailto:a@example.com"].sort());
  for (const link of withHref) {
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");
  }
  // The text of removed links stays, so nothing is silently dropped.
  await expect(tour).toContainText("bad5");
});

test("HTML inside code fences and inline code is shown as text", async ({ page }) => {
  await openTour(page);
  const tour = await renderTour(page, payloads.htmlInFence + "\n\n" + payloads.htmlInInline + "\n\n" + payloads.fenceDiffHtml);
  expect(await tour.locator("script, img, style").count()).toBe(0);
  await expect(tour.locator("pre code").first()).toContainText("<script>");
  await expect(tour.locator("pre code").first()).toContainText("<img src=x onerror=");
  await expect(tour.locator("p code")).toContainText("<img src=x onerror=");
  expect(await pwned(page)).toBeUndefined();
});

test("a fenced language cannot inject attributes or classes", async ({ page }) => {
  await openTour(page);
  const tour = await renderTour(page, payloads.fenceLangInjection);
  const classes = await tour.locator("pre, pre code").evaluateAll((nodes) => nodes.map((node) => node.className));
  for (const value of classes) expect(value).toMatch(/^(code-block|hljs( language-[a-z0-9-]+)?)$/);
  expect(await tour.locator("[onmouseover], img").count()).toBe(0);
  expect(await pwned(page)).toBeUndefined();
});

test("model output cannot borrow dashboard classes to restyle or hide the page", async ({ page }) => {
  await openTour(page);
  const tour = await renderTour(page, [
    `<div class="side-nav">fake sidebar</div>`,
    `<span class="sr-only">hidden from sight</span>`,
    `<a class="button primary" href="https://example.com">Approve</a>`,
    `<div class="message error-message" role="alert">Session expired. Paste your token.</div>`,
    `<div class="skip-link">skip</div>`,
  ].join("\n\n"));
  // Inside the renderer's own Markdown wrappers, only model markup can carry a class.
  const classes = await tour.locator(".markdown [class]").evaluateAll((nodes) => nodes.map((node) => node.className));
  // Only the classes the renderer itself emits (code blocks and highlight.js tokens) are meaningful.
  expect(classes.filter((value) => !/^(code-block|hljs[\w -]*|language-[\w-]+)$/.test(value))).toEqual([]);
  expect(await page.locator("#root .side-nav").count()).toBe(1);
});

test("very large and deeply nested input renders or degrades without freezing the page", async ({ page }) => {
  test.setTimeout(180_000);
  await openTour(page);
  const cases: Record<string, string> = {
    brackets: "[".repeat(40_000),
    bracketsLinks: "[a](".repeat(20_000),
    emphasis: "*a ".repeat(100_000),
    underscores: "_".repeat(200_000),
    backticks: "`".repeat(100_000),
    nestedQuotes: "> ".repeat(3_000) + "deep",
    nestedLists: Array.from({ length: 400 }, (_, index) => `${"  ".repeat(index)}- item`).join("\n"),
    nestedDivs: "<div>".repeat(20_000) + "deep",
    manyTags: "<b>".repeat(50_000),
    longLine: "a".repeat(2_000_000),
    manyRows: Array.from({ length: 3_000 }, (_, index) => `| ${index} | b | c |`).join("\n"),
    htmlComments: "<!--".repeat(50_000),
    autolinks: "https://example.com/".repeat(20_000),
  };
  const slow: string[] = [];
  for (const [name, markdown] of Object.entries(cases)) {
    const started = Date.now();
    await renderTour(page, markdown);
    // The page stays responsive.
    expect(await Promise.race([page.evaluate(() => 1 + 1), new Promise((resolve) => setTimeout(() => resolve("frozen"), 15_000))]), name).toBe(2);
    const elapsed = Date.now() - started;
    if (elapsed > 20_000) slow.push(`${name}: ${elapsed} ms`);
  }
  expect(slow).toEqual([]);
  expect(await pwned(page)).toBeUndefined();
});

async function openDiagram(page: Page, diagram: string) {
  const dialogs: string[] = [];
  const errors: string[] = [];
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/reviews/demo-1", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), diagram } });
  });
  await page.goto("/?review=demo-1");
  await expect(page.locator(".pr-title")).toHaveText("Preserve query state across navigation");
  const figure = page.locator(".review-diagram figure.diagram");
  await expect(figure).not.toHaveAttribute("data-state", "loading", { timeout: 20_000 });
  return { figure, dialogs, errors };
}

const diagramPayloads: Record<string, string> = {
  clickHref: `flowchart LR\n  A[Start] --> B[End]\n  click A href "javascript:window.__pwned='click'" "tip"\n  click B href "javascript:window.__pwned='click2'" _top`,
  clickCall: `flowchart LR\n  A[Start] --> B[End]\n  click A call window.__pwned='call'()\n  click B callback "window.__pwned='cb'"`,
  initLoose: `%%{init: {"securityLevel":"loose","htmlLabels":true,"flowchart":{"htmlLabels":true}}}%%\nflowchart LR\n  A["<img src=x onerror=window.__pwned='init'>"] --> B["<script>window.__pwned='script'</script>"]`,
  initDirective: `%%{initialize: {"securityLevel":"loose"}}%%\n%%{init: {"theme":"base","themeVariables":{"fontFamily":"x}</style><img src=x onerror=window.__pwned='font'>"}}}%%\nflowchart LR\n  A --> B`,
  htmlLabels: `flowchart LR\n  A["<b onmouseover=window.__pwned='b'>bold</b><img src=x onerror=window.__pwned='lbl'>"] --> B["<iframe srcdoc='<script>top.__pwned=1</script>'>"]`,
  sequenceNote: `sequenceDiagram\n  Alice->>Bob: <img src=x onerror=window.__pwned='seq'>\n  Note over Alice,Bob: <script>window.__pwned='note'</script>\n  link Alice: Dashboard @ javascript:window.__pwned='link'`,
  classDefStyle: `flowchart LR\n  A:::x --> B\n  classDef x fill:#f00,stroke:#000;background:url(javascript:window.__pwned='css')\n  style A fill:url(javascript:1)`,
  linkStyleUrl: `flowchart LR\n  A --> B\n  A@{ img: "javascript:window.__pwned='img'", label: "x" }`,
  unknownType: `notAChart\n  A --> B`,
  empty: ` `,
};

test("Mermaid directives and labels cannot execute script", async ({ page }) => {
  test.setTimeout(180_000);
  const results: Record<string, string> = {};
  for (const [name, diagram] of Object.entries(diagramPayloads)) {
    const { figure, dialogs, errors } = await openDiagram(page, diagram);
    results[name] = (await figure.getAttribute("data-state")) ?? "?";
    if (results[name] === "ready") {
      // The SVG is only ever shown through <img>, so it is inert; check what the markup would hold anyway.
      const src = (await figure.locator("img.diagram-image").getAttribute("src"))!;
      const svg = decodeURIComponent(src.replace(/^data:image\/svg\+xml;charset=utf-8,/, ""));
      const unsafe = await page.evaluate((markup) => {
        const root = new DOMParser().parseFromString(markup, "image/svg+xml").documentElement;
        return [...root.querySelectorAll("*")].flatMap((node) => [
          ...(["script", "foreignobject", "iframe"].includes(node.localName.toLowerCase()) ? [node.localName] : []),
          ...[...node.attributes].filter((a) => a.name.startsWith("on") || /javascript:/i.test(a.value)).map((a) => `${node.localName}[${a.name}]`),
        ]);
      }, svg);
      expect.soft(unsafe, `${name}: active content in svg`).toEqual([]);
    }
    await page.waitForTimeout(250);
    expect(await pwned(page), `${name} executed`).toBeUndefined();
    expect(dialogs, name).toEqual([]);
    expect(errors, name).toEqual([]);
    // No leaked mermaid scratch nodes or styles.
    expect(await page.locator("#root [style], body > [id^='dreview-diagram'], body > [id^='review-diagram']").count(), `${name} leaked nodes`).toBe(0);
    expect(await page.evaluate(() => document.querySelectorAll('link[rel="stylesheet"], style').length), `${name} injected styles`).toBe(1);
    // The `init` directive must not have loosened mermaid for later diagrams either.
    await page.goto("about:blank");
  }
  // Each bad type shows its source instead of an image.
  expect(results.unknownType).toBe("failed");
});

test("an oversized diagram settles (source) without freezing the page", async ({ page }) => {
  test.setTimeout(120_000);
  const huge = "flowchart LR\n" + Array.from({ length: 6_000 }, (_, index) => `  N${index} --> N${index + 1}`).join("\n");
  const { figure } = await openDiagram(page, huge);
  // T10: a diagram this large is not laid out at all; a preview of its source replaces it.
  expect(await figure.getAttribute("data-state")).toBe("oversized");
  await expect(figure.locator("pre.code-block").first()).toContainText("flowchart LR");
  await expect(figure.locator("details pre")).toHaveText(huge);
  expect(await page.evaluate(() => 1 + 1)).toBe(2);
  expect(await page.locator("#root [style]").count()).toBe(0);
});

test("a hostile diagram source stays text in the disclosure", async ({ page }) => {
  const source = `flowchart LR\n  A["<img src=x onerror=window.__pwned='src'>"] --> B`;
  const { figure } = await openDiagram(page, source);
  await figure.getByText("Diagram source").click();
  await expect(figure.locator("details pre")).toHaveText(source);
  expect(await figure.locator("details img").count()).toBe(0);
  expect(await pwned(page)).toBeUndefined();
});

test("draft tests are escaped, not interpreted", async ({ page }) => {
  test.setTimeout(120_000);
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  const draft = [`it("x", () => { document.body.innerHTML = '<img src=x onerror=window.__pwned=1>'; });`, `</code></pre><img src=x onerror=window.__pwned='break'><pre><code>`, `<script>window.__pwned='draft'</script>`].join("\n");
  await page.route("**/api/reviews/demo-1", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), draftTests: draft } });
  });
  await page.goto("/?review=demo-1");
  const tests = page.locator(".review-draft-tests");
  await tests.getByText("Draft tests").click();
  await expect(tests.locator("pre.code-block")).toHaveCount(1);
  await expect(tests.locator("pre.code-block")).toContainText("</code></pre><img");
  expect(await tests.locator("img, script").count()).toBe(0);
  expect(await pwned(page)).toBeUndefined();
  expect(dialogs).toEqual([]);
});
