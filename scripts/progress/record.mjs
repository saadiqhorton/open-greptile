#!/usr/bin/env node
// Records captioned walkthroughs of the dashboard, `/v1`, `/mcp` and the CLI for the progress gallery.
// Everything runs against a throwaway demo worker; the terminal scenes show the real output of each command.
//   node scripts/progress/record.mjs [--root <built checkout>] [--out <dir>] [--only review,cli]
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { chromium } from '@playwright/test';

const { values } = parseArgs({
  options: { root: { type: 'string', default: '.' }, out: { type: 'string', default: '.data/parity-progress/evidence' }, only: { type: 'string' } },
});
const root = resolve(values.root);
const out = resolve(values.out);
const scratch = await mkdtemp(join(tmpdir(), 'og-record-'));
const size = { width: 1280, height: 720 };
const run = promisify(execFile);

async function startWorker() {
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/worker/main.ts', '--demo'], {
    cwd: root,
    env: { ...process.env, DATA_DIR: join(scratch, 'data'), DASHBOARD_PORT: '0', DASHBOARD_HOST: '127.0.0.1', DASHBOARD_AUTH: 'external', DASHBOARD_HTTPS_PROXY: 'false' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const listening = Promise.withResolvers();
  let text = '';
  child.stdout.on('data', (chunk) => {
    text += chunk;
    const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(text);
    if (match) listening.resolve(`http://127.0.0.1:${match[1]}`);
  });
  child.once('exit', (code) => listening.reject(new Error(`demo worker exited ${code}`)));
  return { child, base: await listening.promise };
}

/** Adds the caption bar and visible cursor if this document lacks them, then sets the caption. */
async function caption(page, text, hold = 2200) {
  await page.evaluate((next) => {
    let bar = document.getElementById('rec-caption');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'rec-caption';
      Object.assign(bar.style, { position: 'fixed', left: '0', right: '0', bottom: '0', zIndex: '2147483647', padding: '12px 24px', background: '#0b57d0', color: '#fff', font: '600 19px/1.35 system-ui, sans-serif', textAlign: 'center', pointerEvents: 'none' });
      const dot = document.createElement('div');
      // Terminal scenes have nothing to click.
      dot.hidden = document.getElementById('screen') !== null;
      Object.assign(dot.style, { position: 'fixed', width: '24px', height: '24px', margin: '-12px 0 0 -12px', border: '3px solid #ffb300', borderRadius: '50%', background: 'rgba(255,179,0,.35)', zIndex: '2147483647', pointerEvents: 'none', left: '640px', top: '360px', transition: 'transform .15s' });
      document.documentElement.append(bar, dot);
      addEventListener('mousemove', (event) => { dot.style.left = `${event.clientX}px`; dot.style.top = `${event.clientY}px`; }, true);
      addEventListener('mousedown', () => { dot.style.transform = 'scale(1.9)'; }, true);
      addEventListener('mouseup', () => { dot.style.transform = ''; }, true);
    }
    bar.textContent = next;
  }, text);
  await page.waitForTimeout(hold);
}

async function point(page, locator) {
  await locator.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'smooth' }));
  await page.waitForTimeout(500);
  const box = await locator.boundingBox();
  if (box) await page.mouse.move(box.x + Math.min(box.width / 2, 120), box.y + box.height / 2, { steps: 20 });
  await page.waitForTimeout(250);
}

async function click(page, locator) {
  await point(page, locator);
  await locator.click();
  await page.waitForTimeout(600);
}

async function type(page, locator, text) {
  await click(page, locator);
  await locator.fill('');
  await locator.pressSequentially(text, { delay: 30 });
  await page.waitForTimeout(400);
}

async function choose(page, locator, value) {
  await point(page, locator);
  await locator.selectOption(value);
  await page.waitForTimeout(700);
}

