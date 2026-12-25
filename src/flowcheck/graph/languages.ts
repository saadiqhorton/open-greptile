import { createRequire } from "node:module";
import { extname } from "node:path";
import Parser, { type Tree } from "web-tree-sitter";

// Grammars come from tree-sitter-wasms (WASM, no native build), so this works
// the same on a laptop, in CI, and in the Docker image. web-tree-sitter is pinned
// to 0.22.x because that is the runtime the bundled grammars were built for.
const require = createRequire(import.meta.url);

const GRAMMAR_FILES: Record<string, string> = {
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
};

/** Maps a file extension to the grammar that parses it. Unknown extensions return undefined. */
export function grammarFor(path: string): keyof typeof GRAMMAR_FILES | undefined {
  switch (extname(path).toLowerCase()) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
    case ".jsx":
      return "tsx";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    default:
      return undefined;
  }
}

let ready: Promise<void> | undefined;
const languages = new Map<string, Parser.Language>();

function init(): Promise<void> {
  ready ??= Parser.init();
  return ready;
}

async function language(name: keyof typeof GRAMMAR_FILES): Promise<Parser.Language> {
  await init();
  const cached = languages.get(name);
  if (cached) return cached;
  const loaded = await Parser.Language.load(require.resolve(`tree-sitter-wasms/out/${GRAMMAR_FILES[name]}`));
  languages.set(name, loaded);
  return loaded;
}

/**
 * Parses one source file. Returns undefined when the extension has no grammar.
 * A file with syntax errors still returns a tree (tree-sitter recovers), so
 * callers should check `tree.rootNode.hasError` only if they need to.
 */
export async function parseSource(path: string, text: string): Promise<Tree | undefined> {
  const name = grammarFor(path);
  if (!name) return undefined;
  const lang = await language(name);
  const parser = new Parser();
  parser.setLanguage(lang);
  return parser.parse(text);
}
