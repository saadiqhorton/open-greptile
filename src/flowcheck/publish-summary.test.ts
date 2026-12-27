import { describe, expect, it } from 'vitest';
import {
  FLOWCHECK_COMMENT_MARKER, flowcheckOwnershipMarker, readFlowcheckOwnership, reasonWords,
  renderFlowcheckComment,
} from './publish-summary.ts';
import type { Artifact, FlowResult, FlowcheckRun } from './types.ts';

function makeRun(overrides: Partial<FlowcheckRun> = {}): FlowcheckRun {
  return {
    id: 'run-1',
    owner: 'acme',
    repo: 'app',
    number: 7,
    head: 'abc123',
    status: 'passed',
    flowCount: 2,
    passedCount: 2,
    failedCount: 0,
    startedAt: 0,
    trigger: 'pull_request',
    ...overrides,
  };
}

function makeFlow(overrides: Partial<FlowResult> & { flowId: string }): FlowResult {
  return {
    title: overrides.flowId,
    status: 'passed',
    attempts: [{ attempt: 1, status: 'passed', artifacts: [] }],
    durationMs: 1000,
    ...overrides,
  };
}

const screenshot = (name: string): Artifact => ({ name, bytes: 100, contentType: 'image/png' });

describe('renderFlowcheckComment', () => {
  it('renders a passed run with a flow table and evidence', () => {
    const run = makeRun({
      results: {
        setup: { status: 'passed' },
        flows: [
          makeFlow({ flowId: 'login', title: 'Log in' }),
          makeFlow({
            flowId: 'billing',
            title: 'Upgrade plan',
            attempts: [
              { attempt: 1, status: 'passed', artifacts: [] },
              { attempt: 2, status: 'passed', artifacts: [] },
            ],
          }),
        ],
      },
    });

    const out = renderFlowcheckComment({
      run,
      artifacts: {
        login: [screenshot('login-1-screen.png')],
        billing: [screenshot('billing-1-screen.png'), screenshot('billing-1-video.webm')],
      },
    });

    expect(out).toContain('## Flowcheck');
    expect(out).toContain('All 2 flows passed.');
    expect(out).toContain('| Flow | Result | Attempts | Evidence |');
    expect(out).toContain('| Log in | Passed | 1 | login-1-screen.png |');
    expect(out).toContain('| Upgrade plan | Passed | 2 | billing-1-screen.png, billing-1-video.webm |');
    expect(out).not.toContain('dashboard');
  });

  it('escapes table cell text in a failed run', () => {
    const run = makeRun({
      status: 'failed',
      failedCount: 1,
      passedCount: 0,
      flowCount: 1,
      results: {
        setup: { status: 'passed' },
        flows: [
          makeFlow({
            flowId: 'tricky',
            title: 'a|b <b>x</b> `code` [link]\nsecond line',
            status: 'failed',
            attempts: [{ attempt: 1, status: 'failed', failedStep: 2, message: 'boom', artifacts: [] }],
          }),
        ],
      },
    });

    const out = renderFlowcheckComment({
      run,
      artifacts: { tricky: [screenshot('tricky-1-screen.png')] },
      dashboardUrl: 'https://flowcheck.example.com/runs/1',
    });

    expect(out).toContain('1 of 1 flows failed.');
    expect(out).toContain(
      '| a\\|b &lt;b&gt;x&lt;/b&gt; \\`code\\` \\[link\\] second line | Failed | 1 | tricky-1-screen.png |',
    );
    expect(out).not.toContain('<b>');
    expect(out).toContain('[Open this run in the Flowcheck dashboard](https://flowcheck.example.com/runs/1)');
  });

  it('explains a skipped run with its reason', () => {
    const out = renderFlowcheckComment({
      run: makeRun({ status: 'skipped', reason: 'no_flows', flowCount: 0, passedCount: 0 }),
      artifacts: {},
    });

    expect(out).toContain('Flowcheck skipped this pull request: no flows matched this change.');
    expect(out).not.toContain('| Flow |');
  });

  it('maps an error reason to words and falls back for unknown reasons', () => {
    const timeout = renderFlowcheckComment({
      run: makeRun({ status: 'error', reason: 'timeout' }),
      artifacts: {},
    });
    const unknown = renderFlowcheckComment({
      run: makeRun({ status: 'error', reason: 'something_new' }),
      artifacts: {},
    });

    expect(timeout).toContain('Flowcheck could not run: the run timed out.');
    expect(unknown).toContain('Flowcheck could not run: this build does not recognise the reason it recorded.');
    expect(unknown).not.toContain('internal error');
  });

  it('names a deliberate skip reason instead of calling it a failure', () => {
    const cases: Array<[string, string]> = [
      ['author_opted_out', 'the pull request author turned Flowcheck off'],
      ['event_not_selected', 'this pull request event does not start Flowcheck'],
      ['no_rule_matched', 'no Flowcheck rule matched this change'],
      ['nothing_to_test', 'no changed behavior matched a journey'],
      ['awaiting_approval', 'the journeys it would run are waiting for approval'],
      ['no_environment', 'no Flowcheck environment is configured for this repository'],
      ['incomplete', 'the run did not finish every journey'],
    ];
    for (const [reason, words] of cases) {
      const skipped = renderFlowcheckComment({
        run: makeRun({ status: 'skipped', reason, flowCount: 0, passedCount: 0 }),
        artifacts: {},
      });
      expect(reasonWords(reason)).toBe(words);
      expect(skipped).toContain(words);
      expect(skipped).not.toContain('internal error');
    }
  });

  it('reports a resolution failure with its own reason, not a generic one', () => {
    const out = renderFlowcheckComment({
      run: makeRun({ status: 'error', reason: 'pull_resolution_failed' }),
      artifacts: {},
    });
    expect(out).toContain('the pull request could not be resolved');
    expect(out).not.toContain('internal error');
  });

  it('reports a running run', () => {
    const out = renderFlowcheckComment({ run: makeRun({ status: 'running' }), artifacts: {} });
    expect(out).toContain('Flowcheck is running.');
  });

  it('puts the marker on the first line', () => {
    const out = renderFlowcheckComment({ run: makeRun(), artifacts: {} });
    expect(out.split('\n')[0]).toBe(FLOWCHECK_COMMENT_MARKER);
    expect(FLOWCHECK_COMMENT_MARKER).toBe('<!-- open-greptile:flowcheck -->');
  });

  it('states which run the body belongs to without stating it as prose', () => {
    const ownership = { id: 'run-9', startedAt: 1_700_000_000_000 };
    const out = renderFlowcheckComment({
      run: makeRun({ id: ownership.id, startedAt: ownership.startedAt }),
      artifacts: {},
      ownership,
    });
    expect(out.split('\n')[0]).toBe(FLOWCHECK_COMMENT_MARKER);
    expect(out.split('\n')[1]).toBe(flowcheckOwnershipMarker(ownership));
    expect(readFlowcheckOwnership(out)).toEqual(ownership);
    // The line is hidden by GitHub, so it never appears as visible comment text.
    expect(out).toContain('<!-- open-greptile:flowcheck-run:1700000000000-run-9 -->');
  });

  it('reads no owner from a body without an ownership line', () => {
    expect(readFlowcheckOwnership('## Flowcheck\n\nAll 2 flows passed.')).toBeUndefined();
    expect(readFlowcheckOwnership(renderFlowcheckComment({ run: makeRun(), artifacts: {} }))).toBeUndefined();
  });

  it('caps each cell at 200 characters', () => {
    const longTitle = 'x'.repeat(500);
    const out = renderFlowcheckComment({
      run: makeRun({
        results: { setup: { status: 'passed' }, flows: [makeFlow({ flowId: 'long', title: longTitle })] },
      }),
      artifacts: {},
    });

    const row = out.split('\n').find((line) => line.startsWith('| x'));
    const titleCell = row?.split(' | ')[0]?.slice(2);
    expect(titleCell?.length).toBe(200);
    expect(titleCell?.endsWith('…')).toBe(true);
  });

  it('truncates a very long comment and says so', () => {
    const flows = Array.from({ length: 1000 }, (_, i) =>
      makeFlow({ flowId: `flow-${i}`, title: `Flow ${i} ${'t'.repeat(150)}` }),
    );
    const out = renderFlowcheckComment({
      run: makeRun({ flowCount: flows.length, results: { setup: { status: 'passed' }, flows } }),
      artifacts: {},
    });

    expect(out.length).toBeLessThanOrEqual(60000);
    expect(out.length).toBeGreaterThan(59000);
    expect(out.endsWith('_Flowcheck output was truncated to fit the comment size limit._')).toBe(true);
    expect(out.split('\n')[0]).toBe(FLOWCHECK_COMMENT_MARKER);
  });

  it('preserves encoded repository and flow identifiers in the published dashboard destination', () => {
    const destination = new URL('https://flowcheck.example.test/');
    destination.search = new URLSearchParams({
      page: 'flowcheck', tab: 'flows', repo: 'acme/app', flow: 'Save (profile) 50%',
    }).toString();
    const out = renderFlowcheckComment({ run: makeRun(), artifacts: {}, dashboardUrl: destination.toString() });
    const target = out.match(/\[Open this run in the Flowcheck dashboard\]\(([^)]+)\)/)?.[1];
    expect(target).toBeDefined();
    const restored = new URL(target!);
    expect(restored.searchParams.get('repo')).toBe('acme/app');
    expect(restored.searchParams.get('flow')).toBe('Save (profile) 50%');
  });

  it('never emits a raw "<script" tag', () => {
    const out = renderFlowcheckComment({
      run: makeRun({
        results: {
          setup: { status: 'passed' },
          flows: [makeFlow({ flowId: 'xss', title: '<script>alert(1)</script>' })],
        },
      }),
      artifacts: { xss: [screenshot('<script>.png')] },
      dashboardUrl: 'https://flowcheck.example.com/<script>',
    });

    expect(out).not.toContain('<script');
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('does not let a flow title or evidence name mention an account', () => {
    const out = renderFlowcheckComment({
      run: makeRun({
        results: {
          setup: { status: 'passed' },
          flows: [makeFlow({ flowId: 'mention', title: 'Pay @octocat back' })],
        },
      }),
      artifacts: { mention: [screenshot('mention-1-@team.png')] },
    });

    expect(out).not.toContain('@octocat');
    expect(out).not.toContain('@team');
    // The text still reads the same to a person; only the mention is broken.
    expect(out).toContain('Pay @\u200boctocat back');
    expect(out).toContain('mention-1-@\u200bteam.png');
  });

  it('links each scripted flow row to that flow on the review Flowcheck tab with encoded ids', () => {
    const flowId = 'save (profile) 50%';
    const out = renderFlowcheckComment({
      run: makeRun({
        results: {
          setup: { status: 'passed' },
          flows: [makeFlow({ flowId, title: 'Save profile' })],
        },
      }),
      artifacts: {},
      reviewUrl: 'https://flowcheck.example.com/?review=pr-42&tab=flowcheck',
    });

    const row = out.split('\n').find((line) => line.startsWith('| Save profile'));
    expect(row).toBeDefined();
    const href = row!.match(/\[▶\]\(([^)]+)\)/)?.[1];
    expect(href).toBeDefined();
    // Parentheses and percent signs in the id must not end the link or break its query.
    expect(href).not.toContain(' ');
    const url = new URL(href!);
    expect(url.origin).toBe('https://flowcheck.example.com');
    expect(url.searchParams.get('review')).toBe('pr-42');
    expect(url.searchParams.get('tab')).toBe('flowcheck');
    expect(url.searchParams.get('flow')).toBe(flowId);
    expect(row).toContain('| Passed | 1 |');
  });

  it('omits the flow links when the run has no review URL', () => {
    const out = renderFlowcheckComment({
      run: makeRun({
        results: {
          setup: { status: 'passed' },
          flows: [makeFlow({ flowId: 'login', title: 'Log in' })],
        },
      }),
      artifacts: {},
    });

    expect(out).toContain('| Log in | Passed | 1 | none |');
    expect(out).not.toContain('▶');
  });
});
