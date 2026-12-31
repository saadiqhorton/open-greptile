import { describe, expect, it } from 'vitest';
import { FLOWCHECK_COMMENT_MARKER } from '../publish-summary.ts';
import type { FlowBlocker, JourneyReport, JourneyResult } from '../types.ts';
import { renderJourneyComment, type JourneyCommentInput } from './comment.ts';

function makeJourney(overrides: Partial<JourneyResult> & { journeyId: string }): JourneyResult {
  return {
    title: overrides.journeyId,
    origin: 'custom',
    status: 'passed',
    steps: [{ action: 'Check flow', checks: [{ text: 'Outcome', status: 'passed' }] }],
    captions: [],
    durationMs: 1000,
    ...overrides,
  };
}

function makeReport(overrides: Partial<JourneyReport> = {}): JourneyReport {
  return { journeys: [], findings: [], blockers: [], attempts: 1, ...overrides };
}

const blocker = (message: string): FlowBlocker => ({ kind: 'missing_variable', message });

const links: JourneyCommentInput['links'] = {
  environment: 'https://app.example/env',
  journey: (id, step, check) => `https://app.example/j/${id}/${step ?? ''}/${check ?? ''}`,
  edit: (id) => `https://app.example/edit/${id}`,
};

function finished(report: JourneyReport, extra: Partial<JourneyCommentInput> = {}): string {
  return renderJourneyComment({ phase: 'finished', report, links, ...extra });
}

