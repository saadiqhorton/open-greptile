import { describe, expect, it } from "vitest";
import { derivePreferences, findingArea } from "./preferences.ts";
import type { FindingStateRow } from "../worker/types.ts";

function finding(overrides: Partial<FindingStateRow> = {}): FindingStateRow {
  return {
    url: "https://github.com/acme/app/pull/7#discussion_r1",
    path: "src/charge.ts",
    title: "Retry is unsafe",
    resolved: false,
    lineChanged: false,
    state: "open",
    observedAt: 1,
    ...overrides,
  };
}

describe("findingArea", () => {
  it("uses the first path segment, then the extension, then the path", () => {
    expect(findingArea("src/api/charge.ts")).toBe("src");
    expect(findingArea("README.md")).toBe("md");
    expect(findingArea("Makefile")).toBe("makefile");
    expect(findingArea("")).toBe("other");
  });
});

describe("derivePreferences (T03)", () => {
  it("turns repeated dismissals of one area into a negative statement with that evidence", () => {
    const derived = derivePreferences({
      findings: [
        finding({ url: "u1", path: "src/charge.ts", state: "dismissed" }),
        finding({ url: "u2", path: "src/refund.ts", state: "dismissed" }),
        finding({ url: "u3", path: "src/ledger.ts", state: "dismissed" }),
      ],
      feedback: [],
    });

    expect(derived).toEqual([{ key: "area:src", statement: "Skip src changes unless they are clearly needed", evidence: -3 }]);
  });

  it("counts an addressed finding as positive evidence for its area", () => {
    const derived = derivePreferences({
      findings: [finding({ url: "u1", state: "addressed" }), finding({ url: "u2", state: "addressed" })],
      feedback: [],
    });

    expect(derived).toEqual([{ key: "area:src", statement: "Keep reviewing src changes closely", evidence: 2 }]);
  });

  it("lets downvotes work against an area and upvotes work for it", () => {
    const derived = derivePreferences({
      findings: [],
      feedback: [
        { title: "Nit", path: "src/a.ts", up: 0, down: 2 },
        { title: "Real bug", path: "lib/a.ts", up: 2, down: 0 },
      ],
    });

    expect(derived).toEqual([
      { key: "area:lib", statement: "Keep reviewing lib changes closely", evidence: 2 },
      { key: "area:src", statement: "Skip src changes unless they are clearly needed", evidence: -2 },
      // A thumbs-down also stops that comment pattern being raised again (LEARN-2).
      { key: "pattern:nit", statement: 'Do not raise comments like "Nit" unless they are P0', evidence: -2 },
    ]);
  });

  it("lowers a comment type when its dismissals repeat", () => {
    const derived = derivePreferences({
      findings: [
        finding({ url: "u1", path: "src/a.ts", state: "dismissed", category: "style" }),
        finding({ url: "u2", path: "src/b.ts", state: "dismissed", category: "style" }),
      ],
      feedback: [],
    });

    expect(derived).toContainEqual({ key: "type:style", statement: "Raise fewer style comments", evidence: -2 });
  });

  it("honours the cap, strongest evidence first", () => {
    const findings = Array.from({ length: 12 }, (_, index) =>
      finding({ url: `u${index}`, path: `area${index}/a.ts`, state: "addressed" }));
    // Give one area three separate findings so it clearly outranks the rest.
    findings.push(
      finding({ url: "u20", path: "hot/a.ts", state: "addressed" }),
      finding({ url: "u21", path: "hot/b.ts", state: "addressed" }),
      finding({ url: "u22", path: "hot/c.ts", state: "addressed" }),
    );

    const derived = derivePreferences({ findings, feedback: [] });

    expect(derived).toHaveLength(8);
    expect(derived[0]).toMatchObject({ key: "area:hot", evidence: 3 });
    expect(derivePreferences({ findings, feedback: [], cap: 2 })).toHaveLength(2);
    expect(derivePreferences({ findings, feedback: [], cap: 0 })).toEqual([]);
  });

  it("merges identical keys by summing evidence rather than duplicating them", () => {
    const derived = derivePreferences({
      findings: [
        finding({ url: "u1", path: "src/a.ts", state: "dismissed" }),
        finding({ url: "u2", path: "src/b.ts", state: "dismissed" }),
        finding({ url: "u3", path: "src/c.ts", state: "dismissed" }),
        finding({ url: "u4", path: "src/e.ts", state: "addressed" }),
      ],
      feedback: [{ title: "t", path: "src/d.ts", up: 1, down: 0 }],
    });

    expect(derived).toHaveLength(1);
    expect(derived[0]).toMatchObject({ key: "area:src", evidence: -1 });
    expect(derived[0].statement).toBe("Skip src changes unless they are clearly needed");
  });

  it("keeps an area that nets to zero out of the statements", () => {
    const derived = derivePreferences({
      findings: [
        finding({ url: "u1", path: "src/a.ts", state: "dismissed" }),
        finding({ url: "u2", path: "src/b.ts", state: "addressed" }),
      ],
      feedback: [],
    });

    expect(derived).toEqual([]);
  });

  it("follows the sign of the summed evidence for its wording", () => {
    const derived = derivePreferences({
      findings: [
        finding({ url: "u1", path: "src/a.ts", state: "addressed" }),
        finding({ url: "u2", path: "src/b.ts", state: "addressed" }),
        finding({ url: "u3", path: "src/c.ts", state: "dismissed" }),
      ],
      feedback: [],
    });

    expect(derived).toEqual([{ key: "area:src", statement: "Keep reviewing src changes closely", evidence: 1 }]);
  });

  it("ignores open and outdated findings", () => {
    const derived = derivePreferences({
      findings: [finding({ state: "open" }), finding({ url: "u2", state: "outdated" })],
      feedback: [],
    });

    expect(derived).toEqual([]);
  });
});
