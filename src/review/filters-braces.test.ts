import { describe, expect, it } from "vitest";
import { globMatch, matchField } from "./filters.ts";

describe("per-PR filter alternatives (TRIG-15)", () => {
  it("matches any of the comma-separated alternatives inside braces", () => {
    expect(globMatch("*.{ts,tsx}", "app.ts")).toBe(true);
    expect(globMatch("*.{ts,tsx}", "app.tsx")).toBe(true);
    expect(globMatch("*.{ts,tsx}", "app.js")).toBe(false);
    expect(globMatch("{wip,draft}", "draft")).toBe(true);
    expect(globMatch("{wip,draft}", "drafted")).toBe(false);
  });

  it("combines alternatives with the other wildcards and keeps everything else literal", () => {
    expect(globMatch("release/{1.x,2.*}", "release/2.3")).toBe(true);
    expect(globMatch("release/{1.x,2.*}", "release/1.2")).toBe(false);
    expect(globMatch("{v1.0,v2}", "v1x0")).toBe(false);
    expect(globMatch("{a[bot],b}", "a[bot]")).toBe(true);
  });

  it("nests braces", () => {
    expect(globMatch("{a,b{c,d}}", "a")).toBe(true);
    expect(globMatch("{a,b{c,d}}", "bd")).toBe(true);
    expect(globMatch("{a,b{c,d}}", "b")).toBe(false);
  });

  it("treats a brace that never closes, and a comma outside braces, as literal text", () => {
    expect(globMatch("a{b,c", "a{b,c")).toBe(true);
    expect(globMatch("a{b,c", "ab")).toBe(false);
    expect(globMatch("a,b", "a,b")).toBe(true);
    expect(globMatch("a,b", "a")).toBe(false);
  });

  it("applies alternatives to the list filters through matchField", () => {
    expect(matchField(["{wip,draft}*"], ["draft: login"])).toEqual({ pattern: "{wip,draft}*", value: "draft: login" });
    expect(matchField(["{wip,draft}*"], ["ready"])).toBeUndefined();
  });
});
