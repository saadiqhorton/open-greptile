import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installedRepositoriesWith, postSkipCommentWith, publishReviewWith, reviewCheckName,
  type InstalledRepositoriesClient, type PublishClient, type SkipCommentClient,
} from "./github.ts";
import type { Repository } from "../review/git.ts";
import { ReviewPolicy } from "../review/policy.ts";
import type { Job, StoredReview } from "./types.ts";
import { repositoryIdFor } from "./api-v1/routes.ts";

function job(head: string): Job {
  return {
    id: "job-1", generation: 1, owner: "acme", repo: "app", number: 7, head,
    installationId: 99, status: "completed", createdAt: Date.now(),
  } as unknown as Job;
}

function clean(): StoredReview {
  return { summary: "Clean.", verdict: "clean", confidence: 5, findings: [], outsideDiff: [] } as unknown as StoredReview;
}

/** A fake octokit surface: records check-run writes and review posts. */
function fakeClient(headSha: string) {
  const checkCreates: Array<Record<string, unknown>> = [];
  const checkUpdates: Array<Record<string, unknown>> = [];
  const reviews: Array<Record<string, unknown>> = [];
  const checks: Array<{ id: number; name: string; head_sha: string; status: string; conclusion: string | null }> = [];
  let nextCheckId = 900;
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
      yield { data: [] };
    },
    getPull: async (query: { pull_number?: number }) => ({
      data: {
        head: { sha: headSha }, base: { sha: "b".repeat(40) }, state: "open", draft: false,
        body: "", url: "https://github.com/acme/app/pull/7", number: query.pull_number,
      },
    }),
    createReview: async (payload: Record<string, unknown>) => {
      reviews.push(payload);
      return { data: { id: 1234 } };
    },
    updatePull: async () => ({ data: {} }),
  };
  return { client: client as unknown as PublishClient, checkCreates, checkUpdates, reviews };
}

describe("status toggles", () => {
  it("defaults the status check on and the status comment off when nothing is configured", async () => {
    const policy = new ReviewPolicy();
    await policy.load({} as Repository, new Map());
    expect(policy.statusCheck()).toBe(true);
    expect(policy.statusCommentsEnabled()).toBe(false);
  });

  it("resolves the status comment toggle from dashboard defaults", async () => {
    const policy = new ReviewPolicy();
    await policy.load({} as Repository, new Map(), [{ statusCommentsEnabled: true, statusCheck: false }]);
    expect(policy.statusCommentsEnabled()).toBe(true);
    expect(policy.statusCheck()).toBe(false);
  });

  it("posts the OpenGreptile check run on publish when the status check is on", async () => {
    const head = randomBytes(20).toString("hex");
    const s = fakeClient(head);
    await publishReviewWith(s.client, job(head), clean(), async () => {}, { statusCheck: true });
    expect(s.checkCreates).toHaveLength(1);
    expect(s.checkCreates[0]).toMatchObject({ name: reviewCheckName, head_sha: head, conclusion: "success" });
  });

  it("skips the OpenGreptile check run on publish when the status check is off", async () => {
    const head = randomBytes(20).toString("hex");
    const s = fakeClient(head);
    const id = await publishReviewWith(s.client, job(head), clean(), async () => {}, { statusCheck: false });
    expect(id).toBe(1234);
    expect(s.reviews).toHaveLength(1);
    expect(s.checkCreates).toHaveLength(0);
    expect(s.checkUpdates).toHaveLength(0);
  });
});

type FakeComment = { id: number; body: string; user: { login: string } };

/** A fake issue-comment surface: records every call so a test can count writes. */
function fakeSkipClient(seed: FakeComment[] = []) {
  const comments = [...seed];
  const calls = { list: 0, create: [] as Array<Record<string, unknown>>, update: [] as Array<Record<string, unknown>> };
  let nextId = 500;
  const client: SkipCommentClient = {
    listComments: async () => {
      calls.list++;
      return comments.map((comment) => ({ ...comment }));
    },
    createComment: async (payload) => {
      const record = payload as { body: string };
      calls.create.push(payload as Record<string, unknown>);
      comments.push({ id: nextId++, body: record.body, user: { login: "open-greptile[bot]" } });
      return { data: {} };
    },
    updateComment: async (payload) => {
      const record = payload as { comment_id: number; body: string };
      calls.update.push(payload as Record<string, unknown>);
      const target = comments.find((comment) => comment.id === record.comment_id);
      if (target) target.body = record.body;
      return { data: {} };
    },
  };
  return { client, comments, calls };
}

