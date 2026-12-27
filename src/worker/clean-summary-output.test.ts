import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { publishReviewWith, type PublishClient } from "./github.ts";
import { ReviewPolicy } from "../review/policy.ts";
import type { BlobEntry, Repository } from "../review/git.ts";
import type { SummarySettings } from "../review/summary.ts";
import type { Job, StoredReview } from "./types.ts";

// Publication records persist, so each run gets its own store and never writes to the worker's data.
const state = vi.hoisted(() => ({ dataDir: "" }));
vi.mock("./config.ts", () => ({
  get dataDir() { state.dataDir ||= mkdtempSync(join(tmpdir(), "og-clean-summary-")); return state.dataDir; },
  github: { success: false },
}));
afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

function job(head: string): Job {
  return {
    id: "job-1", generation: 1, owner: "acme", repo: "app", number: 7, head,
    installationId: 99, status: "completed", createdAt: Date.now(),
  } as unknown as Job;
}

// A repository fixture from one config file, read through the real policy loader.
async function summaryFor(settings: Record<string, unknown>): Promise<SummarySettings> {
  const text = JSON.stringify(settings);
  const tree = new Map<string, BlobEntry>([[".opengreptile/config.json", { path: ".opengreptile/config.json", oid: "config", size: Buffer.byteLength(text) } as BlobEntry]]);
  const repository = { blob: async () => text } as unknown as Repository;
  const policy = new ReviewPolicy();
  await policy.load(repository, tree);
  return policy.summary(["src/app.ts"]);
}

// A clean review with the diagram every section can render.
function clean(summarySettings?: SummarySettings): StoredReview {
  return {
    summary: "Clean.", verdict: "clean", confidence: 4, findings: [], outsideDiff: [], filesReviewed: 1,
    diagram: "sequenceDiagram\n  A->>B: call",
    ...(summarySettings ? { summarySettings } : {}),
  } as unknown as StoredReview;
}

/** A fake octokit surface that records the created review. */
function fakeClient(headSha: string) {
  const reviews: Array<{ body?: string; comments?: unknown[] }> = [];
  const client = {
    checks: {
      listCheckRuns: async () => ({ data: { check_runs: [] } }),
      createCheckRun: async () => ({ data: { id: 900 } }),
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
    createReview: async (payload: { body?: string; comments?: unknown[] }) => {
      reviews.push(payload);
      return { data: { id: 1234 } };
    },
    updatePull: async () => ({ data: {} }),
  };
  return { client: client as unknown as PublishClient, reviews };
}

async function publishClean(summarySettings?: SummarySettings) {
  const head = randomBytes(20).toString("hex");
  const s = fakeClient(head);
  await publishReviewWith(s.client, job(head), clean(summarySettings), async () => {}, {});
  expect(s.reviews).toHaveLength(1);
  return s.reviews[0]!;
}

describe("OUT-9 clean summary publication", () => {
  it("OUT-9 posts the confidence score in the clean summary body", async () => {
    const review = await publishClean();
    expect(review.body).toContain("<h3>Confidence Score: 4/5</h3>");
  });

  it("OUT-11 omits the confidence score when confidenceScoreSection is excluded", async () => {
    const review = await publishClean(await summaryFor({ confidenceScoreSection: { included: false } }));
    expect(review.body).not.toContain("Confidence Score");
  });

  it("OUT-12 renders the summary section as a plain heading when collapsible is false", async () => {
    const review = await publishClean(await summaryFor({ summarySection: { collapsible: false } }));
    expect(review.body).toContain("<h3>OpenGreptile Summary</h3>\n\nClean.");
    expect(review.body).not.toContain("<summary><h3>OpenGreptile Summary</h3></summary>");
  });

  it("OUT-29 wraps the summary in a closed details block when collapsible with defaultOpen false", async () => {
    const review = await publishClean(await summaryFor({ summarySection: { collapsible: true, defaultOpen: false } }));
    expect(review.body).toContain("<details>\n<summary><h3>OpenGreptile Summary</h3></summary>");
  });

  it("OUT-30 omits the important files table when findingsSection is excluded", async () => {
    const review = await publishClean(await summaryFor({ findingsSection: { included: false } }));
    expect(review.body).not.toContain("Important Files Changed");
  });

  it("OUT-31 wraps the confidence score in a closed details block when collapsible with defaultOpen false", async () => {
    const review = await publishClean(await summaryFor({ confidenceScoreSection: { collapsible: true, defaultOpen: false } }));
    expect(review.body).toContain("<details>\n<summary><h3>Confidence Score: 4/5</h3></summary>");
  });

  it("OUT-32 opens the sequence diagram details block when collapsible with defaultOpen true", async () => {
    const review = await publishClean(await summaryFor({ sequenceDiagramSection: { collapsible: true, defaultOpen: true } }));
    expect(review.body).toContain("<details open>\n<summary><h3>Sequence Diagram</h3></summary>");
  });

  it("OUT-33 builds the PR summary comment from the summary confidence and diagram sections", async () => {
    const review = await publishClean();
    expect(review.body).toContain("<h3>OpenGreptile Summary</h3>");
    expect(review.body).toContain("<h3>Confidence Score: 4/5</h3>");
    expect(review.body).toContain("<h3>Sequence Diagram</h3>");
  });

  it("OUT-39 posts the clean summary as a review with no inline comments", async () => {
    const review = await publishClean();
    expect(review.body).toContain("OpenGreptile Summary");
    expect(review.comments).toEqual([]);
  });

  it("OUT-50 omits the sequence diagram when sequenceDiagramSection is excluded", async () => {
    const review = await publishClean(await summaryFor({ sequenceDiagramSection: { included: false } }));
    expect(review.body).not.toContain("Sequence Diagram");
  });
});
