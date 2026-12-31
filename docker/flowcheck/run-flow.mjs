// Container entry point for Flowcheck sandbox runs. Plain ESM, imports nothing from src/.
// Reads /flowcheck/plan.json, runs setup, readiness and seed, runs the flows and writes
// /evidence/results.json. Logs step-level progress only; never logs URLs, env values or plan contents.

import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserProxyFromEnv } from './browser-proxy.mjs';
import { execTimeoutMs } from './steps-desktop.mjs';

const DEFAULT_PLAN_PATH = '/flowcheck/plan.json';
const DEFAULT_EVIDENCE_DIR = '/evidence';
const DEFAULT_WORK_DIR = '/work';
const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;
const SEED_TIMEOUT_MS = 5 * 60 * 1000;
const READY_INTERVAL_MS = 500;
const READY_PROBE_TIMEOUT_MS = 2000;
const CLEANUP_LIMIT_MS = 10000;
const STOP_GRACE_MS = 3000;
const MESSAGE_LIMIT = 500;
const EXIT_PLAN_UNREADABLE = 2;

export function log(line) {
  process.stdout.write(`${line}\n`);
}

function sleep(ms, { unref = false } = {}) {
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    if (unref) timer.unref();
  });
}

function truncate(text) {
  const value = String(text ?? '');
  return value.length > MESSAGE_LIMIT ? value.slice(0, MESSAGE_LIMIT) : value;
}

function positiveInt(value, fallback) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** Reads and validates /flowcheck/plan.json. Never includes plan text in the error. */
export async function readPlan(path) {
  const text = await readFile(path, 'utf8');
  let plan;
  try {
    plan = JSON.parse(text);
  } catch {
    throw new Error('plan is not valid JSON');
  }
  if (!isRecord(plan) || !isRecord(plan.setup) || typeof plan.setup.start !== 'string' || !Array.isArray(plan.flows)) {
    throw new Error('plan has the wrong shape');
  }
  return plan;
}

/** Writes SandboxResults as JSON with mode 0600 (temp file, then rename). */
export async function writeResults(path, results) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(results, null, 2)}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

async function answersBelow500(url) {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(READY_PROBE_TIMEOUT_MS) });
    response.body?.cancel().catch(() => {});
    return response.status < 500;
  } catch {
    return false;
  }
}

/** Polls url until it answers with a status below 500. Resolves false on timeout. */
export async function pollUntilReady(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await answersBelow500(url)) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(READY_INTERVAL_MS, remaining));
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has already exited.
  }
}

/** Runs a shell command in its own process group. Output goes to outFd. */
function runShell(command, { cwd, timeoutMs, outFd }) {
  return new Promise((resolveRun) => {
    let timer;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveRun(result);
    };
    const child = spawn('sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', outFd, outFd] });
    timer = setTimeout(() => {
      signalGroup(child.pid, 'SIGKILL');
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    child.on('error', () => finish({ code: null, timedOut: false }));
    child.on('close', (code) => finish({ code, timedOut: false }));
  });
}

/** Starts the app in its own process group. Output is appended to outFd. */
function startApp(command, { cwd, outFd }) {
  const child = spawn('sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', outFd, outFd] });
  child.on('error', () => {});
  return child;
}

async function stopApp(child) {
  if (!child || child.pid === undefined) return;
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
    signalGroup(child.pid, 'SIGTERM');
    await Promise.race([exited, sleep(STOP_GRACE_MS)]);
  }
  signalGroup(child.pid, 'SIGKILL');
}

async function cleanup(state) {
  const work = Promise.all([stopApp(state.app), state.browser?.close().catch(() => {})]);
  await Promise.race([work, sleep(CLEANUP_LIMIT_MS, { unref: true })]);
}

function execCommand(file, args) {
  return new Promise((resolveExec, rejectExec) => {
    execFile(file, args, { timeout: execTimeoutMs(file, args) }, (error) => {
      if (error) rejectExec(error);
      else resolveExec();
    });
  });
}

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    // Fall through to the known install locations.
  }
  const dirs = [...(process.env.NODE_PATH ?? '').split(delimiter).filter(Boolean), '/opt/flowcheck/node_modules'];
  for (const dir of dirs) {
    const entry = join(dir, 'playwright', 'index.mjs');
    if (existsSync(entry)) return import(pathToFileURL(entry).href);
  }
  throw new Error('playwright is not installed');
}

async function launchChromium() {
  const { chromium } = await loadPlaywright();
  // Chromium ignores the container's proxy variables on its own. Refuse to start the scripted
  // browser without the egress route when the allowlist container states one.
  const proxy = browserProxyFromEnv();
  return chromium.launch({ args: ['--no-sandbox'], ...(proxy ? { proxy } : {}) });
}

