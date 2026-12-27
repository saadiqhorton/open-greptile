// Sandbox side of the driver channel (DriverCommand and DriverReply in src/flowcheck/types.ts).
// One command per stdin line, one reply per stdout line, run in order. Plain ESM, imports nothing from src/.

import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { browserProxyFromEnv } from './browser-proxy.mjs';
import { createBrowserGetter, pollUntilReady } from './run-flow.mjs';
import { formatMessage } from './steps-browser.mjs';

const EVIDENCE_DIR = process.env.FLOWCHECK_EVIDENCE_DIR ?? '/evidence';
const WORK_DIR = process.env.FLOWCHECK_WORK_DIR ?? '/work';

const ACTION_TIMEOUT_MS = 10_000;
const SHELL_TIMEOUT_MS = 5 * 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_WAIT_MS = 10_000;
const SETTLE_MS = 300;
const SETTLE_IDLE_MS = 2_000;
// The worker kills the container 2 s after closing stdin, so shutting down has to be quicker than that.
const DRAIN_MS = 300;
const STOP_GRACE_MS = 800;
const SHUTDOWN_LIMIT_MS = 8_000;
const OUTPUT_LIMIT = 8_000;
const SNAPSHOT_LIMIT = 20_000;
const SNAPSHOT_SCAN_LIMIT = 2 * SNAPSHOT_LIMIT;
const SNAPSHOT_CUT = '[snapshot cut: page is longer]';
const MAX_FRAME_DEPTH = 4;
const MAX_DIALOG_NOTES = 10;
const VIEWPORT = { width: 1280, height: 720 };
const JOURNEY_ID = /^[A-Za-z0-9-]{1,64}$/;
const SCREENSHOT_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const PAGE_ACTIONS = new Set(['goto', 'click', 'fill', 'select', 'press', 'scroll']);
const STALE_ELEMENT = /not attached|not connected|context was destroyed|cannot find context|frame was detached|disposed/i;

class DriverError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DriverError';
  }
}

const browserState = { browser: null };
const getBrowser = createBrowserGetter(async () => {
  const { chromium } = await import('playwright');
  // Playwright's own signal handlers would close the browser before the recording is saved.
  const executablePath = process.env.FLOWCHECK_CHROMIUM_EXECUTABLE_PATH || undefined;
  // Chromium ignores the container's proxy variables, so the egress route has to be explicit.
  // A malformed value throws here rather than letting the browser start without one.
  const proxy = browserProxyFromEnv();
  return chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    ...(proxy ? { proxy } : {}),
    args: ['--no-sandbox'],
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
}, browserState);

const groups = new Set();
const refs = new Map();
let refCount = 0;
let session = null;
let saving = Promise.resolve();
let shellDir = null;
let shellCount = 0;
let stopping = false;

function within(work, ms) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DriverError('timed out')), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

function requireString(value, field) {
  if (typeof value !== 'string' || value === '') throw new DriverError(`${field} must be a non-empty string`);
  return value;
}

function requireDuration(value) {
  if (!Number.isFinite(value) || value <= 0) throw new DriverError('timeoutMs must be a positive number');
  return Math.min(value, MAX_TIMER_MS);
}

// --- shell -------------------------------------------------------------------

/** Signals a process group. False when the group no longer exists. */
function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function readTail(path) {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - OUTPUT_LIMIT * 4);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    return buffer.toString('utf8', 0, bytesRead).slice(-OUTPUT_LIMIT);
  } finally {
    await file.close();
  }
}

