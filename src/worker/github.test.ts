import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fileChangedBetween, fileChangedSince, isRetryableGitHubError, rerunNotApplied, rerunRejected, previousDiscussion, priorFindingTitle, publishReviewWith, pullMergeStatusWith,
  reviewCheckFacts, reviewCheckName, supersedeReviewCheck, syncSummaryDescriptionWith, upsertReviewCheck, WorkerError,
  type MergeStatusClient, type PriorDiscussionClient, type PublishClient,
} from "./github.ts";
import { defaultSummarySettings } from "../review/summary.ts";
import type { Job, StoredReview } from "./types.ts";

const patch = "@@ -1,2 +1,3 @@\n export function reconcile() {\n+  return charge();\n }\n";

describe('GitHub retry classification', () => {
  it('retries network failures, 429, and server errors, but not client errors', () => {
    expect(isRetryableGitHubError(new Error('socket hang up'))).toBe(true);
    for (const status of [429, 500, 502]) expect(isRetryableGitHubError({ status })).toBe(true);
    for (const status of [400, 401, 403, 404, 422]) expect(isRetryableGitHubError({ status })).toBe(false);
  });

  it('retries 403 responses with GitHub rate-limit signals only', () => {
    expect(isRetryableGitHubError({ status: 403, response: { headers: { 'x-ratelimit-remaining': '0' } } })).toBe(true);
    expect(isRetryableGitHubError({ status: 403, response: { headers: { 'Retry-After': '60' } } })).toBe(true);
    expect(isRetryableGitHubError({ status: 403, response: { data: { message: 'You have exceeded a secondary rate limit.' } } })).toBe(true);
    expect(isRetryableGitHubError({ status: 403, message: 'API rate limit exceeded for this installation.' })).toBe(true);
    expect(isRetryableGitHubError({ status: 403, response: { data: { message: 'Resource not accessible by integration' } } })).toBe(false);
  });

  it('applies the same classification to pulls.get failures', async () => {
    for (const [status, retry] of [[429, true], [503, true], [401, false], [403, false], [404, false]] as const) {
      const head = randomBytes(20).toString('hex');
      const s = stub({ head });
      s.client.getPull = async () => { throw Object.assign(new Error(`HTTP ${status}`), { status }); };
      await expect(publishReviewWith(s.client, job(head), review(), async () => {}))
        .rejects.toMatchObject<Partial<WorkerError>>({ code: 'github_failed', retry });
    }
  });

  it('keeps pulls.get retryable when GitHub returns a rate-limit 403', async () => {
    const head = randomBytes(20).toString('hex');
    const s = stub({ head });
    s.client.getPull = async () => {
      throw Object.assign(new Error('Forbidden'), {
        status: 403,
        response: { headers: { 'x-ratelimit-remaining': '0' }, data: { message: 'API rate limit exceeded' } },
      });
    };
    await expect(publishReviewWith(s.client, job(head), review(), async () => {}))
      .rejects.toMatchObject<Partial<WorkerError>>({ code: 'github_failed', retry: true });
  });
});

function job(head: string): Job {
  return {
    id: "job-1", generation: 1, owner: "acme", repo: "app", number: 7, head,
    installationId: 99, status: "completed", createdAt: Date.now(),
  };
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
  };
}

interface Stub {
  client: PublishClient;
  created: Array<Record<string, unknown> & { comments?: Array<{ body: string }> }>;
  updated: Array<{ body?: string }>;
  pull: { body: string };
  /** Check runs the stub GitHub already knows about, and the calls made to it. */
  checks: Array<{ id: number; name: string; head_sha: string; status: string; conclusion: string | null }>;
  checkCreates: Array<Record<string, unknown>>;
  checkUpdates: Array<Record<string, unknown>>;
}