function normalizeOutcome(raw) {
  if (!isRecord(raw)) return { status: 'error', message: 'step returned no result', artifacts: [] };
  const status = ['passed', 'failed', 'error'].includes(raw.status) ? raw.status : 'error';
  const outcome = {
    status,
    artifacts: Array.isArray(raw.artifacts) ? raw.artifacts.map(String) : [],
  };
  if (Number.isInteger(raw.failedStep)) outcome.failedStep = raw.failedStep;
  if (raw.message !== undefined) outcome.message = truncate(raw.message);
  return outcome;
}

async function runStep(step) {
  try {
    return normalizeOutcome(await step());
  } catch (error) {
    return normalizeOutcome({ status: 'error', message: error?.message ?? 'step failed' });
  }
}

function failure(message) {
  return { status: 'error', message, artifacts: [] };
}

function skippedFlow(flow) {
  return { flowId: flow.id, title: flow.title, status: 'skipped', attempts: [], durationMs: 0 };
}

async function showCaption(page, text) {
  try {
    await page.evaluate((value) => {
      let el = document.getElementById('flowcheck-caption');
      if (!el) {
        el = document.createElement('div');
        el.id = 'flowcheck-caption';
        Object.assign(el.style, {
          position: 'fixed',
          left: '0',
          right: '0',
          bottom: '0',
          padding: '12px 16px',
          background: 'rgba(0, 0, 0, 0.75)',
          color: '#fff',
          font: '16px sans-serif',
          textAlign: 'center',
          zIndex: '2147483647',
          pointerEvents: 'none',
        });
        (document.body || document.documentElement).appendChild(el);
      }
      el.textContent = value;
    }, String(text));
  } catch {
    // Captions are cosmetic; a closed page must not fail the flow.
  }
}

/** Closes the context (which finalises the video) and moves the video into evidence. */
async function finishVideo(context, page, flow, attempt, evidenceDir) {
  const video = page.video();
  try {
    await context.close();
    if (!video) return null;
    const name = `${flow.id}-${attempt}.webm`;
    await rename(await video.path(), join(evidenceDir, name));
    return name;
  } catch {
    return null;
  }
}

async function runBrowserAttempt(flow, attempt, ctx) {
  let browser;
  try {
    browser = await ctx.getBrowser();
  } catch {
    return failure('browser launch failed');
  }
  const videoDir = await mkdtemp(join(ctx.evidenceDir, `.video-${flow.id}-${attempt}-`));
  let context = null;
  try {
    context = await browser.newContext({ recordVideo: { dir: videoDir } });
    const page = await context.newPage();
    const outcome = await runStep(() =>
      ctx.steps.runBrowserFlow({
        page,
        flow,
        appUrl: ctx.appUrl,
        evidenceDir: ctx.evidenceDir,
        attempt,
        onCaption: (text) => showCaption(page, text),
      }),
    );
    const videoName = await finishVideo(context, page, flow, attempt, ctx.evidenceDir);
    if (videoName) outcome.artifacts.push(videoName);
    return outcome;
  } catch {
    if (context) await context.close().catch(() => {});
    return failure('browser attempt failed');
  } finally {
    await rm(videoDir, { recursive: true, force: true }).catch(() => {});
  }
}

function runDesktopAttempt(flow, attempt, ctx) {
  return runStep(() =>
    ctx.steps.runDesktopFlow({
      flow,
      evidenceDir: ctx.evidenceDir,
      attempt,
      // Desktop captions are drawn by the desktop step module itself.
      onCaption: async () => {},
      exec: execCommand,
    }),
  );
}

async function runFlow(flow, ctx) {
  const startedAt = Date.now();
  const attempts = [];
  for (let attempt = 1; attempt <= ctx.maxAttempts; attempt += 1) {
    const outcome =
      flow.mode === 'desktop' ? await runDesktopAttempt(flow, attempt, ctx) : await runBrowserAttempt(flow, attempt, ctx);
    attempts.push({ attempt, ...outcome });
    log(`flow ${flow.id} attempt ${attempt}: ${outcome.status}`);
    if (outcome.status === 'passed') break;
  }
  const last = attempts.at(-1);
  return {
    flowId: flow.id,
    title: flow.title,
    status: last.status,
    attempts,
    durationMs: Date.now() - startedAt,
  };
}

