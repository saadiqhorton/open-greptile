// Flowcheck settings and author-preference API handlers. Auth and the origin check belong to main.ts.
import { resolveRunSettings } from '../flowcheck/run-settings.ts';
import { SettingsStoreError, type SettingsStore } from '../flowcheck/settings-store.ts';
import type { AuthorPreference } from '../flowcheck/run-decision.ts';
import type { AuditLog } from './audit-log.ts';
import type { RouteResult } from './flowcheck-routes.ts';

export interface ApiRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  actor: string;
}

export interface FlowcheckSettingsRoutesDeps {
  settings: SettingsStore;
  audit: AuditLog;
  /** Milliseconds since the epoch. */
  now: () => number;
}

const ROUTES: Record<string, true> = {
  'GET /api/flowcheck/settings': true,
  'PUT /api/flowcheck/settings': true,
  'GET /api/flowcheck/author-preferences': true,
  'PUT /api/flowcheck/author-preferences': true,
};

const INVALID: RouteResult = { status: 400, body: { error: 'invalid_request' } };

/** Returns undefined for paths this module does not own, so the next route module can answer them. */
export type SettingsRouteHandler = (request: ApiRequest) => Promise<RouteResult | undefined>;

export function createFlowcheckSettingsRoutes(
  deps: FlowcheckSettingsRoutesDeps,
): SettingsRouteHandler {
  return async (request) => {
    const route = `${request.method} ${request.path}`;
    if (!ROUTES[route]) return undefined;
    try {
      return await handle(deps, request, route);
    } catch (error) {
      if (error instanceof SettingsStoreError) {
        return { status: 400, body: { error: error.code, field: error.field, message: error.message } };
      }
      throw error;
    }
  };
}

async function handle(deps: FlowcheckSettingsRoutesDeps, request: ApiRequest, route: string): Promise<RouteResult> {
  switch (route) {
    case 'GET /api/flowcheck/settings':
      return ok(settingsView(deps.settings, textOf(request.query.scope)));
    case 'PUT /api/flowcheck/settings': {
      const input = recordBody(request.body);
      if (!input) return INVALID;
      const scope = textOf(input.scope);
      const saved = deps.settings.saveOverrides(scope, input.overrides, deps.now());
      deps.audit.record({
        actor: request.actor,
        action: 'flowcheck.settings.update',
        scope,
        detail: { fields: Object.keys(saved).sort().join(',') || 'none' },
        at: deps.now(),
      });
      return ok(settingsView(deps.settings, scope));
    }
    case 'GET /api/flowcheck/author-preferences':
      return ok({ preferences: deps.settings.listAuthorPreferences() });
    case 'PUT /api/flowcheck/author-preferences': {
      const input = recordBody(request.body);
      if (!input) return INVALID;
      if (!isPreference(input.value)) {
        return { status: 400, body: { error: 'invalid_preference', field: 'value', message: "must be 'default' or 'off'" } };
      }
      const login = textOf(input.login);
      deps.settings.setAuthorPreference(login, input.value);
      deps.audit.record({
        actor: request.actor,
        action: 'flowcheck.settings.update',
        scope: '*',
        target: `author:${login}`,
        detail: { preference: input.value },
        at: deps.now(),
      });
      return ok({ preferences: deps.settings.listAuthorPreferences() });
    }
    default:
      return INVALID;
  }
}

/** A scope's own overrides, and the settings it runs with after inheriting from the organization. */
function settingsView(settings: SettingsStore, scope: string) {
  const overrides = settings.getOverrides(scope);
  const organization = scope === '*' ? undefined : settings.getOverrides('*');
  const { settings: effective, inheritedRules } = resolveRunSettings(organization, overrides);
  return { overrides, effective, inheritedRules };
}

function isPreference(value: unknown): value is AuthorPreference {
  return value === 'default' || value === 'off';
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function recordBody(body: unknown): Record<string, unknown> | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  return body as Record<string, unknown>;
}

function ok(body: unknown): RouteResult {
  return { status: 200, body };
}
