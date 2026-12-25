import type { BlastRadius, ChangedLines, FileGraph, RepoGraph } from '../types.ts';

const DEFAULT_MAX_DEPTH = 4;
const MIN_MAX_DEPTH = 1;
const MAX_MAX_DEPTH = 10;

export function blastRadius(
  graph: RepoGraph,
  changes: ChangedLines[],
  options?: { maxDepth?: number },
): BlastRadius {
  const maxDepth = clampDepth(options?.maxDepth);

  const linesByPath = new Map<string, Set<number>>();
  for (const change of changes) {
    const lines = linesByPath.get(change.path) ?? new Set<number>();
    for (const line of change.lines) lines.add(line);
    linesByPath.set(change.path, lines);
  }

  const changedFiles = sortedUnique(linesByPath.keys());
  const affectedFiles = walkDependents(graph, changedFiles, maxDepth);
  const affectedRoutes = sortedUnique(affectedFiles.flatMap((path) => graph.files.get(path)?.routes ?? []));
  const changedSymbols = sortedUnique(
    changedFiles.flatMap((path) => {
      const file = graph.files.get(path);
      return file ? symbolsTouched(file, linesByPath.get(path) ?? new Set<number>()) : [];
    }),
  );

  return { changedFiles, affectedFiles, affectedRoutes, changedSymbols };
}

function clampDepth(maxDepth: number | undefined): number {
  if (maxDepth === undefined || Number.isNaN(maxDepth)) return DEFAULT_MAX_DEPTH;
  return Math.min(MAX_MAX_DEPTH, Math.max(MIN_MAX_DEPTH, Math.floor(maxDepth)));
}

/** Breadth-first walk over reverse edges: if B changes, every file with an edge A -> B is affected. */
function walkDependents(graph: RepoGraph, start: string[], maxDepth: number): string[] {
  const dependents = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const list = dependents.get(edge.to) ?? [];
    list.push(edge.from);
    dependents.set(edge.to, list);
  }

  const seen = new Set(start);
  let frontier = start;
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const path of frontier) {
      for (const dependent of dependents.get(path) ?? []) {
        if (seen.has(dependent)) continue;
        seen.add(dependent);
        next.push(dependent);
      }
    }
    frontier = next;
  }
  return sortedUnique(seen);
}

/** No changed lines for a file means every symbol in it counts as changed. */
function symbolsTouched(file: FileGraph, lines: Set<number>): string[] {
  if (lines.size === 0) return file.symbols.map((symbol) => symbol.name);
  return file.symbols
    .filter((symbol) => {
      for (const line of lines) {
        if (line >= symbol.startLine && line <= symbol.endLine) return true;
      }
      return false;
    })
    .map((symbol) => symbol.name);
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}
