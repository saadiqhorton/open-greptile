import { describe, expect, it } from 'vitest';
import type {
  AskModel,
  BlockerKind,
  DriverCommand,
  DriverReply,
  FlowDriver,
  Journey,
  JourneyResult,
  JourneyStep,
} from '../types.ts';
import { runJourney, startApp } from './run.ts';

const APP = 'http://localhost:3000/';
const PAGE = 'Plan: Pro\nInvoice #1    $10\n[ref=e1] button "Upgrade"';

const UNUSED = { op: null, ref: null, url: null, value: null, key: null, direction: null, ms: null };
const done = { ...UNUSED, kind: 'done', caption: null, reason: null, blocker: null };
const click = (ref = 'e1') => ({ ...done, kind: 'act', op: 'click', ref, caption: `Clicking ${ref}` });
const goto = (url: string) => ({ ...done, kind: 'act', op: 'goto', url, caption: 'Opening a page' });
const cannot = (reason: string, blocker: BlockerKind | null = null) => ({ ...done, kind: 'cannot', reason, blocker });

const verdict = { observed: 'What the page shows.', severity: null, reason: null, blocker: null };
const passed = (quote: string) => ({ ...verdict, status: 'passed', quote });
const failed = (quote: string, severity = 'P1') => ({ ...verdict, status: 'failed', quote, severity });

const setup = { command: null, background: null, url: null, reason: null, blocker: null };
const shell = (command: string, background = false) => ({ ...setup, kind: 'shell', command, background });
const ready = (url: string) => ({ ...setup, kind: 'ready', url });

const STEPS: JourneyStep[] = [
  { action: 'Upgrade to Pro', checks: ['The plan shows Pro'] },
  { action: 'Open the invoices', checks: ['An invoice is listed'] },
];

function journey(steps = STEPS): Journey {
  return {
    id: 'j1',
    owner: 'o',
    repo: 'r',
    origin: 'custom',
    author: 'someone',
    createdAt: 1,
    updatedAt: 1,
    title: 'Upgrade the plan',
    description: 'desc',
    goal: 'The owner is on Pro',
    startingPoint: 'The billing page',
    steps,
  };
}

/** A sandbox whose clock moves 100 ms per command. 'dead' means it is gone from that command on. */
function fakeDriver(respond: (command: DriverCommand) => 'dead' | { error: string } | undefined = () => undefined) {
  const commands: DriverCommand[] = [];
  let clock = 0;
  let dead = false;
  const driver: FlowDriver = {
    async send(command): Promise<DriverReply> {
      commands.push(command);
      const response = respond(command);
      dead ||= response === 'dead';
      if (dead) throw new Error('gone');
      const id = commands.length;
      if (response && response !== 'dead') return { id, ok: false, error: response.error };
      clock = command.op === 'open' ? 0 : clock + 100;
      if (command.op === 'snapshot') {
        return { id, ok: true, snapshot: { url: APP, title: 'Billing', text: PAGE, atMs: clock } };
      }
      if (command.op === 'close') return { id, ok: true, artifact: 'j1-journey.webm' };
      if (command.op === 'shell') return { id, ok: true, output: 'listening on 3000', exitCode: 0 };
      return { id, ok: true, atMs: clock };
    },
    async stop() {},
  };
  return { driver, commands, ops: () => commands.map((command) => command.op) };
}

/** A model that replies from a script per kind of question, checked against the caller's schema. */
function fakeAsk(script: { start?: unknown[]; action?: unknown[]; check?: unknown[] }) {
  const queues: Record<string, unknown[]> = {
    'flowcheck-start-app': [...(script.start ?? [])],
    'flowcheck-journey-action': [...(script.action ?? [])],
    'flowcheck-judge-check': [...(script.check ?? [])],
  };
  const inputs: Record<string, string[]> = {
    'flowcheck-start-app': [],
    'flowcheck-journey-action': [],
    'flowcheck-judge-check': [],
  };
  const ask: AskModel = async (request) => {
    inputs[request.name].push(request.input);
    const reply = queues[request.name].shift();
    if (reply === undefined) throw new Error(`unscripted ${request.name}`);
    return request.schema.parse(reply);
  };
  return {
    ask,
    actionInputs: inputs['flowcheck-journey-action'],
    checkInputs: inputs['flowcheck-judge-check'],
    startInputs: inputs['flowcheck-start-app'],
  };
}

