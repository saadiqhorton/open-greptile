import type { ZodType } from 'zod';

// Shared contracts for Flowcheck. Every Flowcheck module imports its shapes from here.
// Keep this file types-only: no runtime imports, no zod, no node built-ins.
// Change a shape here first, then update the modules that use it.

// ---------------------------------------------------------------------------
// Repository config: .opengreptile/flowcheck.json (read from the BASE commit of a PR,
// so a PR cannot change its own sandbox setup or limits).
// ---------------------------------------------------------------------------

export type NetworkMode = 'none' | 'allowlist' | 'open';

export interface FlowcheckSetup {
  /** Shell command run once in the workspace before the app starts (e.g. "npm ci"). Optional. */
  install?: string;
  /** Shell command that starts the app in the background (e.g. "npm run dev"). Required. */
  start: string;
  /** URL that must answer (any status < 500) before flows run, e.g. "http://localhost:3000". */
  readyUrl: string;
  /** Seconds to wait for readyUrl. Default 120, max 600. */
  readyTimeoutSeconds: number;
}

export interface FlowcheckConfig {
  /** true by default. false means Flowcheck does nothing for this repository. */
  enabled: boolean;
  setup: FlowcheckSetup;
  /** Shell command run after the app is ready (e.g. "npm run db:seed"). Optional. */
  seed?: string;
  /** Extra environment variables given to the sandbox. Keys match /^[A-Z_][A-Z0-9_]{0,63}$/. Max 50 entries. */
  env: Record<string, string>;
  /** none: no network. allowlist: only allowedDomains via the worker proxy. open: unrestricted. Default none. */
  network: NetworkMode;
  /** Hostnames allowed in allowlist mode, e.g. "api.stripe.com". Max 100. */
  allowedDomains: string[];
  /** Hard limit for one whole Flowcheck run, in seconds. Default 900, max 3600. */
  timeoutSeconds: number;
  /** Max flows executed per PR. Default 10, max 25. */
  maxFlows: number;
  /** Flows run in parallel inside one sandbox. Default 3, max 8. */
  maxParallel: number;
  /** Attempts per flow (a failed flow is retried until attempts run out). Default 2, max 3. */
  maxAttempts: number;
  /** Tailscale for private services. Names an env var on the WORKER that holds a single-use auth key. Optional. */
  tailnet?: { authKeyEnv: string };
}

/**
 * Flowcheck settings made on the dashboard for one repository. Each field that is set wins over
 * the same field in .opengreptile/flowcheck.json; the rest come from that file when it exists.
 */
export interface FlowcheckOverrides {
  enabled?: boolean;
  install?: string;
  start?: string;
  readyUrl?: string;
  network?: NetworkMode;
  allowedDomains?: string[];
}

// ---------------------------------------------------------------------------
// Flows: .opengreptile/flows/<id>.json. A flow is one user journey.
// ---------------------------------------------------------------------------

export type FlowStep =
  | { kind: 'goto'; path: string }
  | { kind: 'click'; role?: string; name?: string; text?: string; selector?: string }
  | { kind: 'fill'; label?: string; selector?: string; value: string }
  | { kind: 'expect_text'; text: string }
  | { kind: 'expect_url'; pattern: string }
  | { kind: 'wait_ms'; ms: number }
  | { kind: 'screenshot'; name: string }
  | { kind: 'caption'; text: string }
  | { kind: 'desktop_click'; x: number; y: number }
  | { kind: 'desktop_type'; text: string }
  | { kind: 'desktop_key'; keys: string };

export interface Flow {
  /** Lowercase slug: /^[a-z0-9][a-z0-9-]{0,62}$/. Unique within the repository. */
  id: string;
  title: string;
  /** Who runs it, e.g. "Workspace owner, Free tier". Label only; seeding makes the account exist. */
  persona: string;
  /** browser (Playwright, default) or desktop (Xvfb + xdotool). */
  mode: 'browser' | 'desktop';
  /** Facts that must hold before the first step, e.g. "Seed creates an owner on the Free tier". */
  preconditions: string[];
  /** Glob patterns of source paths this journey depends on, e.g. "src/billing/**". Max 50. */
  surfaces: string[];
  /** 1 to 60 steps. */
  steps: FlowStep[];
}

/** A flow discovered from the code. It is not run until a person approves it (see FlowApproval). */
export interface DraftFlow extends Flow {
  draft: true;
  /** Where the draft came from, e.g. "app/settings/page.tsx". */
  source: string;
}