/** A terminal page. `command` types a command line; `print` shows the output that running it produced. */
async function terminal(page, title) {
  await page.setContent('<body></body>');
  await page.evaluate((heading) => {
    Object.assign(document.body.style, { margin: '0', background: '#0d1117', color: '#e6edf3', font: '16px/1.5 ui-monospace, monospace' });
    const head = document.createElement('div');
    head.textContent = heading;
    Object.assign(head.style, { padding: '10px 20px', background: '#161b22', color: '#8b949e' });
    const screen = document.createElement('pre');
    screen.id = 'screen';
    Object.assign(screen.style, { margin: '0', padding: '16px 20px 80px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', height: '540px', overflow: 'hidden' });
    document.body.append(head, screen);
  }, title);
  const append = (text, color) => page.evaluate(({ text, color }) => {
    const screen = document.getElementById('screen');
    const span = document.createElement('span');
    span.textContent = text;
    span.style.color = color;
    screen.append(span);
    screen.scrollTop = screen.scrollHeight;
  }, { text, color });
  return {
    async command(line) {
      await append('$ ', '#3fb950');
      for (let index = 0; index < line.length; index += 3) {
        await append(line.slice(index, index + 3), '#ffffff');
        await page.waitForTimeout(25);
      }
      await append('\n', '#ffffff');
      await page.waitForTimeout(300);
    },
    async print(text) {
      await append(`${text.trimEnd()}\n\n`, '#c9d1d9');
      await page.waitForTimeout(1600);
    },
  };
}