function stub(options: { head: string; body?: string; draft?: boolean; prior?: Array<{ id: number; body: string; user: { login: string } }>; files?: Array<{ filename: string; patch?: string }> }): Stub {
  const created: Stub["created"] = [];
  const updated: Stub["updated"] = [];
  const checks: Stub["checks"] = [];
  const checkCreates: Stub["checkCreates"] = [];
  const checkUpdates: Stub["checkUpdates"] = [];
  const pull = { body: options.body ?? "" };
  let nextId = 1234;
  let nextCheckId = 900;
  return {
    created,
    updated,
    pull,
    checks,
    checkCreates,
    checkUpdates,
    client: {
      checks: {
        listCheckRuns: async () => ({ data: { check_runs: checks } }),
        createCheckRun: async (payload) => {
          checkCreates.push(payload as Record<string, unknown>);
          const record = {
            id: nextCheckId++, name: String((payload as { name: string }).name),
            head_sha: String((payload as { head_sha: string }).head_sha), status: "completed",
            conclusion: String((payload as { conclusion: string }).conclusion),
          };
          checks.push(record);
          return { data: { id: record.id } };
        },
        updateCheckRun: async (payload) => {
          checkUpdates.push(payload as Record<string, unknown>);
          const id = Number((payload as { check_run_id: number }).check_run_id);
          const record = checks.find((run) => run.id === id);
          if (record) record.conclusion = (payload as { conclusion?: string }).conclusion ?? record.conclusion;
          return { data: { id } };
        },
      },
      listReviews: async () => options.prior ?? [],
      listFiles: async function* () {
        yield { data: options.files ?? [{ filename: "src/app.ts", patch }] };
      },
      getPull: async () => ({
        data: {
          head: { sha: options.head }, base: { sha: "b".repeat(40) }, state: "open", draft: options.draft ?? false,
          body: pull.body, url: "https://github.com/acme/app/pull/7",
        },
      }),
      createReview: async (payload) => {
        created.push(payload as Stub["created"][number]);
        return { data: { id: nextId++ } };
      },
      updatePull: async (payload) => {
        const body = (payload as { body?: string }).body;
        updated.push({ body });
        if (body !== undefined) pull.body = body;
        return { data: {} };
      },
    },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("previous-finding titles (P1-05)", () => {
  it("reads both a P-level header and a legacy header", () => {
    expect(priorFindingTitle("**P1 · A retried order can be charged twice**\n\nBody.")).toBe("A retried order can be charged twice");
    expect(priorFindingTitle("**CRITICAL · Old header**")).toBe("Old header");
    expect(priorFindingTitle("plain text")).toBeUndefined();
  });
});

describe("publishing the review body (P1-06, P1-09)", () => {
  it("posts a summary table, suggestion block and prompt for a changed line", async () => {
    const head = randomBytes(20).toString("hex");
    const s = stub({ head });
    const id = await publishReviewWith(s.client, job(head), review(), async () => {});

    expect(id).toBe(1234);
    const [payload] = s.created;
    expect(payload.event).toBe("COMMENT");
    expect(payload.commit_id).toBe(head);
    expect(String(payload.body)).toContain(`<!-- open-greptile:${head} -->`);
    expect(String(payload.body)).toContain("<summary><h3>OpenGreptile Summary</h3></summary>");
    expect(String(payload.body)).toContain("<h3>Confidence Score: 2/5</h3>");
    expect(String(payload.body)).toContain("| Filename | Overview |");
    expect(String(payload.body)).toContain("| src/app.ts | P1 Return type |");
    expect(payload.comments).toHaveLength(1);
    expect(payload.comments![0]).toMatchObject({ path: "src/app.ts", line: 2, side: "RIGHT" });
    expect(payload.comments![0].body)
      .toContain("**P1 · Return type**\n\nThe caller expects a number.\n\n```suggestion\n  return 120;\n```");
    expect(payload.comments![0].body).toContain("<details><summary>Prompt To Fix With AI</summary>");
    expect(payload.comments![0].body).toContain("Path: src/app.ts\nLine: 2");
    expect(s.updated).toHaveLength(0);
  });

  it("keeps a multi-line suggestion as text in the published comment", async () => {
    const head = randomBytes(20).toString("hex");
    const s = stub({ head });
    const multi = review({
      findings: [{
        path: "src/app.ts", line: 2, side: "RIGHT", severity: "P2",
        title: "Return type", body: "The caller expects a number.",
        suggestion: "  return 120;\n  // and a comment", suggestionIsReplacement: true,
      }],
    });
    await publishReviewWith(s.client, job(head), multi, async () => {});
    const body = s.created[0].comments![0].body;
    expect(body).toContain("**Suggested fix**");
    expect(body).not.toContain("```suggestion");
  });

  it("moves an outside-diff finding into the table instead of an inline comment", async () => {
    const head = randomBytes(20).toString("hex");
    const s = stub({ head });
    const outside = review({
      findings: [{
        path: "src/app.ts", line: 9, side: "RIGHT", severity: "P1",
        title: "Outside", body: "Not in the patch.", suggestion: "  return 1;", suggestionIsReplacement: true,
      }],
    });
    await publishReviewWith(s.client, job(head), outside, async () => {});
    expect(s.created[0].comments).toEqual([]);
    expect(String(s.created[0].body)).toContain("`src/app.ts:9` (outside diff)");
    expect(String(s.created[0].body)).toContain("Not in the patch.");
    expect(String(s.created[0].body)).toContain("**Suggested fix:**   return 1;");
  });
});

describe("the review status check (P2-02)", () => {
  it("creates exactly one check run per head and never a second one", async () => {
    const head = randomBytes(20).toString("hex");
    const s = stub({ head });
    const first = await upsertReviewCheck(s.client.checks!, job(head), review());
    expect(first).toEqual({ id: 900, created: true });
    expect(s.checkCreates).toEqual([{
      owner: "acme", repo: "app", name: reviewCheckName, head_sha: head, status: "completed",
      conclusion: "failure",
      output: {
        title: "OpenGreptile: 1 finding to review",
        summary: "1 finding needs attention before merge (highest severity P1). The details are in the review comments and on the dashboard.",
      },
    }]);
    // Nothing from the review body, a path or a source line may reach a check run.
    expect(JSON.stringify(s.checkCreates)).not.toMatch(/src\/app|Return type|expects a number|return 120/);

    // A rerun of the same head updates that run instead of opening another.
    const second = await upsertReviewCheck(s.client.checks!, job(head), review({ verdict: "clean", findings: [], confidence: 5 }));
    expect(second).toEqual({ id: 900, created: false });
    expect(s.checkCreates).toHaveLength(1);
    expect(s.checkUpdates).toHaveLength(1);
    expect(s.checkUpdates[0]).toMatchObject({ check_run_id: 900, conclusion: "success" });
    expect(s.checkUpdates[0]).not.toHaveProperty("head_sha");
    expect(s.checks).toEqual([expect.objectContaining({ conclusion: "success" })]);
  });

  it("maps the verdict onto the conclusion, with neutral for an incomplete review", () => {
    const facts = (verdict: StoredReview["verdict"]) => reviewCheckFacts({ verdict, findings: [], outsideDiff: [] });
    expect(facts("clean").conclusion).toBe("success");
    expect(facts("findings").conclusion).toBe("failure");
    expect(facts("incomplete").conclusion).toBe("neutral");
    // A clean review has no findings and still gets a green check.
    expect(facts("clean").title).toContain("no actionable findings");
    // A failing verdict with nothing new to count (only unresolved threads) says so
    // instead of reporting "0 findings".
    expect(facts("findings")).toMatchObject({ conclusion: "failure", title: "OpenGreptile: earlier findings are still unresolved" });
  });

  it("closes the older head's run as superseded when a newer head arrives", async () => {
    const oldHead = randomBytes(20).toString("hex");
    const s = stub({ head: oldHead });
    await upsertReviewCheck(s.client.checks!, job(oldHead), review());
    expect(s.checks).toHaveLength(1);

    expect(await supersedeReviewCheck(s.client.checks!, job(oldHead))).toBe(true);
    expect(s.checkUpdates.at(-1)).toMatchObject({
      check_run_id: 900, status: "completed", conclusion: "neutral",
      output: { title: "OpenGreptile: superseded" },
    });
    expect(s.checkCreates).toHaveLength(1);

    // The new head gets its own single run.
    const newHead = randomBytes(20).toString("hex");
    await upsertReviewCheck(s.client.checks!, job(newHead), review({ summary: "Second review." }));
    expect(s.checkCreates).toHaveLength(2);
    expect(s.checkCreates[1]).toMatchObject({ head_sha: newHead, conclusion: "failure" });
  });

  it("reports the check for every publish path, including one that was already posted", async () => {
    const head = randomBytes(20).toString("hex");
    const s = stub({ head });
    await publishReviewWith(s.client, job(head), review(), async () => {});
    expect(s.checkCreates).toHaveLength(1);
    // A repeated publish finds the saved review and still refreshes the check.
    await publishReviewWith(s.client, job(head), review(), async () => {});
    expect(s.checkCreates).toHaveLength(1);
    expect(s.checkUpdates).toHaveLength(1);
  });

  it("does not fail a publish that already succeeded when the checks API is down", async () => {
    const head = randomBytes(20).toString("hex");
    const s = stub({ head });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    s.client.checks!.createCheckRun = async () => {
      throw Object.assign(new Error("checks unavailable"), { status: 502 });
    };
    await expect(publishReviewWith(s.client, job(head), review(), async () => {})).resolves.toBe(1234);
    expect(s.created).toHaveLength(1);
    expect(String(warn.mock.calls[0][0])).toContain("acme/app#7");
    warn.mockRestore();
  });
});

describe("draft reviews (P2-04)", () => {
  it("publishes a draft review as a comment, never as an approval", async () => {
    const head = randomBytes(20).toString("hex");
    const s = stub({ head, draft: true });
    const draftJob = { ...job(head), draft: true };
    await expect(publishReviewWith(s.client, draftJob, review(), async () => {})).resolves.toBe(1234);
    expect(s.created).toHaveLength(1);
    expect(s.created[0].event).toBe("COMMENT");
    // Nothing in the publish payload can approve a draft, whatever the verdict.
    expect(JSON.stringify(s.created)).not.toContain("APPROVE");
    expect(JSON.stringify(s.created)).not.toContain("REQUEST_CHANGES");
    // The status check reports the verdict; it is not an approval either.
    expect(s.checkCreates[0]).toMatchObject({ conclusion: "failure", head_sha: head });
  });

  it("refuses to publish a job that was not opened from a draft against a draft revision", async () => {
    const head = randomBytes(20).toString("hex");
    const s = stub({ head, draft: true });
    await expect(publishReviewWith(s.client, job(head), review(), async () => {}))
      .rejects.toMatchObject({ code: "stale_revision" });
    expect(s.created).toEqual([]);
  });
});

describe("clean automatic reviews keep the description current (P1-09)", () => {
  it("updates the description for a clean review without posting another review", async () => {
    const head = randomBytes(20).toString("hex");
    const settings = defaultSummarySettings();
    settings.target = "description";
    const s = stub({ head, body: "Human intro." });
    let before = 0;
    const clean = review({
      verdict: "clean", confidence: 5, findings: [], outsideDiff: [], summarySettings: settings,
    });
    await expect(syncSummaryDescriptionWith(s.client, job(head), clean, async () => { before++; })).resolves.toBe(true);
    expect(before).toBe(1);
    expect(s.created).toEqual([]);
    expect(s.updated).toHaveLength(1);
    expect(s.updated[0].body).toContain("No actionable findings.");
    expect(s.updated[0].body).toContain("Human intro.");
  });

  it("leaves the description alone when the target is the review", async () => {
    const head = randomBytes(20).toString("hex");
    const s = stub({ head, body: "Human intro." });
    const clean = review({
      verdict: "clean", confidence: 5, findings: [], outsideDiff: [], summarySettings: defaultSummarySettings(),
    });
    await expect(syncSummaryDescriptionWith(s.client, job(head), clean)).resolves.toBe(false);
    expect(s.updated).toEqual([]);
  });
});

describe("summary target (P1-09)", () => {
  it("posts to the description with a marker that preserves human text and updates in place", async () => {
    const head = randomBytes(20).toString("hex");
    const settings = defaultSummarySettings();
    settings.target = "description";
    const s = stub({ head, body: "Human intro.\n\nHuman outro." });

    expect(await publishReviewWith(s.client, job(head), review({ summarySettings: settings }), async () => {})).toBe(1234);
    expect(String(s.created[0].body)).toContain("The review summary is in the [pull request description]");
    expect(String(s.created[0].body)).not.toContain("The changed flow can retry a charge.");
    expect(s.updated).toHaveLength(1);
    expect(s.updated[0].body).toContain("Human intro.");
    expect(s.updated[0].body).toContain("Human outro.");
    expect(s.updated[0].body).toContain("<!-- open-greptile:summary:start -->");
    expect(s.updated[0].body!.match(/open-greptile:summary:start/g)).toHaveLength(1);

    // A repeated publish for the same head finds its review and rewrites the same block.
    expect(await publishReviewWith(s.client, job(head), review({ summarySettings: settings }), async () => {})).toBe(1234);
    expect(s.created).toHaveLength(1);
    expect(s.updated).toHaveLength(1);

    // A rerun with a new head replaces the block rather than appending another.
    const nextHead = randomBytes(20).toString("hex");
    s.client.getPull = async () => ({
      data: {
        head: { sha: nextHead }, base: { sha: "b".repeat(40) }, state: "open", draft: false,
        body: s.pull.body, url: "https://github.com/acme/app/pull/7",
      },
    });
    await publishReviewWith(s.client, job(nextHead), review({ summarySettings: settings, summary: "Second review." }), async () => {});
    expect(s.updated).toHaveLength(2);
    expect(s.updated[1].body).toContain("Second review.");
    expect(s.updated[1].body!.match(/open-greptile:summary:start/g)).toHaveLength(1);
  });

  it("posts the summary to both the review and the description", async () => {
    const head = randomBytes(20).toString("hex");
    const settings = defaultSummarySettings();
    settings.target = "both";
    const s = stub({ head, body: "Human intro." });
    await publishReviewWith(s.client, job(head), review({ summarySettings: settings }), async () => {});
    expect(String(s.created[0].body)).toContain("The changed flow can retry a charge.");
    expect(s.updated).toHaveLength(1);
    expect(s.updated[0].body).toContain("Human intro.");
  });

  it("does not strand a publication reservation when the description sync fails", async () => {
    const head = randomBytes(20).toString("hex");
    const settings = defaultSummarySettings();
    settings.target = "description";
    const s = stub({ head, body: "Human intro." });
    const update = s.client.updatePull;
    s.client.updatePull = async () => {
      throw Object.assign(new Error("transient"), { status: 500 });
    };
    await expect(publishReviewWith(s.client, job(head), review({ summarySettings: settings }), async () => {}))
      .rejects.toThrow("transient");
    expect(s.created).toEqual([]);

    // The head can still be published after GitHub recovers.
    s.client.updatePull = update;
    await expect(publishReviewWith(s.client, job(head), review({ summarySettings: settings }), async () => {}))
      .resolves.toBe(1234);
    expect(s.created).toHaveLength(1);
    expect(s.updated).toHaveLength(1);
  });

  it("runs the generation guard before both the description update and the review", async () => {
    const head = randomBytes(20).toString("hex");
    const settings = defaultSummarySettings();
    settings.target = "both";
    const s = stub({ head, body: "Human intro." });
    const events: string[] = [];
    const update = s.client.updatePull;
    s.client.updatePull = async (payload) => {
      events.push("update");
      return update(payload);
    };
    const create = s.client.createReview;
    s.client.createReview = async (payload) => {
      events.push("create");
      return create(payload);
    };
    await publishReviewWith(s.client, job(head), review({ summarySettings: settings }), async () => { events.push("guard"); });
    expect(events).toEqual(["guard", "update", "guard", "create"]);
  });

  it("embeds the badge when the summary enables it and a public URL is configured", async () => {
    vi.stubEnv("PUBLIC_URL", "https://reviews.example.com");
    const head = randomBytes(20).toString("hex");
    const settings = defaultSummarySettings();
    settings.badge = true;
    const s = stub({ head });
    await publishReviewWith(s.client, job(head), review({ summarySettings: settings }), async () => {});
    expect(String(s.created[0].body))
      .toContain("![OpenGreptile: P1 · 1 finding](https://reviews.example.com/badge/acme/app/7.svg)");
  });
});

describe("PR overview details from GitHub", () => {
  it("returns checks, files, avatars and ordered conversation comments", async () => {
    const head = randomBytes(20).toString("hex");
    const client: MergeStatusClient = {
      getPull: async () => ({
        data: {
          head: { sha: head, ref: "feature" }, base: { sha: "b".repeat(40), ref: "main" },
          state: "closed", merged_at: "2025-01-04T00:00:00Z", updated_at: "2025-01-04T00:00:00Z", draft: false, title: "Show screenshots", url: "https://github.com/acme/app/pull/7",
          body: "## Demo\n![shot](https://github.com/user-attachments/assets/abc)",
          user: { login: "octocat", avatar_url: "https://avatars.githubusercontent.com/u/1" },
          additions: 5, deletions: 2, changed_files: 2, mergeable: true, mergeable_state: "clean",
        },
      }),
      listCheckRuns: async () => ({
        data: {
          check_runs: [
            { name: "CI", status: "completed", conclusion: "success", html_url: "https://github.com/acme/app/actions/runs/1" },
            { name: "External", status: "completed", conclusion: "failure", html_url: "https://example.invalid/check" },
          ],
        },
      }),
      listFiles: async () => ({ data: [{ filename: "src/app.ts", status: "modified", additions: 5, deletions: 2 }] }),
      listComments: async () => ({
        data: [{
          id: 2, body: "Looks good", html_url: "https://github.com/acme/app/pull/7#issuecomment-2",
          created_at: "2025-01-02T00:00:00Z",
          user: { login: "alice", avatar_url: "https://avatars.githubusercontent.com/u/2" },
        }],
      }),
      listReviews: async () => ({
        data: [
          { id: 3, body: "  ", state: "APPROVED", submitted_at: "2025-01-03T00:00:00Z", user: { login: "bob" } },
          { id: 4, body: "Please adjust", state: "CHANGES_REQUESTED", submitted_at: "2025-01-03T00:00:00Z", user: { login: "bob" } },
        ],
      }),
      listReviewComments: async () => ({
        data: [{
          id: 5, body: "Inline note", path: "src/app.ts", line: 4,
          html_url: "https://github.com/acme/app/pull/7#discussion_r5",
          created_at: "2025-01-01T00:00:00Z", user: { login: "carol" },
        }],
      }),
    };

    const status = await pullMergeStatusWith(client, job(head));
    expect(status.state).toBe("closed");
    expect(status.mergedAt).toBe("2025-01-04T00:00:00Z");
    expect(status.updatedAt).toBe("2025-01-04T00:00:00Z");
    expect(status.authorAvatarUrl).toBe("https://avatars.githubusercontent.com/u/1");
    expect(status.checks).toEqual([{ name: "CI", status: "completed", conclusion: "success", url: "https://github.com/acme/app/actions/runs/1" }]);
    expect(status.files).toEqual([{ filename: "src/app.ts", status: "modified", additions: 5, deletions: 2 }]);
    expect(status.commentsUnavailable).toBeUndefined();
    expect(status.comments).toEqual([
      {
        id: "5", kind: "review_comment", author: "carol", body: "Inline note",
        url: "https://github.com/acme/app/pull/7#discussion_r5", createdAt: Date.parse("2025-01-01T00:00:00Z"),
        path: "src/app.ts", line: 4,
      },
      {
        id: "2", kind: "comment", author: "alice", avatarUrl: "https://avatars.githubusercontent.com/u/2",
        body: "Looks good", url: "https://github.com/acme/app/pull/7#issuecomment-2", createdAt: Date.parse("2025-01-02T00:00:00Z"),
      },
      {
        id: "4", kind: "review", author: "bob", body: "Please adjust",
        url: "https://github.com/acme/app/pull/7", createdAt: Date.parse("2025-01-03T00:00:00Z"), state: "CHANGES_REQUESTED",
      },
    ]);
  });

  it("keeps the other details when comments cannot be read", async () => {
    const head = randomBytes(20).toString("hex");
    const client: MergeStatusClient = {
      getPull: async () => ({
        data: {
          head: { sha: head, ref: "feature" }, base: { sha: "b".repeat(40), ref: "main" },
          state: "open", draft: false, title: "Show screenshots", url: "https://github.com/acme/app/pull/7",
          body: "Body", additions: 0, deletions: 0, changed_files: 0,
        },
      }),
      listCheckRuns: async () => ({ data: { check_runs: [] } }),
      listFiles: async () => ({ data: [] }),
      listComments: async () => { throw new Error("Issues permission missing"); },
      listReviews: async () => ({ data: [] }),
      listReviewComments: async () => ({ data: [] }),
    };
    const status = await pullMergeStatusWith(client, job(head));
    expect(status.comments).toEqual([]);
    expect(status.commentsUnavailable).toBe(true);
    expect(status.title).toBe("Show screenshots");
  });

  it("handles outdated lines, missing authors and unsafe links or avatars", async () => {
    const head = randomBytes(20).toString("hex");
    const client: MergeStatusClient = {
      getPull: async () => ({
        data: {
          head: { sha: head, ref: "feature" }, base: { sha: "b".repeat(40), ref: "main" },
          state: "open", draft: false, title: "Show screenshots", url: "https://github.com/acme/app/pull/7",
          body: "Body", user: { login: "octocat", avatar_url: "https://evil.example/u/1" },
          additions: 0, deletions: 0, changed_files: 0,
        },
      }),
      listCheckRuns: async () => ({ data: { check_runs: [] } }),
      listFiles: async () => ({ data: [] }),
      listComments: async () => ({
        data: [{
          id: 1, body: "Missing author", html_url: "https://evil.example/comment",
          created_at: "2025-01-02T00:00:00Z",
          user: { login: "", avatar_url: "https://tracker.example@avatars.githubusercontent.com/u/2" },
        }],
      }),
      listReviews: async () => ({ data: [] }),
      listReviewComments: async () => ({
        data: [{
          id: 2, body: "Outdated inline note", path: "src/app.ts", line: null, original_line: 12,
          html_url: "https://github.com/acme/app/pull/7#discussion_r2",
          created_at: "2025-01-01T00:00:00Z", user: null,
        }],
      }),
    };
    const status = await pullMergeStatusWith(client, job(head));
    expect(status.authorAvatarUrl).toBeUndefined();
    expect(status.comments).toEqual([
      {
        id: "2", kind: "review_comment", author: "ghost", body: "Outdated inline note",
        url: "https://github.com/acme/app/pull/7#discussion_r2", createdAt: Date.parse("2025-01-01T00:00:00Z"),
        path: "src/app.ts", line: 12,
      },
      {
        id: "1", kind: "comment", author: "ghost", body: "Missing author",
        url: "https://github.com/acme/app/pull/7", createdAt: Date.parse("2025-01-02T00:00:00Z"),
      },
    ]);
  });

  it("refuses a merge status read for a superseded revision", async () => {
    const client: MergeStatusClient = {
      getPull: async () => ({
        data: {
          head: { sha: "f".repeat(40), ref: "feature" }, base: { sha: "b".repeat(40), ref: "main" },
          state: "open", draft: false, url: "https://github.com/acme/app/pull/7",
        },
      }),
      listCheckRuns: async () => ({ data: { check_runs: [] } }),
      listFiles: async () => ({ data: [] }),
      listComments: async () => ({ data: [] }),
      listReviews: async () => ({ data: [] }),
      listReviewComments: async () => ({ data: [] }),
    };
    await expect(pullMergeStatusWith(client, job(randomBytes(20).toString("hex"))))
      .rejects.toMatchObject<Partial<WorkerError>>({ code: "stale_revision" });
  });
});

describe("prior finding state from GitHub review threads (T01)", () => {
  const botLogin = "open-greptile[bot]";

  const comment = (overrides: Record<string, unknown> = {}) => ({
    body: "**P1 · A retried order can be charged twice**\n\nBody.",
    path: "src/orders.ts",
    url: "https://github.com/acme/app/pull/7#discussion_r1",
    line: 74,
    originalLine: 74,
    author: { login: botLogin, __typename: "Bot" },
    reactionGroups: [
      { content: "THUMBS_UP", users: { totalCount: 2 } },
      { content: "THUMBS_DOWN", users: { totalCount: 1 } },
    ],
    ...overrides,
  });

  const thread = (isResolved: boolean, first: Record<string, unknown> = {}) => ({
    isResolved, comments: { nodes: [comment(first)] },
  });

  const client = (nodes: unknown[]): PriorDiscussionClient => ({
    graphql: async () => ({ repository: { pullRequest: { reviewThreads: { nodes: nodes as never } } } }),
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("records a resolved thread as resolved", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", botLogin);
    const discussion = await previousDiscussion(job(randomBytes(20).toString("hex")), client([thread(true)]));
    expect(discussion.findings).toEqual([{
      url: "https://github.com/acme/app/pull/7#discussion_r1",
      path: "src/orders.ts",
      title: "A retried order can be charged twice",
      severity: "P1",
      resolved: true,
      lineChanged: false,
      line: expect.any(Number),
    }]);
    expect(discussion.unresolved).toEqual([]);
    expect(discussion.feedback).toEqual([{
      url: "https://github.com/acme/app/pull/7#discussion_r1", path: "src/orders.ts",
      title: "A retried order can be charged twice", up: 2, down: 1,
    }]);
  });

  it("reads GitHub's anchor as lineChanged when line is null", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", botLogin);
    const discussion = await previousDiscussion(
      job(randomBytes(20).toString("hex")),
      client([thread(false, { line: null, originalLine: 74 })]),
    );
    expect(discussion.findings[0]).toMatchObject({ resolved: false, lineChanged: true });
    // The anchored line is gone, so re-posting the comment would point at nothing:
    // the thread is reported `outdated` and stays out of the unresolved list.
    expect(discussion.unresolved).toEqual([]);
  });

  it("reads a carried-over originalLine as lineChanged", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", botLogin);
    const discussion = await previousDiscussion(
      job(randomBytes(20).toString("hex")),
      client([thread(false, { line: 81, originalLine: 74 })]),
    );
    expect(discussion.findings[0]).toMatchObject({ lineChanged: true });
  });

  it("keeps an unchanged anchor as lineChanged false, and missing GitHub fields stay absent", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", botLogin);
    const discussion = await previousDiscussion(
      job(randomBytes(20).toString("hex")),
      client([thread(false, { line: 74, originalLine: null })]),
    );
    expect(discussion.findings[0]).toMatchObject({ lineChanged: false, resolved: false });
    expect(discussion.findings[0]).not.toHaveProperty("category");
  });

  it("carries the comment type when the body publishes one, and a legacy severity", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", botLogin);
    const discussion = await previousDiscussion(
      job(randomBytes(20).toString("hex")),
      client([thread(false, { body: "**CRITICAL · logic · Charged twice**\n\nBody." })]),
    );
    expect(discussion.findings[0]).toMatchObject({ title: "Charged twice", severity: "P0", category: "logic" });
  });

  it("excludes a thread a human opened", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", botLogin);
    const discussion = await previousDiscussion(
      job(randomBytes(20).toString("hex")),
      client([thread(false, { author: { login: "sam", __typename: "User" } })]),
    );
    expect(discussion).toEqual({ unresolved: [], feedback: [], findings: [], readFailed: false });
  });

  it("returns empty findings and readFailed when the GraphQL read fails, logging once", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", botLogin);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing: PriorDiscussionClient = { graphql: async () => { throw new Error("Resource not accessible by integration"); } };
    const discussion = await previousDiscussion(job(randomBytes(20).toString("hex")), failing);
    expect(discussion).toEqual({ unresolved: [], feedback: [], findings: [], readFailed: true });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("returns empty findings without readFailed when no bot login is configured", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", "");
    const discussion = await previousDiscussion(job(randomBytes(20).toString("hex")), client([thread(true)]));
    expect(discussion).toEqual({ unresolved: [], feedback: [], findings: [], readFailed: false });
  });

  it("reports a successful read as readFailed false, even with no thread", async () => {
    vi.stubEnv("GITHUB_BOT_LOGIN", botLogin);
    const discussion = await previousDiscussion(job(randomBytes(20).toString("hex")), client([]));
    expect(discussion).toEqual({ unresolved: [], feedback: [], findings: [], readFailed: false });
  });
});

