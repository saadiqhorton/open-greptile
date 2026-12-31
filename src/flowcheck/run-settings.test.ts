import { describe, expect, it } from 'vitest';
import { DEFAULT_RUN_SETTINGS, resolveRunSettings, runSettingsSchema } from './run-settings.ts';
import type { RunRule } from './types.ts';

const ID = '3f2c9a1e-8b7d-4c6a-9e0f-1a2b3c4d5e6f';

function rule(overrides: Partial<RunRule> = {}) {
  return { id: 'frontend', name: 'Frontend', branches: ['main'], labels: [], authors: [], paths: [], ...overrides };
}

function parse(input: unknown) {
  return runSettingsSchema.safeParse(input);
}

describe('runSettingsSchema', () => {
  it('accepts an empty override and a full one', () => {
    expect(parse({}).success).toBe(true);
    expect(
      parse({
        enabled: false,
        when: 'sometimes',
        rules: [rule({ id: ID, paths: ['src/**'] })],
        events: ['opened'],
        autoApprove: true,
        liveProgress: false,
        generatedFlows: 'run',
      }).success,
    ).toBe(true);
  });

  it('rejects unknown fields', () => {
    expect(parse({ colour: 'red' }).success).toBe(false);
    expect(parse({ rules: [{ ...rule(), extra: true }] }).success).toBe(false);
  });

  it('rejects a rule with no conditions', () => {
    expect(parse({ rules: [rule({ branches: [] })] }).success).toBe(false);
  });

  it('accepts a rule with a single condition of any kind', () => {
    expect(parse({ rules: [rule({ branches: [], labels: ['flowcheck'] })] }).success).toBe(true);
  });

  it('accepts sometimes with no rules, because they can be inherited', () => {
    expect(parse({ when: 'sometimes', rules: [] }).success).toBe(true);
  });

  it('accepts a rule id that is a UUID or a slug and rejects anything else', () => {
    expect(parse({ rules: [rule({ id: ID })] }).success).toBe(true);
    expect(parse({ rules: [rule({ id: 'release-train' })] }).success).toBe(true);
    expect(parse({ rules: [rule({ id: 'Release Train' })] }).success).toBe(false);
    expect(parse({ rules: [rule({ id: '' })] }).success).toBe(false);
  });

  it('bounds the rule name to 1-120 characters', () => {
    expect(parse({ rules: [rule({ name: '' })] }).success).toBe(false);
    expect(parse({ rules: [rule({ name: '   ' })] }).success).toBe(false);
    expect(parse({ rules: [rule({ name: 'a'.repeat(120) })] }).success).toBe(true);
    expect(parse({ rules: [rule({ name: 'a'.repeat(121) })] }).success).toBe(false);
  });

  it('allows at most 50 rules', () => {
    expect(parse({ rules: Array.from({ length: 50 }, (_, i) => rule({ id: `rule-${i}` })) }).success).toBe(true);
    expect(parse({ rules: Array.from({ length: 51 }, (_, i) => rule({ id: `rule-${i}` })) }).success).toBe(false);
  });

  it('allows at most 100 entries in each condition list', () => {
    expect(parse({ rules: [rule({ branches: Array.from({ length: 100 }, (_, i) => `branch-${i}`) })] }).success).toBe(true);
    expect(parse({ rules: [rule({ branches: Array.from({ length: 101 }, (_, i) => `branch-${i}`) })] }).success).toBe(false);
  });

  it('trims each entry and rejects entries that are empty after trimming', () => {
    const result = parse({ rules: [rule({ paths: ['  src/**  '] })] });
    expect(result.success).toBe(true);
    expect(result.success && result.data.rules?.[0].paths).toEqual(['src/**']);
    expect(parse({ rules: [rule({ paths: ['   '] })] }).success).toBe(false);
  });

  it('bounds each entry to 200 characters after trimming', () => {
    expect(parse({ rules: [rule({ labels: ['x'.repeat(200)] })] }).success).toBe(true);
    expect(parse({ rules: [rule({ labels: ['x'.repeat(201)] })] }).success).toBe(false);
    expect(parse({ rules: [rule({ labels: [` ${'x'.repeat(200)} `] })] }).success).toBe(true);
  });

  it('rejects an unknown event or generatedFlows value', () => {
    expect(parse({ events: ['closed'] }).success).toBe(false);
    expect(parse({ generatedFlows: 'auto' }).success).toBe(false);
  });
});

describe('resolveRunSettings', () => {
  it('runs on every event with generated flows waiting for approval when nothing is set', () => {
    const { settings, inheritedRules, ownRules } = resolveRunSettings(undefined, undefined);
    expect(settings).toEqual({
      enabled: true,
      when: 'always',
      rules: [],
      events: ['opened', 'synchronize', 'reopened', 'ready_for_review'],
      autoApprove: false,
      liveProgress: true,
      generatedFlows: 'approve',
    });
    expect(inheritedRules).toEqual([]);
    expect(ownRules).toEqual([]);
  });

  it('takes a field from the repository before the organization and the organization before the defaults', () => {
    const { settings } = resolveRunSettings(
      { enabled: false, autoApprove: true, generatedFlows: 'run' },
      { enabled: true, generatedFlows: 'approve' },
    );
    expect(settings.enabled).toBe(true);
    expect(settings.generatedFlows).toBe('approve');
    expect(settings.autoApprove).toBe(true);
    expect(settings.liveProgress).toBe(true);
  });

  it('treats an unset repository field as inherited, not as an override', () => {
    const { settings } = resolveRunSettings({ enabled: false, events: ['opened'] }, { enabled: undefined, events: undefined });
    expect(settings.enabled).toBe(false);
    expect(settings.events).toEqual(['opened']);
  });

  it('puts inherited rules first and the repository rules after them', () => {
    const org = rule({ id: 'org-rule', name: 'Org', branches: ['main'] });
    const own = rule({ id: 'own-rule', name: 'Own', paths: ['app/**'] });
    const { settings, inheritedRules, ownRules } = resolveRunSettings(
      { when: 'sometimes', rules: [org] },
      { rules: [own] },
    );
    expect(settings.rules.map((r) => r.id)).toEqual(['org-rule', 'own-rule']);
    expect(inheritedRules.map((r) => r.id)).toEqual(['org-rule']);
    expect(ownRules.map((r) => r.id)).toEqual(['own-rule']);
  });

  it('keeps the organization rules when the repository has no rules of its own', () => {
    const { settings, ownRules } = resolveRunSettings({ rules: [rule()] }, { when: 'sometimes' });
    expect(settings.rules).toHaveLength(1);
    expect(ownRules).toEqual([]);
  });

  it('returns copies, so changing one result does not change a later one', () => {
    const org = { events: ['opened' as const], rules: [rule()] };
    const first = resolveRunSettings(org, undefined);
    first.settings.events.push('synchronize');
    first.settings.rules[0].branches.push('release');
    first.inheritedRules[0].labels.push('x');

    const second = resolveRunSettings(org, undefined);
    expect(second.settings.events).toEqual(['opened']);
    expect(second.settings.rules[0].branches).toEqual(['main']);
    expect(second.inheritedRules[0].labels).toEqual([]);
    expect(DEFAULT_RUN_SETTINGS.rules).toEqual([]);
  });
});
