import { useId, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import type { CommentType, ReviewSettings } from "../../review/policy";
import type { SummarySectionId } from "../../review/summary";
import { errorMessage, update } from "../api";
import { CustomContextEditor, RulesEditor, customContextTextLimit, ruleLimit, ruleTextLimit } from "./RulesEditor";
import type { CustomContextDraft, RuleDraft } from "./RulesEditor";
import type { AutoMaxTier, TierSetting } from "../../review/tier-contract";
import { TierRulesEditor, tierRuleDrafts, tierRulesFromDrafts } from "./TierRulesEditor";
import type { TierRuleDraft } from "./TierRulesEditor";

// The dashboard edits the same keys a repository file sets. A control left on its inherit option is omitted from the saved object.
// Keys the form does not show are kept from the saved settings and written back unchanged.

const commentTypeIds: CommentType[] = ["logic", "syntax", "style"];
const strictnessLabels = { "1": "Lenient · every level", "2": "Default · balanced", "3": "Strict · P0 only" } as const;
const summarySections: Record<SummarySectionId, string> = {
  text: "Summary text",
  findings: "Summary findings",
  confidence: "Summary confidence",
  diagram: "Summary diagram",
};
const summaryCollapseLabels: Record<SummarySectionId, string> = {
  text: "Text section collapsed",
  findings: "Findings section collapsed",
  confidence: "Confidence section collapsed",
  diagram: "Diagram section collapsed",
};
const summarySectionIds = Object.keys(summarySections) as SummarySectionId[];
const instructionsLimit = 102_400;
const byteLength = (value: string): number => new TextEncoder().encode(value).length;
const ignorePatternsLimit = 10_000;

const listSettingKeys = ["disabledLabels", "labels", "excludeAuthors", "includeAuthors", "excludeBranches", "includeBranches", "ignoreKeywords", "includeKeywords"] as const;
type ListSettingKey = (typeof listSettingKeys)[number];
const listSettingLabels: Record<ListSettingKey, string> = {
  disabledLabels: "Disabled labels",
  labels: "Include labels",
  excludeAuthors: "Exclude authors",
  includeAuthors: "Include authors",
  excludeBranches: "Exclude branches",
  includeBranches: "Include branches",
  ignoreKeywords: "Ignore keywords",
  includeKeywords: "Include keywords",
};

const greptileSectionKeys = ["summarySection", "findingsSection", "issuesTableSection", "confidenceScoreSection", "sequenceDiagramSection"] as const;
type GreptileSectionKey = (typeof greptileSectionKeys)[number];
const greptileSectionLabels: Record<GreptileSectionKey, string> = {
  summarySection: "Summary block",
  findingsSection: "Findings block",
  issuesTableSection: "Issues table block",
  confidenceScoreSection: "Confidence block",
  sequenceDiagramSection: "Diagram block",
};
const greptileFields = ["included", "collapsible", "defaultOpen"] as const;
type GreptileField = (typeof greptileFields)[number];
const greptileFieldLabels: Record<GreptileField, string> = { included: "included", collapsible: "collapsible", defaultOpen: "open by default" };
/** Yes, No, or inherit. */
type Tri = "" | "yes" | "no";
type GreptileSectionDraft = Record<GreptileField, Tri>;
type GreptileSectionSetting = NonNullable<ReviewSettings["summarySection"]>;
type AutoReviewLevel = "" | "never" | "open" | "push" | "rebase";
const autoReviewByLevel: Record<Exclude<AutoReviewLevel, "">, NonNullable<ReviewSettings["autoReview"]>> = {
  never: [],
  open: ["open"],
  push: ["open", "push"],
  rebase: ["open", "push", "rebase"],
};
const commentHeaderLimit = 10_000;
/** Settings the form owns. A save replaces these and keeps every other key from the saved settings. */
const formSettingKeys = [
  "strictness",
  "effort",
  "autoMaxTier",
  "tierRules",
  "commentTypes",
  "instructions",
  "reviewDrafts",
  "ignorePatterns",
  "filters",
  "summary",
  "rules",
  "disabledRules",
  "customContext",
  "statusCheck",
  "statusCommentsEnabled",
  "postCleanSummary",
  ...listSettingKeys,
  ...greptileSectionKeys,
  "enabled",
  "autoReview",
  "hideFooter",
  "fixWithAI",
  "updateSummaryOnly",
  "requiredConfidenceScore",
  "commentHeader",
  "autoApprove",
];
const formFilterKeys = ["labels", "authors", "baseBranches"];
const formSummaryKeys = [...summarySectionIds, "badge", "target"];
const approvalListKeys = ["includePaths", "excludePaths", "includeAuthors", "excludeAuthors", "includeBranches", "excludeBranches", "labels", "disabledLabels", "includeRepositories", "excludeRepositories"] as const;
const approvalKeywordKeys = ["includeKeywords", "ignoreKeywords"] as const;
const approvalFilterKeys = [...approvalListKeys, ...approvalKeywordKeys] as const;
type ApprovalFilterKey = (typeof approvalFilterKeys)[number];
const approvalFilterLabels: Record<ApprovalFilterKey, string> = {
  includePaths: "Approve only PRs that touch these paths",
  excludePaths: "Never approve PRs that touch these paths",
  includeAuthors: "Approve only these authors",
  excludeAuthors: "Never approve these authors",
  includeBranches: "Approve only these base branches",
  excludeBranches: "Never approve these base branches",
  labels: "Approve only with these labels",
  disabledLabels: "Never approve with these labels",
  includeRepositories: "Approve only these repositories",
  excludeRepositories: "Never approve these repositories",
  includeKeywords: "Approve only when the title or description has",
  ignoreKeywords: "Never approve when the title or description has",
};

type SummarySectionDraft = { enabled: "" | "shown" | "hidden"; collapsed: "" | "collapsed" | "expanded" };
type SummaryTargetSetting = NonNullable<NonNullable<ReviewSettings["summary"]>["target"]>;

/** Form state. Empty strings and `undefined` mean "inherit", so an unset control is never saved. */
export interface ReviewSettingsDraft {
  strictness: "" | "1" | "2" | "3";
  /** Review tier; empty inherits. `NONE` stops automatic reviews and manual or comment requests still run. */
  effort: "" | TierSetting;
  /** The deepest tier Auto may pick; only shown and saved when the tier is Auto or inherited. */
  autoMaxTier: "" | AutoMaxTier;
  /** Ordered tier rules; an empty list inherits. */
  tierRules: TierRuleDraft[];
  /** `undefined` inherits the comment types; otherwise the listed kinds are allowed (at least one). */
  commentTypes: CommentType[] | undefined;
  instructions: string;
  reviewDrafts: "" | "review" | "skip";
  ignorePatterns: string;
  labels: string;
  authors: string;
  baseBranches: string;
  summary: Record<SummarySectionId, SummarySectionDraft>;
  badge: "" | "shown" | "hidden";
  target: "" | SummaryTargetSetting;
  statusCheck: "" | "on" | "off";
  statusCommentsEnabled: "" | "on" | "off";
  postCleanSummary: "" | "on" | "off";
  rules: RuleDraft[];
  disabledRules: string;
  enabled: "" | "on" | "off";
  autoReview: AutoReviewLevel;
  hideFooter: "" | "on" | "off";
  fixWithAI: "" | "on" | "off";
  updateSummaryOnly: "" | "on" | "off";
  requiredConfidenceScore: "" | "0" | "1" | "2" | "3" | "4" | "5";
  commentHeader: string;
  autoApprove: "" | "on" | "off";
  /** Auto-approve filters, one entry per line (keywords as typed). */
  approval: Record<ApprovalFilterKey, string>;
  /** Highest risk level an automatic approval may cover; empty inherits the policy default (Critical). */
  riskCeiling: "" | "low" | "medium" | "high" | "critical";
  /** Organization risk definitions, free text. */
  riskDefinitions: string;
  /** Greptile section keys. Each field is inherited, or set to yes or no. */
  greptile: Record<GreptileSectionKey, GreptileSectionDraft>;
  /** Top-level list settings, one entry per line. */
  lists: Record<ListSettingKey, string>;
  /** Custom context: scoped rules, documentation files and free-form entries. */
  customContext: CustomContextDraft;
  /** The saved settings as loaded. Keys the form does not show are written back from here. */
  preserved: ReviewSettings;
}

function toLines(list: string[] | undefined): string {
  return list?.join("\n") ?? "";
}

function fromLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
}

