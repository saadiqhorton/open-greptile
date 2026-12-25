import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./steps-desktop.mjs', () => ({ runDesktopFlow: vi.fn() }));
vi.mock('./steps-browser.mjs', () => ({ runBrowserFlow: vi.fn() }));

const { main, pollUntilReady, readPlan, writeResults } = await import('./run-flow.mjs');
const { runDesktopFlow } = await import('./steps-desktop.mjs');
const { runBrowserFlow } = await import('./steps-browser.mjs');

let root;
let readyUrl;
let server;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.statusCode = 200;
    res.end('ok');
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  readyUrl = `http://127.0.0.1:${server.address().port}/`;
});

afterAll(async () => {
  await new Promise((resolveClose) => server.close(resolveClose));
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'run-flow-test-'));
  runDesktopFlow.mockReset();
  runBrowserFlow.mockReset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function closedPortUrl() {
  return new Promise((resolveUrl) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolveUrl(`http://127.0.0.1:${port}/`));
    });
  });
}

function basePlan(overrides = {}) {
  return {
    setup: { start: 'exec sleep 30', readyUrl, readyTimeoutSeconds: 5 },
    appUrl: readyUrl,
    flows: [],
    maxParallel: 3,
    maxAttempts: 2,
    ...overrides,
  };
}

function flow(id, mode = 'desktop') {
  return {
    id,
    title: `Flow ${id}`,
    persona: 'Tester',
    mode,
    preconditions: [],
    surfaces: [],
    steps: [{ kind: 'wait_ms', ms: 1 }],
  };
}

async function makeCase(plan) {
  const dir = await mkdtemp(join(root, 'case-'));
  const evidenceDir = join(dir, 'evidence');
  const workDir = join(dir, 'work');
  await mkdir(evidenceDir);
  await mkdir(workDir);
  const planPath = join(dir, 'plan.json');
  await writeFile(planPath, JSON.stringify(plan));
  return { evidenceDir, workDir, planPath };
}

async function readResults(evidenceDir) {
  return JSON.parse(await readFile(join(evidenceDir, 'results.json'), 'utf8'));
}

describe('readPlan', () => {
  it('rejects bad JSON', async () => {
    const dir = await mkdtemp(join(root, 'bad-'));
    const path = join(dir, 'plan.json');
    await writeFile(path, '{not json');
    await expect(readPlan(path)).rejects.toThrow('plan is not valid JSON');
  });

  it('rejects a plan without setup.start', async () => {
    const dir = await mkdtemp(join(root, 'shape-'));
    const path = join(dir, 'plan.json');
    await writeFile(path, JSON.stringify({ setup: {}, flows: [] }));
    await expect(readPlan(path)).rejects.toThrow('plan has the wrong shape');
  });

  it('returns a valid plan', async () => {
    const dir = await mkdtemp(join(root, 'ok-'));
    const path = join(dir, 'plan.json');
    const plan = basePlan({ flows: [flow('a')] });
    await writeFile(path, JSON.stringify(plan));
    expect(await readPlan(path)).toEqual(plan);
  });
});

