import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { toSandboxNetwork } from '../network-policy.ts';
import { buildContainerArgs, buildEnvFileText, requireMountPath } from '../sandbox/docker-args.ts';
import type { DockerExec, DockerResult } from '../sandbox/image.ts';
import { startIsolatedEgress, type IsolatedEgress } from '../sandbox/network.ts';
import type { EnvironmentBuild, EnvironmentConfig } from '../types.ts';

export interface BuildEnvironmentInput {
  owner: string;
  repo: string;
  commit: string;
  configHash: string;
  config: EnvironmentConfig;
  variables: Record<string, string>;
  /** Absolute path of a prepared checkout. Bind-mounted read-only and copied into /work. */
  workspace: string;
  /** Absolute directory for the build's temporary files. */
  workRoot: string;
  baseImage: string;
  exec: DockerExec;
  timeoutMs?: number;
  now?: () => number;
  id?: string;
  signal?: AbortSignal;
  /** Default startIsolatedEgress. Injection seam for tests: the lease itself is production code. */
  startEgress?: typeof startIsolatedEgress;
  onUpdate?: (build: EnvironmentBuild) => void;
}

export class EnvironmentBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentBuildError';
  }
}

const REPOSITORY = 'open-greptile-flowcheck-env';
const REPOSITORY_PREFIX = `${REPOSITORY}:`;
const SNAPSHOT_TAG = /^[a-z0-9][a-z0-9_.-]{0,127}$/;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const STEP_TIMEOUT_MS = 5 * 60_000;
const CLEANUP_TIMEOUT_MS = 60_000;
const LOG_LIMIT = 20_000;
const SOURCE_PATH = '/flowcheck-src';
const SCRIPT_PATH = '/flowcheck-setup.sh';
const SETUP_COMMAND = [
  `cp -a ${SOURCE_PATH}/. /work/ && sh ${SCRIPT_PATH};`,
  'status=$?;',
  'if [ "$status" -eq 0 ]; then rm -rf /tmp/* /tmp/.[!.]* /tmp/..?* 2>/dev/null; fi;',
  'exit $status',
].join(' ');
// The managed proxy environment the build container gets from its lease. None of it may survive into the
// committed snapshot: a later run re-derives it from its own lease, and a stale host address would silently
// bypass or break the policy. Lowercase variants and Node's proxy switch are stripped too, because the tools
// inside an image read them just as well.
const PROXY_NAMES = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
];

interface Outcome {
  status: 'succeeded' | 'failed' | 'cancelled';
  message?: string;
}

function invalid<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    throw new EnvironmentBuildError(error instanceof Error ? error.message : 'invalid build input');
  }
}

/** The snapshot keeps /tmp and $HOME, so the build must not mount tmpfs over them. */
function withoutTmpfs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--tmpfs') {
      i++;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