/** Saved customContext as form entries, one scope glob per line. */
function customContextDraft(value: ReviewSettings["customContext"]): CustomContextDraft {
  return {
    rules: (value?.rules ?? []).map((item) => ({ text: item.rule, scope: toLines(item.scope) })),
    files: (value?.files ?? []).map((item) => ({ path: item.path, description: item.description ?? "", scope: toLines(item.scope) })),
    other: (value?.other ?? []).map((item) => ({ content: item.content, scope: toLines(item.scope) })),
  };
}

/** The customContext form entries as saved settings; `undefined` when no entries are set. */
function customContextSettings(draft: CustomContextDraft): ReviewSettings["customContext"] {
  const value: NonNullable<ReviewSettings["customContext"]> = {};
  if (draft.rules.length) {
    value.rules = draft.rules.map((item) => {
      const scope = fromLines(item.scope);
      return scope.length ? { rule: item.text.trim(), scope } : { rule: item.text.trim() };
    });
  }
  if (draft.files.length) {
    value.files = draft.files.map((item) => {
      const scope = fromLines(item.scope);
      const description = item.description.trim();
      return { path: item.path.trim(), ...(description ? { description } : {}), ...(scope.length ? { scope } : {}) };
    });
  }
  if (draft.other.length) {
    value.other = draft.other.map((item) => {
      const scope = fromLines(item.scope);
      return scope.length ? { content: item.content.trim(), scope } : { content: item.content.trim() };
    });
  }
  return Object.keys(value).length ? value : undefined;
}

/** Saved approval filter values as form text: lists one per line, keywords as saved. */
function approvalText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join("\n") : value ?? "";
}

/** Copies an object without the given keys. */
function omit<T extends object>(value: T | undefined, keys: readonly string[]): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => !keys.includes(key))) as Partial<T>;
}

function shownState(value: boolean | undefined): "" | "shown" | "hidden" {
  if (value === undefined) return "";
  return value ? "shown" : "hidden";
}

function onOffState(value: boolean | undefined): "" | "on" | "off" {
  if (value === undefined) return "";
  return value ? "on" : "off";
}

