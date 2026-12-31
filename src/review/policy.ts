import { posix } from "node:path";
import ignore, { type Ignore } from "ignore";
import { z } from "zod";
import { sourceAllowed } from "./context.ts";
import { CONFIG_FILE, FILES_FILE, reviewFolderFile, SINGLE_FILE } from "./config-folder.ts";
import { globMatch, matchFilter, type ListFilterField, type MatchedFilter, type PullRequestFacts } from "./filters.ts";
import type { BlobEntry, Repository } from "./git.ts";
import { defaultSummarySettings, summarySectionIds, type SummarySectionId, type SummarySettings, type SummaryTarget } from "./summary.ts";
import { normalizeSeverity, severityRank, type Severity } from "./severity.ts";
import { autoApprovePolicySchema, mergeAutoApprovePolicies, strictestAutoApprovePolicy, type ResolvedAutoApprovePolicy } from "../worker/auto-approve.ts";
import { maxTierRules, type AutoMaxTier, type TierRule, type TierSetting } from "./tier-contract.ts";
const tierSettingKeys = ["effort", "autoMaxTier", "tierRules"];

const pathScopes = z.array(z.string().max(300)).max(64);
const prPatterns = z.array(z.string().max(300)).max(64);
// Keyword lists may also be written as one newline-separated string.
const keywordList = z.union([
  z.string().max(19_200).transform((value) => value.split("\n").map((line) => line.trim()).filter(Boolean)),
  prPatterns,
]);
const summarySection = z.union([
  z.boolean(),
  z.object({ enabled: z.boolean().optional(), collapsed: z.boolean().optional() }),
]);
const summarySettings = z.object({
  text: summarySection.optional(),
  findings: summarySection.optional(),
  confidence: summarySection.optional(),
  diagram: summarySection.optional(),
  badge: z.boolean().optional(),
  target: z.enum(["review", "description", "both"]).optional(),
});
// Greptile's section keys: `included` enables the section, `collapsible` wraps it in a details block, `defaultOpen` is the opposite of collapsed. Null leaves a field unset.
const greptileSection = z.object({
  included: z.boolean().nullish(),
  collapsible: z.boolean().nullish(),
  defaultOpen: z.boolean().nullish(),
});
type GreptileSection = z.infer<typeof greptileSection>;
// Comment types and the nitpick level are enforced after finding validation (P2-05).
export const commentTypes = ["logic", "syntax", "style"] as const;
export type CommentType = (typeof commentTypes)[number];
export type NitpickLevel = "off" | "low" | "high";

/** Reviewer instructions: one string or a list of strings, at most 102,400 UTF-8 bytes in total (CFG-14, SET-2). */
export const instructionsByteLimit = 102_400;
const instructionsSchema = z.union([z.string(), z.array(z.string())]).refine(
  (value) => (Array.isArray(value) ? value : [value]).reduce((total, part) => total + Buffer.byteLength(part, "utf8"), 0) <= instructionsByteLimit,
  { message: `instructions exceed ${instructionsByteLimit} bytes` },
);

/** A customContext body (RULE-18): non-blank text within the instructions byte cap. */
const customContextText = z.string().refine((value) => value.trim() !== "", { message: "customContext text cannot be empty" })
  .refine((value) => Buffer.byteLength(value, "utf8") <= instructionsByteLimit, { message: `customContext text exceeds ${instructionsByteLimit} bytes` });
/**
 * Reviewer knowledge a config file or the dashboard scopes to paths (CTX-8..CTX-10, RULE-8, RULE-9).
 * Rules, files and other context honour `scope`; instructions are the one unscoped item.
 */
const customContextSchema = z.object({
  rules: z.array(z.object({ rule: customContextText, scope: pathScopes.optional() })).max(64).optional(),
  files: z.array(z.object({
    path: z.string().max(500),
    description: z.string().max(600).optional(),
    scope: pathScopes.optional(),
  })).max(64).optional(),
  other: z.array(z.object({ content: customContextText, scope: pathScopes.optional() })).max(64).optional(),
});

/** Every GitHub author_association a chat reply can be allowed for (UI-7). */
export const chatAssociations = ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE"] as const;
export const defaultChatPermission: readonly (typeof chatAssociations)[number][] = ["OWNER", "MEMBER", "COLLABORATOR"];

export type AutoReviewEvent = "open" | "push" | "rebase";
const autoReviewRank: Record<AutoReviewEvent, number> = { open: 1, push: 2, rebase: 3 };

/** The events one settings layer lists: `autoReview`, else the legacy `triggerOnUpdates` (TRIG-24). */
function listedAutoReview(settings: ReviewSettings): AutoReviewEvent[] | undefined {
  if (settings.autoReview !== undefined) return settings.autoReview;
  if (settings.triggerOnUpdates === undefined) return undefined;
  return settings.triggerOnUpdates ? ["open", "push", "rebase"] : ["open"];
}

