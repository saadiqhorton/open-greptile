/**
 * The admin client against the worker's real request path: a temporary HTTP server runs the shared
 * parseBody and the real settings, environment and journey routes, so a request that does not carry
 * the JSON envelope the worker parses fails here the way it fails in the dashboard.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { EnvironmentStore } from "../flowcheck/environment/store";
import { JourneyStore } from "../flowcheck/journeys/store";
import { SettingsStore } from "../flowcheck/settings-store";
import type { EnvironmentConfig, JourneyDraft } from "../flowcheck/types";
import { AuditLog } from "../worker/audit-log";
import { createEnvironmentRoutes } from "../worker/flowcheck-environment-routes";
import { createJourneyRoutes } from "../worker/flowcheck-journey-routes";
import type { RouteResult } from "../worker/flowcheck-routes";
import { createFlowcheckSettingsRoutes, type ApiRequest } from "../worker/flowcheck-settings-routes";
import { parseBody, respond } from "../worker/http-util";
import {
  ApiError,
  approveProposal,
  buildEnvironmentNow,
  deleteEnvironment,
  deleteJourney,
  deleteVariable,
  dismissProposal,
  getEnvironment,
  getRunSettings,
  journeyHistory,
  listAuthorPreferences,
  saveAuthorPreference,
  saveRunSettings,
  saveVariable,
  updateJourney,
} from "./flowcheck-admin-api";

const ACTOR = "dana@example.com";
const SCOPE = { owner: "acme", repo: "web" };
const draft: JourneyDraft = {
  title: "Sign in",
  description: "Sign in with an existing account.",
  goal: "Log in",
  steps: [{ action: "Open the login page", checks: ["the form is shown"] }],
};

const config: EnvironmentConfig = {
  setupScript: "npm ci",
  setupInstructions: "Start with npm start on port 3000.",
  buildNetwork: { internet: true, domains: "trusted", custom: [] },
  reviewNetwork: { internet: false, domains: "trusted", custom: [] },
};

let dir: string;
let db: DatabaseSync;
let environments: EnvironmentStore;
let journeys: JourneyStore;
let settings: SettingsStore;
let server: Server;
let port: number;
let api: (request: IncomingMessage, url: URL) => Promise<RouteResult | undefined>;
let realFetch: typeof globalThis.fetch;
/** Every request the temporary server answered, so a test can check what actually crossed the wire. */
let wire: Array<{ method: string; url: string }>;

/** Mirrors main.ts: reads are not parsed, every other method is parsed as JSON before the route runs. */
function compose(): (request: IncomingMessage, url: URL) => Promise<RouteResult | undefined> {
  const audit = new AuditLog(db);
  const now = () => 1_000;
  const settingsRoute = createFlowcheckSettingsRoutes({ settings, audit, now });
  const environmentRoute = createEnvironmentRoutes({
    store: environments,
    runs: { listSimulations: () => [] },
    async startBuild(owner, repo) {
      const build = {
        id: "build-1",
        owner,
        repo,
        configHash: environments.configHash(owner, repo),
        commit: "a".repeat(40),
        status: "building" as const,
        log: "",
        startedAt: 1_000,
      };
      environments.saveBuild(build);
      return build;
    },
    startSimulation: async () => {},
    audit,
    now,
  });
  const journeyRoute = createJourneyRoutes({ store: journeys, audit, now });
  return async (request, url) => {
    const method = request.method ?? "";
    const body = method === "GET" || method === "HEAD"
      ? undefined
      : await parseBody(request, z.unknown(), method === "PUT" && url.pathname === "/api/flowcheck/environment" ? 1_048_576 : 128_000);
    const input: ApiRequest = {
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
      actor: ACTOR,
    };
    return await settingsRoute(input) ?? await environmentRoute(input) ?? await journeyRoute(input);
  };
}

beforeAll(async () => {
  // Bound so the stubbed global can hand the real transport the request it forwarded.
  realFetch = globalThis.fetch.bind(globalThis);
  server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
      wire.push({ method: request.method ?? "", url: url.pathname + url.search });
      try {
        const result = await api(request, url);
        if (!result) return respond(response, 404, { error: "route_not_found" });
        respond(response, result.status, result.body);
      } catch (error) {
        // Same mapping as main.ts for the refusals this path can raise: a parse failure is a 400.
        if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") {
          return respond(response, 502, { error: "worker_request_failed" });
        }
        respond(response, error.code === "invalid_request" ? 400 : 502, { error: error.code });
      }
    })();
  });
  const listening = Promise.withResolvers<number>();
  server.once("error", listening.reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    if (address === null || typeof address === "string") return listening.reject(new Error("no port"));
    listening.resolve(address.port);
  });
  port = await listening.promise;
});