async function shell({ command, background, timeoutMs }) {
  requireString(command, 'command');
  if (background !== undefined && typeof background !== 'boolean') throw new DriverError('background must be a boolean');
  const limit = timeoutMs === undefined ? SHELL_TIMEOUT_MS : requireDuration(timeoutMs);

  shellDir ??= await mkdtemp(join(tmpdir(), 'flowcheck-shell-'));
  await mkdir(shellDir, { recursive: true });
  const logPath = join(shellDir, `${++shellCount}.log`);
  // Output goes to a file, not a pipe, so a child the command leaves running cannot hold the reply open.
  const fd = openSync(logPath, 'a', 0o600);
  let child;
  try {
    child = spawn('sh', ['-c', command], { cwd: WORK_DIR, detached: true, stdio: ['ignore', fd, fd] });
  } catch {
    throw new DriverError('shell could not start');
  } finally {
    closeSync(fd);
  }
  child.on('error', () => {});
  const { pid } = child;
  if (pid === undefined) throw new DriverError('shell could not start');
  groups.add(pid);
  const exited = new Promise((resolve) => {
    child.once('exit', (code) => {
      if (!signalGroup(pid, 0)) groups.delete(pid);
      resolve(code);
    });
  });
  if (background) return { output: logPath };

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    signalGroup(pid, 'SIGKILL');
  }, limit);
  const code = await exited;
  clearTimeout(timer);
  let output = await readTail(logPath).catch(() => '');
  if (timedOut) output = `${output}\n[timed out after ${limit} ms]`.slice(-OUTPUT_LIMIT);
  if (!groups.has(pid)) await rm(logPath, { force: true });
  return { output, exitCode: timedOut ? null : code };
}

async function stopGroups() {
  for (const pid of groups) signalGroup(pid, 'SIGTERM');
  const deadline = Date.now() + STOP_GRACE_MS;
  while (Date.now() < deadline && [...groups].some((pid) => signalGroup(pid, 0))) await sleep(50);
  for (const pid of groups) signalGroup(pid, 'SIGKILL');
  groups.clear();
}

// --- journey -----------------------------------------------------------------

function elapsed() {
  return session ? Math.round(performance.now() - session.startedAt) : 0;
}

function currentPage() {
  if (!session) throw new DriverError('no journey is open');
  if (!session.page) throw new DriverError('the page was closed');
  return session.page;
}

function dropRefs() {
  for (const { element } of refs.values()) element.dispose().catch(() => {});
  refs.clear();
}

async function openJourney({ journeyId }) {
  if (typeof journeyId !== 'string' || !JOURNEY_ID.test(journeyId)) throw new DriverError('invalid journeyId');
  if (session) throw new DriverError('a journey is already open');
  const browser = await getBrowser().catch(() => {
    throw new DriverError('browser could not start');
  });
  const videoDir = await mkdtemp(join(EVIDENCE_DIR, '.video-'));
  let context = null;
  try {
    context = await browser.newContext({ viewport: VIEWPORT, recordVideo: { dir: videoDir, size: VIEWPORT } });
    context.setDefaultTimeout(ACTION_TIMEOUT_MS);
    const opened = { journeyId, context, videoDir, pages: [], page: null, dialogs: [], startedAt: 0 };
    context.on('page', (page) => {
      opened.pages.push(page);
      opened.page = page;
      page.on('close', () => {
        if (opened.page === page) opened.page = context.pages().at(-1) ?? null;
      });
    });
    context.on('dialog', (dialog) => {
      opened.dialogs.push(`[${dialog.type()} dialog accepted: ${quote(dialog.message())}]`);
      if (opened.dialogs.length > MAX_DIALOG_NOTES) opened.dialogs.shift();
      dialog.accept(dialog.type() === 'prompt' ? dialog.defaultValue() : undefined).catch(() => {});
    });
    await context.newPage();
    opened.startedAt = performance.now();
    session = opened;
  } catch {
    await context?.close().catch(() => {});
    await rm(videoDir, { recursive: true, force: true });
    throw new DriverError('browser could not open a page');
  }
  return { atMs: 0 };
}