function sectionDraft(value: NonNullable<NonNullable<ReviewSettings["summary"]>["text"]> | undefined): SummarySectionDraft {
  if (value === undefined) return { enabled: "", collapsed: "" };
  if (typeof value === "boolean") return { enabled: shownState(value), collapsed: "" };
  return {
    enabled: shownState(value.enabled),
    collapsed: value.collapsed === undefined ? "" : value.collapsed ? "collapsed" : "expanded",
  };
}

function triState(value: boolean | null | undefined): Tri {
  if (value === undefined || value === null) return "";
  return value ? "yes" : "no";
}

function greptileDraft(value: GreptileSectionSetting | undefined): GreptileSectionDraft {
  return { included: triState(value?.included), collapsible: triState(value?.collapsible), defaultOpen: triState(value?.defaultOpen) };
}

function autoReviewLevel(events: readonly string[] | undefined): AutoReviewLevel {
  if (events === undefined) return "";
  if (events.includes("rebase")) return "rebase";
  if (events.includes("push")) return "push";
  if (events.includes("open")) return "open";
  return "never";
}

/** The form state for saved settings; `undefined` gives an all-inherit draft. */
export function draftFromSettings(settings?: ReviewSettings): ReviewSettingsDraft {
  const summary = settings?.summary;
  return {
    strictness: settings?.strictness ? String(settings.strictness) as "1" | "2" | "3" : "",
    effort: settings?.effort ?? "",
    autoMaxTier: settings?.autoMaxTier ?? "",
    tierRules: tierRuleDrafts(settings?.tierRules),
    commentTypes: settings?.commentTypes ? [...settings.commentTypes] : undefined,
    instructions: [settings?.instructions ?? ""].flat().join("\n\n"),
    reviewDrafts: settings?.reviewDrafts === undefined ? "" : settings.reviewDrafts ? "review" : "skip",
    ignorePatterns: settings?.ignorePatterns ?? "",
    labels: toLines(settings?.filters?.labels),
    authors: toLines(settings?.filters?.authors),
    baseBranches: toLines(settings?.filters?.baseBranches),
    summary: {
      text: sectionDraft(summary?.text),
      findings: sectionDraft(summary?.findings),
      confidence: sectionDraft(summary?.confidence),
      diagram: sectionDraft(summary?.diagram),
    },
    badge: shownState(summary?.badge),
    target: summary?.target ?? "",
    statusCheck: onOffState(settings?.statusCheck),
    statusCommentsEnabled: onOffState(settings?.statusCommentsEnabled),
    postCleanSummary: onOffState(settings?.postCleanSummary),
    rules: (settings?.rules ?? []).map((rule) => ({
      id: rule.id ?? "",
      text: rule.rule,
      scope: toLines(rule.scope),
      severity: rule.severity ?? "",
      enabled: rule.enabled !== false,
      ...(rule.enforced ? { enforced: true } : {}),
    })),
    disabledRules: toLines(settings?.disabledRules),
    lists: Object.fromEntries(listSettingKeys.map((key) => [key, toLines(settings?.[key])])) as Record<ListSettingKey, string>,
    enabled: onOffState(settings?.enabled),
    autoReview: autoReviewLevel(settings?.autoReview),
    hideFooter: onOffState(settings?.hideFooter),
    fixWithAI: onOffState(settings?.fixWithAI),
    updateSummaryOnly: onOffState(settings?.updateSummaryOnly),
    requiredConfidenceScore: settings?.requiredConfidenceScore === undefined ? "" : String(settings.requiredConfidenceScore) as ReviewSettingsDraft["requiredConfidenceScore"],
    commentHeader: settings?.commentHeader ?? "",
    autoApprove: onOffState(settings?.autoApprove?.enabled),
    approval: Object.fromEntries(approvalFilterKeys.map((key) => [key, approvalText(settings?.autoApprove?.filters?.[key])])) as Record<ApprovalFilterKey, string>,
    riskCeiling: (settings?.autoApprove?.riskCeiling ?? "") as ReviewSettingsDraft["riskCeiling"],
    riskDefinitions: settings?.autoApprove?.riskDefinitions ?? "",
    greptile: Object.fromEntries(greptileSectionKeys.map((key) => [key, greptileDraft(settings?.[key])])) as Record<GreptileSectionKey, GreptileSectionDraft>,
    customContext: customContextDraft(settings?.customContext),
    preserved: settings ?? {},
  };
}

