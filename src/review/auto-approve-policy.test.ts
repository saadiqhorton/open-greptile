import { describe, expect, it } from "vitest";
import { ReviewPolicy } from "./policy.ts";
import type { Repository } from "./git.ts";

async function load(configs: Record<string, object | undefined>) {
  const policy = new ReviewPolicy();
  const tree = new Map(Object.keys(configs).map((path) => [path, { path, oid: "x", size: 200 }]));
  const repository = {
    blob: async (entry: { path: string }) => JSON.stringify(configs[entry.path]),
  } as unknown as Repository;
  await policy.load(repository, tree);
  return policy;
}

describe("auto-approve policy (APPR-3, APPR-13)", () => {
  it("APPR-13: approval stays off when no config enables it", async () => {
    const policy = await load({ ".opengreptile/config.json": {} });
    expect(policy.autoApprove(["src/a.ts"]).enabled).toBe(false);
  });

  it("APPR-3: approval stays off when the Confidence Score section is hidden", async () => {
    const enabled = await load({
      ".opengreptile/config.json": { autoApprove: { enabled: true }, summary: { confidence: { enabled: true } } },
    });
    expect(enabled.autoApprove(["src/a.ts"]).enabled).toBe(true);

    const hidden = await load({
      ".opengreptile/config.json": { autoApprove: { enabled: true }, summary: { confidence: { enabled: false } } },
    });
    expect(hidden.autoApprove(["src/a.ts"]).enabled).toBe(false);
  });
});
