import { describe, expect, it } from 'vitest';
import { grammarFor, parseSource } from './languages.ts';

describe('grammarFor', () => {
  it('maps extensions to grammars and rejects others', () => {
    expect(grammarFor('a/b.ts')).toBe('typescript');
    expect(grammarFor('a/b.tsx')).toBe('tsx');
    expect(grammarFor('a/b.jsx')).toBe('tsx');
    expect(grammarFor('a/b.mjs')).toBe('javascript');
    expect(grammarFor('README.md')).toBeUndefined();
  });
});

describe('parseSource', () => {
  it('parses TypeScript imports and functions', async () => {
    const tree = await parseSource('x.ts', 'import { a } from "./x";\nexport function f(){ return a(); }\n');
    expect(tree?.rootNode.type).toBe('program');
    expect(tree?.rootNode.hasError).toBe(false);
  });

  it('parses JSX in .tsx files', async () => {
    const tree = await parseSource('App.tsx', 'export const A = () => <PlanSelector plan="free" />;\n');
    expect(tree?.rootNode.hasError).toBe(false);
  });

  it('returns undefined for unsupported extensions', async () => {
    expect(await parseSource('notes.md', '# hi')).toBeUndefined();
  });
});
