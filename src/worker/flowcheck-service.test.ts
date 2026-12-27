import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { FlowcheckService } from './flowcheck-service.ts';
import { SandboxImage } from '../flowcheck/sandbox/image.ts';
import type { EnvironmentConfig, FlowcheckRun, JourneyReport } from '../flowcheck/types.ts';

const execute = promisify(execFile);
const roots: string[] = [];
const network = { internet: false, domains: 'trusted' as const, custom: [] };
const environment: EnvironmentConfig = {
  setupScript: 'npm ci', setupInstructions: 'npm start', buildNetwork: network, reviewNetwork: network,
};
const job = {
  id: 'job', generation: 1, owner: 'acme', repo: 'web', number: 17,
  head: '', installationId: 1, status: 'running' as const, createdAt: 100,
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function root() {
  const path = await mkdtemp(join(tmpdir(), 'flowcheck-service-test-'));
  roots.push(path);
  return path;
}

function serviceAt(
  path: string,
  options: {
    resolvePull?: ConstructorParameters<typeof FlowcheckService>[0]['resolvePull'];
    runJourneys?: ConstructorParameters<typeof FlowcheckService>[0]['runJourneys'];
    runScripted?: ConstructorParameters<typeof FlowcheckService>[0]['runScripted'];
  } = {},
) {
  return new FlowcheckService({
    root: path,
    sandbox: new SandboxImage(),
    now: () => 1_000,
    ...options,
  });
}

async function gitRepository(path: string) {
  const repository = join(path, 'repo');
  await execute('git', ['init', repository]);
  await execute('git', ['-C', repository, 'config', 'user.email', 'flowcheck@example.test']);
  await execute('git', ['-C', repository, 'config', 'user.name', 'Flowcheck Test']);
  await execute('git', ['-C', repository, 'commit', '--allow-empty', '-m', 'base']);
  const { stdout } = await execute('git', ['-C', repository, 'rev-parse', 'HEAD']);
  return { repository, head: stdout.trim() };
}

async function commitFile(repository: string, path: string, text: string, message: string): Promise<string> {
  const target = join(repository, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text);
  await execute('git', ['-C', repository, 'add', path]);
  await execute('git', ['-C', repository, 'commit', '-m', message]);
  const { stdout } = await execute('git', ['-C', repository, 'rev-parse', 'HEAD']);
  return stdout.trim();
}

/**
 * A repository whose base branch moved on after the pull request branched off. `mergeBase` is the
 * commit the pull request branched from, `head` its own commit, and `policyTip` the current base
 * tip — the only commit carrying the Flowcheck config. The pull request changes `app.ts` line 1;
 * the base branch later changes `app.ts` line 2, adds `policy.ts`, and adds the config. Diffing
 * the head against the base tip would therefore report line 2 as changed, which the pull request
 * never touched.
 */
async function divergedRepository(path: string) {
  const repository = join(path, 'diverged');
  await execute('git', ['init', '--initial-branch=main', repository]);
  await execute('git', ['-C', repository, 'config', 'user.email', 'flowcheck@example.test']);
  await execute('git', ['-C', repository, 'config', 'user.name', 'Flowcheck Test']);
  const mergeBase = await commitFile(repository, 'app.ts', 'export const total = 1;\nexport const other = 1;\n', 'base');
  await execute('git', ['-C', repository, 'checkout', '-b', 'pull']);
  const head = await commitFile(repository, 'app.ts', 'export const total = 2;\nexport const other = 1;\n', 'pr changes the total');
  await execute('git', ['-C', repository, 'checkout', 'main']);
  await commitFile(repository, 'app.ts', 'export const total = 1;\nexport const other = 5;\n', 'base branch changes another line');
  await commitFile(repository, 'policy.ts', 'export const policy = true;\n', 'base branch adds policy');
  const policyTip = await commitFile(repository, join('.opengreptile', 'flowcheck.json'), JSON.stringify({
    enabled: true,
    setup: { start: 'npm start', readyUrl: 'http://localhost:3000' },
  }), 'base declares flowcheck config');
  return { repository, mergeBase, head, policyTip };
}

function journeyReport(): JourneyReport {
  return {
    journeys: [{
      journeyId: 'account-home', title: 'Account home', origin: 'custom', status: 'passed',
      steps: [{ action: 'Open account home', checks: [{ text: 'Account heading is visible', status: 'passed' }] }],
      captions: [], durationMs: 12,
    }],
    findings: [], blockers: [], attempts: 1,
  };
}

function savedBuild(service: FlowcheckService, at: number) {
  service.environments.saveConfig('acme', 'web', environment, at);
  service.environments.saveBuild({
    id: 'build-current', owner: 'acme', repo: 'web',
    configHash: service.environments.configHash('acme', 'web'), commit: 'a'.repeat(40),
    status: 'succeeded', image: 'flowcheck-snapshot:test', log: '', startedAt: at, finishedAt: at,
  });
}

/**
 * A scripted runner double that models the legacy result the real runner returns for a repository
 * with no base-revision flowcheck config: 'skipped' with reason 'no_config'.
 */
async function scriptedNoConfig(): Promise<FlowcheckRun> {
  return { ...legacyRun(), status: 'skipped', reason: 'no_config' };
}

function legacyRun(overrides: Partial<FlowcheckRun> = {}): FlowcheckRun {
  return {
    id: 'run-scripted', owner: 'acme', repo: 'web', number: 17, head: 'b'.repeat(40),
    status: 'running', flowCount: 0, passedCount: 0, failedCount: 0, startedAt: 100,
    trigger: 'manual', ...overrides,
  };
}

describe('FlowcheckService durable execution', () => {
  it('persists the merged journey-only result over the real scripted no-config result', async () => {
    const path = await root();
    const { repository, head } = await gitRepository(path);
    const service = serviceAt(join(path, 'state'), {
      runJourneys: async () => ({ status: 'passed', report: journeyReport() }),
      runScripted: scriptedNoConfig,
    });
    savedBuild(service, 100);
    service.settings.saveOverrides('acme/web', { enabled: true }, 101);

    const run = await service.run({
      job: { ...job, head }, repositoryPath: repository,
      baseSha: head, diffBaseSha: head, headSha: head, trigger: 'manual', posting: false,
    });

    expect(run).toMatchObject({ status: 'passed', flowCount: 1, passedCount: 1, failedCount: 0, report: journeyReport() });
    expect(run.reason).toBeUndefined();
    expect(service.store.loadRun(run.id)).toEqual(run);
    service.close();
  });

  it('adds scripted and journey counts into one stored run and keeps the worse status', async () => {
    const path = await root();
    const { repository, head } = await gitRepository(path);
    const service = serviceAt(join(path, 'state'), {
      runJourneys: async () => {
        const [first] = journeyReport().journeys;
        const report: JourneyReport = {
          ...journeyReport(),
          journeys: [
            { ...first, status: 'failed', problem: 'heading missing' },
            { ...first, journeyId: 'cart', title: 'Cart', status: 'passed' },
          ],
        };
        return { status: 'failed', report };
      },
      runScripted: async () => legacyRun({
        id: 'run-scripted', status: 'passed', flowCount: 2, passedCount: 2,
      }),
    });
    savedBuild(service, 100);
    service.settings.saveOverrides('acme/web', { enabled: true }, 101);

    const run = await service.run({
      job: { ...job, head }, repositoryPath: repository,
      baseSha: head, diffBaseSha: head, headSha: head, trigger: 'manual', posting: false,
    });

    expect(run).toMatchObject({ status: 'failed', flowCount: 4, passedCount: 3, failedCount: 1 });
    // One row, not one per pass.
    expect(service.store.listRuns({ owner: 'acme', repo: 'web', number: 17 })).toHaveLength(1);
    expect(service.store.loadRun(run.id)).toEqual(run);
    service.close();
  });

  it('skips with an actionable reason when neither a config nor a journey pass is available', async () => {
    const path = await root();
    const { repository, head } = await gitRepository(path);
    const service = serviceAt(join(path, 'state'), { runScripted: scriptedNoConfig });

    const run = await service.run({
      job: { ...job, head }, repositoryPath: repository,
      baseSha: head, diffBaseSha: head, headSha: head, trigger: 'manual', posting: false,
    });

    expect(run).toMatchObject({ status: 'skipped', reason: 'no_environment' });
    expect(service.store.loadRun(run.id)).toMatchObject({ status: 'skipped', reason: 'no_environment' });
    service.close();
  });

  it('reads the trusted config from the base branch tip while diffing from the merge base', async () => {
    const path = await root();
    const repo = await divergedRepository(path);
    // The real scripted runner, no double: the config file exists only on the policy tip, so the
    // run's own stored reason shows which ref supplied it. No flow exists there, so the run stops
    // before any sandbox work.
    const service = serviceAt(join(path, 'state'));
    service.settings.saveOverrides('acme/web', { enabled: true }, 101);

    const fromPolicy = await service.run({
      job: { ...job, head: repo.head },
      repositoryPath: repo.repository,
      baseSha: repo.policyTip,
      diffBaseSha: repo.mergeBase,
      headSha: repo.head,
      trigger: 'manual',
      posting: false,
    });
    // The base tip holds the config, so the runner got past "no config" and found no flows.
    expect(fromPolicy).toMatchObject({ status: 'skipped', reason: 'no_flows' });

    const fromMergeBase = await service.run({
      job: { ...job, head: repo.head },
      repositoryPath: repo.repository,
      baseSha: repo.mergeBase,
      diffBaseSha: repo.mergeBase,
      headSha: repo.head,
      trigger: 'manual',
      posting: false,
    });
    // Without the policy tip there is no config and no environment behind it.
    expect(fromMergeBase).toMatchObject({ status: 'skipped', reason: 'no_environment' });
    service.close();
  });

  it('keeps the durable aggregate running while a pass is outstanding and stores one combined row', async () => {
    const path = await root();
    const repo = await divergedRepository(path);
    const gate = Promise.withResolvers<void>();
    const journeyStarted = Promise.withResolvers<void>();
    const service = serviceAt(join(path, 'state'), {
      runJourneys: async () => {
        journeyStarted.resolve();
        await gate.promise;
        const [first] = journeyReport().journeys;
        return {
          status: 'failed',
          report: { ...journeyReport(), journeys: [{ ...first, status: 'failed', problem: 'heading missing' }] },
        };
      },
    });
    savedBuild(service, 100);
    service.settings.saveOverrides('acme/web', { enabled: true }, 101);
    const observed: FlowcheckRun[] = [];

    // The real scripted runner: the policy tip carries a config but no flow, so it reaches its own
    // terminal 'no_flows' result before the journey pass starts. With the service composing the
    // passes, that result must not reach the shared row.
    const pending = service.run({
      job: { ...job, head: repo.head },
      repositoryPath: repo.repository,
      baseSha: repo.policyTip,
      diffBaseSha: repo.mergeBase,
      headSha: repo.head,
      trigger: 'manual',
      posting: false,
      onUpdate: (run) => { observed.push(run); },
    });
    await journeyStarted.promise;

    const [during] = service.store.listRuns({ owner: 'acme', repo: 'web', number: 17 });
    expect(during).toMatchObject({ status: 'running', flowCount: 0, passedCount: 0, failedCount: 0, trigger: 'manual' });
    expect(during.finishedAt).toBeUndefined();
    expect(observed.map((run) => run.status)).toEqual(['running']);

    gate.resolve();
    const merged = await pending;
    expect(merged).toMatchObject({
      id: during.id, status: 'failed', flowCount: 1, passedCount: 0, failedCount: 1, finishedAt: 1_000,
    });
    // Both passes, one row: the scripted 'no_flows' pass adds nothing to the journey's counts.
    expect(service.store.listRuns({ owner: 'acme', repo: 'web', number: 17 })).toHaveLength(1);
    expect(service.store.loadRun(during.id)).toEqual(merged);
    expect(observed.map((run) => run.status)).toEqual(['running', 'failed']);
    service.close();
  });

  it('terminalizes a cancelled simulation run once and keeps its hash after a pass is released', async () => {
    const path = await root();
    const repo = await divergedRepository(path);
    const gate = Promise.withResolvers<void>();
    const journeyStarted = Promise.withResolvers<void>();
    const service = serviceAt(join(path, 'state'), {
      runJourneys: async () => {
        journeyStarted.resolve();
        await gate.promise;
        throw new Error('pass stopped');
      },
    });
    savedBuild(service, 100);
    const controller = new AbortController();
    const observed: FlowcheckRun[] = [];
    const pending = service.run({
      job: { ...job, head: repo.head },
      repositoryPath: repo.repository,
      baseSha: repo.policyTip,
      diffBaseSha: repo.mergeBase,
      headSha: repo.head,
      trigger: 'simulation',
      simulationConfigHash: 'hash-7',
      posting: false,
      signal: controller.signal,
      onUpdate: (run) => { observed.push(run); },
    });
    await journeyStarted.promise;
    controller.abort();
    gate.resolve();

    const cancelled = await pending;
    expect(cancelled).toMatchObject({
      status: 'error', reason: 'cancelled', simulationConfigHash: 'hash-7', finishedAt: 1_000, flowCount: 0,
    });
    expect(service.store.listRuns({ owner: 'acme', repo: 'web', number: 17 })).toHaveLength(1);
    expect(service.store.loadRun(cancelled.id)).toEqual(cancelled);
    expect(observed.map((run) => run.status)).toEqual(['running', 'error']);
    service.close();
  });

  it('does not start an event run for a rule that only the base branch change would satisfy', async () => {
    const path = await root();
    const repo = await divergedRepository(path);
    const service = serviceAt(join(path, 'state'), {
      runScripted: async (input) => ({ ...legacyRun(), id: input.runId ?? 'run-scripted', status: 'passed', flowCount: 1, passedCount: 1 }),
    });
    // The one rule matches a file only the base branch touched; the merge base cannot see it.
    service.settings.saveOverrides('acme/web', {
      enabled: true,
      when: 'sometimes',
      rules: [{ id: 'base-only', name: 'base only', branches: [], labels: [], authors: [], paths: ['policy.ts'] }],
    }, 101);

    const skipped = await service.run({
      job: { ...job, head: repo.head },
      repositoryPath: repo.repository,
      baseSha: repo.policyTip,
      diffBaseSha: repo.mergeBase,
      headSha: repo.head,
      event: 'synchronize',
      posting: false,
    });
    expect(skipped).toMatchObject({ status: 'skipped', reason: 'no_rule_matched' });
    expect(skipped.flowCount).toBe(0);

    // The same rule for the file the pull request did change does start the run.
    service.settings.saveOverrides('acme/web', {
      enabled: true,
      when: 'sometimes',
      rules: [{ id: 'pr-file', name: 'pr file', branches: [], labels: [], authors: [], paths: ['app.ts'] }],
    }, 102);
    const ran = await service.run({
      job: { ...job, head: repo.head },
      repositoryPath: repo.repository,
      baseSha: repo.policyTip,
      diffBaseSha: repo.mergeBase,
      headSha: repo.head,
      event: 'synchronize',
      posting: false,
    });
    expect(ran.status).toBe('passed');
    service.close();
  });


  it('retains only the newest durable pull event for a PR head across service restart', async () => {
    const path = join(await root(), 'state');
    const service = serviceAt(path);
    service.recordPullEvent({ owner: 'Acme', repo: 'Web', number: 4, head: 'sha', event: 'synchronize', sourceAt: 20 });
    service.recordPullEvent({ owner: 'acme', repo: 'web', number: 4, head: 'sha', event: 'opened', sourceAt: 10 });
    service.close();

    const restarted = serviceAt(path);
    expect(restarted.eventFor('ACME', 'WEB', 4, 'sha')).toBe('synchronize');
    restarted.close();
  });

  it('terminalizes persisted running rows on restart without changing finished rows', async () => {
    const path = join(await root(), 'state');
    const service = serviceAt(path);
    const running: FlowcheckRun = {
      id: 'run-running', owner: 'acme', repo: 'web', number: 7, head: 'sha', status: 'running',
      flowCount: 0, passedCount: 0, failedCount: 0, startedAt: 50, trigger: 'manual',
    };
    const finished = { ...running, id: 'run-finished', status: 'passed' as const, finishedAt: 55 };
    service.store.saveRun(running);
    service.store.saveRun(finished);
    service.close();

    const restarted = serviceAt(path);
    restarted.recover();
    expect(restarted.store.loadRun(running.id)).toMatchObject({ status: 'error', reason: 'worker_restarted', finishedAt: expect.any(Number) });
    expect(restarted.store.loadRun(finished.id)).toEqual(finished);
    // A second call is a no-op, not a second sweep that would stamp a later timestamp.
    restarted.recover();
    expect(restarted.store.loadRun(running.id)?.finishedAt).toBe(1_000);
    restarted.close();
  });

  it('atomically reserves one simulation batch, refuses the next, and keeps the hash on failure', async () => {
    const path = join(await root(), 'state');
    const allReservationsFailed = Promise.withResolvers<void>();
    let resolvedPulls = 0;
    const service = serviceAt(path, {
      resolvePull: async () => {
        resolvedPulls += 1;
        if (resolvedPulls === 3) allReservationsFailed.resolve();
        throw new Error('pull unavailable');
      },
    });
    savedBuild(service, 100);
    const hash = service.environments.simulationHash('acme', 'web');
    const results = await Promise.allSettled([
      service.startSimulations('acme', 'web', [1, 2, 3]),
      service.startSimulations('acme', 'web', [4, 5, 6]),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const refusal = results.find((result) => result.status === 'rejected');
    expect(refusal).toMatchObject({ reason: expect.objectContaining({ code: 'simulation_limit' }) });
    await allReservationsFailed.promise;
    // The third failure is saved just after its resolver rejects; poll the durable row, not a clock.
    await expect.poll(() => service.store.listSimulations('acme', 'web', hash).filter((run) => run.status === 'error').length).toBe(3);
    const runs = service.store.listSimulations('acme', 'web', hash);
    expect(runs).toHaveLength(3);
    expect(runs.every((run) => run.status === 'error' && run.simulationConfigHash === hash)).toBe(true);
    service.close();
  });

  it('refuses simulations without a matching build and reserves nothing', async () => {
    const path = join(await root(), 'state');
    const service = serviceAt(path, { resolvePull: async () => { throw new Error('must not resolve'); } });
    service.environments.saveConfig('acme', 'web', environment, 100);

    await expect(service.startSimulations('acme', 'web', [1])).rejects.toMatchObject({ code: 'build_needed' });
    await expect(service.startSimulations('acme', 'web', [1, 2, 3, 4, 5, 6])).rejects.toMatchObject({ code: 'simulation_limit' });
    expect(service.store.listRuns({ owner: 'acme', repo: 'web' })).toEqual([]);
    service.close();
  });

  it('persists the running row before resolving and reports running then terminal in order once', async () => {
    const path = join(await root(), 'state');
    const deferred = Promise.withResolvers<never>();
    const service = serviceAt(path, { resolvePull: () => deferred.promise });
    const observed: FlowcheckRun[] = [];
    const terminal = Promise.withResolvers<FlowcheckRun>();
    const onUpdate = (run: FlowcheckRun) => {
      observed.push(run);
      if (run.status !== 'running') terminal.resolve(run);
    };

    const id = await service.startRun({ owner: 'acme', repo: 'web', number: 17, trigger: 'manual', onUpdate });

    expect(service.store.loadRun(id)).toMatchObject({ status: 'running', trigger: 'manual', startedAt: 1_000 });
    await expect.poll(() => observed.map((run) => run.status)).toEqual(['running']);
    deferred.reject(new Error('pull unavailable'));
    await terminal.promise;

    expect(observed.map((run) => run.status)).toEqual(['running', 'error']);
    expect(service.store.loadRun(id)).toMatchObject({ status: 'error', reason: 'pull_resolution_failed', finishedAt: 1_000 });
    service.close();
  });

  it('starts one run for a redelivered comment id and does not start a second execution', async () => {
    const path = join(await root(), 'state');
    let resolutions = 0;
    const service = serviceAt(path, {
      resolvePull: async () => {
        resolutions += 1;
        throw new Error('pull unavailable');
      },
    });
    const terminal = Promise.withResolvers<string>();
    const first = await service.startRun({
      owner: 'acme', repo: 'web', number: 17, trigger: 'comment', commentId: '9001',
      onUpdate: (run) => { if (run.status !== 'running') terminal.resolve(run.id); },
    });
    const second = await service.startRun({ owner: 'acme', repo: 'web', number: 17, trigger: 'comment', commentId: '9001' });
    expect(await terminal.promise).toBe(first);

    expect(second).toBe(first);
    expect(resolutions).toBe(1);
    expect(service.store.listRuns({ owner: 'acme', repo: 'web', number: 17 })).toHaveLength(1);
    expect(service.store.loadRun(first)?.status).toBe('error');
    service.close();
  });

  it('keeps saved new settings and environment when migrating legacy values, then strips the old property', async () => {
    const path = join(await root(), 'state');
    const service = serviceAt(path);
    service.settings.saveOverrides('acme/web', { enabled: false }, 200);
    service.environments.saveConfig('acme', 'web', { ...environment, setupScript: 'saved setup' }, 201);
    const legacyDb = new DatabaseSync(':memory:');
    legacyDb.exec('CREATE TABLE repositories (name TEXT PRIMARY KEY, settings TEXT NOT NULL)');
    legacyDb.prepare('INSERT INTO repositories VALUES (?, ?)').run('acme/web', JSON.stringify({
      owner: 'acme', repo: 'web', mode: 'preview', flowcheck: { enabled: true, install: 'legacy install', start: 'legacy start', network: 'open' },
    }));

    service.migrateLegacySettings(legacyDb);
    const stored = legacyDb.prepare('SELECT settings FROM repositories WHERE name = ?').get('acme/web') as { settings: string };
    expect(JSON.parse(stored.settings)).not.toHaveProperty('flowcheck');
    expect(JSON.parse(stored.settings)).toMatchObject({ owner: 'acme', repo: 'web', mode: 'preview' });
    expect(service.settings.getOverrides('acme/web')).toEqual({ enabled: false });
    expect(service.environments.getConfig('acme', 'web')?.setupScript).toBe('saved setup');
    legacyDb.close();
    service.close();
  });

  it('converts legacy values when nothing is saved and strips the old property', async () => {
    const path = join(await root(), 'state');
    const service = serviceAt(path);
    const legacyDb = new DatabaseSync(':memory:');
    legacyDb.exec('CREATE TABLE repositories (name TEXT PRIMARY KEY, settings TEXT NOT NULL)');
    legacyDb.prepare('INSERT INTO repositories VALUES (?, ?)').run('acme/web', JSON.stringify({
      owner: 'acme', repo: 'web',
      flowcheck: { enabled: true, install: 'npm ci', start: 'npm start', readyUrl: 'http://localhost:3000', network: 'none' },
    }));
    legacyDb.prepare('INSERT INTO repositories VALUES (?, ?)').run('acme/plain', JSON.stringify({ owner: 'acme', repo: 'plain' }));

    service.migrateLegacySettings(legacyDb);

    expect(service.settings.getOverrides('acme/web')).toEqual({ enabled: true });
    expect(service.environments.getConfig('acme', 'web')).toEqual({
      setupScript: 'npm ci',
      setupInstructions: 'npm start\nhttp://localhost:3000',
      buildNetwork: network,
      reviewNetwork: network,
    });
    const rows = legacyDb.prepare('SELECT name, settings FROM repositories ORDER BY name').all() as Array<{ name: string; settings: string }>;
    expect(rows.map((row) => row.name)).toEqual(['acme/plain', 'acme/web']);
    expect(rows.every((row) => !Object.hasOwn(JSON.parse(row.settings), 'flowcheck'))).toBe(true);
    legacyDb.close();
    service.close();
  });

  it('leaves a row untouched when its legacy settings cannot be converted', async () => {
    const path = join(await root(), 'state');
    const service = serviceAt(path);
    const legacyDb = new DatabaseSync(':memory:');
    legacyDb.exec('CREATE TABLE repositories (name TEXT PRIMARY KEY, settings TEXT NOT NULL)');
    const original = JSON.stringify({ owner: 'acme', repo: 'web', flowcheck: { install: 'x'.repeat(3000) } });
    legacyDb.prepare('INSERT INTO repositories VALUES (?, ?)').run('acme/web', original);

    service.migrateLegacySettings(legacyDb);

    const stored = legacyDb.prepare('SELECT settings FROM repositories WHERE name = ?').get('acme/web') as { settings: string };
    expect(stored.settings).toBe(original);
    expect(service.settings.getOverrides('acme/web')).toEqual({});
    legacyDb.close();
    service.close();
  });
});