export const reviewSettingsSchema = z.object({
  ignorePatterns: z.string().max(10_000).optional(),
  /** OpenGreptile only: false reviews lockfiles, snapshots and generated files too. */
  defaultIgnores: z.boolean().optional(),
  strictness: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  /** Tier settings (CFG-21): the effort per directory, the largest tier AUTO may pick, and rules that raise it. */
  effort: z.enum(["BASE", "PLUS", "APEX", "AUTO", "NONE"]).optional(),
  autoMaxTier: z.enum(["PLUS", "APEX"]).optional(),
  tierRules: z.array(z.object({
    conditions: z.array(z.discriminatedUnion("type", [
      z.object({ type: z.literal("label"), includes: pathScopes }),
      z.object({ type: z.literal("targetBranch"), includes: pathScopes }),
      z.object({ type: z.literal("filesChanged"), moreThan: z.number().int().min(0) }),
    ])).min(1),
    tier: z.enum(["BASE", "PLUS", "APEX", "AUTO"]),
  })).max(maxTierRules).optional(),
  instructions: instructionsSchema.optional(),
  disabledRules: z.array(z.string()).max(64).optional(),
  rules: z.array(z.object({
    id: z.string().optional(),
    rule: z.string().max(2000),
    scope: pathScopes.optional(),
    severity: z.enum(["low", "medium", "high"]).optional(),
    enabled: z.boolean().optional(),
    // CFG-20: a read-only flag that stops later config layers from overriding or disabling this rule.
    enforced: z.boolean().optional(),
  })).max(64).optional(),
  // customContext (CTX-8..CTX-10, RULE-8..RULE-9): scoped rules, documentation files and free-form context.
  customContext: customContextSchema.optional(),
  summary: summarySettings.optional(),
  // Per-PR filters (P2-03): a matching pattern skips the pull request.
  filters: z.object({
    labels: pathScopes.optional(),
    authors: pathScopes.optional(),
    baseBranches: pathScopes.optional(),
    title: pathScopes.optional(),
    description: pathScopes.optional(),
  }).optional(),
  // Top-level list filters (TRIG-7..TRIG-14, TRIG-18..TRIG-21, CFG-23). A set list replaces
  // its default; an empty list restricts nothing. Labels, authors and branches are
  // case-insensitive globs; keywords match the title or description as a substring.
  disabledLabels: prPatterns.optional(),
  labels: prPatterns.optional(),
  excludeAuthors: prPatterns.optional(),
  includeAuthors: prPatterns.optional(),
  excludeBranches: prPatterns.optional(),
  includeBranches: prPatterns.optional(),
  ignoreKeywords: keywordList.optional(),
  includeKeywords: keywordList.optional(),
  // Draft pull requests are ignored unless this is true (P2-04). `triggerOnDrafts` is the documented alias (TRIG-26).
  reviewDrafts: z.boolean().optional(),
  triggerOnDrafts: z.boolean().optional(),
  // Whether automatic reviews run at all (SET-3, TRIG-30). Comments and dashboard reruns still run.
  enabled: z.boolean().optional(),
  // Which automatic triggers may start a review (TRIG-1): open, push (new commits), rebase (history
  // rewrite). Each implies the ones before it; [] never reviews automatically. Unset allows all three.
  autoReview: z.array(z.enum(["open", "push", "rebase"])).max(3).optional(),
  // Legacy alias (TRIG-24): true allows every automatic trigger, false allows open only. `autoReview` wins when both are set.
  triggerOnUpdates: z.boolean().optional(),
  // CFG-11: AUTOMATIC skips automatically started reviews. A PR is skipped only when every config sets it.
  skipReview: z.enum(["AUTOMATIC"]).optional(),
  // UI-7: GitHub author associations that may get a chat reply. Unset keeps OWNER, MEMBER and COLLABORATOR.
  chatPermission: z.array(z.enum(chatAssociations)).max(chatAssociations.length).optional(),
  // Which finding kinds may be posted, and how many nitpicks (P2-05). Unset keeps
  // every type and every nitpick, which is the behaviour before this ticket.
  commentTypes: z.array(z.enum(commentTypes)).min(1).max(3).optional(),
  nitpickLevel: z.enum(["off", "low", "high"]).optional(),
  // The roadmap names this key `summaryTarget`; accept it at the top level too.
  summaryTarget: z.enum(["review", "description", "both"]).optional(),
  // Whether the review posts its GitHub check run (OUT-22, OUT-35, OUT-47). Unset means on.
  statusCheck: z.boolean().optional(),
  // Whether a skipped or filtered pull request gets a status comment (OUT-23, OUT-36, OUT-48). Unset means off.
  statusCommentsEnabled: z.boolean().optional(),
  // Whether a clean automatic review publishes its summary (OUT-9, OUT-39). Unset means off.
  postCleanSummary: z.boolean().optional(),
  // Approve a clean 5/5 review on GitHub (APPR-2). Off unless a layer sets `enabled`.
  autoApprove: autoApprovePolicySchema.optional(),
  // Greptile section keys (OUT-12, OUT-13, OUT-29 to OUT-32, OUT-49, OUT-50), mapped onto the summary sections in summary().
  summarySection: greptileSection.optional(),
  findingsSection: greptileSection.optional(),
  issuesTableSection: greptileSection.optional(),
  confidenceScoreSection: greptileSection.optional(),
  sequenceDiagramSection: greptileSection.optional(),
  includeConfidenceScore: z.boolean().optional(),
  includeIssuesTable: z.boolean().optional(),
  includeSequenceDiagram: z.boolean().optional(),
  // Greptile PR-level keys (OUT-21, OUT-25, OUT-26, OUT-37, OUT-38). Unset keeps the current behaviour.
  hideFooter: z.boolean().optional(),
  // Whether each finding comment carries the Prompt To Fix With AI block; unset means it does (FIX-14).
  fixWithAI: z.boolean().optional(),
  updateSummaryOnly: z.boolean().optional(),
  shouldUpdateDescription: z.boolean().optional(),
  requiredConfidenceScore: z.number().int().min(0).max(5).optional(),
  commentHeader: z.string().max(10_000).nullish(),
});
const references = z.object({
  files: z.array(z.object({
    path: z.string().max(500),
    description: z.string().max(600).optional(),
    scope: pathScopes.optional(),
  })).max(64),
});

