import { describe, expect, it } from 'vitest';
import type { BlastRadius, Flow, FlowStep } from '../types.ts';
import { matchFlows } from './match.ts';

const emptyBlast: BlastRadius = {
  changedFiles: [],
  affectedFiles: [],
  affectedRoutes: [],
  changedSymbols: [],
};

function makeFlow(id: string, surfaces: string[] = [], steps: FlowStep[] = []): Flow {
  return {
    id,
    title: `Flow ${id}`,
    persona: 'Admin',
    mode: 'browser',
    preconditions: [],
    surfaces,
    steps: steps.length > 0 ? steps : [{ kind: 'screenshot', name: 'start' }],
  };
}

function blast(partial: Partial<BlastRadius>): BlastRadius {
  return { ...emptyBlast, ...partial };
}

/** True when a single surface glob matches a single affected path. */
function globMatches(glob: string, path: string): boolean {
  const flow = makeFlow('probe', [glob]);
  return matchFlows([flow], blast({ affectedFiles: [path] })).length === 1;
}

describe('glob semantics', () => {
  it('** matches any characters, including "/"', () => {
    expect(globMatches('src/billing/**', 'src/billing/plan.tsx')).toBe(true);
    expect(globMatches('src/billing/**', 'src/billing/plan/card/input.tsx')).toBe(true);
    expect(globMatches('src/billing/**', 'src/other/plan.tsx')).toBe(false);
  });

  it('* matches any characters except "/"', () => {
    expect(globMatches('src/*.ts', 'src/a.ts')).toBe(true);
    expect(globMatches('src/*.ts', 'src/x/a.ts')).toBe(false);
    expect(globMatches('src/*', 'src/')).toBe(true);
  });

  it('? matches exactly one character except "/"', () => {
    expect(globMatches('a?c', 'abc')).toBe(true);
    expect(globMatches('a?c', 'ac')).toBe(false);
    expect(globMatches('a?c', 'abbc')).toBe(false);
    expect(globMatches('a?c', 'a/c')).toBe(false);
  });

  it('escapes "." so it only matches a literal dot', () => {
    expect(globMatches('a.ts', 'a.ts')).toBe(true);
    expect(globMatches('a.ts', 'abts')).toBe(false);
  });

  it('escapes "+" so it only matches a literal plus', () => {
    expect(globMatches('c++.md', 'c++.md')).toBe(true);
    expect(globMatches('c++.md', 'cc.md')).toBe(false);
    expect(globMatches('a+b', 'a+b')).toBe(true);
    expect(globMatches('a+b', 'aab')).toBe(false);
  });

  it('anchors the whole path', () => {
    expect(globMatches('src/a.ts', 'src/a.ts')).toBe(true);
    expect(globMatches('src/a.ts', 'x/src/a.ts')).toBe(false);
    expect(globMatches('src/a.ts', 'src/a.tsx')).toBe(false);
  });
});

describe('scoring', () => {
  it('scores +3 for a surface glob matched in affected files, with the first matching path', () => {
    const flow = makeFlow('billing', ['src/billing/**']);
    const [match] = matchFlows(
      [flow],
      blast({ affectedFiles: ['src/billing/plan.tsx', 'src/billing/card.tsx'] }),
    );
    expect(match.score).toBe(3);
    expect(match.reasons).toEqual(['surface src/billing/** matched src/billing/plan.tsx']);
  });

  it('adds +2 once when a changed file is in a surface', () => {
    const flow = makeFlow('billing', ['src/billing/**']);
    const [match] = matchFlows(
      [flow],
      blast({
        changedFiles: ['src/billing/a.tsx', 'src/billing/b.tsx'],
        affectedFiles: ['src/billing/a.tsx', 'src/billing/b.tsx'],
      }),
    );
    expect(match.score).toBe(5);
    expect(match.reasons).toEqual([
      'surface src/billing/** matched src/billing/a.tsx',
      'changed src/billing/a.tsx is in surface src/billing/**',
    ]);
  });

  it('adds +2 once when a goto step matches an affected route', () => {
    const flow = makeFlow('settings', [], [
      { kind: 'goto', path: '/settings' },
      { kind: 'goto', path: '/settings/billing' },
    ]);
    const [match] = matchFlows([flow], blast({ affectedRoutes: ['/settings/billing'] }));
    expect(match.score).toBe(2);
    expect(match.reasons).toEqual(['route /settings/billing is affected']);
  });

  it('sums every surface, changed and route contribution', () => {
    const flow = makeFlow(
      'billing-settings',
      ['src/billing/**', 'src/settings/**'],
      [{ kind: 'goto', path: '/settings' }],
    );
    const [match] = matchFlows(
      [flow],
      blast({
        changedFiles: ['src/billing/plan.tsx'],
        affectedFiles: ['src/billing/plan.tsx', 'src/settings/page.tsx'],
        affectedRoutes: ['/settings/billing'],
      }),
    );
    expect(match.score).toBe(3 + 3 + 2 + 2);
    expect(match.reasons).toEqual([
      'surface src/billing/** matched src/billing/plan.tsx',
      'surface src/settings/** matched src/settings/page.tsx',
      'changed src/billing/plan.tsx is in surface src/billing/**',
      'route /settings/billing is affected',
    ]);
  });

  it('caps reasons at 5 but keeps the full score', () => {
    const surfaces = ['src/f1/**', 'src/f2/**', 'src/f3/**', 'src/f4/**', 'src/f5/**', 'src/f6/**', 'src/f7/**'];
    const affectedFiles = surfaces.map((s) => s.replace('/**', '/x.tsx'));
    const [match] = matchFlows([makeFlow('many', surfaces)], blast({ affectedFiles }));
    expect(match.score).toBe(21);
    expect(match.reasons).toHaveLength(5);
    expect(match.reasons[0]).toBe('surface src/f1/** matched src/f1/x.tsx');
    expect(match.reasons[4]).toBe('surface src/f5/** matched src/f5/x.tsx');
  });

  it('deduplicates identical reasons while keeping the score sum', () => {
    const [match] = matchFlows(
      [makeFlow('dupe', ['src/**', 'src/**'])],
      blast({ affectedFiles: ['src/a.tsx'] }),
    );
    expect(match.score).toBe(6);
    expect(match.reasons).toEqual(['surface src/** matched src/a.tsx']);
  });

  it('returns the flow object unchanged in the match', () => {
    const flow = makeFlow('same', ['src/**']);
    const [match] = matchFlows([flow], blast({ affectedFiles: ['src/a.tsx'] }));
    expect(match.flow).toBe(flow);
  });
});