function snapshotName(owner: string, repo: string, short: string): string {
  const slug = `${owner}-${repo}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 100);
  return `${REPOSITORY_PREFIX}${slug}-${short}`;
}

/**
 * Every non-empty variable value is a secret: the build API carries no visibility metadata, so short values are
 * redacted too. Coverage is marked for every occurrence in the whole text before anything is emitted, so values
 * that overlap each other collapse into a single placeholder, an inserted placeholder is never redacted again, and
 * a secret that straddles the log limit is still matched whole. The result is bounded only at the very end.
 */
function redact(text: string, values: string[]): string {
  const secrets = [...new Set(values)].filter((value) => value !== '');
  if (secrets.length === 0) return text.slice(-LOG_LIMIT);
  const covered = new Uint8Array(text.length);
  for (const secret of secrets) {
    for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1)) {
      covered.fill(1, at, at + secret.length);
    }
  }
  const pieces: string[] = [];
  let size = 0;
  let index = text.length;
  while (index > 0 && size < LOG_LIMIT) {
    const masked = covered[index - 1] === 1;
    let start = index - 1;
    while (start > 0 && (covered[start - 1] === 1) === masked) start -= 1;
    const piece = masked ? '[redacted]' : text.slice(start, index);
    pieces.push(piece);
    size += piece.length;
    index = start;
  }
  return pieces.reverse().join('').slice(-LOG_LIMIT);
}

class BuildRun {
  readonly output: string[] = [];
  readonly #input: BuildEnvironmentInput;
  readonly #now: () => number;
  readonly #deadline: number;
  readonly #name: string;
  readonly #snapshot: string;
  #dir: string | undefined;
  /** The allowlist lease this build owns; released only after its container is gone. */
  #egress: IsolatedEgress | undefined;

  constructor(input: BuildEnvironmentInput, id: string, now: () => number) {
    this.#input = input;
    this.#now = now;
    this.#deadline = now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const short = id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
    this.#name = `flowcheck-build-${short}`;
    this.#snapshot = snapshotName(input.owner, input.repo, short);
  }

  async run(): Promise<Outcome & { image?: string }> {
    try {
      await this.#execute();
      return { status: 'succeeded', image: this.#snapshot };
    } catch (error) {
      if (this.#input.signal?.aborted) return { status: 'cancelled', message: 'build cancelled' };
      return { status: 'failed', message: error instanceof EnvironmentBuildError ? error.message : 'build failed' };
    } finally {
      await this.#cleanup();
    }
  }

  async #execute(): Promise<void> {
    const { config, variables, workspace, workRoot, baseImage, signal } = this.#input;
    const { network, allowedDomains } = toSandboxNetwork(config.buildNetwork);
    invalid(() => requireMountPath('workspace', workspace));
    const entrypoint = await this.#baseCommand('Entrypoint');
    const cmd = await this.#baseCommand('Cmd');

    await mkdir(workRoot, { recursive: true, mode: 0o700 });
    this.#dir = await mkdtemp(join(workRoot, 'build-'));
    const scriptFile = join(this.#dir, 'setup.sh');
    const envFile = join(this.#dir, 'env');
    await writeFile(scriptFile, config.setupScript, { mode: 0o644 });
    await writeFile(envFile, invalid(() => buildEnvFileText(variables)), { mode: 0o600 });

    // Only an allowlist build gets a lease; none and open keep their existing none/bridge network.
    if (network === 'allowlist') {
      try {
        this.#egress = await (this.#input.startEgress ?? startIsolatedEgress)({
          image: baseImage,
          allowedDomains,
          ...(signal === undefined ? {} : { signal }),
        });
      } catch {
        throw new EnvironmentBuildError('egress network could not start');
      }
    }

    // The build container joins only the lease's internal network; buildContainerArgs refuses allowlist without it.
    const sandbox = invalid(() =>
      buildContainerArgs({
        name: this.#name,
        image: baseImage,
        evidenceDir: workRoot,
        network,
        ...(this.#egress === undefined ? {} : { egressUrl: this.#egress.egressUrl, networkName: this.#egress.networkName }),
      }),
    );
    const hardening = withoutTmpfs(sandbox.hardening).filter((arg) => arg !== '--rm' && arg !== '--read-only');

    await this.#call(
      [
        'create',
        ...hardening,
        '--mount', `type=bind,source=${workspace},target=${SOURCE_PATH},readonly`,
        '--mount', `type=bind,source=${scriptFile},target=${SCRIPT_PATH},readonly`,
        '--entrypoint', 'sh',
        '--env-file', envFile,
        ...sandbox.network,
        baseImage,
        '-c', SETUP_COMMAND,
      ],
      'container create',
    );

    if (signal?.aborted) throw new EnvironmentBuildError('build cancelled');
    const kill = () => {
      void this.#input.exec(['kill', this.#name], CLEANUP_TIMEOUT_MS).catch(() => undefined);
    };
    signal?.addEventListener('abort', kill, { once: true });
    let started: DockerResult;
    try {
      started = await this.#run(['start', '-a', this.#name], Infinity);
    } finally {
      signal?.removeEventListener('abort', kill);
    }
    this.output.push(started.stdout, started.stderr);
    if (started.code === null) throw new EnvironmentBuildError('build timed out');
    if (started.code !== 0) throw new EnvironmentBuildError(`setup script exited with status ${started.code}`);
    if (signal?.aborted) throw new EnvironmentBuildError('build cancelled');

    // The proxy environment belongs to this build's lease, never to the user's variables or the snapshot:
    // every name is reset to empty, and a variable that shares a name is reset once. The proxy names are
    // reset for every network, so a proxy baked into the base image cannot be inherited by a later run.
    const resets = [
      ...new Set([...Object.keys(variables), ...PROXY_NAMES]),
    ].flatMap((name) => ['--change', `ENV ${name}=`]);
    await this.#call(
      [
        'commit',
        ...resets,
        '--change', `ENTRYPOINT ${JSON.stringify(entrypoint)}`,
        '--change', `CMD ${JSON.stringify(cmd)}`,
        this.#name,
        this.#snapshot,
      ],
      'snapshot commit',
    );
  }

  async #baseCommand(field: 'Entrypoint' | 'Cmd'): Promise<string[]> {
    const result = await this.#call(
      ['image', 'inspect', '--format', `{{json .Config.${field}}}`, this.#input.baseImage],
      'reading base image',
    );
    let value: unknown;
    try {
      value = JSON.parse(result.stdout.trim() || 'null');
    } catch {
      throw new EnvironmentBuildError('base image command is not readable');
    }
    if (value === null) return [];
    if (Array.isArray(value) && value.every((part) => typeof part === 'string')) return value;
    throw new EnvironmentBuildError('base image command is not readable');
  }

  async #call(args: string[], label: string): Promise<DockerResult> {
    const result = await this.#run(args, STEP_TIMEOUT_MS);
    if (result.code === null) throw new EnvironmentBuildError(`${label} timed out`);
    if (result.code !== 0) {
      this.output.push(result.stderr);
      throw new EnvironmentBuildError(`${label} failed`);
    }
    return result;
  }

  async #run(args: string[], timeoutMs: number): Promise<DockerResult> {
    if (this.#input.signal?.aborted) throw new EnvironmentBuildError('build cancelled');
    const budget = this.#deadline - this.#now();
    if (budget <= 0) throw new EnvironmentBuildError('build timed out');
    try {
      return await this.#input.exec(args, Math.min(timeoutMs, budget));
    } catch {
      throw new EnvironmentBuildError('docker could not run');
    }
  }

  async #cleanup(): Promise<void> {
    // Docker first: a container that still exists keeps its endpoint on the lease network alive.
    await this.#input.exec(['rm', '-f', this.#name], CLEANUP_TIMEOUT_MS).catch(() => undefined);
    if (this.#dir !== undefined) await rm(this.#dir, { recursive: true, force: true }).catch(() => undefined);
    const egress = this.#egress;
    this.#egress = undefined;
    await egress?.close().catch(() => undefined);
  }
}

/**
 * Runs the setup script in a container from the base image and saves the result as a snapshot image.
 * Never throws for a failed build: the returned record has status 'failed' or 'cancelled'.
 */
export async function buildEnvironment(input: BuildEnvironmentInput): Promise<EnvironmentBuild> {
  const now = input.now ?? Date.now;
  const id = input.id ?? randomUUID();
  const started: EnvironmentBuild = {
    id,
    owner: input.owner,
    repo: input.repo,
    configHash: input.configHash,
    commit: input.commit,
    status: 'building',
    log: '',
    startedAt: now(),
  };
  input.onUpdate?.({ ...started });

  const run = new BuildRun(input, id, now);
  const outcome = await run.run();
  const finished: EnvironmentBuild = {
    ...started,
    status: outcome.status,
    log: redact([...run.output, outcome.message ?? ''].join('\n'), Object.values(input.variables)),
    finishedAt: now(),
  };
  if (outcome.status === 'succeeded') finished.image = outcome.image;
  input.onUpdate?.({ ...finished });
  return finished;
}

/** Removes a snapshot made by buildEnvironment. Refuses any image outside the Flowcheck environment repository. */
export async function removeSnapshot(image: string, exec: DockerExec): Promise<void> {
  const tag = image.startsWith(REPOSITORY_PREFIX) ? image.slice(REPOSITORY_PREFIX.length) : '';
  if (!SNAPSHOT_TAG.test(tag)) {
    throw new EnvironmentBuildError('refusing to remove an image outside the environment repository');
  }
  const result = await exec(['image', 'rm', image], CLEANUP_TIMEOUT_MS);
  if (result.code !== 0 && !result.stderr.includes('No such image')) {
    throw new EnvironmentBuildError('docker could not remove the image');
  }
}
