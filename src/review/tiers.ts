import {
  maxTierRules,
  reviewTiers,
  type ReviewTier,
  type TierCondition,
  type TierDecision,
  type TierDecisionReason,
  type TierFacts,
  type TierInput,
  type TierRule,
  type TierSetting,
} from "./tier-contract.ts";
import { globMatch } from "./filters.ts";
import type { Provider } from "./types.ts";

/**
 * Changed-line characters per model call for the BASE and PLUS tiers. A reasoning model's
 * thinking grows faster than its input: measured on DeepSeek V4.1 Flash at low effort,
 * 8,000 characters took 17 s, 24,000 took 66 s and 48,000 took 197 s.
 */
export const defaultBatchChars = 8_000;

/** Auto heuristic thresholds (plan section 6). */
export const autoThresholds = {
  apexLines: 1_000,
  apexFiles: 30,
  plusLines: 300,
  plusFiles: 10,
} as const;

const tierRank: Record<ReviewTier, number> = { BASE: 0, PLUS: 1, APEX: 2 };

function isTier(value: TierSetting | ReviewTier | undefined): value is ReviewTier {
  return value !== undefined && (reviewTiers as readonly string[]).includes(value);
}

function higher(a: ReviewTier, b: ReviewTier): ReviewTier {
  return tierRank[b] > tierRank[a] ? b : a;
}

/** Picks the tier for a PR from its size alone; the caller clamps it to autoMaxTier. */
export function autoTier(facts: Pick<TierFacts, "changedLines" | "filesChanged">): ReviewTier {
  if (facts.changedLines >= autoThresholds.apexLines || facts.filesChanged >= autoThresholds.apexFiles) return "APEX";
  if (facts.changedLines >= autoThresholds.plusLines || facts.filesChanged >= autoThresholds.plusFiles) return "PLUS";
  return "BASE";
}

function conditionMatches(condition: TierCondition, facts: TierFacts): boolean {
  switch (condition.type) {
    case "label":
      return facts.labels.some((label) => condition.includes.includes(label));
    case "targetBranch":
      return condition.includes.some((pattern) => globMatch(pattern, facts.targetBranch));
    case "filesChanged":
      return facts.filesChanged > condition.moreThan;
  }
}

/** First rule whose conditions all match. A rule without conditions never matches. */
function firstMatchingRule(rules: readonly TierRule[], facts: TierFacts): TierRule | undefined {
  // Rules beyond the schema limit are ignored so a hand-edited file cannot grow the list.
  return rules.slice(0, maxTierRules).find((rule) =>
    rule.conditions.length > 0 && rule.conditions.every((condition) => conditionMatches(condition, facts)));
}

/** The configured effort: highest tier across the changed directories; AUTO when nothing is set. */
function configuredSetting(input: TierInput): TierSetting {
  const { facts, dashboardEffort } = input;
  const directories = facts.changedDirectories.length ? facts.changedDirectories : [""];
  const values = directories
    .map((directory) => facts.effortForDirectory(directory) ?? dashboardEffort)
    .filter((value): value is TierSetting => value !== undefined);
  if (values.length > 0 && values.every((value) => value === "NONE")) return "NONE";
  const tiers = values.filter(isTier);
  return tiers.length > 0 ? tiers.reduce(higher) : "AUTO";
}

/** The size-heuristic tier for a run: BASE on a dry run, otherwise clamped to autoMaxTier. */
function autoResolvedTier(input: TierInput): ReviewTier {
  if (input.dryRun) return "BASE";
  const tier = autoTier(input.facts);
  return input.autoMaxTier === "PLUS" && tier === "APEX" ? "PLUS" : tier;
}

/**
 * Resolves the tier for one review run. Precedence: a comment or API request
 * may raise the configured tier, a matching rule may raise it, and AUTO uses the
 * PR-size heuristic clamped to autoMaxTier. NONE disables the review unless a
 * request names a tier.
 */
export function resolveTier(input: TierInput): TierDecision {
  const { facts, request } = input;
  let effective = configuredSetting(input);
  let reason: TierDecisionReason = "configured";

  // Tier rules only choose a tier; under a configured NONE they never turn a review on (TIER-10, TIER-22).
  const rule = effective === "NONE" ? undefined : firstMatchingRule(input.rules, facts);
  if (rule?.tier === "AUTO") {
    // An AUTO rule only raises a set tier: it applies the size heuristic and keeps the higher of the two.
    if (!isTier(effective)) {
      effective = "AUTO";
      reason = "rule";
    } else {
      const sized = autoResolvedTier(input);
      if (tierRank[sized] > tierRank[effective]) {
        effective = sized;
        reason = "rule";
      }
    }
  } else if (rule) {
    const current = isTier(effective) ? effective : undefined;
    if (current === undefined || tierRank[rule.tier] > tierRank[current]) {
      effective = rule.tier;
      reason = "rule";
    }
  }

  if (request?.source === "comment") {
    // A comment can raise the configured tier but never lower it; AUTO leaves a set tier alone.
    if (request.tier === "AUTO") {
      if (!isTier(effective)) effective = "AUTO";
    } else {
      const current = isTier(effective) ? effective : undefined;
      if (current === undefined || tierRank[request.tier] > tierRank[current]) {
        effective = request.tier;
        reason = "request";
      }
    }
  } else if (request) {
    effective = request.tier;
    if (request.tier !== "AUTO") reason = "request";
  }

  if (effective === "AUTO") return { tier: autoResolvedTier(input), reason: "auto" };
  if (effective === "NONE") return { tier: null, reason: "disabled" };
  return { tier: effective, reason };
}

export interface TierProfile {
  batchChars: number;
  provider: Provider;
  verify: boolean;
  durable: boolean;
}

const tierBatchChars: Record<ReviewTier, number> = { BASE: defaultBatchChars, PLUS: defaultBatchChars, APEX: 4_000 };

/** Raises reasoning effort to high for APEX, but only from a lower level that is already set. */
function withRaisedEffort(provider: Provider): Provider {
  if (!("reasoningEffort" in provider)) return provider;
  const effort = provider.reasoningEffort;
  if (effort !== "minimal" && effort !== "low" && effort !== "medium") return provider;
  return { ...provider, reasoningEffort: "high" };
}

/**
 * Settings a tier implies for one run. An explicit batchChars from the caller
 * overrides the tier's batch size. Durable investigation follows the caller's
 * request at every tier: it needs an openai-compatible provider and durable storage.
 */
export function profileFor(
  tier: ReviewTier,
  provider: Provider,
  options: { batchChars?: number; durable?: unknown },
): TierProfile {
  return {
    batchChars: options.batchChars ?? tierBatchChars[tier],
    provider: tier === "APEX" ? withRaisedEffort(provider) : provider,
    verify: tier !== "BASE",
    durable: provider.kind === "openai-compatible" && options.durable !== undefined,
  };
}
