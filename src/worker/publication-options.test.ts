import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { publishReviewWith, reviewCheckFacts, type PublishClient } from "./github.ts";
import { defaultSummarySettings } from "../review/summary.ts";
import { ReviewPolicy } from "../review/policy.ts";
import type { Repository } from "../review/git.ts";
import type { Job, StoredReview } from "./types.ts";

// Publication records persist, so each run gets its own store and never writes to the worker's data.
const state = vi.hoisted(() => ({ dataDir: "" }));
vi.mock("./config.ts", () => ({
  get dataDir() { state.dataDir ||= mkdtempSync(join(tmpdir(), "og-publication-")); return state.dataDir; },
  github: { success: false },
}));
afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

const patch = "@@ -1,2 +1,3 @@\n export function reconcile() {\n+  return charge();\n }\n";

function job(head: string): Job {
  return {
    id: "job-1", generation: 1, owner: "acme", repo: "app", number: 7, head,
    installationId: 99, status: "completed", createdAt: Date.now(),
  } as unknown as Job;
}

function review(overrides: Partial<StoredReview> = {}): StoredReview {
  return {
    summary: "The changed flow can retry a charge.",
    verdict: "findings",
    confidence: 2,
    findings: [{
      path: "src/app.ts", line: 2, side: "RIGHT", severity: "P1",
      title: "Return type", body: "The caller expects a number.", suggestion: "  return 120;",
      suggestionIsReplacement: true,
    }],
    outsideDiff: [],
    filesReviewed: 1,
    summarySettings: defaultSummarySettings(),
    ...overrides,
  } as unknown as StoredReview;
}

/** A fake octokit surface: records check-run writes and review posts. */
function fakeClient(headSha: string, files: Array<{ filename: string; patch?: string }> = [{ filename: "src/app.ts", patch }]) {
  const checkCreates: Array<Record<string, unknown>> = [];
  const checkUpdates: Array<Record<string, unknown>> = [];
  const reviews: Array<Record<string, unknown> & { comments?: Array<{ body: string; path: string; line: number }> }> = [];
  const checks: Array<{ id: number; name: string; head_sha: string; status: string; conclusion: string | null }> = [];
  let nextCheckId = 900;
  let nextReviewId = 1234;
  const client = {
    checks: {
      listCheckRuns: async () => ({ data: { check_runs: checks } }),
      createCheckRun: async (payload: Record<string, unknown>) => {
        checkCreates.push(payload);
        const id = nextCheckId++;
        checks.push({
          id, name: String(payload.name), head_sha: String(payload.head_sha), status: "completed",
          conclusion: String(payload.conclusion),
        });
        return { data: { id } };
      },
      updateCheckRun: async (payload: Record<string, unknown>) => {
        checkUpdates.push(payload);
        return { data: { id: Number(payload.check_run_id) } };
      },
    },
    listReviews: async () => [],
    listFiles: async function* () {
      yield { data: files };
    },
    getPull: async (query: { pull_number?: number }) => ({
      data: {
        head: { sha: headSha }, base: { sha: "b".repeat(40) }, state: "open", draft: false,
        body: "", url: "https://github.com/acme/app/pull/7", number: query.pull_number,
      },
    }),
    createReview: async (payload: Record<string, unknown>) => {
      reviews.push(payload as (typeof reviews)[number]);
      return { data: { id: nextReviewId++ } };
    },
    updatePull: async () => ({ data: {} }),
  };
  return { client: client as unknown as PublishClient, checkCreates, checkUpdates, reviews };
}

