import { z } from 'zod';
import { reviewSettingsSchema, type ReviewSettings } from '../../review/policy.ts';
import { organizationReviewSettings, saveOrganizationReviewSettings, saveSettings, settingsFor } from '../store.ts';
import { requirePermission } from './keys.ts';
import { ApiProblem } from './problem.ts';
import type { ApiRoute } from './router.ts';
import { distinctRepositories, repositoryIdFor, type V1Repository } from './routes.ts';

type Json = Record<string, unknown>;

const reviewSettingsQuery = z.strictObject({ repositoryId: z.string().min(1).max(2048).optional() });
type ReviewSettingsQuery = z.infer<typeof reviewSettingsQuery>;

/** API-18: PATCH /v1/review-settings bodies are limited to 2 MB. */
const maxReviewSettingsBodyBytes = 2_000_000;

/** The PATCH body is kept raw: the router's schema parse would strip nested unknown keys before they can be rejected. */
const patchBody = z.record(z.string(), z.unknown());

export type ReviewSettingsTarget =
  | { kind: 'ORGANIZATION' }
  | { kind: 'REPOSITORY'; repositoryId: string; owner: string; repo: string };

const isPlainObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** RFC 7396 JSON merge patch: objects merge recursively, null deletes a key, anything else replaces. */
export function mergePatch(target: Json, patch: Json): Json {
  const out: Json = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else if (isPlainObject(value)) {
      const existing = out[key];
      out[key] = mergePatch(isPlainObject(existing) ? existing : {}, value);
    } else out[key] = value;
  }
  return out;
}

/** Zod strips unknown keys silently; this lists every patch key the schema dropped, by dotted path. */
function droppedKeys(raw: unknown, parsed: unknown, path: string[] = []): string[] {
  if (isPlainObject(raw)) {
    if (!isPlainObject(parsed)) return [];
    return Object.entries(raw).flatMap(([key, value]) => {
      // null clears a setting, but only a setting that exists: an unknown key is unknown either way.
      if (value === null) return path.length === 0 && !(key in reviewSettingsSchema.shape) ? [key] : [];
      const here = [...path, key];
      if (!(key in parsed)) return [here.join('.')];
      return droppedKeys(value, parsed[key], here);
    });
  }
  if (Array.isArray(raw) && Array.isArray(parsed) && raw.length === parsed.length) {
    return raw.flatMap((item, index) => droppedKeys(item, parsed[index], [...path, String(index)]));
  }
  return [];
}

/** Resolves the optional repositoryId: absent is the organization, present must name a known repository. */
export async function resolveReviewTarget(
  repositories: () => Promise<V1Repository[]>,
  repositoryId: string | undefined,
): Promise<ReviewSettingsTarget> {
  if (repositoryId === undefined) return { kind: 'ORGANIZATION' };
  const found = distinctRepositories(await repositories()).find((entry) => repositoryIdFor(entry) === repositoryId);
  if (!found) throw new ApiProblem(404, 'not_found', 'Not found', 'No repository has this id.');
  return { kind: 'REPOSITORY', repositoryId, owner: found.owner, repo: found.repo };
}

/** The settings a target stores itself, and the effective settings (repository layer over organization). */
export function readReviewSettings(target: ReviewSettingsTarget): { own: Json; effective: Json } {
  const organization = (organizationReviewSettings() ?? {}) as Json;
  if (target.kind === 'ORGANIZATION') return { own: organization, effective: organization };
  const own = (settingsFor(target.owner, target.repo).review ?? {}) as Json;
  return { own, effective: mergePatch(organization, own) };
}

/** The tier values `defaultTier` accepts; NONE means no automatic review (TIER-10). */
const defaultTierValues: readonly string[] = ['BASE', 'PLUS', 'APEX', 'AUTO', 'NONE'];

/**
 * The API names the tier setting `defaultTier`, which is stored as `effort`. A raw `effort` key is refused, so the
 * API has one name for the setting. Null clears it, as every other setting does.
 */
function storedSettingNames(patch: Json): Json {
  if ('effort' in patch) {
    throw new ApiProblem(400, 'unknown_field', 'Unknown field', 'Not review settings: effort. Use defaultTier.');
  }
  if (!('defaultTier' in patch)) return patch;
  const { defaultTier, ...rest } = patch;
  if (defaultTier !== null && !(typeof defaultTier === 'string' && defaultTierValues.includes(defaultTier))) {
    throw new ApiProblem(400, 'bad_request', 'Invalid review settings', 'defaultTier: must be BASE, PLUS, APEX, AUTO, NONE or null.');
  }
  return { ...rest, effort: defaultTier };
}

/**
 * Applies an RFC 7396 merge patch to the target's own settings. The merged result must satisfy
 * reviewSettingsSchema and the patch may not name any key the schema does not define. `enabled` can be
 * set but never cleared, and a disabled repository cannot be turned back on through the API (TRIG-30).
 */