function run(
  ask: AskModel,
  driver: FlowDriver,
  extra: Partial<Parameters<typeof runJourney>[0]> = {},
) {
  return runJourney({ journey: journey(), driver, ask, setupInstructions: 'npm start', appUrl: APP, ...extra });
}

function statuses(result: JourneyResult) {
  return result.steps.map((step) => step.checks.map((check) => check.status));
}

describe('runJourney', () => {
  it('passes a journey, keeping its wording and timing it from the driver clock', async () => {
    const { ask, checkInputs } = fakeAsk({
      action: [done, click('e1'), done, click('e2'), done],
      check: [passed('Plan: Pro'), passed('Invoice #1')],
    });
    const { driver, commands, ops } = fakeDriver();
    const { result, blockers } = await run(ask, driver);

    expect(result.status).toBe('passed');
    expect(blockers).toEqual([]);
    expect(result.problem).toBeUndefined();
    expect(result.video).toBe('j1-journey.webm');
    expect(result.steps.map((step) => step.action)).toEqual(['Upgrade to Pro', 'Open the invoices']);
    expect(result.steps.flatMap((step) => step.checks.map((check) => check.text))).toEqual([
      'The plan shows Pro',
      'An invoice is listed',
    ]);
    expect(checkInputs[0]).toContain('The plan shows Pro');
    expect(ops().slice(0, 2)).toEqual(['open', 'goto']);
    expect(ops().at(-1)).toBe('close');
    expect(commands.filter((command) => command.op === 'click')).toEqual([
      { op: 'click', ref: 'e1' },
      { op: 'click', ref: 'e2' },
    ]);
    expect(result.captions.map((caption) => caption.text)).toEqual(['Clicking e1', 'Clicking e2']);

    const [first, second] = result.steps;
    const times = [
      first.startMs!,
      result.captions[0].atMs,
      first.checks[0].atMs!,
      second.startMs!,
      result.captions[1].atMs,
      second.checks[0].atMs!,
    ];
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(new Set(times).size).toBe(times.length);
  });

  it('fails a check with its severity and still carries out the later steps', async () => {
    const { ask } = fakeAsk({
      action: [done, done, done],
      check: [failed('Plan: Pro', 'P0'), passed('Invoice #1')],
    });
    const { result } = await run(ask, fakeDriver().driver);

    expect(result.status).toBe('failed');
    expect(statuses(result)).toEqual([['failed'], ['passed']]);
    expect(result.steps[0].checks[0]).toMatchObject({ severity: 'P0', observed: 'What the page shows.' });
  });

  it('leaves the remaining checks not attempted when a failure makes the next step impossible', async () => {
    const steps = [...STEPS, { action: 'Download it', checks: ['A file is saved'] }];
    const { ask } = fakeAsk({
      action: [done, done, cannot('There is no invoices link')],
      check: [failed('Plan: Pro')],
    });
    const { result, blockers } = await run(ask, fakeDriver().driver, { journey: journey(steps) });

    expect(result.status).toBe('failed');
    expect(statuses(result)).toEqual([['failed'], ['not_attempted'], ['not_attempted']]);
    expect(blockers).toEqual([]);
  });

  it('blocks the checks of an action that cannot be done and goes on', async () => {
    const { ask } = fakeAsk({
      action: [done, cannot('Stripe key is not set', 'missing_variable'), done],
      check: [passed('Invoice #1')],
    });
    const { result, blockers } = await run(ask, fakeDriver().driver);

    expect(result.status).toBe('incomplete');
    expect(statuses(result)).toEqual([['blocked'], ['passed']]);
    expect(result.steps[0].checks[0].reason).toBe('Stripe key is not set');
    expect(blockers).toEqual([{ kind: 'missing_variable', message: 'Stripe key is not set' }]);
  });

  it.each(['passed', 'failed'])('blocks a %s verdict whose quote is not on the page after one retry', async (status) => {
    const invented = { ...verdict, status, quote: 'Plan: Enterprise' };
    const { ask, checkInputs } = fakeAsk({
      action: [done, done, done],
      check: [invented, invented, passed('Invoice #1')],
    });
    const { result } = await run(ask, fakeDriver().driver);

    expect(result.status).toBe('incomplete');
    expect(statuses(result)).toEqual([['blocked'], ['passed']]);
    expect(result.steps[0].checks[0].severity).toBeUndefined();
    expect(result.steps[0].checks[0].observed).toBeUndefined();
    expect(checkInputs).toHaveLength(3);
  });

  it('refuses an empty quote and accepts a retried one that differs only in whitespace', async () => {
    const { ask } = fakeAsk({
      action: [done, done, done],
      check: [passed('  '), passed('Plan:\n  Pro'), passed('Invoice #1 $10')],
    });
    const { result } = await run(ask, fakeDriver().driver);

    expect(result.status).toBe('passed');
  });

  it('is incomplete with a problem when the starting point cannot be reached', async () => {
    const { ask } = fakeAsk({ action: [cannot('A sign-in is required', 'login')] });
    const { driver, ops } = fakeDriver();
    const { result, blockers } = await run(ask, driver);

    expect(result.status).toBe('incomplete');
    expect(result.problem).toContain('A sign-in is required');
    expect(statuses(result)).toEqual([['not_attempted'], ['not_attempted']]);
    expect(blockers).toEqual([{ kind: 'login', message: 'A sign-in is required' }]);
    expect(result.video).toBe('j1-journey.webm');
    expect(ops().at(-1)).toBe('close');
  });

  it('allows exactly the action limit and blocks a step that needs more', async () => {
    const { ask } = fakeAsk({
      action: [done, click(), click(), click(), click(), click(), done],
      check: [passed('Invoice #1')],
    });
    const { driver, ops } = fakeDriver();
    const { result } = await run(ask, driver, { limits: { maxActionsPerStep: 2 } });

    expect(result.status).toBe('incomplete');
    expect(statuses(result)).toEqual([['blocked'], ['passed']]);
    expect(result.steps[0].checks[0].reason).toBe('The action limit was reached.');
    expect(ops().filter((op) => op === 'click')).toHaveLength(4);
  });

  it('refuses a goto that leaves the app origin and tells the model', async () => {
    const { ask, actionInputs } = fakeAsk({
      action: [done, goto('https://evil.example/steal'), goto('//evil.example'), goto('/settings'), done, done],
      check: [passed('Plan: Pro'), passed('Invoice #1')],
    });
    const { driver, commands } = fakeDriver();
    await run(ask, driver);

    expect(commands.filter((command) => command.op === 'goto')).toEqual([
      { op: 'goto', url: APP },
      { op: 'goto', url: `${APP}settings` },
    ]);
    expect(actionInputs[2]).toContain('goto refused');
  });

  it('stops on a dead driver without rejecting', async () => {
    const { ask } = fakeAsk({ action: [done, click()] });
    const { driver, ops } = fakeDriver((command) => (command.op === 'click' ? 'dead' : undefined));
    const { result } = await run(ask, driver);

    expect(result.status).toBe('incomplete');
    expect(result.problem).toBe('The sandbox stopped responding.');
    expect(statuses(result)).toEqual([['not_attempted'], ['not_attempted']]);
    expect(result.video).toBeUndefined();
    expect(ops().at(-1)).toBe('close');
  });

  it('keeps a failure found before the sandbox died', async () => {
    let snapshots = 0;
    const { ask } = fakeAsk({ action: [done, done], check: [failed('Plan: Pro')] });
    // Snapshots: start, step 1 action, step 1 check, then the one that dies.
    const { driver } = fakeDriver((command) => (command.op === 'snapshot' && ++snapshots === 4 ? 'dead' : undefined));
    const { result } = await run(ask, driver);

    expect(result.status).toBe('failed');
    expect(statuses(result)).toEqual([['failed'], ['not_attempted']]);
  });

  it('stops on abort even while the model has not answered', async () => {
    const controller = new AbortController();
    const ask: AskModel = () => {
      controller.abort();
      return new Promise(() => {});
    };
    const { driver, ops } = fakeDriver();
    const { result } = await run(ask, driver, { signal: controller.signal });

    expect(result.status).toBe('incomplete');
    expect(result.problem).toBe('The run was cancelled.');
    expect(result.video).toBe('j1-journey.webm');
    expect(ops().at(-1)).toBe('close');
  });

  it('stops when the time limit passes, keeping the checks already judged', async () => {
    let time = 0;
    const scripted = fakeAsk({ action: [done, done, done], check: [passed('Plan: Pro')] });
    const ask: AskModel = (request) => {
      time += 1000;
      return scripted.ask(request);
    };
    const { result } = await run(ask, fakeDriver().driver, { now: () => time, limits: { timeoutMs: 3500 } });

    expect(result.status).toBe('incomplete');
    expect(result.problem).toBe('The run timed out.');
    expect(statuses(result)).toEqual([['passed'], ['not_attempted']]);
    expect(result.durationMs).toBe(4000);
  });

  it('rejects when the model fails, after closing the recording', async () => {
    const { ask } = fakeAsk({});
    const { driver, ops } = fakeDriver();

    await expect(run(ask, driver)).rejects.toThrow('unscripted');
    expect(ops().at(-1)).toBe('close');
  });

  it('passes a journey without checks only when every action completed', async () => {
    const steps = [{ action: 'Look around', checks: [] }];
    const completed = await run(fakeAsk({ action: [done, done] }).ask, fakeDriver().driver, {
      journey: journey(steps),
    });
    const stuck = await run(fakeAsk({ action: [done, cannot('Nothing to look at')] }).ask, fakeDriver().driver, {
      journey: journey(steps),
    });

    expect(completed.result.status).toBe('passed');
    expect(stuck.result.status).toBe('incomplete');
    expect(stuck.result.problem).toContain('Nothing to look at');
  });

  it('starts the app before recording when no url is given', async () => {
    const { ask } = fakeAsk({
      start: [ready('http://localhost:4000')],
      action: [done, done, done],
      check: [passed('Plan: Pro'), passed('Invoice #1')],
    });
    const { driver, commands, ops } = fakeDriver();
    const { result } = await run(ask, driver, { appUrl: undefined });

    expect(result.status).toBe('passed');
    expect(ops().slice(0, 3)).toEqual(['wait_url', 'open', 'goto']);
    expect(commands[2]).toEqual({ op: 'goto', url: 'http://localhost:4000/' });
  });

  it('reports the blocker when the app cannot be started', async () => {
    const { ask } = fakeAsk({
      start: [{ ...setup, kind: 'blocked', reason: 'Postgres is not running', blocker: 'service_not_started' }],
    });
    const { driver, ops } = fakeDriver();
    const { result, blockers } = await run(ask, driver, { appUrl: undefined });

    expect(result.status).toBe('incomplete');
    expect(result.problem).toContain('Postgres is not running');
    expect(blockers).toEqual([{ kind: 'service_not_started', message: 'Postgres is not running' }]);
    expect(ops()).not.toContain('open');
  });
});

