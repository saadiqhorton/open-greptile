import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDriverArgs, DriverGoneError, startDriver, type SpawnDriverProcess, type StartDriverOptions } from './driver.ts';
import { buildDockerRunArgs } from './sandbox/docker-args.ts';
import { SANDBOX_IMAGE } from './sandbox/image.ts';

const NAME = 'flowcheck-run-0001';
const NETWORK = 'flowcheck-net-3f6c1c1e-6d1b-4f2a-9c1d-2b3a4c5d6e7f';
const EGRESS = 'http://flowcheck-proxy-3f6c1c1e-6d1b-4f2a-9c1d-2b3a4c5d6e7f:3128';
const base = {
  name: NAME,
  image: SANDBOX_IMAGE,
  workspace: '/srv/flowcheck/ws',
  evidenceDir: '/srv/flowcheck/evidence',
  network: 'none',
} as const;

class FakeProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly signals: string[] = [];

  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    return true;
  }
}

/** A fake docker: one sandbox process, plus `docker kill`, which makes the sandbox exit. */
function fakeDocker(behaviour: { exitsOnEof?: boolean } = {}) {
  const calls: string[][] = [];
  const written: string[] = [];
  const sandbox = new FakeProcess();
  let exited = false;
  const exit = () => {
    if (exited) return;
    exited = true;
    sandbox.emit('close');
  };
  sandbox.stdin.on('data', (chunk: Buffer) => written.push(...chunk.toString().split('\n').filter(Boolean)));
  sandbox.stdin.on('finish', () => {
    if (behaviour.exitsOnEof ?? true) exit();
  });
  const spawnProcess: SpawnDriverProcess = (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === 'run') return sandbox;
    const killer = new FakeProcess();
    queueMicrotask(() => {
      exit();
      killer.emit('close');
    });
    return killer;
  };
  return {
    spawnProcess,
    calls,
    exit,
    stdinEnded: () => sandbox.stdin.writableEnded,
    kills: () => calls.filter((call) => call[1] === 'kill'),
    commands: () => written.map((line) => JSON.parse(line) as Record<string, unknown>),
    reply: (value: unknown) => sandbox.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`),
    output: (chunk: string) => sandbox.stdout.write(chunk),
  };
}

async function start(docker: ReturnType<typeof fakeDocker>, options: Partial<StartDriverOptions> = {}) {
  return startDriver({ ...base, timeoutMs: 600_000, spawnProcess: docker.spawnProcess, ...options });
}

function goneBecause(reason: string) {
  return { name: 'DriverGoneError', reason };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('buildDriverArgs', () => {
  it('runs interactively in driver mode with the same hardening as a flow run', () => {
    const driver = buildDriverArgs(base);
    const flowRun = buildDockerRunArgs({ ...base, planFile: '/srv/plan.json', envFile: '/srv/env' });
    expect(driver.slice(0, 2)).toEqual(['run', '-i']);
    expect(driver.slice(2, driver.indexOf('-v'))).toEqual(flowRun.slice(1, flowRun.indexOf('-v')));
    expect(driver[driver.indexOf('FLOWCHECK_MODE=driver') - 1]).toBe('--env');
    expect(driver[driver.indexOf('--network') + 1]).toBe('none');
    expect(driver).not.toContain('--env-file');
    expect(driver.at(-1)).toBe(base.image);
  });

  it('mounts the checkout and the evidence directory', () => {
    const args = buildDriverArgs(base);
    expect(args).toContain('/srv/flowcheck/ws:/work:rw');
    expect(args).toContain('/srv/flowcheck/evidence:/evidence:rw');
  });

  it('gives a snapshot copy-up volumes for /work and HOME while keeping the root read-only', () => {
    const { workspace: _workspace, ...snapshot } = base;
    const args = buildDriverArgs(snapshot);
    const volumes = args.flatMap((arg, index) => (args[index - 1] === '-v' ? [arg] : []));

    expect(volumes).toContain('/work');
    expect(volumes).toContain('/home/pwuser');
    expect(volumes).not.toContain('/home/pwuser:rw,exec,nosuid,uid=1000,gid=1000,size=1g');
    expect(args).toContain('--read-only');
    expect(args).toContain('/tmp:rw,exec,nosuid,size=512m');
  });

  it('leaves explicit workspace caller hardening unchanged', () => {
    const args = buildDriverArgs(base);
    const flowRun = buildDockerRunArgs({ ...base, planFile: '/srv/plan.json', envFile: '/srv/env' });
    expect(args.slice(2, args.indexOf('-v'))).toEqual(flowRun.slice(1, flowRun.indexOf('-v')));
    expect(args).toContain('/home/pwuser:rw,exec,nosuid,uid=1000,gid=1000,size=1g');
  });
  it('mounts an overlay read-only beside the snapshot and refuses an unsafe one', () => {
    const { workspace: _workspace, ...snapshot } = base;
    const args = buildDriverArgs({ ...snapshot, overlay: '/srv/flowcheck/checkout' });
    expect(args[args.indexOf('/srv/flowcheck/checkout:/checkout:ro') - 1]).toBe('-v');
    expect(args.filter((arg) => arg.includes(':/work'))).toEqual([]);
    expect(() => buildDriverArgs({ ...snapshot, overlay: '/srv/ws:/etc' })).toThrow(/overlay/);
  });

  it('runs an allowlist sandbox on its lease network with that lease proxy', () => {
    const args = buildDriverArgs({ ...base, network: 'allowlist', networkName: NETWORK, egressUrl: EGRESS });
    expect(args[args.indexOf('--network') + 1]).toBe(NETWORK);
    expect(args).not.toContain('bridge');
    expect(args).toContain(`HTTPS_PROXY=${EGRESS}`);
    expect(args).toContain(`HTTP_PROXY=${EGRESS}`);
  });

  it('refuses an allowlist sandbox that has no lease to run on', () => {
    expect(() => buildDriverArgs({ ...base, network: 'allowlist' })).toThrow(/networkName/);
    expect(() => buildDriverArgs({ ...base, network: 'allowlist', egressUrl: EGRESS })).toThrow(/networkName/);
    expect(() => buildDriverArgs({ ...base, network: 'allowlist', networkName: NETWORK })).toThrow(/egressUrl/);
  });

  it('refuses unsafe names, images and mount paths', () => {
    expect(() => buildDriverArgs({ ...base, name: 'other-container' })).toThrow(/name/);
    expect(() => buildDriverArgs({ ...base, image: '--privileged' })).toThrow(/image/);
    expect(() => buildDriverArgs({ ...base, workspace: '/srv/ws:/etc' })).toThrow(/workspace/);
    expect(() => buildDriverArgs({ ...base, workspace: '' })).toThrow(/workspace/);
    expect(() => buildDriverArgs({ ...base, evidenceDir: 'evidence' })).toThrow(/evidenceDir/);
  });
});

describe('startDriver', () => {
  it('starts an allowlist sandbox on the lease network its options name', async () => {
    const docker = fakeDocker();
    const driver = await start(docker, { network: 'allowlist', networkName: NETWORK, egressUrl: EGRESS });
    const argv = docker.calls[0] ?? [];
    expect(argv[argv.indexOf('--network') + 1]).toBe(NETWORK);
    expect(argv).toContain(`HTTP_PROXY=${EGRESS}`);
    await driver.stop();
  });

  it('starts nothing for an allowlist sandbox that has no lease', async () => {
    const docker = fakeDocker();
    await expect(
      start(docker, { network: 'allowlist', egressUrl: EGRESS }),
    ).rejects.toThrow(/networkName/);
    expect(docker.calls).toEqual([]);
  });

  it('numbers commands and matches replies that arrive out of order', async () => {
    const docker = fakeDocker();
    const driver = await start(docker, { dockerBin: 'podman' });
    const first = driver.send({ op: 'snapshot' });
    const second = driver.send({ op: 'press', key: 'Enter' });
    docker.reply({ id: 2, ok: true, atMs: 20 });
    docker.reply({ id: 1, ok: true, snapshot: { url: 'http://localhost/', title: 'Home', text: 'Hi', atMs: 10 } });
    await expect(first).resolves.toMatchObject({ id: 1, snapshot: { title: 'Home' } });
    await expect(second).resolves.toEqual({ id: 2, ok: true, atMs: 20 });
    expect(docker.commands()).toEqual([
      { id: 1, op: 'snapshot' },
      { id: 2, op: 'press', key: 'Enter' },
    ]);
    expect(docker.calls[0]?.slice(0, 2)).toEqual(['podman', 'run']);
  });

  it('resolves a failed action instead of rejecting, and stays usable', async () => {
    const docker = fakeDocker();
    const driver = await start(docker);
    const click = driver.send({ op: 'click', ref: 'e1' });
    docker.reply({ id: 1, ok: false, error: 'no such element' });
    await expect(click).resolves.toEqual({ id: 1, ok: false, error: 'no such element' });
    const next = driver.send({ op: 'close' });
    docker.reply({ id: 2, ok: true, exitCode: null, artifact: 'run.webm' });
    await expect(next).resolves.toMatchObject({ ok: true, artifact: 'run.webm' });
  });

  it('accepts a long reply under the line limit that arrives in pieces', async () => {
    const docker = fakeDocker();
    const driver = await start(docker);
    const shell = driver.send({ op: 'shell', command: 'cat log' });
    const line = `${JSON.stringify({ id: 1, ok: true, output: 'x'.repeat(900_000), exitCode: 0 })}\n`;
    docker.output(line.slice(0, 500_000));
    docker.output(line.slice(500_000));
    await expect(shell).resolves.toMatchObject({ ok: true, exitCode: 0 });
  });

  it.each([
    ['is not JSON', 'secret-token listening on :3000'],
    ['has an extra key', JSON.stringify({ id: 1, ok: true, note: 'secret-token' })],
    ['has a wrong type', JSON.stringify({ id: 1, ok: 'yes' })],
    ['has an unknown id', JSON.stringify({ id: 9, ok: true })],
    ['has an oversized snapshot', JSON.stringify({ id: 1, ok: true, snapshot: { url: '', title: '', text: 'x'.repeat(20_001), atMs: 0 } })],
  ])('treats a reply that %s as a dead sandbox', async (_case, line) => {
    const docker = fakeDocker();
    const driver = await start(docker);
    const waiting = [driver.send({ op: 'snapshot' }), driver.send({ op: 'snapshot' })];
    docker.reply(line);
    const errors = await Promise.all(waiting.map((send) => send.catch((error: unknown) => error)));
    for (const error of errors) {
      expect(error).toBeInstanceOf(DriverGoneError);
      expect(error).toMatchObject({ reason: 'protocol' });
      expect((error as Error).message).not.toContain('secret-token');
    }
    await expect(driver.send({ op: 'close' })).rejects.toMatchObject(goneBecause('protocol'));
    await driver.stop();
    expect(docker.kills()).toEqual([['docker', 'kill', NAME]]);
  });

  it('kills a sandbox that sends more than 1 MB without ending the line', async () => {
    const docker = fakeDocker();
    const driver = await start(docker);
    const waiting = driver.send({ op: 'snapshot' });
    docker.output('x'.repeat(600_000));
    docker.output('x'.repeat(600_000));
    await expect(waiting).rejects.toMatchObject(goneBecause('protocol'));
    await driver.stop();
    expect(docker.kills()).toHaveLength(1);
  });

  it('rejects waiting and later commands when the sandbox exits', async () => {
    const docker = fakeDocker();
    const driver = await start(docker);
    const waiting = driver.send({ op: 'snapshot' });
    docker.exit();
    await expect(waiting).rejects.toMatchObject(goneBecause('exited'));
    await expect(driver.send({ op: 'snapshot' })).rejects.toMatchObject(goneBecause('exited'));
  });

  it('reports a docker that cannot start as a gone sandbox', async () => {
    const spawnProcess: SpawnDriverProcess = () => {
      throw new Error('spawn docker ENOENT');
    };
    await expect(startDriver({ ...base, timeoutMs: 1000, spawnProcess })).rejects.toMatchObject(goneBecause('exited'));
  });

  it('allows the container time to start, then holds each command to its own limit', async () => {
    vi.useFakeTimers();
    const docker = fakeDocker();
    const driver = await start(docker);
    const first = driver.send({ op: 'wait', ms: 1000 });
    await vi.advanceTimersByTimeAsync(60_000);
    docker.reply({ id: 1, ok: true });
    await expect(first).resolves.toMatchObject({ ok: true });

    const second = driver.send({ op: 'wait_url', url: 'http://localhost:3000', timeoutMs: 30_000 });
    const rejected = expect(second).rejects.toMatchObject(goneBecause('unresponsive'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(docker.kills()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
    expect(docker.kills()).toHaveLength(1);
  });

  it('gives a shell command without its own timeout the five minutes the sandbox allows it', async () => {
    vi.useFakeTimers();
    const docker = fakeDocker();
    const driver = await start(docker);
    const first = driver.send({ op: 'snapshot' });
    docker.reply({ id: 1, ok: true });
    await first;

    const install = driver.send({ op: 'shell', command: 'npm ci' });
    await vi.advanceTimersByTimeAsync(300_000);
    docker.reply({ id: 2, ok: true, exitCode: 0 });
    await expect(install).resolves.toMatchObject({ exitCode: 0 });
    expect(docker.kills()).toEqual([]);
  });

  it('stops the whole driver at timeoutMs', async () => {
    vi.useFakeTimers();
    const docker = fakeDocker();
    const driver = await start(docker, { timeoutMs: 5000 });
    const rejected = expect(driver.send({ op: 'snapshot' })).rejects.toMatchObject(goneBecause('timeout'));
    await vi.advanceTimersByTimeAsync(5000);
    await rejected;
    expect(docker.kills()).toEqual([['docker', 'kill', NAME]]);
  });

  it('stops the sandbox when the run is aborted', async () => {
    const docker = fakeDocker();
    const controller = new AbortController();
    const driver = await start(docker, { signal: controller.signal });
    const waiting = driver.send({ op: 'snapshot' });
    controller.abort();
    await expect(waiting).rejects.toMatchObject(goneBecause('aborted'));
    await driver.stop();
    expect(docker.kills()).toHaveLength(1);
  });

  it('starts nothing for a run that is already aborted', async () => {
    const docker = fakeDocker();
    await expect(start(docker, { signal: AbortSignal.abort() })).rejects.toMatchObject(goneBecause('aborted'));
    expect(docker.calls).toEqual([]);
  });

  it('cancels one command without losing the sandbox, and ignores its late reply', async () => {
    const docker = fakeDocker();
    const driver = await start(docker);
    const controller = new AbortController();
    const slow = driver.send({ op: 'wait', ms: 5000 }, controller.signal);
    controller.abort();
    await expect(slow).resolves.toEqual({ id: 1, ok: false, error: 'cancelled' });
    await expect(driver.send({ op: 'snapshot' }, controller.signal)).resolves.toMatchObject({ ok: false, error: 'cancelled' });
    const close = driver.send({ op: 'close' });
    docker.reply({ id: 1, ok: true });
    docker.reply({ id: 3, ok: true, artifact: 'run.webm' });
    await expect(close).resolves.toMatchObject({ artifact: 'run.webm' });
    expect(docker.commands().map((command) => command.op)).toEqual(['wait', 'close']);
    expect(docker.kills()).toEqual([]);
  });

  it('ends stdin and kills the container once, however often stop is called', async () => {
    const docker = fakeDocker();
    const driver = await start(docker);
    const rejected = expect(driver.send({ op: 'snapshot' })).rejects.toMatchObject(goneBecause('stopped'));
    await Promise.all([driver.stop(), driver.stop()]);
    await driver.stop();
    await rejected;
    expect(docker.stdinEnded()).toBe(true);
    expect(docker.kills()).toEqual([['docker', 'kill', NAME]]);
    await expect(driver.send({ op: 'close' })).rejects.toMatchObject(goneBecause('stopped'));
  });

  it('waits briefly for a sandbox that ignores the end of stdin, then kills it', async () => {
    vi.useFakeTimers();
    const docker = fakeDocker({ exitsOnEof: false });
    const driver = await start(docker);
    const stopped = driver.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(docker.stdinEnded()).toBe(true);
    expect(docker.kills()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    await stopped;
    expect(docker.kills()).toHaveLength(1);
  });
});
