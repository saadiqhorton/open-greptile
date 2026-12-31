import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnvironmentStore, EnvironmentStoreError, MAX_VARIABLES } from './store.ts';
import { SANDBOX_IMAGE } from '../sandbox/image.ts';
import type { EnvironmentBuild, EnvironmentConfig } from '../types.ts';

let dir: string;
let db: DatabaseSync | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'environment-store-'));
});

afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function open(baseImage?: string): EnvironmentStore {
  db = new DatabaseSync(join(dir, 'flowcheck.sqlite'));
  return new EnvironmentStore(db, baseImage);
}

/** A second store over the same SQLite file, as after a worker restart or in another instance. */
function reopen(baseImage?: string): EnvironmentStore {
  db?.close();
  db = undefined;
  return open(baseImage);
}

const config: EnvironmentConfig = {
  setupScript: 'npm ci && npm run build',
  setupInstructions: 'Start with npm start on port 3000.',
  buildNetwork: { internet: true, domains: 'trusted', custom: [] },
  reviewNetwork: { internet: false, domains: 'trusted', custom: [] },
};

function withConfig(overrides: Partial<EnvironmentConfig>): EnvironmentConfig {
  return { ...config, ...overrides };
}

function build(store: EnvironmentStore, overrides: Partial<EnvironmentBuild> = {}): EnvironmentBuild {
  return {
    id: 'build-1',
    owner: 'acme',
    repo: 'web',
    configHash: store.configHash('acme', 'web'),
    commit: 'abc123',
    status: 'succeeded',
    image: 'flowcheck-env:abc123',
    log: 'ok',
    startedAt: 1000,
    finishedAt: 1100,
    ...overrides,
  };
}

describe('configs', () => {
  it('returns the saved config and matches owner and repo without case', () => {
    const store = open();
    store.saveConfig('Acme', 'Web', config, 1);
    expect(store.getConfig('acme', 'web')).toEqual(config);
    expect(store.getConfig('acme', 'other')).toBeUndefined();
  });

  it('replaces an earlier config', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    store.saveConfig('acme', 'web', withConfig({ setupScript: 'make' }), 2);
    expect(store.getConfig('acme', 'web')?.setupScript).toBe('make');
  });

  it('refuses a setup script over 100,000 characters without echoing it', () => {
    const store = open();
    const secretLike = 'sk_live_' + 'x'.repeat(100_001);
    expect(() => store.saveConfig('acme', 'web', withConfig({ setupScript: secretLike }), 1))
      .toThrow(EnvironmentStoreError);
    try {
      store.saveConfig('acme', 'web', withConfig({ setupScript: secretLike }), 1);
    } catch (error) {
      expect((error as Error).message).not.toContain('sk_live_');
    }
    expect(store.getConfig('acme', 'web')).toBeUndefined();
  });

  it('accepts a setup script of exactly 100,000 characters and refuses instructions over 32,000', () => {
    const store = open();
    store.saveConfig('acme', 'web', withConfig({ setupScript: 'a'.repeat(100_000) }), 1);
    expect(() => store.saveConfig('acme', 'web', withConfig({ setupInstructions: 'b'.repeat(32_001) }), 2))
      .toThrow(EnvironmentStoreError);
  });

  it('refuses unknown keys and an invalid network policy', () => {
    const store = open();
    expect(() => store.saveConfig('acme', 'web', { ...config, extra: true } as unknown as EnvironmentConfig, 1))
      .toThrow(EnvironmentStoreError);
    expect(() => store.saveConfig(
      'acme',
      'web',
      withConfig({ buildNetwork: { internet: true, domains: 'everything', custom: [] } } as unknown as Partial<EnvironmentConfig>),
      1,
    )).toThrow(EnvironmentStoreError);
  });

  it('deleteEnvironment removes the config, variables, builds and blockers of that repository only', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    store.saveConfig('acme', 'api', config, 1);
    store.setVariable('acme', 'web', { name: 'DATABASE_URL', value: 'x', secret: false }, 1);
    store.saveBuild(build(store));
    store.recordBlocker('acme', 'web', 'run-1', { kind: 'login', message: 'Sign-in page' }, 1);
    store.setVariable('acme', 'api', { name: 'DATABASE_URL', value: 'y', secret: false }, 1);

    store.deleteEnvironment('ACME', 'Web');

    expect(store.getConfig('acme', 'web')).toBeUndefined();
    expect(store.listVariables('acme', 'web')).toEqual([]);
    expect(store.listBuilds('acme', 'web')).toEqual([]);
    expect(store.listBlockers('acme', 'web')).toEqual([]);
    expect(store.getConfig('acme', 'api')).toEqual(config);
    expect(store.readVariableValues('acme', 'api')).toEqual({ DATABASE_URL: 'y' });
  });
});

