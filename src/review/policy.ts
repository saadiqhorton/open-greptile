import { posix } from "node:path";
import ignore from "ignore";
import { z } from "zod";
import { sourceAllowed } from "./context.ts";
import { matchFilter, type MatchedFilter, type PullRequestFacts } from "./filters.ts";
import type { BlobEntry, Repository } from "./git.ts";
import { defaultSummarySettings, summarySectionIds, type SummarySettings, type SummaryTarget } from "./summary.ts";
import { normalizeSeverity, severityRank, type Severity } from "./severity.ts";

const pathScopes = z.array(z.string().max(300)).max(64);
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
// Comment types and the nitpick level are enforced after finding validation (P2-05).
export const commentTypes = ["logic", "syntax", "style"] as const;
export type CommentType = (typeof commentTypes)[number];
export type NitpickLevel = "off" | "low" | "high";

const settings = z.object({
  ignorePatterns: z.string().max(10_000).optional(),
  /** Open Greptile only: false reviews lockfiles, snapshots and generated files too. */
  defaultIgnores: z.boolean().optional(),
  strictness: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  instructions: z.string().max(4000).optional(),
  disabledRules: z.array(z.string()).max(64).optional(),
  rules: z.array(z.object({
    id: z.string().optional(),
    rule: z.string().max(2000),
    scope: pathScopes.optional(),
    severity: z.enum(["low", "medium", "high"]).optional(),
    enabled: z.boolean().optional(),
  })).max(64).optional(),
  summary: summarySettings.optional(),
  // Per-PR filters (P2-03): a matching pattern skips the pull request.
  filters: z.object({
    labels: pathScopes.optional(),
    authors: pathScopes.optional(),
    baseBranches: pathScopes.optional(),
    title: pathScopes.optional(),
    description: pathScopes.optional(),
  }).optional(),
  // Draft pull requests are ignored unless this is true (P2-04).
  reviewDrafts: z.boolean().optional(),
  // Which finding kinds may be posted, and how many nitpicks (P2-05). Unset keeps
  // every type and every nitpick, which is the behaviour before this ticket.
  commentTypes: z.array(z.enum(commentTypes)).min(1).max(3).optional(),
  nitpickLevel: z.enum(["off", "low", "high"]).optional(),
  // The roadmap names this key `summaryTarget`; accept it at the top level too.
  summaryTarget: z.enum(["review", "description", "both"]).optional(),
});
const references = z.object({
  files: z.array(z.object({
    path: z.string().max(500),
    description: z.string().max(600).optional(),
    scope: pathScopes.optional(),
  })).max(64),
});

type Settings = z.infer<typeof settings>;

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
  source: string;
  settings: Settings;
  matcher?: ReturnType<typeof ignore>;
};
type ScopedRule = { path: string; appliesTo: string[]; content: string };

async function readJSON<T>(repository: Repository, entry: BlobEntry, schema: z.ZodType<T>): Promise<T | undefined> {
  if (entry.size > 36 * 1024) return undefined;
  const text = await repository.blob(entry);
  if (!text) return undefined;
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    return undefined;
  }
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

export class ReviewPolicy {
  private readonly configs = new Map<string, ScopedConfig>();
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

  async load(repository: Repository, tree: Map<string, BlobEntry>): Promise<void> {
    const folderScopes = new Set<string>();
    for (const path of tree.keys()) {
      if (/(?:^|\/)\.greptile\/(?:config\.json|files\.json|rules\.md)$/.test(path)) {
        folderScopes.add(posix.dirname(posix.dirname(path)));
      }
    }
    for (const [path, entry] of tree) {
      if (/(?:^|\/)\.(?:open-)?greptile\/config\.json$/.test(path) || path === "greptile.json") {
        const scope = path === "greptile.json" ? "." : posix.dirname(posix.dirname(path));
        if (path === "greptile.json" && folderScopes.has(scope)) continue;
        if (this.configs.get(scope)?.source.endsWith(".open-greptile/config.json")) continue;
        const parsed = await readJSON(repository, entry, settings);
        if (parsed) {
          this.configs.set(scope, {
            source: path,
            settings: parsed,
            // The defaults go first in the same matcher, so `!pattern` can re-include one.
            matcher: parsed.ignorePatterns === undefined ? undefined
              : ignore().add(parsed.defaultIgnores === false ? "" : DEFAULT_IGNORE_PATTERNS).add(parsed.ignorePatterns),
          });
        }
      } else if (path === "skills-lock.json" && entry.size <= 256 * 1024) {
        this.installedSkills = ignore().add(installedSkillPatterns(await repository.blob(entry) ?? ""));
      } else if (path === ".gitattributes" && entry.size <= 64 * 1024) {
        this.generated = ignore().add(generatedPatterns(await repository.blob(entry) ?? ""));
      } else if (/(?:^|\/)\.greptile\/files\.json$/.test(path)) {
        const parsed = await readJSON(repository, entry, references);
        if (parsed) this.files.set(posix.dirname(posix.dirname(path)), parsed.files);
      }
    }
  }

