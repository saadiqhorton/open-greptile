/**
 * `npm run status` — a few-second answer to "is the live instance up, and what
 * are its reviews doing?" Read-only: it never opens worker.sqlite, never runs the
 * config module (which creates DATA_DIR and probes the agent CLIs) and never
 * writes a file. Prints sections; exits 1 when no worker process is found or the
 * local dashboard does not answer, else 0.
 *
 * Nothing printed includes a secret: the Convex token is only read and sent as
 * a header, and job failure text goes through redact().
 */
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coordinatorConfig } from './config-schema.ts';
import { redact } from './redact.ts';
import type { Job } from './types.ts';

/** A running job older than this is reported as possibly stuck. */
export const stuckAfterMs = 15 * 60_000;
export const recentFinishedCount = 5;
const defaultPort = 4311;
/** USER_HZ on Linux; /proc start times are in clock ticks. */
const clockTicksPerSecond = 100;

type Env = Record<string, string | undefined>;

export interface WorkerProcess {
  pid: number;
  cwd: string | undefined;
  uptimeSeconds: number | undefined;
  demo: boolean;
  /** Undefined when /proc/<pid>/environ cannot be read (another user's process). */
  port: number | undefined;
}

/** `42s`, `7m`, `3h 5m`, `2d 4h`. Negative or invalid input (clock skew) reads as 0s. */
export function formatAge(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** The time a job last changed, falling back to when it was created. */
export function jobAgeMs(job: Pick<Job, 'createdAt' | 'updatedAt'>, now: number): number {
  return now - (job.updatedAt ?? job.createdAt);
}

/** Strictly older than the threshold: exactly 15 minutes is not stuck yet. */
export function isPossiblyStuck(job: Pick<Job, 'status' | 'createdAt' | 'updatedAt'>, now: number): boolean {
  return job.status === 'running' && jobAgeMs(job, now) > stuckAfterMs;
}

/**
 * The public URL to probe: PUBLIC_URL when set, else https on the first
 * DASHBOARD_ALLOWED_HOSTS entry, else undefined (the public check is skipped).
 */
export function resolvePublicUrl(env: Env): string | undefined {
  const explicit = env.PUBLIC_URL?.trim();
  if (explicit) return explicit;
  const first = (env.DASHBOARD_ALLOWED_HOSTS ?? '').split(',').map((value) => value.trim()).find(Boolean);
  return first ? `https://${first}/` : undefined;
}

/** Active jobs (oldest first) and the most recently updated finished jobs (newest first). */
export function selectJobs(jobs: Job[], now: number) {
  const active = jobs
    .filter((job) => job.status === 'queued' || job.status === 'running')
    .sort((a, b) => a.createdAt - b.createdAt);
  const finished = jobs
    .filter((job) => job.status !== 'queued' && job.status !== 'running')
    .sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt))
    .slice(0, recentFinishedCount);
  return { active, finished, now };
}

/** Parses a /proc/<pid>/cmdline or environ buffer (NUL-separated) into its entries. */
export function splitNul(buffer: string): string[] {
  return buffer.split('\0').filter((part) => part.length > 0);
}

/** Whether an argv is `node ... src/worker/main.ts` (a wrapping shell does not count). */
export function isWorkerArgv(argv: string[]): boolean {
  if (argv.length === 0 || !/^node/.test(basename(argv[0]))) return false;
  return argv.some((arg) => arg === 'src/worker/main.ts' || arg.endsWith('/src/worker/main.ts'));
}

/** Seconds since start, from the stat line's starttime field (field 22) and /proc/uptime. */
export function uptimeFromStat(statText: string, systemUptimeSeconds: number): number | undefined {
  const afterName = statText.slice(statText.lastIndexOf(')') + 2).split(' ');
  // afterName[0] is field 3 (state); starttime is field 22.
  const startTicks = Number(afterName[22 - 3]);
  if (!Number.isFinite(startTicks)) return undefined;
  return Math.max(0, systemUptimeSeconds - startTicks / clockTicksPerSecond);
}

export function portFromEnviron(environ: string[]): number | undefined {
  const entry = environ.find((item) => item.startsWith('DASHBOARD_PORT='));
  if (!entry) return defaultPort;
  const port = Number(entry.slice('DASHBOARD_PORT='.length));
  return Number.isInteger(port) && port > 0 ? port : defaultPort;
}

