import type Parser from 'web-tree-sitter';
import type { FileGraph, ImportRef, SymbolDef } from '../types.ts';
import { parseSource } from './languages.ts';

type SyntaxNode = Parser.SyntaxNode;

const FUNCTION_DECLARATIONS = new Set(['function_declaration', 'generator_function_declaration']);
const FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'function', 'generator_function']);
const CLASS_DECLARATIONS = new Set(['class_declaration', 'abstract_class_declaration']);
const NAMED_TYPE_DECLARATIONS = new Set(['type_alias_declaration', 'interface_declaration', 'enum_declaration']);
// Nodes whose return statements belong to their own function, not to the one being checked.
const NESTED_FUNCTIONS = new Set([...FUNCTION_DECLARATIONS, ...FUNCTION_VALUES, 'method_definition']);
const JSX_TYPES = new Set(['jsx_element', 'jsx_self_closing_element', 'jsx_fragment']);
const ROUTE_PATTERN = /^\/[^\s"'`]*$/;

/** Reads one source file into a FileGraph. Returns undefined when the extension has no grammar. */
export async function extractFileGraph(path: string, text: string): Promise<FileGraph | undefined> {
  const tree = await parseSource(path, text);
  if (!tree) return undefined;
  const root = tree.rootNode;
  const statements = root.namedChildren;

  return {
    path,
    imports: statements.filter((node) => node.type === 'import_statement').map(readImport),
    exports: unique(statements.filter((node) => node.type === 'export_statement').flatMap(readExports)),
    symbols: statements.flatMap(readSymbols),
    calls: uniqueSorted(readCalls(root)),
    renders: uniqueSorted(readRenders(root)),
    routes: uniqueSorted(readRoutes(root)),
  };
}

function readImport(node: SyntaxNode): ImportRef {
  const names: string[] = [];
  const clause = node.namedChildren.find((child) => child.type === 'import_clause');
  for (const part of clause?.namedChildren ?? []) {
    if (part.type === 'identifier') {
      names.push('default');
    } else if (part.type === 'namespace_import') {
      names.push('*');
    } else if (part.type === 'named_imports') {
      for (const spec of part.namedChildren) {
        const name = spec.type === 'import_specifier' ? spec.childForFieldName('name') : null;
        if (name) names.push(name.text);
      }
    }
  }
  return {
    from: unquote(node.childForFieldName('source')?.text ?? ''),
    names,
    line: node.startPosition.row + 1,
  };
}

function readExports(node: SyntaxNode): string[] {
  if (node.children.some((child) => child.type === 'default')) return ['default'];

  const declaration = node.childForFieldName('declaration');
  if (declaration) return declaredNames(declaration);

  const clause = node.namedChildren.find((child) => child.type === 'export_clause');
  if (clause) {
    const names: string[] = [];
    for (const spec of clause.namedChildren) {
      if (spec.type !== 'export_specifier') continue;
      const exported = spec.childForFieldName('alias') ?? spec.childForFieldName('name');
      if (exported) names.push(exported.text);
    }
    return names;
  }

  const namespace = node.namedChildren.find((child) => child.type === 'namespace_export');
  const alias = namespace?.namedChildren[0];
  return alias ? [alias.text] : [];
}

function declaredNames(declaration: SyntaxNode): string[] {
  if (FUNCTION_DECLARATIONS.has(declaration.type) || CLASS_DECLARATIONS.has(declaration.type) || NAMED_TYPE_DECLARATIONS.has(declaration.type)) {
    const name = declaration.childForFieldName('name');
    return name ? [name.text] : [];
  }
  return declarators(declaration).map((declarator) => declarator.name);
}

function readSymbols(statement: SyntaxNode): SymbolDef[] {
  const declaration = statement.type === 'export_statement' ? statement.childForFieldName('declaration') : statement;
  if (!declaration) return [];
  const startLine = statement.startPosition.row + 1;
  const endLine = statement.endPosition.row + 1;

  if (FUNCTION_DECLARATIONS.has(declaration.type)) {
    const name = declaration.childForFieldName('name');
    if (!name) return [];
    return [{ name: name.text, kind: componentOrFunction(name.text, declaration), startLine, endLine }];
  }
  if (CLASS_DECLARATIONS.has(declaration.type)) {
    const name = declaration.childForFieldName('name');
    return name ? [{ name: name.text, kind: 'class', startLine, endLine }] : [];
  }
  if (declaration.type === 'lexical_declaration' || declaration.type === 'variable_declaration') {
    return declarators(declaration).map(({ name, value }) => {
      if (value && FUNCTION_VALUES.has(value.type)) {
        return { name, kind: componentOrFunction(name, value), startLine, endLine };
      }
      return { name, kind: 'variable' as const, startLine, endLine };
    });
  }
  return [];
}

function componentOrFunction(name: string, fn: SyntaxNode): 'component' | 'function' {
  return /^[A-Z]/.test(name) && returnsJsx(fn) ? 'component' : 'function';
}

function returnsJsx(fn: SyntaxNode): boolean {
  const body = fn.childForFieldName('body');
  if (!body) return false;
  if (JSX_TYPES.has(unwrap(body).type)) return true;
  return returnValues(body).some((value) => JSX_TYPES.has(unwrap(value).type));
}

function returnValues(node: SyntaxNode, out: SyntaxNode[] = []): SyntaxNode[] {
  for (const child of node.namedChildren) {
    if (NESTED_FUNCTIONS.has(child.type)) continue;
    if (child.type === 'return_statement') {
      const value = child.namedChildren[0];
      if (value) out.push(value);
    }
    returnValues(child, out);
  }
  return out;
}

function readCalls(root: SyntaxNode): string[] {
  const names: string[] = [];
  for (const call of root.descendantsOfType('call_expression')) {
    const callee = call.childForFieldName('function');
    if (callee?.type === 'identifier') names.push(callee.text);
  }
  return names;
}

function readRenders(root: SyntaxNode): string[] {
  const names: string[] = [];
  for (const element of root.descendantsOfType(['jsx_opening_element', 'jsx_self_closing_element'])) {
    const name = element.childForFieldName('name')?.text ?? '';
    if (/^[A-Z]/.test(name)) names.push(name);
  }
  return names;
}

function readRoutes(root: SyntaxNode): string[] {
  const values: string[] = [];
  for (const pair of root.descendantsOfType('pair')) {
    const key = pair.childForFieldName('key');
    const value = pair.childForFieldName('value');
    if (key && propertyName(key) === 'path' && value?.type === 'string') values.push(unquote(value.text));
  }
  for (const attribute of root.descendantsOfType('jsx_attribute')) {
    const [name, value] = attribute.namedChildren;
    if (name?.text === 'path' && value?.type === 'string') values.push(unquote(value.text));
  }
  return values.filter((value) => ROUTE_PATTERN.test(value));
}

/** Declared names and their initializers from a lexical or variable declaration. */
function declarators(declaration: SyntaxNode): Array<{ name: string; value: SyntaxNode | null }> {
  const result: Array<{ name: string; value: SyntaxNode | null }> = [];
  for (const declarator of declaration.namedChildren) {
    if (declarator.type !== 'variable_declarator') continue;
    const name = declarator.childForFieldName('name');
    if (name?.type === 'identifier') result.push({ name: name.text, value: declarator.childForFieldName('value') });
  }
  return result;
}

function propertyName(node: SyntaxNode): string {
  return node.type === 'string' ? unquote(node.text) : node.text;
}

function unwrap(node: SyntaxNode): SyntaxNode {
  let current = node;
  while (current.type === 'parenthesized_expression' && current.namedChildren[0]) {
    current = current.namedChildren[0];
  }
  return current;
}

function unquote(text: string): string {
  return text.length >= 2 ? text.slice(1, -1) : text;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function uniqueSorted(values: string[]): string[] {
  return unique(values).sort();
}