describe('writeResults', () => {
  it('writes the SandboxResults shape with mode 0600', async () => {
    const path = join(root, 'out', 'results.json');
    const results = {
      setup: { status: 'passed' },
      flows: [{ flowId: 'a', title: 'A', status: 'passed', attempts: [], durationMs: 5 }],
    };
    await writeResults(path, results);
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(results);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

describe('pollUntilReady', () => {
  it('returns true for a server that answers 200', async () => {
    expect(await pollUntilReady(readyUrl, 2000)).toBe(true);
  });

  it('returns false on timeout when nothing listens', async () => {
    const url = await closedPortUrl();
    expect(await pollUntilReady(url, 700)).toBe(false);
  });

  it('returns false on timeout when the server only answers 5xx', async () => {
    const failing = createServer((_req, res) => {
      res.statusCode = 503;
      res.end();
    });
    await new Promise((resolveListen) => failing.listen(0, '127.0.0.1', resolveListen));
    try {
      expect(await pollUntilReady(`http://127.0.0.1:${failing.address().port}/`, 700)).toBe(false);
    } finally {
      await new Promise((resolveClose) => failing.close(resolveClose));
    }
  });
});

describe('main', () => {
  it('returns 2 and writes nothing when the plan cannot be read', async () => {
    const { evidenceDir, workDir } = await makeCase(basePlan());
    const code = await main({ planPath: join(root, 'missing.json'), evidenceDir, workDir });
    expect(code).toBe(2);
    await expect(stat(join(evidenceDir, 'results.json'))).rejects.toThrow();
  });

  it('skips every flow when install fails', async () => {
    const plan = basePlan({
      setup: { install: 'exit 3', start: 'exec sleep 30', readyUrl, readyTimeoutSeconds: 5 },
      flows: [flow('a')],
    });
    const { evidenceDir, workDir, planPath } = await makeCase(plan);
    const code = await main({ planPath, evidenceDir, workDir });
    const results = await readResults(evidenceDir);
    expect(code).toBe(0);
    expect(results.setup).toEqual({ status: 'error', message: 'install failed' });
    expect(results.flows.map((f) => f.status)).toEqual(['skipped']);
    expect(runDesktopFlow).not.toHaveBeenCalled();
  });

  it('reports an error when the app never becomes ready', async () => {
    const plan = basePlan({
      setup: { start: 'exec sleep 30', readyUrl: await closedPortUrl(), readyTimeoutSeconds: 1 },
      flows: [flow('a')],
    });
    const { evidenceDir, workDir, planPath } = await makeCase(plan);
    const code = await main({ planPath, evidenceDir, workDir });
    const results = await readResults(evidenceDir);
    expect(code).toBe(0);
    expect(results.setup).toEqual({ status: 'error', message: 'app did not become ready' });
    expect(results.flows[0].status).toBe('skipped');
  });

  it('runs at most maxParallel flows at once, retries up to maxAttempts, and logs no URLs', async () => {
    let inFlight = 0;
    let peak = 0;
    runDesktopFlow.mockImplementation(async ({ flow: f, attempt }) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await sleep(40);
      inFlight -= 1;
      if (f.id === 'flaky') {
        return attempt === 2
          ? { status: 'passed', artifacts: ['flaky-2-screen.png'] }
          : { status: 'failed', failedStep: 0, message: 'not yet', artifacts: [] };
      }
      if (f.id === 'always') return { status: 'failed', failedStep: 0, message: 'nope', artifacts: [] };
      return { status: 'passed', artifacts: [] };
    });

    const flows = ['a', 'b', 'c', 'd', 'e', 'flaky', 'always'].map((id) => flow(id));
    const plan = basePlan({ flows, maxParallel: 2, maxAttempts: 2 });
    const { evidenceDir, workDir, planPath } = await makeCase(plan);

    const written = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });

    const code = await main({ planPath, evidenceDir, workDir });
    const results = await readResults(evidenceDir);
    const output = written.join('');

    expect(code).toBe(0);
    expect(peak).toBe(2);
    expect(results.setup).toEqual({ status: 'passed' });
    expect(results.flows.map((f) => f.flowId)).toEqual(['a', 'b', 'c', 'd', 'e', 'flaky', 'always']);

    const always = results.flows.find((f) => f.flowId === 'always');
    expect(always.status).toBe('failed');
    expect(always.attempts).toHaveLength(2);
    expect(always.attempts[1]).toMatchObject({ attempt: 2, status: 'failed', failedStep: 0, message: 'nope' });

    const flaky = results.flows.find((f) => f.flowId === 'flaky');
    expect(flaky.status).toBe('passed');
    expect(flaky.attempts).toHaveLength(2);
    expect(flaky.attempts[1].artifacts).toEqual(['flaky-2-screen.png']);
    expect(typeof flaky.durationMs).toBe('number');

    // 5 single passes + 2 attempts for flaky + 2 attempts for always.
    expect(runDesktopFlow).toHaveBeenCalledTimes(9);
    expect(output).toContain('flow flaky attempt 2: passed');
    expect(output).not.toContain('http');
  });

  it('launches Chromium once, records a video per browser attempt, and renames it into evidence', async () => {
    runBrowserFlow.mockImplementation(async ({ flow: f, attempt }) => ({
      status: 'passed',
      artifacts: [`${f.id}-${attempt}-screen.png`],
    }));

    let launches = 0;
    const launchBrowser = async () => {
      launches += 1;
      return {
        async newContext({ recordVideo }) {
          const rawPath = join(recordVideo.dir, 'raw.webm');
          const page = { video: () => ({ path: async () => rawPath }), evaluate: async () => {} };
          return {
            async newPage() {
              return page;
            },
            async close() {
              await writeFile(rawPath, 'webm');
            },
          };
        },
        async close() {},
      };
    };

    const plan = basePlan({ flows: [flow('billing-upgrade', 'browser'), flow('signup', 'browser')], maxAttempts: 2 });
    const { evidenceDir, workDir, planPath } = await makeCase(plan);
    const code = await main({ planPath, evidenceDir, workDir, launchBrowser });

    expect(code).toBe(0);
    expect(launches).toBe(1);
    const results = await readResults(evidenceDir);
    const billing = results.flows.find((f) => f.flowId === 'billing-upgrade');
    expect(billing.attempts[0].artifacts).toEqual(['billing-upgrade-1-screen.png', 'billing-upgrade-1.webm']);

    const entries = await readdir(evidenceDir);
    expect(entries).toEqual(expect.arrayContaining(['billing-upgrade-1.webm', 'signup-1.webm', 'results.json']));
    expect(entries.filter((name) => name.startsWith('.video-'))).toEqual([]);
  });
});

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
