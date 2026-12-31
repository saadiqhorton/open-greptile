import { describe, expect, it } from 'vitest';
import type { FlowcheckRun, JourneyResult } from '../flowcheck/types.ts';
import {
  captionsToVtt, chapters, latestRealRun, neighbourFlow, orderJourneys, readSelection, sanitizeSelection, seekSeconds, writeSelection,
} from './flow-viewer-state.ts';

function journey(journeyId: string, status: JourneyResult['status'], extra: Partial<JourneyResult> = {}): JourneyResult {
  return { journeyId, title: journeyId, origin: 'custom', status, steps: [], captions: [], durationMs: 10_000, ...extra };
}

const checkout = journey('checkout', 'failed', {
  steps: [
    { action: 'Open the cart', startMs: 1000, checks: [{ text: 'Cart shows', status: 'passed', atMs: 2500 }, { text: 'Total shows', status: 'blocked' }] },
    { action: 'Pay', startMs: 4000, checks: [] },
    { action: 'See the receipt', checks: [{ text: 'Receipt shows', status: 'not_attempted' }] },
  ],
});

describe('flow list', () => {
  const list = [journey('a', 'passed'), journey('b', 'incomplete'), journey('c', 'failed'), journey('d', 'failed')];

  it('puts failed first, then incomplete, then passed, keeping report order within each', () => {
    expect(orderJourneys(list).map((item) => item.journeyId)).toEqual(['c', 'd', 'b', 'a']);
  });

  it('moves between neighbouring flows and stops at both ends', () => {
    const ordered = orderJourneys(list);
    expect(neighbourFlow(ordered, 'c', 1)).toBe('d');
    expect(neighbourFlow(ordered, 'c', -1)).toBe('c');
    expect(neighbourFlow(ordered, 'a', 1)).toBe('a');
  });
});

describe('latest real run', () => {
  function run(id: string, startedAt: number, trigger: FlowcheckRun['trigger'], status: FlowcheckRun['status'] = 'passed'): FlowcheckRun {
    return {
      id, owner: 'acme', repo: 'shop', number: 7, head: 'abc', status, flowCount: 1, passedCount: 1, failedCount: 0,
      startedAt, trigger,
    };
  }

  it('skips a newer simulation and picks the real run filed under the same pull request', () => {
    const real = run('pr-run', 1000, 'pull_request');
    expect(latestRealRun([real, run('env-sim', 5000, 'simulation', 'failed')])).toBe(real);
  });

  it('picks the newest real run whichever trigger started it', () => {
    const manual = run('manual-run', 3000, 'manual');
    const picked = latestRealRun([run('pr-run', 1000, 'pull_request'), manual, run('comment-run', 2000, 'comment')]);
    expect(picked).toBe(manual);
  });

  it('does not let a finished simulation hide a real run that is still running', () => {
    const running = run('pr-run', 1000, 'pull_request', 'running');
    expect(latestRealRun([run('env-sim', 9000, 'simulation'), running])).toBe(running);
  });

  it('reports no real run when the list is empty or holds only simulations', () => {
    expect(latestRealRun([])).toBeUndefined();
    expect(latestRealRun([run('one', 10, 'simulation'), run('two', 20, 'simulation', 'running')])).toBeUndefined();
  });

  it('leaves the list and its order alone', () => {
    const runs = Object.freeze([run('pr-run', 5000, 'pull_request'), run('env-sim', 9000, 'simulation')]);
    expect(latestRealRun(runs)).toBe(runs[0]);
    expect(runs.map((item) => item.id)).toEqual(['pr-run', 'env-sim']);
  });
});

