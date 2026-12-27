/** Review depth tiers. `resolveTier` in `tiers.ts` picks the tier one run uses. */
export const reviewTiers = ['BASE', 'PLUS', 'APEX'] as const;
export type ReviewTier = (typeof reviewTiers)[number];
/** A stored value: `AUTO` picks per pull request, `NONE` stops automatic reviews. */
export type TierSetting = ReviewTier | 'AUTO' | 'NONE';
export type AutoMaxTier = 'PLUS' | 'APEX';
export type TierRuleTier = ReviewTier | 'AUTO';
export const maxTierRules = 200;

export type TierCondition =
  | { type: 'label'; includes: string[] }
  | { type: 'targetBranch'; includes: string[] }
  | { type: 'filesChanged'; moreThan: number };

export interface TierRule {
  /** Every condition must match; at least one. */
  conditions: TierCondition[];
  tier: TierRuleTier;
}

export type TierRequestSource = 'cli' | 'api' | 'comment';
export interface TierRequest {
  tier: ReviewTier | 'AUTO';
  source: TierRequestSource;
}

/** What the worker knows about one pull request. */
export interface TierFacts {
  labels: string[];
  targetBranch: string;
  filesChanged: number;
  changedLines: number;
  /** Repository-relative directories holding changed files; "" is the root. */
  changedDirectories: string[];
  /** The tier set for a directory by the nearest repository config file, if any. */
  effortForDirectory(directory: string): TierSetting | undefined;
}

export interface TierInput {
  facts: TierFacts;
  /** Dashboard layers, already merged; used where no directory sets a tier. */
  dashboardEffort: TierSetting | undefined;
  autoMaxTier: AutoMaxTier | undefined;
  rules: TierRule[];
  /** A request from the CLI, API, MCP or a comment; undefined for an automatic trigger. */
  request: TierRequest | undefined;
  /** CLI runs without --post: Auto then runs at BASE. */
  dryRun: boolean;
}

export type TierDecisionReason = 'request' | 'rule' | 'configured' | 'auto' | 'default' | 'disabled';

export interface TierDecision {
  /** Null when an automatic trigger must not start a review. */
  tier: ReviewTier | null;
  reason: TierDecisionReason;
}
