import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileGraph, FileInput, GraphEdge, ImportRef } from '../types.ts';
import { buildGraph } from './build.ts';

// The extractor is replaced with a lookup table so these tests cover graph
// building only. Paths missing from the table behave like files the extractor
// cannot parse (it returns undefined).
const extracted = vi.hoisted(() => new Map<string, FileGraph>());
vi.mock('./extract.ts', () => ({
  extractFileGraph: async (path: string) => extracted.get(path),
}));

function imp(from: string, names: string[] = [], line = 1): ImportRef {
  return { from, names, line };
}

function graph(path: string, parts: Partial<Omit<FileGraph, 'path'>> = {}): FileGraph {
  return {
    path,
    imports: [],
    exports: [],
    symbols: [],
    calls: [],
    renders: [],
    routes: [],
    ...parts,
  };
}

function inputs(paths: string[]): FileInput[] {
  return paths.map((path) => ({ path, text: '' }));
}

function setFixtures(graphs: FileGraph[]): void {
  extracted.clear();
  for (const g of graphs) extracted.set(g.path, g);
}

function edgesFrom(edges: GraphEdge[], from: string): GraphEdge[] {
  return edges.filter((edge) => edge.from === from);
}

const PAGE = 'app/page.tsx';
const PLAN = 'app/components/PlanSelector.tsx';
const BADGE = 'app/components/Badge.tsx';
const LIB_INDEX = 'lib/index.ts';
const FORMAT = 'lib/format.ts';
const HELPERS = 'lib/helpers.ts';
const ENTRY = 'src/legacy/entry.ts';
const UTIL = 'src/legacy/util.ts';
const WIDGET = 'src/legacy/Widget.tsx';

// Fixture order matters for the maxFiles test.
const FIXTURE_PATHS = [PAGE, PLAN, BADGE, LIB_INDEX, FORMAT, HELPERS, ENTRY, UTIL, WIDGET];

function fixtureGraphs(): FileGraph[] {
  return [
    graph(PAGE, {
      imports: [
        imp('./components/PlanSelector', ['PlanSelector'], 1),
        imp('./components/PlanSelector', ['PlanSelector'], 2),
        imp('./components/Badge', ['default'], 3),
        imp('../lib', ['formatPrice'], 4),
        imp('react', ['useState'], 5),
      ],
      exports: ['default'],
      renders: ['PlanSelector', 'Badge'],
      calls: ['formatPrice'],
    }),
    graph(PLAN, { imports: [imp('react', ['useState'])], exports: ['PlanSelector'] }),
    graph(BADGE, { exports: ['default'] }),
    graph(LIB_INDEX, { imports: [imp('./format', ['formatPrice']), imp('./helpers', ['round'])] }),
    graph(FORMAT, {
      imports: [imp('./helpers', ['round'])],
      exports: ['formatPrice'],
      calls: ['round'],
    }),
    // Calls its own export: a self edge, which must be dropped.
    graph(HELPERS, { exports: ['round'], calls: ['round'] }),
    graph(ENTRY, {
      imports: [imp('./util.js', ['util']), imp('./Widget.js', ['default'])],
    }),
    graph(UTIL, { exports: ['util'] }),
    graph(WIDGET, { exports: ['default'] }),
  ];
}

beforeEach(() => {
  setFixtures([]);
});

