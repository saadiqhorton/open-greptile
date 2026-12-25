import { describe, expect, it } from 'vitest';
import { FlowError, flowHash, parseFlow, parseFlowText } from './schema.ts';

const browserFlow = {
  id: 'billing-upgrade',
  title: 'Upgrade the plan',
  persona: 'Workspace owner, Free tier',
  mode: 'browser',
  preconditions: ['Seed creates an owner on the Free tier'],
  surfaces: ['src/billing/**', 'app/settings/billing/page.tsx'],
  steps: [
    { kind: 'goto', path: '/settings/billing' },
    { kind: 'click', role: 'button', name: 'Upgrade' },
    { kind: 'fill', label: 'Seats', value: '5' },
    { kind: 'expect_text', text: 'Plan updated' },
    { kind: 'expect_url', pattern: '/settings/billing$' },
    { kind: 'wait_ms', ms: 250 },
    { kind: 'screenshot', name: 'billing-upgrade-done' },
    { kind: 'caption', text: 'The plan is upgraded' },
  ],
};

const desktopFlow = {
  id: 'open-editor',
  title: 'Open the editor',
  persona: 'Designer',
  mode: 'desktop',
  preconditions: [],
  surfaces: ['src/editor/**'],
  steps: [
    { kind: 'desktop_click', x: 640, y: 360 },
    { kind: 'desktop_type', text: 'hello' },
    { kind: 'desktop_key', keys: 'ctrl+s' },
    { kind: 'wait_ms', ms: 0 },
    { kind: 'screenshot', name: 'editor-saved' },
    { kind: 'caption', text: 'Saved' },
  ],
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function withStep(flow: typeof browserFlow | typeof desktopFlow, step: unknown) {
  return { ...clone(flow), steps: [step] };
}

function expectRejected(input: unknown, message: string) {
  expect(() => parseFlow(input)).toThrow(FlowError);
  expect(() => parseFlow(input)).toThrow(message);
}

describe('parseFlow', () => {
  it('accepts a valid browser flow and defaults nothing else', () => {
    const flow = parseFlow(clone(browserFlow));
    expect(flow.id).toBe('billing-upgrade');
    expect(flow.mode).toBe('browser');
    expect(flow.steps).toHaveLength(8);
  });

  it('accepts a valid desktop flow', () => {
    const flow = parseFlow(clone(desktopFlow));
    expect(flow.mode).toBe('desktop');
    expect(flow.steps[0]).toEqual({ kind: 'desktop_click', x: 640, y: 360 });
  });

  it('defaults mode to browser when omitted', () => {
    const { mode: _mode, ...rest } = clone(browserFlow);
    expect(parseFlow(rest).mode).toBe('browser');
  });

  it('names the field path in the error', () => {
    expectRejected({ ...clone(browserFlow), id: 'Bad_Id' }, 'id:');
    expectRejected({ ...clone(browserFlow), title: '' }, 'title:');
    expectRejected({ ...clone(browserFlow), persona: 'x'.repeat(121) }, 'persona:');
    expectRejected({ ...clone(browserFlow), mode: 'mobile' }, 'mode:');
  });

  it('rejects unknown keys (strict objects)', () => {
    expectRejected({ ...clone(browserFlow), extra: true }, 'extra');
    expectRejected(withStep(browserFlow, { kind: 'wait_ms', ms: 1, extra: 1 }), 'steps.0');
  });

  it('validates preconditions and surfaces', () => {
    expectRejected({ ...clone(browserFlow), preconditions: Array(21).fill('a') }, 'preconditions:');
    expectRejected({ ...clone(browserFlow), preconditions: [''] }, 'preconditions.0');
    expectRejected({ ...clone(browserFlow), surfaces: Array(51).fill('a') }, 'surfaces:');
    expectRejected({ ...clone(browserFlow), surfaces: ['/etc/passwd'] }, 'must not start with "/"');
    expectRejected({ ...clone(browserFlow), surfaces: ['src/../secrets'] }, 'must not contain a ".." segment');
    expect(parseFlow({ ...clone(browserFlow), surfaces: ['src/..hidden/**'] }).surfaces).toEqual(['src/..hidden/**']);
  });

  it('requires 1 to 60 steps', () => {
    expectRejected({ ...clone(browserFlow), steps: [] }, 'steps:');
    const tooMany = Array.from({ length: 61 }, () => ({ kind: 'caption', text: 'x' }));
    expectRejected({ ...clone(browserFlow), steps: tooMany }, 'steps:');
  });

  it('rejects an unknown step kind', () => {
    expectRejected(withStep(browserFlow, { kind: 'eval', code: '1' }), 'steps.0.kind');
  });

  describe('goto', () => {
    it('requires a path starting with "/" without a scheme', () => {
      expectRejected(withStep(browserFlow, { kind: 'goto', path: 'settings' }), 'steps.0.path');
      expectRejected(withStep(browserFlow, { kind: 'goto', path: 'https://evil.test/' }), 'steps.0.path');
      expectRejected(withStep(browserFlow, { kind: 'goto', path: '//evil.test/' }), 'steps.0.path');
      expectRejected(withStep(browserFlow, { kind: 'goto', path: `/${'a'.repeat(500)}` }), 'steps.0.path');
    });
  });

  describe('click', () => {
    it('requires at least one locator', () => {
      expectRejected(withStep(browserFlow, { kind: 'click' }), 'steps.0');
      expectRejected(withStep(browserFlow, { kind: 'click', name: 'x'.repeat(301) }), 'steps.0.name');
    });
  });

  describe('fill', () => {
    it('requires label or selector and caps value length', () => {
      expectRejected(withStep(browserFlow, { kind: 'fill', value: 'a' }), 'steps.0');
      expectRejected(withStep(browserFlow, { kind: 'fill', label: 'Seats', value: 'a'.repeat(2001) }), 'steps.0.value');
    });
  });

  describe('expect_text and expect_url', () => {
    it('bounds text and checks the URL pattern compiles', () => {
      expectRejected(withStep(browserFlow, { kind: 'expect_text', text: '' }), 'steps.0.text');
      expectRejected(withStep(browserFlow, { kind: 'expect_text', text: 'x'.repeat(501) }), 'steps.0.text');
      expectRejected(withStep(browserFlow, { kind: 'expect_url', pattern: '(' }), 'steps.0.pattern');
      expectRejected(withStep(browserFlow, { kind: 'expect_url', pattern: '' }), 'steps.0.pattern');
    });
  });

  describe('wait_ms', () => {
    it('accepts integers 0 to 10000 only', () => {
      expect(parseFlow(withStep(browserFlow, { kind: 'wait_ms', ms: 10000 })).steps[0]).toEqual({ kind: 'wait_ms', ms: 10000 });
      expectRejected(withStep(browserFlow, { kind: 'wait_ms', ms: 10001 }), 'steps.0.ms');
      expectRejected(withStep(browserFlow, { kind: 'wait_ms', ms: -1 }), 'steps.0.ms');
      expectRejected(withStep(browserFlow, { kind: 'wait_ms', ms: 1.5 }), 'steps.0.ms');
    });
  });

  describe('screenshot', () => {
    it('requires a slug name', () => {
      expectRejected(withStep(browserFlow, { kind: 'screenshot', name: 'Billing Page' }), 'steps.0.name');
      expectRejected(withStep(browserFlow, { kind: 'screenshot', name: '_hidden' }), 'steps.0.name');
      expectRejected(withStep(browserFlow, { kind: 'screenshot', name: 'a'.repeat(65) }), 'steps.0.name');
    });
  });

  describe('caption', () => {
    it('bounds text to 1 to 300 characters', () => {
      expectRejected(withStep(browserFlow, { kind: 'caption', text: '' }), 'steps.0.text');
      expectRejected(withStep(browserFlow, { kind: 'caption', text: 'x'.repeat(301) }), 'steps.0.text');
    });
  });

  describe('desktop steps', () => {
    it('checks coordinate bounds', () => {
      expectRejected(withStep(desktopFlow, { kind: 'desktop_click', x: 7681, y: 0 }), 'steps.0.x');
      expectRejected(withStep(desktopFlow, { kind: 'desktop_click', x: 0, y: 4321 }), 'steps.0.y');
      expectRejected(withStep(desktopFlow, { kind: 'desktop_click', x: 1.5, y: 0 }), 'steps.0.x');
    });

    it('rejects NUL in typed text and bad key names', () => {
      expectRejected(withStep(desktopFlow, { kind: 'desktop_type', text: 'a\u0000b' }), 'steps.0.text');
      expectRejected(withStep(desktopFlow, { kind: 'desktop_type', text: '' }), 'steps.0.text');
      expectRejected(withStep(desktopFlow, { kind: 'desktop_key', keys: 'ctrl+$' }), 'steps.0.keys');
      expectRejected(withStep(desktopFlow, { kind: 'desktop_key', keys: '' }), 'steps.0.keys');
    });
  });

  describe('mode rules', () => {
    it('rejects desktop-only steps in a browser flow', () => {
      expectRejected(withStep(browserFlow, { kind: 'desktop_key', keys: 'Enter' }), 'desktop step in browser flow');
    });

    it('rejects browser-only steps in a desktop flow', () => {
      expectRejected(withStep(desktopFlow, { kind: 'goto', path: '/' }), 'browser step in desktop flow');
    });

    it('allows caption, wait_ms and screenshot in both modes', () => {
      const shared = [
        { kind: 'caption', text: 'Start' },
        { kind: 'wait_ms', ms: 10 },
        { kind: 'screenshot', name: 'start' },
      ];
      expect(parseFlow({ ...clone(browserFlow), steps: shared }).steps).toHaveLength(3);
      expect(parseFlow({ ...clone(desktopFlow), steps: shared }).steps).toHaveLength(3);
    });
  });
});

describe('parseFlowText', () => {
  it('parses JSON text into a flow', () => {
    expect(parseFlowText(JSON.stringify(desktopFlow)).mode).toBe('desktop');
  });

  it('throws FlowError for invalid JSON', () => {
    expect(() => parseFlowText('{ not json')).toThrow(FlowError);
    expect(() => parseFlowText('{ not json')).toThrow('invalid JSON');
  });

  it('validates the parsed value', () => {
    expect(() => parseFlowText('{"id":"x"}')).toThrow(FlowError);
  });
});

describe('flowHash', () => {
  it('is a lowercase hex sha256', () => {
    expect(flowHash(parseFlow(clone(browserFlow)))).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is the same regardless of key order', () => {
    const forward = parseFlow(clone(browserFlow));
    const reversedKeys = (value: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(value).reverse());
    const reversed = parseFlow({
      ...reversedKeys(clone(browserFlow)),
      steps: clone(browserFlow.steps).map(reversedKeys),
    });
    const nestedReversed = parseFlowText(
      '{"steps":[{"text":"Plan updated","kind":"expect_text"}],"surfaces":[],"preconditions":[],"mode":"browser","persona":"p","title":"t","id":"a1"}',
    );
    expect(flowHash(reversed)).toBe(flowHash(forward));
    expect(flowHash(nestedReversed)).toBe(
      flowHash(parseFlow({ id: 'a1', title: 't', persona: 'p', mode: 'browser', preconditions: [], surfaces: [], steps: [{ kind: 'expect_text', text: 'Plan updated' }] })),
    );
  });

  it('changes when a step changes', () => {
    const original = parseFlow(clone(browserFlow));
    const edited = parseFlow({
      ...clone(browserFlow),
      steps: browserFlow.steps.map((step, i) => (i === 2 ? { kind: 'fill', label: 'Seats', value: '6' } : step)),
    });
    expect(flowHash(edited)).not.toBe(flowHash(original));
  });

  it('keeps step order significant', () => {
    const original = parseFlow(clone(browserFlow));
    const swapped = parseFlow({ ...clone(browserFlow), steps: [...browserFlow.steps].reverse() });
    expect(flowHash(swapped)).not.toBe(flowHash(original));
  });
});