afterAll(async () => {
  const stopped = Promise.withResolvers<void>();
  server.close((error) => (error ? stopped.reject(error) : stopped.resolve()));
  await stopped.promise;
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "flowcheck-admin-api-"));
  db = new DatabaseSync(join(dir, "flowcheck.sqlite"));
  environments = new EnvironmentStore(db);
  journeys = new JourneyStore(db);
  settings = new SettingsStore(db);
  wire = [];
  api = compose();
  // The client asks for dashboard paths; the real transport answers on the temporary server.
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const path = input instanceof Request ? input.url : String(input);
    return realFetch(new URL(path, `http://127.0.0.1:${port}`), init);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("flowcheck admin client reads", () => {
  it("reads the saved settings for a scope over a request with no body", async () => {
    settings.saveOverrides(SCOPE.owner + "/" + SCOPE.repo, { enabled: false }, 1_000);
    const organization = await getRunSettings("*");
    expect(organization.overrides).toEqual({});
    await expect(getRunSettings(`${SCOPE.owner}/${SCOPE.repo}`)).resolves.toMatchObject({ overrides: { enabled: false } });
  });

  it("reads an environment and a journey history the routes serve", async () => {
    environments.saveConfig(SCOPE.owner, SCOPE.repo, config, 1_000);
    environments.setVariable(SCOPE.owner, SCOPE.repo, { name: "API_KEY", value: "s3cr3t", secret: true }, 1_000);
    const journey = journeys.create(SCOPE.owner, SCOPE.repo, draft, { origin: "custom", author: ACTOR, now: 1_000 });

    const view = await getEnvironment(SCOPE.owner, SCOPE.repo);
    expect(view.configured).toBe(true);
    expect(view.variables).toEqual([{ name: "API_KEY", secret: true }]);
    await expect(journeyHistory(journey.id)).resolves.toEqual({ runs: [] });
  });
});

describe("flowcheck admin client mutations without a body", () => {
  it("deletes a variable named only in the query string", async () => {
    environments.saveConfig(SCOPE.owner, SCOPE.repo, config, 1_000);
    environments.setVariable(SCOPE.owner, SCOPE.repo, { name: "API_KEY", value: "s3cr3t", secret: true }, 1_000);

    const view = await deleteVariable(SCOPE.owner, SCOPE.repo, "API_KEY");

    expect(view.variables).toEqual([]);
    expect(environments.listVariables(SCOPE.owner, SCOPE.repo)).toEqual([]);
    expect(wire.at(-1)).toMatchObject({ method: "DELETE", url: "/api/flowcheck/environment/variable?owner=acme&repo=web&name=API_KEY" });
  });

  it("deletes an environment with its repository in the query string", async () => {
    environments.saveConfig(SCOPE.owner, SCOPE.repo, config, 1_000);

    await expect(deleteEnvironment(SCOPE.owner, SCOPE.repo)).resolves.toEqual({ ok: true });
    expect(environments.getConfig(SCOPE.owner, SCOPE.repo)).toBeUndefined();
  });

  it("deletes a journey addressed only by its path", async () => {
    const journey = journeys.create(SCOPE.owner, SCOPE.repo, draft, { origin: "custom", author: ACTOR, now: 1_000 });

    await expect(deleteJourney(journey.id)).resolves.toEqual({ ok: true });
    expect(journeys.get(journey.id)).toBeUndefined();
  });

  it("approves a proposal addressed only by its path", async () => {
    journeys.saveProposals(SCOPE.owner, SCOPE.repo, 7, "a".repeat(40), [draft], 1_000);
    const pending = journeys.listProposals(SCOPE.owner, SCOPE.repo);
    expect(pending).toHaveLength(1);
    const [proposal] = pending;

    const { journey } = await approveProposal(proposal.id);

    expect(journey).toMatchObject({ owner: SCOPE.owner, repo: SCOPE.repo, origin: "generated", author: ACTOR, title: draft.title });
    expect(journeys.listProposals(SCOPE.owner, SCOPE.repo)).toEqual([]);
    expect(journeys.list(SCOPE.owner, SCOPE.repo).map((item) => item.id)).toContain(journey.id);
  });

  it("dismisses a proposal scoped by the repository in the query string", async () => {
    journeys.saveProposals(SCOPE.owner, SCOPE.repo, 7, "a".repeat(40), [draft], 1_000);
    const [proposal] = journeys.listProposals(SCOPE.owner, SCOPE.repo);

    await expect(dismissProposal(SCOPE.owner, SCOPE.repo, proposal.id)).resolves.toEqual({ ok: true });
    expect(journeys.listProposals(SCOPE.owner, SCOPE.repo)).toEqual([]);
    expect(journeys.list(SCOPE.owner, SCOPE.repo)).toEqual([]);
    expect(wire.at(-1)).toMatchObject({
      method: "POST",
      url: `/api/flowcheck/proposals/${proposal.id}/dismiss?owner=acme&repo=web`,
    });
  });
});

