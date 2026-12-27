import { z } from 'zod';
import type { RunEvent, RunRule, RunSettings, RunSettingsOverrides } from './types.ts';

export const DEFAULT_RUN_SETTINGS: RunSettings = {
  enabled: true,
  when: 'always',
  rules: [],
  events: ['opened', 'synchronize', 'reopened', 'ready_for_review'],
  autoApprove: false,
  liveProgress: true,
  generatedFlows: 'approve',
};

const RUN_EVENTS = ['opened', 'synchronize', 'reopened', 'ready_for_review'] as const satisfies readonly RunEvent[];

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ruleId = z
  .string({ error: 'must be a string' })
  .max(100, 'must be at most 100 characters')
  .refine((id) => UUID.test(id) || SLUG.test(id), 'must be a UUID or a lowercase slug');

const ruleName = z
  .string({ error: 'must be a string' })
  .trim()
  .min(1, 'must not be empty')
  .max(120, 'must be at most 120 characters');

const conditionEntry = z
  .string({ error: 'must be a string' })
  .trim()
  .min(1, 'entries must not be empty')
  .max(200, 'entries must be at most 200 characters');

const conditionList = z
  .array(conditionEntry, { error: 'must be an array of strings' })
  .max(100, 'must have at most 100 entries')
  .default([]);

const ruleSchema = z
  .strictObject(
    {
      id: ruleId,
      name: ruleName,
      branches: conditionList,
      labels: conditionList,
      authors: conditionList,
      paths: conditionList,
    },
    'must be a JSON object',
  )
  .refine(
    (rule) => rule.branches.length + rule.labels.length + rule.authors.length + rule.paths.length > 0,
    'must have at least one condition',
  );

/** Validates run settings from the dashboard for an organization ('*') or one repository. */
export const runSettingsSchema = z.strictObject(
  {
    enabled: z.boolean({ error: 'must be true or false' }).optional(),
    when: z.enum(['always', 'sometimes'], { error: 'must be always or sometimes' }).optional(),
    rules: z
      .array(ruleSchema, { error: 'must be an array of rules' })
      .max(50, 'must have at most 50 rules')
      .optional(),
    events: z
      .array(z.enum(RUN_EVENTS, { error: 'must be one of opened, synchronize, reopened, ready_for_review' }))
      .optional(),
    autoApprove: z.boolean({ error: 'must be true or false' }).optional(),
    liveProgress: z.boolean({ error: 'must be true or false' }).optional(),
    generatedFlows: z.enum(['approve', 'run'], { error: 'must be approve or run' }).optional(),
  },
  'must be a JSON object',
);

/**
 * Lays the repository's settings over the organization's, and the organization's over the defaults.
 * Rules add up: the inherited rules come first, then the repository's own.
 */
export function resolveRunSettings(
  organization: RunSettingsOverrides | undefined,
  repository: RunSettingsOverrides | undefined,
): { settings: RunSettings; inheritedRules: RunRule[]; ownRules: RunRule[] } {
  const inheritedRules = structuredClone(organization?.rules ?? []);
  const ownRules = structuredClone(repository?.rules ?? []);
  const settings: RunSettings = {
    enabled: repository?.enabled ?? organization?.enabled ?? DEFAULT_RUN_SETTINGS.enabled,
    when: repository?.when ?? organization?.when ?? DEFAULT_RUN_SETTINGS.when,
    rules: structuredClone([...inheritedRules, ...ownRules]),
    events: [...(repository?.events ?? organization?.events ?? DEFAULT_RUN_SETTINGS.events)],
    autoApprove: repository?.autoApprove ?? organization?.autoApprove ?? DEFAULT_RUN_SETTINGS.autoApprove,
    liveProgress: repository?.liveProgress ?? organization?.liveProgress ?? DEFAULT_RUN_SETTINGS.liveProgress,
    generatedFlows: repository?.generatedFlows ?? organization?.generatedFlows ?? DEFAULT_RUN_SETTINGS.generatedFlows,
  };
  return { settings, inheritedRules, ownRules };
}
