import { describe, expect, it } from 'vitest';
import { parseFlow } from './schema.ts';

const flowWith = (path: string) => ({
  id: 'goto-check',
  title: 'Goto check',
  persona: 'Visitor',
  mode: 'browser',
  preconditions: [],
  surfaces: [],
  steps: [{ kind: 'goto', path }],
});

describe('goto paths', () => {
  it('accepts an ordinary app path', () => {
    expect(() => parseFlow(flowWith('/settings/billing?tab=plans'))).not.toThrow();
  });

  it.each([
    '/\\evil.example',
    '/\\\\evil.example',
    '/\tevil.example',
    '/evil example',
    '/\nevil.example',
  ])('rejects a path that URL parsing can turn into another host: %j', (path) => {
    expect(() => parseFlow(flowWith(path))).toThrow();
  });
});
