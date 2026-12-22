import { expect, test } from "@playwright/test";

// A job claimed again keeps its last attempt's errorCode. The review page showed
// "Review could not complete" next to a Live tab that said Running; only a job that
// stopped has failed.
test("a review being retried says so instead of showing the last attempt as a failure", async ({ page }) => {
  await page.route("**/api/history?*", async (route) => {
    const response = await route.fetch();
    const history = await response.json();
    Object.assign(history.jobs.find((job: { id: string }) => job.id === "demo-1"), {
      status: "running", attempts: 3, errorCode: "review_failed",
    });
    await route.fulfill({ response, json: history });
  });
  await page.goto("/?review=demo-1");
  await expect(page.getByRole("status").filter({ hasText: "Retrying · the last attempt ended with review failed" })).toBeVisible();
  await expect(page.getByText("Review could not complete")).toHaveCount(0);
});

test("a review that stopped still shows why it could not complete", async ({ page, request }) => {
  const history = await (await request.get("/api/history?limit=50")).json() as { jobs: Array<{ id: string; status: string }> };
  const failed = history.jobs.find((job) => job.status === "failed");
  expect(failed, "the demo history has a failed job").toBeTruthy();
  await page.goto(`/?review=${failed!.id}`);
  await expect(page.getByRole("alert").filter({ hasText: "Review could not complete · provider unavailable" })).toBeVisible();
});
