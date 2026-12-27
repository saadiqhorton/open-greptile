import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EGRESS_EXIT_GRACE_MS,
  EGRESS_READY_TIMEOUT_MS,
  startIsolatedEgress,
  type EgressProxyProcess,
  type IsolatedEgressOptions,
  type SpawnEgressProxy,
} from './network.ts';
import { SANDBOX_IMAGE, type DockerExec, type DockerResult } from './image.ts';
import { READY_LINE } from '../../../docker/flowcheck/egress-proxy.mjs';

const OK: DockerResult = { code: 0, stdout: '', stderr: '' };
const IMAGE = SANDBOX_IMAGE;
const DOMAINS = ['registry.npmjs.org', '*.github.com'];
const NETWORK = /^flowcheck-net-[0-9a-f-]{36}$/;
const PROXY = /^flowcheck-proxy-[0-9a-f-]{36}$/;

/** A proxy container process the test drives: it reports ready, exits, and records signals. */
class FakeProxy implements EgressProxyProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: NodeJS.Signals[] = [];
  readonly #exitListeners: ((code: number | null) => void)[] = [];
  readonly #errorListeners: ((error: Error) => void)[] = [];
  exited = false;

  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (signal === 'SIGKILL') this.exit(null);
    return true;
  }

  onExit(listener: (code: number | null) => void): void {
    if (this.exited) listener(0);
    else this.#exitListeners.push(listener);
  }

  onError(listener: (error: Error) => void): void {
    this.#errorListeners.push(listener);
  }

  ready(): void {
    this.stdout.write(`${READY_LINE}\n`);
  }

  exit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of this.#exitListeners.splice(0)) listener(code);
  }

  fail(error: Error): void {
    for (const listener of this.#errorListeners.splice(0)) listener(error);
  }
}

interface FakeDocker {
  exec: DockerExec;
  spawnProxy: SpawnEgressProxy;
  calls: string[][];
  events: string[];
  proxies: FakeProxy[];
  /** The nth proxy process, waiting for that spawn if it has not happened yet. */
  proxy: (index?: number) => Promise<FakeProxy>;
  spawnArgs: (index?: number) => string[];
  name: (index?: number) => string;
  started: (subcommand: string) => boolean;
}

/**
 * A fake docker daemon that models its resources: `rm --force` or `kill` ends the attached proxy
 * process, and a network with a live proxy cannot be removed. A test intercepts a call to fail
 * it or to hold it open, so a cancel lands in the middle of one stage rather than between them.
 */
function fakeDocker(
  intercept: (args: string[], proxy: FakeProxy | undefined) => DockerResult | Promise<DockerResult> | undefined = () => undefined,
): FakeDocker {
  const calls: string[][] = [];
  const events: string[] = [];
  const proxies: FakeProxy[] = [];
  const byName = new Map<string, FakeProxy>();
  const networkOf = new Map<FakeProxy, string>();
  const spawnArgs: string[][] = [];
  const waiters = new Map<number, (proxy: FakeProxy) => void>();

  const exec: DockerExec = async (args) => {
    calls.push(args);
    events.push(`docker ${args.slice(0, 2).join(' ')}`);
    // Act on the container the call names, not merely the most recent one.
    const target = byName.get(args.at(-1) ?? '') ?? proxies.at(-1);
    const intercepted = await intercept(args, target);
    if (intercepted !== undefined) return intercepted;
    if (args[0] === 'rm' || args[0] === 'kill') {
      byName.get(args.at(-1) ?? '')?.exit(args[0] === 'rm' ? 0 : null);
      return OK;
    }
    if (args[0] === 'network' && args[1] === 'rm') {
      const live = [...networkOf].some(([proxy, network]) => network === args.at(-1) && !proxy.exited);
      if (live) return { code: 1, stdout: '', stderr: 'network has active endpoints\n' };
    }
    return OK;
  };

  const spawnProxy: SpawnEgressProxy = (command, args) => {
    const index = proxies.length;
    spawnArgs[index] = [command, ...args];
    calls.push(spawnArgs[index]!);
    events.push('docker run');
    const proxy = new FakeProxy();
    proxies.push(proxy);
    byName.set(args[args.indexOf('--name') + 1] ?? '', proxy);
    networkOf.set(proxy, args[args.indexOf('--network') + 1] ?? '');
    waiters.get(index)?.(proxy);
    waiters.delete(index);
    return proxy;
  };

  const argsAt = (index = 0): string[] => spawnArgs[index] ?? [];

  return {
    exec,
    spawnProxy,
    calls,
    events,
    proxies,
    proxy: (index = 0) => {
      const spawned = proxies[index];
      if (spawned !== undefined) return Promise.resolve(spawned);
      const { promise, resolve } = Promise.withResolvers<FakeProxy>();
      waiters.set(index, resolve);
      return promise;
    },
    spawnArgs: argsAt,
    name: (index = 0) => argsAt(index)[argsAt(index).indexOf('--name') + 1] ?? '',
    started: (subcommand) => calls.some((call) => call[0] === 'network' && call[1] === subcommand),
  };
}

