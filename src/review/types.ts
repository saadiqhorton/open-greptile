import type { ReviewDiff } from "./diff.ts";
import type { Severity } from "./severity.ts";
import type { SummarySettings } from "./summary.ts";

export type Provider =
  | { kind: "codex-agent" | "claude-code"; model?: string }
  | { kind: "ollama"; model: string; baseUrl?: string; apiKey?: string }
  | { kind: "openai" | "anthropic"; model: string; baseUrl?: string; apiKey?: string }
  /** Any server with OpenAI's Chat Completions API (LM Studio, llama.cpp, vLLM): its base URL ends in /v1, and the key is optional. */
  | { kind: "openai-compatible"; model: string; baseUrl: string; apiKey?: string; headers?: Record<string, string> };

export interface SourceLocation {
  path: string;
  line: number;
}

export interface Finding extends SourceLocation {
  severity: Severity;
  title: string;
  body: string;
  suggestion?: string;
  /** True only when `suggestion` is the exact replacement source, not prose. */
  suggestionIsReplacement?: boolean;
}

export interface InlineFinding extends Finding {
  side: "RIGHT" | "LEFT";
}

export interface ReviewResult {
  summary: string;
  verdict: "clean" | "findings" | "incomplete";
  confidence: number;
  findings: InlineFinding[];
  outsideDiff: Finding[];
  filesReviewed: number;
  diagram?: string;
  draftTests?: string;
  knowledgeOverview?: string;
  /** The summary configuration in effect for this review (P1-07, P1-09). */
  summarySettings?: SummarySettings;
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

export interface ReviewOptions {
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
  /** Optional semantic search, fused with keyword search for review context. */
  semantic?: import("./context.ts").SemanticSearch;
  /** Receives raw incremental model text from the active review request. */
  onModelText?: ModelTextCallback;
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
