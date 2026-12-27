export const CONFIG_FOLDER = '.opengreptile';
export const SINGLE_FILE = '.opengreptile.json';
export const CONFIG_FILE = 'config.json';
export const FILES_FILE = 'files.json';
export const RULES_FILE = 'rules.md';

export type ReviewFileName = typeof CONFIG_FILE | typeof FILES_FILE | typeof RULES_FILE;

const REVIEW_FILE = /^(?:(.*)\/)?\.opengreptile\/(config\.json|files\.json|rules\.md)$/;

/**
 * The directory and file name of a `.opengreptile/` review file, or undefined for
 * any other path. Root files report the directory '.'.
 */
export function reviewFolderFile(path: string): { dir: string; name: ReviewFileName } | undefined {
  const match = REVIEW_FILE.exec(path);
  if (!match) return undefined;
  return { dir: match[1] ?? '.', name: match[2] as ReviewFileName };
}

/** Knowledge notes live only at the root, one level deep, in markdown. */
export function isKnowledgeNote(path: string): boolean {
  return /^\.opengreptile\/knowledge\/[^/]+\.md$/i.test(path);
}
