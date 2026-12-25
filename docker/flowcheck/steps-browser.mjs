// Playwright step executor for Flowcheck. Runs inside the sandbox container.
// Plain ESM. Imports only Node built-ins and receives the Playwright page from the caller.

import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const ACTION_TIMEOUT_MS = 10000;
const POLL_INTERVAL_MS = 200;
const MAX_WAIT_MS = 10000;
const MAX_STEPS = 60;
const MESSAGE_LIMIT = 500;
const NAME_PATTERN = /^[a-z0-9_-]+$/;
const URL_PATTERN = /https?:\/\/[^\s'"<>`]+/gi;
const BROWSER_KINDS = new Set([
  'goto',
  'click',
  'fill',
  'expect_text',
  'expect_url',
  'wait_ms',
  'screenshot',
  'caption',
]);
const DESKTOP_KINDS = new Set(['desktop_click', 'desktop_type', 'desktop_key']);

class HarnessError extends Error {
  constructor(message) {
    super(message);
    this.name = 'HarnessError';
  }
}

export function screenshotName(flowId, attempt, name) {
  if (typeof flowId !== 'string' || !NAME_PATTERN.test(flowId)) {
    throw new Error('flow id must contain only a-z, 0-9, _ and -');
  }
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
    throw new Error('screenshot name must contain only a-z, 0-9, _ and -');
  }
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error('attempt must be a positive integer');
  }
  return `${flowId}-${attempt}-${name}.png`;
}

export function formatMessage(raw) {
  return String(raw ?? '').replace(URL_PATTERN, stripUrlParts).slice(0, MESSAGE_LIMIT);
}

export function validateFlow({ flow, appUrl, attempt }) {
  if (!flow || typeof flow !== 'object') return { message: 'flow is missing' };
  if (flow.mode === 'desktop') return { message: 'desktop flows cannot run in the browser runner' };
  if (flow.mode !== undefined && flow.mode !== 'browser') return { message: 'flow mode is not browser' };
  if (!Array.isArray(flow.steps) || flow.steps.length < 1 || flow.steps.length > MAX_STEPS) {
    return { message: `flow needs 1 to ${MAX_STEPS} steps` };
  }
  if (!isUrl(appUrl)) return { message: 'appUrl is not a valid URL' };
  for (let index = 0; index < flow.steps.length; index += 1) {
    const message = stepProblem(flow, flow.steps[index], appUrl, attempt);
    if (message) return { index, message };
  }
  return null;
}

export async function runBrowserFlow({ page, flow, appUrl, evidenceDir, attempt, onCaption }) {
  const artifacts = [];
  const problem = validateFlow({ flow, appUrl, attempt });
  if (problem) {
    return {
      status: 'error',
      ...(problem.index !== undefined ? { failedStep: problem.index } : {}),
      message: formatMessage(problem.message),
      artifacts,
    };
  }

  const ctx = { page, flow, appUrl, evidenceDir, attempt, onCaption, artifacts };
  for (let index = 0; index < flow.steps.length; index += 1) {
    try {
      await runStep(flow.steps[index], ctx);
    } catch (error) {
      const status = error instanceof HarnessError || isBrowserGone(page, error) ? 'error' : 'failed';
      return { status, failedStep: index, message: formatMessage(messageOf(error)), artifacts };
    }
  }
  return { status: 'passed', artifacts };
}

