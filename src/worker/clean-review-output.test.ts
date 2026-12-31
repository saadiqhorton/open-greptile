import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { publishReviewWith, reviewCheckFacts, type PublishClient } from "./github.ts";
import { defaultSummarySettings } from "../review/summary.ts";
import type { Job, StoredReview } from "./types.ts";

function job(head: string): Job {
  return {
    id: "job-1", generation: 1, owner: "acme", repo: "app", number: 7, head,
    installationId: 99, status: "completed", createdAt: Date.now(),
  } as unknown as Job;
}

function clean(confidence: number): StoredReview {
  return { summary: "Clean.", verdict: "clean", confidence, findings: [], outsideDiff: [] } as unknown as StoredReview;
}

/** A fake octokit surface that records the check-run writes. */
function fakeClient(headSha: string) {
  const checkCreates: Array<Record<string, unknown>> = [];
  const checks: Array<{ id: number; name: string; head_sha: string }> = [];
  let nextCheckId = 900;
  const client = {
    checks: {
      listCheckRuns: async () => ({ data: { check_runs: checks } }),
      createCheckRun: async (payload: Record<string, unknown>) => {
        checkCreates.push(payload);
        const id = nextCheckId++;
        checks.push({ id, name: String(payload.name), head_sha: String(payload.head_sha) });
        return { data: { id } };
      },
      updateCheckRun: async () => ({ data: {} }),
    },
    listReviews: async () => [],
    listFiles: async function* () {
      yield { data: [] };
    },
    getPull: async (query: { pull_number?: number }) => ({
      data: {
        head: { sha: headSha }, base: { sha: "b".repeat(40) }, state: "open", draft: false,
        body: "", url: "https://github.com/acme/app/pull/7", number: query.pull_number,
      },
    }),
    createReview: async () => ({ data: { id: 1234 } }),
    updatePull: async () => ({ data: {} }),
  };
  return { client: client as unknown as PublishClient, checkCreates };
}

describe("OUT-10 clean review confidence output", () => {
  it("OUT-10 names the confidence label and suggested action in the clean check run", async () => {
    const head = randomBytes(20).toString("hex");
    const s = fakeClient(head);
    await publishReviewWith(s.client, job(head), clean(5), async () => {}, { statusCheck: true });
    expect(s.checkCreates).toHaveLength(1);
    const output: unknown = s.checkCreates[0]!.output;
    const summary = output && typeof output === "object" && "summary" in output ? String(output.summary) : "";
    expect(summary).toContain("Confidence 5/5");
    expect(summary).toContain("Production ready");
    expect(summary).toContain("merge");
  });

  it("OUT-10 gives each score its own label and action", () => {
    const low = reviewCheckFacts({ verdict: "clean", findings: [], outsideDiff: [], confidence: 4 }).summary;
    expect(low).toContain("Confidence 4/5");
    expect(low).toContain("Minor polish needed");
    expect(low).toContain("merge after small fixes");
  });

  it("OUT-37 fails an incomplete review whose confidence is below requiredConfidenceScore", () => {
    const facts = reviewCheckFacts({
      verdict: "incomplete", findings: [], outsideDiff: [], confidence: 1,
      summarySettings: { ...defaultSummarySettings(), requiredConfidenceScore: 3 },
    });
    expect(facts.conclusion).toBe("failure");
    expect(facts.title).toContain("below the required 3/5");
  });
});