describe('variables', () => {
  it.each(['lower', '1ABC', 'A-B', 'A'.repeat(65), ''])('refuses the invalid name %j', (name) => {
    const store = open();
    expect(() => store.setVariable('acme', 'web', { name, value: 'v', secret: false }, 1)).toThrow(EnvironmentStoreError);
  });

  it.each(['PATH', 'HOME', 'HOSTNAME', 'FLOWCHECK_TOKEN', 'GIT_DIR', 'LD_PRELOAD', 'DOCKER_HOST'])(
    'refuses the reserved name %s',
    (name) => {
      const store = open();
      expect(() => store.setVariable('acme', 'web', { name, value: 'v', secret: false }, 1)).toThrow('reserved');
    },
  );

  it.each(['\n', '\r', '\0'])(
    'refuses a value containing %j for a secret or a plain variable and changes nothing',
    (character) => {
      const store = open();
      store.saveConfig('acme', 'web', config, 1);
      store.setVariable('acme', 'web', { name: 'API_KEY', value: 'hunter2', secret: true }, 1);
      const hash = store.configHash('acme', 'web');

      for (const secret of [true, false]) {
        for (const name of ['API_KEY', 'NEW_KEY']) {
          const attempt = `hunter2${character}rest`;
          let error: unknown;
          try {
            store.setVariable('acme', 'web', { name, value: attempt, secret }, 2);
          } catch (thrown) {
            error = thrown;
          }
          expect(error).toBeInstanceOf(EnvironmentStoreError);
          expect((error as Error).message).not.toContain('hunter2');
        }
      }

      expect(store.listVariables('acme', 'web')).toEqual([{ name: 'API_KEY', secret: true }]);
      expect(store.readVariableValues('acme', 'web')).toEqual({ API_KEY: 'hunter2' });
      expect(store.configHash('acme', 'web')).toBe(hash);
    },
  );

  it('refuses a new variable past the limit but still updates an existing one', () => {
    const store = open();
    for (let index = 0; index < MAX_VARIABLES; index += 1) {
      store.setVariable('acme', 'web', { name: `VAR_${index}`, value: 'a', secret: false }, 1);
    }
    expect(() => store.setVariable('acme', 'web', { name: 'ONE_MORE', value: 'a', secret: false }, 2))
      .toThrow(EnvironmentStoreError);
    store.setVariable('acme', 'web', { name: 'VAR_0', value: 'changed', secret: false }, 3);
    expect(store.readVariableValues('acme', 'web').VAR_0).toBe('changed');
    expect(store.listVariables('acme', 'web')).toHaveLength(MAX_VARIABLES);
  });

  it('lists secrets without their values and returns every value to the builder', () => {
    const store = open();
    store.setVariable('acme', 'web', { name: 'PUBLIC_URL', value: 'https://example.test', secret: false }, 1);
    store.setVariable('acme', 'web', { name: 'API_KEY', value: 'hunter2', secret: true }, 1);

    expect(store.listVariables('acme', 'web')).toEqual([
      { name: 'API_KEY', secret: true },
      { name: 'PUBLIC_URL', secret: false, value: 'https://example.test' },
    ]);
    expect(store.readVariableValues('acme', 'web')).toEqual({ API_KEY: 'hunter2', PUBLIC_URL: 'https://example.test' });
  });

  it('deleteVariable reports whether a variable was removed', () => {
    const store = open();
    store.setVariable('acme', 'web', { name: 'MODE', value: 'a', secret: false }, 1);
    expect(store.deleteVariable('acme', 'web', 'MODE')).toBe(true);
    expect(store.deleteVariable('acme', 'web', 'MODE')).toBe(false);
  });
});