describe('renderJourneyComment', () => {
  it('starts with the Flowcheck comment marker', () => {
    const out = finished(makeReport());
    expect(out.split('\n')[0]).toBe(FLOWCHECK_COMMENT_MARKER);
  });

  it('summarises tested flows, issues and blockers with singular and plural forms', () => {
    const out = finished(
      makeReport({
        journeys: [
          makeJourney({ journeyId: 'a', status: 'passed' }),
          makeJourney({ journeyId: 'b', status: 'failed' }),
        ],
        findings: [{ journeyId: 'b', step: 0, check: 0, severity: 'P1', title: 'Total wrong', detail: '' }],
        blockers: [blocker('Set STRIPE_KEY')],
      }),
    );
    expect(out).toContain('Tested 2 flows, found 1 issue. Faced 1 blocker.');
  });

  it('uses singular nouns for one flow and plural nouns for none found', () => {
    const out = finished(makeReport({ journeys: [makeJourney({ journeyId: 'a', status: 'passed' })] }));
    expect(out).toContain('Tested 1 flow, found no issues. Faced no blockers.');
  });

  it('says a run with no passed or failed journey is not a pass', () => {
    const out = finished(
      makeReport({
        journeys: [makeJourney({ journeyId: 'a', status: 'incomplete', steps: [] })],
        blockers: [blocker('Login page never loaded')],
      }),
    );
    expect(out).toContain('No flows tested. This is not a pass. Faced 1 blocker.');
    expect(out).not.toContain('Tested ');
  });

  it('links each finding to its play position and keeps it on one line', () => {
    const out = finished(
      makeReport({
        journeys: [makeJourney({ journeyId: 'login', status: 'failed' })],
        findings: [
          { journeyId: 'login', step: 2, check: 1, severity: 'P1', title: 'Cart total is\nwrong', detail: '' },
        ],
      }),
    );
    expect(out).toContain('### Findings');
    expect(out).toContain('- [P1] Cart total is wrong — no detail recorded - [Play](https://app.example/j/login/2/1)');
  });

  it('orders what we tested as Pass, Fail, then Incomplete', () => {
    const out = finished(
      makeReport({
        journeys: [
          makeJourney({ journeyId: 'inc', title: 'Third', status: 'incomplete' }),
          makeJourney({ journeyId: 'fail', title: 'Second', status: 'failed' }),
          makeJourney({ journeyId: 'pass', title: 'First', status: 'passed' }),
        ],
      }),
    );
    const pass = out.indexOf('**Pass**: First');
    const fail = out.indexOf('**Fail**: Second');
    const incomplete = out.indexOf('**Incomplete**: Third');
    expect(pass).toBeGreaterThan(-1);
    expect(fail).toBeGreaterThan(pass);
    expect(incomplete).toBeGreaterThan(fail);
  });

  it('marks a failed journey whose checks were blocked or not attempted as testing incomplete', () => {
    const out = finished(
      makeReport({
        journeys: [
          makeJourney({
            journeyId: 'cart',
            title: 'Checkout',
            status: 'failed',
            steps: [{ action: 'Open cart', checks: [{ text: 'Total wrong', status: 'failed' }, { text: 'Total shown', status: 'not_attempted' }] }],
          }),
          makeJourney({
            journeyId: 'plain',
            title: 'Search',
            status: 'failed',
            steps: [{ action: 'Search', checks: [{ text: 'Results', status: 'failed', severity: 'P2' }] }],
          }),
        ],
      }),
    );
    expect(out).toContain('**Fail (testing incomplete)**: Checkout');
    expect(out).toContain('**Fail**: Search');
  });

  it('links blockers to the environment only when a link exists', () => {
    const withLink = finished(makeReport({ blockers: [blocker('Set DATABASE_URL')] }));
    expect(withLink).toContain('### Blockers');
    expect(withLink).toContain('- Set DATABASE\\_URL');
    expect(withLink).toContain('To unblock, [configure your Flowcheck environment](https://app.example/env).');

    const withoutLink = finished(makeReport({ blockers: [blocker('Set DATABASE_URL')] }), {
      links: { journey: links.journey },
    });
    expect(withoutLink).toContain('To unblock, configure your Flowcheck environment.');
    expect(withoutLink).not.toContain('](');
  });

  it('leaves out empty sections', () => {
    const out = finished(makeReport({ journeys: [makeJourney({ journeyId: 'a', status: 'passed' })] }));
    expect(out).not.toContain('### Findings');
    expect(out).not.toContain('### Blockers');
    expect(out).not.toContain('### Incomplete custom user flows');
    expect(out).toContain('### What we tested');
  });

  it('lists only custom journeys with a problem under incomplete custom user flows', () => {
    const out = finished(
      makeReport({
        journeys: [
          makeJourney({ journeyId: 'mine', title: 'My signup', status: 'incomplete', steps: [], problem: 'Sign-up link is gone' }),
          makeJourney({ journeyId: 'gen', title: 'Generated', origin: 'generated', status: 'incomplete', steps: [], problem: 'Nope' }),
        ],
      }),
    );
    expect(out).toContain('### Incomplete custom user flows');
    expect(out).toContain('- My signup: Sign\\-up link is gone - [Edit flow](https://app.example/edit/mine)');
    expect(out).not.toContain('Nope');
  });

  it('says how many attempts it took and why it retried', () => {
    const out = finished(
      makeReport({
        journeys: [makeJourney({ journeyId: 'a', status: 'passed' })],
        attempts: 3,
        retryReason: 'timeout waiting for checkout',
      }),
    );
    expect(out).toContain('Took 3 attempts. Retry reason: timeout waiting for checkout.');
  });

  it('does not mention attempts for a single attempt', () => {
    const out = finished(makeReport({ journeys: [makeJourney({ journeyId: 'a', status: 'passed' })] }));
    expect(out).not.toContain('Took ');
  });

  it('escapes Markdown, HTML and mentions in model and journey text', () => {
    const out = finished(
      makeReport({
        journeys: [makeJourney({ journeyId: 'x', status: 'failed' })],
        findings: [
          {
            journeyId: 'x',
            step: 0,
            check: 0,
            severity: 'P0',
            title: '[x](javascript:alert) @admin <img src=x>',
            detail: '',
          },
        ],
      }),
    );
    expect(out).toContain('- [P0] \\[x\\]\\(javascript\\:alert\\) @\u200badmin \\<img src\\=x\\>');
  });

  it('rejects unsafe and malformed destinations without losing report text', () => {
    const out = finished(makeReport({
      journeys: [makeJourney({ journeyId: 'x', problem: '@admin | edit', video: '[video]' })],
      blockers: [blocker('Configure environment')],
    }), { links: { environment: 'javascript:alert(1)', edit: () => 'https://user:pass@example.com/', journey: () => 'https://[' } });
    expect(out).toContain('@\u200badmin \\| edit');
    expect(out).not.toContain('](');
    expect(out).not.toContain('javascript:');
  });

  it('caps long titles', () => {
    const out = finished(
      makeReport({
        journeys: [makeJourney({ journeyId: 'a', title: 'a'.repeat(300), status: 'passed' })],
      }),
    );
    expect(out).toContain(`**Pass**: ${'a'.repeat(199)}…`);
    expect(out).not.toContain('a'.repeat(200));
  });

  it('shows progress while running', () => {
    const out = renderJourneyComment({
      phase: 'running',
      progress: { done: 2, total: 5, current: 'Checkout' },
      links,
    });
    expect(out.split('\n')[0]).toBe(FLOWCHECK_COMMENT_MARKER);
    expect(out).toContain('Flowcheck is running: 2 of 5 flows done.');
    expect(out).toContain('Now testing: Checkout.');
    expect(out).not.toContain('### ');
  });

  it('says why nothing was tested when skipped', () => {
    const out = renderJourneyComment({ phase: 'skipped', skipReason: 'no journeys match', links });
    expect(out).toContain('Flowcheck skipped this pull request, so nothing was tested. Reason: no journeys match.');
  });

  it('refuses to render a finished comment without a report', () => {
    expect(() => renderJourneyComment({ phase: 'finished', links })).toThrow(TypeError);
  });

  it('keeps the whole comment within 60,000 characters', () => {
    const problem = 'p'.repeat(500);
    const journeys = Array.from({ length: 200 }, (_, i) =>
      makeJourney({ journeyId: `j${i}`, origin: 'custom', status: 'incomplete', problem }),
    );
    const out = finished(makeReport({ journeys }));
    expect(out.length).toBeLessThanOrEqual(60000);
    expect(out).toContain('truncated');
  });
});
