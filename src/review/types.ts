import type { ReviewTier } from "./tier-contract.ts";
import type { ReviewDiff } from "./diff.ts";
import type { Severity } from "./severity.ts";
import type { SummarySettings } from "./summary.ts";
import type { ReviewSettings } from "./policy.ts";
import type { ResolvedAutoApprovePolicy, RiskLevel } from "../worker/auto-approve.ts";

/**
 * How hard a reasoning model thinks before it answers. Sent only where the provider
 * accepts it; `undefined` sends nothing and leaves the provider's default (often high).
 */
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "max";

/** Output limits shared by the HTTP providers that accept them. */
interface ModelLimits {
  /** Sent as reasoning_effort (Chat Completions) or reasoning.effort (Responses). */
  reasoningEffort?: ReasoningEffort;
  /** Caps reasoning plus answer tokens, so a runaway answer stops instead of running for minutes. */
  maxOutputTokens?: number;
  /**
   * How long a streamed call may send nothing before it is abandoned and sent once more.
   * Only for hosted APIs, whose streams start within seconds; local servers can be
   * silent for minutes while they load a model or read a long prompt.
   */
  stallMs?: number;
}

export type Provider =
  | { kind: "codex-agent" | "claude-code"; model?: string }
  | { kind: "ollama"; model: string; baseUrl?: string; apiKey?: string }
  | ({ kind: "openai" | "anthropic"; model: string; baseUrl?: string; apiKey?: string } & ModelLimits)
  /** Any server with OpenAI's Chat Completions API (LM Studio, llama.cpp, vLLM): its base URL ends in /v1, and the key is optional. */
  | ({ kind: "openai-compatible"; model: string; baseUrl: string; apiKey?: string; headers?: Record<string, string> } & ModelLimits);

export interface SourceLocation {
  path: string;
  line: number;
}

export interface Finding extends SourceLocation {
  severity: Severity;
  /** The comment type the model gave the finding; reviews stored before it was kept have none. */
  category?: string;
  title: string;
  body: string;
  suggestion?: string;
  /** True only when `suggestion` is the exact replacement source, not prose. */
  suggestionIsReplacement?: boolean;
}

export interface InlineFinding extends Finding {
  side: "RIGHT" | "LEFT";
}

export type ReviewCoverage =
  | { path: string; kind: "reviewed" }
  | { path: string; kind: "excluded" | "unresolved"; reason: string };

export interface ReviewResult {
  coverage?: ReviewCoverage[];
  summary: string;
  verdict: "clean" | "findings" | "incomplete";
  tier?: ReviewTier;
  confidence: number;
  findings: InlineFinding[];
  outsideDiff: Finding[];
  filesReviewed: number;
  /** The model's risk of what the code does (APPR-20). Undefined when unassessed; a risk ceiling then withholds approval. */
  riskLevel?: RiskLevel;
  diagram?: string;
  draftTests?: string;
  knowledgeOverview?: string;
  /** The summary configuration in effect for this review (P1-07, P1-09). */
  summarySettings?: SummarySettings;
  /** The auto-approval policy in force for the changed paths, read from the trusted base revision. */
  autoApprove?: ResolvedAutoApprovePolicy;
  /** The reviewed diff, persisted by the worker for the dashboard (P1-01). Never sent to Convex. */
  diff?: ReviewDiff;
}

export interface RelatedRepository {
  label: string;
  repositoryPath: string;
  ref?: string;
}

/** The stages a review reports timings for (P2-01). Kept here so the engine and the worker agree. */
export type ReviewStage = "fetch" | "index" | "model" | "publish";

/** Separate streams from a provider: reasoning/thinking and the final structured content. */
export type ModelTextChannel = "reasoning" | "content";

/** Receives incremental model text. `reset` marks a new attempt (e.g. a schema repair). */
export type ModelTextCallback = (text: string, reset?: boolean, channel?: ModelTextChannel) => void;
export type ModelActivityCallback = () => void;

/** Worker-local lifecycle and stream activity for model batches; carries no model text. */
export interface ModelBatchProgress {
  total: number;
  completed: number;
  active: number;
}

export type ModelBatchProgressCallback = (progress: ModelBatchProgress) => void;

/** Worker-local, text-free model activity plus structured review artifacts. */
export interface ReviewerDraftFinding {
  path: string;
  line: number;
  severity: Severity;
  title: string;
  body: string;
  suggestion?: string;
}

export interface ReviewerProgress {
  totalFiles: number;
  /** Changed source paths submitted for review, capped before reaching the dashboard. */
  files: string[];
  activeFiles: string[];
  /** Exact count, independent of the bounded list of reviewed paths. */
  reviewedFileCount: number;
  reviewedFiles: string[];
  /** Parsed model proposals. They remain unverified until the final review is saved. */
  draftFindings: ReviewerDraftFinding[];
  /** Current changed-file patches only, bounded before leaving the review engine. */
  activeDiffs: Array<{ path: string; diff: string }>;
}

export type ReviewerProgressCallback = (progress: ReviewerProgress) => void;

export interface DurableReviewLimits {
  calls: number;
  elapsedMs: number;
  tokens: number;
  toolBytes: number;
}

export interface ReviewOptions {
  durable?: {
    storageRoot: string;
    scope: string;
    generation: number;
    limits?: Partial<DurableReviewLimits>;
  };
  repositoryPath: string;
  base: string;
  head: string;
  policyRef?: string;
  provider: Provider;
  indexPath?: string;
  relatedRepositories?: RelatedRepository[];
  knowledge?: Array<{ title: string; content: string }>;
  ciEvidence?: string;
  extras?: boolean;
  /** Dashboard review settings, lowest precedence first (organization, then repository); repository files override them. */
  settingsDefaults?: readonly ReviewSettings[];
  /** Stored custom rules that apply to one changed file, added after the repository's own rules. */
  customRules?: (path: string) => ReadonlyArray<{ id: string; body: string }>;
  /** Concurrent bounded model batches. Defaults to two independent review calls. */
  batchConcurrency?: number;
  /**
   * Most changed-line characters in one model call. Defaults to 8,000: a reasoning
   * model thinks disproportionately longer on larger inputs, so more batches in
   * parallel beat fewer large ones.
   */
  batchChars?: number;
  /** Review tier for this run; undefined runs as BASE. Settings from the tier resolver are passed here. */
  tier?: ReviewTier;
  /** Optional semantic search, fused with keyword search for review context. */
  semantic?: import("./context.ts").SemanticSearch;
  /** Receives raw incremental model text only when this review has one model batch. */
  onModelText?: ModelTextCallback;
  /** Receives provider stream activity without text for multi-batch reviews. */
  onModelActivity?: ModelActivityCallback;
  /** Receives local batch counters and stream activity without model text. */
  onModelBatchProgress?: ModelBatchProgressCallback;
  /** Receives file-level activity and parsed draft findings for the worker-local dashboard. */
  onReviewerProgress?: ReviewerProgressCallback;
  /** Reports how long the engine's own stages took, in milliseconds. */
  record?: (stage: ReviewStage, ms: number) => void;
  signal?: AbortSignal;
}

export class ReviewEngineError extends Error {
  readonly code: "git" | "provider_credentials" | "provider_unavailable" | "provider_response" | "provider_quota";
  /**
   * The provider's own words, or the field that failed validation. It is shown
   * to the operator (log and dashboard) and never leaves the worker for Convex.
   * It never contains a credential.
   */
  readonly detail?: string;

  constructor(code: ReviewEngineError["code"], detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
    this.name = "ReviewEngineError";
  }
}