/** The settings a draft saves, with inherited controls left out. `settings` is `undefined` when everything inherits. */
export function settingsFromDraft(draft: ReviewSettingsDraft): { settings?: ReviewSettings; error?: string } {
  if (byteLength(draft.instructions) > instructionsLimit) return { error: `Instructions can be at most ${instructionsLimit.toLocaleString("en-US")} bytes.` };
  if (draft.ignorePatterns.length > ignorePatternsLimit) return { error: `Ignore patterns can be at most ${ignorePatternsLimit} characters.` };
  if (draft.commentTypes !== undefined && draft.commentTypes.length === 0) return { error: "Choose at least one comment type, or use the inherited value." };
  if (draft.rules.length > ruleLimit) return { error: `A review can have at most ${ruleLimit} rules.` };
  const tierRules = tierRulesFromDrafts(draft.tierRules);
  if (tierRules.error) return { error: tierRules.error };
  if (draft.commentHeader.length > commentHeaderLimit) return { error: `The comment header can be at most ${commentHeaderLimit.toLocaleString("en-US")} characters.` };
  const ids = new Set<string>();
  for (const [index, rule] of draft.rules.entries()) {
    if (!rule.text.trim()) return { error: `Rule ${index + 1} needs text. Add the text or remove the rule.` };
    if (rule.text.length > ruleTextLimit) return { error: `Rule ${index + 1} can be at most ${ruleTextLimit} characters.` };
    const id = rule.id.trim();
    if (id) {
      if (ids.has(id)) return { error: `Rule ids must be unique, and "${id}" is used twice.` };
      ids.add(id);
    }
  }
  if (fromLines(draft.disabledRules).length > ruleLimit) return { error: `Disabled rule ids can be at most ${ruleLimit}.` };
  for (const [index, item] of draft.customContext.rules.entries()) {
    if (!item.text.trim()) return { error: `Context rule ${index + 1} needs text. Add the text or remove the rule.` };
    if (byteLength(item.text) > customContextTextLimit) return { error: `Context rule ${index + 1} can be at most ${customContextTextLimit.toLocaleString("en-US")} bytes.` };
  }
  for (const [index, item] of draft.customContext.files.entries()) {
    if (!item.path.trim()) return { error: `Context file ${index + 1} needs a path. Add the path or remove the file.` };
  }
  for (const [index, item] of draft.customContext.other.entries()) {
    if (!item.content.trim()) return { error: `Context entry ${index + 1} needs text. Add the text or remove the entry.` };
    if (byteLength(item.content) > customContextTextLimit) return { error: `Context entry ${index + 1} can be at most ${customContextTextLimit.toLocaleString("en-US")} bytes.` };
  }

  const settings = omit<ReviewSettings>(draft.preserved, formSettingKeys) as ReviewSettings;
  if (draft.strictness) settings.strictness = Number(draft.strictness) as 1 | 2 | 3;
  if (draft.effort) settings.effort = draft.effort;
  if (draft.autoMaxTier && (draft.effort === "" || draft.effort === "AUTO")) settings.autoMaxTier = draft.autoMaxTier;
  if (tierRules.rules) settings.tierRules = tierRules.rules;
  if (draft.commentTypes) settings.commentTypes = [...draft.commentTypes];
  if (draft.instructions.trim()) settings.instructions = draft.instructions;
  if (draft.reviewDrafts) settings.reviewDrafts = draft.reviewDrafts === "review";
  if (draft.ignorePatterns.trim()) settings.ignorePatterns = draft.ignorePatterns;

  const filters = omit<NonNullable<ReviewSettings["filters"]>>(draft.preserved.filters, formFilterKeys);
  const labels = fromLines(draft.labels);
  const authors = fromLines(draft.authors);
  const baseBranches = fromLines(draft.baseBranches);
  if (labels.length) filters.labels = labels;
  if (authors.length) filters.authors = authors;
  if (baseBranches.length) filters.baseBranches = baseBranches;
  if (Object.keys(filters).length) settings.filters = filters;

  const summary = omit<NonNullable<ReviewSettings["summary"]>>(draft.preserved.summary, formSummaryKeys);
  for (const id of summarySectionIds) {
    const section = draft.summary[id];
    const value: { enabled?: boolean; collapsed?: boolean } = {};
    if (section.enabled) value.enabled = section.enabled === "shown";
    if (section.collapsed) value.collapsed = section.collapsed === "collapsed";
    if (Object.keys(value).length) summary[id] = value;
  }
  if (draft.badge) summary.badge = draft.badge === "shown";
  if (draft.target) summary.target = draft.target;
  if (Object.keys(summary).length) settings.summary = summary;

  if (draft.rules.length) {
    settings.rules = draft.rules.map((rule) => {
      const item: NonNullable<ReviewSettings["rules"]>[number] = { rule: rule.text.trim(), enabled: rule.enabled };
      if (rule.id.trim()) item.id = rule.id.trim();
      const scope = fromLines(rule.scope);
      if (scope.length) item.scope = scope;
      if (rule.severity) item.severity = rule.severity;
      if (rule.enforced) item.enforced = true;
      return item;
    });
  }
  const disabledRules = fromLines(draft.disabledRules);
  if (disabledRules.length) settings.disabledRules = disabledRules;
  const customContext = customContextSettings(draft.customContext);
  if (customContext) settings.customContext = customContext;
  if (draft.statusCheck) settings.statusCheck = draft.statusCheck === "on";
  if (draft.statusCommentsEnabled) settings.statusCommentsEnabled = draft.statusCommentsEnabled === "on";
  if (draft.postCleanSummary) settings.postCleanSummary = draft.postCleanSummary === "on";
  for (const key of listSettingKeys) {
    const list = fromLines(draft.lists[key]);
    if (list.length) settings[key] = list;
  }

  if (draft.enabled) settings.enabled = draft.enabled === "on";
  if (draft.autoReview) settings.autoReview = [...autoReviewByLevel[draft.autoReview]];
  if (draft.hideFooter) settings.hideFooter = draft.hideFooter === "on";
  if (draft.fixWithAI) settings.fixWithAI = draft.fixWithAI === "on";
  if (draft.updateSummaryOnly) settings.updateSummaryOnly = draft.updateSummaryOnly === "on";
  if (draft.requiredConfidenceScore) settings.requiredConfidenceScore = Number(draft.requiredConfidenceScore);
  if (draft.commentHeader.trim()) settings.commentHeader = draft.commentHeader;
  const approval: NonNullable<ReviewSettings["autoApprove"]> = omit<NonNullable<ReviewSettings["autoApprove"]>>(draft.preserved.autoApprove, ["enabled", "filters", "riskCeiling", "riskDefinitions"]);
  const approvalFilters: NonNullable<NonNullable<ReviewSettings["autoApprove"]>["filters"]> = {};
  for (const key of approvalListKeys) {
    const list = fromLines(draft.approval[key]);
    if (list.length) approvalFilters[key] = list;
  }
  for (const key of approvalKeywordKeys) {
    if (draft.approval[key].trim()) approvalFilters[key] = draft.approval[key];
  }
  if (draft.autoApprove) approval.enabled = draft.autoApprove === "on";
  if (Object.keys(approvalFilters).length) approval.filters = approvalFilters;
  if (draft.riskCeiling) approval.riskCeiling = draft.riskCeiling;
  if (draft.riskDefinitions.trim()) approval.riskDefinitions = draft.riskDefinitions.trim();
  if (Object.keys(approval).length) settings.autoApprove = approval;
  for (const key of greptileSectionKeys) {
    const value: GreptileSectionSetting = {};
    for (const field of greptileFields) {
      const state = draft.greptile[key][field];
      if (state) value[field] = state === "yes";
    }
    if (Object.keys(value).length) settings[key] = value;
  }

  return { settings: Object.keys(settings).length ? settings : undefined };
}