/** Maps items with at most `limit` running at once. Results keep item order. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function loadSteps(flows) {
  const steps = {};
  if (flows.some((flow) => flow.mode !== 'desktop')) {
    steps.runBrowserFlow = (await import('./steps-browser.mjs')).runBrowserFlow;
  }
  if (flows.some((flow) => flow.mode === 'desktop')) {
    steps.runDesktopFlow = (await import('./steps-desktop.mjs')).runDesktopFlow;
  }
  return steps;
}

async function runFlows(plan, { evidenceDir, launchBrowser, state }) {
  const maxParallel = positiveInt(plan.maxParallel, 3);
  const maxAttempts = positiveInt(plan.maxAttempts, 2);
  const appUrl = plan.appUrl ?? originOf(plan.setup.readyUrl);
  const steps = await loadSteps(plan.flows);

  const getBrowser = createBrowserGetter(launchBrowser, state);

  const ctx = { evidenceDir, appUrl, maxAttempts, steps, getBrowser };
  return mapLimit(plan.flows, maxParallel, (flow) => runFlow(flow, ctx));
}

/** Runs install, start, readiness and seed. Returns { ok: true } or { ok: false, message }. */
async function prepareApp(plan, { evidenceDir, workDir, state }) {
  const setupFd = openSync(join(evidenceDir, 'setup.log'), 'a');
  const appFd = openSync(join(evidenceDir, 'app.log'), 'a');
  try {
    if (plan.setup.install) {
      log('setup: install started');
      const { code } = await runShell(plan.setup.install, { cwd: workDir, timeoutMs: INSTALL_TIMEOUT_MS, outFd: setupFd });
      if (code !== 0) {
        log('setup: install failed');
        return { ok: false, message: 'install failed' };
      }
    }

    log('setup: app starting');
    state.app = startApp(plan.setup.start, { cwd: workDir, outFd: appFd });
    const timeoutMs = positiveInt(plan.setup.readyTimeoutSeconds, 120) * 1000;
    if (!(await pollUntilReady(plan.setup.readyUrl, timeoutMs))) {
      log('setup: app not ready');
      return { ok: false, message: 'app did not become ready' };
    }

    if (plan.seed) {
      log('setup: seed started');
      const { code } = await runShell(plan.seed, { cwd: workDir, timeoutMs: SEED_TIMEOUT_MS, outFd: setupFd });
      if (code !== 0) {
        log('setup: seed failed');
        return { ok: false, message: 'seed failed' };
      }
    }
    log('setup: ready');
    return { ok: true };
  } finally {
    closeSync(setupFd);
    closeSync(appFd);
  }
}

async function execute(plan, { evidenceDir, workDir, launchBrowser, state }) {
  const setup = await prepareApp(plan, { evidenceDir, workDir, state });
  if (!setup.ok) {
    return { setup: { status: 'error', message: setup.message }, flows: plan.flows.map(skippedFlow) };
  }
  const flows = await runFlows(plan, { evidenceDir, launchBrowser, state });
  return { setup: { status: 'passed' }, flows };
}

/**
 * Runs one sandbox pass. Returns the process exit code: 2 when the plan cannot be read
 * (nothing is written), otherwise 0 after results.json is written (1 if it cannot be written).
 */
/**
 * Starts Chromium at most once at a time. A failed launch is forgotten, so a later attempt can try again.
 */
export function createBrowserGetter(launch, state) {
  let pending = null;
  return () => {
    pending ??= Promise.resolve()
      .then(launch)
      .then((browser) => {
        state.browser = browser;
        return browser;
      })
      .catch((error) => {
        pending = null;
        throw error;
      });
    return pending;
  };
}

export async function main(options = {}) {
  const planPath = options.planPath ?? process.env.FLOWCHECK_PLAN ?? DEFAULT_PLAN_PATH;
  const evidenceDir = options.evidenceDir ?? DEFAULT_EVIDENCE_DIR;
  const workDir = options.workDir ?? DEFAULT_WORK_DIR;
  const launchBrowser = options.launchBrowser ?? launchChromium;

  let plan;
  try {
    plan = await readPlan(planPath);
  } catch {
    log('plan unreadable');
    return EXIT_PLAN_UNREADABLE;
  }

  const state = { app: null, browser: null };
  let results;
  try {
    results = await execute(plan, { evidenceDir, workDir, launchBrowser, state });
  } catch {
    log('run failed');
    results = { setup: { status: 'error', message: 'runner error' }, flows: plan.flows.map(skippedFlow) };
  }

  let exitCode = 0;
  try {
    await writeResults(join(evidenceDir, 'results.json'), results);
  } catch {
    log('could not write results');
    exitCode = 1;
  }
  await cleanup(state);
  log('run finished');
  return exitCode;
}

export async function run() {
  const code = await main();
  process.exit(code);
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  run();
}

export default run;
