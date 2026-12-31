import { describe, expect, it } from "vitest";
import type { RunRule, RunSettingsOverrides } from "../flowcheck/types";
import {
  draftFromOverrides,
  newRuleFields,
  organizationScope,
  overridesFromDraft,
  parseList,
  parseLogin,
  ruleConditions,
  setDraftField,
  toggleEvent,
} from "./flowcheck-configuration-form";

const docsRule: RunRule = { id: "docs", name: "Docs", branches: ["main"], labels: ["docs"], authors: [], paths: ["docs/**"] };

describe("parseList", () => {
  it("splits on commas and new lines, trims, and drops blanks and repeats", () => {
    expect(parseList(" main, release/*\n main ,, \n")).toEqual(["main", "release/*"]);
  });
});

describe("toggleEvent", () => {
  it("lists the chosen events in the form's order, whichever box was ticked first", () => {
    const withReady = toggleEvent([], "ready_for_review", true);
    expect(toggleEvent(withReady, "opened", true)).toEqual(["opened", "ready_for_review"]);
  });

  it("can leave no events chosen", () => {
    expect(toggleEvent(["opened"], "opened", false)).toEqual([]);
  });
});

describe("setDraftField", () => {
  it("removes a field set to undefined, so the scope inherits it again", () => {
    const draft = setDraftField(draftFromOverrides({ enabled: false }), "enabled", undefined);
    expect(draft).not.toHaveProperty("enabled");
  });
});

describe("overridesFromDraft", () => {
  it("sends only the fields a person set, so the rest stay inherited", () => {
    const draft = setDraftField(draftFromOverrides({ enabled: false, liveProgress: true }), "enabled", undefined);
    expect(overridesFromDraft(draft, "owner/repo")).toEqual({ ok: true, overrides: { liveProgress: true } });
  });

  it("round-trips saved overrides through the form unchanged", () => {
    const saved: RunSettingsOverrides = {
      enabled: true,
      when: "sometimes",
      rules: [docsRule],
      events: ["opened", "synchronize"],
      autoApprove: false,
      generatedFlows: "run",
    };
    expect(overridesFromDraft(draftFromOverrides(saved), "owner/repo")).toEqual({ ok: true, overrides: saved });
  });

  it("refuses a rule without a name", () => {
    const result = overridesFromDraft({ rules: [{ ...newRuleFields("a"), branches: "main" }] }, organizationScope);
    expect(result).toMatchObject({ ok: false, problem: { field: "rules.0.name" } });
  });

  it("refuses a rule with no condition, because it would match nothing", () => {
    const result = overridesFromDraft({ rules: [{ ...newRuleFields("b"), name: "Empty" }] }, organizationScope);
    expect(result).toMatchObject({ ok: false, problem: { field: "rules.0.branches" } });
  });

  it("trims the name, drops repeated items, and keeps the organization's empty rule list", () => {
    const named = overridesFromDraft({ rules: [{ ...newRuleFields("c"), name: "  Api ", paths: "src/api/**, src/api/**" }] }, "owner/repo");
    expect(named).toEqual({ ok: true, overrides: { rules: [{ id: "c", name: "Api", branches: [], labels: [], authors: [], paths: ["src/api/**"] }] } });
    expect(overridesFromDraft({ rules: [] }, organizationScope)).toEqual({ ok: true, overrides: { rules: [] } });
  });

  it("leaves a repository's rules out when it has none of its own, so the organization's apply", () => {
    expect(overridesFromDraft({ rules: [] }, "owner/repo")).toEqual({ ok: true, overrides: {} });
  });

  it("sends only repository-owned rules so inherited rules remain additive", () => {
    const own = { ...newRuleFields("repo-rule"), name: "UI", labels: "frontend" };
    expect(overridesFromDraft({ rules: [own] }, "owner/repo")).toEqual({
      ok: true,
      overrides: {
        rules: [{ id: "repo-rule", name: "UI", branches: [], labels: ["frontend"], authors: [], paths: [] }],
      },
    });
  });
});

describe("ruleConditions", () => {
  it("names only the conditions a rule has, in order", () => {
    expect(ruleConditions(docsRule)).toEqual(["branches main", "labels docs", "paths docs/**"]);
  });
});

describe("parseLogin", () => {
  it("accepts a GitHub login and trims it", () => {
    expect(parseLogin("  octo-cat ")).toBe("octo-cat");
    expect(parseLogin("a".repeat(39))).toBe("a".repeat(39));
  });

  it("refuses text GitHub would not accept as a login", () => {
    for (const text of ["", "-octo", "octo-", "octo--cat", "octo_cat", "octo cat", "a".repeat(40)]) {
      expect(parseLogin(text)).toBeUndefined();
    }
  });
});
