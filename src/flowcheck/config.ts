import { z } from 'zod';
import type { FlowcheckConfig, FlowcheckOverrides } from './types.ts';

export class FlowcheckConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlowcheckConfigError';
  }
}

const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
export const RESERVED_ENV_PREFIXES = ['FLOWCHECK_', 'GIT_', 'LD_', 'DOCKER_'];
export const RESERVED_ENV_NAMES = new Set(['PATH', 'HOME', 'HOSTNAME']);
const HOSTNAME = /^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function intRange(min: number, max: number) {
  return z
    .number({ error: 'must be a number' })
    .int(`must be an integer from ${min} to ${max}`)
    .min(min, `must be an integer from ${min} to ${max}`)
    .max(max, `must be an integer from ${min} to ${max}`);
}

const text2000 = z
  .string({ error: 'must be a string' })
  .max(2000, 'must be at most 2000 characters');

const hostnameSchema = z
  .string({ error: 'must be a string' })
  .max(253, 'must be at most 253 characters')
  .regex(HOSTNAME, 'must be a lowercase hostname or *.hostname with no scheme, port or path');

const setupSchema = z.strictObject(
  {
    install: text2000.optional(),
    start: text2000.default(''),
    readyUrl: text2000
      .refine((value) => value === '' || isHttpUrl(value), 'must be an http or https URL')
      .default(''),
    readyTimeoutSeconds: intRange(1, 600).default(120),
  },
  'must be a JSON object',
);

const envSchema = z
  .record(
    z.string(),
    z
      .string({ error: 'must be a string' })
      .max(4000, 'must be at most 4000 characters')
      .regex(/^[^\r\n]*$/, 'must not contain newline characters'),
    { error: 'must be a JSON object of strings' },
  )
  .superRefine((env, ctx) => {
    const keys = Object.keys(env);
    if (keys.length > 50) {
      ctx.addIssue({ code: 'custom', message: 'must have at most 50 entries' });
    }
    for (const key of keys) {
      if (!ENV_NAME.test(key)) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'has an invalid name' });
      } else if (
        RESERVED_ENV_NAMES.has(key) ||
        RESERVED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
      ) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'is reserved' });
      }
    }
  });

const configSchema = z
  .strictObject(
    {
      enabled: z.boolean({ error: 'must be true or false' }).default(true),
      setup: setupSchema.optional(),
      seed: text2000.optional(),
      env: envSchema.default({}),
      network: z
        .enum(['none', 'allowlist', 'open'], { error: 'must be one of none, allowlist, open' })
        .default('none'),
      allowedDomains: z
        .array(hostnameSchema, { error: 'must be an array of hostnames' })
        .max(100, 'must have at most 100 entries')
        .default([]),
      timeoutSeconds: intRange(60, 3600).default(900),
      maxFlows: intRange(1, 25).default(10),
      maxParallel: intRange(1, 8).default(3),
      maxAttempts: intRange(1, 3).default(2),
      tailnet: z
        .strictObject(
          {
            authKeyEnv: z
              .string({ error: 'must be a string' })
              .regex(ENV_NAME, 'must be an uppercase environment variable name'),
          },
          'must be a JSON object',
        )
        .optional(),
    },
    'must be a JSON object',
  )
  .superRefine((config, ctx) => {
    if (!config.enabled) return;
    if (!config.setup) {
      ctx.addIssue({ code: 'custom', path: ['setup'], message: 'is required unless enabled is false' });
      return;
    }
    if (config.setup.start.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['setup', 'start'],
        message: 'is required unless enabled is false',
      });
    }
    if (config.setup.readyUrl.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['setup', 'readyUrl'],
        message: 'is required unless enabled is false',
      });
    }
  });

type Issue = z.ZodError['issues'][number];

function formatPath(path: readonly PropertyKey[]): string {
  return path.map(String).join('.');
}

function describeIssue(issue: Issue): string {
  if (issue.code === 'unrecognized_keys') {
    return `${formatPath([...issue.path, issue.keys[0] ?? ''])} is not a known field`;
  }
  return issue.path.length > 0 ? `${formatPath(issue.path)} ${issue.message}` : issue.message;
}

/** Validates the parsed JSON of .opengreptile/flowcheck.json. Throws FlowcheckConfigError naming the bad field. */
export function parseFlowcheckConfig(input: unknown): FlowcheckConfig {
  const result = configSchema.safeParse(input);
  if (!result.success) {
    throw new FlowcheckConfigError(describeIssue(result.error.issues[0]));
  }
  const data = result.data;
  return {
    ...data,
    setup: data.setup ?? { start: '', readyUrl: '', readyTimeoutSeconds: 120 },
  };
}

/** Parses the raw text of .opengreptile/flowcheck.json, then validates it with parseFlowcheckConfig. */
export function parseFlowcheckConfigText(text: string): FlowcheckConfig {
  return parseFlowcheckConfig(parseConfigJson(text));
}

/** The JSON value of .opengreptile/flowcheck.json, before validation. */
export function parseConfigJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new FlowcheckConfigError('invalid JSON');
  }
}

/** An optional text field from the dashboard. A blank value means "not set". */
const optionalText = text2000.transform((value) => value.trim() || undefined).optional();

/** Flowcheck settings the dashboard saves for one repository (FlowcheckOverrides). */
export const flowcheckOverridesSchema = z.strictObject(
  {
    enabled: z.boolean({ error: 'must be true or false' }).optional(),
    install: optionalText,
    start: optionalText,
    readyUrl: optionalText.refine((value) => value === undefined || isHttpUrl(value), 'must be an http or https URL'),
    network: z.enum(['none', 'allowlist', 'open'], { error: 'must be one of none, allowlist, open' }).optional(),
    allowedDomains: z.array(hostnameSchema, { error: 'must be an array of hostnames' }).max(100, 'must have at most 100 entries').optional(),
  },
  'must be a JSON object',
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Lays the dashboard's settings over the JSON of .opengreptile/flowcheck.json (an empty object when the
 * repository has none). The result still goes through parseFlowcheckConfig, so the same rules apply.
 */
export function applyFlowcheckOverrides(file: unknown, overrides: FlowcheckOverrides | undefined): unknown {
  if (!overrides || !isRecord(file)) return file;
  const setupFields = Object.fromEntries(
    (['install', 'start', 'readyUrl'] as const).flatMap((key) => (overrides[key] === undefined ? [] : [[key, overrides[key]]])),
  );
  const baseSetup = isRecord(file.setup) ? file.setup : undefined;
  const hasSetup = baseSetup !== undefined || Object.keys(setupFields).length > 0;
  return {
    ...file,
    ...(overrides.enabled === undefined ? {} : { enabled: overrides.enabled }),
    ...(hasSetup ? { setup: { ...baseSetup, ...setupFields } } : {}),
    ...(overrides.network === undefined ? {} : { network: overrides.network }),
    ...(overrides.allowedDomains === undefined ? {} : { allowedDomains: overrides.allowedDomains }),
  };
}