export interface ProcessScan {
  workers: WorkerProcess[];
  /** Set when /proc cannot be listed; the worker check is then inconclusive. */
  unavailable?: string;
}

/** Reads /proc. Only the current user's processes expose environ; others report no port. */
export function scanWorkers(procRoot = '/proc', ownPid = process.pid): ProcessScan {
  let entries: string[];
  try {
    entries = readdirSync(procRoot).filter((name) => /^\d+$/.test(name));
  } catch (error) {
    return { workers: [], unavailable: errorCode(error) };
  }
  const workers: WorkerProcess[] = [];
  let systemUptime: number | undefined;
  try {
    systemUptime = Number(readFileSync(`${procRoot}/uptime`, 'utf8').split(' ')[0]);
  } catch {
    systemUptime = undefined;
  }
  for (const name of entries) {
    const pid = Number(name);
    if (pid === ownPid) continue;
    let argv: string[];
    try {
      argv = splitNul(readFileSync(`${procRoot}/${name}/cmdline`, 'utf8'));
    } catch {
      continue;
    }
    if (!isWorkerArgv(argv)) continue;
    let cwd: string | undefined;
    try {
      cwd = readlinkSync(`${procRoot}/${name}/cwd`);
    } catch {
      cwd = undefined;
    }
    let uptimeSeconds: number | undefined;
    try {
      if (systemUptime !== undefined) uptimeSeconds = uptimeFromStat(readFileSync(`${procRoot}/${name}/stat`, 'utf8'), systemUptime);
    } catch {
      uptimeSeconds = undefined;
    }
    let port: number | undefined;
    try {
      port = portFromEnviron(splitNul(readFileSync(`${procRoot}/${name}/environ`, 'utf8')));
    } catch {
      port = undefined;
    }
    workers.push({ pid, cwd, uptimeSeconds, demo: argv.includes('--demo'), port });
  }
  return { workers };
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' ? code : error instanceof Error ? error.name : 'unknown_error';
}

export interface HttpProbe {
  ok: boolean;
  status?: number;
  /** An error code such as ECONNREFUSED or TimeoutError; never the message. */
  code?: string;
}

/** Any HTTP response counts as "answers" (a redirect to sign-in included). Redirects are not followed. */
export async function probeHttp(url: string, timeoutMs: number): Promise<HttpProbe> {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel().catch(() => undefined);
    return { ok: true, status: response.status };
  } catch (error) {
    const cause = (error as { cause?: { code?: unknown } })?.cause?.code;
    return { ok: false, code: typeof cause === 'string' ? cause : errorCode(error) };
  }
}

/** The dashboard's address as the worker binds it: DASHBOARD_HOST, default 127.0.0.1. */
export function dashboardUrl(env: Env, port: number): string {
  const host = env.DASHBOARD_HOST?.trim() || '127.0.0.1';
  const bracketed = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${bracketed}:${port}/`;
}

export function explainPublicStatus(status: number): string {
  if (status === 502 || status === 530) return 'tunnel answers, worker behind it does not';
  return status >= 200 && status < 400 ? 'reachable' : 'tunnel or origin returned an error';
}

/**
 * Settings the Setup page saved, read without writing. The real environment wins,
 * as it does in config.ts; the file is parsed here so config.ts is never imported.
 */
export function coordinatorFromEnv(env: Env, storedValues: Record<string, unknown> = {}) {
  const url = env.CONVEX_SITE_URL || (typeof storedValues.CONVEX_SITE_URL === 'string' ? storedValues.CONVEX_SITE_URL : undefined);
  const token = env.WORKER_TOKEN || (typeof storedValues.WORKER_TOKEN === 'string' ? storedValues.WORKER_TOKEN : undefined);
  return coordinatorConfig({ CONVEX_SITE_URL: url, WORKER_TOKEN: token });
}

export function readStoredValues(dataDir: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(resolve(dataDir, 'worker-settings.json'), 'utf8')) as { values?: Record<string, unknown> };
    return parsed.values && typeof parsed.values === 'object' ? parsed.values : {};
  } catch {
    return {};
  }
}

/** Same request as remote.ts listJobs(), without importing the config module it depends on. */
export async function fetchJobs(env: Env): Promise<Job[]> {
  const stored = readStoredValues(env.DATA_DIR ?? '.data');
  const config = coordinatorFromEnv(env, stored);
  if (!config.success) throw new Error('convex_not_configured');
  const { url, token } = config.data;
  const response = await fetch(new URL('/worker/history', url), {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`convex_request_failed_${response.status}`);
  const jobs = await response.json() as unknown;
  if (!Array.isArray(jobs)) throw new Error('convex_request_failed');
  return jobs as Job[];
}

function jobLine(job: Job, now: number): string {
  const repo = `${job.owner}/${job.repo}#${job.number}`;
  const age = formatAge(jobAgeMs(job, now));
  const stuck = isPossiblyStuck(job, now) ? '  possibly stuck' : '';
  return `  ${repo}  ${job.status}  ${age}${stuck}`;
}