export type ReviewSettings = z.infer<typeof reviewSettingsSchema>;

/**
 * Files no reviewer reads line by line: lockfiles, snapshots, minified bundles, source
 * maps and vendored or built output. Other PR reviewers skip these by default, and on
 * this project's own PRs they were sent to the model chunk by chunk. A repository can
 * re-include one with `!pattern` in ignorePatterns, or turn the list off with
 * `"defaultIgnores": false`.
 */
export const DEFAULT_IGNORE_PATTERNS = [
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "Cargo.lock", "Gemfile.lock", "poetry.lock", "uv.lock", "Pipfile.lock", "composer.lock", "go.sum", "flake.lock", "skills-lock.json",
  "*.snap", "__snapshots__/", "*.min.js", "*.min.css", "*.map", "*.generated.*",
  "node_modules/", "vendor/", "dist/",
].join("\n");
type ScopedConfig = {
  /** Directory whose paths the config's `scope` and `ignorePatterns` are relative to. */
  dir: string;
  source: string;
  settings: ReviewSettings;
  matcher?: Ignore;
};
type ScopedRule = { path: string; appliesTo: string[]; content: string };
type ActiveEntry = { source: string; content: string; severity?: "low" | "medium" | "high"; structured: boolean };

function scopedConfig(dir: string, source: string, settings: ReviewSettings): ScopedConfig {
  return {
    dir,
    source,
    settings,
    // The defaults go first in the same matcher, so `!pattern` can re-include one.
    matcher: settings.ignorePatterns === undefined ? undefined
      : ignore().add(settings.defaultIgnores === false ? "" : DEFAULT_IGNORE_PATTERNS).add(settings.ignorePatterns),
  };
}

/** A setting a person wrote that no retry can fix. */
export class InvalidSettingsError extends Error {}

async function readJSON<T>(repository: Repository, entry: BlobEntry, schema: z.ZodType<T>): Promise<T | undefined> {
  // Room for instructions at their 102,400-byte cap after JSON escaping (CFG-14).
  if (entry.size > 256 * 1024) return undefined;
  const text = await repository.blob(entry);
  if (!text) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  // A strictness outside 1 to 3 is refused aloud (OUT-57). Any other schema problem still only drops the file, so a
  // typo elsewhere does not stop reviews.
  if (parsed.error.issues.some((issue) => issue.path.includes("strictness"))) {
    throw new InvalidSettingsError("Review settings are invalid: strictness must be 1, 2 or 3.");
  }
  const tierKey = tierSettingKeys.find((key) => parsed.error.issues.some((issue) => issue.path.includes(key)));
  if (tierKey) throw new InvalidSettingsError(`Review settings are invalid: ${tierKey} has an invalid value.`);
  return undefined;
}

/** Root-anchored .agents/skills and .claude/skills patterns for each skill a skills-lock.json lists. */
export function installedSkillPatterns(text: string): string {
  let names: string[] = [];
  try {
    const parsed = JSON.parse(text) as { skills?: Record<string, unknown> };
    names = parsed && typeof parsed.skills === "object" && parsed.skills ? Object.keys(parsed.skills) : [];
  } catch {
    return "";
  }
  // Only plain names become patterns, so a crafted key cannot widen the match.
  return names.filter((name) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))
    .flatMap((name) => [`/.agents/skills/${name}`, `/.claude/skills/${name}`]).join("\n");
}

/** Patterns from .gitattributes lines that set linguist-generated (not -linguist-generated or =false). */
export function generatedPatterns(text: string): string {
  const patterns: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [pattern, ...attributes] = line.trim().split(/\s+/);
    if (!pattern || pattern.startsWith("#")) continue;
    if (attributes.some((attribute) => attribute === "linguist-generated" || attribute === "linguist-generated=true")) patterns.push(pattern);
  }
  return patterns.join("\n");
}

