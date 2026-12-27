import { describe, expect, it } from "vitest";
import { locationSearch, readLocation } from "./location.ts";

describe("readLocation", () => {
  it("defaults to the reviews page with no review", () => {
    expect(readLocation("")).toEqual({ page: "reviews", review: undefined, tab: "review" });
  });

  it("reads page, review and tab", () => {
    expect(readLocation("?page=settings")).toEqual({ page: "settings", tab: "review" });
    expect(readLocation("?review=demo-3&tab=chat")).toEqual({ page: "reviews", review: "demo-3", tab: "chat" });
    expect(readLocation("?review=demo-3&tab=tour").tab).toBe("tour");
  });

  it("reads and round-trips Flowcheck page tabs and repository selection", () => {
    const location = { page: "flowcheck", tab: "environments", repo: "owner/repo" } as const;
    expect(readLocation("?page=flowcheck&tab=environments&repo=owner%2Frepo")).toEqual(location);
    expect(readLocation(locationSearch(location))).toEqual(location);
    expect(readLocation("?page=flowcheck&tab=unknown&repo=unsafe%2Fname%2Fextra")).toEqual({ page: "flowcheck", tab: "configuration" });
  });

  it("preserves Flowcheck review state and unrelated review URL fields", () => {
    const location = { page: "reviews", review: "a1", tab: "flowcheck", flow: "checkout", step: "payment", check: "submit" } as const;
    expect(readLocation(locationSearch(location))).toEqual(location);
    expect(readLocation("?review=a1&tab=flowcheck&flow=checkout&step=payment&check=submit")).toEqual(location);
  });

  it("keeps page and review history states round-trippable for back and forward", () => {
    const searches = [
      locationSearch({ page: "reviews", review: "a1", tab: "chat" }),
      locationSearch({ page: "flowcheck", tab: "flows", repo: "owner/repo" }),
      locationSearch({ page: "settings", tab: "review" }),
    ];
    expect(searches.map((search) => readLocation(search))).toEqual([
      { page: "reviews", review: "a1", tab: "chat" },
      { page: "flowcheck", tab: "flows", repo: "owner/repo" },
      { page: "settings", tab: "review" },
    ]);
  });

  it("settings wins over review and tab", () => {
    expect(readLocation("?page=settings&review=demo-1&tab=chat")).toEqual({ page: "settings", tab: "review" });
  });

  it("ignores unknown pages and tabs", () => {
    expect(readLocation("?page=admin&review=a1").page).toBe("reviews");
    expect(readLocation("?page=SETTINGS").page).toBe("reviews");
    for (const tab of ["", "CHAT", "chat ", "constructor", "__proto__", "toString", "review,chat", "0"]) {
      expect(readLocation(`?review=a1&tab=${encodeURIComponent(tab)}`).tab, tab).toBe("review");
    }
  });

  it("falls back to the review tab when there is no review", () => {
    expect(readLocation("?tab=chat").tab).toBe("review");
    expect(readLocation("?review=&tab=chat").tab).toBe("review");
    expect(readLocation("?review=%20&tab=chat").review).toBeUndefined();
  });

  it("accepts only word characters and dashes up to 100 characters", () => {
    for (const value of ["a", "demo-1", "j57abc_DEF-9", "A".repeat(100), "demo%2D1"]) {
      expect(readLocation(`?review=${value}`).review, value).toBeDefined();
    }
    expect(readLocation("?review=demo%2D1").review).toBe("demo-1");
    const bad = [
      "", " ", "a b", "a%20b", "a/b", "../../etc/passwd", "%2e%2e", "<script>", "%3Cscript%3E", "a.b", "a:b",
      "%00", "a%00b", "%C3%A9", "%E6%97%A5%E6%9C%AC", "a%0Ab", "A".repeat(101), "%E0%A4%A", "%F0%9F%98%80", "a;b", "a%5Cb",
    ];
    for (const value of bad) expect(readLocation(`?review=${value}`).review, value).toBeUndefined();
  });

  it("uses the first of repeated params", () => {
    expect(readLocation("?review=a1&review=b2").review).toBe("a1");
    expect(readLocation("?page=reviews&page=settings").page).toBe("reviews");
  });

  it("does not treat prototype-ish keys as params", () => {
    expect(readLocation("?__proto__=x&constructor=y&review=a1").review).toBe("a1");
  });

  it("reads a diff deep link with a file and a line", () => {
    expect(readLocation("?review=demo-1&tab=diff&file=src/orders/reconcile.ts&line=74")).toEqual({
      page: "reviews", review: "demo-1", tab: "diff", file: "src/orders/reconcile.ts", line: 74,
    });
    expect(readLocation("?review=demo-1&tab=diff&file=src%2Forders%2Frecord.ts")).toEqual({
      page: "reviews", review: "demo-1", tab: "diff", file: "src/orders/record.ts",
    });
  });

  it("ignores the file and line unless the diff tab is open", () => {
    expect(readLocation("?review=demo-1&tab=tour&file=src/a.ts&line=4")).toEqual({ page: "reviews", review: "demo-1", tab: "tour" });
    expect(readLocation("?review=demo-1&file=src/a.ts")).toEqual({ page: "reviews", review: "demo-1", tab: "review" });
    // A tab, and so a file, needs a review to belong to.
    expect(readLocation("?tab=diff&file=src/a.ts")).toEqual({ page: "reviews", review: undefined, tab: "review" });
  });

  it("keeps legitimate repository file names in a deep link", () => {
    for (const file of ["app/users/[id]/page.tsx", "app/(auth)/login/page.tsx", "docs/one pager.md", "src/@scope/pkg/file.test.ts"]) {
      expect(readLocation(`?review=a1&tab=diff&file=${encodeURIComponent(file)}`).file, file).toBe(file);
    }
  });

  it("rejects a file path that could leave the repository or a line out of range", () => {
    for (const file of ["/etc/passwd", "..%2Fsecrets%2F.env", "src%2F..%2F..%2Fb", "%00", "src%2Fa.ts%0A", "..", "src%2F..%2Fb"]) {
      expect(readLocation(`?review=a1&tab=diff&file=${file}`).file, file).toBeUndefined();
    }
    expect(readLocation(`?review=a1&tab=diff&file=${"a".repeat(401)}`).file).toBeUndefined();
    expect(readLocation("?review=a1&tab=diff&file=src%2Fa.ts&line=0").line).toBeUndefined();
    expect(readLocation("?review=a1&tab=diff&file=src%2Fa.ts&line=-4").line).toBeUndefined();
    expect(readLocation("?review=a1&tab=diff&file=src%2Fa.ts&line=1.5").line).toBeUndefined();
    expect(readLocation("?review=a1&tab=diff&file=src%2Fa.ts&line=9999999").line).toBeUndefined();
  });

  it("tolerates a missing question mark and unrelated params", () => {
    expect(readLocation("review=a1&tab=tour&utm_source=x")).toEqual({ page: "reviews", review: "a1", tab: "tour" });
  });
});