describe('buildGraph', () => {
  it('builds the fixture graph with every resolution rule, render and call edges, and no self or bare edges', async () => {
    setFixtures(fixtureGraphs());
    const graphResult = await buildGraph(inputs(FIXTURE_PATHS));

    expect([...graphResult.files.keys()]).toEqual(FIXTURE_PATHS);
    expect(graphResult.edges).toEqual<GraphEdge[]>([
      { from: PAGE, to: BADGE, kind: 'import' },
      { from: PAGE, to: BADGE, kind: 'render' },
      { from: PAGE, to: PLAN, kind: 'import' },
      { from: PAGE, to: PLAN, kind: 'render' },
      { from: PAGE, to: FORMAT, kind: 'call' },
      { from: PAGE, to: LIB_INDEX, kind: 'import' },
      { from: FORMAT, to: HELPERS, kind: 'call' },
      { from: FORMAT, to: HELPERS, kind: 'import' },
      { from: LIB_INDEX, to: FORMAT, kind: 'import' },
      { from: LIB_INDEX, to: HELPERS, kind: 'import' },
      { from: ENTRY, to: WIDGET, kind: 'import' },
      { from: ENTRY, to: UTIL, kind: 'import' },
    ]);
  });

  it('resolves a relative import by appending an extension', async () => {
    setFixtures(fixtureGraphs());
    const result = await buildGraph(inputs(FIXTURE_PATHS));
    expect(edgesFrom(result.edges, PAGE)).toContainEqual({ from: PAGE, to: PLAN, kind: 'import' });
  });

  it('resolves a parent-directory import to a parent-relative file', async () => {
    setFixtures(fixtureGraphs());
    const result = await buildGraph(inputs(FIXTURE_PATHS));
    expect(edgesFrom(result.edges, FORMAT)).toContainEqual({ from: FORMAT, to: HELPERS, kind: 'import' });
  });

  it('resolves a directory import to its index file', async () => {
    setFixtures(fixtureGraphs());
    const result = await buildGraph(inputs(FIXTURE_PATHS));
    expect(edgesFrom(result.edges, PAGE)).toContainEqual({ from: PAGE, to: LIB_INDEX, kind: 'import' });
  });

  it('maps an ESM ".js" specifier to the ".ts" and ".tsx" source files', async () => {
    setFixtures(fixtureGraphs());
    const result = await buildGraph(inputs(FIXTURE_PATHS));
    expect(edgesFrom(result.edges, ENTRY)).toEqual([
      { from: ENTRY, to: WIDGET, kind: 'import' },
      { from: ENTRY, to: UTIL, kind: 'import' },
    ]);
  });

  it('adds no edge for bare specifiers such as "react" or "@scope/pkg"', async () => {
    setFixtures([
      graph('app/a.ts', { imports: [imp('react'), imp('@scope/pkg'), imp('node:path')] }),
      graph('react.ts', { exports: ['default'] }),
    ]);
    const result = await buildGraph(inputs(['app/a.ts', 'react.ts']));
    expect(result.edges).toEqual([]);
  });

  it('adds a render edge to the file that exports the component, and a call edge to the file that exports the function', async () => {
    setFixtures(fixtureGraphs());
    const result = await buildGraph(inputs(FIXTURE_PATHS));
    const fromPage = edgesFrom(result.edges, PAGE);
    expect(fromPage).toContainEqual({ from: PAGE, to: PLAN, kind: 'render' });
    expect(fromPage).toContainEqual({ from: PAGE, to: FORMAT, kind: 'call' });
  });

  it('matches a default export to a render by the file name', async () => {
    setFixtures(fixtureGraphs());
    const result = await buildGraph(inputs(FIXTURE_PATHS));
    expect(edgesFrom(result.edges, PAGE)).toContainEqual({ from: PAGE, to: BADGE, kind: 'render' });
  });

  it('deduplicates edges with the same from, to and kind', async () => {
    setFixtures(fixtureGraphs());
    const result = await buildGraph(inputs(FIXTURE_PATHS));
    const keys = result.edges.map((edge) => `${edge.kind}|${edge.from}|${edge.to}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(edgesFrom(result.edges, PAGE).filter((edge) => edge.to === PLAN && edge.kind === 'import')).toHaveLength(1);
  });

  it('produces the same sorted edges whatever the input order', async () => {
    setFixtures(fixtureGraphs());
    const forward = await buildGraph(inputs(FIXTURE_PATHS));
    const reversed = await buildGraph(inputs([...FIXTURE_PATHS].reverse()));
    expect(reversed.edges).toEqual(forward.edges);

    const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    const sorted = [...forward.edges].sort(
      (a, b) => byCodeUnit(a.from, b.from) || byCodeUnit(a.to, b.to) || byCodeUnit(a.kind, b.kind),
    );
    expect(forward.edges).toEqual(sorted);
  });

  it('skips files whose extraction returns undefined, with no files and no edges for them', async () => {
    setFixtures([
      graph(PAGE, {
        imports: [imp('./components/Broken', ['Broken'])],
        renders: ['Broken'],
      }),
    ]);
    // Only PAGE is in the extractor table. The other two paths return undefined.
    const result = await buildGraph(inputs([PAGE, 'app/components/Broken.tsx', 'docs/notes.md']));
    expect([...result.files.keys()]).toEqual([PAGE]);
    expect(result.edges).toEqual([]);
  });

  it('stops at maxFiles and skips the rest in input order', async () => {
    setFixtures(fixtureGraphs());
    const result = await buildGraph(inputs(FIXTURE_PATHS), { maxFiles: 2 });
    expect([...result.files.keys()]).toEqual([PAGE, PLAN]);
    expect(result.edges).toEqual<GraphEdge[]>([
      { from: PAGE, to: PLAN, kind: 'import' },
      { from: PAGE, to: PLAN, kind: 'render' },
    ]);
  });

  it('defaults to 3000 files', async () => {
    const paths = Array.from({ length: 3001 }, (_, i) => `gen/f${i}.ts`);
    setFixtures(paths.map((path) => graph(path)));
    const result = await buildGraph(inputs(paths));
    expect(result.files.size).toBe(3000);
    expect(result.files.has('gen/f2999.ts')).toBe(true);
    expect(result.files.has('gen/f3000.ts')).toBe(false);
  });
});
