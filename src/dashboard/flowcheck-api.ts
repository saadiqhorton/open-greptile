import type { SandboxStatus } from "../flowcheck/sandbox/image";
import type { Artifact, Flow, FlowcheckRun } from "../flowcheck/types";

export type { SandboxStatus };

// Fetch helpers for the Flowcheck panel. Errors carry only a short message with the HTTP status,
// never the response body, so nothing from the server is shown raw.

export interface FlowcheckRunDetail {
  run: FlowcheckRun;
  artifacts: Artifact[];
}

// A flow found on a pull request that nobody has approved yet. Approve it with
// approveFlowcheckFlow(owner, repo, flowId, contentHash).
export interface FlowcheckCandidate {
  flowId: string;
  title: string;
  contentHash: string;
  prNumber: number;
  head: string;
  seenAt: number;
  flow: Flow;
}

async function send(path: string, init: RequestInit = {}): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, { credentials: "same-origin", ...init });
  } catch {
    throw new Error("Flowcheck request could not be sent.");
  }
  if (!response.ok) throw new Error(`Flowcheck request failed (HTTP ${response.status}).`);
  return response;
}

async function readJson<T>(response: Response): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch {
    throw new Error("Flowcheck returned an unreadable response.");
  }
}

function postJson(path: string, body: unknown): Promise<Response> {
  return send(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
}

export async function listFlowcheckRuns(owner: string, repo: string, number?: number): Promise<FlowcheckRun[]> {
  const query = new URLSearchParams({ owner, repo });
  if (number !== undefined) query.set("number", String(number));
  const response = await send(`/api/flowcheck/runs?${query.toString()}`, { headers: { Accept: "application/json" } });
  const body = await readJson<{ runs?: FlowcheckRun[] }>(response);
  return body.runs ?? [];
}

export async function listFlowcheckCandidates(owner: string, repo: string): Promise<FlowcheckCandidate[]> {
  const query = new URLSearchParams({ owner, repo });
  const response = await send(`/api/flowcheck/candidates?${query.toString()}`, { headers: { Accept: "application/json" } });
  const body = await readJson<{ candidates?: FlowcheckCandidate[] }>(response);
  return body.candidates ?? [];
}

export async function getFlowcheckRun(id: string): Promise<FlowcheckRunDetail> {
  const response = await send(`/api/flowcheck/runs/${encodeURIComponent(id)}`, { headers: { Accept: "application/json" } });
  return readJson<FlowcheckRunDetail>(response);
}

export async function approveFlowcheckFlow(owner: string, repo: string, flowId: string, contentHash: string): Promise<void> {
  await postJson("/api/flowcheck/flows/approve", { owner, repo, flowId, contentHash });
}

export async function revokeFlowcheckFlow(owner: string, repo: string, flowId: string): Promise<void> {
  await postJson("/api/flowcheck/flows/revoke", { owner, repo, flowId });
}

export async function startFlowcheckRun(owner: string, repo: string, number: number, head: string): Promise<{ runId: string }> {
  const response = await postJson("/api/flowcheck/runs", { owner, repo, number, head });
  return readJson<{ runId: string }>(response);
}

/**
 * Runs saved flows on the repository's default branch, with no pull request. Without flowIds every
 * saved flow runs. Fails with an error whose message names the reason when nothing can start.
 */
export async function startOnDemandRun(owner: string, repo: string, flowIds?: string[]): Promise<{ runId: string }> {
  let response: Response;
  try {
    response = await fetch("/api/flowcheck/runs/on-demand", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ owner, repo, ...(flowIds === undefined ? {} : { flowIds }) }),
    });
  } catch {
    throw new Error("Flowcheck request could not be sent.");
  }
  if (response.status === 409) {
    const body = await readJson<{ error?: string }>(response);
    throw new Error(
      body.error === "build_needed"
        ? "Build the environment before running flows."
        : body.error === "run_in_progress"
          ? "A run is already in progress for this repository."
          : "Save at least one flow before running.",
    );
  }
  if (!response.ok) throw new Error(`Flowcheck request failed (HTTP ${response.status}).`);
  return readJson<{ runId: string }>(response);
}

export async function getSandboxStatus(signal?: AbortSignal): Promise<SandboxStatus> {
  const response = await send("/api/flowcheck/sandbox", { headers: { Accept: "application/json" }, signal });
  return readJson<SandboxStatus>(response);
}

export async function buildSandboxImage(): Promise<void> {
  await postJson("/api/flowcheck/sandbox/build", {});
}

export function artifactUrl(runId: string, name: string): string {
  return `/api/flowcheck/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(name)}`;
}
