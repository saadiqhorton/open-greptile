import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runDesktopFlow } from './steps-desktop.mjs';

const EVIDENCE = '/evidence';

function flow(steps, extra = {}) {
  return {
    id: 'billing-upgrade',
    title: 'Upgrade plan',
    persona: 'Admin',
    mode: 'desktop',
    preconditions: [],
    surfaces: [],
    steps,
    ...extra,
  };
}

function fakeExec({ failAt } = {}) {
  const calls = [];
  const exec = async (file, args) => {
    calls.push({ file, args });
    if (failAt !== undefined && calls.length - 1 === failAt) {
      throw new Error(`Command failed: ${file} ${args.join(' ')}`);
    }
  };
  return { calls, exec };
}

function run(steps, options = {}) {
  return runDesktopFlow({
    flow: flow(steps),
    evidenceDir: EVIDENCE,
    attempt: 1,
    ...options,
  });
}

describe('runDesktopFlow argv', () => {
  it('maps each desktop kind to its exact xdotool or import argv', async () => {
    const { calls, exec } = fakeExec();
    const result = await run(
      [
        { kind: 'desktop_click', x: 100, y: 200 },
        { kind: 'desktop_type', text: 'hello world' },
        { kind: 'desktop_key', keys: 'ctrl+l' },
        { kind: 'screenshot', name: 'home' },
      ],
      { exec },
    );

    expect(result).toEqual({ status: 'passed', artifacts: ['billing-upgrade-1-home.png'] });
    expect(calls).toEqual([
      { file: 'xdotool', args: ['mousemove', '--sync', '100', '200', 'click', '1'] },
      { file: 'xdotool', args: ['type', '--delay', '40', '--', 'hello world'] },
      { file: 'xdotool', args: ['key', '--', 'ctrl+l'] },
      { file: 'import', args: ['-window', 'root', join(EVIDENCE, 'billing-upgrade-1-home.png')] },
    ]);
  });

  it('accepts coordinate and text limits', async () => {
    const { calls, exec } = fakeExec();
    const result = await run(
      [
        { kind: 'desktop_click', x: 7680, y: 4320 },
        { kind: 'desktop_type', text: 'a'.repeat(500) },
        { kind: 'desktop_key', keys: 'k'.repeat(60) },
      ],
      { exec },
    );

    expect(result.status).toBe('passed');
    expect(calls).toHaveLength(3);
    expect(calls[0].args.slice(2, 4)).toEqual(['7680', '4320']);
  });

  it('names the screenshot from flow id, attempt and step name', async () => {
    const { calls, exec } = fakeExec();
    const result = await runDesktopFlow({
      flow: flow([{ kind: 'screenshot', name: 'plan-screen' }]),
      evidenceDir: EVIDENCE,
      attempt: 2,
      exec,
    });

    expect(result.artifacts).toEqual(['billing-upgrade-2-plan-screen.png']);
    expect(calls[0].args[2]).toBe(join(EVIDENCE, 'billing-upgrade-2-plan-screen.png'));
  });
});

describe('runDesktopFlow ordering', () => {
  it('runs steps in order, calls onCaption, and waits without exec', async () => {
    const log = [];
    const exec = async (file, args) => {
      log.push(`exec:${args[0]}`);
    };
    const onCaption = (text) => {
      log.push(`caption:${text}`);
    };

    const result = await run(
      [
        { kind: 'caption', text: 'Opening settings' },
        { kind: 'desktop_click', x: 1, y: 2 },
        { kind: 'wait_ms', ms: 5 },
        { kind: 'caption', text: 'Typing' },
        { kind: 'desktop_type', text: 'Free' },
      ],
      { exec, onCaption },
    );

    expect(result.status).toBe('passed');
    expect(log).toEqual(['caption:Opening settings', 'exec:mousemove', 'caption:Typing', 'exec:type']);
  });

  it('validates the whole flow before running any step', async () => {
    const { calls, exec } = fakeExec();
    const result = await run([{ kind: 'desktop_click', x: 1, y: 1 }, { kind: 'desktop_key', keys: 'ctrl;c' }], {
      exec,
    });

    expect(result).toEqual({
      status: 'error',
      failedStep: 1,
      message: 'desktop_key step 1: invalid keys',
      artifacts: [],
    });
    expect(calls).toEqual([]);
  });
});