export type ReviewSection = "run" | "output" | "approve" | "filters" | "rules";
/** Review sections plus the repository-only panel for the model and publication mode. */
export type SettingsSection = ReviewSection | "model";

/** Draft keys held by each section's Advanced group, so its header can say how many are set. */
const advancedKeys: Record<Exclude<ReviewSection, "rules">, readonly (keyof ReviewSettingsDraft)[]> = {
  run: ["tierRules"],
  output: ["fixWithAI", "hideFooter", "updateSummaryOnly", "requiredConfidenceScore", "commentHeader", "summary", "badge", "target", "greptile"],
  approve: ["riskDefinitions", "approval"],
  filters: ["lists"],
};

/** A section's panel: with no `section`, every panel shows; otherwise only the chosen one. Hidden panels stay mounted so edits survive switching. */
export function ReviewPane({ id, section, children }: { id: SettingsSection; section?: SettingsSection; children: ReactNode }) {
  return <div className="settings-pane" data-section={id} hidden={section !== undefined && section !== id}>{children}</div>;
}

/** How many of a section's advanced groups differ from an untouched draft. */
export function advancedSetCount(draft: ReviewSettingsDraft, keys: readonly (keyof ReviewSettingsDraft)[]): number {
  const empty = draftFromSettings(undefined);
  return keys.filter((key) => JSON.stringify(draft[key]) !== JSON.stringify(empty[key])).length;
}

/** Rarely changed controls, collapsed until asked for. It opens by itself when something in it is already set. */
function AdvancedSettings({ id, section, draft, keys, children }: { id: ReviewSection; section?: SettingsSection; draft: ReviewSettingsDraft; keys: readonly (keyof ReviewSettingsDraft)[]; children: ReactNode }) {
  const set = advancedSetCount(draft, keys);
  const [open, setOpen] = useState<boolean | undefined>(undefined);
  return (
    <details className="settings-advanced" data-advanced={id} open={open ?? set > 0} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Advanced<span className="settings-advanced-note">{set > 0 ? `${set} set` : "none set"}</span></summary>
      <div className="settings-advanced-body">{children}</div>
    </details>
  );
}

