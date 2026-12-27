import { expect, test } from "@playwright/test";

// P1-10: the badge is a public image endpoint. It must answer with an SVG that
// carries the verdict and the count, and no path, title or source text.
test("the badge endpoint returns a cached SVG with the verdict and no source", async ({ request }) => {
  const response = await request.get("/badge/northstar/billing/142.svg");
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("image/svg+xml");
  expect(response.headers()["cache-control"]).toContain("max-age=60");
  const etag = response.headers()["etag"];
  expect(etag).toBeTruthy();

  const svg = await response.text();
  expect(svg).toContain("<svg");
  expect(svg).toContain(">opengreptile<");
  // The flagship demo review has three findings: two inline and one outside the diff (P1-03).
  expect(svg).toContain("P1 · 3 findings");
  expect(svg).not.toContain("reconcile");
  expect(svg).not.toContain("src/");
  expect(svg).not.toContain("orders");

  const cached = await request.get("/badge/northstar/billing/142.svg", { headers: { "if-none-match": etag! } });
  expect(cached.status()).toBe(304);
});

test("a clean review gets a clean badge and an unknown pull request is a 404", async ({ request }) => {
  const clean = await request.get("/badge/northstar/billing/139.svg");
  expect(clean.status()).toBe(200);
  expect(await clean.text()).toContain("clean");

  const missing = await request.get("/badge/northstar/billing/9999.svg");
  expect(missing.status()).toBe(404);
});
