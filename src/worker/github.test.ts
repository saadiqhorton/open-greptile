import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { priorFindingTitle, publishReviewWith, syncSummaryDescriptionWith, type PublishClient } from "./github.ts";
import { defaultSummarySettings } from "../review/summary.ts";
import type { Job, StoredReview } from "./types.ts";

const patch = "@@ -1,2 +1,3 @@\n export function reconcile() {\n+  return charge();\n }\n";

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
}

function stub(options: { head: string; body?: string; prior?: Array<{ id: number; body: string; user: { login: string } }>; files?: Array<{ filename: string; patch?: string }> }): Stub {
  const created: Stub["created"] = [];
  const updated: Stub["updated"] = [];
  const pull = { body: options.body ?? "" };
  let nextId = 1234;
  return {
    created,
    updated,
    pull,
    client: {
      listReviews: async () => options.prior ?? [],
      listFiles: async function* () {
        yield { data: options.files ?? [{ filename: "src/app.ts", patch }] };
      },
      getPull: async () => ({
        data: {
          head: { sha: options.head }, base: { sha: "b".repeat(40) }, state: "open", draft: false,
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
  it("posts a P-level table and a suggestion block for a changed line", async () => {
    const head = randomBytes(20).toString("hex");
    const s = stub({ head });
    const id = await publishReviewWith(s.client, job(head), review(), async () => {});

    expect(id).toBe(1234);
    const [payload] = s.created;
    expect(payload.event).toBe("COMMENT");
    expect(payload.commit_id).toBe(head);
    expect(String(payload.body)).toContain(`<!-- open-greptile:${head} -->`);
    expect(String(payload.body)).toContain("| P1 | `src/app.ts:2` | Return type |");
    expect(String(payload.body)).toContain("<summary><strong>Confidence</strong> · 2/5</summary>");
    expect(payload.comments).toEqual([{
      path: "src/app.ts", line: 2, side: "RIGHT",
      body: "**P1 · Return type**\n\nThe caller expects a number.\n\n```suggestion\n  return 120;\n```",
    }]);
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
    expect(s.updated[0].body).toContain("### No actionable findings");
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
      .toContain("![Open Greptile: P1 · 1 finding](https://reviews.example.com/badge/acme/app/7.svg)");
  });
});
