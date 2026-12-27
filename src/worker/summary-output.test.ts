import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { publishReviewWith, type PublishClient } from "./github.ts";
import { defaultSummarySettings } from "../review/summary.ts";
import type { Job, StoredReview } from "./types.ts";

function job(head: string): Job {
  return {
    id: "job-1", generation: 1, owner: "acme", repo: "app", number: 7, head,
    installationId: 99, status: "completed", createdAt: Date.now(),
  } as unknown as Job;
}

/** A fake octokit surface that records the review bodies it is asked to post. */
function fakeClient(headSha: string) {
  const reviews: Array<Record<string, unknown>> = [];
  const client = {
    checks: {
      listCheckRuns: async () => ({ data: { check_runs: [] } }),
      createCheckRun: async () => ({ data: { id: 900 } }),
      updateCheckRun: async (payload: Record<string, unknown>) => ({ data: { id: Number(payload.check_run_id) } }),
    },
    listReviews: async () => [],
    listFiles: async function* () {
      yield { data: [] };
    },
    getPull: async () => ({
      data: {
        head: { sha: headSha }, base: { sha: "b".repeat(40) }, state: "open", draft: false,
        body: "", url: "https://github.com/acme/app/pull/7", number: 7,
      },
    }),
    createReview: async (payload: Record<string, unknown>) => {
      reviews.push(payload);
      return { data: { id: 1234 } };
    },
    updatePull: async () => ({ data: {} }),
  };
  return { client: client as unknown as PublishClient, reviews };
}

const unresolvedThread = {
  path: "src/checkout.ts",
  title: "Retry can double charge",
  url: "https://github.com/acme/app/pull/7#discussion_r42",
};

function review(overrides: Record<string, unknown> = {}): StoredReview {
  return {
    summary: "Adds retries to checkout.",
    verdict: "clean",
    confidence: 5,
    findings: [],
    outsideDiff: [],
    filesReviewed: 1,
    unresolved: [unresolvedThread],
    ...overrides,
  } as unknown as StoredReview;
}

describe("summary output through publishReviewWith", () => {
  it("lists unresolved findings inside the findings section, linked to their comments", async () => {
    const head = randomBytes(20).toString("hex");
    const s = fakeClient(head);
    await publishReviewWith(s.client, job(head), review(), async () => {});
    const body = String(s.reviews[0].body);
    const section = body.indexOf("<summary><h3>Important Files Changed</h3></summary>");
    const unresolved = body.indexOf("### Unresolved from earlier reviews");
    const close = body.indexOf("</details>", unresolved);
    expect(section).toBeGreaterThan(-1);
    expect(unresolved).toBeGreaterThan(section);
    expect(close).toBeGreaterThan(unresolved);
    expect(body).toContain(
      "- src/checkout.ts · [Retry can double charge](<https://github.com/acme/app/pull/7#discussion_r42>)",
    );
  });

  it("omits the unresolved list when the findings section is excluded", async () => {
    const head = randomBytes(20).toString("hex");
    const s = fakeClient(head);
    const settings = defaultSummarySettings();
    settings.sections.findings.enabled = false;
    await publishReviewWith(s.client, job(head), review({ summarySettings: settings }), async () => {});
    const body = String(s.reviews[0].body);
    expect(body).not.toContain("Unresolved from earlier reviews");
    expect(body).not.toContain("Retry can double charge");
  });
});