export interface FlowApproval {
  owner: string;
  repo: string;
  flowId: string;
  /** sha256 of the canonical JSON of the approved flow. An edited flow needs a new approval. */
  contentHash: string;
  approvedBy: string;
  approvedAt: number;
}

// ---------------------------------------------------------------------------
// Code graph (tree-sitter, TypeScript and JavaScript only in v1).
// ---------------------------------------------------------------------------

/** A file handed to the graph builder. `path` is repo-relative with forward slashes. */
export interface FileInput {
  path: string;
  text: string;
}

export interface ImportRef {
  /** The module specifier as written, e.g. "./billing" or "react". */
  from: string;
  /** Imported names. A default or namespace import is listed as "default" or "*". */
  names: string[];
  /** 1-based line of the import statement. */
  line: number;
}

export interface SymbolDef {
  name: string;
  kind: 'function' | 'class' | 'variable' | 'component' | 'route';
  startLine: number;
  endLine: number;
}

export interface FileGraph {
  path: string;
  imports: ImportRef[];
  /** Names this file exports (for `export default`, use "default"). */
  exports: string[];
  symbols: SymbolDef[];
  /** Identifiers called as functions, e.g. "chargeCard". Deduplicated. */
  calls: string[];
  /** Component names rendered as JSX elements, e.g. "PlanSelector". Deduplicated. */
  renders: string[];
  /** Route paths this file declares, e.g. "/settings/billing". Empty for most files. */
  routes: string[];
}

export type GraphEdgeKind = 'import' | 'call' | 'render';

export interface GraphEdge {
  /** Repo-relative path of the file that depends on `to`. */
  from: string;
  /** Repo-relative path of the file being depended on. */
  to: string;
  kind: GraphEdgeKind;
}

export interface RepoGraph {
  files: Map<string, FileGraph>;
  /** Only edges between files in the graph. External packages do not appear. */
  edges: GraphEdge[];
}

/** Lines changed in one file, from the PR diff (right side, 1-based). */
export interface ChangedLines {
  path: string;
  lines: number[];
}

export interface BlastRadius {
  /** Files that contain a changed line. */
  changedFiles: string[];
  /** Changed files plus everything that depends on them, transitively, up to the depth limit. */
  affectedFiles: string[];
  /** Route paths declared in affected files, e.g. "/settings/billing". Used to match flows. */
  affectedRoutes: string[];
  /** Symbol names defined in changed files, e.g. "PlanSelector". */
  changedSymbols: string[];
}

// ---------------------------------------------------------------------------
// Matching and selection.
// ---------------------------------------------------------------------------

export interface FlowMatch {
  flow: Flow;
  /** Higher is more relevant. Only flows with score > 0 are returned. */
  score: number;
  /** Short human-readable reasons, e.g. "surface src/billing/** matched src/billing/plan.tsx". */
  reasons: string[];
}

// ---------------------------------------------------------------------------
// Sandbox plan and results (written by the host, read and written by
// docker/flowcheck/run-flow.mjs inside the container). Paths inside the container:
// /work = the PR checkout, /evidence = a host directory mounted read-write,
// /flowcheck/plan.json = the plan.
// ---------------------------------------------------------------------------

export interface SandboxPlan {
  setup: FlowcheckSetup;
  seed?: string;
  /** Base URL the browser flows use. Default is the origin of setup.readyUrl. */
  appUrl: string;
  flows: Flow[];
  maxParallel: number;
  maxAttempts: number;
}

export type FlowStatus = 'passed' | 'failed' | 'error' | 'skipped';

export interface FlowAttempt {
  attempt: number;
  status: FlowStatus;
  /** The step index (0-based) that failed, when there is one. */
  failedStep?: number;
  /** Short error message, already truncated to 500 characters. */
  message?: string;
  /** Artifact names written under /evidence for this attempt, e.g. "billing-upgrade-1-screen.png". */
  artifacts: string[];
}

export interface FlowResult {
  flowId: string;
  title: string;
  status: FlowStatus;
  attempts: FlowAttempt[];
  durationMs: number;
}

export interface SandboxResults {
  /** 'error' when setup or readiness failed before any flow ran. */
  setup: { status: 'passed' | 'error'; message?: string };
  flows: FlowResult[];
}

// ---------------------------------------------------------------------------
// Run records (host side).
// ---------------------------------------------------------------------------

export type RunStatus = 'running' | 'passed' | 'failed' | 'error' | 'skipped';