describe("publication options", () => {
  let published = 0;
  let head = "";
  beforeEach(() => { head = String(++published).padStart(40, "a"); });

  it("OUT-21 hides the Files reviewed footer when hideFooter is true", async () => {
    const shown = fakeClient(head);
    await publishReviewWith(shown.client, job(head), review(), async () => {});
    expect(String(shown.reviews[0].body)).toContain("Files reviewed: 1");

    const other = "f".repeat(40);
    const hidden = fakeClient(other);
    await publishReviewWith(hidden.client, job(other), review({
      summarySettings: { ...defaultSummarySettings(), hideFooter: true },
    }), async () => {});
    expect(String(hidden.reviews[0].body)).not.toContain("Files reviewed");
    expect(String(hidden.reviews[0].body)).toContain("| src/app.ts | P1 Return type |");
  });

  it("OUT-25 posts the summary with an empty comments array when updateSummaryOnly is true", async () => {
    const s = fakeClient(head);
    await publishReviewWith(s.client, job(head), review({
      summarySettings: { ...defaultSummarySettings(), updateSummaryOnly: true },
    }), async () => {});
    expect(s.reviews).toHaveLength(1);
    expect(s.reviews[0].comments).toEqual([]);
    expect(String(s.reviews[0].body)).toContain("| src/app.ts | P1 Return type |");
  });

  it("OUT-25 keeps one inline comment per finding when updateSummaryOnly is unset", async () => {
    const s = fakeClient(head);
    await publishReviewWith(s.client, job(head), review(), async () => {});
    expect(s.reviews[0].comments).toHaveLength(1);
    expect(s.reviews[0].comments![0]).toMatchObject({ path: "src/app.ts", line: 2 });
  });

  it("FIX-14 carries the setting from dashboard defaults into the summary settings", async () => {
    const policy = new ReviewPolicy();
    await policy.load({} as Repository, new Map(), [{ fixWithAI: false }]);
    expect(policy.summary(["src/app.ts"]).fixWithAI).toBe(false);
  });

  it("FIX-14 leaves the fix prompt out of posted comments when fixWithAI is false", async () => {
    const shown = fakeClient(head);
    await publishReviewWith(shown.client, job(head), review(), async () => {});
    expect(shown.reviews[0].comments![0].body).toContain("Prompt To Fix With AI");

    const other = "d".repeat(40);
    const hidden = fakeClient(other);
    await publishReviewWith(hidden.client, job(other), review({
      summarySettings: { ...defaultSummarySettings(), fixWithAI: false },
    }), async () => {});
    expect(hidden.reviews[0].comments![0].body).not.toContain("Prompt To Fix With AI");
  });

  it("OUT-37 fails a clean review whose confidence is below requiredConfidenceScore", async () => {
    const facts = reviewCheckFacts({
      verdict: "clean", findings: [], outsideDiff: [], confidence: 2,
      summarySettings: { ...defaultSummarySettings(), requiredConfidenceScore: 3 },
    });
    expect(facts.conclusion).toBe("failure");
    expect(facts.title).toContain("below the required 3/5");
  });

  it("OUT-37 passes a clean review whose confidence meets requiredConfidenceScore", async () => {
    const facts = reviewCheckFacts({
      verdict: "clean", findings: [], outsideDiff: [], confidence: 3,
      summarySettings: { ...defaultSummarySettings(), requiredConfidenceScore: 3 },
    });
    expect(facts.conclusion).toBe("success");
  });

  it("OUT-37 publishes a failing check run for a clean review below requiredConfidenceScore", async () => {
    const s = fakeClient(head);
    await publishReviewWith(s.client, job(head), review({
      verdict: "clean", findings: [], confidence: 2,
      summarySettings: { ...defaultSummarySettings(), requiredConfidenceScore: 3 },
    }), async () => {});
    expect(s.checkCreates).toHaveLength(1);
    expect(s.checkCreates[0]).toMatchObject({ conclusion: "failure" });
  });

  it("OUT-38 places commentHeader above the finding title in the posted inline comment", async () => {
    const s = fakeClient(head);
    await publishReviewWith(s.client, job(head), review({
      summarySettings: { ...defaultSummarySettings(), commentHeader: "Team review note" },
    }), async () => {});
    expect(s.reviews[0].comments![0].body.startsWith("Team review note\n\n**P1 · Return type**\n\nThe caller expects a number.")).toBe(true);
  });

  it("OUT-38 posts the finding comment without a header when commentHeader is unset", async () => {
    const s = fakeClient(head);
    await publishReviewWith(s.client, job(head), review(), async () => {});
    expect(s.reviews[0].comments![0].body.startsWith("**P1 · Return type**\n\nThe caller expects a number.")).toBe(true);
  });
});
