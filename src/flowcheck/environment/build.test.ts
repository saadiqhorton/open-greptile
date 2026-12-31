import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildEnvironment, removeSnapshot, type BuildEnvironmentInput } from './build.ts';
import { TRUSTED_DOMAINS } from '../network-policy.ts';
import type { DockerExec, DockerResult } from '../sandbox/image.ts';
import type { EnvironmentConfig, NetworkPolicy } from '../types.ts';

const OK: DockerResult = { code: 0, stdout: '', stderr: '' };
const OPEN: NetworkPolicy = { internet: true, domains: 'all', custom: [] };
const NONE: NetworkPolicy = { internet: false, domains: 'all', custom: [] };
const TRUSTED: NetworkPolicy = { internet: true, domains: 'trusted', custom: [] };
/** The shape startIsolatedEgress returns: an owned internal network and the proxy's container name. */
const LEASE = {
  networkName: 'flowcheck-net-7c9e6679-7425-40de-944b-e07fc1f90ae7',
  egressUrl: 'http://flowcheck-proxy-7c9e66797425:3128',
};

interface LeaseCall {
  image: string;
  allowedDomains: readonly string[];
  signal?: AbortSignal;
}

/** The value a `--env KEY=value` pair carries, or undefined when the key is absent. */
function envValue(args: string[], key: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--env') continue;
    const pair = args[i + 1] ?? '';
    if (pair.startsWith(`${key}=`)) return pair.slice(key.length + 1);
  }
  return undefined;
}

/** Records the leases a build asks for, in order with the docker calls it saw, and how often each closed. */
function fakeLease(calls: string[][]) {
  const seen: LeaseCall[] = [];
  let closed = 0;
  return {
    seen,
    closed: () => closed,
    startEgress: async (options: LeaseCall) => {
      seen.push(options);
      calls.push(['lease', 'start']);
      let open = true;
      return {
        ...LEASE,
        close: async () => {
          if (!open) return;
          open = false;
          closed += 1;
          calls.push(['lease', 'close']);
        },
      };
    },
  };
}

const config: EnvironmentConfig = {
  setupScript: 'npm ci\n',
  setupInstructions: '',
  buildNetwork: OPEN,
  reviewNetwork: OPEN,
};

interface FakeOptions {
  start?: DockerResult;
  hold?: boolean;
  onStart?: () => void;
  baseEntrypoint?: string;
  baseCmd?: string;
}

/** A fake docker that records every call and reads the build-time files it sees at create time. */
function fakeDocker(options: FakeOptions = {}) {
  const calls: string[][] = [];
  const seen: { envText?: string; envMode?: number; setupScript?: string; scriptMode?: number; mounts: string[] } = {
    mounts: [],
  };
  let kill: () => void = () => {};
  const exec: DockerExec = async (args) => {
    calls.push(args);
    const [command] = args;
    if (command === 'image' && args[1] === 'inspect') {
      const entrypoint = options.baseEntrypoint ?? '["docker-entrypoint.sh"]';
      return { ...OK, stdout: args[3].includes('Entrypoint') ? entrypoint : (options.baseCmd ?? '["sh"]') };
    }
    if (command === 'image' && args[1] === 'rm') return OK;
    if (command === 'create') {
      const envFile = args[args.indexOf('--env-file') + 1];
      seen.envText = readFileSync(envFile, 'utf8');
      seen.envMode = statSync(envFile).mode & 0o777;
      seen.mounts = args.flatMap((arg, i) => (args[i - 1] === '--mount' ? [arg] : []));
      const script = seen.mounts.find((mount) => mount.endsWith('target=/flowcheck-setup.sh,readonly')) ?? '';
      const source = /source=([^,]+)/.exec(script)?.[1] ?? '';
      seen.setupScript = readFileSync(source, 'utf8');
      seen.scriptMode = statSync(source).mode & 0o777;
      return OK;
    }
    if (command === 'rm') return OK;
    if (command === 'start') {
      if (options.hold) {
        const { promise, resolve } = Promise.withResolvers<DockerResult>();
        kill = () => resolve({ code: 137, stdout: '', stderr: '' });
        options.onStart?.();
        return promise;
      }
      options.onStart?.();
      return options.start ?? OK;
    }
    if (command === 'kill') {
      kill();
      return OK;
    }
    if (command === 'commit') return { ...OK, stdout: 'sha256:abc\n' };
    throw new Error(`unexpected docker ${args.join(' ')}`);
  };
  return { exec, calls, seen, commitArgs: () => calls.find((call) => call[0] === 'commit') ?? [] };
}