  allowed(path: string): boolean {
    const scopes = directories(path).reverse();
    // The nearest config that says anything about the defaults decides whether they apply.
    const explicit = scopes.map((dir) => this.configs.get(dir)?.settings.defaultIgnores).find((value) => value !== undefined);
    const useDefaults = explicit !== false;
    if (useDefaults && (this.generated.ignores(path) || this.installedSkills.ignores(path))) return false;
    for (const dir of scopes) {
      const matcher = this.configs.get(dir)?.matcher;
      if (matcher) return !matcher.ignores(posix.relative(dir, path));
    }
    return !(useDefaults && this.defaults.ignores(path));
  }

  /**
   * The per-PR filters that apply to this pull request, or the first one that
   * matches. Filters are pull-request level, so only the repository-root config
   * decides them; a nested config cannot skip a whole PR on its own.
   */
  filter(facts: PullRequestFacts): MatchedFilter | undefined {
    return matchFilter(this.configs.get(".")?.settings.filters, facts);
  }

  /** Draft pull requests are reviewed only when the root config opts in (P2-04). */
  reviewDrafts(): boolean {
    return this.configs.get(".")?.settings.reviewDrafts === true;
  }

  /**
   * The comment types a finding in this file may use. The nearest config that
   * sets `commentTypes` wins, like the summary settings; without one, every type
   * is posted, which is what the reviewer did before P2-05.
   */
  commentTypes(path: string): ReadonlySet<CommentType> {
    let enabled: ReadonlySet<CommentType> = new Set(commentTypes);
    for (const dir of directories(path)) {
      const configured = this.configs.get(dir)?.settings.commentTypes;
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
    for (const dir of directories(path)) {
      const level = this.configs.get(dir)?.settings.nitpickLevel;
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
    for (const dir of directories(path).reverse()) {
      const strictness = this.configs.get(dir)?.settings.strictness;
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
   * The severities of the structured rules that apply to one path, with the same
   * precedence `rules()` uses: a nested config overrides a rule by id or index,
   * `disabledRules` removes one, and a `scope` that does not match is inactive.
   */
  private ruleSeverities(path: string): Severity[] {
    const active = new Map<string, Severity | undefined>();
    for (const dir of directories(path)) {
      const config = this.configs.get(dir);
      if (!config) continue;
      const relativePath = posix.relative(dir, path);
      for (const disabled of config.settings.disabledRules ?? []) active.delete("id:" + disabled);
      for (const [index, rule] of (config.settings.rules ?? []).entries()) {
        if (rule.enabled === false || !matches(relativePath, rule.scope)) continue;
        active.set(rule.id ? "id:" + rule.id : config.source + "/rule/" + index, normalizeSeverity(rule.severity));
      }
    }
    return [...active.values()].filter((severity): severity is Severity => severity !== undefined);
  }

  /**
   * The PR-level summary settings, cascading from the repository root to the
   * nearest config that applies to a reviewed file. A nested config therefore
   * wins for a review that changes files beneath it.
   */
  summary(paths: string[]): SummarySettings {
    const result = defaultSummarySettings();
    // The root config always applies, including a review with no reviewable
    // patches (only ignored or binary changes), which still needs its target.
    const directoriesInOrder = [...new Set([...paths.flatMap((path) => directories(path)), "."])]
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
    for (const dir of directoriesInOrder) {
      const settings = this.configs.get(dir)?.settings;
      const config = settings?.summary;
      if (!settings) continue;
      for (const id of summarySectionIds) {
        const value = config?.[id];
        if (value === undefined) continue;
        const next = typeof value === "boolean" ? { enabled: value, collapsed: result.sections[id].collapsed } : value;
        result.sections[id] = {
          enabled: next.enabled ?? result.sections[id].enabled,
          collapsed: next.collapsed ?? result.sections[id].collapsed,
        };
      }
      if (config?.badge !== undefined) result.badge = config.badge;
      const target = config?.target ?? settings.summaryTarget;
      if (target !== undefined) result.target = target as SummaryTarget;
    }
    return result;
  }

  rules(paths: string[]): ScopedRule[] {
    const grouped = new Map<string, ScopedRule>();
    for (const path of paths) {
      const activeRules = new Map<string, { source: string; content: string }>();
      for (const dir of directories(path)) {
        const config = this.configs.get(dir);
        if (!config) continue;
        const relativePath = posix.relative(dir, path);
        if (config.settings.instructions) {
          activeRules.set(config.source + "/instructions", {
            source: config.source,
            content: config.settings.instructions,
          });
        }
        for (const disabled of config.settings.disabledRules ?? []) activeRules.delete("id:" + disabled);
        for (const [index, rule] of (config.settings.rules ?? []).entries()) {
          if (rule.enabled === false || !matches(relativePath, rule.scope)) continue;
          activeRules.set(rule.id ? "id:" + rule.id : config.source + "/rule/" + index, {
            source: config.source,
            content: rule.severity ? `[${rule.severity}] ${rule.rule}` : rule.rule,
          });
        }
      }
      for (const rule of activeRules.values()) {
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
        for (const file of this.files.get(dir) ?? []) {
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
}
