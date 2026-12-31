import { describe, expect, it } from 'vitest';
import { trackedOverview } from './index.ts';

describe('knowledge base overview map', () => {
  it('KB-4 overview lists a file map and a glossary of the directories present', () => {
    const overview = trackedOverview('abcdef1234567890', [
      'src/api/rules.ts',
      'src/worker/main.ts',
      'package.json',
      'README.md',
      'test/rules.test.ts',
    ]);
    expect(overview).toContain('File map:\n- package.json\n- README.md\n- src/worker/main.ts');
    expect(overview).toContain('Glossary:\n- src: application source code\n- api: HTTP API route handlers');
    expect(overview).toContain('- worker: background job processing');
    expect(overview).not.toContain('- convex:');
  });

  it('KB-4 overview omits the glossary when no tracked directory has a known meaning', () => {
    const overview = trackedOverview('abcdef1234567890', ['lib2/alpha.txt']);
    expect(overview).not.toContain('Glossary:');
    expect(overview).not.toContain('File map:');
  });
});
