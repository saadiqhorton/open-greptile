import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NETWORK_POLICY, networkPolicySchema, toSandboxNetwork, TRUSTED_DOMAINS,
} from './network-policy.ts';

function messagesFor(input: unknown): string[] {
  const result = networkPolicySchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

function customPolicy(custom: string[], overrides: Record<string, unknown> = {}) {
  return { internet: true, domains: 'custom', custom, ...overrides };
}

describe('networkPolicySchema accepts', () => {
  it('accepts the default policy', () => {
    expect(networkPolicySchema.safeParse(DEFAULT_NETWORK_POLICY).success).toBe(true);
  });

  it('trims and lowercases custom hostnames', () => {
    const parsed = networkPolicySchema.parse(customPolicy(['  API.Example.COM ', '*.Example.com']));
    expect(parsed.custom).toEqual(['api.example.com', '*.example.com']);
  });

  it('accepts a wildcard entry', () => {
    expect(messagesFor(customPolicy(['*.example.com']))).toEqual([]);
  });

  it('accepts an empty custom list when internet is off', () => {
    expect(messagesFor({ internet: false, domains: 'custom', custom: [] })).toEqual([]);
  });

  it('accepts an empty custom list when domains is not custom', () => {
    expect(messagesFor({ internet: true, domains: 'trusted', custom: [] })).toEqual([]);
  });

  it('accepts exactly 100 custom entries', () => {
    const custom = Array.from({ length: 100 }, (_, i) => `host${i}.example.com`);
    expect(messagesFor(customPolicy(custom))).toEqual([]);
  });
});

describe('networkPolicySchema rejects', () => {
  it.each([
    ['https://example.com', 'must be a hostname, not a URL or path'],
    ['example.com/path', 'must be a hostname, not a URL or path'],
    ['example.com:443', 'must not include a port or IPv6 address'],
    ['[::1]', 'must not include a port or IPv6 address'],
    ['1.2.3.4', 'must not be an IP address'],
    ['*', 'is a bare wildcard'],
    ['localhost', 'is a single label; use a full domain name'],
    ['*.localhost', 'is a single label; use a full domain name'],
    ['   ', 'is empty'],
    ['exa mple.com', 'is not a valid hostname'],
    ['*.example.*', 'is not a valid hostname'],
  ])('rejects %j and names the entry', (entry, reason) => {
    expect(messagesFor(customPolicy([entry]))).toEqual([`custom entry "${entry.trim().toLowerCase()}" ${reason}`]);
  });

  it('rejects an empty custom list when internet is on and domains is custom', () => {
    expect(messagesFor(customPolicy([]))).toEqual([
      'must have 1 to 100 entries when domains is custom and internet is on',
    ]);
  });

  it('rejects 101 custom entries', () => {
    const custom = Array.from({ length: 101 }, (_, i) => `host${i}.example.com`);
    expect(messagesFor(customPolicy(custom))).toEqual(['must have at most 100 entries']);
  });

  it('rejects unknown keys', () => {
    expect(networkPolicySchema.safeParse({ internet: true, domains: 'all', custom: [], extra: 1 }).success).toBe(false);
  });

  it('rejects an unknown domains value', () => {
    expect(networkPolicySchema.safeParse({ internet: true, domains: 'some', custom: [] }).success).toBe(false);
  });
});

describe('toSandboxNetwork', () => {
  it('blocks all traffic when internet is off', () => {
    expect(toSandboxNetwork({ internet: false, domains: 'custom', custom: ['api.example.com'] })).toEqual({
      network: 'none',
      allowedDomains: [],
    });
  });

  it('opens the network for any domain', () => {
    expect(toSandboxNetwork({ internet: true, domains: 'all', custom: [] })).toEqual({
      network: 'open',
      allowedDomains: [],
    });
  });

  it('allows only the package registries when domains is trusted', () => {
    expect(toSandboxNetwork({ internet: true, domains: 'trusted', custom: [] })).toEqual({
      network: 'allowlist',
      allowedDomains: [
        'registry.npmjs.org',
        'pypi.org',
        'files.pythonhosted.org',
        'deb.debian.org',
        'security.debian.org',
      ],
    });
  });

  it('allows the custom entries plus the npm registry when domains is custom', () => {
    expect(toSandboxNetwork({ internet: true, domains: 'custom', custom: ['api.example.com', '*.example.com'] })).toEqual({
      network: 'allowlist',
      allowedDomains: ['api.example.com', '*.example.com', 'registry.npmjs.org'],
    });
  });

  it('lists the npm registry once when a custom entry already names it', () => {
    expect(toSandboxNetwork({ internet: true, domains: 'custom', custom: ['registry.npmjs.org', 'api.example.com', 'api.example.com'] })).toEqual({
      network: 'allowlist',
      allowedDomains: ['registry.npmjs.org', 'api.example.com'],
    });
  });

  it('returns a list the caller can change without affecting later results', () => {
    const first = toSandboxNetwork({ internet: true, domains: 'trusted', custom: [] });
    first.allowedDomains.push('evil.example.com');
    expect(toSandboxNetwork({ internet: true, domains: 'trusted', custom: [] }).allowedDomains).not.toContain('evil.example.com');
    expect(TRUSTED_DOMAINS).not.toContain('evil.example.com');
  });
});
