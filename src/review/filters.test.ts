import { describe, expect, it } from "vitest";
import { filterFields, filterReason, globMatch, matchField, matchFilter } from "./filters.ts";

describe("per-PR filters (P2-03)", () => {
  it("matches gitignore-style wildcards and treats everything else literally", () => {
    expect(globMatch("wip", "wip")).toBe(true);
    expect(globMatch("wip", "wip-2")).toBe(false);
    expect(globMatch("dependabot*", "dependabot[bot]")).toBe(true);
    expect(globMatch("*: release *", "chore: release 1.2")).toBe(true);
    // A title is one value, not a path, so `*` crosses a slash.
    expect(globMatch("release/*", "release/1.2/hotfix")).toBe(true);
    expect(globMatch("v?", "v1")).toBe(true);
    expect(globMatch("v?", "v12")).toBe(false);
    // Brackets are literal, not a character class.
    expect(globMatch("a[bot]", "a[bot]")).toBe(true);
    expect(globMatch("a[bot]", "ab")).toBe(false);
    // Case-sensitive, like .gitignore on Linux.
    expect(globMatch("WIP", "wip")).toBe(false);
  });

  it("skips a pull request by label, author, base branch, title or description", () => {
    expect(matchFilter({ labels: ["wip"] }, { labels: ["wip", "bug"] })).toEqual({ field: "labels", pattern: "wip", value: "wip" });
    expect(matchFilter({ authors: ["dependabot*"] }, { author: "dependabot[bot]" })?.field).toBe("authors");
    expect(matchFilter({ baseBranches: ["release/*"] }, { baseBranch: "release/2.0" })?.field).toBe("baseBranches");
    expect(matchFilter({ title: ["WIP*"] }, { title: "WIP: refactor" })?.field).toBe("title");
    expect(matchFilter({ description: ["*skip-review*"] }, { description: "Please skip-review this one." })?.field).toBe("description");
    // A description is multi-line, so `*` has to cross line breaks.
    expect(matchFilter({ description: ["*skip-review*"] }, { description: "Summary\nPlease skip-review this one.\nTests" })?.field).toBe("description");
    // A missing value or an empty pattern list never skips.
    expect(matchFilter({ authors: ["*"] }, {})).toBeUndefined();
    expect(matchFilter({ labels: [] }, { labels: ["wip"] })).toBeUndefined();
    expect(matchFilter(undefined, { labels: ["wip"] })).toBeUndefined();
  });

  it("lets a later negated pattern re-include a value, like .gitignore", () => {
    expect(matchField(["*", "!ready-for-review"], ["wip"])).toEqual({ pattern: "*", value: "wip" });
    expect(matchField(["*", "!ready-for-review"], ["ready-for-review"])).toBeUndefined();
    // A negation on its own never skips anything.
    expect(matchField(["!wip"], ["wip"])).toBeUndefined();
    // The last match decides even when an earlier pattern had skipped.
    expect(matchField(["skip-*", "!skip-me"], ["skip-me"])).toBeUndefined();
  });

  it("reports the first field that matches, in the documented order", () => {
    const filters = { authors: ["bot*"], labels: ["wip"], title: ["*"] };
    expect(matchFilter(filters, { labels: ["wip"], author: "bot-1", title: "Anything" }))
      .toEqual({ field: "labels", pattern: "wip", value: "wip" });
    expect(filterFields).toEqual(["labels", "authors", "baseBranches", "title", "description"]);
  });

  it("formats the reason the dashboard and the ledger show", () => {
    expect(filterReason({ field: "labels", pattern: "wip", value: "wip" })).toBe("label: wip");
    expect(filterReason({ field: "authors", pattern: "dependabot*", value: "dependabot[bot]" })).toBe("author: dependabot*");
    expect(filterReason({ field: "baseBranches", pattern: "release/*", value: "release/2.0" })).toBe("base branch: release/*");
    expect(filterReason({ field: "title", pattern: "[skip]", value: "[skip] me" })).toBe("title: [skip]");
    expect(filterReason({ field: "description", pattern: "*skip-review*", value: "skip-review" })).toBe("description: *skip-review*");
  });
});
