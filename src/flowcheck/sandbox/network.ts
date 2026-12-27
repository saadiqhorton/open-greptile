import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { DEFAULT_PORT, READY_LINE, parseAllowedDomains } from '../../../docker/flowcheck/egress-proxy.mjs';
import { requireImageName } from './docker-args.ts';
import { execDocker, type DockerExec, type DockerResult } from './image.ts';

/**
 * The allowlist's Docker half: one internal network with no route out, and one hardened proxy
 * container that is the only thing on that network which can reach the internet.
 *
 * `--network none` isolates a sandbox completely; the ordinary bridge lets it reach anything.
 * The allowlist is neither. The sandbox joins the internal network, so a process that ignores
 * HTTP_PROXY has nowhere to go, and the proxy joins that internal network first and the ordinary
 * external bridge second, so it alone has an outside route. Enforcement is the topology, not the
 * proxy's cooperation.
 */

/** Where the sandbox image keeps the canonical proxy (docker/flowcheck/egress-proxy.mjs). */
const PROXY_SCRIPT = '/opt/flowcheck/egress-proxy.mjs';
/** The ordinary external bridge: the proxy's second network, and its only route outside. */
const EXTERNAL_NETWORK = 'bridge';
/** Bound on each docker network/container call while provisioning or cleaning up. */
const DOCKER_TIMEOUT_MS = 30_000;
/** Bound on removing the proxy container and its network. Both are attempted either way. */
const CLEANUP_TIMEOUT_MS = 10_000;
/** Bound on the wait for the proxy's ready line; the proxy prints it once it is listening. */
export const EGRESS_READY_TIMEOUT_MS = 30_000;
/** Grace the attached docker CLI gets to exit after its container is removed, before SIGKILL. */
export const EGRESS_EXIT_GRACE_MS = 5_000;
/** A proxy that writes more than this without a newline before reporting ready is not trusted. */
const READY_BUFFER_LIMIT = 64 * 1024;
const MAX_DIAGNOSTIC = 300;
const MAX_DIAGNOSTIC_BUFFER = 8_000;

export interface IsolatedEgressOptions {
  /** The image that carries the canonical proxy at PROXY_SCRIPT. */
  image: string;
  allowedDomains: readonly string[];
  signal?: AbortSignal;
  dockerBin?: string;
  /** Seam for unit tests: how docker is run. The default runs the real CLI. */
  exec?: DockerExec;
  /** Seam for unit tests: how the attached proxy container is started. The default spawns docker. */
  spawnProxy?: SpawnEgressProxy;
}

/** One allowlist lease: the network the sandbox must join, and the proxy it must use. */
export interface IsolatedEgress {
  networkName: string;
  egressUrl: string;
  close(): Promise<void>;
}

/**
 * The part of the attached `docker run` process the lease uses. It is deliberately narrower than
 * ChildProcess, so a unit test can model a proxy that never becomes ready without a daemon.
 */
export interface EgressProxyProcess {
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(signal: NodeJS.Signals): boolean;
  /** Called once when the process exits; `code` is null when a signal ended it. */
  onExit(listener: (code: number | null) => void): void;
  /** Called when the process cannot be started or its streams fail. */
  onError(listener: (error: Error) => void): void;
}

export type SpawnEgressProxy = (command: string, args: string[]) => EgressProxyProcess;

/**
 * Starts `docker run` attached (no `-d`) so the proxy's stdout carries its ready line. A child
 * that dies before that line makes the lease fail instead of leaving a proxy nobody checked.
 */
const spawnProxyContainer: SpawnEgressProxy = (command, args) => {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const exits: ((code: number | null) => void)[] = [];
  const errors: ((error: Error) => void)[] = [];
  let exitCode: number | null | undefined;
  let startError: Error | undefined;
  child.once('close', (code) => {
    exitCode = code;
    for (const listener of exits.splice(0)) listener(code);
  });
  child.once('error', (error) => {
    startError = error;
    for (const listener of errors.splice(0)) listener(error);
  });
  child.stdout.on('error', (error: Error) => {
    startError = error;
    for (const listener of errors.splice(0)) listener(error);
  });
  child.stderr.on('error', (error: Error) => {
    startError = error;
    for (const listener of errors.splice(0)) listener(error);
  });
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    kill: (signal) => child.kill(signal),
    // A late listener still learns the outcome, so cleanup never waits on a child that is gone.
    onExit: (listener) => {
      if (exitCode === undefined) exits.push(listener);
      else listener(exitCode);
    },
    onError: (listener) => {
      if (startError === undefined) errors.push(listener);
      else listener(startError);
    },
  };
};

/** The last line of output, for a failure message; never the whole buffered text. */
function lastLine(text: string): string | undefined {
  return text.trim().split('\n').filter(Boolean).at(-1)?.trim().slice(0, MAX_DIAGNOSTIC);
}