/** Closing the context finalises the videos. The first tab's video is the recording atMs refers to. */
async function saveRecording({ journeyId, context, videoDir, pages }) {
  const videos = pages.map((page) => page.video());
  const artifact = `${journeyId}-journey.webm`;
  try {
    await context.close();
    await rename(await videos[0].path(), join(EVIDENCE_DIR, artifact));
    for (let index = 1; index < videos.length; index += 1) {
      const tab = join(EVIDENCE_DIR, `${journeyId}-tab-${index + 1}.webm`);
      await videos[index]
        .path()
        .then((path) => rename(path, tab))
        .catch(() => {});
    }
    return artifact;
  } catch {
    throw new DriverError('recording could not be saved');
  } finally {
    await rm(videoDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function closeJourney() {
  if (!session) throw new DriverError('no journey is open');
  const atMs = elapsed();
  const closing = session;
  session = null;
  dropRefs();
  saving = saveRecording(closing);
  return { atMs, artifact: await saving };
}

// --- snapshot ----------------------------------------------------------------

/** Runs in the page, so it can use nothing from this module. */
function collectPage(limit) {
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TITLE', 'DESC', 'HEAD', 'CANVAS', 'VIDEO', 'AUDIO']);
  const ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem',
  ]);
  const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton', 'slider']);
  const NO_VALUE_TYPES = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file']);
  const CONTROLS = [
    'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary', '[onclick]', '[tabindex="0"]',
    '[contenteditable=""]', '[contenteditable="true"]', ...[...ROLES].map((role) => `[role="${role}"]`),
  ].join(',');
  // Remembered per document, so a "show password" toggle does not reveal a value later.
  const secrets = (window.__flowcheckSecrets ??= new WeakSet());
  const items = [];
  const nodes = [];
  let buffer = '';
  let size = 0;

  const clean = (text, max = limit) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  const quote = (text, max = 200) => JSON.stringify(clean(text, max));
  const styleOf = (el) => el.ownerDocument.defaultView.getComputedStyle(el);
  const childrenOf = (el) => {
    if (el.shadowRoot) return el.shadowRoot.childNodes;
    if (el.tagName === 'SLOT') {
      const assigned = el.assignedNodes();
      if (assigned.length > 0) return assigned;
    }
    if (el.tagName === 'DETAILS' && !el.open) return el.querySelectorAll(':scope > summary');
    return el.childNodes;
  };

  const push = (item, node) => {
    items.push(item);
    if (node) nodes.push(node);
    size += (item.text ?? item.name ?? '').length + 1;
  };
  const flush = () => {
    const text = clean(buffer);
    buffer = '';
    if (text) push({ kind: 'text', text });
  };

  const nameText = (node) => {
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toUpperCase();
    if (SKIP.has(tag) || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return '';
    if (node.getAttribute('aria-hidden') === 'true') return '';
    const label = node.getAttribute('aria-label');
    if (label) return ` ${label} `;
    if (tag === 'IMG') return ` ${node.alt} `;
    if (tag === 'SVG') return ` ${node.querySelector(':scope > title')?.textContent ?? ''} `;
    const { display } = styleOf(node);
    if (display === 'none') return '';
    const text = [...childrenOf(node)].map(nameText).join('');
    return display.startsWith('inline') ? text : ` ${text} `;
  };
  const contentOf = (el) => clean([...childrenOf(el)].map(nameText).join(''));

  const nameOf = (el, role) => {
    const root = el.getRootNode();
    const labelledBy = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean);
    const referenced = clean(
      labelledBy.map((id) => root.getElementById?.(id)).filter(Boolean).map(contentOf).join(' '),
    );
    if (referenced) return referenced;
    const aria = clean(el.getAttribute('aria-label'));
    if (aria) return aria;
    const labelled = clean([...(el.labels ?? [])].map(contentOf).join(' '));
    if (labelled) return labelled;
    if (el.tagName === 'INPUT') {
      if (el.type === 'submit') return clean(el.value) || 'Submit';
      if (el.type === 'reset') return clean(el.value) || 'Reset';
      if (el.type === 'button') return clean(el.value);
      if (el.type === 'image') return clean(el.alt);
    }
    const content = VALUE_ROLES.has(role) ? '' : contentOf(el);
    return content || clean(el.getAttribute('title')) || clean(el.getAttribute('placeholder'));
  };

  const isSecret = (el, style) => {
    const masked = style.webkitTextSecurity && style.webkitTextSecurity !== 'none';
    if (
      (el.tagName === 'INPUT' && el.type === 'password') ||
      /password/i.test(el.getAttribute('autocomplete') ?? '') ||
      masked
    ) {
      secrets.add(el);
    }
    return secrets.has(el);
  };

  const stateOf = (el, role, style) => {
    const parts = [];
    const tag = el.tagName;
    const aria = (name) => el.getAttribute(`aria-${name}`);
    if (isSecret(el, style)) {
      parts.push('password', (el.value ?? el.textContent) ? 'filled' : 'empty');
    } else if (tag === 'SELECT') {
      parts.push(`value=${quote([...el.selectedOptions].map((option) => option.label).join(', '))}`);
      parts.push(`options=${quote([...el.options].map((option) => option.label).join(' | '), 500)}`);
    } else if (tag === 'TEXTAREA' || (tag === 'INPUT' && !NO_VALUE_TYPES.has(el.type))) {
      parts.push(`value=${quote(el.value)}`);
    } else if (VALUE_ROLES.has(role)) {
      const value = aria('valuetext') ?? aria('valuenow') ?? (el.isContentEditable ? el.innerText : el.textContent);
      parts.push(`value=${quote(value)}`);
    }
    if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      parts.push(el.indeterminate ? 'mixed' : el.checked ? 'checked' : 'unchecked');
    } else if (aria('checked')) {
      parts.push(aria('checked') === 'true' ? 'checked' : aria('checked') === 'mixed' ? 'mixed' : 'unchecked');
    }
    const expanded = tag === 'SUMMARY' ? String(el.parentElement?.open) : aria('expanded');
    if (expanded) parts.push(expanded === 'true' ? 'expanded' : 'collapsed');
    if (aria('pressed')) parts.push(aria('pressed') === 'true' ? 'pressed' : 'not-pressed');
    if (aria('selected') === 'true') parts.push('selected');
    if (aria('current') && aria('current') !== 'false') parts.push('current');
    if (el.matches(':disabled') || aria('disabled') === 'true') parts.push('disabled');
    if (el.readOnly) parts.push('readonly');
    if (el.required) parts.push('required');
    if (aria('invalid') === 'true') parts.push('invalid');
    return parts.join(' ');
  };

  const roleOf = (el, style) => {
    const tag = el.tagName;
    const explicit = (el.getAttribute('role') ?? '').trim().split(/\s+/)[0];
    if (tag === 'INPUT' && el.type === 'hidden') return null;
    if (ROLES.has(explicit)) return explicit;
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'INPUT') {
      if (['button', 'submit', 'reset', 'image'].includes(el.type)) return 'button';
      if (el.type === 'checkbox' || el.type === 'radio') return el.type;
      if (el.type === 'range') return 'slider';
      if (el.type === 'number') return 'spinbutton';
      if (el.type === 'search') return 'searchbox';
      return el.type === 'file' ? 'file' : 'textbox';
    }
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return 'textbox';
    if (tag === 'LABEL' || tag === 'BODY' || tag === 'HTML') return null;
    // Script-driven click targets that carry no role of their own.
    const parent = el.parentElement ?? el.getRootNode().host;
    const pointer = style.cursor === 'pointer' && (!parent || styleOf(parent).cursor !== 'pointer');
    if (!pointer && !el.hasAttribute('onclick') && el.getAttribute('tabindex') !== '0') return null;
    return el.shadowRoot || el.querySelector(CONTROLS) ? null : 'clickable';
  };

  const visit = (node, faded, shown) => {
    if (size > limit) return;
    if (node.nodeType === 3) {
      if (shown) buffer += node.nodeValue;
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toUpperCase();
    if (SKIP.has(tag) || node.id === 'flowcheck-caption') return;
    const style = styleOf(node);
    if (style.display !== 'contents' && !node.checkVisibility()) return;
    if (tag === 'BR') {
      flush();
      return;
    }
    const visible = style.visibility === 'visible';
    const transparent = faded || style.opacity === '0';
    if (tag === 'IFRAME' || tag === 'FRAME') {
      if (visible && node.contentDocument) {
        flush();
        push({ kind: 'frame', name: clean(node.title || node.name, 150) }, node);
      }
      return;
    }
    const block = !style.display.startsWith('inline') && style.display !== 'contents';
    if (block) flush();
    const role = visible ? roleOf(node, style) : null;
    if (role) {
      flush();
      push({ kind: 'control', role, name: clean(nameOf(node, role), 150), state: stateOf(node, role, style) }, node);
      if (tag === 'SELECT' || tag === 'TEXTAREA' || role === 'textbox' || !node.querySelector(CONTROLS)) return;
    }
    for (const child of childrenOf(node)) visit(child, transparent, visible && !transparent);
    if (block) flush();
  };

  visit(document.body ?? document.documentElement, false, true);
  flush();
  return { items, nodes };
}