export interface FlowcheckRun {
  id: string;
  owner: string;
  repo: string;
  number: number;
  head: string;
  status: RunStatus;
  /** Set when status is 'skipped' or 'error' (e.g. 'no_config', 'disabled', 'no_flows', 'setup_failed'). */
  reason?: string;
  flowCount: number;
  passedCount: number;
  failedCount: number;
  startedAt: number;
  finishedAt?: number;
  results?: SandboxResults;
  /** Set on a run that was started by someone pressing "Run Flowcheck" in the dashboard. */
  trigger: 'pull_request' | 'manual' | 'comment' | 'simulation';
  /** Set when the run used the app through journeys. */
  report?: JourneyReport;
  /** Transient observer update while running; never stored as a terminal result. */
  progress?: { done: number; total: number; current?: string };
  /**
   * Set on a simulation run: the environment simulation hash (see
   * EnvironmentStore.simulationHash) it was reserved against. Runs without it are not counted
   * against a simulation quota.
   */
  simulationConfigHash?: string;
}

export interface Artifact {
  name: string;
  bytes: number;
  contentType: string;
}

// ---------------------------------------------------------------------------
// Run settings: when Flowcheck runs. Stored per scope: the organization default ('*') and each
// repository. A field a repository leaves unset is inherited from the organization.
// ---------------------------------------------------------------------------

export type RunEvent = 'opened' | 'synchronize' | 'reopened' | 'ready_for_review';

/** All conditions that are set must match. An empty rule matches nothing. */
export interface RunRule {
  id: string;
  name: string;
  /** Glob patterns on the base branch name. */
  branches: string[];
  /** At least one of these labels is on the pull request. */
  labels: string[];
  /** GitHub logins, compared without case. */
  authors: string[];
  /** Glob patterns; at least one changed file matches. */
  paths: string[];
}

export interface RunSettings {
  enabled: boolean;
  when: 'always' | 'sometimes';
  /** Used when `when` is 'sometimes'. A repository's own rules are added to the inherited ones. */
  rules: RunRule[];
  /** Pull request events that start a run on their own. */
  events: RunEvent[];
  /** Include Flowcheck results in the auto-approve decision. */
  autoApprove: boolean;
  /** Show progress in the pull request comment while a run is going. */
  liveProgress: boolean;
  /** 'approve': flows the model proposes wait for a person. 'run': they run at once. */
  generatedFlows: 'approve' | 'run';
}

export type RunSettingsOverrides = Partial<RunSettings>;

// ---------------------------------------------------------------------------
// Environments: how to build and start one repository's app.
// ---------------------------------------------------------------------------

export interface NetworkPolicy {
  /** false blocks all outbound traffic. */
  internet: boolean;
  /** all: any domain. trusted: the fixed package registries. custom: `custom` plus registry.npmjs.org. */
  domains: 'all' | 'trusted' | 'custom';
  /** 1 to 100 hostnames when domains is 'custom'. "*.example.com" matches subdomains only. */
  custom: string[];
}

export interface EnvironmentConfig {
  /** Runs from the repository root when the environment builds. Up to 100,000 characters. */
  setupScript: string;
  /** Notes for the testing model: how to start the app, which port, how to sign in. Up to 32,000 characters. */
  setupInstructions: string;
  buildNetwork: NetworkPolicy;
  reviewNetwork: NetworkPolicy;
}

/** Given to the setup script only, never while flows run. A secret's value is never returned to a browser. */
export interface EnvironmentVariable {
  name: string;
  secret: boolean;
  /** Present only when `secret` is false. */
  value?: string;
}

export type BuildStatus = 'building' | 'succeeded' | 'failed' | 'cancelled';

export interface EnvironmentBuild {
  id: string;
  owner: string;
  repo: string;
  /** Hash of the setup script, variables and build network. A build matches the saved settings when this does. */
  configHash: string;
  commit: string;
  status: BuildStatus;
  /** The saved snapshot, when the build succeeded. */
  image?: string;
  /** Last part of the output, with variable values removed. */
  log: string;
  startedAt: number;
  finishedAt?: number;
}

export type BlockerKind = 'missing_variable' | 'service_not_started' | 'login' | 'network' | 'setup' | 'other';

export interface FlowBlocker {
  kind: BlockerKind;
  message: string;
}

/** A blocker kept on the environment until someone resolves or skips it. */
export interface EnvironmentBlocker extends FlowBlocker {
  id: string;
  runId: string;
  status: 'open' | 'resolved' | 'skipped';
  firstSeenAt: number;
  lastSeenAt: number;
  count: number;
}

// ---------------------------------------------------------------------------
// Journeys: plain-language flows a model carries out in the sandbox.
// ---------------------------------------------------------------------------