function directories(path: string): string[] {
  const result = [posix.dirname(path)];
  while (result.at(-1) !== ".") result.push(posix.dirname(result.at(-1)!));
  return result.reverse();
}

function matches(path: string, scope: string[] | undefined): boolean {
  return !scope?.length || scope.some((pattern) => posix.matchesGlob(path, pattern));
}

/** Bot accounts skipped unless a repository or dashboard sets `excludeAuthors`; a set list replaces them (CFG-23). */
export const DEFAULT_EXCLUDE_AUTHORS: readonly string[] = ["dependabot[bot]", "renovate[bot]"];

/** The top-level list filters as the config layers resolve them; `undefined` means unset. */
type ListFilterSettings = Partial<Pick<ReviewSettings,
  "disabledLabels" | "labels" | "excludeAuthors" | "includeAuthors" | "excludeBranches" | "includeBranches" | "ignoreKeywords" | "includeKeywords">>;

type Finder = (patterns: readonly string[], values: readonly string[]) => { pattern: string; value: string } | undefined;

/** Each pattern in order, case-insensitively as a glob; the first pattern that matches a value wins. */
function firstGlob(patterns: readonly string[], values: readonly string[]) {
  for (const pattern of patterns) {
    const glob = pattern.toLowerCase();
    const value = values.find((candidate) => globMatch(glob, candidate.toLowerCase()));
    if (value !== undefined) return { pattern, value };
  }
  return undefined;
}

/** Each keyword in order, as a case-insensitive substring of a title or description. */
function firstKeyword(keywords: readonly string[], texts: readonly string[]) {
  for (const keyword of keywords) {
    const needle = keyword.toLowerCase();
    const value = texts.find((text) => text.toLowerCase().includes(needle));
    if (value !== undefined) return { pattern: keyword, value };
  }
  return undefined;
}

/** A skip when any pattern matches a value. */
function excludedBy(field: ListFilterField, patterns: readonly string[], values: readonly string[], find: Finder): MatchedFilter | undefined {
  const hit = find(patterns, values);
  return hit ? { field, ...hit } : undefined;
}

/** A skip when an include list is set and nothing in it matches. An empty list restricts nothing. */
function includedBy(field: ListFilterField, patterns: readonly string[], values: readonly string[], find: Finder): MatchedFilter | undefined {
  if (!patterns.length || find(patterns, values)) return undefined;
  return { field, pattern: patterns.join(", "), value: values.join(" | ") };
}

/**
 * The top-level list filters for one pull request, checked in a fixed order. Blank
 * entries are ignored. Labels, authors and branches are case-insensitive globs;
 * keywords match the title or description as a case-insensitive substring.
 */
function matchListFilters(settings: ListFilterSettings, facts: PullRequestFacts): MatchedFilter | undefined {
  const usable = (patterns: readonly string[] | undefined) => (patterns ?? []).filter((pattern) => pattern.trim() !== "");
  const labels = (facts.labels ?? []).filter(Boolean);
  const author = facts.author ? [facts.author] : [];
  const branch = facts.baseBranch ? [facts.baseBranch] : [];
  const texts = [facts.title, facts.description].filter((text): text is string => Boolean(text));
  return excludedBy("disabledLabels", usable(settings.disabledLabels), labels, firstGlob)
    ?? includedBy("includeLabels", usable(settings.labels), labels, firstGlob)
    ?? excludedBy("excludeAuthors", usable(settings.excludeAuthors ?? DEFAULT_EXCLUDE_AUTHORS), author, firstGlob)
    ?? includedBy("includeAuthors", usable(settings.includeAuthors), author, firstGlob)
    ?? excludedBy("excludeBranches", usable(settings.excludeBranches), branch, firstGlob)
    ?? includedBy("includeBranches", usable(settings.includeBranches), branch, firstGlob)
    ?? excludedBy("ignoreKeywords", usable(settings.ignoreKeywords), texts, firstKeyword)
    ?? includedBy("includeKeywords", usable(settings.includeKeywords), texts, firstKeyword);
}

/** Fields one section key sets; an undefined field leaves the current value alone. */
type SectionPatch = { enabled?: boolean; collapsed?: boolean; collapsible?: boolean };

/** Greptile's `included`, `collapsible` and `defaultOpen` as a section patch. */
function greptilePatch(value: GreptileSection | undefined): SectionPatch {
  if (!value) return {};
  return {
    enabled: value.included ?? undefined,
    collapsible: value.collapsible ?? undefined,
    collapsed: value.defaultOpen == null ? undefined : !value.defaultOpen,
  };
}

/** Sets the named fields; an unset `collapsible` stays unset so the section keeps its own wrapping rule. */
function applySection(result: SummarySettings, id: SummarySectionId, patch: SectionPatch) {
  const current = result.sections[id];
  const collapsible = patch.collapsible ?? current.collapsible;
  result.sections[id] = {
    enabled: patch.enabled ?? current.enabled,
    collapsed: patch.collapsed ?? current.collapsed,
    ...(collapsible === undefined ? {} : { collapsible }),
  };
}