/** Page text must not be able to pass for a control of our own. */
function plain(text) {
  return text.replaceAll('[ref=', '[ref =');
}

function quote(text) {
  return JSON.stringify(plain(String(text).replace(/\s+/g, ' ').slice(0, 500)));
}

function snapshotBuffer() {
  const room = SNAPSHOT_LIMIT - SNAPSHOT_CUT.length - 1;
  const lines = [];
  let length = 0;
  return {
    full: false,
    /** False when the line did not fit whole. */
    add(line) {
      if (this.full) return false;
      const left = room - length;
      if (line.length <= left) {
        lines.push(line);
        length += line.length + 1;
        return true;
      }
      this.full = true;
      if (!line.includes('[ref=') && left > 0) lines.push(line.slice(0, left));
      return false;
    },
    text() {
      return (this.full ? [...lines, SNAPSHOT_CUT] : lines).join('\n');
    },
  };
}

async function describeFrame(frame, page, out, depth) {
  const found = await frame.evaluateHandle(collectPage, SNAPSHOT_SCAN_LIMIT);
  const items = await found.evaluate((result) => result.items);
  const list = await found.evaluateHandle((result) => result.nodes);
  const handles = await list.getProperties();
  let next = 0;
  for (const item of items) {
    if (out.full) return;
    if (item.kind === 'text') {
      out.add(plain(item.text));
      continue;
    }
    const element = handles.get(String(next++)).asElement();
    if (item.kind === 'frame') {
      const child = await element.contentFrame();
      if (child && depth < MAX_FRAME_DEPTH) {
        out.add(`iframe ${quote(item.name)}`);
        // A frame that is still loading or has just gone is left out.
        await describeFrame(child, page, out, depth + 1).catch(() => {});
      }
      continue;
    }
    const ref = `e${++refCount}`;
    const state = item.state ? ` ${plain(item.state)}` : '';
    if (out.add(`${item.role} ${quote(item.name)}${state} [ref=${ref}]`)) refs.set(ref, { element, page });
  }
}