describe('route matching', () => {
  const settingsFlow = makeFlow('settings', [], [{ kind: 'goto', path: '/settings' }]);

  it('matches a goto path that is a prefix of an affected route ending at "/"', () => {
    const matches = matchFlows([settingsFlow], blast({ affectedRoutes: ['/settings/billing'] }));
    expect(matches).toHaveLength(1);
    expect(matches[0].reasons).toEqual(['route /settings/billing is affected']);
  });

  it('matches an exact route equal to the goto path', () => {
    const matches = matchFlows([settingsFlow], blast({ affectedRoutes: ['/settings'] }));
    expect(matches).toHaveLength(1);
  });

  it('does not match a goto path that is only a string prefix of the route', () => {
    expect(matchFlows([settingsFlow], blast({ affectedRoutes: ['/settingsx'] }))).toEqual([]);
  });

  it('does not match when the goto path is a partial segment of the route', () => {
    const setFlow = makeFlow('set', [], [{ kind: 'goto', path: '/set' }]);
    expect(matchFlows([setFlow], blast({ affectedRoutes: ['/settings'] }))).toEqual([]);
  });

  it('does not match a route that is a longer path than the goto path', () => {
    const flow = makeFlow('billing', [], [{ kind: 'goto', path: '/settings/billing' }]);
    expect(matchFlows([flow], blast({ affectedRoutes: ['/settings'] }))).toEqual([]);
  });
});

describe('ordering and filtering', () => {
  it('sorts by score descending, then by flow id ascending', () => {
    const low = makeFlow('a-low', ['src/a/**']);
    const tieB = makeFlow('b-tie', ['src/b/**'], []);
    const tieA = makeFlow('a-tie', ['src/c/**'], []);
    const high = makeFlow('z-high', ['src/d/**', 'src/e/**']);
    const matches = matchFlows(
      [tieB, low, high, tieA],
      blast({
        changedFiles: ['src/d/x.tsx'],
        affectedFiles: ['src/a/x.tsx', 'src/b/x.tsx', 'src/c/x.tsx', 'src/d/x.tsx', 'src/e/x.tsx'],
      }),
    );
    expect(matches.map((m) => [m.flow.id, m.score])).toEqual([
      ['z-high', 3 + 3 + 2],
      ['a-low', 3],
      ['a-tie', 3],
      ['b-tie', 3],
    ]);
  });

  it('breaks ties by flow id even when a tied flow comes first in input', () => {
    const first = makeFlow('mm', ['src/**']);
    const second = makeFlow('aa', ['src/**']);
    const matches = matchFlows([first, second], blast({ affectedFiles: ['src/a.tsx'] }));
    expect(matches.map((m) => m.flow.id)).toEqual(['aa', 'mm']);
  });

  it('drops flows with no match', () => {
    const hit = makeFlow('hit', ['src/billing/**']);
    const miss = makeFlow('miss', ['docs/**'], [{ kind: 'goto', path: '/unrelated' }]);
    const matches = matchFlows(
      [hit, miss],
      blast({ affectedFiles: ['src/billing/plan.tsx'], affectedRoutes: ['/settings'] }),
    );
    expect(matches.map((m) => m.flow.id)).toEqual(['hit']);
  });
});

describe('empty inputs', () => {
  it('returns [] when there are no flows', () => {
    expect(matchFlows([], blast({ affectedFiles: ['src/a.tsx'] }))).toEqual([]);
  });

  it('returns [] when the blast radius is empty', () => {
    expect(matchFlows([makeFlow('f', ['src/**'])], emptyBlast)).toEqual([]);
  });

  it('returns [] when both inputs are empty', () => {
    expect(matchFlows([], emptyBlast)).toEqual([]);
  });
});
