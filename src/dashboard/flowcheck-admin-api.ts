import type { EnvironmentView } from "../worker/flowcheck-environment-routes";
import type { JourneyProposal } from "../flowcheck/journeys/store";
import type {
  EnvironmentConfig,
  Journey,
  JourneyDraft,
  JourneyResult,
  RunRule,
  RunSettings,
  RunSettingsOverrides,
} from "../flowcheck/types";

// Typed client for the Flowcheck admin routes. Each call resolves with the reply body and rejects with an
// ApiError. Server messages are passed through only when the server sent one; no raw response text is kept.

export class ApiError extends Error {
  readonly code: string;
  declare readonly field?: string;

  constructor(code: string, message: string, field?: string) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

export interface RunSettingsView {
  overrides: RunSettingsOverrides;
  effective: RunSettings;
  inheritedRules: RunRule[];
}

export interface AuthorPreference {
  login: string;
  value: "off";
}

export interface AuthorPreferencesView {
  preferences: AuthorPreference[];
}

export interface JourneysView {
  journeys: Journey[];
  proposals: JourneyProposal[];
}

export interface JourneyRunHistory {
  runId: string;
  prNumber: number;
  finishedAt: number;
  result: JourneyResult;
}

export interface JourneyHistoryView {
  runs: JourneyRunHistory[];
}

export interface JourneyView {
  journey: Journey;
}

export interface OkReply {
  ok: true;
}

export interface VariableInput {
  name: string;
  value: string;
  secret: boolean;
}

interface ErrorBody {
  error?: unknown;
  field?: unknown;
  message?: unknown;
}

interface RequestOptions {
  query?: Record<string, string>;
  body?: unknown;
}

async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const url = options.query ? `${path}?${new URLSearchParams(options.query).toString()}` : path;
  const headers: Record<string, string> = { Accept: "application/json" };
  const init: RequestInit = { method, credentials: "same-origin", headers };
  // Reads carry their arguments in the query string and are never parsed for a body. Every other method is
  // parsed as JSON before the route runs, including the query-only mutations whose handler ignores the body,
  // so the envelope the worker requires goes out even when there is nothing to send.
  if (method !== "GET" && method !== "HEAD") {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body === undefined ? {} : options.body);
  }

  let response: Response;
  try {
    response = await fetch(url, init);
  } catch {
    throw new ApiError("network", "The request could not be sent.");
  }
  if (!response.ok) throw await failure(response);

  try {
    return (await response.json()) as T;
  } catch {
    throw new ApiError("bad_response", "The server returned an unreadable response.");
  }
}

async function failure(response: Response): Promise<ApiError> {
  const body = ((await response.json().catch(() => null)) ?? {}) as ErrorBody;
  const code = typeof body.error === "string" ? body.error : `http_${response.status}`;
  const message = typeof body.message === "string" ? body.message : `Request failed (HTTP ${response.status}).`;
  const field = typeof body.field === "string" ? body.field : undefined;
  return new ApiError(code, message, field);
}

function environmentQuery(owner: string, repo: string): Record<string, string> {
  return { owner, repo };
}

function journeyPath(id: string, suffix = ""): string {
  return `/api/flowcheck/journeys/${encodeURIComponent(id)}${suffix}`;
}

export function getRunSettings(scope: string): Promise<RunSettingsView> {
  return request("GET", "/api/flowcheck/settings", { query: { scope } });
}

export function saveRunSettings(scope: string, overrides: RunSettingsOverrides): Promise<RunSettingsView> {
  return request("PUT", "/api/flowcheck/settings", { body: { scope, overrides } });
}

export function listAuthorPreferences(): Promise<AuthorPreferencesView> {
  return request("GET", "/api/flowcheck/author-preferences");
}

export function saveAuthorPreference(login: string, value: "default" | "off"): Promise<AuthorPreferencesView> {
  return request("PUT", "/api/flowcheck/author-preferences", { body: { login, value } });
}

export function getEnvironment(owner: string, repo: string): Promise<EnvironmentView> {
  return request("GET", "/api/flowcheck/environment", { query: environmentQuery(owner, repo) });
}

export function saveEnvironment(owner: string, repo: string, config: EnvironmentConfig): Promise<EnvironmentView> {
  return request("PUT", "/api/flowcheck/environment", { body: { owner, repo, config } });
}

export function deleteEnvironment(owner: string, repo: string): Promise<OkReply> {
  return request("DELETE", "/api/flowcheck/environment", { query: environmentQuery(owner, repo) });
}

export function saveVariable(owner: string, repo: string, variable: VariableInput): Promise<EnvironmentView> {
  const { name, value, secret } = variable;
  return request("PUT", "/api/flowcheck/environment/variable", { body: { owner, repo, name, value, secret } });
}

export function deleteVariable(owner: string, repo: string, name: string): Promise<EnvironmentView> {
  return request("DELETE", "/api/flowcheck/environment/variable", { query: { owner, repo, name } });
}

export function buildEnvironmentNow(owner: string, repo: string): Promise<EnvironmentView> {
  return request("POST", "/api/flowcheck/environment/build", { body: { owner, repo } });
}

export function setBlocker(
  owner: string,
  repo: string,
  id: string,
  status: "resolved" | "skipped",
): Promise<EnvironmentView> {
  return request("POST", "/api/flowcheck/environment/blocker", { body: { owner, repo, id, status } });
}

export function simulate(owner: string, repo: string, pullRequests: number[]): Promise<EnvironmentView> {
  return request("POST", "/api/flowcheck/environment/simulate", { body: { owner, repo, pullRequests } });
}

export function listJourneys(owner: string, repo: string): Promise<JourneysView> {
  return request("GET", "/api/flowcheck/journeys", { query: environmentQuery(owner, repo) });
}

export function createJourney(owner: string, repo: string, draft: JourneyDraft): Promise<JourneyView> {
  return request("POST", "/api/flowcheck/journeys", { body: { owner, repo, draft } });
}

export function updateJourney(id: string, draft: JourneyDraft, expectedUpdatedAt: number): Promise<JourneyView> {
  return request("PUT", journeyPath(id), { body: { draft, expectedUpdatedAt } });
}

export function deleteJourney(id: string): Promise<OkReply> {
  return request("DELETE", journeyPath(id));
}

export function journeyHistory(id: string): Promise<JourneyHistoryView> {
  return request("GET", journeyPath(id, "/history"));
}

export function approveProposal(id: string): Promise<JourneyView> {
  return request("POST", `/api/flowcheck/proposals/${encodeURIComponent(id)}/approve`);
}

export function dismissProposal(owner: string, repo: string, id: string): Promise<OkReply> {
  return request("POST", `/api/flowcheck/proposals/${encodeURIComponent(id)}/dismiss`, { query: environmentQuery(owner, repo) });
}
