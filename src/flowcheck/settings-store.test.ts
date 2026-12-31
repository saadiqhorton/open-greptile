import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { SettingsStore, SettingsStoreError } from './settings-store.ts';
import type { AuthorPreference } from './run-decision.ts';

let store: SettingsStore;

beforeEach(() => {
  store = new SettingsStore(new DatabaseSync(':memory:'));
});

const releaseRule = { id: 'release-branches', name: 'Release branches', branches: ['release/*'], labels: [], authors: [], paths: [] };

function refusal(action: () => unknown): SettingsStoreError {
  try {
    action();
  } catch (error) {
    if (error instanceof SettingsStoreError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('saved overrides', () => {
  it('has no overrides for a scope that never saved any', () => {
    expect(store.getOverrides('acme/web')).toEqual({});
    expect(store.getOverrides('*')).toEqual({});
  });

  it('round-trips validated overrides for a repository and for the organization', () => {
    store.saveOverrides('acme/web', { when: 'sometimes', rules: [releaseRule] }, 1000);
    store.saveOverrides('*', { liveProgress: false }, 1000);
    expect(store.getOverrides('acme/web')).toEqual({ when: 'sometimes', rules: [releaseRule] });
    expect(store.getOverrides('*')).toEqual({ liveProgress: false });
  });

  it('treats scopes without regard to case', () => {
    store.saveOverrides('Acme/Web', { autoApprove: true }, 1000);
    expect(store.getOverrides('acme/web')).toEqual({ autoApprove: true });
    store.saveOverrides('acme/WEB', { autoApprove: false }, 2000);
    expect(store.getOverrides('Acme/Web')).toEqual({ autoApprove: false });
  });

  it('returns a repository to the organization when it saves {}', () => {
    store.saveOverrides('*', { when: 'sometimes' }, 1000);
    store.saveOverrides('acme/web', { enabled: false }, 1000);
    expect(store.saveOverrides('acme/web', {}, 2000)).toEqual({});
    expect(store.getOverrides('acme/web')).toEqual({});
    expect(store.getOverrides('*')).toEqual({ when: 'sometimes' });
  });

  it('keeps the previous overrides when the new ones are refused', () => {
    store.saveOverrides('acme/web', { autoApprove: true }, 1000);
    expect(refusal(() => store.saveOverrides('acme/web', { autoApprove: 'yes' }, 2000))).toMatchObject({
      code: 'invalid_settings',
    });
    expect(store.getOverrides('acme/web')).toEqual({ autoApprove: true });
  });

  it('refuses a value outside the allowed choices and names the field', () => {
    expect(refusal(() => store.saveOverrides('acme/web', { when: 'never' }, 1000))).toMatchObject({
      code: 'invalid_settings',
      field: 'when',
    });
  });

  it('refuses a key it does not know, so a typo cannot pass silently', () => {
    expect(refusal(() => store.saveOverrides('acme/web', { autoaprove: true }, 1000)).code).toBe('invalid_settings');
  });

  it('refuses a rule with no conditions', () => {
    const empty = { ...releaseRule, branches: [] };
    expect(refusal(() => store.saveOverrides('acme/web', { rules: [empty] }, 1000)).code).toBe('invalid_settings');
  });

  it('accepts the organization scope and owner/repo scopes, and refuses anything else', () => {
    expect(() => store.saveOverrides('*', {}, 1000)).not.toThrow();
    expect(() => store.saveOverrides('acme/web.js', { autoApprove: true }, 1000)).not.toThrow();
    for (const scope of ['acme', '*/web', 'acme/web/extra', 'acme/..', 'acme/', '/web', 'acme/web name', '']) {
      expect(refusal(() => store.getOverrides(scope)), scope).toMatchObject({ code: 'invalid_scope', field: 'scope' });
    }
  });

  it('refuses a negative timestamp', () => {
    expect(() => store.saveOverrides('acme/web', { autoApprove: true }, -1)).toThrow(TypeError);
  });
});

describe('author preferences', () => {
  it('defaults every author to default until someone opts out', () => {
    expect(store.getAuthorPreference('octocat')).toBe('default');
    store.setAuthorPreference('octocat', 'off');
    expect(store.getAuthorPreference('octocat')).toBe('off');
  });

  it('matches logins without regard to case', () => {
    store.setAuthorPreference('Octocat', 'off');
    expect(store.getAuthorPreference('octocat')).toBe('off');
    store.setAuthorPreference('OCTOCAT', 'default');
    expect(store.getAuthorPreference('Octocat')).toBe('default');
  });

  it('lists only the authors who opted out, sorted by login', () => {
    store.setAuthorPreference('zed', 'off');
    store.setAuthorPreference('amy', 'off');
    store.setAuthorPreference('bob', 'default');
    expect(store.listAuthorPreferences()).toEqual([
      { login: 'amy', value: 'off' },
      { login: 'zed', value: 'off' },
    ]);
  });

  it('refuses a value other than default or off', () => {
    expect(refusal(() => store.setAuthorPreference('octocat', 'on' as AuthorPreference))).toMatchObject({
      code: 'invalid_preference',
      field: 'value',
    });
    expect(store.listAuthorPreferences()).toEqual([]);
  });

  it('refuses text that is not a GitHub login', () => {
    for (const login of ['bad login', '-octocat', 'octo/cat', '', 'a'.repeat(40)]) {
      expect(refusal(() => store.setAuthorPreference(login, 'off')), login).toMatchObject({
        code: 'invalid_login',
        field: 'login',
      });
    }
  });
});