describe('configHash', () => {
  it('does not change when setupInstructions or reviewNetwork change', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    const before = store.configHash('acme', 'web');
    store.saveConfig('acme', 'web', withConfig({
      setupInstructions: 'Different notes.',
      reviewNetwork: { internet: true, domains: 'all', custom: [] },
    }), 2);
    expect(store.configHash('acme', 'web')).toBe(before);
  });

  it('changes when the setup script, the build network or a variable changes', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    const before = store.configHash('acme', 'web');

    store.saveConfig('acme', 'web', withConfig({ setupScript: 'make' }), 2);
    const afterScript = store.configHash('acme', 'web');
    expect(afterScript).not.toBe(before);

    store.saveConfig('acme', 'web', withConfig({ setupScript: 'make', buildNetwork: { internet: false, domains: 'trusted', custom: [] } }), 3);
    expect(store.configHash('acme', 'web')).not.toBe(afterScript);

    store.saveConfig('acme', 'web', config, 4);
    store.setVariable('acme', 'web', { name: 'MODE', value: 'a', secret: false }, 4);
    const withVariable = store.configHash('acme', 'web');
    expect(withVariable).not.toBe(before);
    store.setVariable('acme', 'web', { name: 'MODE', value: 'b', secret: false }, 5);
    expect(store.configHash('acme', 'web')).not.toBe(withVariable);
  });

  it('changes when only a secret flag changes', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    store.setVariable('acme', 'web', { name: 'TOKEN', value: 'a', secret: false }, 1);
    const plain = store.configHash('acme', 'web');
    store.setVariable('acme', 'web', { name: 'TOKEN', value: 'a', secret: true }, 2);
    expect(store.configHash('acme', 'web')).not.toBe(plain);
  });

  it('does not depend on the order variables were added', () => {
    const store = open();
    store.saveConfig('acme', 'one', config, 1);
    store.saveConfig('acme', 'two', config, 1);
    store.setVariable('acme', 'one', { name: 'ALPHA', value: '1', secret: false }, 1);
    store.setVariable('acme', 'one', { name: 'BETA', value: '2', secret: true }, 1);
    store.setVariable('acme', 'two', { name: 'BETA', value: '2', secret: true }, 1);
    store.setVariable('acme', 'two', { name: 'ALPHA', value: '1', secret: false }, 1);
    expect(store.configHash('acme', 'one')).toBe(store.configHash('acme', 'two'));
  });

  it('refuses a repository without a config', () => {
    const store = open();
    expect(() => store.configHash('acme', 'web')).toThrow(EnvironmentStoreError);
  });

  it('changes when only the base sandbox image changes, with the config and variables untouched', () => {
    const store = open('open-greptile-flowcheck:driver-v1');
    store.saveConfig('acme', 'web', config, 1);
    store.setVariable('acme', 'web', { name: 'MODE', value: 'a', secret: false }, 1);
    const before = store.configHash('acme', 'web');
    expect(reopen('open-greptile-flowcheck:driver-v2').configHash('acme', 'web')).not.toBe(before);
  });

  it('defaults to the current sandbox image, so an explicitly passed equal name hashes the same', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    const before = store.configHash('acme', 'web');
    expect(store.baseImage).toBe(SANDBOX_IMAGE);
    expect(reopen(SANDBOX_IMAGE).configHash('acme', 'web')).toBe(before);
  });
});

describe('base image identity across store instances', () => {
  it('a new runtime identity stops matching an old build but keeps that record readable, and a match reuses it', () => {
    const old = open('open-greptile-flowcheck:driver-v1');
    old.saveConfig('acme', 'web', config, 1);
    old.setVariable('acme', 'web', { name: 'MODE', value: 'a', secret: false }, 1);
    const oldHash = old.configHash('acme', 'web');
    const oldSimulation = old.simulationHash('acme', 'web');
    old.saveBuild(build(old, { id: 'old', image: 'open-greptile-flowcheck-env:old' }));
    expect(old.currentBuild('acme', 'web')?.id).toBe('old');

    const next = reopen('open-greptile-flowcheck:driver-v2');
    expect(next.getConfig('acme', 'web')).toEqual(config);
    expect(next.configHash('acme', 'web')).not.toBe(oldHash);
    expect(next.simulationHash('acme', 'web')).not.toBe(oldSimulation);
    expect(next.currentBuild('acme', 'web')).toBeUndefined();
    expect(next.getBuild('old')).toMatchObject({
      configHash: oldHash,
      status: 'succeeded',
      image: 'open-greptile-flowcheck-env:old',
    });
    expect(next.listBuilds('acme', 'web').map((item) => item.id)).toEqual(['old']);

    const matched = reopen('open-greptile-flowcheck:driver-v1');
    expect(matched.configHash('acme', 'web')).toBe(oldHash);
    expect(matched.currentBuild('acme', 'web')?.id).toBe('old');
  });

  it('a build made under the new identity matches only that identity', () => {
    const old = open('open-greptile-flowcheck:driver-v1');
    old.saveConfig('acme', 'web', config, 1);
    old.saveBuild(build(old, { id: 'old', startedAt: 1 }));

    const next = reopen('open-greptile-flowcheck:driver-v2');
    next.saveBuild(build(next, { id: 'new', startedAt: 2 }));
    expect(next.currentBuild('acme', 'web')?.id).toBe('new');
    expect(reopen('open-greptile-flowcheck:driver-v1').currentBuild('acme', 'web')?.id).toBe('old');
  });
});