describe("skip comment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("posts one status comment with a hidden head marker when enabled", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", "open-greptile[bot]");
    const head = randomBytes(20).toString("hex");
    const s = fakeSkipClient();
    expect(await postSkipCommentWith(s.client, job(head), "no reviewable files", { enabled: true })).toBe(true);
    expect(s.comments).toHaveLength(1);
    expect(s.comments[0]!.body).toBe(`<!-- open-greptile-skip:${head} -->\nOpenGreptile skipped this review: no reviewable files.`);
  });

  it("treats an omitted enabled option as on, matching the caller's gate", async () => {
    const head = randomBytes(20).toString("hex");
    const s = fakeSkipClient();
    expect(await postSkipCommentWith(s.client, job(head), "filtered")).toBe(true);
    expect(s.comments).toHaveLength(1);
  });

  it("makes no API call at all when disabled", async () => {
    const head = randomBytes(20).toString("hex");
    const s = fakeSkipClient();
    expect(await postSkipCommentWith(s.client, job(head), "no reviewable files", { enabled: false })).toBe(false);
    expect(s.calls.list).toBe(0);
    expect(s.calls.create).toHaveLength(0);
    expect(s.calls.update).toHaveLength(0);
    expect(s.comments).toHaveLength(0);
  });

  it("posts at most once per head across repeat runs", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", "open-greptile[bot]");
    const head = randomBytes(20).toString("hex");
    const s = fakeSkipClient();
    expect(await postSkipCommentWith(s.client, job(head), "filtered")).toBe(true);
    expect(await postSkipCommentWith(s.client, job(head), "filtered")).toBe(false);
    expect(await postSkipCommentWith(s.client, job(head), "filtered")).toBe(false);
    expect(s.comments).toHaveLength(1);
    expect(s.calls.create).toHaveLength(1);
    expect(s.calls.update).toHaveLength(0);
  });

  it("updates the existing bot comment in place for a new head instead of adding a second one", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", "open-greptile[bot]");
    const first = randomBytes(20).toString("hex");
    const next = randomBytes(20).toString("hex");
    const s = fakeSkipClient();
    await postSkipCommentWith(s.client, job(first), "filtered");
    const existingId = s.comments[0]!.id;
    expect(await postSkipCommentWith(s.client, job(next), "no reviewable files")).toBe(true);
    expect(s.comments).toHaveLength(1);
    expect(s.calls.update).toHaveLength(1);
    expect(s.calls.update[0]).toMatchObject({ comment_id: existingId });
    expect(s.comments[0]!.body).toBe(`<!-- open-greptile-skip:${next} -->\nOpenGreptile skipped this review: no reviewable files.`);
  });

  it("ignores a skip marker written by another account when the bot login is configured", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", "open-greptile[bot]");
    const head = randomBytes(20).toString("hex");
    const impostor: FakeComment = { id: 7, body: `<!-- open-greptile-skip:${randomBytes(20).toString("hex")} -->\nforged`, user: { login: "someone" } };
    const s = fakeSkipClient([impostor]);
    expect(await postSkipCommentWith(s.client, job(head), "filtered")).toBe(true);
    expect(s.calls.update).toHaveLength(0);
    expect(s.calls.create).toHaveLength(1);
    expect(s.comments.find((comment) => comment.id === 7)!.body).toBe(impostor.body);
  });
});

describe("installed repositories", () => {
  it("maps GitHub records to owner, repo and the numeric repository id the /v1 routes read", async () => {
    const seen: object[] = [];
    const client: InstalledRepositoriesClient = {
      listRepos: async (query) => {
        seen.push(query);
        return [{ id: 123456, name: "app", owner: { login: "acme" } }, { id: 99, name: "docs", owner: { login: "acme" } }];
      },
    };
    const entries = await installedRepositoriesWith(client);
    expect(seen).toEqual([{ per_page: 100 }]);
    expect(entries).toEqual([
      { owner: "acme", repo: "app", repositoryId: 123456 },
      { owner: "acme", repo: "docs", repositoryId: 99 },
    ]);
    expect(repositoryIdFor(entries[0]!)).toBe("123456");
  });
});
