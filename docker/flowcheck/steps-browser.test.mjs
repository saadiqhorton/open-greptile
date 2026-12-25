import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatMessage, runBrowserFlow, screenshotName, validateFlow } from './steps-browser.mjs';

const APP_HTML = `<!doctype html>
<html><body>
  <h1>Welcome Flowcheck</h1>
  <button onclick="document.getElementById('out').textContent = 'Clicked ok'">Start demo</button>
  <p id="out"></p>
</body></html>`;

describe('screenshotName', () => {
  it('builds the file name from flow id, attempt and step name', () => {
    expect(screenshotName('billing-upgrade', 1, 'screen_2')).toBe('billing-upgrade-1-screen_2.png');
  });

  it.each([
    ['Billing', 'home'],
    ['../etc', 'home'],
    ['billing', 'home.png'],
    ['billing', 'a/b'],
    ['billing', 'has space'],
    ['billing', ''],
  ])('rejects flow id %s and name %s', (flowId, name) => {
    expect(() => screenshotName(flowId, 1, name)).toThrow();
  });

  it('rejects an attempt that is not a positive integer', () => {
    expect(() => screenshotName('billing', 0, 'home')).toThrow();
    expect(() => screenshotName('billing', 1.5, 'home')).toThrow();
  });
});

describe('formatMessage', () => {
  it('truncates to 500 characters', () => {
    expect(formatMessage('x'.repeat(900))).toHaveLength(500);
  });

  it('strips query strings, fragments and credentials from URLs', () => {
    const message = formatMessage(
      'goto failed at http://user:secret@localhost:3000/app/settings?token=abc123#frag now',
    );
    expect(message).toBe('goto failed at http://localhost:3000/app/settings now');
    expect(message).not.toContain('abc123');
    expect(message).not.toContain('secret');
  });

  it('leaves text without URLs unchanged', () => {
    expect(formatMessage('expected text not visible')).toBe('expected text not visible');
  });
});

describe('validateFlow', () => {
  const appUrl = 'http://localhost:3000';
  const flowWith = (steps) => ({ id: 'demo', title: 'Demo', mode: 'browser', steps });

  it('reports the index of a desktop step', () => {
    const result = validateFlow({
      flow: flowWith([{ kind: 'goto', path: '/' }, { kind: 'desktop_click', x: 1, y: 2 }]),
      appUrl,
      attempt: 1,
    });
    expect(result.index).toBe(1);
  });

  it('rejects a desktop mode flow', () => {
    expect(validateFlow({ flow: { ...flowWith([]), mode: 'desktop' }, appUrl, attempt: 1 })).not.toBeNull();
  });

  it('rejects wait_ms above 10000 and an invalid expect_url pattern', () => {
    expect(validateFlow({ flow: flowWith([{ kind: 'wait_ms', ms: 10001 }]), appUrl, attempt: 1 }).index).toBe(0);
    expect(validateFlow({ flow: flowWith([{ kind: 'expect_url', pattern: '(' }]), appUrl, attempt: 1 }).index).toBe(0);
  });

  it('accepts a valid browser flow', () => {
    const flow = flowWith([
      { kind: 'goto', path: '/' },
      { kind: 'click', role: 'button', name: 'Start' },
      { kind: 'screenshot', name: 'home' },
    ]);
    expect(validateFlow({ flow, appUrl, attempt: 1 })).toBeNull();
  });
});

describe('runBrowserFlow without a browser', () => {
  it('returns error for a desktop step without touching the page', async () => {
    const result = await runBrowserFlow({
      page: null,
      flow: { id: 'demo', title: 'Demo', mode: 'browser', steps: [{ kind: 'desktop_type', text: 'hi' }] },
      appUrl: 'http://localhost:3000',
      evidenceDir: tmpdir(),
      attempt: 1,
    });
    expect(result).toEqual({
      status: 'error',
      failedStep: 0,
      message: 'desktop steps cannot run in a browser flow',
      artifacts: [],
    });
  });
});

describe('runBrowserFlow end to end', () => {
  let browser = null;
  let server = null;
  let baseUrl = '';
  let evidenceDir = '';

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true }).catch(() => null);
    evidenceDir = await mkdtemp(join(tmpdir(), 'flowcheck-browser-'));
    server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(APP_HTML);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(evidenceDir, { recursive: true, force: true });
  });

  async function withPage(fn) {
    const context = await browser.newContext();
    try {
      return await fn(await context.newPage());
    } finally {
      await context.close();
    }
  }

  it('passes a valid flow and writes its screenshot', async (ctx) => {
    if (!browser) ctx.skip();
    const captions = [];
    const flow = {
      id: 'flowcheck-demo',
      title: 'Demo',
      mode: 'browser',
      preconditions: [],
      surfaces: [],
      steps: [
        { kind: 'goto', path: '/' },
        { kind: 'expect_text', text: 'Welcome Flowcheck' },
        { kind: 'click', role: 'button', name: 'Start demo' },
        { kind: 'expect_text', text: 'Clicked ok' },
        { kind: 'expect_url', pattern: '127\\.0\\.0\\.1:\\d+/$' },
        { kind: 'wait_ms', ms: 10 },
        { kind: 'caption', text: 'Opened the demo' },
        { kind: 'screenshot', name: 'home' },
      ],
    };

    const result = await withPage((page) =>
      runBrowserFlow({
        page,
        flow,
        appUrl: baseUrl,
        evidenceDir,
        attempt: 1,
        onCaption: (text) => captions.push(text),
      }),
    );

    expect(result.status).toBe('passed');
    expect(result.artifacts).toEqual(['flowcheck-demo-1-home.png']);
    expect(captions).toEqual(['Opened the demo']);
    expect((await stat(join(evidenceDir, 'flowcheck-demo-1-home.png'))).size).toBeGreaterThan(0);
  }, 60000);

  it('fails at the expect_text step that is not on the page', async (ctx) => {
    if (!browser) ctx.skip();
    const flow = {
      id: 'flowcheck-missing',
      title: 'Missing text',
      mode: 'browser',
      preconditions: [],
      surfaces: [],
      steps: [
        { kind: 'goto', path: '/' },
        { kind: 'expect_text', text: 'Does not exist anywhere' },
      ],
    };

    const result = await withPage((page) =>
      runBrowserFlow({ page, flow, appUrl: baseUrl, evidenceDir, attempt: 1 }),
    );

    expect(result.status).toBe('failed');
    expect(result.failedStep).toBe(1);
    expect(result.message.length).toBeGreaterThan(0);
    expect(result.message.length).toBeLessThanOrEqual(500);
  }, 60000);
});