describe('simulationHash', () => {
  it('changes when setupInstructions change, unlike configHash', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    const simulationBefore = store.simulationHash('acme', 'web');
    const configBefore = store.configHash('acme', 'web');
    store.saveConfig('acme', 'web', withConfig({ setupInstructions: 'Different notes.' }), 2);
    expect(store.simulationHash('acme', 'web')).not.toBe(simulationBefore);
    expect(store.configHash('acme', 'web')).toBe(configBefore);
  });

  it('keeps the same value when only reviewNetwork changes, so the image is not rebuilt', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    const before = store.simulationHash('acme', 'web');
    store.saveBuild(build(store, { id: 'kept', startedAt: 1 }));
    store.saveConfig('acme', 'web', withConfig({ reviewNetwork: { internet: true, domains: 'all', custom: [] } }), 2);
    expect(store.simulationHash('acme', 'web')).toBe(before);
    expect(store.currentBuild('acme', 'web')?.id).toBe('kept');
  });

  it('changes when the build config changes', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    const before = store.simulationHash('acme', 'web');
    store.saveConfig('acme', 'web', withConfig({ setupScript: 'make' }), 2);
    expect(store.simulationHash('acme', 'web')).not.toBe(before);
    const afterScript = store.simulationHash('acme', 'web');
    store.setVariable('acme', 'web', { name: 'MODE', value: 'a', secret: false }, 3);
    expect(store.simulationHash('acme', 'web')).not.toBe(afterScript);
  });

  it('matches owner and repo without case and refuses a repository without a config', () => {
    const store = open();
    store.saveConfig('Acme', 'Web', config, 1);
    expect(store.simulationHash('acme', 'web')).toBe(store.simulationHash('ACME', 'WEB'));
    expect(() => store.simulationHash('acme', 'api')).toThrow(EnvironmentStoreError);
  });
});