/** The controls for one review settings object. `inheritLabel` names what an unset control falls back to. */
export function ReviewSettingsFields({ idPrefix, draft, onChange, inheritLabel, disabled = false, section }: { idPrefix: string; draft: ReviewSettingsDraft; onChange: (draft: ReviewSettingsDraft) => void; inheritLabel: string; disabled?: boolean; section?: SettingsSection }) {
  const set = (patch: Partial<ReviewSettingsDraft>) => onChange({ ...draft, ...patch });
  const id = (name: string) => `${idPrefix}-${name}`;
  const inheritingComments = draft.commentTypes === undefined;
  const selectedComments = draft.commentTypes ?? commentTypeIds;
  const inherit = inheritLabel.toLowerCase();

  return (
    <>
      <ReviewPane id="run" section={section}>
        <fieldset className="flowcheck-settings" disabled={disabled}>
          <legend className="sr-only">When reviews run</legend>
        <label>Strictness
          <select value={draft.strictness} onChange={(event) => set({ strictness: event.target.value as ReviewSettingsDraft["strictness"] })}>
            <option value="">{inheritLabel}</option>
            <option value="1">{strictnessLabels["1"]}</option>
            <option value="2">{strictnessLabels["2"]}</option>
            <option value="3">{strictnessLabels["3"]}</option>
          </select>
        </label>
        <label>Review tier
          <select aria-describedby={id("tier-hint")} value={draft.effort} onChange={(event) => set({ effort: event.target.value as ReviewSettingsDraft["effort"] })}>
            <option value="">{inheritLabel}</option>
            <option value="BASE">Base</option>
            <option value="PLUS">Plus</option>
            <option value="APEX">Apex</option>
            <option value="AUTO">Auto</option>
            <option value="NONE">None</option>
          </select>
        </label>
        <p className="flowcheck-settings-hint publication-hint" id={id("tier-hint")}>None: no automatic reviews; manual and comment requests still run.</p>
        {(draft.effort === "" || draft.effort === "AUTO") && (
          <label>Auto may use up to
            <select value={draft.autoMaxTier} onChange={(event) => set({ autoMaxTier: event.target.value as ReviewSettingsDraft["autoMaxTier"] })}>
              <option value="">{inheritLabel}</option>
              <option value="PLUS">Plus (Auto picks Base or Plus)</option>
              <option value="APEX">Apex (no cap)</option>
            </select>
          </label>
        )}
        <label>Review draft pull requests
          <select value={draft.reviewDrafts} onChange={(event) => set({ reviewDrafts: event.target.value as ReviewSettingsDraft["reviewDrafts"] })}>
            <option value="">{inheritLabel}</option>
            <option value="review">Review drafts</option>
            <option value="skip">Skip drafts</option>
          </select>
        </label>
        <label>Reviews enabled
          <select value={draft.enabled} onChange={(event) => set({ enabled: event.target.value as ReviewSettingsDraft["enabled"] })}>
            <option value="">{inheritLabel}</option>
            <option value="on">Enabled</option>
            <option value="off">Disabled</option>
          </select>
        </label>
        <label>Automatic review events
          <select value={draft.autoReview} onChange={(event) => set({ autoReview: event.target.value as ReviewSettingsDraft["autoReview"] })}>
            <option value="">{inheritLabel}</option>
            <option value="never">Never</option>
            <option value="open">On PR opened</option>
            <option value="push">On new pushes</option>
            <option value="rebase">On all events</option>
          </select>
        </label>
        </fieldset>
        <AdvancedSettings id="run" section={section} draft={draft} keys={advancedKeys.run}>
          <TierRulesEditor
            idPrefix={id("tier-rules")}
            rules={draft.tierRules}
            disabled={disabled}
            onChange={(tierRules) => set({ tierRules })}
          />
        </AdvancedSettings>
      </ReviewPane>

      <ReviewPane id="output" section={section}>
        <fieldset className="flowcheck-settings" disabled={disabled}>
          <legend className="sr-only">What gets posted</legend>
        <label>Status check
          <select value={draft.statusCheck} onChange={(event) => set({ statusCheck: event.target.value as ReviewSettingsDraft["statusCheck"] })}>
            <option value="">{inheritLabel}</option>
            <option value="on">Enabled</option>
            <option value="off">Disabled</option>
          </select>
        </label>
        <label>Status comments
          <select value={draft.statusCommentsEnabled} onChange={(event) => set({ statusCommentsEnabled: event.target.value as ReviewSettingsDraft["statusCommentsEnabled"] })}>
            <option value="">{inheritLabel}</option>
            <option value="on">Enabled</option>
            <option value="off">Disabled</option>
          </select>
        </label>
        <label>Clean review summary
          <select value={draft.postCleanSummary} onChange={(event) => set({ postCleanSummary: event.target.value as ReviewSettingsDraft["postCleanSummary"] })}>
            <option value="">{inheritLabel}</option>
            <option value="on">Enabled</option>
            <option value="off">Disabled</option>
          </select>
        </label>
        <label className="flowcheck-toggle">
          <input type="checkbox" checked={inheritingComments} onChange={(event) => set({ commentTypes: event.target.checked ? undefined : [...commentTypeIds] })} />
          Use {inherit} for comment types
        </label>
        {commentTypeIds.map((type) => (
          <label className="flowcheck-toggle" key={type}>
            <input
              type="checkbox"
              checked={selectedComments.includes(type)}
              disabled={inheritingComments || (selectedComments.length === 1 && selectedComments.includes(type))}
              onChange={() => set({ commentTypes: selectedComments.includes(type) ? selectedComments.filter((item) => item !== type) : commentTypeIds.filter((item) => item === type || selectedComments.includes(item)) })}
            />
            {type.charAt(0).toUpperCase() + type.slice(1)} comments
          </label>
        ))}
        <label className="review-settings-wide">Instructions
          <textarea rows={4} maxLength={instructionsLimit} aria-describedby={id("instructions-hint")} value={draft.instructions} onChange={(event) => set({ instructions: event.target.value })} />
        </label>
        <p className="flowcheck-settings-hint publication-hint" id={id("instructions-hint")}>{byteLength(draft.instructions).toLocaleString("en-US")}/{instructionsLimit.toLocaleString("en-US")} bytes. An empty field uses the {inherit}.</p>
        </fieldset>
        <AdvancedSettings id="output" section={section} draft={draft} keys={advancedKeys.output}>
      <fieldset className="flowcheck-settings" disabled={disabled}>
        <legend>Review output</legend>
        <label>Prompt To Fix With AI
          <select value={draft.fixWithAI} onChange={(event) => set({ fixWithAI: event.target.value as ReviewSettingsDraft["fixWithAI"] })}>
            <option value="">{inheritLabel}</option>
            <option value="on">Included</option>
            <option value="off">Left out</option>
          </select>
        </label>
        <label>Hide footer
          <select value={draft.hideFooter} onChange={(event) => set({ hideFooter: event.target.value as ReviewSettingsDraft["hideFooter"] })}>
            <option value="">{inheritLabel}</option>
            <option value="on">Hidden</option>
            <option value="off">Shown</option>
          </select>
        </label>
        <label>Update summary only
          <select value={draft.updateSummaryOnly} onChange={(event) => set({ updateSummaryOnly: event.target.value as ReviewSettingsDraft["updateSummaryOnly"] })}>
            <option value="">{inheritLabel}</option>
            <option value="on">Enabled</option>
            <option value="off">Disabled</option>
          </select>
        </label>
        <label>Required confidence score
          <select value={draft.requiredConfidenceScore} onChange={(event) => set({ requiredConfidenceScore: event.target.value as ReviewSettingsDraft["requiredConfidenceScore"] })}>
            <option value="">{inheritLabel}</option>
            <option value="0">0 · none required</option>
            <option value="1">1</option>
            <option value="2">2</option>
            <option value="3">3</option>
            <option value="4">4</option>
            <option value="5">5</option>
          </select>
        </label>
        <label className="review-settings-wide">Comment header
          <textarea rows={3} maxLength={commentHeaderLimit} aria-describedby={id("header-hint")} value={draft.commentHeader} onChange={(event) => set({ commentHeader: event.target.value })} />
        </label>
        <p className="flowcheck-settings-hint publication-hint" id={id("header-hint")}>{draft.commentHeader.length.toLocaleString("en-US")}/{commentHeaderLimit.toLocaleString("en-US")} characters. An empty field uses the {inherit}.</p>
      </fieldset>

      <fieldset className="flowcheck-settings" disabled={disabled}>
        <legend>Summary sections</legend>
        {summarySectionIds.map((section) => (
          <div className="summary-section-controls" key={section}>
            <label>{summarySections[section]}
              <select value={draft.summary[section].enabled} onChange={(event) => set({ summary: { ...draft.summary, [section]: { ...draft.summary[section], enabled: event.target.value as SummarySectionDraft["enabled"] } } })}>
                <option value="">{inheritLabel}</option>
                <option value="shown">Shown</option>
                <option value="hidden">Hidden</option>
              </select>
            </label>
            <label>{summaryCollapseLabels[section]}
              <select value={draft.summary[section].collapsed} onChange={(event) => set({ summary: { ...draft.summary, [section]: { ...draft.summary[section], collapsed: event.target.value as SummarySectionDraft["collapsed"] } } })}>
                <option value="">{inheritLabel}</option>
                <option value="collapsed">Collapsed</option>
                <option value="expanded">Expanded</option>
              </select>
            </label>
          </div>
        ))}
        <label>Summary badge
          <select value={draft.badge} onChange={(event) => set({ badge: event.target.value as ReviewSettingsDraft["badge"] })}>
            <option value="">{inheritLabel}</option>
            <option value="shown">Shown</option>
            <option value="hidden">Hidden</option>
          </select>
        </label>
        <label>Summary target
          <select value={draft.target} onChange={(event) => set({ target: event.target.value as ReviewSettingsDraft["target"] })}>
            <option value="">{inheritLabel}</option>
            <option value="review">Review</option>
            <option value="description">Description</option>
            <option value="both">Both</option>
          </select>
        </label>
      </fieldset>

      <fieldset className="flowcheck-settings" disabled={disabled}>
        <legend>Summary blocks</legend>
        {greptileSectionKeys.map((key) => (
          <div className="summary-section-controls" key={key}>
            {greptileFields.map((field) => (
              <label key={field}>{greptileSectionLabels[key]} {greptileFieldLabels[field]}
                <select value={draft.greptile[key][field]} onChange={(event) => set({ greptile: { ...draft.greptile, [key]: { ...draft.greptile[key], [field]: event.target.value as Tri } } })}>
                  <option value="">{inheritLabel}</option>
                  <option value="yes">Yes</option>
                  <option value="no">No</option>
                </select>
              </label>
            ))}
          </div>
        ))}
      </fieldset>
        </AdvancedSettings>
      </ReviewPane>

      <ReviewPane id="approve" section={section}>
        <fieldset className="flowcheck-settings" disabled={disabled} id="settings-auto-approve">
          <legend className="sr-only">Who can approve</legend>
        <label>Auto-approve clean reviews
          <select value={draft.autoApprove} onChange={(event) => set({ autoApprove: event.target.value as ReviewSettingsDraft["autoApprove"] })}>
            <option value="">Inherit</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        </label>
        <label>Cap risk level
          <select value={draft.riskCeiling} onChange={(event) => set({ riskCeiling: event.target.value as ReviewSettingsDraft["riskCeiling"] })}>
            <option value="">Inherit</option>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="critical">Critical</option>
          </select>
        </label>
          <p className="flowcheck-settings-hint publication-hint" id={id("approval-hint")}>Auto-approval needs the Confidence Score section shown and a clean 5/5 review. One entry per line; globs are case-insensitive. Include lists need a match; exclude lists must not match. Leave a field empty to inherit.</p>
        </fieldset>
        <AdvancedSettings id="approve" section={section} draft={draft} keys={advancedKeys.approve}>
          <fieldset className="flowcheck-settings" disabled={disabled}>
            <legend>Risk and approval lists</legend>
        <label>Risk definitions
          <textarea rows={4} maxLength={10_000} value={draft.riskDefinitions} onChange={(event) => set({ riskDefinitions: event.target.value })} />
        </label>
        {approvalFilterKeys.map((key) => (
          <label key={key}>{approvalFilterLabels[key]}
            <textarea rows={2} aria-describedby={id("approval-hint")} value={draft.approval[key]} onChange={(event) => set({ approval: { ...draft.approval, [key]: event.target.value } })} />
          </label>
        ))}
          </fieldset>
        </AdvancedSettings>
      </ReviewPane>

      <ReviewPane id="filters" section={section}>
      <fieldset className="flowcheck-settings" disabled={disabled}>
        <legend>Pull request filters</legend>
        <label>Skip labels
          <textarea rows={3} aria-describedby={id("filters-hint")} value={draft.labels} onChange={(event) => set({ labels: event.target.value })} />
        </label>
        <label>Skip authors
          <textarea rows={3} aria-describedby={id("filters-hint")} value={draft.authors} onChange={(event) => set({ authors: event.target.value })} />
        </label>
        <label>Skip base branches
          <textarea rows={3} aria-describedby={id("filters-hint")} value={draft.baseBranches} onChange={(event) => set({ baseBranches: event.target.value })} />
        </label>
        <label className="review-settings-wide">Ignore files
          <textarea rows={4} maxLength={ignorePatternsLimit} aria-describedby={id("ignore-hint")} value={draft.ignorePatterns} onChange={(event) => set({ ignorePatterns: event.target.value })} />
        </label>
        <p className="flowcheck-settings-hint publication-hint" id={id("filters-hint")}>One per line. A pull request with a matching label, author or base branch is skipped.</p>
        <p className="flowcheck-settings-hint publication-hint" id={id("ignore-hint")}>One glob per line. Prefix a line with ! to review a file that is ignored by default.</p>
      </fieldset>
        <AdvancedSettings id="filters" section={section} draft={draft} keys={advancedKeys.filters}>
      <fieldset className="flowcheck-settings" disabled={disabled}>
        <legend>Include and exclude rules</legend>
        {listSettingKeys.map((key) => (
          <label key={key}>{listSettingLabels[key]}
            <textarea rows={3} aria-describedby={id("lists-hint")} value={draft.lists[key]} onChange={(event) => set({ lists: { ...draft.lists, [key]: event.target.value } })} />
          </label>
        ))}
        <p className="flowcheck-settings-hint publication-hint" id={id("lists-hint")}>One per line. Labels, authors and branches are case-insensitive globs. Keywords match the title or description, ignoring case. An empty field uses the {inherit}.</p>
      </fieldset>
        </AdvancedSettings>
      </ReviewPane>

      <ReviewPane id="rules" section={section}>
      <RulesEditor
        idPrefix={id("rules")}
        rules={draft.rules}
        disabledRules={draft.disabledRules}
        disabled={disabled}
        onRulesChange={(rules) => set({ rules })}
        onDisabledRulesChange={(disabledRules) => set({ disabledRules })}
      />
      <CustomContextEditor
        idPrefix={id("context")}
        draft={draft.customContext}
        disabled={disabled}
        onChange={(customContext) => set({ customContext })}
      />
      </ReviewPane>
    </>
  );
}

