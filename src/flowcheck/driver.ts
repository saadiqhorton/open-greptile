import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import { buildContainerArgs, requireMountPath, type ContainerOptions } from './sandbox/docker-args.ts';
import type { DriverCommand, DriverReply, FlowDriver } from './types.ts';

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_TIMER_MS = 2_147_483_647;
const ACTION_TIMEOUT_MS = 60_000;
// The sandbox's own default for a shell command without timeoutMs.
const SHELL_TIMEOUT_MS = 300_000;
const LIMIT_MARGIN_MS = 10_000;
// Until the first reply, a command also waits for the container to start and /work to be copied in.
const STARTUP_MS = 120_000;
const STOP_GRACE_MS = 2_000;
const KILL_WAIT_MS = 10_000;
export const OVERLAY_PATH = '/checkout';

export type DriverGoneReason = 'exited' | 'stopped' | 'aborted' | 'timeout' | 'unresponsive' | 'protocol';

export class DriverGoneError extends Error {
  readonly reason: DriverGoneReason;

  constructor(reason: DriverGoneReason) {
    super(`sandbox is gone: ${reason}`);
    this.name = 'DriverGoneError';
    this.reason = reason;
  }
}

/**
 * One sandbox run. For the allowlist network `networkName` and `egressUrl` must both come from the
 * caller's lease: the sandbox joins only the owned internal network and uses the lease proxy.
 * There is no bridge fallback, and neither field is accepted for the none or open networks.
 */
export interface DriverArgsOptions extends Omit<ContainerOptions, 'pids'> {
  /** Absent when the image is a built snapshot that already holds /work. */
  workspace?: string;
  /** A directory mounted read-only at OVERLAY_PATH, for the caller to copy over a snapshot's /work. */
  overlay?: string;
}

/** The part of a child process the driver uses. */
export interface DriverProcess {
  stdin: Writable;
  stdout: Readable;
  kill(signal: NodeJS.Signals): boolean;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'close', listener: () => void): unknown;
}

export type SpawnDriverProcess = (command: string, args: string[]) => DriverProcess;

export interface StartDriverOptions extends DriverArgsOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  dockerBin?: string;
  spawnProcess?: SpawnDriverProcess;
}

const snapshotSchema = z.strictObject({
  url: z.string(),
  title: z.string(),
  text: z.string().max(20_000),
  atMs: z.number().nonnegative(),
});

const id = z.number().int().positive();

const replySchema = z.discriminatedUnion('ok', [
  z.strictObject({
    id,
    ok: z.literal(true),
    atMs: z.number().nonnegative().optional(),
    snapshot: snapshotSchema.optional(),
    output: z.string().optional(),
    exitCode: z.number().int().nullable().optional(),
    artifact: z.string().max(200).optional(),
  }),
  z.strictObject({ id, ok: z.literal(false), error: z.string() }),
]);

const spawnDockerProcess: SpawnDriverProcess = (command, args) =>
  spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'] });

export function buildDriverArgs(options: DriverArgsOptions): string[] {
  const { image, workspace, overlay, evidenceDir } = options;
  const shared = buildContainerArgs(options);
  if (workspace !== undefined) requireMountPath('workspace', workspace);
  if (overlay !== undefined) requireMountPath('overlay', overlay);
  const hardening =
    workspace === undefined
      ? shared.hardening.filter(
          (arg, index, args) =>
            !(arg === '--tmpfs' && args[index + 1]?.startsWith('/home/pwuser:')) &&
            !(args[index - 1] === '--tmpfs' && arg.startsWith('/home/pwuser:')),
        )
      : shared.hardening;
  return [
    'run',
    '-i',
    ...hardening,
    ...(workspace === undefined ? ['-v', '/home/pwuser'] : []),
    '-v',
    // Anonymous copy-up volume keeps the snapshot's built dependencies writable during driver runs.
    workspace === undefined ? '/work' : `${workspace}:/work:rw`,
    ...(overlay === undefined ? [] : ['-v', `${overlay}:${OVERLAY_PATH}:ro`]),
    '-v',
    `${evidenceDir}:/evidence:rw`,
    ...shared.network,
    '--env',
    'FLOWCHECK_MODE=driver',
    image,
  ];
}

function commandLimit(command: DriverCommand): number {
  switch (command.op) {
    case 'shell':
      return (command.timeoutMs ?? SHELL_TIMEOUT_MS) + LIMIT_MARGIN_MS;
    case 'wait_url':
      return command.timeoutMs + LIMIT_MARGIN_MS;
    case 'wait':
      return command.ms + LIMIT_MARGIN_MS;
    default:
      return ACTION_TIMEOUT_MS + LIMIT_MARGIN_MS;
  }
}

