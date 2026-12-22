/**
 * `npm run shot`: screenshots the dashboard at phone, tablet and desktop widths so an
 * agent can look at its UI work before reporting it done.
 *
 *   npm run shot -- [route] [--url <base>] [--port <n>] [--out <dir>] [--widths 375,900,1440]
 *
 * Without --url the script reuses a server already answering on 127.0.0.1:<port>, or starts
 * the demo (`npm run demo:free`) in its own process group and stops that group afterwards.
 * With --url it never starts anything.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, type Page, type Response } from '@playwright/test';

const root = resolve(import.meta.dirname, '../..');
const demoStartTimeoutMs = 120_000;
const defaultWidths = [375, 900, 1440];
const viewportHeight = 900;

interface Options {
  route: string;
  url: string | undefined;
  port: number;
  out: string | undefined;
  widths: number[];
}

function usage(): string {
  return 'usage: npm run shot -- [route] [--url <base>] [--port <n>] [--out <dir>] [--widths 375,900,1440]';
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { route: '/', url: undefined, port: 4317, out: undefined, widths: defaultWidths };
  let routeSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      if (routeSeen) throw new Error(`Unexpected argument "${arg}". ${usage()}`);
      routeSeen = true;
      options.route = arg.startsWith('/') ? arg : `/${arg}`;
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined) throw new Error(`${name} needs a value. ${usage()}`);
    switch (name) {
      case '--url': {
        let parsed: URL;
        try {
          parsed = new URL(value);
        } catch {
          throw new Error(`--url is not a valid URL: ${value}`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`--url must be http or https: ${value}`);
        options.url = value;
        break;
      }
      case '--port': {
        const port = Number(value);
        if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`--port must be a port number: ${value}`);
        options.port = port;
        break;
      }
      case '--out':
        options.out = value;
        break;
      case '--widths': {
        const widths = value.split(',').map((item) => Number(item.trim()));
        if (widths.length === 0 || widths.some((width) => !Number.isInteger(width) || width < 200 || width > 4000)) {
          throw new Error(`--widths must be comma-separated widths between 200 and 4000: ${value}`);
        }
        options.widths = widths;
        break;
      }
      default:
        throw new Error(`Unknown option ${name}. ${usage()}`);
    }
  }
  return options;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** True when any HTTP response comes back from the base URL, whatever its status. */
async function answers(base: string): Promise<boolean> {
  try {
    const response = await fetch(`${base}/`, { signal: AbortSignal.timeout(1000), redirect: 'manual' });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

// The demo this script starts, if any. Its process group is what gets stopped.
let demo: ChildProcess | undefined;
let demoOutput: string[] = [];
let demoExited = false;
let stopping: Promise<void> | undefined;

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // The group is already gone.
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function startDemo(base: string, port: number): Promise<void> {
  const child = spawn('npm', ['run', 'demo:free'], {
    cwd: root,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      DASHBOARD_HOST: '127.0.0.1',
      DASHBOARD_PORT: String(port),
      DATA_DIR: resolve(root, '.data/shot-demo'),
    },
  });
  demo = child;
  const keep = (chunk: Buffer): void => {
    for (const line of chunk.toString().split('\n')) if (line.trim()) demoOutput.push(line);
    demoOutput = demoOutput.slice(-30);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  child.on('error', (error) => {
    demoOutput.push(error.message);
    demoExited = true;
  });
  child.on('exit', () => {
    demoExited = true;
  });

  console.log(`Starting the demo on ${base} (npm run demo:free) ...`);
  const deadline = Date.now() + demoStartTimeoutMs;
  while (Date.now() < deadline) {
    if (demoExited) throw new Error(`The demo exited before ${base} answered.\n${demoOutput.join('\n')}`);
    if (await answers(base)) return;
    await sleep(500);
  }
  throw new Error(`Timed out after ${demoStartTimeoutMs / 1000} s waiting for ${base} to answer.\n${demoOutput.join('\n')}`);
}

/** Stops the demo's whole process group: TERM first, KILL if it outlives five seconds. */
function stopDemo(): Promise<void> {
  if (!demo?.pid) return Promise.resolve();
  const pgid = demo.pid;
  stopping ??= (async () => {
    signalGroup(pgid, 'SIGTERM');
    const until = Date.now() + 5000;
    while (groupAlive(pgid) && Date.now() < until) await sleep(100);
    if (groupAlive(pgid)) signalGroup(pgid, 'SIGKILL');
  })();
  return stopping;
}

async function openPage(page: Page, target: string): Promise<Response> {
  let response: Response | null;
  try {
    response = await page.goto(target, { waitUntil: 'networkidle', timeout: 30_000 });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
    console.log(`networkidle did not settle for ${target}; falling back to load.`);
    response = await page.goto(target, { waitUntil: 'load', timeout: 30_000 });
  }
  if (!response) throw new Error(`No response for ${target}`);
  if (response.status() >= 400) throw new Error(`HTTP ${response.status()} for ${target}`);
  return response;
}

function slugFor(route: string): string {
  const url = new URL(route, 'http://placeholder.invalid');
  const slug = `${url.pathname}${url.search}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'root';
}

function stamp(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-');
}

async function run(options: Options): Promise<void> {
  const outDir = options.out ? resolve(options.out) : resolve(root, 'test-results/shots', stamp());
  const base = options.url ? options.url.replace(/\/+$/, '') : `http://127.0.0.1:${options.port}`;
  const target = `${base}${options.route}`;

  if (options.url) {
    if (!(await answers(base))) throw new Error(`Nothing answers at ${base}. Start the dashboard there, or drop --url so the script can start the demo.`);
  } else if (!(await answers(base))) {
    await startDemo(base, options.port);
  } else {
    console.log(`Reusing the server already answering on ${base}.`);
  }

  await mkdir(outDir, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.DASHBOARD_CHROMIUM_PATH || undefined });
  try {
    const slug = slugFor(options.route);
    let signInShown = false;
    for (const width of options.widths) {
      const context = await browser.newContext({ viewport: { width, height: viewportHeight } });
      try {
        const page = await context.newPage();
        await openPage(page, target);
        if (await page.locator('#sign-in-title, input[type="password"]').count() > 0) signInShown = true;
        const path = resolve(outDir, `${slug}-${width}.png`);
        await page.screenshot({ path, fullPage: true });
        console.log(path);
      } finally {
        await context.close();
      }
    }
    if (signInShown) {
      console.log(`Note: ${target} shows a sign-in screen. Live instances need sign-in; the demo does not.`);
    }
  } finally {
    await browser.close();
  }
}

async function main(): Promise<number> {
  let shuttingDown = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`\nReceived ${signal}; stopping.`);
    void stopDemo().finally(() => process.exit(130));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let options: Options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(errorMessage(error));
    return 2;
  }
  try {
    await run(options);
    return 0;
  } catch (error) {
    console.error(`shot failed: ${errorMessage(error)}`);
    return 1;
  } finally {
    await stopDemo();
  }
}

process.exitCode = await main();
process.exit();
