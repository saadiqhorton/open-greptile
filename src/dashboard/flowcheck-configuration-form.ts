import type { RunEvent, RunRule, RunSettings, RunSettingsOverrides } from "../flowcheck/types";

/** The scope of the organization default. Repository scopes are `owner/repo`. */
export const organizationScope = "*";

export type RunSettingField = Exclude<keyof RunSettings, "rules">;

export const runEventOptions: Array<{ event: RunEvent; label: string }> = [
  { event: "opened", label: "Opened" },
  { event: "synchronize", label: "New commits" },
  { event: "reopened", label: "Reopened" },
  { event: "ready_for_review", label: "Ready for review" },
];

export const whenOptions: Array<{ value: RunSettings["when"]; label: string }> = [
  { value: "always", label: "Always" },
  { value: "sometimes", label: "Sometimes" },
];

export const generatedFlowOptions: Array<{ value: RunSettings["generatedFlows"]; label: string }> = [
  { value: "approve", label: "Wait for approval" },
  { value: "run", label: "Run at once" },
];

/** A rule as the form holds it: lists stay as typed, so a comma can be typed before the next item. */
export interface RuleFields {
  id: string;
  name: string;
  /** Comma- or line-separated. */
  branches: string;
  labels: string;
  authors: string;
  paths: string;
}

/** One scope's overrides as the form holds them. An absent key means "inherit", so it is never sent. */
export type RunSettingsDraft = Omit<RunSettingsOverrides, "rules"> & { rules?: RuleFields[] };

export interface DraftProblem {
  field: string;
  message: string;
}

export type DraftResult = { ok: true; overrides: RunSettingsOverrides } | { ok: false; problem: DraftProblem };

/** Comma- or line-separated text as a list: trimmed, blanks and repeats dropped, first order kept. */
export function parseList(text: string): string[] {
  const items = new Set<string>();
  for (const item of text.split(/[,\n]/)) {
    const value = item.trim();
    if (value) items.add(value);
  }
  return [...items];
}

export function formatList(values: readonly string[] | undefined): string {
  return (values ?? []).join(", ");
}

function ruleFields(rule: RunRule): RuleFields {
  return {
    id: rule.id,
    name: rule.name,
    branches: formatList(rule.branches),
    labels: formatList(rule.labels),
    authors: formatList(rule.authors),
    paths: formatList(rule.paths),
  };
}

export function newRuleFields(id: string): RuleFields {
  return { id, name: "", branches: "", labels: "", authors: "", paths: "" };
}

export function draftFromOverrides(overrides: RunSettingsOverrides): RunSettingsDraft {
  const { rules, ...settings } = overrides;
  return rules === undefined ? settings : { ...settings, rules: rules.map(ruleFields) };
}

/** Sets one field, or removes it when `value` is undefined so the scope inherits it again. */
export function setDraftField<K extends RunSettingField>(draft: RunSettingsDraft, key: K, value: RunSettings[K] | undefined): RunSettingsDraft {
  const next: Record<string, unknown> = { ...draft };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next as RunSettingsDraft;
}

/** The chosen events, in the order the form lists them. */
export function toggleEvent(events: readonly RunEvent[], event: RunEvent, on: boolean): RunEvent[] {
  const chosen = new Set(events);
  if (on) chosen.add(event);
  else chosen.delete(event);
  return runEventOptions.map((option) => option.event).filter((item) => chosen.has(item));
}

/** The conditions a rule has, in the order they are checked. Used to show inherited rules read-only. */
export function ruleConditions(rule: Pick<RunRule, "branches" | "labels" | "authors" | "paths">): string[] {
  const parts: string[] = [];
  if (rule.branches.length) parts.push(`branches ${rule.branches.join(", ")}`);
  if (rule.labels.length) parts.push(`labels ${rule.labels.join(", ")}`);
  if (rule.authors.length) parts.push(`authors ${rule.authors.join(", ")}`);
  if (rule.paths.length) parts.push(`paths ${rule.paths.join(", ")}`);
  return parts;
}

/**
 * The payload to save for one scope. A repository that has no rules of its own sends none, so it
 * keeps the organization's rules. A rule needs a name and at least one condition: with no condition
 * it would match nothing.
 */
export function overridesFromDraft(draft: RunSettingsDraft, scope: string): DraftResult {
  const { rules, ...settings } = draft;
  const overrides: RunSettingsOverrides = { ...settings };
  if (rules === undefined) return { ok: true, overrides };

  const built: RunRule[] = [];
  for (const [index, rule] of rules.entries()) {
    const name = rule.name.trim();
    if (!name) return { ok: false, problem: { field: `rules.${index}.name`, message: "Give each rule a name." } };
    const parsed = {
      branches: parseList(rule.branches),
      labels: parseList(rule.labels),
      authors: parseList(rule.authors),
      paths: parseList(rule.paths),
    };
    const hasCondition = Object.values(parsed).some((list) => list.length > 0);
    if (!hasCondition) {
      return { ok: false, problem: { field: `rules.${index}.branches`, message: "Add a branch, label, author or file path to each rule. A rule with none matches nothing." } };
    }
    built.push({ id: rule.id, name, ...parsed });
  }

  if (scope !== organizationScope && built.length === 0) return { ok: true, overrides };
  overrides.rules = built;
  return { ok: true, overrides };
}

const loginPattern = /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/;

/** A GitHub login as typed, or undefined when GitHub would not accept it. */
export function parseLogin(text: string): string | undefined {
  const login = text.trim();
  return loginPattern.test(login) ? login : undefined;
}
