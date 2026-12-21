import { describe, expect, it } from 'vitest';
import type { FileGraph, RepoGraph } from '../types.ts';
import { blastRadius } from './blast.ts';

function file(path: string, overrides: Partial<FileGraph> = {}): FileGraph {
  return { path, imports: [], exports: [], symbols: [], calls: [], renders: [], routes: [], ...overrides };
}

/** Each pair is [from, to]: `from` depends on `to`. */
function graphOf(files: FileGraph[], dependencies: Array<[string, string]> = []): RepoGraph {
  return {
    files: new Map(files.map((f) => [f.path, f])),
    edges: dependencies.map(([from, to]) => ({ from, to, kind: 'import' as const })),
  };
}

describe('blastRadius', () => {
  it('walks reverse edges through a chain A -> B -> C when C changes', () => {
    const graph = graphOf(
      [file('A.ts'), file('B.ts'), file('C.ts')],
      [
        ['A.ts', 'B.ts'],
        ['B.ts', 'C.ts'],
      ],
    );

    const result = blastRadius(graph, [{ path: 'C.ts', lines: [1] }]);

    expect(result.changedFiles).toEqual(['C.ts']);
    expect(result.affectedFiles).toEqual(['A.ts', 'B.ts', 'C.ts']);
  });

  it('does not walk forward edges: changing A does not affect C', () => {
    const graph = graphOf(
      [file('A.ts'), file('B.ts'), file('C.ts')],
      [
        ['A.ts', 'B.ts'],
        ['B.ts', 'C.ts'],
      ],
    );

    const result = blastRadius(graph, [{ path: 'A.ts', lines: [1] }]);

    expect(result.affectedFiles).toEqual(['A.ts']);
  });

  it('stops at maxDepth and clamps it to 1..10', () => {
    // F0 -> F1 -> ... -> F12. Changing F12 reaches F(12 - hops).
    const names = Array.from({ length: 13 }, (_, i) => `F${String(i).padStart(2, '0')}.ts`);
    const graph = graphOf(
      names.map((n) => file(n)),
      names.slice(0, -1).map((n, i) => [n, names[i + 1]] as [string, string]),
    );
    const change = [{ path: 'F12.ts', lines: [1] }];

    expect(blastRadius(graph, change, { maxDepth: 1 }).affectedFiles).toEqual(['F11.ts', 'F12.ts']);
    expect(blastRadius(graph, change, { maxDepth: 2 }).affectedFiles).toEqual(['F10.ts', 'F11.ts', 'F12.ts']);

    // Default depth is 4.
    expect(blastRadius(graph, change).affectedFiles).toEqual(['F08.ts', 'F09.ts', 'F10.ts', 'F11.ts', 'F12.ts']);

    // 0 clamps up to 1.
    expect(blastRadius(graph, change, { maxDepth: 0 }).affectedFiles).toEqual(['F11.ts', 'F12.ts']);

    // 99 clamps down to 10 hops: F2..F12.
    expect(blastRadius(graph, change, { maxDepth: 99 }).affectedFiles).toHaveLength(11);
    expect(blastRadius(graph, change, { maxDepth: 99 }).affectedFiles).not.toContain('F01.ts');
  });

  it('terminates on cycles and self-loops', () => {
    const graph = graphOf(
      [file('A.ts'), file('B.ts'), file('C.ts')],
      [
        ['A.ts', 'B.ts'],
        ['B.ts', 'A.ts'],
        ['B.ts', 'C.ts'],
        ['C.ts', 'C.ts'],
      ],
    );

    const result = blastRadius(graph, [{ path: 'C.ts', lines: [1] }], { maxDepth: 10 });

    expect(result.affectedFiles).toEqual(['A.ts', 'B.ts', 'C.ts']);
  });

  it('takes affectedRoutes only from affected files', () => {
    const graph = graphOf(
      [
        file('A.ts', { routes: ['/a'] }),
        file('B.ts', { routes: ['/b'] }),
        file('C.ts'),
        file('D.ts', { routes: ['/d'] }),
      ],
      [
        ['A.ts', 'B.ts'],
        ['B.ts', 'C.ts'],
      ],
    );
    const change = [{ path: 'C.ts', lines: [1] }];

    expect(blastRadius(graph, change, { maxDepth: 1 }).affectedRoutes).toEqual(['/b']);
    expect(blastRadius(graph, change).affectedRoutes).toEqual(['/a', '/b']);
  });

  it('returns sorted, deduplicated changed files even when changes repeat a path', () => {
    const graph = graphOf([file('b.ts'), file('a.ts')]);

    const result = blastRadius(graph, [
      { path: 'b.ts', lines: [1] },
      { path: 'a.ts', lines: [2] },
      { path: 'b.ts', lines: [3] },
    ]);

    expect(result.changedFiles).toEqual(['a.ts', 'b.ts']);
    expect(result.affectedFiles).toEqual(['a.ts', 'b.ts']);
  });

  describe('changedSymbols', () => {
    const graph = graphOf([
      file('C.ts', {
        symbols: [
          { name: 'first', kind: 'function', startLine: 1, endLine: 5 },
          { name: 'second', kind: 'function', startLine: 10, endLine: 20 },
          { name: 'third', kind: 'class', startLine: 30, endLine: 35 },
        ],
      }),
    ]);

    it('includes only symbols whose line range contains a changed line (inclusive bounds)', () => {
      expect(blastRadius(graph, [{ path: 'C.ts', lines: [12, 40] }]).changedSymbols).toEqual(['second']);
      expect(blastRadius(graph, [{ path: 'C.ts', lines: [5] }]).changedSymbols).toEqual(['first']);
      expect(blastRadius(graph, [{ path: 'C.ts', lines: [35, 6] }]).changedSymbols).toEqual(['third']);
    });

    it('returns no symbols when changed lines fall between symbols', () => {
      expect(blastRadius(graph, [{ path: 'C.ts', lines: [7, 25] }]).changedSymbols).toEqual([]);
    });

    it('includes all symbols of a changed file that has no lines', () => {
      expect(blastRadius(graph, [{ path: 'C.ts', lines: [] }]).changedSymbols).toEqual(['first', 'second', 'third']);
    });

    it('ignores symbols in affected-only files and returns sorted unique names', () => {
      const withDependent = graphOf(
        [
          file('A.ts', { symbols: [{ name: 'dependent', kind: 'function', startLine: 1, endLine: 9 }] }),
          file('C.ts', {
            symbols: [
              { name: 'zeta', kind: 'function', startLine: 1, endLine: 3 },
              { name: 'alpha', kind: 'function', startLine: 4, endLine: 6 },
            ],
          }),
        ],
        [['A.ts', 'C.ts']],
      );

      const result = blastRadius(withDependent, [{ path: 'C.ts', lines: [2, 5] }]);

      expect(result.changedSymbols).toEqual(['alpha', 'zeta']);
      expect(result.affectedFiles).toEqual(['A.ts', 'C.ts']);
    });
  });

  it('returns empty arrays for empty changes', () => {
    const graph = graphOf([file('A.ts', { routes: ['/a'] })], []);

    expect(blastRadius(graph, [])).toEqual({
      changedFiles: [],
      affectedFiles: [],
      affectedRoutes: [],
      changedSymbols: [],
    });
  });

  it('lists a changed file that is not in the graph, without walking or symbols', () => {
    const graph = graphOf(
      [
        file('A.ts', {
          routes: ['/a'],
          symbols: [{ name: 'a', kind: 'function', startLine: 1, endLine: 5 }],
        }),
      ],
      [],
    );

    const result = blastRadius(graph, [{ path: 'styles/site.css', lines: [3] }]);

    expect(result.changedFiles).toEqual(['styles/site.css']);
    expect(result.affectedFiles).toEqual(['styles/site.css']);
    expect(result.affectedRoutes).toEqual([]);
    expect(result.changedSymbols).toEqual([]);
  });
});