function start(docker: FakeDocker, options: Partial<IsolatedEgressOptions> = {}) {
  return startIsolatedEgress({
    image: IMAGE,
    allowedDomains: DOMAINS,
    exec: docker.exec,
    spawnProxy: docker.spawnProxy,
    ...options,
  });
}

/** True once `work` settled, after every queued microtask and IO callback has had a turn. */
async function settled(work: Promise<unknown>): Promise<boolean> {
  let done = false;
  void work.then(() => { done = true; }, () => { done = true; });
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  return done;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('startIsolatedEgress', () => {
  it('creates an internal network, then waits for the proxy ready line before attaching the bridge', async () => {
    const docker = fakeDocker();
    const starting = start(docker);
    const proxy = await docker.proxy();

    const created = docker.calls.find((call) => call[0] === 'network' && call[1] === 'create') ?? [];
    const networkName = created.at(-1) ?? '';
    expect(networkName).toMatch(NETWORK);
    expect(created).toEqual(expect.arrayContaining(['--driver', 'bridge', '--internal']));
    // The proxy's first, and at this point only, network is the internal network.
    expect(docker.spawnArgs()).toEqual(expect.arrayContaining(['--network', networkName]));

    // The bridge comes only after the ready line: readiness is a signal, not elapsed time.
    expect(await settled(starting)).toBe(false);
    expect(docker.started('connect')).toBe(false);

    proxy.ready();
    const lease = await starting;

    expect(lease.networkName).toBe(networkName);
    expect(lease.egressUrl).toBe(`http://${docker.name()}:3128`);
    expect(lease.egressUrl).toMatch(/^http:\/\/flowcheck-proxy-[0-9a-f-]{36}:3128$/);
    expect(docker.events.indexOf('docker network connect')).toBeGreaterThan(docker.events.indexOf('docker run'));
    // The proxy is on the internal network first and the external bridge second.
    expect(docker.calls.at(-1)).toEqual(['network', 'connect', 'bridge', docker.name()]);
    await lease.close();
  });

  it('reads the ready line across chunks but never accepts a line that merely contains it', async () => {
    const docker = fakeDocker();
    const starting = start(docker);
    const proxy = await docker.proxy();

    proxy.stdout.write('flowcheck-egress-');
    expect(await settled(starting)).toBe(false);
    proxy.stdout.write(`ready extra\nprefix${READY_LINE}\n${READY_LINE} suffix\n`);
    expect(await settled(starting)).toBe(false);

    proxy.stdout.write(`${READY_LINE}\r\n`);
    const lease = await starting;
    expect(lease.networkName).toMatch(NETWORK);
    await lease.close();
  });

  it('runs the given image nonroot, read-only, without ports, mounts, host env or secrets', async () => {
    const docker = fakeDocker();
    const starting = start(docker);
    (await docker.proxy()).ready();
    const lease = await starting;
    const args = docker.spawnArgs();

    expect(args.slice(0, 2)).toEqual(['docker', 'run']);
    expect(args).toEqual(expect.arrayContaining(['--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']));
    expect(args).toEqual(expect.arrayContaining(['--user', '1000:1000']));
    expect(args).not.toContain('--privileged');
    for (const forbidden of ['-p', '--publish', '-P', '--publish-all', '-v', '--volume', '--mount', '--env-file', '--network=host', '--pid', '--ipc']) {
      expect(args).not.toContain(forbidden);
    }
    // The only environment the proxy gets is the allowlist; no host proxy, key or token rides along.
    for (const [index, arg] of args.entries()) {
      if (args[index - 1] !== '--env') continue;
      expect(arg.startsWith('FLOWCHECK_ALLOWED_DOMAINS=')).toBe(true);
      expect(arg).not.toMatch(/TOKEN|KEY|SECRET|PASSWORD|PROXY/i);
    }
    const allowlist = args.find((arg) => arg.startsWith('FLOWCHECK_ALLOWED_DOMAINS=')) ?? '';
    expect(JSON.parse(allowlist.slice('FLOWCHECK_ALLOWED_DOMAINS='.length))).toEqual(DOMAINS);

    // One network, the lease's own, and the caller's image with the canonical proxy as entrypoint.
    expect(args.filter((arg) => arg === '--network')).toHaveLength(1);
    expect(args[args.indexOf('--network') + 1]).toBe(lease.networkName);
    expect(args.slice(-4)).toEqual(['--entrypoint', 'node', IMAGE, '/opt/flowcheck/egress-proxy.mjs']);
    await lease.close();
  });

  it('fails closed before any Docker call when the allowlist or the image is not usable', async () => {
    for (const options of [
      { allowedDomains: [] },
      { allowedDomains: [''] },
      { allowedDomains: ['https://example.com'] },
      { allowedDomains: ['example.com:443'] },
      { allowedDomains: [42 as unknown as string] },
      { image: '--privileged' },
      { image: 'bad image' },
    ]) {
      const docker = fakeDocker();
      await expect(start(docker, options)).rejects.toThrow();
      expect(docker.calls).toEqual([]);
    }
  });

  it('removes the network it may have created when the create fails', async () => {
    const docker = fakeDocker((args) =>
      args[0] === 'network' && args[1] === 'create' ? { code: 1, stdout: '', stderr: 'permission denied\n' } : undefined,
    );
    await expect(start(docker)).rejects.toThrow(/could not create the egress network: permission denied/);
    expect(docker.calls).toEqual([
      ['network', 'create', '--driver', 'bridge', '--internal', expect.stringMatching(NETWORK)],
      ['network', 'rm', expect.stringMatching(NETWORK)],
    ]);
  });

  it('removes both owned resources when the proxy exits before it reports ready', async () => {
    const docker = fakeDocker();
    const starting = start(docker);
    const proxy = await docker.proxy();
    proxy.stderr.write('flowcheck-egress: FLOWCHECK_ALLOWED_DOMAINS is required\n');
    proxy.exit(1);

    await expect(starting).rejects.toThrow(/exited with 1 before it reported ready: flowcheck-egress: FLOWCHECK_ALLOWED_DOMAINS is required/);
    expect(docker.calls.slice(-2)).toEqual([
      ['rm', '--force', docker.name()],
      ['network', 'rm', expect.stringMatching(NETWORK)],
    ]);
    expect(docker.started('connect')).toBe(false);
  });

  it('removes both owned resources when the proxy process cannot start', async () => {
    const docker = fakeDocker();
    const starting = start(docker);
    const proxy = await docker.proxy();
    proxy.fail(new Error('spawn docker ENOENT'));

    await expect(starting).rejects.toThrow(/could not start: spawn docker ENOENT/);
    expect(docker.calls.slice(-2)).toEqual([
      ['rm', '--force', expect.stringMatching(PROXY)],
      ['network', 'rm', expect.stringMatching(NETWORK)],
    ]);
  });

  it('removes both owned resources when the proxy never reports ready', async () => {
    vi.useFakeTimers();
    const docker = fakeDocker();
    const starting = start(docker);
    await docker.proxy();

    const rejection = expect(starting).rejects.toThrow(/did not report ready within/);
    await vi.advanceTimersByTimeAsync(EGRESS_READY_TIMEOUT_MS + 1);
    await rejection;

    expect(docker.started('connect')).toBe(false);
    expect(docker.calls.slice(-2)).toEqual([
      ['rm', '--force', expect.stringMatching(PROXY)],
      ['network', 'rm', expect.stringMatching(NETWORK)],
    ]);
  });

  it('removes both owned resources when the proxy cannot join the external bridge', async () => {
    const docker = fakeDocker((args) =>
      args[0] === 'network' && args[1] === 'connect' ? { code: 1, stdout: '', stderr: 'network bridge not found\n' } : undefined,
    );
    const starting = start(docker);
    const proxy = await docker.proxy();
    proxy.ready();

    await expect(starting).rejects.toThrow(/could not attach the egress proxy to bridge: network bridge not found/);
    expect(docker.events.slice(-4)).toEqual(['docker network connect', 'docker rm --force', 'docker rm --force', 'docker network rm']);
    await new Promise((resolve) => setImmediate(resolve));
    expect(proxy.signals).toEqual([]);
    expect(proxy.exited).toBe(true);
  });

  it('cleans up what it owns when cancelled while creating the network', async () => {
    const gate = Promise.withResolvers<DockerResult>();
    const docker = fakeDocker((args) => (args[0] === 'network' && args[1] === 'create' ? gate.promise : undefined));
    const controller = new AbortController();
    const starting = start(docker, { signal: controller.signal });
    while (!docker.started('create')) await Promise.resolve();

    controller.abort();
    // docker acted even though the caller gave up, so the network it made must go too.
    gate.resolve(OK);
    await expect(starting).rejects.toThrow(/aborted/);

    expect(docker.spawnArgs()).toEqual([]);
    expect(docker.calls.at(-1)).toEqual(['network', 'rm', expect.stringMatching(NETWORK)]);
  });

  it('cleans up the container and network when cancelled while waiting for the proxy', async () => {
    const docker = fakeDocker();
    const controller = new AbortController();
    const starting = start(docker, { signal: controller.signal });
    const proxy = await docker.proxy();

    controller.abort();
    await expect(starting).rejects.toThrow(/aborted/);

    expect(docker.calls.slice(-2)).toEqual([
      ['rm', '--force', docker.name()],
      ['network', 'rm', expect.stringMatching(NETWORK)],
    ]);
    expect(docker.started('connect')).toBe(false);
    expect(proxy.exited).toBe(true);
  });

  it('cleans up both resources when cancelled after the proxy became ready', async () => {
    const gate = Promise.withResolvers<DockerResult>();
    const docker = fakeDocker((args) => (args[0] === 'network' && args[1] === 'connect' ? gate.promise : undefined));
    const controller = new AbortController();
    const starting = start(docker, { signal: controller.signal });
    (await docker.proxy()).ready();
    while (!docker.started('connect')) await Promise.resolve();

    controller.abort();
    gate.resolve(OK);
    await expect(starting).rejects.toThrow(/aborted/);

    expect(docker.calls.slice(-2)).toEqual([
      ['rm', '--force', docker.name()],
      ['network', 'rm', expect.stringMatching(NETWORK)],
    ]);
  });

  it('cleans up both resources when the caller cancels just as the proxy finished attaching', async () => {
    const controller = new AbortController();
    const docker = fakeDocker((args) => {
      if (args[0] === 'network' && args[1] === 'connect') controller.abort();
      return undefined;
    });
    const starting = start(docker, { signal: controller.signal });
    (await docker.proxy()).ready();

    await expect(starting).rejects.toThrow(/aborted/);
    expect(docker.calls.slice(-2)).toEqual([
      ['rm', '--force', docker.name()],
      ['network', 'rm', expect.stringMatching(NETWORK)],
    ]);
  });

  it('starts nothing for a caller that is already cancelled', async () => {
    const docker = fakeDocker();
    const controller = new AbortController();
    controller.abort();

    await expect(start(docker, { signal: controller.signal })).rejects.toThrow(/aborted/);
    expect(docker.calls).toEqual([]);
  });

  it('closes once, removing the container before the network, and stays closed', async () => {
    const docker = fakeDocker();
    const starting = start(docker);
    (await docker.proxy()).ready();
    const lease = await starting;
    const before = docker.calls.length;

    await Promise.all([lease.close(), lease.close()]);
    await lease.close();

    expect(docker.calls.slice(before)).toEqual([
      ['rm', '--force', docker.name()],
      ['rm', '--force', docker.name()],
      ['network', 'rm', lease.networkName],
    ]);
    expect(docker.name()).toBe(lease.egressUrl.slice('http://'.length, -':3128'.length));
  });

  it('stops the container directly and retries its removal, then removes the network', async () => {
    const docker = fakeDocker((args) =>
      args[0] === 'rm' && !docker.calls.some((call) => call[0] === 'kill')
        ? { code: 1, stdout: '', stderr: 'container is running\n' }
        : undefined,
    );
    const starting = start(docker);
    (await docker.proxy()).ready();
    const lease = await starting;

    await expect(lease.close()).resolves.toBeUndefined();
    expect(docker.calls.slice(-4)).toEqual([
      ['kill', docker.name()],
      ['rm', '--force', docker.name()],
      ['rm', '--force', docker.name()],
      ['network', 'rm', lease.networkName],
    ]);
    expect(docker.proxies.at(-1)?.exited).toBe(true);
  });

  it('accepts Docker confirming the container is already absent and still removes the network', async () => {
    const docker = fakeDocker((args, proxy) => {
      if (args[0] !== 'rm') return undefined;
      proxy?.exit(0);
      return { code: 1, stdout: '', stderr: 'no such container\n' };
    });
    const starting = start(docker);
    (await docker.proxy()).ready();
    const lease = await starting;

    await expect(lease.close()).resolves.toBeUndefined();
    expect(docker.calls.at(-1)).toEqual(['network', 'rm', lease.networkName]);
  });

  it('rechecks daemon removal after an initially missing proxy is created before its CLI exits', async () => {
    vi.useFakeTimers();
    const firstRemoval = Promise.withResolvers<void>();
    let containerPresent = false;
    let networkRemoved = false;
    let removals = 0;
    const docker = fakeDocker((args) => {
      if (args[0] === 'rm') {
        removals += 1;
        if (removals === 1) {
          firstRemoval.resolve();
          return { code: 1, stdout: '', stderr: 'no such container\n' };
        }
        containerPresent = false;
        return OK;
      }
      if (args[0] === 'network' && args[1] === 'rm') {
        if (containerPresent) return { code: 1, stdout: '', stderr: 'network has active endpoints\n' };
        networkRemoved = true;
        return OK;
      }
      return undefined;
    });
    const controller = new AbortController();
    const starting = start(docker, { signal: controller.signal });
    const proxy = await docker.proxy();
    const outcome = starting.then(() => undefined, (error: unknown) => error);

    controller.abort();
    await firstRemoval.promise;
    // The first daemon lookup found nothing, but the attached run creates its container
    // afterwards. Killing that CLI does not remove the newly created daemon resource.
    containerPresent = true;
    await vi.advanceTimersByTimeAsync(EGRESS_EXIT_GRACE_MS + 1);
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', 'aborted');

    expect(proxy.signals).toEqual(['SIGKILL']);
    expect(proxy.exited).toBe(true);
    expect(containerPresent).toBe(false);
    expect(networkRemoved).toBe(true);
    expect(docker.calls.slice(-3)).toEqual([
      ['rm', '--force', docker.name()],
      ['rm', '--force', docker.name()],
      ['network', 'rm', expect.stringMatching(NETWORK)],
    ]);
    expect(docker.started('connect')).toBe(false);
  });

  it('does not leave a proxy process behind when it outlives the removal', async () => {
    vi.useFakeTimers();
    const docker = fakeDocker((args) =>
      args[0] === 'rm' || args[0] === 'kill' ? { code: 1, stdout: '', stderr: 'container is busy\n' } : undefined,
    );
    const starting = start(docker);
    const proxy = await docker.proxy();
    proxy.ready();
    const lease = await starting;

    const closing = expect(lease.close()).rejects.toThrow(/could not clean up isolated egress resources/);
    // Two bounded waits: the removal grace, then the reaping grace after SIGKILL.
    await vi.advanceTimersByTimeAsync(EGRESS_EXIT_GRACE_MS + 1);
    await vi.advanceTimersByTimeAsync(EGRESS_EXIT_GRACE_MS + 1);
    await closing;

    expect(proxy.signals).toEqual(['SIGKILL']);
    expect(proxy.exited).toBe(true);
    expect(docker.calls.at(-1)).toEqual(['network', 'rm', lease.networkName]);
  });

  it('removes a possibly created container when spawning its attached CLI throws', async () => {
    const docker = fakeDocker();
    await expect(start(docker, {
      spawnProxy: () => { throw new Error('spawn failed'); },
    })).rejects.toThrow(/spawn failed/);
    expect(docker.calls.slice(-2)).toEqual([
      ['rm', '--force', expect.stringMatching(PROXY)],
      ['network', 'rm', expect.stringMatching(NETWORK)],
    ]);
  });

  it('removes the network when its creation rejects after the daemon may have acted', async () => {
    const docker = fakeDocker((args) => {
      if (args[0] === 'network' && args[1] === 'create') throw new Error('connection lost');
      return undefined;
    });
    await expect(start(docker)).rejects.toThrow(/connection lost/);
    expect(docker.calls.at(-1)).toEqual(['network', 'rm', expect.stringMatching(NETWORK)]);
  });

  it('removes both resources when attaching the bridge rejects', async () => {
    const docker = fakeDocker((args) => {
      if (args[0] === 'network' && args[1] === 'connect') throw new Error('connection lost');
      return undefined;
    });
    const starting = start(docker);
    (await docker.proxy()).ready();
    await expect(starting).rejects.toThrow(/connection lost/);
    expect(docker.calls.slice(-2)).toEqual([
      ['rm', '--force', docker.name()],
      ['network', 'rm', expect.stringMatching(NETWORK)],
    ]);
  });

  it('does not return a lease when the ready proxy exits while the bridge is attaching', async () => {
    const gate = Promise.withResolvers<DockerResult>();
    const docker = fakeDocker((args) => args[0] === 'network' && args[1] === 'connect' ? gate.promise : undefined);
    const starting = start(docker);
    const proxy = await docker.proxy();
    proxy.ready();
    while (!docker.started('connect')) await Promise.resolve();
    proxy.exit(1);
    gate.resolve(OK);
    await expect(starting).rejects.toThrow(/stopped while attaching/);
    expect(docker.calls.at(-1)).toEqual(['network', 'rm', expect.stringMatching(NETWORK)]);
  });

  it('cleans up an active lease when the attached proxy unexpectedly exits', async () => {
    const docker = fakeDocker();
    const starting = start(docker);
    const proxy = await docker.proxy();
    proxy.ready();
    const lease = await starting;
    proxy.exit(1);
    await lease.close();
    expect(docker.calls.slice(-2)).toEqual([
      ['rm', '--force', docker.name()],
      ['network', 'rm', lease.networkName],
    ]);
  });

  it.each(['exit', 'error'] as const)('allows owner cleanup to retry after unexpected proxy %s meets an active app endpoint', async (event) => {
    const cleanupRequested = Promise.withResolvers<void>();
    const networkRemoval = Promise.withResolvers<DockerResult>();
    let appEndpointPresent = true;
    let networkRemoved = false;
    const docker = fakeDocker((args) => {
      if (args[0] !== 'network' || args[1] !== 'rm') return undefined;
      if (appEndpointPresent) {
        cleanupRequested.resolve();
        return networkRemoval.promise;
      }
      networkRemoved = true;
      return OK;
    });
    const starting = start(docker);
    const proxy = await docker.proxy();
    proxy.ready();
    const lease = await starting;
    const before = docker.calls.length;

    if (event === 'exit') proxy.exit(1);
    else proxy.fail(new Error('proxy stdout failed'));
    await cleanupRequested.promise;
    const firstClose = lease.close();
    expect(lease.close()).toBe(firstClose);
    const rejection = expect(firstClose).rejects.toThrow(/could not clean up isolated egress resources/);
    networkRemoval.resolve({ code: 1, stdout: '', stderr: 'network has active endpoints\n' });
    await rejection;
    expect(networkRemoved).toBe(false);

    // The workload owner has now stopped its app, so this later close must retry the daemon.
    appEndpointPresent = false;
    const retry = lease.close();
    expect(retry).not.toBe(firstClose);
    expect(lease.close()).toBe(retry);
    await expect(retry).resolves.toBeUndefined();
    expect(lease.close()).toBe(retry);
    expect(networkRemoved).toBe(true);
    expect(docker.calls.slice(before).filter((args) => args[0] === 'network' && args[1] === 'rm')).toEqual([
      ['network', 'rm', lease.networkName],
      ['network', 'rm', lease.networkName],
    ]);
    expect(docker.calls.slice(before).every((args) =>
      args[0] === 'rm' ? args.at(-1) === docker.name() : args[0] === 'network' && args[1] === 'rm' && args.at(-1) === lease.networkName,
    )).toBe(true);
  });

  it('rejects unbounded readiness output and cleans up both resources', async () => {
    const docker = fakeDocker();
    const starting = start(docker);
    const rejection = expect(starting).rejects.toThrow(/unbounded line/);
    (await docker.proxy()).stdout.write('x'.repeat(65_537));
    await rejection;
    expect(docker.started('connect')).toBe(false);
    expect(docker.calls.at(-1)).toEqual(['network', 'rm', expect.stringMatching(NETWORK)]);
  });

  it('waits for an aborted create to settle before removing its network', async () => {
    const gate = Promise.withResolvers<DockerResult>();
    const docker = fakeDocker((args) => args[0] === 'network' && args[1] === 'create' ? gate.promise : undefined);
    const controller = new AbortController();
    const starting = start(docker, { signal: controller.signal });
    const rejection = expect(starting).rejects.toThrow(/aborted/);
    controller.abort();
    expect(await settled(starting)).toBe(false);
    expect(docker.started('rm')).toBe(false);
    gate.resolve(OK);
    await rejection;
    expect(docker.calls.at(-1)).toEqual(['network', 'rm', expect.stringMatching(NETWORK)]);
  });

  it('reports network cleanup failure and keeps concurrent close calls idempotent', async () => {
    const docker = fakeDocker((args) => args[0] === 'network' && args[1] === 'rm'
      ? { code: 1, stdout: '', stderr: 'daemon unavailable' } : undefined);
    const starting = start(docker);
    (await docker.proxy()).ready();
    const lease = await starting;
    const closing = lease.close();
    expect(lease.close()).toBe(closing);
    await expect(closing).rejects.toThrow(/could not clean up isolated egress resources/);
    const retry = lease.close();
    expect(retry).not.toBe(closing);
    expect(lease.close()).toBe(retry);
    await expect(retry).rejects.toThrow(/could not clean up isolated egress resources/);
    expect(docker.calls.filter((args) => args[0] === 'network' && args[1] === 'rm')).toHaveLength(2);
  });

  it('gives every lease its own network and proxy', async () => {
    const docker = fakeDocker();
    const first = start(docker);
    (await docker.proxy(0)).ready();
    const one = await first;

    const second = start(docker);
    (await docker.proxy(1)).ready();
    const two = await second;

    expect(one.networkName).not.toBe(two.networkName);
    expect(one.egressUrl).not.toBe(two.egressUrl);
    await Promise.all([one.close(), two.close()]);
  });
});