describe('startApp', () => {
  it('returns the url only once it answers, feeding command output back to the model', async () => {
    const { ask, startInputs } = fakeAsk({
      start: [shell('npm start', true), ready(APP), shell('cat server.log'), ready(APP)],
    });
    let waits = 0;
    const { driver, commands } = fakeDriver((command) =>
      command.op === 'wait_url' && ++waits === 1 ? { error: 'no answer' } : undefined,
    );
    const started = await startApp({ driver, ask, setupInstructions: 'npm start' });

    expect(started).toEqual({ ok: true, appUrl: APP });
    expect(commands[0]).toMatchObject({ op: 'shell', command: 'npm start', background: true });
    expect(startInputs[1]).toContain('listening on 3000');
    expect(startInputs[2]).toContain('did not answer');
  });

  it('does not accept a url outside the sandbox', async () => {
    const { ask } = fakeAsk({
      start: [
        ready('https://evil.example/'),
        ready('http://localhost.evil.example/'),
        ready('file:///etc/passwd'),
        { ...setup, kind: 'blocked', reason: 'Gave up' },
      ],
    });
    const { driver, commands } = fakeDriver();
    const started = await startApp({ driver, ask, setupInstructions: 'npm start' });

    expect(started).toEqual({ ok: false, blocker: { kind: 'setup', message: 'Gave up' } });
    expect(commands).toEqual([]);
  });

  it('gives up at the setup action limit', async () => {
    const { ask } = fakeAsk({ start: [shell('ls'), shell('ls'), shell('ls')] });
    const { driver, commands } = fakeDriver();
    const started = await startApp({ driver, ask, setupInstructions: 'npm start', limits: { maxSetupActions: 2 } });

    expect(started).toMatchObject({ ok: false, blocker: { kind: 'service_not_started' } });
    expect(commands).toHaveLength(2);
  });

  it('returns a blocker when the sandbox dies', async () => {
    const { ask } = fakeAsk({ start: [shell('npm start')] });
    const started = await startApp({ driver: fakeDriver(() => 'dead').driver, ask, setupInstructions: 'npm start' });

    expect(started).toEqual({ ok: false, blocker: { kind: 'setup', message: 'The sandbox stopped responding.' } });
  });
});