export function applyReviewSettingsPatch(target: ReviewSettingsTarget, patch: Json): ReviewSettings {
  patch = storedSettingNames(patch);
  if (patch.enabled === null) {
    throw new ApiProblem(400, 'bad_request', 'Invalid review settings', 'enabled: must be true or false; it cannot be cleared.');
  }
  const current = readReviewSettings(target);
  if (target.kind === 'REPOSITORY' && patch.enabled === true && current.effective.enabled === false) {
    throw new ApiProblem(400, 'bad_request', 'Repository disabled', 'This repository is disabled; its reviews cannot be turned on through the API. Enable it in the dashboard.');
  }
  // `triggerOnDrafts` is stored as `reviewDrafts`, the one name every reader shows (TRIG-26).
  // Writing either name also removes an alias stored earlier, so a cleared setting cannot keep drafts enabled.
  if (patch.triggerOnDrafts !== undefined || patch.reviewDrafts !== undefined) {
    const { triggerOnDrafts, reviewDrafts = triggerOnDrafts, ...rest } = patch;
    patch = { ...rest, reviewDrafts: reviewDrafts as Json[string], triggerOnDrafts: null };
  }
  const merged = mergePatch(current.own, patch);
  const parsed = reviewSettingsSchema.safeParse(merged);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new ApiProblem(400, 'bad_request', 'Invalid review settings', detail);
  }
  // The Auto cap only means something while Auto picks the tier, so a patch that sets it under a fixed tier is refused (TIER-13).
  // Checked against the effective settings after the patch: defaultTier null clears the override and inherits the organization tier.
  const effectiveAfter = target.kind === 'REPOSITORY' ? mergePatch((organizationReviewSettings() ?? {}) as Json, parsed.data as Json) : parsed.data;
  const tierAfter = effectiveAfter.effort as string | undefined;
  if (typeof patch.autoMaxTier === 'string' && tierAfter !== undefined && tierAfter !== 'AUTO') {
    throw new ApiProblem(400, 'bad_request', 'Invalid review settings', `autoMaxTier: needs defaultTier AUTO; defaultTier is ${tierAfter}.`);
  }
  const dropped = droppedKeys(patch, parsed.data);
  if (dropped.length > 0) {
    throw new ApiProblem(400, 'unknown_field', 'Unknown field', `Not review settings: ${dropped.join(', ')}.`);
  }
  writeReviewSettings(target, parsed.data);
  return parsed.data;
}

function writeReviewSettings(target: ReviewSettingsTarget, value: ReviewSettings) {
  const empty = Object.keys(value).length === 0;
  if (target.kind === 'ORGANIZATION') {
    saveOrganizationReviewSettings(empty ? undefined : value);
    return;
  }
  saveSettings({ ...settingsFor(target.owner, target.repo), review: empty ? undefined : value });
}

/** `effort` is stored and shown as `defaultTier`, the one name the API, CLI and MCP share (TIER-10). */
function withApiNames(settings: Json): Json {
  const { effort, ...rest } = settings;
  return effort === undefined ? rest : { ...rest, defaultTier: effort };
}

export function reviewSettingsView(target: ReviewSettingsTarget, effective: Json) {
  if (target.kind === 'ORGANIZATION') return { level: 'ORGANIZATION', settings: withApiNames(effective) };
  return {
    level: 'REPOSITORY',
    repositoryId: target.repositoryId,
    fullName: `${target.owner}/${target.repo}`,
    reviewDrafts: effective.reviewDrafts === true,
    // Unset means every automatic event starts a review, so the repository read says so (API-46).
    settings: { autoReview: ['open', 'push', 'rebase'], ...withApiNames(effective) },
  };
}

export function reviewSettingsRoutes(deps: { repositories: () => Promise<V1Repository[]> }): ApiRoute[] {
  return [
    {
      method: 'GET',
      path: '/v1/review-settings',
      query: reviewSettingsQuery,
      handler: async ({ query }) => {
        const q = query as ReviewSettingsQuery;
        const target = await resolveReviewTarget(deps.repositories, q.repositoryId);
        return { status: 200, body: reviewSettingsView(target, readReviewSettings(target).effective) };
      },
    },
    {
      method: 'PATCH',
      path: '/v1/review-settings',
      permission: 'organization:admin',
      query: reviewSettingsQuery,
      bodyLimit: maxReviewSettingsBodyBytes,
      body: patchBody,
      handler: async ({ key, query, body }) => {
        const q = query as ReviewSettingsQuery;
        const patch = (body ?? {}) as Json;
        if (Object.keys(patch).length === 0) {
          throw new ApiProblem(400, 'bad_request', 'Invalid request', 'An update must set at least one field.');
        }
        if ('enabled' in patch) requirePermission(key, 'repos:manage');
        if (Object.keys(patch).some((name) => name !== 'enabled')) requirePermission(key, 'review-settings:manage');
        const target = await resolveReviewTarget(deps.repositories, q.repositoryId);
        applyReviewSettingsPatch(target, patch);
        return { status: 200, body: reviewSettingsView(target, readReviewSettings(target).effective) };
      },
    },
  ];
}
