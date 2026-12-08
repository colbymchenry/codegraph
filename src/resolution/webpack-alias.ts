/** Read statically written Webpack aliases without executing a project's config. */
import * as path from 'path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getParser } from '../extraction/grammars';
import type { ResolutionContext } from './types';

const aliasesByContext = new WeakMap<ResolutionContext, Map<string, Map<string, string>>>();

export function clearWebpackAliasMemo(context: ResolutionContext): void {
  aliasesByContext.delete(context);
}

/** Accept a simple quoted path; dynamic and escaped expressions remain unresolved. */
function literal(node: SyntaxNode | null): string | null {
  if (!node || node.type !== 'string') return null;
  const text = node.text;
  const value = text.slice(1, -1);
  return /^[A-Za-z0-9_@./$-]+$/.test(value) ? value : null;
}

function field(object: SyntaxNode | null, name: string): SyntaxNode | null {
  if (!object || object.type !== 'object') return null;
  let found: SyntaxNode | null = null;
  for (const pair of object.namedChildren) {
    // A spread or computed member can overwrite the field at runtime.
    if (pair.type !== 'pair') return null;
    const key = pair.childForFieldName('key');
    const text = key?.type === 'property_identifier' ? key.text : literal(key);
    if (text === null) return null;
    if (text === name) {
      if (found) return null;
      found = pair.childForFieldName('value');
    }
  }
  return found;
}

function readAliases(source: string): Map<string, string> {
  const result = new Map<string, string>();
  const parser = getParser('javascript');
  if (!parser) return result;
  const tree = parser.parse(source);
  if (!tree) return result;
  try {
    const statements = tree.rootNode.namedChildren.filter((node) => node.type !== 'comment');
    // Accept only a direct export, optionally preceded by a single immutable
    // binding of Node's path module. Other statements may mutate the export.
    if (tree.rootNode.hasError || statements.length < 1 || statements.length > 2) return result;
    let pathBinding: string | null = null;
    if (statements.length === 2) {
      const decl = statements[0]!;
      const variable = decl.namedChildren[0];
      const value = variable?.childForFieldName('value');
      const args = value?.childForFieldName('arguments')?.namedChildren ?? [];
      if (decl.type !== 'lexical_declaration' || !decl.text.startsWith('const ') || decl.namedChildren.length !== 1 ||
          variable?.type !== 'variable_declarator' || variable.childForFieldName('name')?.type !== 'identifier' ||
          value?.type !== 'call_expression' || value.childForFieldName('function')?.text !== 'require' ||
          args.length !== 1 || literal(args[0]!) !== 'path') return result;
      pathBinding = variable.childForFieldName('name')!.text;
    }
    for (const statement of [statements[statements.length - 1]!]) {
      const assignment = statement.type === 'expression_statement' ? statement.namedChildren[0] : null;
      if (assignment?.type !== 'assignment_expression' || assignment.childForFieldName('left')?.text !== 'module.exports') continue;
      const alias = field(field(assignment.childForFieldName('right'), 'resolve'), 'alias');
      if (!alias || alias.type !== 'object') continue;
      for (const pair of alias.namedChildren) {
        if (pair.type !== 'pair') return new Map();
        const keyNode = pair.childForFieldName('key');
        const key = keyNode?.type === 'property_identifier' ? keyNode.text : literal(keyNode);
        const value = pair.childForFieldName('value');
        if (!key) return new Map();
        // The last duplicate property wins, even when its value is dynamic.
        result.delete(key);
        if (!value || value.type !== 'call_expression') continue;
        const fn = value.childForFieldName('function');
        const args = value.childForFieldName('arguments')?.namedChildren ?? [];
        if (fn?.type !== 'member_expression' || !['resolve', 'join'].includes(fn.childForFieldName('property')?.text ?? '')) continue;
        const receiver = fn.childForFieldName('object');
        const required = receiver?.childForFieldName('arguments')?.namedChildren ?? [];
        const directPath = receiver?.type === 'call_expression' && receiver.childForFieldName('function')?.text === 'require' &&
          required.length === 1 && literal(required[0]!) === 'path';
        const boundPath = receiver?.type === 'identifier' && pathBinding !== null && receiver.text === pathBinding;
        if ((!directPath && !boundPath) || args[0]?.text !== '__dirname' || args.length < 2) continue;
        const parts = args.slice(1).map(literal);
        if (parts.some((part) => part === null || part.startsWith('/'))) continue;
        result.set(key, path.join(...parts as string[]));
      }
    }
  } finally {
    tree.delete();
  }
  return result;
}

/** A local path for the nearest simple CommonJS Webpack alias, or null. */
export function webpackAliasTarget(specifier: string, fromFile: string, context: ResolutionContext): string | null {
  let memo = aliasesByContext.get(context);
  if (!memo) { memo = new Map(); aliasesByContext.set(context, memo); }
  let dir = path.posix.dirname(fromFile.replace(/\\/g, '/'));
  if (dir === '.') dir = '';
  for (;;) {
    for (const name of ['webpack.config.js', 'webpack.config.cjs']) {
      const file = dir ? `${dir}/${name}` : name;
      context.noteModuleConfigFile?.(file);
      let aliases = memo.get(file);
      if (!aliases) {
        const source = context.readFile(file);
        aliases = source ? readAliases(source) : new Map();
        memo.set(file, aliases);
      }
      const matches = [...aliases.keys()].filter((key) => key.endsWith('$') ? specifier === key.slice(0, -1) : specifier === key || specifier.startsWith(`${key}/`));
      matches.sort((a, b) => b.length - a.length);
      const key = matches[0];
      if (key) {
        const prefix = key.endsWith('$') ? key.slice(0, -1) : key;
        return path.resolve(context.getProjectRoot(), dir, aliases.get(key)!, `.${specifier.slice(prefix.length)}`);
      }
    }
    if (!dir) break;
    const parent = path.posix.dirname(dir);
    dir = parent === '.' ? '' : parent;
  }
  return null;
}
