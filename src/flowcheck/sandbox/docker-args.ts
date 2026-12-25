import { isAbsolute } from 'node:path';
import type { NetworkMode } from '../types.ts';

export interface SandboxRunOptions {
  name: string;
  image: string;
  workspace: string;
  evidenceDir: string;
  planFile: string;
  envFile: string;
  network: NetworkMode;
  egressUrl?: string;
  memoryMb?: number;
  cpus?: number;
  pids?: number;
  desktop?: boolean;
}

const NAME_PATTERN = /^flowcheck-[a-z0-9-]{4,60}$/;
const IMAGE_PATTERN = /^[a-z0-9][a-z0-9._/:-]{0,200}$/;
const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/;
const EGRESS_URL_PATTERN = /^http:\/\/[a-z0-9.-]+:\d{2,5}$/;

function requireMountPath(label: string, value: string): void {
  if (!isAbsolute(value) || /[,:]/.test(value)) {
    throw new Error(`${label} must be an absolute path without "," or ":"`);
  }
}

export function buildDockerRunArgs(options: SandboxRunOptions): string[] {
  const {
    name,
    image,
    workspace,
    evidenceDir,
    planFile,
    envFile,
    network,
    egressUrl,
    memoryMb,
    cpus,
    pids,
    desktop,
  } = options;

  if (!NAME_PATTERN.test(name)) {
    throw new Error('invalid container name');
  }
  if (!IMAGE_PATTERN.test(image)) {
    throw new Error('invalid image name');
  }
  requireMountPath('workspace', workspace);
  requireMountPath('evidenceDir', evidenceDir);
  requireMountPath('planFile', planFile);
  requireMountPath('envFile', envFile);

  const allowlist = network === 'allowlist';
  if (allowlist && (egressUrl === undefined || !EGRESS_URL_PATTERN.test(egressUrl))) {
    throw new Error('allowlist network requires a valid egressUrl');
  }

  const args: string[] = [
    'run',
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
    '-v',
    `${workspace}:/work:rw`,
    '-v',
    `${evidenceDir}:/evidence:rw`,
    '-v',
    `${planFile}:/flowcheck/plan.json:ro`,
    '--env-file',
    envFile,
    '--network',
    network === 'none' ? 'none' : 'bridge',
  ];

  if (allowlist) {
    args.push(
      '--env',
      `HTTP_PROXY=${egressUrl}`,
      '--env',
      `HTTPS_PROXY=${egressUrl}`,
      '--env',
      'NO_PROXY=localhost,127.0.0.1',
    );
  }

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