export class ReviewPolicy {
  private readonly configs = new Map<string, ScopedConfig>();
  /** Dashboard defaults, lowest precedence first; every repository file config overrides them. */
  private defaultLayers: ScopedConfig[] = [];
  private readonly files = new Map<string, z.infer<typeof references>["files"]>();
  private readonly defaults = ignore().add(DEFAULT_IGNORE_PATTERNS);
  /** Paths the repository marks `linguist-generated` in its root .gitattributes. */
  private generated = ignore();
  /**
   * Agent skill packs a skills CLI installed, as listed in the base revision's
   * skills-lock.json: upstream copies, like vendor/. On this project they were 84% of
   * one PR's changed lines. Read from the base so a PR cannot hide its own code here.
   */
  private installedSkills = ignore();

  async load(repository: Repository, tree: Map<string, BlobEntry>, defaults: readonly ReviewSettings[] = []): Promise<void> {
    this.defaultLayers = defaults.map((settings, index) => scopedConfig(".", `dashboard defaults[${index}]`, settings));
    const folderScopes = new Set<string>();
    for (const path of tree.keys()) {
      const owner = reviewFolderFile(path);
      if (owner) folderScopes.add(owner.dir);
    }
    for (const [path, entry] of tree) {
      const owner = reviewFolderFile(path);
      if (owner?.name === CONFIG_FILE || path === SINGLE_FILE) {
        const scope = owner?.dir ?? ".";
        // A folder in a directory wins over the root single file, taken whole.
        if (path === SINGLE_FILE && folderScopes.has(scope)) continue;
        const parsed = await readJSON(repository, entry, reviewSettingsSchema);
        if (parsed) this.configs.set(scope, scopedConfig(scope, path, parsed));
      } else if (path === "skills-lock.json" && entry.size <= 256 * 1024) {
        this.installedSkills = ignore().add(installedSkillPatterns(await repository.blob(entry) ?? ""));
      } else if (path === ".gitattributes" && entry.size <= 64 * 1024) {
        this.generated = ignore().add(generatedPatterns(await repository.blob(entry) ?? ""));
      } else if (owner?.name === FILES_FILE) {
        const parsed = await readJSON(repository, entry, references);
        if (parsed) this.files.set(owner.dir, parsed.files);
      }
    }
  }

  /** Every config layer that applies to a path, lowest precedence first: dashboard defaults, then the directories from the root down. */
  private layers(path: string): ScopedConfig[] {
    const nested: ScopedConfig[] = [];
    for (const dir of directories(path)) {
      const config = this.configs.get(dir);
      if (config) nested.push(config);
    }
    return [...this.defaultLayers, ...nested];
  }

  allowed(path: string): boolean {
    const scopes = this.layers(path).reverse();
    // The nearest config that says anything about the defaults decides whether they apply.
    const explicit = scopes.map(({ settings }) => settings.defaultIgnores).find((value) => value !== undefined);
    const useDefaults = explicit !== false;
    if (useDefaults && (this.generated.ignores(path) || this.installedSkills.ignores(path))) return false;
    for (const { dir, matcher } of scopes) {
      if (matcher) return !matcher.ignores(posix.relative(dir, path));
    }
    return !(useDefaults && this.defaults.ignores(path));
  }

  /**
   * The per-PR filters that apply to this pull request, or the first one that
   * matches. Filters are pull-request level, so only the repository-root config
   * (or, without one, the dashboard defaults) decides them; a nested config cannot
   * skip a whole PR on its own.
   */
  filter(facts: PullRequestFacts): MatchedFilter | undefined {
    return matchFilter(this.rootSetting("filters"), facts) ?? matchListFilters({
      disabledLabels: this.rootSetting("disabledLabels"),
      labels: this.rootSetting("labels"),
      excludeAuthors: this.rootSetting("excludeAuthors"),
      includeAuthors: this.rootSetting("includeAuthors"),
      excludeBranches: this.rootSetting("excludeBranches"),
      includeBranches: this.rootSetting("includeBranches"),
      ignoreKeywords: this.rootSetting("ignoreKeywords"),
      includeKeywords: this.rootSetting("includeKeywords"),
    }, facts);
  }

  /**
   * Draft pull requests are reviewed only when opted in (P2-04). `reviewDrafts` and its alias `triggerOnDrafts`
   * are read per layer, root config first, then dashboard defaults; `reviewDrafts` wins within a layer (TRIG-26).
   */
  reviewDrafts(): boolean {
    const layers = [this.configs.get(".")?.settings, ...[...this.defaultLayers].reverse().map(({ settings }) => settings)];
    for (const settings of layers) {
      const value = settings?.reviewDrafts ?? settings?.triggerOnDrafts;
      if (value !== undefined) return value;
    }
    return false;
  }

  /** Whether automatic reviews run for this repository; unset keeps them on (SET-3, TRIG-30). */
  enabled(): boolean {
    return this.rootSetting("enabled") !== false;
  }

