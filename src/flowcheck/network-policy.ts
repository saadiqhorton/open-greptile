import { z } from 'zod';
import type { NetworkMode, NetworkPolicy } from './types.ts';

export const TRUSTED_DOMAINS: readonly string[] = [
  'registry.npmjs.org',
  'pypi.org',
  'files.pythonhosted.org',
  'deb.debian.org',
  'security.debian.org',
];

const NPM_REGISTRY = 'registry.npmjs.org';
const MAX_CUSTOM_ENTRIES = 100;
const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

export const DEFAULT_NETWORK_POLICY: NetworkPolicy = { internet: true, domains: 'all', custom: [] };

function hostnameProblem(entry: string): string | undefined {
  if (entry === '') return 'is empty';
  if (entry === '*') return 'is a bare wildcard';
  if (/[/?#@\\]/.test(entry) || entry.includes('://')) return 'must be a hostname, not a URL or path';
  if (entry.includes(':')) return 'must not include a port or IPv6 address';
  const name = entry.startsWith('*.') ? entry.slice(2) : entry;
  if (!name.includes('.')) return 'is a single label; use a full domain name';
  if (/^\d+$/.test(name.split('.').at(-1) ?? '')) return 'must not be an IP address';
  if (entry.length > 253) return 'is longer than 253 characters';
  if (!name.split('.').every((label) => LABEL.test(label))) return 'is not a valid hostname';
  return undefined;
}

const hostnameEntry = z
  .string({ error: 'must be a string' })
  .transform((value) => value.trim().toLowerCase())
  .superRefine((value, ctx) => {
    const problem = hostnameProblem(value);
    if (problem !== undefined) {
      ctx.addIssue({ code: 'custom', message: `custom entry "${value}" ${problem}` });
    }
  });

export const networkPolicySchema = z
  .strictObject(
    {
      internet: z.boolean({ error: 'must be true or false' }),
      domains: z.enum(['all', 'trusted', 'custom'], { error: 'must be all, trusted or custom' }),
      custom: z
        .array(hostnameEntry, { error: 'must be an array of hostnames' })
        .max(MAX_CUSTOM_ENTRIES, `must have at most ${MAX_CUSTOM_ENTRIES} entries`),
    },
    'must be a JSON object',
  )
  .superRefine((policy, ctx) => {
    if (policy.internet && policy.domains === 'custom' && policy.custom.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['custom'],
        message: `must have 1 to ${MAX_CUSTOM_ENTRIES} entries when domains is custom and internet is on`,
      });
    }
  });

export function toSandboxNetwork(policy: NetworkPolicy): { network: NetworkMode; allowedDomains: string[] } {
  if (!policy.internet) return { network: 'none', allowedDomains: [] };
  if (policy.domains === 'all') return { network: 'open', allowedDomains: [] };
  if (policy.domains === 'trusted') return { network: 'allowlist', allowedDomains: [...TRUSTED_DOMAINS] };
  return { network: 'allowlist', allowedDomains: [...new Set([...policy.custom, NPM_REGISTRY])] };
}
