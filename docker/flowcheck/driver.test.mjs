import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const DRIVER = fileURLToPath(new URL('./driver.mjs', import.meta.url));
const systemChromium = spawnSync('which', ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'], {
  encoding: 'utf8',
}).stdout?.trim().split('\n')[0];
const requestedChromium = process.env.FLOWCHECK_CHROMIUM_EXECUTABLE_PATH || systemChromium || undefined;


const PAGES = {
  '/': `<!doctype html><html><head><title>Driver demo</title></head><body>
    <h1>Order form</h1>
    <label>Email <input type="email" id="email"></label>
    <label>Secret <input type="password" value="hunter2-value"></label>
    <select aria-label="Plan"><option>Free</option><option>Pro</option></select>
    <label><input type="checkbox"> Accept terms</label>
    <button onclick="document.getElementById('out').textContent = 'Saved ' + document.getElementById('email').value">Save</button>
    <p id="out"></p>
    <p style="display:none">Never shown</p>
    <iframe src="/frame" title="Widget"></iframe>
    <div id="host"></div>
    <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button>Inside shadow</button>';</script>
    <button onclick="alert('Are you sure')">Warn</button>
    <a href="/next" target="_blank">Open next</a>
  </body></html>`,
  '/frame': '<!doctype html><html><body><button>Inside frame</button></body></html>',
  '/next': '<!doctype html><html><head><title>Next tab</title></head><body><h1>Second page</h1></body></html>',
};

let server;
let baseUrl;
let browserAvailable = false;
let browserExecutablePath;
let workDir;
let evidenceDir;
let drivers = [];

beforeAll(async () => {
  let browser = requestedChromium
    ? await chromium.launch({ executablePath: requestedChromium, args: ['--no-sandbox'] }).catch(() => null)
    : await chromium.launch({ args: ['--no-sandbox'] }).catch(() => null);
  if (browser) browserExecutablePath = requestedChromium;
  else browser = await chromium.launch({ args: ['--no-sandbox'] }).catch(() => null);
  // The driver records every journey, which needs Playwright's own ffmpeg. A system Chromium alone
  // can launch yet fail to open a recording page, so the probe opens one the same way. Only that
  // failure means "cannot record"; a probe that hangs is a real fault and fails the suite.
  if (browser) {
    const probeDir = await mkdtemp(join(tmpdir(), 'flowcheck-driver-probe-'));
    let timer;
    const hung = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('The browser did not open a recording page within 60 seconds.')), 60000);
    });
    // The race below is the real consumer; this keeps an early rejection from being reported as unhandled.
    hung.catch(() => {});
    let recordingWorks = false;
    try {
      const context = await browser.newContext({ recordVideo: { dir: probeDir, size: { width: 320, height: 240 } } });
      try {
        await Promise.race([context.newPage().then(() => { recordingWorks = true; }, () => {}), hung]);
      } finally {
        await context.close().catch(() => {});
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('The browser did not open')) {
        await browser.close().catch(() => {});
        throw error;
      }
    } finally {
      clearTimeout(timer);
      await rm(probeDir, { recursive: true, force: true });
    }
    if (!recordingWorks) {
      await browser.close();
      browser = null;
    }
  }
  browserAvailable = browser !== null;
  await browser?.close();
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGES[req.url] ?? '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}, 120000);

afterAll(async () => {
  // Setup can fail before the server exists.
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
});

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'flowcheck-driver-work-'));
  evidenceDir = await mkdtemp(join(tmpdir(), 'flowcheck-driver-evidence-'));
});

afterEach(async () => {
  await Promise.all(drivers.map((driver) => driver.stop()));
  drivers = [];
  await rm(workDir, { recursive: true, force: true });
  await rm(evidenceDir, { recursive: true, force: true });
});