describe('builds', () => {
  it('lists builds newest first and caps the limit', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    store.saveBuild(build(store, { id: 'a', startedAt: 1 }));
    store.saveBuild(build(store, { id: 'b', startedAt: 3 }));
    store.saveBuild(build(store, { id: 'c', startedAt: 2 }));
    expect(store.listBuilds('ACME', 'web').map((item) => item.id)).toEqual(['b', 'c', 'a']);
    expect(store.listBuilds('acme', 'web', 2).map((item) => item.id)).toEqual(['b', 'c']);
  });

  it('keeps the image and finish time only when the build has them', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    store.saveBuild(build(store, { id: 'running', status: 'building', image: undefined, finishedAt: undefined }));
    const [saved] = store.listBuilds('acme', 'web');
    expect(saved.image).toBeUndefined();
    expect(saved.finishedAt).toBeUndefined();
    expect(saved.commit).toBe('abc123');
  });

  it('currentBuild returns the newest succeeded build for the current hash', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    expect(store.currentBuild('acme', 'web')).toBeUndefined();

    store.saveBuild(build(store, { id: 'ok', startedAt: 1 }));
    store.saveBuild(build(store, { id: 'failed', startedAt: 2, status: 'failed' }));
    expect(store.currentBuild('acme', 'web')?.id).toBe('ok');
  });

  it('currentBuild ignores builds made from an earlier config', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    store.saveBuild(build(store, { id: 'old', startedAt: 1 }));

    store.saveConfig('acme', 'web', withConfig({ setupScript: 'make' }), 2);
    expect(store.currentBuild('acme', 'web')).toBeUndefined();

    store.saveBuild(build(store, { id: 'new', startedAt: 3 }));
    expect(store.currentBuild('acme', 'web')?.id).toBe('new');
  });

  it('currentBuild returns undefined when there is no config', () => {
    const store = open();
    expect(store.currentBuild('acme', 'web')).toBeUndefined();
  });

  it('currentBuild skips a build whose image was cleared', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    store.saveBuild(build(store, { id: 'a', startedAt: 1 }));
    store.saveBuild(build(store, { id: 'b', startedAt: 2 }));
    store.clearImage('b');
    expect(store.currentBuild('acme', 'web')?.id).toBe('a');
    expect(store.getBuild('b')?.image).toBeUndefined();
    expect(store.getBuild('b')?.status).toBe('succeeded');
  });

  it('snapshots lists succeeded builds that still hold an image, newest first', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    store.saveBuild(build(store, { id: 'a', startedAt: 1, image: 'open-greptile-flowcheck-env:a' }));
    store.saveBuild(build(store, { id: 'b', startedAt: 2, image: 'open-greptile-flowcheck-env:b' }));
    store.saveBuild(build(store, { id: 'c', startedAt: 3, status: 'failed', image: undefined }));
    store.clearImage('a');
    expect(store.snapshots('acme', 'web')).toEqual([{ id: 'b', image: 'open-greptile-flowcheck-env:b' }]);
  });

  it('buildsWithStatus lists builds in that status, oldest first', () => {
    const store = open();
    store.saveConfig('acme', 'web', config, 1);
    store.saveBuild(build(store, { id: 'late', startedAt: 5, status: 'building' }));
    store.saveBuild(build(store, { id: 'early', startedAt: 2, status: 'building' }));
    store.saveBuild(build(store, { id: 'done', startedAt: 1 }));
    expect(store.buildsWithStatus('building').map((item) => item.id)).toEqual(['early', 'late']);
  });
});

describe('blockers', () => {
  const blocker = { kind: 'missing_variable' as const, message: 'DATABASE_URL is not set' };

  it('records a new blocker as open with count 1', () => {
    const store = open();
    const recorded = store.recordBlocker('acme', 'web', 'run-1', blocker, 100);
    expect(recorded).toMatchObject({ runId: 'run-1', kind: 'missing_variable', status: 'open', firstSeenAt: 100, lastSeenAt: 100, count: 1 });
    expect(store.listBlockers('acme', 'web')).toEqual([recorded]);
  });

  it('a repeated blocker raises its count and last-seen time and keeps its first-seen time', () => {
    const store = open();
    const first = store.recordBlocker('acme', 'web', 'run-1', blocker, 100);
    const again = store.recordBlocker('ACME', 'Web', 'run-2', blocker, 200);
    expect(again.id).toBe(first.id);
    expect(again).toMatchObject({ runId: 'run-2', count: 2, firstSeenAt: 100, lastSeenAt: 200 });
    expect(store.listBlockers('acme', 'web')).toHaveLength(1);
  });

  it('a different message is a different blocker', () => {
    const store = open();
    store.recordBlocker('acme', 'web', 'run-1', blocker, 100);
    store.recordBlocker('acme', 'web', 'run-1', { kind: 'missing_variable', message: 'API_KEY is not set' }, 100);
    expect(store.listBlockers('acme', 'web')).toHaveLength(2);
  });

  it('a repeated resolved blocker reopens', () => {
    const store = open();
    const first = store.recordBlocker('acme', 'web', 'run-1', blocker, 100);
    expect(store.setBlockerStatus(first.id, 'resolved')).toBe(true);
    const reopened = store.recordBlocker('acme', 'web', 'run-2', blocker, 200);
    expect(reopened.status).toBe('open');
    expect(reopened.count).toBe(2);
  });

  it('a repeated skipped blocker stays skipped but still counts', () => {
    const store = open();
    const first = store.recordBlocker('acme', 'web', 'run-1', blocker, 100);
    store.setBlockerStatus(first.id, 'skipped');
    const again = store.recordBlocker('acme', 'web', 'run-2', blocker, 200);
    expect(again).toMatchObject({ status: 'skipped', count: 2, lastSeenAt: 200 });
  });

  it('setBlockerStatus returns false for an unknown id', () => {
    const store = open();
    expect(store.setBlockerStatus('missing', 'resolved')).toBe(false);
  });
});