describe('runJourney check outcomes and timestamps (FLOW-43, FLOW-46)', () => {
  const THREE_STEPS: JourneyStep[] = [
    ...STEPS,
    { action: 'Download it', checks: ['A file is saved'] },
  ];

  it('FLOW-43 records passed, failed with severity, and blocked with reason and observed text', async () => {
    const { ask } = fakeAsk({
      action: [done, done, done, done],
      check: [
        passed('Plan: Pro'),
        failed('Invoice #1', 'P2'),
        { ...verdict, status: 'blocked', reason: 'Download needs a login', quote: null },
      ],
    });
    const { result } = await run(ask, fakeDriver().driver, { journey: journey(THREE_STEPS) });

    expect(statuses(result)).toEqual([['passed'], ['failed'], ['blocked']]);
    expect(result.status).toBe('failed');
    const [passedCheck, failedCheck, blockedCheck] = result.steps.map((step) => step.checks[0]);
    expect(passedCheck).toMatchObject({ observed: 'What the page shows.' });
    expect(passedCheck.severity).toBeUndefined();
    expect(failedCheck).toMatchObject({ severity: 'P2', observed: 'What the page shows.' });
    expect(blockedCheck).toMatchObject({ reason: 'Download needs a login', observed: 'What the page shows.' });
    expect(blockedCheck.severity).toBeUndefined();
  });

  it('FLOW-43 leaves unreached checks not attempted with no severity, reason, observed text or time', async () => {
    const { ask } = fakeAsk({
      action: [done, done, cannot('There is no invoices link')],
      check: [failed('Plan: Pro')],
    });
    const { result } = await run(ask, fakeDriver().driver, { journey: journey(THREE_STEPS) });

    expect(result.steps.slice(1).flatMap((step) => step.checks)).toEqual([
      { text: 'An invoice is listed', status: 'not_attempted' },
      { text: 'A file is saved', status: 'not_attempted' },
    ]);
  });

  it('FLOW-43 blocks a check whose page cannot be read when it is judged, with the driver time', async () => {
    let snapshots = 0;
    const { ask } = fakeAsk({ action: [done, done, done], check: [passed('Invoice #1')] });
    const { driver } = fakeDriver((command) => {
      if (command.op !== 'snapshot') return undefined;
      snapshots += 1;
      return snapshots === 3 ? { error: 'page gone' } : undefined;
    });
    const { result } = await run(ask, driver);

    expect(statuses(result)).toEqual([['blocked'], ['passed']]);
    const blocked = result.steps[0].checks[0];
    expect(blocked).toEqual({ text: 'The plan shows Pro', status: 'blocked', reason: 'The page could not be read.', atMs: expect.any(Number) });
    expect(blocked.atMs).toBe(result.steps[0].startMs);
  });

  it('FLOW-46 times each step and check from the snapshot the judgement read, and names the recording', async () => {
    const shots: number[] = [];
    let clock = 0;
    const driver: FlowDriver = {
      async send(command): Promise<DriverReply> {
        clock += 100;
        if (command.op === 'snapshot') {
          shots.push(clock);
          return { id: 1, ok: true, snapshot: { url: APP, title: 'Billing', text: PAGE, atMs: clock } };
        }
        if (command.op === 'close') return { id: 1, ok: true, artifact: 'j1-journey.webm' };
        return { id: 1, ok: true, atMs: clock };
      },
      async stop() {},
    };
    const { ask } = fakeAsk({
      action: [done, done, done],
      check: [passed('Plan: Pro'), passed('Invoice #1')],
    });
    const { result } = await run(ask, driver);

    // Snapshots in order: starting point, step 1 start, step 1 judgement, step 2 start, step 2 judgement.
    const [, step1Start, step1Judged, step2Start, step2Judged] = shots;
    expect(result.steps.map((step) => step.startMs)).toEqual([step1Start, step2Start]);
    expect(result.steps.map((step) => step.checks[0].atMs)).toEqual([step1Judged, step2Judged]);
    expect(result.video).toBe('j1-journey.webm');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('FLOW-46 leaves the recording name unset when the driver cannot close the recording', async () => {
    const { ask } = fakeAsk({ action: [done, done, done], check: [passed('Plan: Pro'), passed('Invoice #1')] });
    const { result } = await run(ask, fakeDriver((command) => (command.op === 'close' ? { error: 'closed early' } : undefined)).driver);


    expect(result.status).toBe('passed');
    expect(result.video).toBeUndefined();
  });
});