function startDriver() {
  const child = spawn(process.execPath, [DRIVER], {
    env: {
      ...process.env,
      FLOWCHECK_WORK_DIR: workDir,
      FLOWCHECK_EVIDENCE_DIR: evidenceDir,
      ...(browserExecutablePath ? { FLOWCHECK_CHROMIUM_EXECUTABLE_PATH: browserExecutablePath } : {}),
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const received = [];
  const waiting = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    const resolve = waiting.shift();
    if (resolve) resolve(line);
    else received.push(line);
  });
  const closed = once(child, 'close');
  let lastId = 0;

  const driver = {
    child,
    received,
    write: (line) => child.stdin.write(`${line}\n`),
    async next() {
      const line = received.shift() ?? (await new Promise((resolve) => waiting.push(resolve)));
      return JSON.parse(line);
    },
    async send(command) {
      const id = ++lastId;
      driver.write(JSON.stringify({ id, ...command }));
      const reply = await driver.next();
      expect(reply.id).toBe(id);
      return reply;
    },
    async stop() {
      if (!child.stdin.writableEnded) child.stdin.end();
      await closed;
    },
    closed,
  };
  drivers.push(driver);
  return driver;
}

function refOf(text, pattern) {
  const line = text.split('\n').find((candidate) => pattern.test(candidate));
  expect(line, `no line matching ${pattern}`).toBeDefined();
  return line.match(/\[ref=(e\d+)\]$/)[1];
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function startSleeper(driver) {
  await driver.send({ op: 'shell', command: 'sleep 60 & echo $! > sleeper.pid; wait', background: true });
  const pid = await vi.waitFor(async () => {
    const value = Number(await readFile(join(workDir, 'sleeper.pid'), 'utf8'));
    expect(value).toBeGreaterThan(0);
    return value;
  });
  expect(alive(pid)).toBe(true);
  return pid;
}

describe('driver channel', () => {
  it('answers malformed lines with id 0 and keeps working', async () => {
    const driver = startDriver();
    for (const line of ['not json', '[1]', '{"op":"close"}', '{"id":0,"op":"close"}', '{"id":3}']) {
      driver.write(line);
      expect(await driver.next()).toMatchObject({ id: 0, ok: false });
    }
    expect(await driver.send({ op: 'shell', command: 'echo still-here' })).toMatchObject({
      ok: true,
      output: 'still-here\n',
      exitCode: 0,
    });
    await driver.stop();
    expect(driver.received).toEqual([]);
  }, 30000);

  it('refuses unsafe or out-of-range commands', async () => {
    const driver = startDriver();
    for (const command of [
      { op: 'open', journeyId: '../escape' },
      { op: 'open', journeyId: 'a'.repeat(65) },
      { op: 'wait', ms: 10001 },
      { op: 'screenshot', name: '../escape' },
      { op: 'snapshot' },
      { op: 'click', ref: 'e1' },
      { op: 'close' },
      { op: 'toString' },
    ]) {
      expect(await driver.send(command), JSON.stringify(command)).toMatchObject({ ok: false });
    }
    expect(await driver.send({ op: 'wait', ms: 0 })).toMatchObject({ ok: true });
  }, 30000);

  it('runs shell commands in the work directory with combined output and exit code', async () => {
    const driver = startDriver();
    const reply = await driver.send({ op: 'shell', command: 'echo out; echo err >&2; pwd; exit 3' });
    expect(reply).toMatchObject({ ok: true, exitCode: 3 });
    expect(reply.output).toContain('out\nerr\n');
    expect(reply.output).toContain(workDir);
  }, 30000);

  it('keeps only the last 8,000 characters of output', async () => {
    const driver = startDriver();
    const reply = await driver.send({ op: 'shell', command: "printf 'x%.0s' $(seq 1 9000); printf END" });
    expect(reply.output).toHaveLength(8000);
    expect(reply.output.endsWith('xxxEND')).toBe(true);
  }, 30000);

  it('kills a command that runs past its timeout', async () => {
    const driver = startDriver();
    const reply = await driver.send({ op: 'shell', command: 'echo begun; sleep 60', timeoutMs: 300 });
    expect(reply).toMatchObject({ ok: true, exitCode: null });
    expect(reply.output).toContain('begun');
    expect(reply.output).toContain('timed out');
  }, 30000);

  it('returns at once for a background command and leaves its output readable', async () => {
    const driver = startDriver();
    const started = await driver.send({ op: 'shell', command: 'echo from-background; sleep 60', background: true });
    expect(started.ok).toBe(true);
    await vi.waitFor(async () => {
      const read = await driver.send({ op: 'shell', command: `cat '${started.output}'` });
      expect(read.output).toContain('from-background');
    });
  }, 30000);

  it.each([
    ['stdin ends', (driver) => driver.child.stdin.end()],
    ['SIGTERM arrives', (driver) => driver.child.kill('SIGTERM')],
  ])('stops background process groups when %s', async (_name, end) => {
    const driver = startDriver();
    const pid = await startSleeper(driver);
    end(driver);
    await driver.closed;
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
  }, 30000);

  it('waits for a URL that answers and gives up on one that does not', async () => {
    const driver = startDriver();
    expect(await driver.send({ op: 'wait_url', url: `${baseUrl}/`, timeoutMs: 5000 })).toMatchObject({ ok: true });
    expect(await driver.send({ op: 'wait_url', url: 'http://127.0.0.1:1/', timeoutMs: 300 })).toMatchObject({ ok: false });
  }, 30000);
});

describe('driver browser commands', () => {
  async function openPage(ctx) {
    if (!browserAvailable) ctx.skip();
    const driver = startDriver();
    expect(await driver.send({ op: 'open', journeyId: 'Journey-1' })).toMatchObject({ ok: true, atMs: 0 });
    expect(await driver.send({ op: 'goto', url: `${baseUrl}/` })).toMatchObject({ ok: true });
    return driver;
  }

  async function read(driver) {
    const reply = await driver.send({ op: 'snapshot' });
    expect(reply).toMatchObject({ ok: true });
    return reply.snapshot;
  }

  it('lists text and controls in reading order without password values', async (ctx) => {
    const driver = await openPage(ctx);
    const page = await read(driver);

    expect(page.title).toBe('Driver demo');
    expect(page.url).toBe(`${baseUrl}/`);
    const order = ['Order form', 'textbox "Email"', 'textbox "Secret"', 'combobox "Plan"', 'checkbox "Accept terms"',
      'button "Save"', 'button "Inside frame"', 'button "Inside shadow"', 'link "Open next"'];
    const positions = order.map((part) => page.text.indexOf(part));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(page.text).toMatch(/textbox "Secret" password filled .*\[ref=e\d+\]/);
    expect(page.text).toMatch(/combobox "Plan" value="Free"/);
    expect(page.text).toMatch(/checkbox "Accept terms" unchecked/);
    expect(page.text).not.toContain('hunter2');
    expect(page.text).not.toContain('Never shown');
  }, 60000);

  it('acts on refs and refuses refs from an earlier snapshot', async (ctx) => {
    const driver = await openPage(ctx);
    const first = await read(driver);
    const email = refOf(first.text, /textbox "Email"/);
    expect(await driver.send({ op: 'fill', ref: email, value: 'a@example.test' })).toMatchObject({ ok: true });
    expect(await driver.send({ op: 'select', ref: refOf(first.text, /combobox "Plan"/), value: 'Pro' })).toMatchObject({ ok: true });
    expect(await driver.send({ op: 'click', ref: refOf(first.text, /checkbox/) })).toMatchObject({ ok: true });
    const clicked = await driver.send({ op: 'click', ref: refOf(first.text, /button "Save"/) });
    expect(clicked.atMs).toBeGreaterThan(0);

    const second = await read(driver);
    expect(second.text).toContain('Saved a@example.test');
    expect(second.text).toMatch(/textbox "Email" value="a@example\.test"/);
    expect(second.text).toMatch(/combobox "Plan" value="Pro"/);
    expect(second.text).toMatch(/checkbox "Accept terms" checked/);

    const stale = await driver.send({ op: 'click', ref: email });
    expect(stale).toMatchObject({ ok: false });
    expect(stale.error).toContain('new snapshot');
  }, 60000);

  it('does not repeat a filled value in the error when the control cannot be filled', async (ctx) => {
    const driver = await openPage(ctx);
    const page = await read(driver);
    const reply = await driver.send({ op: 'fill', ref: refOf(page.text, /checkbox/), value: 'very-secret-value' });
    expect(reply.ok).toBe(false);
    expect(reply.error).not.toContain('very-secret-value');
  }, 60000);

  it('accepts a dialog and mentions it in the next snapshot only', async (ctx) => {
    const driver = await openPage(ctx);
    const page = await read(driver);
    expect(await driver.send({ op: 'click', ref: refOf(page.text, /button "Warn"/) })).toMatchObject({ ok: true });
    expect((await read(driver)).text).toContain('alert dialog accepted: "Are you sure"');
    expect((await read(driver)).text).not.toContain('Are you sure');
  }, 60000);

  it('follows a new tab, then saves screenshots and the recording', async (ctx) => {
    const driver = await openPage(ctx);
    const page = await read(driver);
    expect(await driver.send({ op: 'click', ref: refOf(page.text, /link "Open next"/) })).toMatchObject({ ok: true });
    expect((await read(driver)).text).toContain('Second page');

    expect(await driver.send({ op: 'caption', text: 'On the second tab' })).toMatchObject({ ok: true });
    expect((await read(driver)).text).not.toContain('On the second tab');
    const shot = await driver.send({ op: 'screenshot', name: 'second' });
    expect(shot).toMatchObject({ ok: true, artifact: 'Journey-1-second.png' });
    expect((await stat(join(evidenceDir, shot.artifact))).size).toBeGreaterThan(0);

    const closed = await driver.send({ op: 'close' });
    expect(closed).toMatchObject({ ok: true, artifact: 'Journey-1-journey.webm' });
    expect((await stat(join(evidenceDir, closed.artifact))).size).toBeGreaterThan(0);
    expect(await driver.send({ op: 'snapshot' })).toMatchObject({ ok: false });
  }, 60000);

  it('saves the recording of an open journey when stdin ends', async (ctx) => {
    const driver = await openPage(ctx);
    await driver.stop();
    expect((await stat(join(evidenceDir, 'Journey-1-journey.webm'))).size).toBeGreaterThan(0);
  }, 60000);
});