  /**
   * Whether an automatic trigger may start a review (TRIG-1, TRIG-24, TRIG-2). Unset allows every trigger; otherwise the
   * widest listed trigger sets the level and each trigger below it is allowed too. Every repository config that lists
   * events is unioned (CFG-8); dashboard defaults count only when no config lists any. An explicit empty list pauses.
   * `rebase` is a history-rewriting push (a force push or rebase), so it is allowed only when the list reaches it.
   */
  autoReviewAllows(trigger: AutoReviewEvent): boolean {
    const listed: AutoReviewEvent[][] = [];
    for (const { settings } of this.configs.values()) {
      const events = listedAutoReview(settings);
      if (events !== undefined) listed.push(events);
    }
    if (!listed.length) {
      for (const { settings } of [...this.defaultLayers].reverse()) {
        const events = listedAutoReview(settings);
        if (events !== undefined) {
          listed.push(events);
          break;
        }
      }
    }
    if (!listed.length) return true;
    const level = Math.max(0, ...listed.flat().map((event) => autoReviewRank[event]));
    return autoReviewRank[trigger] <= level;
  }

  /**
   * Whether automatic reviews are skipped for a pull request (CFG-11): only when every repository config sets
   * `skipReview` to AUTOMATIC. Dashboard defaults decide when the repository has no config.
   */
  skipsAutomaticReviews(): boolean {
    const settings = this.configs.size
      ? [...this.configs.values()].map((config) => config.settings)
      : this.defaultLayers.map((layer) => layer.settings);
    return settings.length > 0 && settings.every((layer) => layer.skipReview === "AUTOMATIC");
  }

  /** Whether a chat reply may go to someone with this GitHub author association (UI-7). */
  chatAllowed(association: string): boolean {
    const permitted = this.rootSetting("chatPermission") ?? defaultChatPermission;
    return (permitted as readonly string[]).includes(association);
  }

  /**
   * A boolean that any repository config may turn on (CFG-10): it is on when one config sets it true. Without a config
   * that sets it, the dashboard defaults decide.
   */
  private anyConfigSetting(key: "postCleanSummary" | "statusCommentsEnabled"): boolean | undefined {
    const values = [...this.configs.values()].map(({ settings }) => settings[key]).filter((value): value is boolean => value !== undefined);
    if (!values.length) return this.rootSetting(key);
    return values.some(Boolean);
  }

  /** Whether the review check run is published; unset keeps it on (OUT-22). */
  statusCheck(): boolean {
    return this.rootSetting("statusCheck") !== false;
  }

  /** Whether a filtered pull request gets a status comment; unset keeps it off. */
  statusCommentsEnabled(): boolean {
    return this.anyConfigSetting("statusCommentsEnabled") === true;
  }

  /** Whether a clean automatic review publishes its summary; unset keeps it quiet. */
  postCleanSummary(): boolean {
    return this.anyConfigSetting("postCleanSummary") === true;
  }

  /**
   * A root-level setting: the repository's root config wins, otherwise the last
   * dashboard default that sets it (repository defaults beat organization defaults).
   */
  private rootSetting<K extends keyof ReviewSettings>(key: K): ReviewSettings[K] {
    const root = this.configs.get(".")?.settings[key];
    if (root !== undefined) return root;
    for (const { settings } of [...this.defaultLayers].reverse()) {
      if (settings[key] !== undefined) return settings[key];
    }
    return undefined;
  }

  /** The effort the nearest repository config sets for a directory ("" is the root). Dashboard defaults are read by dashboardEffort. */
  effortForDirectory(directory: string): TierSetting | undefined {
    const chain = ["."];
    let scope = "";
    for (const part of directory.split("/").filter(Boolean)) {
      scope = scope ? `${scope}/${part}` : part;
      chain.push(scope);
    }
    for (const name of chain.reverse()) {
      const effort = this.configs.get(name)?.settings.effort;
      if (effort !== undefined) return effort;
    }
    return undefined;
  }

  /** The effort set by the nearest dashboard default, repository defaults beating organization defaults. */
  dashboardEffort(): TierSetting | undefined {
    for (const { settings } of [...this.defaultLayers].reverse()) {
      if (settings.effort !== undefined) return settings.effort;
    }
    return undefined;
  }

  autoMaxTier(): AutoMaxTier | undefined {
    return this.rootSetting("autoMaxTier");
  }

  tierRules(): TierRule[] {
    return this.rootSetting("tierRules") ?? [];
  }

  /**
   * The comment types a finding in this file may use. The nearest config that
   * sets `commentTypes` wins, like the summary settings; without one, every type
   * is posted, which is what the reviewer did before P2-05.
   */
  commentTypes(path: string): ReadonlySet<CommentType> {
    let enabled: ReadonlySet<CommentType> = new Set(commentTypes);
    for (const { settings } of this.layers(path)) {
      const configured = settings.commentTypes;
      if (configured) enabled = new Set(configured);
    }
    return enabled;
  }

