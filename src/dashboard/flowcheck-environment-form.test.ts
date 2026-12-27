import { describe, expect, it } from "vitest";
import {
  buildDuration, customDomains, errorText, isBusy, networkProblem, parsePullRequests, simulationUnavailable, variableProblem,
} from "./flowcheck-environment-form";

describe("network policy input", () => {
  it("reads one domain per line, lowercased and without repeats", () => {
    expect(customDomains(" API.example.com\n\n*.cdn.test, api.example.com \n")).toEqual(["api.example.com", "*.cdn.test"]);
  });

  it("holds back a custom list that is empty or over 100 while the internet is on", () => {
    const policy = { internet: true, domains: "custom" as const, custom: [] as string[] };
    expect(networkProblem(policy)).toBeDefined();
    expect(networkProblem({ ...policy, internet: false })).toBeUndefined();
    const hundred = Array.from({ length: 100 }, (_, index) => `h${index}.test`);
    expect(networkProblem({ ...policy, custom: hundred })).toBeUndefined();
    expect(networkProblem({ ...policy, custom: [...hundred, "one-more.test"] })).toBeDefined();
  });
});

describe("variableProblem", () => {
  it("refuses bad names and adding over an existing one, but allows replacing it", () => {
    expect(variableProblem("api_key", [], false)).toBeDefined();
    expect(variableProblem("1KEY", [], false)).toBeDefined();
    expect(variableProblem("A".repeat(65), [], false)).toBeDefined();
    expect(variableProblem("API_KEY", ["API_KEY"], false)).toBeDefined();
    expect(variableProblem("API_KEY", ["API_KEY"], true)).toBeUndefined();
  });
});

describe("parsePullRequests", () => {
  it("accepts numbers with or without # and counts a repeat once", () => {
    expect(parsePullRequests("#4, 9 4", 2)).toEqual({ numbers: [4, 9] });
  });

  it("refuses empty input, non-numbers, zero and more than are left", () => {
    for (const text of ["  ", "4a", "0", "-3", "1.5"]) expect(parsePullRequests(text, 5)).toHaveProperty("error");
    expect(parsePullRequests("1 2 3 4 5", 5)).toHaveProperty("numbers");
    expect(parsePullRequests("1 2 3 4 5 6", 5)).toHaveProperty("error");
    expect(parsePullRequests("1 2", 1)).toHaveProperty("error");
  });
});

describe("simulationUnavailable", () => {
  const view = { needsBuild: false, builds: [], simulations: { used: 4, limit: 5 } };

  it("is silent while a matching build exists and simulations are left", () => {
    expect(simulationUnavailable(view)).toBeUndefined();
  });

  it("names the reason: no build, a running build, or the limit", () => {
    expect(simulationUnavailable({ ...view, needsBuild: true })).toMatch(/successful build/);
    expect(simulationUnavailable({ ...view, needsBuild: true, builds: [{ status: "building" }] })).toMatch(/build is running/);
    expect(simulationUnavailable({ ...view, simulations: { used: 5, limit: 5 } })).toMatch(/All 5/);
  });
});

describe("isBusy", () => {
  it("is true only while a build or a simulation is running", () => {
    expect(isBusy({ builds: [{ status: "failed" }], simulations: { runs: [{ status: "passed" }] } })).toBe(false);
    expect(isBusy({ builds: [{ status: "building" }], simulations: { runs: [] } })).toBe(true);
    expect(isBusy({ builds: [], simulations: { runs: [{ status: "running" }] } })).toBe(true);
  });
});

describe("buildDuration", () => {
  it("shows seconds, then minutes, and says when a build has not finished", () => {
    expect(buildDuration({ startedAt: 1000, finishedAt: 60_000 })).toBe("59s");
    expect(buildDuration({ startedAt: 0, finishedAt: 125_000 })).toBe("2m 5s");
    expect(buildDuration({ startedAt: 0 })).toBe("not finished");
  });
});

describe("errorText", () => {
  it("shows the server message with its field and a sentence for known codes", () => {
    expect(errorText({ code: "invalid", field: "setupScript", message: "too long" })).toBe("setupScript: too long");
    expect(errorText({ code: "build_running" })).toBe("A build is already running.");
    expect(errorText({ code: "not_found" })).toContain("not_found");
    expect(errorText(undefined)).toBe("The request failed.");
  });
});
