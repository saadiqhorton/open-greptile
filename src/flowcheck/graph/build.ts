import { posix } from 'node:path';
import type { FileGraph, FileInput, GraphEdge, GraphEdgeKind, RepoGraph } from '../types.ts';
import { extractFileGraph } from './extract.ts';

const DEFAULT_MAX_FILES = 3000;
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];

export async function buildGraph(
  files: FileInput[],
  options: { maxFiles?: number } = {},
): Promise<RepoGraph> {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const graphs = new Map<string, FileGraph>();
  for (const input of files.slice(0, maxFiles)) {
    const graph = await extractFileGraph(input.path, input.text);
    if (graph) graphs.set(input.path, graph);
  }
  return { files: graphs, edges: collectEdges(graphs) };
}

function collectEdges(graphs: Map<string, FileGraph>): GraphEdge[] {
  const known = new Set(graphs.keys());
  const exporters = indexExporters(graphs);
  const seen = new Set<string>();
  const edges: GraphEdge[] = [];

  const add = (from: string, to: string, kind: GraphEdgeKind): void => {
    if (from === to) return;
    const key = `${kind}\0${from}\0${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to, kind });
  };

  for (const [from, graph] of graphs) {
    for (const imp of graph.imports) {
      const to = resolveRelativeImport(from, imp.from, known);
      if (to) add(from, to, 'import');
    }
    for (const name of graph.renders) {
      for (const to of exporters.get(name) ?? []) add(from, to, 'render');
    }
    for (const name of graph.calls) {
      for (const to of exporters.get(name) ?? []) add(from, to, 'call');
    }
  }

  return edges.sort(compareEdges);
}

/** Maps an exported name (or a default export's file stem) to the files that provide it. */
function indexExporters(graphs: Map<string, FileGraph>): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  const put = (name: string, path: string): void => {
    let paths = index.get(name);
    if (!paths) {
      paths = new Set();
      index.set(name, paths);
    }
    paths.add(path);
  };

  for (const [path, graph] of graphs) {
    for (const name of graph.exports) {
      if (name !== 'default') put(name, path);
    }
    if (graph.exports.includes('default')) put(fileStem(path), path);
  }
  return index;
}

function resolveRelativeImport(importer: string, spec: string, known: Set<string>): string | undefined {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
  const base = posix.join(posix.dirname(importer), spec);
  for (const candidate of importCandidates(base)) {
    if (known.has(candidate)) return candidate;
  }
  return undefined;
}

function importCandidates(base: string): string[] {
  const candidates = [
    base,
    ...SOURCE_EXTENSIONS.map((ext) => base + ext),
    ...SOURCE_EXTENSIONS.map((ext) => `${base}/index${ext}`),
  ];
  // ESM style: "./x.js" in a TypeScript repo means "./x.ts" or "./x.tsx".
  if (base.endsWith('.js')) {
    const stem = base.slice(0, -'.js'.length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  return candidates;
}

function fileStem(path: string): string {
  return posix.basename(path, posix.extname(path));
}

function compareEdges(a: GraphEdge, b: GraphEdge): number {
  return compareStrings(a.from, b.from) || compareStrings(a.to, b.to) || compareStrings(a.kind, b.kind);
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