const scenes = {
  async review(page, base) {
    await page.goto(base);
    await page.getByRole('heading', { name: 'Pull requests' }).waitFor();
    await caption(page, 'Review inbox: each pull request the worker reviewed (demo data)');
    await click(page, page.getByRole('button', { name: /northstar\/billing #142/ }));
    await click(page, page.getByRole('tab', { name: 'PR overview' }));
    await caption(page, 'PR overview: readiness, verdict and checks', 3000);
    await click(page, page.getByRole('tab', { name: /^Findings/ }));
    await caption(page, 'Findings, ranked by severity, with suggested fixes', 3000);
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(1500);
    await click(page, page.getByRole('tab', { name: /^Code/ }));
    await caption(page, 'The reviewed diff with findings beside the changed lines', 3000);
    await click(page, page.getByRole('tab', { name: /^Tour/ }));
    await caption(page, 'Code tour of the change', 2500);
    await click(page, page.getByRole('tab', { name: /^Chat/ }));
    await caption(page, 'Chat with the pull request', 2500);
  },

  async settings(page, base) {
    await page.goto(`${base}/?page=settings`);
    const organization = page.locator('#settings-organization-review');
    await organization.getByLabel('Strictness').waitFor();
    await caption(page, 'New in this PR: organization-wide review rules, set from the dashboard');
    await choose(page, organization.getByLabel('Strictness'), '1');
    await caption(page, 'Skip pull requests by label, author or branch', 1500);
    await type(page, organization.getByLabel('Disabled labels'), 'wip');
    await type(page, organization.getByLabel('Exclude authors'), 'release-bot');
    await click(page, organization.getByRole('button', { name: 'Add rule' }));
    const rule = organization.getByRole('group', { name: 'Rule 1', exact: true });
    await caption(page, 'Write a review rule the model must follow', 1200);
    await type(page, rule.getByLabel('Rule text'), 'Money is stored in integer cents, never floats.');
    await type(page, rule.getByLabel('Rule scope'), 'src/billing/**');
    await click(page, organization.getByRole('button', { name: 'Save organization defaults' }));
    await organization.getByRole('status').filter({ hasText: 'saved' }).waitFor();
    await caption(page, 'Saved. Reloading the page to show it persisted...', 1800);
    await page.reload();
    await organization.getByLabel('Strictness').waitFor();
    await caption(page, 'After reload the values are still there', 800);
    await point(page, organization.getByLabel('Exclude authors'));
    await page.waitForTimeout(1500);
    await point(page, organization.getByRole('group', { name: 'Rule 1', exact: true }).getByLabel('Rule text'));
    await page.waitForTimeout(2200);
  },

  async flowcheck(page, base) {
    await page.goto(`${base}/?page=flowcheck&tab=flows&repo=northstar%2Fbilling`);
    await page.getByRole('button', { name: 'New flow', exact: true }).waitFor();
    await caption(page, 'New page: Flowcheck flows are user journeys run against a pull request');
    await click(page, page.getByRole('button', { name: 'New flow', exact: true }));
    const editor = page.getByRole('form', { name: 'New flow', exact: true });
    await type(page, editor.getByRole('textbox', { name: 'Title', exact: true }), 'Customer updates billing email');
    await type(page, editor.getByRole('textbox', { name: 'Description', exact: true }), 'Checks the billing settings form.');
    await type(page, editor.getByRole('textbox', { name: 'Goal', exact: true }), 'The new email is saved.');
    await type(page, editor.getByRole('textbox', { name: 'Action', exact: true }), 'Open billing settings and save a new email');
    await type(page, editor.getByRole('textbox', { name: 'Checks, one per line' }), 'A saved confirmation is shown');
    await click(page, editor.getByRole('button', { name: 'Save flow', exact: true }));
    await caption(page, 'The flow is saved for this repository', 3000);
    await click(page, page.getByRole('tab', { name: 'Configuration', exact: true }));
    await caption(page, 'Choose when Flowcheck runs, per repository', 3500);
    await click(page, page.getByRole('tab', { name: 'Environments', exact: true }));
    await caption(page, 'Set up the sandbox the flows run in', 3500);
  },

  async api(page, base) {
    await page.goto(`${base}/?page=settings`);
    const keys = page.locator('#settings-api-keys');
    await keys.getByLabel('Key name').waitFor();
    await caption(page, 'New in this PR: API keys for the /v1 API and the /mcp server');
    await type(page, keys.getByLabel('Key name'), 'demo agent');
    await choose(page, keys.getByRole('combobox', { name: /^Expiry/ }), '30');
    await click(page, keys.getByRole('button', { name: 'Create API key' }));
    await keys.getByText(/og_[A-Za-z0-9_-]{43}/).first().waitFor();
    const secret = /og_[A-Za-z0-9_-]{43}/.exec(await keys.textContent())[0];
    await caption(page, 'The secret is shown once (throwaway demo key)', 3000);

    const shell = await terminal(page, 'Calling the running worker with that key');
    const headers = { authorization: `Bearer ${secret}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const call = async (label, path, init, shown) => {
      await shell.command(label);
      const response = await fetch(`${base}${path}`, { ...init, headers });
      const body = await response.text();
      await shell.print(`HTTP ${response.status}\n${shown(body)}`);
    };
    const pretty = (body) => JSON.stringify(JSON.parse(body), null, 1).split('\n').slice(0, 14).join('\n');
    await caption(page, 'REST: list the repositories this worker reviews', 600);
    await call('curl -H "Authorization: Bearer og_…" /v1/repositories', '/v1/repositories', {}, pretty);
    await caption(page, 'REST: create a custom review rule', 600);
    await call('curl -X POST /v1/custom-rules -d \'{"body":"Prefer early returns"}\'', '/v1/custom-rules', { method: 'POST', body: JSON.stringify({ body: 'Prefer early returns' }) }, pretty);
    await caption(page, 'MCP: a coding agent lists the available tools', 600);
    await call('mcp tools/list', '/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) },
      (body) => JSON.parse(body).result.tools.map((tool) => `  ${tool.name}`).join('\n'));
    await page.waitForTimeout(2500);
  },

  async cli(page, base) {
    const repository = join(scratch, 'fixture');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Demo', '-c', 'user.email=demo@example.invalid', ...args], { cwd: repository });
    const commit = async (source, message) => {
      await mkdir(dirname(join(repository, 'lib/rates.ts')), { recursive: true });
      await writeFile(join(repository, 'lib/rates.ts'), source);
      git('add', '.');
      git('commit', '--quiet', '-m', message);
    };
    await mkdir(repository, { recursive: true });
    git('init', '--quiet', '--initial-branch=main');
    await commit('export function finalRate() {\n  return 120;\n}\n', 'baseline');
    git('checkout', '--quiet', '-b', 'feature/rates');
    await commit("export function finalRate() {\n  return '120';\n}\n", 'return a string');

    // A stand-in model that answers one fixed review, so the recording needs no provider account.
    const model = createServer(async (request, response) => {
      for await (const _chunk of request) { /* drain */ }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ message: { content: JSON.stringify({
        summary: 'The rate is now returned as a string.', diagram: null, draftTests: null, reviewReadiness: 2,
        findings: [{ path: 'lib/rates.ts', line: 2, side: 'RIGHT', severity: 'P1', title: 'Rate type changed from number to string', body: 'Callers that add to this rate will concatenate instead.', evidence: "return '120';", category: 'logic', nitpick: false, suggestion: '  return 120;', suggestionIsReplacement: true }],
      }) } }));
    });
    const listening = Promise.withResolvers();
    model.listen(0, '127.0.0.1', listening.resolve);
    await listening.promise;

    const shell = await terminal(page, 'opengreptile: the new command-line client (stand-in model, real CLI output)');
    const env = { PATH: process.env.PATH, HOME: scratch, OPENGREPTILE_CONFIG_DIR: join(scratch, 'cli'), DATA_DIR: join(scratch, 'cli-data'), MODEL_PROVIDER: 'ollama', OLLAMA_URL: `http://127.0.0.1:${model.address().port}` };
    const created = await (await fetch(`${base}/api/api-keys`, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'cli demo', expiresInDays: 30 }) })).json();
    const cli = async (shown, args) => {
      await shell.command(`opengreptile ${shown}`);
      // A review with findings exits non-zero by design, so keep the output either way.
      const result = await run(process.execPath, [join(root, 'bin/opengreptile.mjs'), ...args], { cwd: repository, env }).catch((error) => error);
      await shell.print(`${result.stdout}${result.stderr}`.replaceAll(created.secret, 'og_…') || '(done)');
    };
    try {
      await caption(page, 'Point the CLI at this worker and sign in with an API key', 800);
      await cli(`settings set apiBaseUrl ${base}`, ['settings', 'set', 'apiBaseUrl', base]);
      await cli('login --api-key og_…', ['login', '--api-key', created.secret]);
      await cli('whoami', ['whoami']);
      await caption(page, 'Review a local branch before opening a pull request', 800);
      await cli('review --base main --text', ['review', '--base', 'main', '--text']);
      await page.waitForTimeout(3500);
    } finally {
      model.close();
    }
  },

  async analytics(page, base) {
    await page.goto(`${base}/?page=analytics`);
    const bugsTab = page.getByRole('tab', { name: 'Bugs Caught' });
    await bugsTab.waitFor();
    await caption(page, 'New in this PR: Analytics over the reviews the worker stored (demo data)');
    await choose(page, page.getByRole('combobox', { name: /^Time period/ }), 'all');
    await caption(page, 'Filter by period, repository, author and severity', 1800);
    const repositories = page.locator('details.analytics-multi', { has: page.locator('.analytics-multi-label', { hasText: /^Repository$/ }) });
    await click(page, repositories.locator('summary'));
    await caption(page, 'Repository is multi-select: tick one or more repositories', 1500);
    await click(page, repositories.getByRole('group', { name: 'Repository', exact: true }).getByRole('checkbox').first());
    await page.waitForTimeout(1200);
    await click(page, bugsTab);
    await page.getByRole('table', { name: 'Findings in the selected period' }).waitFor();
    await caption(page, 'Findings table: every finding in the selected period, with its pull request', 3000);
    await type(page, page.getByLabel('Search findings'), 'rate');
    await caption(page, 'Search narrows the table as you type', 1500);
    await click(page, page.getByRole('button', { name: 'Export CSV', exact: true }));
    await caption(page, 'Export CSV downloads the findings in view', 2500);
  },

  async repositories(page, base) {
    await page.goto(`${base}/?page=repositories`);
    await page.getByRole('heading', { name: 'Repositories', exact: true, level: 1 }).waitFor();
    await caption(page, 'New in this PR: enable or disable review per repository');
    await click(page, page.getByRole('button', { name: /^Disable / }).first());
    await caption(page, 'A disabled repository is not reviewed until it is enabled again', 2500);
    await click(page, page.getByRole('button', { name: 'Enable all', exact: true }));
    await caption(page, 'Enable all restores review for every repository', 2500);
    await page.waitForTimeout(1500);
  },
};

await mkdir(out, { recursive: true });
const worker = await startWorker();
const browser = await chromium.launch();
const failures = [];
try {
  for (const [name, scene] of Object.entries(scenes)) {
    if (values.only && !values.only.split(',').includes(name)) continue;
    const context = await browser.newContext({ viewport: size, recordVideo: { dir: join(scratch, 'video'), size } });
    context.setDefaultTimeout(15_000);
    const page = await context.newPage();
    let error;
    try {
      await scene(page, worker.base);
    } catch (caught) {
      error = caught;
    }
    const video = page.video();
    await context.close();
    if (error) {
      failures.push(`${name}: ${error.message.split('\n')[0]}`);
      continue;
    }
    // Drop the blank first half second so the player's thumbnail shows the product.
    const target = join(out, `walkthrough-${name}.webm`);
    await run('ffmpeg', ['-v', 'error', '-y', '-ss', '0.8', '-i', await video.path(), '-c:v', 'libvpx-vp9', '-b:v', '600k', '-crf', '34', target]);
    console.log(target);
  }
} finally {
  await browser.close();
  worker.child.kill('SIGTERM');
  await rm(scratch, { recursive: true, force: true });
}
if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
}