/** Organization defaults: the review settings every repository inherits. Saved as `owner: "*", repo: "*"`. */
export function OrganizationReviewDefaults({ value, onSaved, section, active = true }: { value?: ReviewSettings; onSaved: () => void; section?: SettingsSection; active?: boolean }) {
  const idPrefix = useId();
  const [draft, setDraft] = useState(() => draftFromSettings(value));
  const [baseline, setBaseline] = useState(() => JSON.stringify(draftFromSettings(value)));
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const dirty = JSON.stringify(draft) !== baseline;

  async function run(action: () => Promise<unknown>, done: string) {
    setSaving(true);
    setMessage("");
    try {
      await action();
      setFailed(false);
      setMessage(done);
      onSaved();
    } catch (reason) {
      setFailed(true);
      setMessage(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { settings, error } = settingsFromDraft(draft);
    if (error) {
      setFailed(true);
      setMessage(error);
      return;
    }
    void run(async () => {
      await update("/api/settings", { owner: "*", repo: "*", review: settings ?? null }, "PATCH");
      setBaseline(JSON.stringify(draft));
    }, "Organization defaults saved.");
  }

  function clear() {
    void run(async () => {
      await update("/api/settings", { owner: "*", repo: "*", review: null }, "PATCH");
      const cleared = draftFromSettings(undefined);
      setDraft(cleared);
      setBaseline(JSON.stringify(cleared));
    }, "Organization defaults cleared.");
  }

  return (
    <section className="card settings-section settings-scope" id="settings-organization-review" aria-labelledby={`${idPrefix}-heading`} hidden={!active}>
      <h2 id={`${idPrefix}-heading`} className="sr-only">Organization defaults</h2>
      <form className="repo-settings" onSubmit={save} aria-busy={saving}>
        <ReviewPane id="model" section={section}>
          <p className="subtle">The model provider and publication mode are set for each repository. Choose a repository above to change them; the worker defaults apply until you do.</p>
        </ReviewPane>
        <ReviewSettingsFields idPrefix={idPrefix} draft={draft} onChange={setDraft} inheritLabel="Worker default" disabled={saving} section={section} />
        <div className="repository-actions settings-savebar">
          <button className="button primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Save organization defaults"}</button>
          <button className="button secondary" type="button" disabled={saving} onClick={clear}>Clear organization defaults</button>
          {dirty && <span className="settings-dirty" role="status">Unsaved changes in any section</span>}
        </div>
        {message && <p className={failed ? "message error-message" : "message success-message"} role={failed ? "alert" : "status"}>{message}</p>}
      </form>
    </section>
  );
}
