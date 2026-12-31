import type { PullRequestComment, ReviewProgress, ReviewStageName } from "../worker/types";
import type { ReviewSettings } from "../review/policy";
import type { ApiKeyRecord, ApiKeyRole } from "../worker/api-v1/keys";

export interface LiveModelSnapshot {
  stage: ReviewStageName;
  phase: "waiting" | "content" | "repairing";
  content: string;
  updatedAt: number;
  startedAt: number;
  stageStartedAt: number;
  lastActivityAt: number;
  attempt?: number;
  repairAttempt: number;
  active: boolean;
  truncated: boolean;
  /** Legacy internal batch counters. The Live dashboard does not display them. */
  modelProgress?: { total: number; completed: number; active: number };
  /** Worker-local file coverage and structured draft output for the active review. */
  reviewerProgress?: {
    totalFiles: number;
    files: string[];
    activeFiles: string[];
    reviewedFileCount: number;
    reviewedFiles: string[];
    draftFindings: Array<{
      path: string;
      line: number;
      severity: string;
      title: string;
      body: string;
      suggestion?: string;
    }>;
    activeDiffs: Array<{ path: string; diff: string }>;
  };
}

export interface Job {
  id: string;
  owner: string;
  repo: string;
  number: number;
  head: string;
  status: string;
  pullState?: "open" | "closed" | "merged";
  mergedAt?: string | null;
  attempts?: number;
  createdAt: number;
  updatedAt?: number;
  progress?: ReviewProgress;
  /**
   * Convex still lists the job as running, but this worker is not reviewing it: the
   * lease belongs to a worker that stopped, and the job waits to be claimed again.
   */
  idle?: boolean;
  findingCount?: number;
  reviewId?: number;
  durablePreview?: boolean;
  errorCode?: string;
  title?: string;
  author?: string;
  changedFiles?: number;
  baseBranch?: string;
  /** True when the review was opened from a draft pull request. */
  draft?: boolean;
  /** The filter that skipped this pull request, from the worker. */
  filterReason?: string;
  /** Why the job failed, in the worker's words: the stage and the API message. */
  failureReason?: string;
  /** Latest Flowcheck outcome copied onto the review job for compact inbox/overview display. */
  flowcheckStatus?: "passed" | "failed" | "error" | "skipped";
  flowcheckFlowCount?: number;
  flowcheckPassedCount?: number;
}

export type PublicationMode = "preview" | "automatic";

export interface Worker {
  mode: PublicationMode;
  provider: string;
  active: boolean;
  configured: boolean;
  coordinatorUnavailable?: boolean;
  demo?: boolean;
  /** The signed-in username, present only when the worker requires sign-in. */
  signedIn?: string;
}

export interface History {
  jobs: Job[];
  /** True when the worker holds more jobs than the requested `limit`. */
  hasMore?: boolean;
  worker: Worker;
}

export interface Finding {
  path: string;
  line: number;
  severity: string;
  title: string;
  detail: string;
  suggestion?: string;
  /** Which side of the diff the finding cites. Absent on outside-diff findings. */
  side?: "RIGHT" | "LEFT" | "OUTSIDE";
}

/** How a finding the bot posted on an earlier revision ended up, as the worker reconciled it. */
export type FindingState = "open" | "addressed" | "dismissed" | "outdated";

/** One reconciled finding, as `GET /api/memory` reports it, newest first. */
export interface MemoryFinding {
  url: string;
  path: string;
  title: string;
  state: FindingState;
  observedAt: number;
  severity?: string;
  category?: string;
}

/** One statement learned from reactions and finding history, as `GET /api/memory` reports it. */
export interface LearnedPreference {
  key: string;
  statement: string;
  evidence: number;
  updatedAt: number;
}

export interface ReviewDiffFile {
  path: string;
  /** Only set when the file was renamed or copied. */
  basePath?: string;
  /** Single-letter git status: A, M, D, R or C. */
  status: string;
  additions: number;
  deletions: number;
  /** The unified patch, with hunk headers, as the worker persisted it. */
  patch: string;
}

/** The reviewed diff, served by `GET /api/reviews/:id/files` from the worker. */
export interface ReviewDiff {
  files: ReviewDiffFile[];
  skipped: number;
}

export interface ReviewLink {
  path: string;
  title: string;
  url: string;
}

export interface CheckEvidence {
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
}


export interface Review {
  summary: string;
  findings: Finding[];
  outsideDiff?: Finding[];
  /**
   * How earlier revisions' findings ended up, keyed by `${path}:${title}` lowercased. The worker fills it when it
   * reconciles the bot's posted comments against the current revision; absent when nothing was reconciled.
   */
  findingStates?: Record<string, FindingState>;
  verdict?: string;
  confidence?: number;
  filesReviewed?: number;
  durablePreview?: boolean;
  unresolved?: ReviewLink[];
  checks?: CheckEvidence[];
  diagram?: string;
  draftTests?: string;
}

/** One row of the rule tester: would this finding be posted, and why not (P2-06). */
export interface PolicySample {
  severity: string;
  category: string;
  nitpick: boolean;
  posted: boolean;
  reason?: string;
  comment?: string;
}

export interface PolicyPreview {
  files: string[];
  rules: Array<{ path: string; content: string; appliesTo: string[] }>;
  minimumSeverity: Record<string, string>;
  commentTypes: string[];
  nitpickLimit: number | "unlimited";
  samples: PolicySample[];
}

export interface Provider {
  id: string;
  label: string;
  available: boolean;
}

export interface RepositorySettings {
  owner: string;
  repo: string;
  provider?: string;
  mode?: PublicationMode;
  review?: ReviewSettings;
}