function stepProblem(flow, step, appUrl, attempt) {
  if (!step || typeof step !== 'object') return 'step is not an object';
  if (DESKTOP_KINDS.has(step.kind)) return 'desktop steps cannot run in a browser flow';
  if (!BROWSER_KINDS.has(step.kind)) return 'unknown step kind';

  switch (step.kind) {
    case 'goto':
      if (!isNonEmptyString(step.path)) return 'goto needs a path';
      if (!isUrl(step.path, appUrl)) return 'goto path does not resolve to a URL';
      if (new URL(step.path, appUrl).origin !== new URL(appUrl).origin) return 'goto path leaves the app origin';
      return null;
    case 'click':
      if (!isNonEmptyString(step.role) && !isNonEmptyString(step.name) && !isNonEmptyString(step.text) && !isNonEmptyString(step.selector)) {
        return 'click needs a role, name, text or selector';
      }
      return null;
    case 'fill':
      if (typeof step.value !== 'string') return 'fill needs a value';
      if (!isNonEmptyString(step.label) && !isNonEmptyString(step.selector)) {
        return 'fill needs a label or selector';
      }
      return null;
    case 'expect_text':
      return isNonEmptyString(step.text) ? null : 'expect_text needs text';
    case 'expect_url':
      if (!isNonEmptyString(step.pattern)) return 'expect_url needs a pattern';
      try {
        new RegExp(step.pattern);
      } catch {
        return 'expect_url pattern is not a valid regular expression';
      }
      return null;
    case 'wait_ms':
      if (!Number.isInteger(step.ms) || step.ms < 0 || step.ms > MAX_WAIT_MS) {
        return `wait_ms needs an integer from 0 to ${MAX_WAIT_MS}`;
      }
      return null;
    case 'screenshot':
      try {
        screenshotName(flow.id, attempt, step.name);
      } catch {
        return 'screenshot name or flow id is invalid';
      }
      return null;
    case 'caption':
      return typeof step.text === 'string' ? null : 'caption needs text';
    default:
      return 'unknown step kind';
  }
}

async function runStep(step, ctx) {
  const { page } = ctx;
  switch (step.kind) {
    case 'goto':
      {
        const target = new URL(step.path, ctx.appUrl);
        if (target.origin !== new URL(ctx.appUrl).origin) throw new Error('goto leaves the app origin');
        await page.goto(target.toString());
      }
      return;
    case 'click':
      await clickTarget(page, step).click({ timeout: ACTION_TIMEOUT_MS });
      return;
    case 'fill':
      await fieldTarget(page, step).fill(step.value, { timeout: ACTION_TIMEOUT_MS });
      return;
    case 'expect_text':
      await page
        .getByText(step.text)
        .first()
        .waitFor({ state: 'visible', timeout: ACTION_TIMEOUT_MS });
      return;
    case 'expect_url':
      await waitForUrl(page, step.pattern);
      return;
    case 'wait_ms':
      await page.waitForTimeout(step.ms);
      return;
    case 'screenshot':
      await saveScreenshot(ctx, step.name);
      return;
    case 'caption':
      await emitCaption(ctx, step.text);
      return;
    default:
      throw new HarnessError('unknown step kind');
  }
}

function clickTarget(page, step) {
  if (isNonEmptyString(step.role)) {
    return page.getByRole(step.role, isNonEmptyString(step.name) ? { name: step.name } : {});
  }
  if (isNonEmptyString(step.text)) return page.getByText(step.text);
  if (isNonEmptyString(step.name)) {
    return page
      .getByRole('button', { name: step.name })
      .or(page.getByRole('link', { name: step.name }))
      .or(page.getByText(step.name, { exact: true }));
  }
  return page.locator(step.selector);
}

function fieldTarget(page, step) {
  if (isNonEmptyString(step.label)) return page.getByLabel(step.label);
  return page.locator(step.selector);
}

async function waitForUrl(page, pattern) {
  const expected = new RegExp(pattern);
  const deadline = Date.now() + ACTION_TIMEOUT_MS;
  while (!expected.test(page.url())) {
    if (Date.now() >= deadline) {
      throw new Error(`expected URL to match ${pattern}, current URL is ${page.url()}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

async function saveScreenshot(ctx, name) {
  let file;
  try {
    file = screenshotName(ctx.flow.id, ctx.attempt, name);
    await ctx.page.screenshot({ path: join(ctx.evidenceDir, file), fullPage: true });
  } catch {
    throw new HarnessError('screenshot could not be saved');
  }
  ctx.artifacts.push(file);
}

async function emitCaption(ctx, text) {
  if (typeof ctx.onCaption !== 'function') return;
  try {
    await ctx.onCaption(text);
  } catch {
    throw new HarnessError('caption callback failed');
  }
}

function stripUrlParts(url) {
  return url.replace(/^(https?:\/\/)[^/?#@]*@/i, '$1').replace(/[?#].*$/s, '');
}

function isBrowserGone(page, error) {
  if (error?.name === 'TargetClosedError') return true;
  return typeof page?.isClosed === 'function' && page.isClosed();
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isUrl(value, base) {
  try {
    new URL(value, base);
    return true;
  } catch {
    return false;
  }
}
