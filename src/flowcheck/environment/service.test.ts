import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DockerExec } from '../sandbox/image.ts';
import type { EnvironmentBuild, EnvironmentConfig } from '../types.ts';
import type { BuildEnvironmentInput } from './build.ts';
import { EnvironmentService, EnvironmentServiceError, type CheckoutFn } from './service.ts';
import { EnvironmentStore } from './store.ts';

const COMMIT = 'a'.repeat(40);

const config = {
  setupScript: 'npm ci',
  setupInstructions: 'Start with npm start.',
  buildNetwork: { internet: false, domains: 'trusted', custom: [] },
  reviewNetwork: { internet: false, domains: 'trusted', custom: [] },
} as EnvironmentConfig;

type Hold = (input: BuildEnvironmentInput) => Promise<void>;

let dir: string;
let db: DatabaseSync | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'environment-service-'));
});

afterEach(() => {
  db?.close();
  db = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function fakeDocker(imageRmFails = false) {
  const calls: string[][] = [];
  const exec: DockerExec = async (args) => {
    calls.push(args);
    if (imageRmFails && args[0] === 'image' && args[1] === 'rm') {
      return { code: 1, stdout: '', stderr: 'boom' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const removed = () => calls.filter((args) => args[0] === 'image' && args[1] === 'rm').map((args) => args[2]);
  return { exec, removed };
}

function fakeBuild(hold?: Hold) {
  const inputs: BuildEnvironmentInput[] = [];
  let running = 0;
  let peak = 0;
  const build = async (input: BuildEnvironmentInput): Promise<EnvironmentBuild> => {
    inputs.push(input);
    running += 1;
    peak = Math.max(peak, running);
    try {
      await hold?.(input);
    } finally {
      running -= 1;
    }
    const status = input.signal?.aborted ? 'cancelled' : 'succeeded';
    const startedAt = input.now?.() ?? 0;
    return {
      id: input.id ?? 'missing',
      owner: input.owner,
      repo: input.repo,
      configHash: input.configHash,
      commit: input.commit,
      status,
      ...(status === 'succeeded' ? { image: `open-greptile-flowcheck-env:${input.owner}-${input.repo}-${input.id}` } : {}),
      log: '',
      startedAt,
      finishedAt: startedAt,
    };
  };
  return { build, inputs, peak: () => peak };
}

function harness(options: { hold?: Hold; checkout?: CheckoutFn; ensure?: () => Promise<void>; imageRmFails?: boolean } = {}) {
  db = new DatabaseSync(join(dir, 'flowcheck.sqlite'));
  const store = new EnvironmentStore(db);
  store.saveConfig('acme', 'web', config, 1);
  store.setVariable('acme', 'web', { name: 'API_TOKEN', value: 's3cr3t', secret: true }, 1);
  const docker = fakeDocker(options.imageRmFails);
  const build = fakeBuild(options.hold);
  const checkout: CheckoutFn =
    options.checkout ??
    (async (_owner, _repo, directory) => {
      mkdirSync(directory, { recursive: true });
      return { commit: COMMIT };
    });
  let clock = 0;
  const service = new EnvironmentService({
    store,
    exec: docker.exec,
    baseImage: { name: 'open-greptile-flowcheck:local', ensure: options.ensure ?? (async () => {}) },
    workRoot: join(dir, 'work'),
    checkout,
    build: build.build,
    now: () => ++clock,
  });
  return { store, service, docker, build };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

async function rejectionCode(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  return error instanceof EnvironmentServiceError ? error.code : undefined;
}

describe('EnvironmentService', () => {
  it('refuses to build a repository with no saved settings', async () => {
    const { service } = harness();
    expect(await rejectionCode(service.startBuild('acme', 'missing'))).toBe('not_configured');
  });

  it('returns a building record at once, then finishes it in the background', async () => {
    const { service, store } = harness();
    const started = await service.startBuild('acme', 'web');
    expect(started.status).toBe('building');
    expect(started.commit).toBe('');

    const finished = await service.waitForBuild(started.id);
    expect(finished.status).toBe('succeeded');
    expect(store.getBuild(started.id)?.status).toBe('succeeded');
    expect(readdirSync(join(dir, 'work', 'checkouts'))).toEqual([]);
  });

  it('passes the saved variables and commit to the build', async () => {
    const { service, build } = harness();
    const started = await service.startBuild('acme', 'web');
    await service.waitForBuild(started.id);
    expect(build.inputs[0]?.variables).toEqual({ API_TOKEN: 's3cr3t' });
    expect(build.inputs[0]?.commit).toBe(COMMIT);
    expect(build.inputs[0]?.config).toEqual(config);
    expect(build.inputs[0]?.signal).toBeDefined();
  });

  it('refuses a second build of the same repository while one runs, ignoring case', async () => {
    const hold = gate();
    const { service } = harness({ hold: () => hold.promise });
    const first = await service.startBuild('acme', 'web');
    expect(await rejectionCode(service.startBuild('Acme', 'WEB'))).toBe('build_running');

    hold.open();
    await service.waitForBuild(first.id);
    const again = await service.startBuild('acme', 'web');
    expect((await service.waitForBuild(again.id)).status).toBe('succeeded');
  });

  it('runs at most two builds at once and queues the third', async () => {
    const hold = gate();
    const { service, store, build } = harness({ hold: () => hold.promise });
    for (const repo of ['a', 'b', 'c']) store.saveConfig('acme', repo, config, 1);
    const started = [
      await service.startBuild('acme', 'a'),
      await service.startBuild('acme', 'b'),
      await service.startBuild('acme', 'c'),
    ];

    await vi.waitFor(() => expect(build.inputs).toHaveLength(2));
    hold.open();
    for (const item of started) await service.waitForBuild(item.id);
    expect(build.inputs).toHaveLength(3);
    expect(build.peak()).toBe(2);
  });

  it('cancelBuild stops a running build', async () => {
    const { service } = harness({
      hold: (input) =>
        new Promise<void>((resolve) => input.signal?.addEventListener('abort', () => resolve(), { once: true })),
    });
    const started = await service.startBuild('acme', 'web');
    await service.cancelBuild('acme', 'web');
    expect((await service.waitForBuild(started.id)).status).toBe('cancelled');
  });

  it('cancels during image ensure without starting checkout or the builder', async () => {
    const ensure = gate();
    let enteredEnsure = false;
    const { service, build } = harness({
      ensure: async () => {
        enteredEnsure = true;
        await ensure.promise;
      },
    });
    const started = await service.startBuild('acme', 'web');
    await vi.waitFor(() => expect(enteredEnsure).toBe(true));
    const cancelling = service.cancelBuild('acme', 'web');
    ensure.open();
    await cancelling;
    expect((await service.waitForBuild(started.id)).status).toBe('cancelled');
    expect(build.inputs).toHaveLength(0);
  });

  it('cancels during checkout without starting the builder', async () => {
    const checkout = gate();
    let enteredCheckout = false;
    const { service, build } = harness({
      checkout: async () => {
        enteredCheckout = true;
        await checkout.promise;
        return { commit: COMMIT };
      },
    });
    const started = await service.startBuild('acme', 'web');
    await vi.waitFor(() => expect(enteredCheckout).toBe(true));
    const cancelling = service.cancelBuild('acme', 'web');
    checkout.open();
    await cancelling;
    expect((await service.waitForBuild(started.id)).status).toBe('cancelled');
    expect(build.inputs).toHaveLength(0);
  });

  it('cancelBuild on a queued build cancels it without running it', async () => {
    const hold = gate();
    const { service, store, build } = harness({ hold: () => hold.promise });
    for (const repo of ['a', 'b', 'c']) store.saveConfig('acme', repo, config, 1);
    const first = await service.startBuild('acme', 'a');
    const second = await service.startBuild('acme', 'b');
    const queued = await service.startBuild('acme', 'c');
    await vi.waitFor(() => expect(build.inputs).toHaveLength(2));

    await service.cancelBuild('acme', 'c');
    expect((await service.waitForBuild(queued.id)).status).toBe('cancelled');

    hold.open();
    await service.waitForBuild(first.id);
    await service.waitForBuild(second.id);
    expect(build.inputs.map((input) => input.repo)).toEqual(['a', 'b']);
  });

  it('keeps the two newest snapshots and removes the older image', async () => {
    const { service, docker } = harness();
    const first = await service.startBuild('acme', 'web');
    const firstImage = (await service.waitForBuild(first.id)).image;
    const second = await service.startBuild('acme', 'web');
    await service.waitForBuild(second.id);
    const third = await service.startBuild('acme', 'web');
    await service.waitForBuild(third.id);

    expect(docker.removed()).toEqual([firstImage]);
    expect(service.currentOrNewer('acme', 'web')?.id).toBe(third.id);
  });

  it('a failed image removal does not fail the build', async () => {
    const { service } = harness({ imageRmFails: true });
    let last: EnvironmentBuild | undefined;
    for (let index = 0; index < 3; index += 1) {
      const started = await service.startBuild('acme', 'web');
      last = await service.waitForBuild(started.id);
    }
    expect(last?.status).toBe('succeeded');
  });

  it('invalidate forgets the snapshots and removes their images', async () => {
    const { service, docker } = harness();
    const started = await service.startBuild('acme', 'web');
    const image = (await service.waitForBuild(started.id)).image;
    expect(service.currentOrNewer('acme', 'web')?.id).toBe(started.id);

    await service.invalidate('acme', 'web');
    expect(service.currentOrNewer('acme', 'web')).toBeUndefined();
    expect(docker.removed()).toEqual([image]);
  });

  it('recover marks builds left running by a previous worker as failed', async () => {
    const { service, store } = harness();
    store.saveBuild({
      id: 'stale',
      owner: 'acme',
      repo: 'web',
      configHash: store.configHash('acme', 'web'),
      commit: COMMIT,
      status: 'building',
      log: '',
      startedAt: 1,
    });
    service.recover();
    const recovered = await service.waitForBuild('stale');
    expect(recovered.status).toBe('failed');
    expect(recovered.log).toContain('the worker stopped before this build finished');
  });

  it('a failed checkout records a failed build without the error text and never runs the build', async () => {
    const { service, build } = harness({
      checkout: async () => {
        throw new Error('clone failed for https://user:ghp_secret@example.com/repo.git');
      },
    });
    const started = await service.startBuild('acme', 'web');
    const failed = await service.waitForBuild(started.id);
    expect(failed.status).toBe('failed');
    expect(failed.log).toBe('the repository checkout failed');
    expect(failed.log).not.toContain('ghp_secret');
    expect(build.inputs).toHaveLength(0);
  });

  it('waitForBuild throws not_found for an unknown build', async () => {
    const { service } = harness();
    expect(await rejectionCode(service.waitForBuild('nope'))).toBe('not_found');
  });
});