describe('sanitizeSelection', () => {
  it('drops whatever points at something the report does not have', () => {
    expect(sanitizeSelection({ flow: 'gone', step: 0 }, [checkout])).toEqual({});
    expect(sanitizeSelection({ flow: 'checkout', step: 3, check: 0 }, [checkout])).toEqual({ flow: 'checkout' });
    expect(sanitizeSelection({ flow: 'checkout', step: 1, check: 0 }, [checkout])).toEqual({ flow: 'checkout', step: 1 });
    expect(sanitizeSelection({ flow: 'checkout', check: 0 }, [checkout])).toEqual({ flow: 'checkout' });
    expect(sanitizeSelection({ flow: 'checkout', step: 0, check: 1 }, [checkout])).toEqual({ flow: 'checkout', step: 0, check: 1 });
  });
});

describe('selection in the URL', () => {
  it('counts steps and checks from 1 and keeps other parameters', () => {
    const search = writeSelection('?review=job-1&flow=old&check=9', { flow: 'checkout', step: 0, check: 1 });
    expect(search).toBe('?review=job-1&flow=checkout&step=1&check=2');
    expect(readSelection(search)).toEqual({ flow: 'checkout', step: 0, check: 1 });
    expect(writeSelection(search, {})).toBe('?review=job-1');
  });

  it('ignores positions that are not positive whole numbers, and positions without a flow', () => {
    for (const bad of ['0', '-1', '1.5', 'x', '']) expect(readSelection(`?flow=a&step=${bad}&check=1`)).toEqual({ flow: 'a' });
    expect(readSelection('?step=1')).toEqual({});
    expect(writeSelection('', { step: 1 })).toBe('');
  });
});

describe('seekSeconds', () => {
  it('uses the check time, and the step start when the check has none', () => {
    expect(seekSeconds(checkout, { step: 0, check: 0 })).toBe(2.5);
    expect(seekSeconds(checkout, { step: 0, check: 1 })).toBe(1);
    expect(seekSeconds(checkout, { step: 1 })).toBe(4);
  });

  it('does not seek for a flow alone or a step that was never reached', () => {
    expect(seekSeconds(checkout, {})).toBeUndefined();
    expect(seekSeconds(checkout, { step: 2, check: 0 })).toBeUndefined();
  });
});

describe('captionsToVtt', () => {
  it('orders cues, ends each at the next one and the last at the end of the recording', () => {
    expect(captionsToVtt([{ atMs: 3_600_500, text: 'Second' }, { atMs: 1500, text: 'First' }], 3_700_000)).toBe(
      'WEBVTT\n\n00:00:01.500 --> 01:00:00.500\nFirst\n\n01:00:00.500 --> 01:01:40.000\nSecond\n',
    );
  });

  it('escapes markup and keeps a caption from ending its cue or starting another', () => {
    const vtt = captionsToVtt([{ atMs: 0, text: '<b>a & b</b>\n\n00:00:09.000 --> 00:00:10.000' }], 5000);
    expect(vtt).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:05.000\n&lt;b&gt;a &amp; b&lt;/b&gt; 00:00:09.000 --&gt; 00:00:10.000\n');
  });

  it('joins captions at the same moment, skips blank ones and never ends a cue before it starts', () => {
    const vtt = captionsToVtt([{ atMs: 8000, text: 'One' }, { atMs: 8000, text: 'Two' }, { atMs: 1, text: '  ' }], 5000);
    expect(vtt).toBe('WEBVTT\n\n00:00:08.000 --> 00:00:12.000\nOne\nTwo\n');
  });
});

describe('chapters', () => {
  it('places one chapter per step and gives an unreached step no length', () => {
    expect(chapters(checkout)).toEqual([
      { step: 0, startMs: 1000, offset: 0.1, length: expect.closeTo(0.3) },
      { step: 1, startMs: 4000, offset: 0.4, length: 0.6 },
      { step: 2, offset: 1, length: 0 },
    ]);
  });

  it('stays within the bar when a recording has no length', () => {
    expect(chapters({ ...checkout, durationMs: 0 }).map((chapter) => chapter.offset)).toEqual([0.25, 1, 1]);
  });
});