describe("flowcheck admin client mutations with a body", () => {
  it("saves a settings scope and reads it back", async () => {
    await saveRunSettings(SCOPE.owner + "/" + SCOPE.repo, { enabled: false });
    await expect(getRunSettings(`${SCOPE.owner}/${SCOPE.repo}`)).resolves.toMatchObject({ overrides: { enabled: false } });
  });

  it("records an author's opt-out and lists it back", async () => {
    await expect(saveAuthorPreference("octocat", "off")).resolves.toEqual({ preferences: [{ login: "octocat", value: "off" }] });
    await expect(listAuthorPreferences()).resolves.toEqual({ preferences: [{ login: "octocat", value: "off" }] });
    await expect(saveAuthorPreference("octocat", "default")).resolves.toEqual({ preferences: [] });
  });

  it("keeps a secret variable value out of the URL", async () => {
    environments.saveConfig(SCOPE.owner, SCOPE.repo, config, 1_000);

    await saveVariable(SCOPE.owner, SCOPE.repo, { name: "TOKEN", value: "s3cr3t", secret: true });

    expect(environments.listVariables(SCOPE.owner, SCOPE.repo)).toEqual([{ name: "TOKEN", secret: true }]);
    for (const request of wire) expect(request.url).not.toContain("s3cr3t");
  });

  it("starts a build with the repository in the body", async () => {
    environments.saveConfig(SCOPE.owner, SCOPE.repo, config, 1_000);

    const view = await buildEnvironmentNow(SCOPE.owner, SCOPE.repo);

    expect(view.builds).toMatchObject([{ id: "build-1", status: "building" }]);
    expect(view.current).toBeNull();
    expect(environments.listBuilds(SCOPE.owner, SCOPE.repo)).toHaveLength(1);
  });

  it("refuses a stale journey save with the server's conflict code", async () => {
    const journey = journeys.create(SCOPE.owner, SCOPE.repo, draft, { origin: "custom", author: ACTOR, now: 1_000 });

    const error = await updateJourney(journey.id, { ...draft, title: "Sign in again" }, journey.updatedAt - 1)
      .catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      code: "journey_changed",
      message: "The journey was changed by someone else. Reload it and try again.",
    });
    expect(journeys.get(journey.id)?.title).toBe(draft.title);
  });
});

describe("flowcheck admin client errors", () => {
  it("passes through the code, field and message of a refused request", async () => {
    const error = await deleteEnvironment("..", SCOPE.repo).catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "invalid_request", field: "owner", message: "must be a GitHub owner name" });
  });

  it("names a missing variable rather than deleting nothing", async () => {
    const error = await deleteVariable(SCOPE.owner, SCOPE.repo, "MISSING").catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "variable_not_found", message: "Request failed (HTTP 404)." });
    expect(error).not.toHaveProperty("field");
  });

  it("does not echo a non-JSON error body", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>internal stack trace with SECRET_VALUE</html>", { status: 500 }));

    const error = await getRunSettings("*").catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "http_500", message: "Request failed (HTTP 500)." });
    expect((error as Error).message).not.toContain("SECRET_VALUE");
  });

  it("rejects with a network code when the request cannot be sent", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")));

    const error = await getRunSettings("*").catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "network" });
  });

  it("rejects with a bad_response code when a successful reply is not JSON", async () => {
    vi.stubGlobal("fetch", async () => new Response("not json", { status: 200 }));

    const error = await getRunSettings("*").catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "bad_response" });
  });
});
