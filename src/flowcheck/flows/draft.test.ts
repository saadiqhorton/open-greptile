import { describe, expect, it } from 'vitest';
import type { FileInput } from '../types.ts';
import { draftFlows } from './draft.ts';

const file = (path: string, text = ''): FileInput => ({ path, text });

describe('draftFlows: Next.js App Router', () => {
  it('maps pages to routes, dropping groups and parallel slots and replacing dynamic segments', () => {
    const drafts = draftFlows([
      file('app/page.tsx', 'export default function Page() {}'),
      file('app/(marketing)/about/page.tsx'),
      file('src/app/(app)/settings/[...slug]/page.tsx'),
      file('app/(shop)/@panel/products/[productId]/page.tsx'),
      file('app/layout.tsx', 'export default function Layout() {}'),
    ]);

    expect(drafts.map((d) => d.title)).toEqual([
      'Open /',
      'Open /about',
      'Open /products/sample',
      'Open /settings/sample',
    ]);
    expect(drafts[0]?.id).toBe('home');
    expect(drafts[1]?.id).toBe('about');
    expect(drafts[2]?.id).toBe('products-sample');
    expect(drafts[3]?.id).toBe('settings-sample');
  });
});

describe('draftFlows: Next.js Pages Router', () => {
  it('ignores _app, _document, _error and api routes, and treats index as the parent route', () => {
    const drafts = draftFlows([
      file('pages/_app.tsx'),
      file('pages/_document.tsx'),
      file('pages/_error.tsx'),
      file('pages/api/hello.ts'),
      file('pages/index.tsx'),
      file('pages/blog/index.tsx'),
      file('src/pages/users/[id].tsx'),
    ]);

    expect(drafts.map((d) => d.title)).toEqual(['Open /', 'Open /blog', 'Open /users/sample']);
    expect(drafts.map((d) => d.source)).toEqual([
      'pages/index.tsx',
      'pages/blog/index.tsx',
      'src/pages/users/[id].tsx',
    ]);
  });
});

describe('draftFlows: React Router and route configs', () => {
  it('uses a path literal from a route config as the route and the file as the source', () => {
    const drafts = draftFlows([
      file(
        'src/router.tsx',
        [
          'export const routes = [',
          '  { path: "/reports/monthly", element: <Reports /> },',
          "  { path: 'relative/thing', element: <Other /> },",
          '];',
          '<Route path="/login" element={<Login />} />',
        ].join('\n'),
      ),
    ]);

    expect(drafts.map((d) => d.title)).toEqual(['Open /login', 'Open /reports/monthly']);
    expect(drafts.map((d) => d.source)).toEqual(['src/router.tsx', 'src/router.tsx']);
    expect(drafts[1]?.id).toBe('reports-monthly');
    expect(drafts[1]?.surfaces).toEqual(['src/router.tsx']);
  });
});

describe('draftFlows: dedupe and ids', () => {
  it('keeps the first source for a duplicate route', () => {
    const drafts = draftFlows([
      file('src/router.tsx', '{ path: "/settings" }'),
      file('app/settings/page.tsx'),
    ]);

    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.source).toBe('src/router.tsx');
    expect(drafts[0]?.surfaces).toEqual(['src/router.tsx']);
  });

  it('appends -2, -3 when slugs collide', () => {
    const drafts = draftFlows([
      file('app/a/b/page.tsx'),
      file('app/a-b/page.tsx'),
      file('app/a-b-2/page.tsx'),
    ]);

    expect(drafts.map((d) => [d.title, d.id])).toEqual([
      ['Open /a-b', 'a-b'],
      ['Open /a-b-2', 'a-b-2'],
      ['Open /a/b', 'a-b-3'],
    ]);
  });

  it('gives the root and a /home route distinct ids', () => {
    const drafts = draftFlows([
      file('app/page.tsx'),
      file('src/router.tsx', '{ path: "/home" }'),
    ]);

    expect(drafts.map((d) => d.id)).toEqual(['home', 'home-2']);
  });

  it('caps slugs at 62 characters, including collision suffixes', () => {
    const long = 'x'.repeat(80);
    const drafts = draftFlows([file(`app/${long}/page.tsx`), file(`app/${long}-y/page.tsx`)]);

    expect(drafts).toHaveLength(2);
    for (const d of drafts) {
      expect(d.id.length).toBeLessThanOrEqual(62);
      expect(d.id).toMatch(/^[a-z0-9][a-z0-9-]*$/);
    }
    expect(drafts[0]?.id).not.toBe(drafts[1]?.id);
  });
});

describe('draftFlows: h1 extraction', () => {
  it('adds an expect_text step from the first plain <h1> before the screenshot', () => {
    const [draft] = draftFlows([
      file(
        'app/billing/page.tsx',
        '<div>\n  <h1 className="x">  Billing  </h1>\n  <h1>Second</h1>\n</div>',
      ),
    ]);

    expect(draft?.steps).toEqual([
      { kind: 'goto', path: '/billing' },
      { kind: 'expect_text', text: 'Billing' },
      { kind: 'screenshot', name: 'billing' },
    ]);
    expect(draft?.draft).toBe(true);
    expect(draft?.mode).toBe('browser');
    expect(draft?.persona).toBe('Signed-in user');
    expect(draft?.preconditions).toEqual(['Seed data exists for this page']);
  });

  it('omits expect_text when the file has no <h1>', () => {
    const [draft] = draftFlows([file('app/billing/page.tsx', '<h2>Billing</h2>')]);

    expect(draft?.steps).toEqual([
      { kind: 'goto', path: '/billing' },
      { kind: 'screenshot', name: 'billing' },
    ]);
  });

  it('skips an <h1> that is not a plain literal and caps long text at 100 characters', () => {
    const [draft] = draftFlows([
      file('app/billing/page.tsx', `<h1>{title}</h1>\n<h1>${'a'.repeat(150)}</h1>`),
    ]);

    expect(draft?.steps[1]).toEqual({ kind: 'expect_text', text: 'a'.repeat(100) });
  });
});

describe('draftFlows: cap', () => {
  it('returns at most 25 drafts sorted by route', () => {
    const files = Array.from({ length: 30 }, (_, i) =>
      file(`app/route${String(i + 1).padStart(2, '0')}/page.tsx`),
    );
    const drafts = draftFlows(files);

    expect(drafts).toHaveLength(25);
    expect(drafts.map((d) => d.title)).toEqual(
      Array.from({ length: 25 }, (_, i) => `Open /route${String(i + 1).padStart(2, '0')}`),
    );
  });
});

describe('draftFlows: ignored paths', () => {
  it('ignores node_modules, dist, .next and test or spec files', () => {
    const drafts = draftFlows([
      file('node_modules/pkg/app/page.tsx'),
      file('dist/app/old/page.tsx'),
      file('.next/app/cache/page.tsx'),
      file('app/settings/page.test.tsx'),
      file('app/billing/page.spec.tsx'),
      file('src/routes.test.ts', '{ path: "/tested" }'),
      file('src/routes.spec.js', '{ path: "/specced" }'),
      file('app/kept/page.tsx'),
    ]);

    expect(drafts.map((d) => d.title)).toEqual(['Open /kept']);
  });

  it('does not scan non-source files for path literals', () => {
    const drafts = draftFlows([file('docs/routes.md', '{ path: "/docs-only" }')]);

    expect(drafts).toEqual([]);
  });
});