function buildInput(
  docker: { exec: DockerExec },
  overrides: Partial<BuildEnvironmentInput> = {},
): BuildEnvironmentInput {
  return {
    owner: 'Acme',
    repo: 'Web',
    commit: 'c0ffee',
    configHash: 'hash-1',
    config,
    variables: { API_TOKEN: 'sk-live-123456', MODE: 'ci' },
    workspace: '/srv/flowcheck/ws',
    workRoot: mkdtempSync(join(tmpdir(), 'env-build-')),
    baseImage: 'node:22-bookworm',
    exec: docker.exec,
    id: 'a1b2c3d4e5f6',
    now: () => 1_000,
    ...overrides,
  };
}

describe('buildEnvironment', () => {
  it('saves a named snapshot and keeps variables out of argv and the image', async () => {
    const docker = fakeDocker();
    const build = await buildEnvironment(buildInput(docker));

    expect(build).toMatchObject({
      status: 'succeeded',
      image: 'open-greptile-flowcheck-env:acme-web-a1b2c3d4e5f6',
      startedAt: 1_000,
      finishedAt: 1_000,
    });
    expect(docker.calls.flat().some((arg) => arg.includes('sk-live-123456'))).toBe(false);
    expect(docker.seen.envText).toBe('API_TOKEN=sk-live-123456\nMODE=ci\n');
    expect(docker.seen.envMode).toBe(0o600);

    const commit = docker.commitArgs();
    expect(commit).toEqual(expect.arrayContaining(['--change', 'ENV API_TOKEN=', 'ENV MODE=']));
    expect(commit.slice(-2)).toEqual(['flowcheck-build-a1b2c3d4e5f6', 'open-greptile-flowcheck-env:acme-web-a1b2c3d4e5f6']);
    expect(docker.calls).toContainEqual(['rm', '-f', 'flowcheck-build-a1b2c3d4e5f6']);
  });

  it('bind-mounts the checkout and the setup script read-only and never copies them in', async () => {
    const docker = fakeDocker();
    await buildEnvironment(buildInput(docker));

    expect(docker.calls.some((call) => call[0] === 'cp')).toBe(false);
    expect(docker.seen.mounts).toEqual([
      'type=bind,source=/srv/flowcheck/ws,target=/flowcheck-src,readonly',
      expect.stringMatching(/^type=bind,source=.+\/setup\.sh,target=\/flowcheck-setup\.sh,readonly$/),
    ]);
    expect(docker.seen.setupScript).toBe('npm ci\n');
    expect(docker.seen.scriptMode).toBe(0o644);
  });

  it('creates a writable container with the sandbox hardening and no tmpfs over the snapshot filesystem', async () => {
    const docker = fakeDocker();
    await buildEnvironment(buildInput(docker));
    const create = docker.calls.find((call) => call[0] === 'create') ?? [];
    const mounts = create.flatMap((arg, index) => (create[index - 1] === '--mount' ? [arg] : []));

    expect(create).toEqual(expect.arrayContaining(['--user', '1000:1000', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']));
    expect(create).toEqual(expect.arrayContaining(['--memory', '4096m', '--cpus', '2', '--pids-limit', '512']));
    expect(create).toEqual(expect.arrayContaining(['--network', 'bridge']));
    expect(create).not.toContain('--read-only');
    expect(create).not.toContain('--rm');
    expect(create).not.toContain('--tmpfs');
    expect(mounts.every((mount) => !mount.startsWith('type=tmpfs,') && !mount.includes('target=/tmp') && !mount.includes('target=/home/pwuser'))).toBe(true);
  });

  it('restores the base image entrypoint and command in the snapshot', async () => {
    const docker = fakeDocker({ baseEntrypoint: '["/usr/local/bin/flowcheck-entrypoint"]', baseCmd: 'null' });
    await buildEnvironment(buildInput(docker));

    expect(docker.commitArgs()).toEqual(
      expect.arrayContaining(['--change', 'ENTRYPOINT ["/usr/local/bin/flowcheck-entrypoint"]', 'CMD []']),
    );
  });

  it('snapshots an empty setup script', async () => {
    const docker = fakeDocker();
    const build = await buildEnvironment(buildInput(docker, { config: { ...config, setupScript: '' } }));

    expect(build.status).toBe('succeeded');
    expect(docker.seen.setupScript).toBe('');
  });

  it('uses no network for a none build and an isolated lease network for an allowlist build', async () => {
    const none = fakeDocker();
    await buildEnvironment(buildInput(none, { config: { ...config, buildNetwork: NONE } }));
    expect(none.calls.find((call) => call[0] === 'create')).toEqual(expect.arrayContaining(['--network', 'none']));

    const allowlist = fakeDocker();
    const lease = fakeLease(allowlist.calls);
    const build = await buildEnvironment(buildInput(allowlist, {
      config: { ...config, buildNetwork: TRUSTED },
      startEgress: lease.startEgress,
    }));

    expect(build.status).toBe('succeeded');
    // The lease runs its proxy container from the build's own base image (the sandbox image in production,
    // which is the image that carries the proxy module) with the policy's own domains, before any container exists.
    expect(lease.seen).toHaveLength(1);
    expect(lease.seen[0]?.image).toBe('node:22-bookworm');
    expect(lease.seen[0]?.allowedDomains).toEqual(TRUSTED_DOMAINS);
    const create = allowlist.calls.find((call) => call[0] === 'create') ?? [];
    // The build container joins only the lease network, never the host bridge, and reaches the proxy by name.
    expect(create[create.indexOf('--network') + 1]).toBe(LEASE.networkName);
    expect(create).not.toContain('bridge');
    // Both case variants come from the lease, so nothing the image or the workspace already set can win.
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
      expect(envValue(create, key)).toBe(LEASE.egressUrl);
    }
    expect(envValue(create, 'NODE_USE_ENV_PROXY')).toBe('1');
    // The proxy variables are stripped from the snapshot so a later run cannot inherit them from the image.
    expect(allowlist.commitArgs()).toEqual(expect.arrayContaining(['ENV HTTP_PROXY=', 'ENV HTTPS_PROXY=', 'ENV NO_PROXY=']));
    expect(allowlist.commitArgs()).toEqual(
      expect.arrayContaining(['ENV http_proxy=', 'ENV https_proxy=', 'ENV no_proxy=', 'ENV NODE_USE_ENV_PROXY=']),
    );
    // Cleanup order: the build container is gone before the lease releases its own proxy and network.
    expect(lease.closed()).toBe(1);
    const order = allowlist.calls.map((call) => call.slice(0, 2).join(' '));
    expect(order.indexOf('rm -f')).toBeLessThan(order.indexOf('lease close'));
    expect(order.indexOf('commit --change')).toBeLessThan(order.indexOf('lease close'));
  });

  it('fails an allowlist build before creating a container when the lease cannot start', async () => {
    const docker = fakeDocker();
    const build = await buildEnvironment(buildInput(docker, {
      config: { ...config, buildNetwork: TRUSTED },
      startEgress: async () => {
        throw new Error('docker network create failed');
      },
    }));

    expect(build.status).toBe('failed');
    expect(build.log).toContain('egress network could not start');
    expect(docker.calls.some((call) => call[0] === 'create')).toBe(false);
  });

  it('releases the lease when the build is cancelled and when the setup script fails', async () => {
    const controller = new AbortController();
    const cancelledDocker = fakeDocker({ hold: true, onStart: () => controller.abort() });
    const cancelledLease = fakeLease(cancelledDocker.calls);
    const cancelled = await buildEnvironment(buildInput(cancelledDocker, {
      config: { ...config, buildNetwork: TRUSTED },
      startEgress: cancelledLease.startEgress,
      signal: controller.signal,
    }));

    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.image).toBeUndefined();
    expect(cancelledLease.closed()).toBe(1);

    const failedDocker = fakeDocker({ start: { code: 1, stdout: '', stderr: 'boom\n' } });
    const failedLease = fakeLease(failedDocker.calls);
    const failed = await buildEnvironment(buildInput(failedDocker, {
      config: { ...config, buildNetwork: TRUSTED },
      startEgress: failedLease.startEgress,
    }));

    expect(failed.status).toBe('failed');
    expect(failedLease.closed()).toBe(1);
    expect(failedDocker.calls.some((call) => call[0] === 'commit')).toBe(false);
  });

  it('never leases a network for an open or none build and states every proxy variable empty', async () => {
    for (const policy of [OPEN, NONE]) {
      const docker = fakeDocker();
      const lease = fakeLease(docker.calls);
      const build = await buildEnvironment(buildInput(docker, {
        config: { ...config, buildNetwork: policy },
        startEgress: lease.startEgress,
      }));

      expect(build.status).toBe('succeeded');
      expect(lease.seen).toEqual([]);
      expect(lease.closed()).toBe(0);
      expect(docker.calls.some((call) => call[0] === 'lease')).toBe(false);

      const create = docker.calls.find((call) => call[0] === 'create') ?? [];
      expect(create[create.indexOf('--network') + 1]).toBe(policy === NONE ? 'none' : 'bridge');
      // No lease means no reachable proxy: every name is stated empty and Node's proxy switch is off,
      // so nothing inherited from the image can route the build through an outside proxy.
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']) {
        expect(envValue(create, key)).toBe('');
      }
      expect(envValue(create, 'NODE_USE_ENV_PROXY')).toBe('0');
      // A non-allowlist build never names a lease network and never bakes a proxy into its snapshot.
      expect(create).not.toContain(LEASE.networkName);
      expect(create.some((arg) => arg.includes(LEASE.egressUrl))).toBe(false);
      // The snapshot strips the proxy names for every network, so a proxy in the base image cannot be inherited.
      expect(docker.commitArgs()).toEqual(
        expect.arrayContaining(['ENV HTTP_PROXY=', 'ENV https_proxy=', 'ENV NODE_USE_ENV_PROXY=']),
      );
    }
  });

  it('fails with the exit status, redacts every non-empty variable value, and cleans up', async () => {
    const docker = fakeDocker({
      start: { code: 2, stdout: 'installing sk-live-123456 with ci and z\n', stderr: 'npm ERR\n' },
    });
    const workRoot = mkdtempSync(join(tmpdir(), 'env-build-'));
    const build = await buildEnvironment(buildInput(docker, {
      workRoot,
      // 'live-123' overlaps the token, 'ci' and 'z' are short enough that a length threshold would keep them,
      // and EMPTY must not turn the whole log into one replacement.
      variables: {
        API_TOKEN: 'sk-live-123456',
        OVERLAP: 'live-123',
        MODE: 'ci',
        FLAG: 'z',
        EMPTY: '',
      },
    }));

    expect(build.status).toBe('failed');
    expect(build.image).toBeUndefined();
    // The failure line survives, the overlapping values became one placeholder rather than a broken fragment,
    // and the short values are gone too. The captured streams keep their own trailing newlines.
    expect(build.log).toBe(
      'installing [redacted] with [redacted] and [redacted]\n\nnpm ERR\n\nsetup script exited with status 2',
    );
    expect(build.log).not.toContain('sk-live-123456');
    expect(build.log).not.toContain('live-123');
    expect(docker.calls.some((call) => call[0] === 'commit')).toBe(false);
    expect(docker.calls).toContainEqual(['rm', '-f', 'flowcheck-build-a1b2c3d4e5f6']);
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it('redacts before bounding the log, so a secret across the cut cannot survive', async () => {
    // The log keeps its last 20_000 characters, and the 33-character failure line follows the output. With 60
    // filler characters and 19_958 trailing ones the unredacted log is 20_067 characters long, so truncating
    // first would drop 67 and leave the '-ABCDEF' tail of the token in place. Redacting first replaces the
    // token with a placeholder, and the cut then falls inside that placeholder instead.
    const docker = fakeDocker({
      start: { code: 2, stdout: `${'x'.repeat(60)}sk-live-ABCDEF${'y'.repeat(19_958)}`, stderr: '' },
    });
    const build = await buildEnvironment(buildInput(docker, { variables: { API_TOKEN: 'sk-live-ABCDEF' } }));

    expect(build.status).toBe('failed');
    expect(build.log.length).toBe(20_000);
    expect(build.log).not.toContain('sk-live');
    expect(build.log).not.toContain('-ABCDEF');
  });

  it('reports a timeout when the setup run is killed at its deadline', async () => {
    const docker = fakeDocker({ start: { code: null, stdout: '', stderr: '' } });
    const build = await buildEnvironment(buildInput(docker));

    expect(build.status).toBe('failed');
    expect(build.log).toContain('build timed out');
    expect(docker.calls.some((call) => call[0] === 'commit')).toBe(false);
  });

  it('cancels a running setup, stops the container and saves no image', async () => {
    const controller = new AbortController();
    const workRoot = mkdtempSync(join(tmpdir(), 'env-build-'));
    const docker = fakeDocker({ hold: true, onStart: () => controller.abort() });
    const build = await buildEnvironment(buildInput(docker, { signal: controller.signal, workRoot }));

    expect(build.status).toBe('cancelled');
    expect(build.image).toBeUndefined();
    expect(docker.calls).toContainEqual(['kill', 'flowcheck-build-a1b2c3d4e5f6']);
    expect(docker.calls.some((call) => call[0] === 'commit')).toBe(false);
    expect(docker.calls).toContainEqual(['rm', '-f', 'flowcheck-build-a1b2c3d4e5f6']);
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it('reports a failed build instead of throwing when docker cannot run', async () => {
    const build = await buildEnvironment(buildInput({
      exec: async () => {
        throw new Error('spawn docker ENOENT');
      },
    }));

    expect(build.status).toBe('failed');
    expect(build.log).toContain('docker could not run');
  });

  it('reports every status update to onUpdate', async () => {
    const updates: string[] = [];
    await buildEnvironment(buildInput(fakeDocker(), { onUpdate: (build) => updates.push(build.status) }));
    expect(updates).toEqual(['building', 'succeeded']);
  });
});

describe('removeSnapshot', () => {
  it('removes an environment snapshot', async () => {
    const docker = fakeDocker();
    await removeSnapshot('open-greptile-flowcheck-env:acme-web-a1b2c3d4e5f6', docker.exec);
    expect(docker.calls).toEqual([['image', 'rm', 'open-greptile-flowcheck-env:acme-web-a1b2c3d4e5f6']]);
  });

  it('refuses images outside the environment repository', async () => {
    const docker = fakeDocker();
    for (const image of [
      'open-greptile-flowcheck:local',
      'open-greptile-flowcheck-env',
      'open-greptile-flowcheck-env:',
      'open-greptile-flowcheck-env:acme/web',
      'registry.example/open-greptile-flowcheck-env:acme-web',
      'open-greptile-flowcheck-env:acme-web:extra',
    ]) {
      await expect(removeSnapshot(image, docker.exec)).rejects.toThrow('refusing to remove an image outside the environment repository');
    }
    expect(docker.calls).toEqual([]);
  });
});
