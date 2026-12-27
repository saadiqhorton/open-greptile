import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishReviewWith, reviewCheckName, type PublishClient } from "./github.ts";
import type { Job, StoredReview } from "./types.ts";

// Publication records persist, so this run has its own store and every test its own head.
const state = vi.hoisted(() => ({ dataDir: "" }));
vi.mock("./config.ts", () => ({
  get dataDir() { state.dataDir ||= mkdtempSync(join(tmpdir(), "og-check-run-")); return state.dataDir; },
  github: { success: false },
}));
afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));
let published = 0;
let head = "";
beforeEach(() => { head = String(++published).padStart(40, "a"); });

function job(): Job {
  return {
    id: "job-1", generation: 1, owner: "acme", repo: "app", number: 7, head,
    installationId: 99, status: "completed", createdAt: Date.now(),
  } as unknown as Job;
}

function clean(): StoredReview {
  return { summary: "Clean.", verdict: "clean", confidence: 5, findings: [], outsideDiff: [] } as unknown as StoredReview;
}

/** A fake octokit surface that records check-run creates and review posts. */
function fakeClient(createFailure?: { status: number }) {
  const checkCreates: Array<Record<string, unknown>> = [];
  const reviews: Array<Record<string, unknown>> = [];
  const client = {
    checks: {
      listCheckRuns: async () => ({ data: { check_runs: [] } }),
      createCheckRun: async (payload: Record<string, unknown>) => {
        if (createFailure) throw Object.assign(new Error("Resource not accessible by integration"), createFailure);
        checkCreates.push(payload);
        return { data: { id: 900 } };
      },
      updateCheckRun: async () => ({ data: { id: 900 } }),
    },
    listReviews: async () => [],
    listFiles: async function* () {
      yield { data: [] };
    },
    getPull: async (query: { pull_number?: number }) => ({
      data: {
        head: { sha: head }, base: { sha: "b".repeat(40) }, state: "open", draft: false,
        body: "", url: "https://github.com/acme/app/pull/7", number: query.pull_number,
      },
    }),
    createReview: async (payload: Record<string, unknown>) => {
      reviews.push(payload);
      return { data: { id: 1234 } };
    },
    updatePull: async () => ({ data: {} }),
  };
  return { client: client as unknown as PublishClient, checkCreates, reviews };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OpenGreptile check run parity (OUT-35, OUT-47)", () => {
  it("OUT-35 reports a clean review as a completed success check named OpenGreptile when statusCheck is unset", async () => {
    const s = fakeClient();
    await expect(publishReviewWith(s.client, job(), clean(), async () => {}, {})).resolves.toBe(1234);
    expect(s.checkCreates).toHaveLength(1);
    expect(s.checkCreates[0]).toMatchObject({
      name: reviewCheckName, head_sha: head, status: "completed", conclusion: "success",
    });
    expect(reviewCheckName).toBe("OpenGreptile");
  });

  it("OUT-47 creates no check run when statusCheck is turned off and still publishes the review", async () => {
    const s = fakeClient();
    await expect(publishReviewWith(s.client, job(), clean(), async () => {}, { statusCheck: false })).resolves.toBe(1234);
    expect(s.reviews).toHaveLength(1);
    expect(s.checkCreates).toEqual([]);
  });

  it("OUT-47 skips the check run with a warning when the token cannot write checks and keeps the review", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = fakeClient({ status: 403 });
    await expect(publishReviewWith(s.client, job(), clean(), async () => {}, { statusCheck: true })).resolves.toBe(1234);
    expect(s.reviews).toHaveLength(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("acme/app#7");
  });
});