export interface JourneyStep {
  action: string;
  /** What must be true afterwards. One line each. */
  checks: string[];
}

export interface JourneyDraft {
  /** Up to 120 characters. */
  title: string;
  description: string;
  goal: string;
  startingPoint?: string;
  /** Optional group name shown as a folder in the dashboard tree. Trimmed, up to 60 characters, no control characters. Empty or missing means ungrouped. */
  folder?: string;
  /** 1 to 100 steps. */
  steps: JourneyStep[];
}

export interface Journey extends JourneyDraft {
  id: string;
  owner: string;
  repo: string;
  /** custom: written by a person. generated: proposed by the model for a pull request. */
  origin: 'custom' | 'generated';
  author: string;
  createdAt: number;
  updatedAt: number;
}

export type FindingSeverity = 'P0' | 'P1' | 'P2';
export type CheckStatus = 'passed' | 'failed' | 'blocked' | 'not_attempted';

export interface CheckOutcome {
  text: string;
  status: CheckStatus;
  /** What the model saw. */
  observed?: string;
  /** Set when the check failed. */
  severity?: FindingSeverity;
  /** Set when the check was blocked. */
  reason?: string;
  /** Milliseconds from the start of the recording. */
  atMs?: number;
}

export interface StepOutcome {
  action: string;
  /** Milliseconds from the start of the recording. Marks a chapter. */
  startMs?: number;
  checks: CheckOutcome[];
}

export interface JourneyResult {
  journeyId: string;
  title: string;
  origin: Journey['origin'];
  /** passed: every check passed. failed: at least one failed. incomplete: none failed, some did not finish. */
  status: 'passed' | 'failed' | 'incomplete';
  steps: StepOutcome[];
  /** Why a journey's starting point could not be reached, or which check looks wrong. */
  problem?: string;
  /** Evidence artifact name of the recording. */
  video?: string;
  captions: Array<{ atMs: number; text: string }>;
  durationMs: number;
}

export interface FlowFinding {
  journeyId: string;
  /** 0-based positions in the journey. */
  step: number;
  check: number;
  severity: FindingSeverity;
  title: string;
  detail: string;
  /** Set only when the finding maps to an added or changed line in the diff. */
  path?: string;
  line?: number;
}

export interface JourneyReport {
  journeys: JourneyResult[];
  findings: FlowFinding[];
  blockers: FlowBlocker[];
  /** 1 when the first attempt was enough. */
  attempts: number;
  retryReason?: string;
}

// ---------------------------------------------------------------------------
// Driver: the worker sends one JSON object per line to docker/flowcheck/driver.mjs on stdin and
// reads one reply per line from stdout. The model runs on the worker, so no model key enters the
// sandbox. `ref` values come from the latest snapshot.
// ---------------------------------------------------------------------------

export type DriverCommand =
  | { op: 'shell'; command: string; background?: boolean; timeoutMs?: number }
  | { op: 'wait_url'; url: string; timeoutMs: number }
  | { op: 'open'; journeyId: string }
  | { op: 'goto'; url: string }
  | { op: 'snapshot' }
  | { op: 'click'; ref: string }
  | { op: 'fill'; ref: string; value: string }
  | { op: 'select'; ref: string; value: string }
  | { op: 'press'; key: string }
  | { op: 'scroll'; direction: 'up' | 'down' }
  | { op: 'wait'; ms: number }
  | { op: 'caption'; text: string }
  | { op: 'screenshot'; name: string }
  | { op: 'close' };

export interface PageSnapshot {
  url: string;
  title: string;
  /** Visible text and controls, one per line, controls marked [ref=e12]. At most 20,000 characters. */
  text: string;
  /** Milliseconds from the start of the recording. */
  atMs: number;
}

export type DriverReply =
  | { id: number; ok: true; atMs?: number; snapshot?: PageSnapshot; output?: string; exitCode?: number | null; artifact?: string }
  | { id: number; ok: false; error: string };

/** Host-side handle on one running sandbox. */
export interface FlowDriver {
  /** Rejects only when the sandbox is gone. A failed action resolves with ok: false. */
  send(command: DriverCommand, signal?: AbortSignal): Promise<DriverReply>;
  stop(): Promise<void>;
}

/** One structured model call. `schema` is a zod schema; the result is already validated. */
export type AskModel = <T>(request: {
  name: string;
  instructions: string;
  input: string;
  schema: ZodType<T>;
  signal?: AbortSignal;
}) => Promise<T>;