describe("a file changed since the reviewed commit", () => {
  const blobs: Record<string, string | null> = { old: "a1", amended: "b2", rebased: "a1", gone: null };
  const read = async (ref: string) => {
    if (!(ref in blobs)) throw new Error("unreachable");
    return blobs[ref]!;
  };

  it("sees a fix amended into the reviewed commit", async () => {
    expect(await fileChangedBetween(read, "old", "amended")).toBe(true);
  });

  it("ignores a rebase that leaves the file alone, and the same commit", async () => {
    expect(await fileChangedBetween(read, "old", "rebased")).toBe(false);
    expect(await fileChangedBetween(read, "old", "old")).toBe(false);
  });

  it("counts a deleted file as changed but not a file the reviewed commit never had", async () => {
    expect(await fileChangedBetween(async (ref) => (ref === "old" ? "a1" : null), "old", "new")).toBe(true);
    expect(await fileChangedBetween(async (ref) => (ref === "old" ? null : "a1"), "old", "new")).toBe(false);
  });

  it("rejects when a read fails, so a caller can keep earlier states", async () => {
    await expect(fileChangedBetween(read, "old", "missing")).rejects.toThrow("unreachable");
  });
});

describe("fileChangedSince", () => {
  it("answers without a request when the reviewed commit is the head, and rejects when GitHub cannot be reached", async () => {
    const same = job(randomBytes(20).toString("hex"));
    expect(await fileChangedSince({ ...same, head: "c".repeat(40) }, "src/a.ts", "c".repeat(40))).toBe(false);
    await expect(fileChangedSince({ ...same, head: "d".repeat(40) }, "src/a.ts", "c".repeat(40))).rejects.toBeDefined();
  });
});

describe("a rerun that got no answer", () => {
  const before = { id: "a", status: "completed", generation: 3 };

  it("is not applied when the job reads back unchanged", async () => {
    expect(await rerunNotApplied(before, async () => [{ ...before }])).toBe(true);
  });

  it("is applied, or unknown, once the job moved on, is gone, or cannot be read", async () => {
    expect(await rerunNotApplied(before, async () => [{ ...before, status: "queued", generation: 4 }])).toBe(false);
    expect(await rerunNotApplied(before, async () => [{ ...before, generation: 4 }])).toBe(false);
    expect(await rerunNotApplied(before, async () => [])).toBe(false);
    expect(await rerunNotApplied(before, async () => { throw new Error("down"); })).toBe(false);
  });
});

describe("rerun rejection restores the automatic trigger", () => {
  it("restores only when Convex refused the rerun outright", () => {
    expect(rerunRejected(new WorkerError("job_changed"))).toBe(true);
    expect(rerunRejected(new WorkerError("convex_request_failed", false))).toBe(true);
    expect(rerunRejected(new WorkerError("convex_request_failed", true))).toBe(false);
    expect(rerunRejected(new Error("The operation was aborted due to timeout"))).toBe(false);
  });
});