export interface Settings {
  providers: Provider[];
  repositories: RepositorySettings[];
  organizationReview?: ReviewSettings;
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    if (response.status === 401 && body.error === "unauthenticated") {
      // The session expired or was signed out elsewhere: go back through sign-in to this same view.
      window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
      throw new Error("Your session ended. Sign in again to continue.");
    }
    const messages: Record<string, string> = {
      review_not_found: "This review is unavailable on this worker.",
      job_not_found: "This review job is no longer available.",
      job_changed: "The pull request review changed. Refresh and try again.",
      provider_unavailable: "The selected provider is unavailable on this worker.",
      chat_unavailable: "The PR chat could not reach the review provider. Check provider credentials and retry.",
      tour_unavailable: "The code tour could not be generated. Check provider credentials and retry.",
      stale_revision: "This pull request has new commits. Rerun the review before using its chat or tour.",
      dashboard_auth_not_configured: "Sign-in is not configured on this worker, so the dashboard is closed.",
      preview_unavailable:"The rule tester could not read this repository's configuration. Check that the worker can reach GitHub for it, then retry.",
    };
    throw new Error(messages[body.error ?? ""] ?? `The worker returned HTTP ${response.status}.`);
  }

  // A 204 No Content reply (a revoked key) has no body to read.
  if (response.status === 204) return undefined as T;

  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new Error("The dashboard could not read the worker response.");
  }

  return response.json() as Promise<T>;
}

export function update<T>(path: string, body: object, method = "POST"): Promise<T> {
  return request<T>(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** A key's lifetime in days; `null` never expires. */
export type ApiKeyExpiry = 30 | 90 | 365 | null;

/** The `POST /api/api-keys` reply: the key record and its secret, which the worker returns only once. */
export interface CreatedApiKey {
  key: ApiKeyRecord;
  secret: string;
}

export async function listApiKeys(): Promise<ApiKeyRecord[]> {
  return (await request<{ keys: ApiKeyRecord[] }>("/api/api-keys")).keys;
}

export function createApiKey(name: string, expiresInDays: ApiKeyExpiry, role: ApiKeyRole): Promise<CreatedApiKey> {
  return update<CreatedApiKey>("/api/api-keys", { name, expiresInDays, role });
}

export function revokeApiKey(id: string): Promise<void> {
  return request<void>(`/api/api-keys/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function githubUrl(job: Job, view?: "files"): string {
  const base = `https://github.com/${encodeURIComponent(job.owner)}/${encodeURIComponent(job.repo)}/pull/${job.number}`;
  if (view === "files") return `${base}/files`;
  return job.reviewId ? `${base}#pullrequestreview-${job.reviewId}` : base;
}

export function safeGithubUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value);
    if (parsed.origin === "https://github.com" && !parsed.username && !parsed.password) {
      return parsed.href;
    }
  } catch {
    return undefined;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The request failed.";
}

/** A Setup page value: where it came from (`env` means .env overrides the page). Secrets carry only `set`. */
export interface SetupField {
  source: "env" | "setup" | null;
  value?: string | null;
  set?: boolean;
}

export interface SetupStatus {
  demo: boolean;
  settingsError: string | null;
  prefill: { ollamaUrl: string; ollamaModel: string; webhookUrl: string };
  /** Variable names (never values) that .env sets for each step; those fields are locked. */
  envOverrides: { model: string[]; github: string[]; convex: string[] };
  model: {
    provider: { value: string | null; source: "env" | "setup" | null };
    effectiveModel: string | null;
    ollamaUrl: SetupField; ollamaModel: SetupField;
    openaiModel: SetupField; openaiKey: SetupField;
    anthropicModel: SetupField; anthropicKey: SetupField;
    compatibleUrl: SetupField; compatibleModel: SetupField; compatibleKey: SetupField;
    opencodeKey: SetupField; opencodeModel: SetupField; opencodePlan: SetupField;
    opencodeGoKey: SetupField; opencodeGoModel: SetupField;
    opencodeBaseUrls: { paygo: string; go: string };
  };
  github: {
    appId: SetupField; slug: SetupField; appUrl: SetupField; owner: SetupField; installationId: SetupField; botLogin: SetupField;
    webhookSecret: SetupField; privateKey: SetupField;
    permissions: Record<string, string>; events: string[];
  };
  workerToken: SetupField;
  convex: { siteUrl: SetupField; deploymentUrl: SetupField; deployKey: SetupField };
}

/** What the GitHub App's installation can reach, as the worker fetched it (never with a token in it). */
export interface RepositoryAccess {
  account: string;
  accountType: "User" | "Organization";
  selection: "all" | "selected";
  total: number;
  repositories: Array<{ id: number; fullName: string; private: boolean; url: string }>;
  manageUrl: string;
}

/** One entry of a provider's model list, as the worker fetched it. */
export interface ModelOption {
  id: string;
  detail?: string;
}

export interface SetupCheck {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
  step: string;
}

/** Setup routes answer errors with a plain-language `message`; the generic request() would hide it. */
export async function setupRequest<T>(path: string, body?: object, method = "POST"): Promise<T> {
  const response = await fetch(path, body === undefined && method === "GET" ? undefined : {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = await response.json().catch(() => ({})) as { message?: string; error?: string };
  if (response.status === 401 && data.error === "unauthenticated") {
    window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
    throw new Error("Your session ended. Sign in again to continue.");
  }
  if (!response.ok) throw new Error(data.message ?? `The worker returned HTTP ${response.status}.`);
  return data as T;
}
