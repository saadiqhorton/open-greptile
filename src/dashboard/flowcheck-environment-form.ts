import type { BuildStatus, EnvironmentBuild, FlowcheckRun, NetworkPolicy } from "../flowcheck/types";

export const SETUP_SCRIPT_LIMIT = 100_000;
export const SETUP_INSTRUCTIONS_LIMIT = 32_000;
export const MAX_CUSTOM_DOMAINS = 100;
const VARIABLE_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

export function customDomains(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((domain) => domain.toLowerCase()).filter(Boolean))];
}

/** Why this policy cannot be saved yet, if it cannot. */
export function networkProblem(policy: NetworkPolicy): string | undefined {
  if (policy.custom.length > MAX_CUSTOM_DOMAINS) return `Use at most ${MAX_CUSTOM_DOMAINS} domains.`;
  if (policy.internet && policy.domains === "custom" && policy.custom.length === 0) return "Add at least one domain to save.";
}

export function variableProblem(name: string, existing: string[], replacing: boolean): string | undefined {
  if (!VARIABLE_NAME.test(name)) return "Use up to 64 capital letters, digits and underscores, not starting with a digit.";
  if (!replacing && existing.includes(name)) return "This variable already exists. Use Replace on it.";
}

export function parsePullRequests(text: string, remaining: number): { numbers: number[] } | { error: string } {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0) return { error: "Enter at least one pull request number." };
  const numbers = new Set<number>();
  for (const part of parts) {
    const value = Number(part.replace(/^#/, ""));
    if (!/^#?\d+$/.test(part) || !Number.isSafeInteger(value) || value < 1) {
      return { error: "Pull request numbers are whole numbers, such as 12 or #12." };
    }
    numbers.add(value);
  }
  if (numbers.size > remaining) {
    return { error: `Enter at most ${remaining} pull request ${remaining === 1 ? "number" : "numbers"}.` };
  }
  return { numbers: [...numbers] };
}

export function simulationUnavailable(view: {
  needsBuild: boolean;
  builds: Array<{ status: BuildStatus }>;
  simulations: { used: number; limit: number };
}): string | undefined {
  const { used, limit } = view.simulations;
  if (view.needsBuild) {
    return view.builds.some((build) => build.status === "building")
      ? "A build is running. Simulation is available when it succeeds."
      : "Simulation needs a successful build of the saved settings.";
  }
  if (used >= limit) {
    return `All ${limit} simulations for these settings are used. Changing the setup script, variables, build network or setup instructions gives new ones.`;
  }
}

/** True while the server still has work that will change what the page shows. */
export function isBusy(view: { builds: Array<{ status: BuildStatus }>; simulations: { runs: Array<Pick<FlowcheckRun, "status">> } }): boolean {
  return view.builds.some((build) => build.status === "building") || view.simulations.runs.some((run) => run.status === "running");
}

export function buildDuration(build: Pick<EnvironmentBuild, "startedAt" | "finishedAt">): string {
  if (build.finishedAt === undefined) return "not finished";
  const seconds = Math.max(0, Math.round((build.finishedAt - build.startedAt) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** A sentence for a rejected request: the server's own message, with the field it names. */
export function errorText(reason: unknown): string {
  const { code, field, message } = (typeof reason === "object" && reason !== null ? reason : {}) as { code?: unknown; field?: unknown; message?: unknown };
  if (code === "build_running") return "A build is already running.";
  if (code === "build_needed") return "Build the saved settings before simulating.";
  if (code === "simulation_limit") return "Not enough simulations are left for these settings.";
  const text = typeof message === "string" && message ? message : typeof code === "string" ? `The request failed (${code}).` : "The request failed.";
  return typeof field === "string" && field ? `${field}: ${text}` : text;
}