async function readPage() {
  const page = currentPage();
  dropRefs();
  const out = snapshotBuffer();
  const noted = session.dialogs.length;
  for (const note of session.dialogs) out.add(note);
  await describeFrame(page.mainFrame(), page, out, 0);
  const title = await page.title();
  session.dialogs.splice(0, noted);
  const atMs = elapsed();
  return { atMs, snapshot: { url: page.url().slice(0, 2_000), title: title.slice(0, 500), text: out.text(), atMs } };
}

async function snapshot() {
  currentPage();
  try {
    return await within(readPage(), ACTION_TIMEOUT_MS);
  } catch {
    // A navigation replaces the document mid-read; read the new one.
    await settle();
    return within(readPage(), ACTION_TIMEOUT_MS).catch(() => {
      throw new DriverError('page could not be read');
    });
  }
}

// --- actions -----------------------------------------------------------------

async function settle() {
  await sleep(SETTLE_MS);
  await session?.page?.waitForLoadState('networkidle', { timeout: SETTLE_IDLE_MS }).catch(() => {});
}

async function act(run) {
  await within(run(), ACTION_TIMEOUT_MS + 1_000);
  const atMs = elapsed();
  await settle();
  return { atMs };
}

function target(ref) {
  const page = currentPage();
  const entry = refs.get(ref);
  if (!entry || entry.page !== page) throw new DriverError('unknown or old ref; take a new snapshot');
  return entry.element;
}

function requireValue(value) {
  if (typeof value !== 'string') throw new DriverError('value must be a string');
  return value;
}

async function caption({ text }) {
  if (typeof text !== 'string') throw new DriverError('text must be a string');
  const page = currentPage();
  await within(
    page.evaluate((value) => {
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
    }, text.slice(0, 500)),
    ACTION_TIMEOUT_MS,
  );
  const atMs = elapsed();
  await settle();
  return { atMs };
}

async function screenshot({ name }) {
  if (typeof name !== 'string' || !SCREENSHOT_NAME.test(name)) throw new DriverError('invalid screenshot name');
  const page = currentPage();
  const artifact = `${session.journeyId}-${name}.png`;
  await page.screenshot({ path: join(EVIDENCE_DIR, artifact), fullPage: true, timeout: ACTION_TIMEOUT_MS });
  return { atMs: elapsed(), artifact };
}

