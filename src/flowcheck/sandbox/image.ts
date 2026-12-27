import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Protocol version of the sandbox's driver channel (driver.mjs and src/flowcheck/driver.ts).
 * It is part of the image tag, so an older tag such as :local never counts as ready for this
 * protocol: the name differs, image inspect misses, and the worker builds the current image.
 * Bump it whenever the channel changes in a way an older sandbox cannot speak.
 *
 * driver-v2: the sandbox image also carries the canonical egress proxy at
 * /opt/flowcheck/egress-proxy.mjs, which an allowlist lease runs as a separate container.
 * A driver-v1 or :local image has no such module, so it can never serve an allowlist run.
 */
const SANDBOX_IMAGE_PROTOCOL = 'driver-v2';

/** The sandbox image every Flowcheck run uses. The worker builds it from docker/flowcheck when it is missing. */
export const SANDBOX_IMAGE = `open-greptile-flowcheck:${SANDBOX_IMAGE_PROTOCOL}`;
const SANDBOX_CONTEXT = fileURLToPath(new URL('../../../docker/flowcheck', import.meta.url));

const PROBE_TIMEOUT_MS = 10_000;
const BUILD_TIMEOUT_MS = 30 * 60_000;
const MAX_OUTPUT = 8_000;
const MAX_ERROR = 300;

export type SandboxImageState = 'ready' | 'missing' | 'building' | 'failed';

export interface SandboxStatus {
  docker: { available: boolean; version?: string };
  image: { name: string; state: SandboxImageState; error?: string };
}

export interface DockerResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type DockerExec = (args: string[], timeoutMs: number) => Promise<DockerResult>;

/** Runs docker without a shell and keeps the tail of its output. Rejects when docker cannot start. */
export function execDocker(dockerBin = 'docker'): DockerExec {
  return (args, timeoutMs) =>
    new Promise((resolve, reject) => {
      const child = spawn(dockerBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-MAX_OUTPUT); });
      child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-MAX_OUTPUT); });
      // The CLI must actually exit at the deadline: SIGTERM alone can leave provisioning or
      // cleanup waiting forever, and a late create could otherwise outlive its owner's cleanup.
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
}

function lastLine(text: string): string | undefined {
  const line = text.trim().split('\n').filter(Boolean).at(-1)?.trim();
  return line ? line.slice(0, MAX_ERROR) : undefined;
}

/** Resolves with the work, or rejects when the signal aborts first. The work itself keeps going. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/** The worker's Flowcheck sandbox image: its status for the dashboard, and one shared build when it is missing. */
export class SandboxImage {
  readonly name: string;
  private readonly exec: DockerExec;
  private readonly context: string;
  private building: Promise<void> | undefined;
  private lastError: string | undefined;

  constructor(exec: DockerExec = execDocker(), name = SANDBOX_IMAGE, context = SANDBOX_CONTEXT) {
    this.exec = exec;
    this.name = name;
    this.context = context;
  }

  async status(): Promise<SandboxStatus> {
    const version = await this.exec(['version', '--format', '{{.Server.Version}}'], PROBE_TIMEOUT_MS).catch(() => undefined);
    if (version?.code !== 0) {
      return { docker: { available: false }, image: { name: this.name, state: 'missing' } };
    }
    const docker = { available: true, version: version.stdout.trim() || undefined };
    if (this.building) return { docker, image: { name: this.name, state: 'building' } };
    if (await this.present()) return { docker, image: { name: this.name, state: 'ready' } };
    return this.lastError === undefined
      ? { docker, image: { name: this.name, state: 'missing' } }
      : { docker, image: { name: this.name, state: 'failed', error: this.lastError } };
  }

  /**
   * Makes the image ready, building it when it is missing. A caller that is already cancelled starts
   * no build; an abort during a build stops the wait, not the build.
   */
  async ensure(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.building && (await this.present())) return;
    signal?.throwIfAborted();
    await untilAborted(this.build(), signal);
  }

  /** Starts a build, or joins the one already running. */
  build(): Promise<void> {
    if (!this.building) {
      const building = this.runBuild().finally(() => { this.building = undefined; });
      // A build nobody waits for any more must not fail the worker; its error stays in status().
      building.catch(() => {});
      this.building = building;
    }
    return this.building;
  }

  private async runBuild(): Promise<void> {
    this.lastError = undefined;
    let result: DockerResult;
    try {
      result = await this.exec(['build', '-t', this.name, this.context], BUILD_TIMEOUT_MS);
    } catch (error) {
      this.lastError = error instanceof Error ? error.message.slice(0, MAX_ERROR) : 'docker could not start';
      throw new Error(this.lastError);
    }
    if (result.code !== 0) {
      this.lastError = lastLine(result.stderr) ?? `docker build exited with ${result.code}`;
      throw new Error(this.lastError);
    }
  }

  private async present(): Promise<boolean> {
    const result = await this.exec(['image', 'inspect', '--format', '{{.Id}}', this.name], PROBE_TIMEOUT_MS).catch(() => undefined);
    return result?.code === 0;
  }
}