function finishedLine(job: Job, now: number, env: Env): string {
  const repo = `${job.owner}/${job.repo}#${job.number}`;
  const parts = [`  ${repo}  ${job.status}  ${formatAge(jobAgeMs(job, now))} ago`];
  if (job.errorCode) parts.push(`code=${job.errorCode}`);
  if (job.failureReason) parts.push(`reason=${redact(job.failureReason, env, 200)}`);
  return parts.join('  ');
}

async function main() {
  const env = process.env;
  const now = Date.now();
  let exitCode = 0;

  console.info('Worker');
  const scan = scanWorkers();
  if (scan.unavailable) {
    console.info(`  process list unavailable (/proc: ${scan.unavailable}); cannot confirm the worker is running`);
  } else if (scan.workers.length === 0) {
    console.info('  not running (no `node ... src/worker/main.ts` process found)');
    exitCode = 1;
  } else {
    for (const worker of scan.workers) {
      const uptime = worker.uptimeSeconds === undefined ? 'uptime unknown' : `up ${formatAge(worker.uptimeSeconds * 1000)}`;
      const port = worker.port === undefined ? 'port unreadable' : `port ${worker.port}`;
      console.info(`  pid ${worker.pid}  ${uptime}  ${port}${worker.demo ? '  --demo' : ''}`);
      if (worker.cwd) console.info(`    cwd ${worker.cwd}`);
      if (worker.cwd?.startsWith('/tmp/')) console.info('    WARNING: running from /tmp (wiped on reboot)');
    }
  }

  console.info('\nDashboard');
  // The configured port decides the exit code; other workers' ports are informational
  // (a second, demo or scratch worker may be starting or stopping).
  const envPort = Number(env.DASHBOARD_PORT ?? defaultPort);
  const primary = await probeHttp(dashboardUrl(env, envPort), 3000);
  console.info(primary.ok ? `  ${dashboardUrl(env, envPort)} answered HTTP ${primary.status}` : `  ${dashboardUrl(env, envPort)} did not answer (${primary.code})`);
  if (!primary.ok) exitCode = 1;
  const others = [...new Set(scan.workers.map((worker) => worker.port).filter((port): port is number => port !== undefined && port !== envPort))];
  for (const port of others) {
    const probe = await probeHttp(dashboardUrl(env, port), 3000);
    console.info(`  other worker port ${port}: ${probe.ok ? `HTTP ${probe.status}` : `did not answer (${probe.code})`}`);
  }

  console.info('\nPublic');
  const publicUrl = resolvePublicUrl(env);
  if (!publicUrl) {
    console.info('  skipped (set PUBLIC_URL or DASHBOARD_ALLOWED_HOSTS)');
  } else {
    const probe = await probeHttp(publicUrl, 5000);
    if (probe.ok) console.info(`  HTTP ${probe.status}: ${explainPublicStatus(probe.status ?? 0)}`);
    else console.info(`  did not answer (${probe.code})`);
  }

  console.info('\nJobs');
  try {
    const { active, finished } = selectJobs(await fetchJobs(env), now);
    if (active.length === 0) console.info('  no queued or running jobs');
    for (const job of active) console.info(jobLine(job, now));
    if (finished.length) console.info('  recently finished:');
    for (const job of finished) console.info(finishedLine(job, now, env));
  } catch (error) {
    console.info(`  jobs unavailable (${redact(error instanceof Error ? error.message : 'unknown_error', env, 120)})`);
  }

  process.exitCode = exitCode;
}

// Runs only as the entry point, so the tests can import the pure functions.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