describe("locationSearch", () => {
  it("omits defaults", () => {
    expect(locationSearch({ page: "reviews", tab: "review" })).toBe("");
    expect(locationSearch({ page: "reviews", review: "a1", tab: "review" })).toBe("?review=a1");
    expect(locationSearch({ page: "reviews", review: "a1", tab: "chat" })).toBe("?review=a1&tab=chat");
    expect(locationSearch({ page: "settings", review: "a1", tab: "chat" })).toBe("?page=settings");
  });

  it("does not write a tab without a review", () => {
    expect(locationSearch({ page: "reviews", tab: "chat" })).toBe("");
  });

  it("writes the file and line only on the diff tab", () => {
    expect(locationSearch({ page: "reviews", review: "a1", tab: "diff", file: "src/a.ts", line: 12 }))
      .toBe("?review=a1&tab=diff&file=src%2Fa.ts&line=12");
    expect(locationSearch({ page: "reviews", review: "a1", tab: "diff", file: "src/a.ts" }))
      .toBe("?review=a1&tab=diff&file=src%2Fa.ts");
    expect(locationSearch({ page: "reviews", review: "a1", tab: "tour", file: "src/a.ts", line: 12 }))
      .toBe("?review=a1&tab=tour");
    expect(locationSearch({ page: "reviews", tab: "diff", file: "src/a.ts" })).toBe("");
  });

  it("round-trips the diff deep link", () => {
    const location = { page: "reviews", review: "demo-1", tab: "diff", file: "src/orders/reconcile.ts", line: 74 } as const;
    expect(readLocation(locationSearch(location))).toEqual(location);
  });

  it("round-trips through readLocation", () => {
    for (const location of [
      { page: "reviews", review: "demo-25", tab: "tour" },
      { page: "reviews", review: "demo-25", tab: "overview" },
      { page: "reviews", review: "demo-25", tab: "live" },
      { page: "reviews", review: "x_Y-1", tab: "review" },
      { page: "settings", tab: "review" },
    ] as const) {
      expect(readLocation(locationSearch(location))).toEqual({ review: undefined, ...location });
    }
  });
});