  /**
   * How many nitpick findings a review may keep for this file. `high` keeps every
   * nitpick the five-finding limit allows, so it is the unchanged default.
   */
  nitpickLimit(path: string): number {
    let limit = Number.POSITIVE_INFINITY;
    for (const { settings } of this.layers(path)) {
      const level = settings.nitpickLevel;
      if (level === "off") limit = 0;
      else if (level === "low") limit = 1;
      else if (level === "high") limit = Number.POSITIVE_INFINITY;
    }
    return limit;
  }

  /**
   * Strictness 3 keeps only P0; strictness 2 (the default) and 1 keep every
   * P-level. The old four-label scale had `low` below the default threshold, but
   * with three levels `medium` and `low` both map to P2, so dropping P2 by
   * default would hide the medium findings the default used to keep.
   */
  minimumSeverity(path: string): Severity {
    let minimum: Severity = "P2";
    for (const { settings } of this.layers(path).reverse()) {
      const strictness = settings.strictness;
      if (strictness === 3) { minimum = "P0"; break; }
      if (strictness) break;
    }
    // A structured rule's severity now filters findings instead of only being
    // prefixed into the prompt (P2-06). The mapping lives in severity.ts, so
    // `high` is P1 and `medium`/`low` are P2, exactly like a stored finding.
    for (const severity of this.ruleSeverities(path)) {
      if (severityRank[severity] < severityRank[minimum]) minimum = severity;
    }
    return minimum;
  }

  /**
   * The instructions and structured rules in force for one path, lowest precedence first.
   * A later layer overrides a rule by id and removes one with `disabledRules`, except a rule
   * an earlier layer marked `enforced`: no repository config can override or disable it (CFG-20).
   */
  private activeEntries(path: string): Map<string, ActiveEntry> {
    const active = new Map<string, ActiveEntry>();
    const enforced = new Set<string>();
    for (const config of this.layers(path)) {
      const relativePath = posix.relative(config.dir, path);
      const instructions = Array.isArray(config.settings.instructions) ? config.settings.instructions.join("\n") : config.settings.instructions ?? "";
      if (instructions) active.set(config.source + "/instructions", { source: config.source, content: instructions, structured: false });
      for (const disabled of config.settings.disabledRules ?? []) {
        if (!enforced.has("id:" + disabled)) active.delete("id:" + disabled);
      }
      // Enforced keys join the set after the layer, so same-file rules with one id still resolve as before.
      const enforcedHere: string[] = [];
      for (const [index, rule] of (config.settings.rules ?? []).entries()) {
        if (rule.enabled === false || !matches(relativePath, rule.scope)) continue;
        const key = rule.id ? "id:" + rule.id : config.source + "/rule/" + index;
        if (enforced.has(key)) continue;
        active.set(key, {
          source: config.source,
          content: rule.severity ? `[${rule.severity}] ${rule.rule}` : rule.rule,
          severity: rule.severity,
          structured: true,
        });
        if (rule.enforced) enforcedHere.push(key);
      }
      // customContext.rules (RULE-8): scoped rules with no id, severity or enforced flag.
      for (const [index, item] of (config.settings.customContext?.rules ?? []).entries()) {
        if (!matches(relativePath, item.scope)) continue;
        active.set(config.source + "/customContext/rule/" + index, { source: config.source, content: item.rule, structured: false });
      }
      for (const key of enforcedHere) enforced.add(key);
    }
    return active;
  }

  /**
   * The severities of the structured rules that apply to one path, with the same
   * precedence `rules()` uses: a nested config overrides a rule by id or index,
   * `disabledRules` removes one, and a `scope` that does not match is inactive.
   */
  private ruleSeverities(path: string): Severity[] {
    return [...this.activeEntries(path).values()]
      .filter((entry) => entry.structured)
      .map((entry) => normalizeSeverity(entry.severity))
      .filter((severity): severity is Severity => severity !== undefined);
  }

  /**
   * The PR-level summary settings, cascading from the repository root to the
   * nearest config that applies to a reviewed file. A nested config therefore
   * wins for a review that changes files beneath it.
   */
  /**
   * Each path merges its layers stricter-wins: the dashboard default and every config file (APPR-14). Across paths
   * the strictest wins (APPR-15). Approval also needs the Confidence Score section on, since the 5/5 score comes from it (APPR-3).
   */
  autoApprove(paths: string[]): ResolvedAutoApprovePolicy {
    const resolved = strictestAutoApprovePolicy((paths.length ? paths : [""]).map((path) =>
      mergeAutoApprovePolicies(this.layers(path).map(({ settings }) => settings.autoApprove))));
    return this.summary(paths).sections.confidence.enabled ? resolved : { ...resolved, enabled: false };
  }

  /** Organization risk definitions (APPR-21). Read only from dashboard defaults, so a repository file cannot change them. */
  riskDefinitions(): string | undefined {
    for (const { settings } of [...this.defaultLayers].reverse()) {
      const text = settings.autoApprove?.riskDefinitions?.trim();
      if (text) return text;
    }
    return undefined;
  }