/** What a failed create/connect/remove is worth reporting. */
function dockerDetail(result: DockerResult): string {
  const line = lastLine(result.stderr);
  return line === undefined ? ` (docker exited with ${result.code})` : `: ${line}`;
}

/**
 * The proxy container's `docker run` arguments: its first and only network is the internal one,
 * with no published ports, no mounts, no host environment and no secrets, running nonroot on a
 * read-only filesystem with every capability dropped. The caller's image supplies node and the
 * canonical proxy; its own entrypoint, which would run a flow, is replaced.
 */
function proxyRunArgs(name: string, image: string, networkName: string, allowedDomainsJson: string): string[] {
  return [
    'run',
    '--rm',
    '--init',
    '--name',
    name,
    // Its first network is the internal one. The internal network has no route out, so the
    // engine's default gateway can only be the external bridge added later.
    '--network',
    networkName,
    '--user',
    '1000:1000',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '64',
    '--memory',
    '256m',
    '--cpus',
    '1',
    '--env',
    `FLOWCHECK_ALLOWED_DOMAINS=${allowedDomainsJson}`,
    '--entrypoint',
    'node',
    image,
    PROXY_SCRIPT,
  ];
}

/** Resolves once the proxy printed exactly its ready line; rejects on abort, exit or overrun. */
function waitForReady(proxy: EgressProxyProcess, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    let pending = '';
    let diagnostic = '';
    let settled = false;

    const failure = (reason: string): Error => {
      const last = lastLine(diagnostic);
      return new Error(last === undefined ? reason : `${reason}: ${last}`);
    };

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proxy.stdout.off('data', onOutput);
      proxy.stderr.off('data', onDiagnostic);
      signal?.removeEventListener('abort', onAbort);
      // The proxy is not expected to print anything else; drain it so a chatty container cannot
      // fill a pipe buffer and stall for the whole lease.
      proxy.stdout.resume();
      proxy.stderr.resume();
      if (error === undefined) resolve();
      else reject(error);
    };

    function onOutput(chunk: Buffer): void {
      pending += chunk.toString('utf8');
      for (let index = pending.indexOf('\n'); index !== -1; index = pending.indexOf('\n')) {
        const line = pending.slice(0, index).replace(/\r$/, '');
        pending = pending.slice(index + 1);
        // The line must be exactly the ready line: other output on it means no ready proxy.
        if (line === READY_LINE) {
          finish();
          return;
        }
      }
      if (pending.length > READY_BUFFER_LIMIT) {
        finish(failure('the egress proxy wrote an unbounded line before it reported ready'));
      }
    }

    function onDiagnostic(chunk: Buffer): void {
      diagnostic = (diagnostic + chunk.toString('utf8')).slice(-MAX_DIAGNOSTIC_BUFFER);
    }

    function onAbort(): void {
      finish(new Error('aborted'));
    }

    const timer = setTimeout(
      () => finish(failure(`the egress proxy did not report ready within ${EGRESS_READY_TIMEOUT_MS}ms`)),
      EGRESS_READY_TIMEOUT_MS,
    );

    proxy.stdout.on('data', onOutput);
    proxy.stderr.on('data', onDiagnostic);
    proxy.onExit((code) => {
      const how = code === null ? 'was ended by a signal' : `exited with ${code}`;
      finish(failure(`the egress proxy ${how} before it reported ready`));
    });
    proxy.onError((error) => finish(new Error(`the egress proxy could not start: ${error.message}`)));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted === true) finish(new Error('aborted'));
  });
}

/** Resolves true when the process is gone, false when it outlived the grace. */
function waitForExit(proxy: EgressProxyProcess, timeoutMs: number, exited: () => boolean): Promise<boolean> {
  if (exited()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, timeoutMs);
    proxy.onExit(done);
    // The exit may have happened while the listener above was being registered.
    if (exited()) done();
  });
}

/** Rejects with `aborted` when the signal fires first. The work itself keeps running. */
function bounded<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/** One cancel reason for the whole lease, so every caller sees the same `aborted` error. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new Error('aborted');
}

/**
 * Starts one allowlist lease: an owned internal network, then one proxy container that joins it
 * and then the ordinary bridge. Resolves only after the proxy printed its ready line and the
 * bridge is attached, so a caller may start the sandbox on `networkName` straight away. Any
 * failure, including a cancel, removes both owned resources before the promise rejects.
 *
 * Called for the allowlist only. There is no fallback that returns no lease: a caller with an
 * allowlist policy that cannot get one must not run anything.
 */
