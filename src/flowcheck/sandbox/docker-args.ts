import { isAbsolute } from 'node:path';
import type { NetworkMode } from '../types.ts';

export interface ContainerOptions {
  name: string;
  image: string;
  evidenceDir: string;
  network: NetworkMode;
  /**
   * For the allowlist network only: the internal Docker network the egress lease created, and the
   * sole network this container may join. It is never the ordinary bridge.
   */
  networkName?: string;
  /** For the allowlist network only: the proxy address the lease reported, reachable on it. */
  egressUrl?: string;
  memoryMb?: number;
  cpus?: number;
  pids?: number;
}

export interface SandboxRunOptions extends ContainerOptions {
  workspace: string;
  planFile: string;
  envFile: string;
  desktop?: boolean;
}

const NAME_PATTERN = /^flowcheck-[a-z0-9-]{4,60}$/;
const IMAGE_PATTERN = /^[a-z0-9][a-z0-9._/:-]{0,200}$/;
const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/;
const EGRESS_URL_PATTERN = /^http:\/\/[a-z0-9.-]+:\d{2,5}$/;
/** An internal network an egress lease created; never `bridge`, `none` or `host`. */
const MANAGED_NETWORK_PATTERN = /^flowcheck-net-[a-z0-9][a-z0-9-]{3,62}$/;
/** Every proxy variable a sandbox must not inherit, in both cases tools read. */
const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'] as const;
/** Node's switch for reading a proxy from the environment; fetch ignores the variables without it. */
const NODE_PROXY_ENV_KEY = 'NODE_USE_ENV_PROXY';

export function requireMountPath(label: string, value: string): void {
  if (!isAbsolute(value) || /[,:]/.test(value)) {
    throw new Error(`${label} must be an absolute path without "," or ":"`);
  }
}

/** Validates a Docker image reference, so no caller passes an option or a malformed name. */
export function requireImageName(image: string): void {
  if (!IMAGE_PATTERN.test(image)) {
    throw new Error('invalid image name');
  }
}

/**
 * The allowlist's lease, when there is one. An allowlist container may join only the internal
 * network the lease owns and may use only the proxy address that lease reported: a missing or
 * unusable lease fails here rather than leaving the container on the bridge, where a process that
 * ignores the proxy would reach anything. A lease on any other mode is a caller bug, not a
 * silently ignored field, because those modes have no proxy to point at.
 */
function leaseFor(network: NetworkMode, networkName?: string, egressUrl?: string): { name: string; url: string } | undefined {
  if (network !== 'allowlist') {
    if (networkName !== undefined || egressUrl !== undefined) throw new Error('egress lease is only valid for the allowlist network');
    return undefined;
  }
  if (networkName === undefined || !MANAGED_NETWORK_PATTERN.test(networkName)) {
    throw new Error('allowlist network requires a managed flowcheck-net-* networkName');
  }
  if (egressUrl === undefined || !EGRESS_URL_PATTERN.test(egressUrl)) {
    throw new Error('allowlist network requires a valid egressUrl');
  }
  return { name: networkName, url: egressUrl };
}

/**
 * The proxy policy the sandbox runs under. It never inherits one from the worker's environment
 * or an old build snapshot: the allowlist lease supplies the only proxy it can reach, and every
 * other mode states that no proxy exists. Tools disagree on which case they read (curl and Node
 * read the lowercase names, many others the uppercase ones), so both cases always carry the same
 * decision. These `--env` values beat `--env-file`, so a run that names a different proxy cannot
 * override the policy the network enforces.
 */
function proxyArgs(lease: { url: string } | undefined): string[] {
  const bypass = 'localhost,127.0.0.1';
  return [
    ...PROXY_ENV_KEYS.flatMap((key) => {
      if (lease === undefined) return ['--env', `${key}=`];
      const value = key.toLowerCase() === 'no_proxy' ? bypass : lease.url;
      return ['--env', `${key}=${value}`];
    }),
    // Node's fetch reads the proxy from the environment only while this switch is on.
    '--env',
    `${NODE_PROXY_ENV_KEY}=${lease === undefined ? '0' : '1'}`,
  ];
}

/**
 * Validates what every sandbox shares and returns the `docker run` arguments that go before
 * (`hardening`) and after (`network`) the caller's own mounts.
 */
export function buildContainerArgs(options: ContainerOptions): { hardening: string[]; network: string[] } {
  const { name, image, evidenceDir, network, networkName, egressUrl, memoryMb, cpus, pids } = options;

  if (!NAME_PATTERN.test(name)) {
    throw new Error('invalid container name');
  }
  requireImageName(image);
  requireMountPath('evidenceDir', evidenceDir);
  const lease = leaseFor(network, networkName, egressUrl);

  const hardening = [
    '--rm',
    '--init',
    '--name',
    name,
    '--user',
    '1000:1000',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,exec,nosuid,size=512m',
    '--tmpfs',
    '/home/pwuser:rw,exec,nosuid,uid=1000,gid=1000,size=1g',
    '--env',
    'HOME=/home/pwuser',
    '--shm-size',
    '1g',
    '--memory',
    `${memoryMb ?? 4096}m`,
    '--cpus',
    String(cpus ?? 2),
    '--pids-limit',
    String(pids ?? 512),
    '--ulimit',
    'nofile=4096:4096',
    '--workdir',
    '/work',
  ];

  // An allowlist container joins only its lease's internal network; none and open keep their
  // existing none and bridge, and never receive a lease.
  const joined = lease?.name ?? (network === 'none' ? 'none' : 'bridge');
  return { hardening, network: [...proxyArgs(lease), '--network', joined] };
}

export function buildDockerRunArgs(options: SandboxRunOptions): string[] {
  const { image, workspace, evidenceDir, planFile, envFile, desktop } = options;
  const shared = buildContainerArgs(options);
  requireMountPath('workspace', workspace);
  requireMountPath('planFile', planFile);
  requireMountPath('envFile', envFile);

  const args: string[] = [
    'run',
    ...shared.hardening,
    '-v',
    `${workspace}:/work:rw`,
    '-v',
    `${evidenceDir}:/evidence:rw`,
    '-v',
    `${planFile}:/flowcheck/plan.json:ro`,
    '--env-file',
    envFile,
    ...shared.network,
  ];

  if (desktop === true) {
    args.push('--env', 'FLOWCHECK_DESKTOP=1');
  }

  args.push(image);
  return args;
}

export function buildEnvFileText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => {
      if (!ENV_KEY_PATTERN.test(key)) {
        throw new Error('invalid env key');
      }
      if (/[\n\r\0]/.test(value)) {
        throw new Error('env value contains a line break or NUL');
      }
      return `${key}=${value}\n`;
    })
    .join('');
}
