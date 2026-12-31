import { describe, expect, it } from "vitest";
import type { BlobEntry, Repository } from "./git.ts";
import { ReviewPolicy, defaultChatPermission } from "./policy.ts";

function fixture(files: Record<string, string>) {
  const tree = new Map<string, BlobEntry>();
  for (const [path, text] of Object.entries(files)) {
    tree.set(path, { path, size: Buffer.byteLength(text), oid: path });
  }
  const repository = { blob: async (entry: { path: string }) => files[entry.path] ?? "" } as unknown as Repository;
  return { tree, repository };
}

async function load(files: Record<string, string>, defaults?: Parameters<ReviewPolicy["load"]>[2]): Promise<ReviewPolicy> {
  const { tree, repository } = fixture(files);
  const policy = new ReviewPolicy();
  await policy.load(repository, tree, defaults);
  return policy;
}

describe("automatic trigger and chat settings", () => {
  it("TRIG-24 treats a legacy triggerOnUpdates false as open only", async () => {
    const policy = await load({ ".opengreptile.json": JSON.stringify({ triggerOnUpdates: false }) });
    expect(policy.autoReviewAllows("open")).toBe(true);
    expect(policy.autoReviewAllows("push")).toBe(false);
    expect(policy.autoReviewAllows("rebase")).toBe(false);
  });

  it("TRIG-24 treats a legacy triggerOnUpdates true as every automatic trigger", async () => {
    const policy = await load({ ".opengreptile.json": JSON.stringify({ triggerOnUpdates: true }) });
    expect(policy.autoReviewAllows("rebase")).toBe(true);
  });

  it("TRIG-24 prefers autoReview over the legacy triggerOnUpdates when both are set", async () => {
    const policy = await load({ ".opengreptile.json": JSON.stringify({ autoReview: ["open"], triggerOnUpdates: true }) });
    expect(policy.autoReviewAllows("push")).toBe(false);
  });

  it("TRIG-24 an explicit empty autoReview list allows no automatic trigger", async () => {
    const policy = await load({ ".opengreptile.json": JSON.stringify({ autoReview: [] }) });
    expect(policy.autoReviewAllows("open")).toBe(false);
  });

  it("TRIG-24 an unset autoReview allows every automatic trigger", async () => {
    const policy = await load({ ".opengreptile.json": JSON.stringify({ strictness: 2 }) });
    expect(policy.autoReviewAllows("rebase")).toBe(true);
  });

  it("TRIG-2 a history rewrite is allowed only when autoReview reaches rebase", async () => {
    const push = await load({ ".opengreptile.json": JSON.stringify({ autoReview: ["push"] }) });
    expect(push.autoReviewAllows("push")).toBe(true);
    expect(push.autoReviewAllows("rebase")).toBe(false);
    const rebase = await load({ ".opengreptile.json": JSON.stringify({ autoReview: ["rebase"] }) });
    expect(rebase.autoReviewAllows("open")).toBe(true);
    expect(rebase.autoReviewAllows("rebase")).toBe(true);
  });

  it("CFG-8 unions the autoReview lists of every repository config", async () => {
    const policy = await load({
      ".opengreptile.json": JSON.stringify({ autoReview: [] }),
      "pkg/.opengreptile/config.json": JSON.stringify({ autoReview: ["push"] }),
    });
    expect(policy.autoReviewAllows("push")).toBe(true);
    expect(policy.autoReviewAllows("rebase")).toBe(false);
  });

  it("CFG-11 skips automatic reviews only when every config sets skipReview to AUTOMATIC", async () => {
    const partial = await load({
      ".opengreptile.json": JSON.stringify({ skipReview: "AUTOMATIC" }),
      "pkg/.opengreptile/config.json": JSON.stringify({ strictness: 2 }),
    });
    expect(partial.skipsAutomaticReviews()).toBe(false);
    const all = await load({
      ".opengreptile.json": JSON.stringify({ skipReview: "AUTOMATIC" }),
      "pkg/.opengreptile/config.json": JSON.stringify({ skipReview: "AUTOMATIC" }),
    });
    expect(all.skipsAutomaticReviews()).toBe(true);
  });

  it("CFG-10 turns a repository flag on when any config enables it", async () => {
    const policy = await load({
      ".opengreptile.json": JSON.stringify({ postCleanSummary: false }),
      "pkg/.opengreptile/config.json": JSON.stringify({ postCleanSummary: true }),
    });
    expect(policy.postCleanSummary()).toBe(true);
  });

  it("UI-7 allows exactly OWNER, MEMBER and COLLABORATOR when chatPermission is unset", async () => {
    const policy = await load({ ".opengreptile.json": JSON.stringify({ strictness: 2 }) });
    expect([...defaultChatPermission]).toEqual(["OWNER", "MEMBER", "COLLABORATOR"]);
    expect(policy.chatAllowed("MEMBER")).toBe(true);
    expect(policy.chatAllowed("CONTRIBUTOR")).toBe(false);
    expect(policy.chatAllowed("NONE")).toBe(false);
  });

  it("UI-7 allows only the configured associations when chatPermission is set", async () => {
    const policy = await load({ ".opengreptile.json": JSON.stringify({ chatPermission: ["CONTRIBUTOR", "NONE"] }) });
    expect(policy.chatAllowed("CONTRIBUTOR")).toBe(true);
    expect(policy.chatAllowed("NONE")).toBe(true);
    expect(policy.chatAllowed("OWNER")).toBe(false);
  });
});
