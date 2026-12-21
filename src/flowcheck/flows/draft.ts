import type { DraftFlow, FileInput, FlowStep } from '../types.ts';

const MAX_DRAFTS = 25;
const SLUG_MAX = 62;
const HEADING_MAX = 100;
const IGNORED_DIRS = new Set(['node_modules', 'dist', '.next']);
const TEST_FILE = /\.(test|spec)\.[^/]+$/;
const SOURCE_FILE = /\.(ts|tsx|js|jsx)$/;
const APP_PAGE = /^(?:src\/)?app\/(?:(.+)\/)?page\.(?:tsx|jsx|ts|js)$/;
const PAGES_FILE = /^(?:src\/)?pages\/(.+)\.(?:tsx|jsx|ts|js)$/;
const PAGES_IGNORED = new Set(['_app', '_document', '_error']);
const ROUTE_LITERAL = /\bpath\s*[:=]\s*["'`](\/[^"'`\s]*)["'`]/g;
const H1 = /<h1\b[^>]*?(?<!\/)>([\s\S]*?)<\/h1>/gi;

function isIgnored(path: string): boolean {
  const parts = path.split('/');
  const base = parts[parts.length - 1] ?? '';
  return parts.some((part) => IGNORED_DIRS.has(part)) || TEST_FILE.test(base);
}

function toRoute(segments: string[]): string {
  return '/' + segments.map((s) => (/^\[.+\]$/.test(s) ? 'sample' : s)).join('/');
}

function appRoute(dir: string | undefined): string {
  const segments = (dir ?? '')
    .split('/')
    .filter((s) => s !== '' && !/^\(.*\)$/.test(s) && !s.startsWith('@'));
  return toRoute(segments);
}

function pagesRoute(path: string): string | undefined {
  const match = PAGES_FILE.exec(path);
  if (!match) return undefined;
  const segments = (match[1] ?? '').split('/');
  const base = segments[segments.length - 1] ?? '';
  if (PAGES_IGNORED.has(base)) return undefined;
  if (segments.length > 1 && segments[0] === 'api') return undefined;
  if (base === 'index') segments.pop();
  return toRoute(segments.filter((s) => s !== ''));
}

function routesIn(file: FileInput): string[] {
  const routes: string[] = [];
  const app = APP_PAGE.exec(file.path);
  if (app) routes.push(appRoute(app[1]));
  const pages = pagesRoute(file.path);
  if (pages) routes.push(pages);
  for (const match of file.text.matchAll(ROUTE_LITERAL)) {
    if (match[1]) routes.push(match[1]);
  }
  return routes;
}

/** First <h1> whose text is a plain literal (no JSX expressions), trimmed and capped. */
function firstHeading(text: string): string | undefined {
  for (const match of text.matchAll(H1)) {
    const plain = (match[1] ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
    if (plain !== '' && !/[{}]/.test(plain)) return plain.slice(0, HEADING_MAX).trim();
  }
  return undefined;
}

function slugify(route: string): string {
  if (route === '/') return 'home';
  const slug = route
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX);
  return slug === '' ? 'route' : slug;
}

function uniqueId(base: string, used: Set<string>): string {
  let id = base;
  for (let n = 2; used.has(id); n++) {
    const suffix = `-${n}`;
    id = `${base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, '')}${suffix}`;
  }
  used.add(id);
  return id;
}

interface Found {
  source: string;
  heading?: string;
}

/** Discovers routes in code and returns at most 25 draft flows, sorted by route. Not run until approved. */
export function draftFlows(files: FileInput[]): DraftFlow[] {
  const byRoute = new Map<string, Found>();
  for (const file of files) {
    if (isIgnored(file.path) || !SOURCE_FILE.test(file.path)) continue;
    const routes = routesIn(file);
    if (routes.length === 0) continue;
    const heading = firstHeading(file.text);
    for (const route of routes) {
      if (!byRoute.has(route)) byRoute.set(route, { source: file.path, heading });
    }
  }

  const sorted = [...byRoute.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_DRAFTS);

  const usedIds = new Set<string>();
  return sorted.map(([route, { source, heading }]) => {
    const id = uniqueId(slugify(route), usedIds);
    const steps: FlowStep[] = [{ kind: 'goto', path: route }];
    if (heading !== undefined) steps.push({ kind: 'expect_text', text: heading });
    steps.push({ kind: 'screenshot', name: id });
    return {
      id,
      title: `Open ${route}`,
      persona: 'Signed-in user',
      mode: 'browser',
      preconditions: ['Seed data exists for this page'],
      surfaces: [source],
      steps,
      draft: true,
      source,
    };
  });
}