export async function startIsolatedEgress(options: IsolatedEgressOptions): Promise<IsolatedEgress> {
  const { image, signal, dockerBin = 'docker' } = options;
  throwIfAborted(signal);
  requireImageName(image);
  // Canonical proxy validation, so a bad policy stops here instead of opening up inside it.
  const allowedDomains = parseAllowedDomains(JSON.stringify(options.allowedDomains));
  const exec = options.exec ?? execDocker(dockerBin);
  const spawnProxy = options.spawnProxy ?? spawnProxyContainer;

  const suffix = randomUUID();
  const networkName = `flowcheck-net-${suffix}`;
  const proxyName = `flowcheck-proxy-${suffix}`;

  let proxy: EgressProxyProcess | undefined;
  // Set before the create call, not after it: docker may have made the network even when its CLI
  // reported failure or the caller stopped waiting, so a failed or cancelled start removes it.
  let networkAttempted = false;
  let proxyExited = false;
  let proxyAttempted = false;
  let active = false;
  let closing: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();

  // Every docker call is remembered so cleanup can wait for one the caller stopped waiting for.
  const run = (args: string[], timeoutMs: number): Promise<DockerResult> => {
    const call = exec(args, timeoutMs);
    pending.add(call);
    void call.then(
      () => pending.delete(call),
      () => pending.delete(call),
    );
    return call;
  };

  // A CLI exit is not proof that the daemon removed its container. Only a successful removal
  // or Docker's explicit missing-resource response establishes that cleanup is complete.
  const remove = async (args: string[]): Promise<void> => {
    const result = await run(args, CLEANUP_TIMEOUT_MS);
    if (result.code !== 0 && !/no such (?:container|network)|network .+ not found/i.test(result.stderr)) {
      throw new Error(`could not remove the egress resource${dockerDetail(result)}`);
    }
  };

  const removeProxy = async (): Promise<void> => {
    let failure: unknown;
    try {
      await remove(['rm', '--force', proxyName]);
    } catch {
      await run(['kill', proxyName], CLEANUP_TIMEOUT_MS).catch(() => undefined);
      try {
        await remove(['rm', '--force', proxyName]);
      } catch (error) {
        failure = error;
      }
    }
    if (proxy !== undefined && !(await waitForExit(proxy, EGRESS_EXIT_GRACE_MS, () => proxyExited))) {
      proxy.kill('SIGKILL');
      if (!(await waitForExit(proxy, EGRESS_EXIT_GRACE_MS, () => proxyExited))) {
        throw new Error('the egress proxy CLI did not exit after SIGKILL');
      }
    }
    // A missing response can race with the attached run creating its container. Recheck after
    // that CLI is reaped, even when the first removal succeeded or reported nothing to remove.
    if (proxy !== undefined || failure !== undefined) await remove(['rm', '--force', proxyName]);
  };

  const shutdown = async (): Promise<void> => {
    active = false;
    // DockerExec calls have a deadline and are reaped before settling. Wait for an in-flight
    // create/connect before removal so it cannot land afterwards and orphan its resource.
    await Promise.allSettled([...pending]);
    const failures: unknown[] = [];
    if (proxyAttempted) {
      try { await removeProxy(); } catch (error) { failures.push(error); }
    }
    if (networkAttempted) {
      try { await remove(['network', 'rm', networkName]); } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'could not clean up isolated egress resources');
  };

  // Share in-flight and successful cleanup, but let the owner retry a failed attempt after its
  // workload has detached from the network.
  const close = (): Promise<void> => {
    closing ??= shutdown().catch((error: unknown) => {
      closing = undefined;
      throw error;
    });
    return closing;
  };

  try {
    networkAttempted = true;
    const created = await bounded(
      run(['network', 'create', '--driver', 'bridge', '--internal', networkName], DOCKER_TIMEOUT_MS),
      signal,
    );
    if (created.code !== 0) {
      throw new Error(`could not create the egress network${dockerDetail(created)}`);
    }
    throwIfAborted(signal);

    proxyAttempted = true;
    const running = spawnProxy(dockerBin, proxyRunArgs(proxyName, image, networkName, JSON.stringify(allowedDomains)));
    proxy = running;
    const onStopped = (): void => {
      proxyExited = true;
      // A dead proxy no longer provides a usable lease; do not keep its network orphaned if
      // the caller has not reached its own finally yet. The owner can retry failed cleanup.
      if (active) void close().catch(() => {});
    };
    running.onExit(onStopped);
    running.onError(() => {
      if (active) void close().catch(() => {});
    });

    await waitForReady(running, signal);

    const attached = await bounded(run(['network', 'connect', EXTERNAL_NETWORK, proxyName], DOCKER_TIMEOUT_MS), signal);
    if (attached.code !== 0) {
      throw new Error(`could not attach the egress proxy to ${EXTERNAL_NETWORK}${dockerDetail(attached)}`);
    }
    // A cancel that landed while the last call was in flight must not yield a lease nobody owns.
    throwIfAborted(signal);
    if (proxyExited) throw new Error('the egress proxy stopped while attaching its external network');
    active = true;
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'isolated egress startup failed and cleanup was incomplete');
    }
    throw error;
  }

  return {
    networkName,
    egressUrl: `http://${proxyName}:${DEFAULT_PORT}`,
    close,
  };
}
