import { describe, expect, it } from 'vitest';
import { extractFileGraph } from './extract.ts';

describe('extractFileGraph imports', () => {
  it('reads named, default and namespace imports with their lines', async () => {
    const graph = await extractFileGraph(
      'app.tsx',
      [
        'import React, { useState as useS, useEffect } from "react";',
        'import * as api from "./api";',
        'import Billing from "./billing";',
      ].join('\n'),
    );
    expect(graph?.imports).toEqual([
      { from: 'react', names: ['default', 'useState', 'useEffect'], line: 1 },
      { from: './api', names: ['*'], line: 2 },
      { from: './billing', names: ['default'], line: 3 },
    ]);
  });

  it('gives a side-effect import no names', async () => {
    const graph = await extractFileGraph('app.tsx', 'import "./x.css";\n');
    expect(graph?.imports).toEqual([{ from: './x.css', names: [], line: 1 }]);
  });
});

describe('extractFileGraph exports', () => {
  it('reads every export form and deduplicates', async () => {
    const graph = await extractFileGraph(
      'app.tsx',
      [
        'export default function Page() { return <div />; }',
        'export const a = 1, b = 2;',
        'export function f() {}',
        'export class C {}',
        'const x = 1;',
        'const y = 2;',
        'export { x, y as z };',
        'export const dup = 1;',
        'export { dup };',
      ].join('\n'),
    );
    expect(graph?.exports).toEqual(['default', 'a', 'b', 'f', 'C', 'x', 'z', 'dup']);
  });
});

describe('extractFileGraph symbols', () => {
  it('marks uppercase functions that return JSX as components and others as functions', async () => {
    const graph = await extractFileGraph(
      'app.tsx',
      [
        'import { Button } from "./button";',
        'export function PlanSelector({ plan }: { plan: string }) {',
        '  return <Button>{plan}</Button>;',
        '}',
        'export const Badge = () => <span />;',
        'export function formatPrice(n: number) { return n.toFixed(2); }',
        'const helper = (x: number) => x + 1;',
        'const LIMIT = 5;',
        'class Store {}',
        'function renderRow() { return <tr />; }',
      ].join('\n'),
    );
    expect(graph?.symbols).toEqual([
      { name: 'PlanSelector', kind: 'component', startLine: 2, endLine: 4 },
      { name: 'Badge', kind: 'component', startLine: 5, endLine: 5 },
      { name: 'formatPrice', kind: 'function', startLine: 6, endLine: 6 },
      { name: 'helper', kind: 'function', startLine: 7, endLine: 7 },
      { name: 'LIMIT', kind: 'variable', startLine: 8, endLine: 8 },
      { name: 'Store', kind: 'class', startLine: 9, endLine: 9 },
      { name: 'renderRow', kind: 'function', startLine: 10, endLine: 10 },
    ]);
  });
});

describe('extractFileGraph calls', () => {
  it('lists plain identifier calls, deduplicated and sorted, and ignores member calls', async () => {
    const graph = await extractFileGraph(
      'app.tsx',
      [
        'import { chargeCard } from "./billing";',
        'const amount = computeTotal(items);',
        'store.save(amount);',
        'chargeCard(amount);',
        'computeTotal(items);',
      ].join('\n'),
    );
    expect(graph?.calls).toEqual(['chargeCard', 'computeTotal']);
  });
});

describe('extractFileGraph renders', () => {
  it('lists uppercase JSX elements, deduplicated and sorted', async () => {
    const graph = await extractFileGraph(
      'app.tsx',
      [
        'export function Page() {',
        '  return (<Layout><PlanSelector /><div><Footer /></div><Footer></Footer></Layout>);',
        '}',
      ].join('\n'),
    );
    expect(graph?.renders).toEqual(['Footer', 'Layout', 'PlanSelector']);
  });
});

describe('extractFileGraph routes', () => {
  it('reads absolute path values from route objects and path attributes', async () => {
    const graph = await extractFileGraph(
      'app.tsx',
      [
        'export const routes = [',
        '  { path: "/settings/billing", element: null },',
        '  { "path": "/", element: null },',
        '  { path: "/settings/billing" },',
        '  { path: "not-absolute" },',
        '  { path: "/has space" },',
        '];',
        'const link = { href: "/not-a-route" };',
        'export function Nav() { return <Link path="/docs/intro" to="x" />; }',
      ].join('\n'),
    );
    expect(graph?.routes).toEqual(['/', '/docs/intro', '/settings/billing']);
  });
});

describe('extractFileGraph edge cases', () => {
  it('still returns a graph for a file with a syntax error', async () => {
    const graph = await extractFileGraph(
      'app.tsx',
      ['import { a } from "./a";', 'export function ok() { return a(); }', 'export function broken( {'].join('\n'),
    );
    expect(graph).toBeDefined();
    expect(graph?.path).toBe('app.tsx');
    expect(graph?.imports.map((imp) => imp.from)).toContain('./a');
  });

  it('returns undefined for an unsupported extension', async () => {
    expect(await extractFileGraph('notes.md', '# hi')).toBeUndefined();
  });
});
