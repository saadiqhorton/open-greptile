import type { BlastRadius, Flow, FlowMatch, FlowStep } from '../types.ts';

const MAX_REASONS = 5;
const SURFACE_SCORE = 3;
const CHANGED_SCORE = 2;
const ROUTE_SCORE = 2;

/**
 * Converts a surface glob to an anchored RegExp.
 * "**" matches any characters, including "/". "*" matches any characters except "/".
 * "?" matches one character except "/". Everything else is literal.
 */
function globToRegExp(glob: string): RegExp {
  let source = '';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      source += '.*';
      i += 2;
      continue;
    }
    if (ch === '*') {
      source += '[^/]*';
    } else if (ch === '?') {
      source += '[^/]';
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    i += 1;
  }
  return new RegExp(`^${source}$`);
}

/** True when a goto path equals the route, or is a prefix of it ending at a "/" boundary. */
function routeMatches(gotoPath: string, route: string): boolean {
  if (route === gotoPath) return true;
  if (!route.startsWith(gotoPath)) return false;
  return route[gotoPath.length] === '/';
}

function gotoPaths(steps: FlowStep[]): string[] {
  const paths: string[] = [];
  for (const step of steps) {
    if (step.kind === 'goto') paths.push(step.path);
  }
  return paths;
}

function scoreFlow(flow: Flow, blast: BlastRadius, globs: Array<{ glob: string; regex: RegExp }>): FlowMatch | null {
  let score = 0;
  const reasons: string[] = [];

  for (const { glob, regex } of globs) {
    const path = blast.affectedFiles.find((p) => regex.test(p));
    if (path !== undefined) {
      score += SURFACE_SCORE;
      reasons.push(`surface ${glob} matched ${path}`);
    }
  }

  changed: for (const path of blast.changedFiles) {
    for (const { glob, regex } of globs) {
      if (regex.test(path)) {
        score += CHANGED_SCORE;
        reasons.push(`changed ${path} is in surface ${glob}`);
        break changed;
      }
    }
  }

  const gotos = gotoPaths(flow.steps);
  if (gotos.length > 0) {
    const route = blast.affectedRoutes.find((r) => gotos.some((g) => routeMatches(g, r)));
    if (route !== undefined) {
      score += ROUTE_SCORE;
      reasons.push(`route ${route} is affected`);
    }
  }

  if (score <= 0) return null;
  return { flow, score, reasons: [...new Set(reasons)].slice(0, MAX_REASONS) };
}

/**
 * Scores flows against a blast radius. Returns only flows with score > 0,
 * sorted by score (descending) and then flow id (ascending).
 */
export function matchFlows(flows: Flow[], blast: BlastRadius): FlowMatch[] {
  const matches: FlowMatch[] = [];
  for (const flow of flows) {
    const globs = flow.surfaces.map((glob) => ({ glob, regex: globToRegExp(glob) }));
    const match = scoreFlow(flow, blast, globs);
    if (match) matches.push(match);
  }
  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.flow.id < b.flow.id) return -1;
    if (a.flow.id > b.flow.id) return 1;
    return 0;
  });
  return matches;
}
