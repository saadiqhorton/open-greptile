// Shared contracts for Flowcheck. Every Flowcheck module imports its shapes from here.
// Keep this file types-only: no runtime imports, no zod, no node built-ins.
// Change a shape here first, then update the modules that use it.

// ---------------------------------------------------------------------------
// Repository config: .greptile/flowcheck.json (read from the BASE commit of a PR,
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
 * the same field in .greptile/flowcheck.json; the rest come from that file when it exists.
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
// Flows: .greptile/flows/<id>.json. A flow is one user journey.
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
  trigger: 'pull_request' | 'manual';
}

export interface Artifact {
  name: string;
  bytes: number;
  contentType: string;
}