  summary(paths: string[]): SummarySettings {
    const result = defaultSummarySettings();
    // The root config always applies, including a review with no reviewable
    // patches (only ignored or binary changes), which still needs its target.
    const directoriesInOrder = [...new Set([...paths.flatMap((path) => directories(path)), "."])]
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
    const layers = [
      ...this.defaultLayers,
      ...directoriesInOrder.flatMap((dir) => this.configs.get(dir) ?? []),
    ];
    for (const { settings } of layers) {
      const config = settings.summary;
      for (const id of summarySectionIds) {
        const value = config?.[id];
        if (value !== undefined) applySection(result, id, typeof value === "boolean" ? { enabled: value } : value);
      }
      // Greptile section keys and include booleans apply after the legacy keys in the same layer.
      applySection(result, "text", greptilePatch(settings.summarySection));
      applySection(result, "findings", greptilePatch(settings.findingsSection));
      applySection(result, "findings", greptilePatch(settings.issuesTableSection));
      applySection(result, "confidence", greptilePatch(settings.confidenceScoreSection));
      applySection(result, "diagram", greptilePatch(settings.sequenceDiagramSection));
      if (settings.includeConfidenceScore !== undefined) applySection(result, "confidence", { enabled: settings.includeConfidenceScore });
      if (settings.includeIssuesTable !== undefined) applySection(result, "findings", { enabled: settings.includeIssuesTable });
      if (settings.includeSequenceDiagram !== undefined) applySection(result, "diagram", { enabled: settings.includeSequenceDiagram });
      if (config?.badge !== undefined) result.badge = config.badge;
      const target = config?.target ?? settings.summaryTarget ?? (settings.shouldUpdateDescription ? "description" : undefined);
      if (target !== undefined) result.target = target as SummaryTarget;
      if (settings.hideFooter !== undefined) result.hideFooter = settings.hideFooter;
      if (settings.fixWithAI !== undefined) result.fixWithAI = settings.fixWithAI;
      if (settings.updateSummaryOnly !== undefined) result.updateSummaryOnly = settings.updateSummaryOnly;
      if (settings.requiredConfidenceScore !== undefined) result.requiredConfidenceScore = settings.requiredConfidenceScore;
      if (settings.commentHeader !== undefined) result.commentHeader = settings.commentHeader ?? undefined;
    }
    return result;
  }

  rules(paths: string[]): ScopedRule[] {
    const grouped = new Map<string, ScopedRule>();
    for (const path of paths) {
      for (const rule of this.activeEntries(path).values()) {
        const key = JSON.stringify([rule.source, rule.content]);
        const group = grouped.get(key) ?? { path: rule.source, content: rule.content, appliesTo: [] };
        group.appliesTo.push(path);
        grouped.set(key, group);
      }
    }
    return [...grouped.values()].slice(0, 20);
  }

  async contextFiles(
    repository: Repository,
    tree: Map<string, BlobEntry>,
    paths: string[],
  ): Promise<Array<{ title: string; content: string }>> {
    const files = new Map<string, string>();
    for (const path of paths) {
      for (const dir of directories(path)) {
        const relative = posix.relative(dir, path);
        for (const file of this.contextFileEntries(dir)) {
          if (!matches(relative, file.scope) || posix.isAbsolute(file.path) || file.path.split("/").includes("..")) continue;
          const candidate = posix.join(dir, file.path);
          if (sourceAllowed(candidate) && this.allowed(candidate)) files.set(candidate, file.description ?? "");
        }
      }
    }
    const result = [];
    for (const [path, description] of files) {
      if (result.length >= 5) break;
      const entry = tree.get(path);
      if (!entry || entry.size > 16 * 1024) continue;
      const content = await repository.blob(entry);
      if (content?.trim()) result.push({ title: description ? path + " — " + description : path, content });
    }
    return result;
  }

  /** customContext.other free-form context for the paths; each entry is scoped like a rule (CTX-9, CTX-10). */
  customContextItems(paths: string[]): Array<{ title: string; content: string }> {
    const grouped = new Map<string, { title: string; content: string }>();
    for (const path of paths) {
      for (const config of this.layers(path)) {
        const relativePath = posix.relative(config.dir, path);
        for (const [index, item] of (config.settings.customContext?.other ?? []).entries()) {
          if (!matches(relativePath, item.scope)) continue;
          grouped.set(config.source + "/customContext/other/" + index, { title: "Custom context from " + config.source, content: item.content });
        }
      }
    }
    return [...grouped.values()].slice(0, 6);
  }

  /** The files.json entries and customContext.files entries that a directory's config declares (CTX-8, CTX-11). */
  private contextFileEntries(dir: string): z.infer<typeof references>["files"] {
    const configs = [...(dir === "." ? this.defaultLayers : []), this.configs.get(dir)];
    return [
      ...(this.files.get(dir) ?? []),
      ...configs.flatMap((config) => config?.settings.customContext?.files ?? []),
    ];
  }
}
