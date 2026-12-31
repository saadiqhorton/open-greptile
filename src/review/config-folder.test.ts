import { describe, expect, it } from 'vitest';
import { isKnowledgeNote, reviewFolderFile } from './config-folder.ts';

describe('reviewFolderFile', () => {
  it('reports the directory that owns each review file', () => {
    expect(reviewFolderFile('.opengreptile/config.json')).toEqual({ dir: '.', name: 'config.json' });
    expect(reviewFolderFile('src/api/.opengreptile/rules.md')).toEqual({ dir: 'src/api', name: 'rules.md' });
    expect(reviewFolderFile('lib/.opengreptile/files.json')).toEqual({ dir: 'lib', name: 'files.json' });
  });

  it('ignores the legacy folder and single-file names entirely', () => {
    expect(reviewFolderFile('.greptile/config.json')).toBeUndefined();
    expect(reviewFolderFile('src/.greptile/rules.md')).toBeUndefined();
    expect(reviewFolderFile('greptile.json')).toBeUndefined();
  });

  it('ignores other files inside the folder and look-alike names', () => {
    expect(reviewFolderFile('.opengreptile/notes.md')).toBeUndefined();
    expect(reviewFolderFile('.opengreptile/config.json.bak')).toBeUndefined();
    expect(reviewFolderFile('src/not.opengreptile/config.json')).toBeUndefined();
  });
});

describe('isKnowledgeNote', () => {
  it('accepts markdown notes directly under the root knowledge folder', () => {
    expect(isKnowledgeNote('.opengreptile/knowledge/billing.md')).toBe(true);
    expect(isKnowledgeNote('.OPENGREPTILE/knowledge/Billing.MD')).toBe(true);
  });

  it('rejects nested, non-markdown, and misplaced notes', () => {
    expect(isKnowledgeNote('.opengreptile/knowledge/deep/billing.md')).toBe(false);
    expect(isKnowledgeNote('.opengreptile/knowledge/billing.txt')).toBe(false);
    expect(isKnowledgeNote('src/.opengreptile/knowledge/billing.md')).toBe(false);
    expect(isKnowledgeNote('.greptile/knowledge/billing.md')).toBe(false);
  });
});
