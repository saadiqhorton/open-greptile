import { describe, expect, it } from 'vitest';
import type { AskModel, CheckOutcome, FlowBlocker, JourneyResult } from '../types.ts';
import { buildReport, locateFindings, runStatus } from './report.ts';

function check(text: string, status: CheckOutcome['status'], extra: Partial<CheckOutcome> = {}): CheckOutcome {
  return { text, status, ...extra };
}

function journey(
  journeyId: string,
  status: JourneyResult['status'],
  checks: CheckOutcome[] = [],
  extra: Partial<JourneyResult> = {},
): JourneyResult {
  return {
    journeyId,
    title: `Journey ${journeyId}`,
    origin: 'custom',
    status,
    steps: [{ action: 'do the thing', checks }],
    captions: [],
    durationMs: 0,
    ...extra,
  };
}

const LOGIN_BLOCKER: FlowBlocker = { kind: 'login', message: 'Sign-in page did not load' };

function askReturning(reply: unknown) {
  const calls = { count: 0 };
  const ask: AskModel = async (request) => {
    calls.count += 1;
    return request.schema.parse(reply);
  };
  return { ask, calls };
}

function failedReport() {
  return buildReport({
    results: [
      journey('cart', 'failed', [
        check('Total shows 3 items', 'failed', { observed: 'Total shows 0', severity: 'P0' }),
        check('Checkout button is enabled', 'failed'),
      ]),
    ],
    blockers: [],
    attempts: 1,
  });
}

const CHANGES = [{ path: 'src/cart.ts', lines: [10, 11] }];

describe('buildReport', () => {
  it('turns each failed check into a finding with its position and observation', () => {
    const report = buildReport({
      results: [
        journey('checkout', 'failed', [
          check('Header shows the user', 'passed'),
          check('Total is correct', 'failed', { observed: 'Total was 0', severity: 'P2' }),
        ]),
        journey('login', 'failed', [check('Dashboard loads', 'failed', { observed: 'Blank page' })], {
          problem: 'The page never rendered',
        }),
      ],
      blockers: [],
      attempts: 1,
    });

    expect(report.findings).toEqual([
      {
        journeyId: 'login',
        step: 0,
        check: 0,
        severity: 'P1',
        title: 'Dashboard loads',
        detail: 'Blank page',
      },
      {
        journeyId: 'checkout',
        step: 0,
        check: 1,
        severity: 'P2',
        title: 'Total is correct',
        detail: 'Total was 0',
      },
    ]);
  });

  it('uses the journey problem as the detail when no observation was recorded', () => {
    const report = buildReport({
      results: [journey('login', 'failed', [check('Dashboard loads', 'failed')], { problem: 'Never rendered' })],
      blockers: [],
      attempts: 1,
    });

    expect(report.findings[0]?.detail).toBe('Never rendered');
  });

  it('sorts P0 findings first, then keeps journey order', () => {
    const report = buildReport({
      results: [
        journey('first', 'failed', [check('A fails', 'failed', { severity: 'P1' })]),
        journey('second', 'failed', [check('B fails', 'failed', { severity: 'P0' })]),
        journey('third', 'failed', [check('C fails', 'failed', { severity: 'P1' })]),
      ],
      blockers: [],
      attempts: 1,
    });

    expect(report.findings.map((finding) => finding.journeyId)).toEqual(['second', 'first', 'third']);
  });

  it('shortens a title longer than 120 characters and keeps a short one unchanged', () => {
    const long = 'x'.repeat(200);
    const report = buildReport({
      results: [journey('a', 'failed', [check(long, 'failed'), check('Short check', 'failed')])],
      blockers: [],
      attempts: 1,
    });

    const [longFinding, shortFinding] = report.findings;
    expect([...(longFinding?.title ?? '')].length).toBe(120);
    expect(longFinding?.title.endsWith('...')).toBe(true);
    expect(shortFinding?.title).toBe('Short check');
  });

  it('makes no findings from blocked, not attempted or passing checks', () => {
    const report = buildReport({
      results: [
        journey('a', 'incomplete', [
          check('Blocked by login', 'blocked', { reason: 'no account' }),
          check('Never reached', 'not_attempted'),
          check('Worked', 'passed'),
        ]),
      ],
      blockers: [],
      attempts: 1,
    });

    expect(report.findings).toEqual([]);
  });

  it('keeps one blocker for repeated kind and message', () => {
    const report = buildReport({
      results: [],
      blockers: [LOGIN_BLOCKER, { ...LOGIN_BLOCKER }, { kind: 'login', message: 'Another page failed' }],
      attempts: 1,
    });

    expect(report.blockers).toEqual([LOGIN_BLOCKER, { kind: 'login', message: 'Another page failed' }]);
  });

  it('keeps attempts and sets retryReason only when one is given', () => {
    const withoutRetry = buildReport({ results: [], blockers: [], attempts: 1 });
    expect(withoutRetry.attempts).toBe(1);
    expect(withoutRetry).not.toHaveProperty('retryReason');

    const withRetry = buildReport({ results: [], blockers: [], attempts: 2, retryReason: 'sandbox restarted' });
    expect(withRetry.attempts).toBe(2);
    expect(withRetry.retryReason).toBe('sandbox restarted');
  });
});