/** Resolves true when `done` settles within `ms`. */
function settlesWithin(done: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void done.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function closedPromise(child: DriverProcess): Promise<void> {
  return new Promise((resolve) => {
    child.once('close', () => resolve());
  });
}

interface Pending {
  resolve(reply: DriverReply): void;
  reject(error: DriverGoneError): void;
}

/** Starts one sandbox in driver mode. The sandbox is untrusted: any reply out of protocol kills it. */
export async function startDriver(options: StartDriverOptions): Promise<FlowDriver> {
  const args = buildDriverArgs(options);
  const { name, timeoutMs, signal } = options;
  const dockerBin = options.dockerBin ?? 'docker';
  const spawnProcess = options.spawnProcess ?? spawnDockerProcess;
  if (signal?.aborted) throw new DriverGoneError('aborted');

  let child: DriverProcess;
  try {
    child = spawnProcess(dockerBin, args);
  } catch {
    throw new DriverGoneError('exited');
  }

  const closed = closedPromise(child);
  const pending = new Map<number, Pending>();
  const cancelled = new Set<number>();
  let lastId = 0;
  let answered = false;
  let gone: DriverGoneReason | undefined;
  let shutdown: Promise<void> | undefined;
  let parts: Buffer[] = [];
  let buffered = 0;

  async function killContainer(): Promise<void> {
    let killer: DriverProcess;
    try {
      killer = spawnProcess(dockerBin, ['kill', name]);
    } catch {
      return;
    }
    const done = closedPromise(killer);
    killer.on('error', () => undefined);
    killer.stdin.on('error', () => undefined);
    killer.stdin.end();
    killer.stdout.resume();
    if (!(await settlesWithin(done, KILL_WAIT_MS))) killer.kill('SIGKILL');
  }

  async function teardown(graceMs: number): Promise<void> {
    child.stdin.end();
    if (graceMs > 0) await settlesWithin(closed, graceMs);
    await killContainer();
    if (!(await settlesWithin(closed, STOP_GRACE_MS))) child.kill('SIGKILL');
  }

  function end(reason: DriverGoneReason, graceMs = 0): Promise<void> {
    if (shutdown) return shutdown;
    gone = reason;
    clearTimeout(overallTimer);
    signal?.removeEventListener('abort', onAbort);
    parts = [];
    const error = new DriverGoneError(reason);
    for (const waiting of pending.values()) waiting.reject(error);
    pending.clear();
    shutdown = teardown(graceMs);
    return shutdown;
  }

  function onLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      void end('protocol');
      return;
    }
    const parsed = replySchema.safeParse(value);
    if (!parsed.success) {
      void end('protocol');
      return;
    }
    const reply: DriverReply = parsed.data;
    answered = true;
    if (cancelled.delete(reply.id)) return;
    const waiting = pending.get(reply.id);
    if (!waiting) {
      void end('protocol');
      return;
    }
    pending.delete(reply.id);
    waiting.resolve(reply);
  }

  // Lines are split by hand so an endless line is refused before it is buffered whole.
  function onData(chunk: Buffer): void {
    let start = 0;
    while (gone === undefined && start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const piece = chunk.subarray(start, newline === -1 ? chunk.length : newline);
      buffered += piece.length;
      if (buffered > MAX_LINE_BYTES) {
        void end('protocol');
        return;
      }
      parts.push(piece);
      if (newline === -1) return;
      const line = Buffer.concat(parts, buffered).toString('utf8');
      parts = [];
      buffered = 0;
      start = newline + 1;
      onLine(line);
    }
  }

  const onAbort = (): void => void end('aborted');
  const overallTimer = setTimeout(() => void end('timeout'), Math.min(timeoutMs, MAX_TIMER_MS));
  signal?.addEventListener('abort', onAbort, { once: true });

  child.on('error', () => void end('exited'));
  child.stdin.on('error', () => void end('exited'));
  child.stdout.on('error', () => void end('exited'));
  child.stdout.on('data', onData);
  void closed.then(() => end('exited'));

  return {
    send(command, commandSignal) {
      if (gone !== undefined) return Promise.reject(new DriverGoneError(gone));
      const commandId = ++lastId;
      const cancelledReply: DriverReply = { id: commandId, ok: false, error: 'cancelled' };
      if (commandSignal?.aborted) return Promise.resolve(cancelledReply);

      return new Promise((resolve, reject) => {
        const limit = commandLimit(command) + (answered ? 0 : STARTUP_MS);
        const timer = setTimeout(() => void end('unresponsive'), Math.min(limit, MAX_TIMER_MS));
        const release = (): void => {
          clearTimeout(timer);
          commandSignal?.removeEventListener('abort', cancel);
        };
        const cancel = (): void => {
          release();
          pending.delete(commandId);
          cancelled.add(commandId);
          resolve(cancelledReply);
        };
        pending.set(commandId, {
          resolve: (reply) => {
            release();
            resolve(reply);
          },
          reject: (error) => {
            release();
            reject(error);
          },
        });
        commandSignal?.addEventListener('abort', cancel, { once: true });
        child.stdin.write(`${JSON.stringify({ ...command, id: commandId })}\n`);
      });
    },

    stop() {
      return end('stopped', STOP_GRACE_MS);
    },
  };
}