const HANDLERS = {
  shell,
  open: openJourney,
  close: closeJourney,
  snapshot,
  caption,
  screenshot,
  async wait_url({ url, timeoutMs }) {
    if (!/^https?:\/\//i.test(requireString(url, 'url'))) throw new DriverError('url must be http or https');
    if (!(await pollUntilReady(url, requireDuration(timeoutMs)))) throw new DriverError('url did not answer in time');
    return { atMs: elapsed() };
  },
  async wait({ ms }) {
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_WAIT_MS) throw new DriverError(`ms must be 0 to ${MAX_WAIT_MS}`);
    await sleep(ms);
    return { atMs: elapsed() };
  },
  goto({ url }) {
    requireString(url, 'url');
    const page = currentPage();
    return act(() => page.goto(url, { timeout: ACTION_TIMEOUT_MS, waitUntil: 'domcontentloaded' }));
  },
  click({ ref }) {
    const element = target(ref);
    return act(() => element.click({ timeout: ACTION_TIMEOUT_MS }));
  },
  fill({ ref, value }) {
    requireValue(value);
    const element = target(ref);
    return act(() => element.fill(value, { timeout: ACTION_TIMEOUT_MS }));
  },
  select({ ref, value }) {
    requireValue(value);
    const element = target(ref);
    return act(() => element.selectOption(value, { timeout: ACTION_TIMEOUT_MS }));
  },
  press({ key }) {
    requireString(key, 'key');
    const page = currentPage();
    return act(() => page.keyboard.press(key));
  },
  scroll({ direction }) {
    if (direction !== 'up' && direction !== 'down') throw new DriverError('direction must be up or down');
    const page = currentPage();
    return act(async () => {
      // The wheel scrolls whatever is under the pointer, so aim at the middle of the page.
      await page.mouse.move(VIEWPORT.width / 2, VIEWPORT.height / 2);
      await page.mouse.wheel(0, (direction === 'down' ? 0.8 : -0.8) * VIEWPORT.height);
    });
  },
};

// --- channel -----------------------------------------------------------------

function parseCommand(line) {
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const shaped = typeof value === 'object' && value !== null && typeof value.op === 'string';
  return shaped && Number.isSafeInteger(value.id) && value.id > 0 ? value : null;
}

/** Playwright's first line says what went wrong; later lines can repeat a filled value. */
function errorMessage(op, error) {
  if (error instanceof DriverError) return error.message;
  if (!PAGE_ACTIONS.has(op)) return `${op} failed`;
  const reason = String(error?.message ?? '').split('\n')[0];
  if (STALE_ELEMENT.test(reason)) return 'element is gone; take a new snapshot';
  return formatMessage(`${op} failed: ${reason}`);
}

async function answer(line) {
  const command = parseCommand(line);
  if (!command) return { id: 0, ok: false, error: 'malformed command' };
  const { id, op } = command;
  if (stopping) return { id, ok: false, error: 'driver is stopping' };
  if (!Object.hasOwn(HANDLERS, op)) return { id, ok: false, error: 'unknown op' };
  try {
    return { id, ok: true, ...(await HANDLERS[op](command)) };
  } catch (error) {
    return { id, ok: false, error: errorMessage(op, error) };
  }
}

function run() {
  const send = process.stdout.write.bind(process.stdout);
  // Only replies may reach stdout; anything a library prints goes to stderr.
  process.stdout.write = process.stderr.write.bind(process.stderr);
  process.stdout.on('error', () => {});

  let queue = Promise.resolve();
  let shutdown = null;

  const stop = (drainMs) => {
    shutdown ??= (async () => {
      if (drainMs > 0) await Promise.race([queue, sleep(drainMs)]);
      stopping = true;
      const recording = session ? closeJourney() : saving;
      await within(Promise.allSettled([recording, stopGroups()]), SHUTDOWN_LIMIT_MS).catch(() => {});
      await within(Promise.resolve(browserState.browser?.close()), STOP_GRACE_MS).catch(() => {});
      if (shellDir) await rm(shellDir, { recursive: true, force: true }).catch(() => {});
      send('', () => process.exit(0));
    })();
  };

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    queue = queue.then(async () => {
      send(`${JSON.stringify(await answer(line))}\n`);
    });
  });
  lines.on('close', () => stop(DRAIN_MS));
  process.on('SIGTERM', () => stop(0));
  process.on('SIGINT', () => stop(0));
}

run();