describe('locateFindings', () => {
  it('sets path and line when the model names a changed line', async () => {
    const { ask } = askReturning({ locations: [{ finding: 0, path: 'src/cart.ts', line: 11 }] });

    const report = await locateFindings({ report: failedReport(), changes: CHANGES, diffSummary: '', ask });

    expect(report.findings[0]).toMatchObject({ path: 'src/cart.ts', line: 11 });
  });

  it('leaves path and line unset when the path is not in the changes', async () => {
    const { ask } = askReturning({ locations: [{ finding: 0, path: 'src/other.ts', line: 10 }] });

    const report = await locateFindings({ report: failedReport(), changes: CHANGES, diffSummary: '', ask });

    expect(report.findings[0]).not.toHaveProperty('path');
    expect(report.findings[0]).not.toHaveProperty('line');
  });

  it('leaves path and line unset when the line is not a changed line of that path', async () => {
    const { ask } = askReturning({ locations: [{ finding: 0, path: 'src/cart.ts', line: 12 }] });

    const report = await locateFindings({ report: failedReport(), changes: CHANGES, diffSummary: '', ask });

    expect(report.findings[0]).not.toHaveProperty('line');
  });

  it('leaves a finding unset when the model gives null', async () => {
    const { ask } = askReturning({ locations: [{ finding: 1, path: null, line: null }] });

    const report = await locateFindings({ report: failedReport(), changes: CHANGES, diffSummary: '', ask });

    expect(report.findings[1]).not.toHaveProperty('path');
  });

  it('keeps the first valid location when the model maps one finding twice', async () => {
    const { ask } = askReturning({
      locations: [
        { finding: 0, path: 'src/cart.ts', line: 10 },
        { finding: 0, path: 'src/cart.ts', line: 11 },
      ],
    });

    const report = await locateFindings({ report: failedReport(), changes: CHANGES, diffSummary: '', ask });

    expect(report.findings[0]).toMatchObject({ path: 'src/cart.ts', line: 10 });
  });

  it('makes one model call for all findings', async () => {
    const { ask, calls } = askReturning({ locations: [] });

    await locateFindings({ report: failedReport(), changes: CHANGES, diffSummary: '', ask });

    expect(calls.count).toBe(1);
  });

  it('makes no model call when there are no findings', async () => {
    const { ask, calls } = askReturning({ locations: [] });
    const report = buildReport({ results: [], blockers: [], attempts: 1 });

    const located = await locateFindings({ report, changes: CHANGES, diffSummary: '', ask });

    expect(calls.count).toBe(0);
    expect(located).toBe(report);
  });

  it('returns the report unchanged when the model fails', async () => {
    const report = failedReport();
    const ask: AskModel = async () => {
      throw new Error('model unavailable');
    };

    const located = await locateFindings({ report, changes: CHANGES, diffSummary: '', ask });

    expect(located).toBe(report);
  });

  it('returns the report unchanged when the model reply does not match the schema', async () => {
    const report = failedReport();
    const { ask } = askReturning({ locations: [{ finding: 0, path: 'src/cart.ts', line: 'eleven' }] });

    const located = await locateFindings({ report, changes: CHANGES, diffSummary: '', ask });

    expect(located).toBe(report);
  });

  it('rejects with the abort reason when the signal aborts during the call', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const ask: AskModel = async () => {
      controller.abort(reason);
      throw reason;
    };

    await expect(
      locateFindings({ report: failedReport(), changes: CHANGES, diffSummary: '', ask, signal: controller.signal }),
    ).rejects.toBe(reason);
  });
});

describe('runStatus', () => {
  it('is failed when any journey failed, even if another passed', () => {
    const report = buildReport({
      results: [journey('a', 'passed'), journey('b', 'failed', [check('Broken', 'failed')])],
      blockers: [],
      attempts: 1,
    });

    expect(runStatus(report)).toBe('failed');
  });

  it('is passed when a journey passed and none failed, with others incomplete', () => {
    const report = buildReport({
      results: [journey('a', 'passed'), journey('b', 'incomplete')],
      blockers: [LOGIN_BLOCKER],
      attempts: 1,
    });

    expect(runStatus(report)).toBe('passed');
  });

  it('is error when nothing passed or failed and there are blockers', () => {
    const report = buildReport({
      results: [journey('a', 'incomplete')],
      blockers: [LOGIN_BLOCKER],
      attempts: 1,
    });

    expect(runStatus(report)).toBe('error');
  });

  it('is skipped when nothing passed or failed and there are no blockers', () => {
    const report = buildReport({
      results: [journey('a', 'incomplete')],
      blockers: [],
      attempts: 1,
    });

    expect(runStatus(report)).toBe('skipped');
  });

  it('is skipped when there are no journeys at all', () => {
    expect(runStatus(buildReport({ results: [], blockers: [], attempts: 1 }))).toBe('skipped');
  });
});