describe('runDesktopFlow validation', () => {
  const cases = [
    ['click x below zero', { kind: 'desktop_click', x: -1, y: 0 }],
    ['click x not an integer', { kind: 'desktop_click', x: 1.5, y: 0 }],
    ['click x above 7680', { kind: 'desktop_click', x: 7681, y: 0 }],
    ['click y above 4320', { kind: 'desktop_click', x: 0, y: 4321 }],
    ['click y missing', { kind: 'desktop_click', x: 0 }],
    ['type empty text', { kind: 'desktop_type', text: '' }],
    ['type text with NUL', { kind: 'desktop_type', text: 'a\u0000b' }],
    ['type text over 500 characters', { kind: 'desktop_type', text: 'x'.repeat(501) }],
    ['key with semicolon', { kind: 'desktop_key', keys: 'ctrl+c;rm' }],
    ['key empty', { kind: 'desktop_key', keys: '' }],
    ['key over 60 characters', { kind: 'desktop_key', keys: 'k'.repeat(61) }],
    ['screenshot name with spaces', { kind: 'screenshot', name: 'Bad Name' }],
    ['screenshot name with traversal', { kind: 'screenshot', name: '../etc' }],
    ['wait above 10000 ms', { kind: 'wait_ms', ms: 10001 }],
    ['wait negative', { kind: 'wait_ms', ms: -1 }],
    ['caption empty', { kind: 'caption', text: '' }],
    ['browser goto step', { kind: 'goto', path: '/' }],
    ['browser expect_text step', { kind: 'expect_text', text: 'Plan' }],
    ['unknown kind', { kind: 'teleport' }],
    ['step is null', null],
  ];

  it.each(cases)('rejects %s with status error and no exec', async (_label, step) => {
    const { calls, exec } = fakeExec();
    const result = await run([step], { exec });

    expect(result.status).toBe('error');
    expect(result.failedStep).toBe(0);
    expect(result.artifacts).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('rejects an invalid attempt number', async () => {
    const { calls, exec } = fakeExec();
    const result = await runDesktopFlow({
      flow: flow([{ kind: 'desktop_click', x: 1, y: 1 }]),
      evidenceDir: EVIDENCE,
      attempt: 0,
      exec,
    });

    expect(result.status).toBe('error');
    expect(calls).toEqual([]);
  });

  it('rejects a flow id that is not a slug', async () => {
    const { calls, exec } = fakeExec();
    const result = await runDesktopFlow({
      flow: flow([{ kind: 'desktop_click', x: 1, y: 1 }], { id: 'Bad Id' }),
      evidenceDir: EVIDENCE,
      attempt: 1,
      exec,
    });

    expect(result.status).toBe('error');
    expect(calls).toEqual([]);
  });
});

describe('runDesktopFlow failures', () => {
  it('stops at the first failing exec with status failed and does not leak typed text', async () => {
    const { calls, exec } = fakeExec({ failAt: 1 });
    const result = await run(
      [
        { kind: 'desktop_click', x: 10, y: 10 },
        { kind: 'desktop_type', text: 'hunter2 secret' },
        { kind: 'desktop_key', keys: 'enter' },
      ],
      { exec },
    );

    expect(result).toEqual({
      status: 'failed',
      failedStep: 1,
      message: 'desktop_type step 1 failed',
      artifacts: [],
    });
    expect(result.message).not.toContain('hunter2');
    expect(calls).toHaveLength(2);
  });

  it('keeps artifacts written before a later failure', async () => {
    const { exec } = fakeExec({ failAt: 1 });
    const result = await run(
      [
        { kind: 'screenshot', name: 'first' },
        { kind: 'screenshot', name: 'second' },
      ],
      { exec },
    );

    expect(result.status).toBe('failed');
    expect(result.failedStep).toBe(1);
    expect(result.artifacts).toEqual(['billing-upgrade-1-first.png']);
  });

  it('reports a failing screenshot as failed with no artifact', async () => {
    const { exec } = fakeExec({ failAt: 0 });
    const result = await run([{ kind: 'screenshot', name: 'home' }], { exec });

    expect(result).toEqual({
      status: 'failed',
      failedStep: 0,
      message: 'screenshot step 0 failed',
      artifacts: [],
    });
  });

  it('returns status error when onCaption throws', async () => {
    const { exec } = fakeExec();
    const result = await run([{ kind: 'caption', text: 'Hello' }], {
      exec,
      onCaption: () => {
        throw new Error('caption sink closed');
      },
    });

    expect(result).toEqual({
      status: 'error',
      failedStep: 0,
      message: 'caption step 0 failed unexpectedly',
      artifacts: [],
    });
  });
});
