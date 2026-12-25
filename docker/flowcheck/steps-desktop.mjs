// Desktop step executor for the Flowcheck sandbox. Runs inside the container.
// Plain ESM. Imports nothing from src/.

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_X = 7680;
const MAX_Y = 4320;
const MAX_TEXT = 500;
const MAX_WAIT_MS = 10000;
const MAX_MESSAGE = 500;
const EXEC_TIMEOUT_MS = 20000;
// xdotool waits 40 ms between characters; the rest of this is headroom for startup and slow hosts.
const TYPE_MS_PER_CHARACTER = 100;

/** How long one desktop command may run. Typing takes longer as the text gets longer. */
export function execTimeoutMs(file, args) {
  if (file === 'xdotool' && args[0] === 'type') {
    return EXEC_TIMEOUT_MS + TYPE_MS_PER_CHARACTER * [...String(args[args.length - 1])].length;
  }
  return EXEC_TIMEOUT_MS;
}
const FLOW_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const KEYS = /^[A-Za-z0-9+_ -]{1,60}$/;
const SCREENSHOT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const KIND = /^[a-z_]{1,40}$/;
const BROWSER_KINDS = new Set(['goto', 'click', 'fill', 'expect_text', 'expect_url']);

async function defaultExec(file, args) {
  await execFileAsync(file, args, { timeout: execTimeoutMs(file, args) });
}

/**
 * Runs one desktop flow attempt. All steps are validated before the first one runs,
 * so an invalid flow never produces partial input.
 */
export async function runDesktopFlow({ flow, evidenceDir, attempt, onCaption, exec = defaultExec }) {
  let ops;
  try {
    ops = planFlow(flow, evidenceDir, attempt);
  } catch (error) {
    const planned = { status: 'error', message: truncate(error.message), artifacts: [] };
    return error.failedStep === undefined ? planned : { ...planned, failedStep: error.failedStep };
  }

  const artifacts = [];
  let current = null;
  try {
    for (const op of ops) {
      current = op;
      if (op.kind === 'wait_ms') {
        await sleep(op.ms);
      } else if (op.kind === 'caption') {
        if (onCaption) await onCaption(op.text);
      } else {
        try {
          await exec(op.file, op.args);
        } catch {
          // Exec errors can echo argv (and so typed text). Report only the step kind and index.
          return {
            status: 'failed',
            failedStep: op.index,
            message: truncate(`${op.kind} step ${op.index} failed`),
            artifacts,
          };
        }
        if (op.artifact) artifacts.push(op.artifact);
      }
    }
    return { status: 'passed', artifacts };
  } catch {
    return {
      status: 'error',
      failedStep: current.index,
      message: truncate(`${current.kind} step ${current.index} failed unexpectedly`),
      artifacts,
    };
  }
}

function planFlow(flow, evidenceDir, attempt) {
  if (!isObject(flow) || typeof flow.id !== 'string' || !FLOW_ID.test(flow.id) || !Array.isArray(flow.steps)) {
    throw new Error('invalid flow');
  }
  if (typeof evidenceDir !== 'string' || evidenceDir.length === 0 || evidenceDir.includes('\u0000')) {
    throw new Error('invalid evidence directory');
  }
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error('invalid attempt');
  }
  return flow.steps.map((step, index) => planStep(step, index, flow, evidenceDir, attempt));
}

function planStep(step, index, flow, evidenceDir, attempt) {
  const kind = isObject(step) && typeof step.kind === 'string' && KIND.test(step.kind) ? step.kind : 'unknown';
  if (!isObject(step)) throw stepError(index, kind, 'step is not an object');

  switch (step.kind) {
    case 'desktop_click':
      if (!inRange(step.x, MAX_X) || !inRange(step.y, MAX_Y)) {
        throw stepError(index, kind, 'coordinates out of range');
      }
      return {
        index,
        kind: step.kind,
        file: 'xdotool',
        args: ['mousemove', '--sync', String(step.x), String(step.y), 'click', '1'],
      };
    case 'desktop_type':
      if (!isText(step.text)) throw stepError(index, kind, 'text must be 1 to 500 characters without NUL');
      return { index, kind: step.kind, file: 'xdotool', args: ['type', '--delay', '40', '--', step.text] };
    case 'desktop_key':
      if (typeof step.keys !== 'string' || !KEYS.test(step.keys)) throw stepError(index, kind, 'invalid keys');
      return { index, kind: step.kind, file: 'xdotool', args: ['key', '--', step.keys] };
    case 'screenshot': {
      if (typeof step.name !== 'string' || !SCREENSHOT_NAME.test(step.name)) {
        throw stepError(index, kind, 'invalid screenshot name');
      }
      const artifact = `${flow.id}-${attempt}-${step.name}.png`;
      return {
        index,
        kind: step.kind,
        file: 'import',
        args: ['-window', 'root', join(evidenceDir, artifact)],
        artifact,
      };
    }
    case 'wait_ms':
      if (!Number.isInteger(step.ms) || step.ms < 0 || step.ms > MAX_WAIT_MS) {
        throw stepError(index, kind, 'wait must be 0 to 10000 ms');
      }
      return { index, kind: step.kind, ms: step.ms };
    case 'caption':
      if (!isText(step.text)) throw stepError(index, kind, 'caption must be 1 to 500 characters without NUL');
      return { index, kind: step.kind, text: step.text };
    default:
      if (BROWSER_KINDS.has(step.kind)) {
        throw stepError(index, kind, 'browser steps are not allowed in a desktop flow');
      }
      throw stepError(index, kind, 'unknown step kind');
  }
}

function stepError(index, kind, reason) {
  const error = new Error(`${kind} step ${index}: ${reason}`);
  error.failedStep = index;
  return error;
}

function isObject(value) {
  return typeof value === 'object' && value !== null;
}

function inRange(value, max) {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

function isText(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= MAX_TEXT && !value.includes('\u0000');
}

function truncate(text) {
  return String(text).slice(0, MAX_MESSAGE);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
