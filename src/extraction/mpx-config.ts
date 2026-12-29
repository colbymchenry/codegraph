import type { Node } from 'web-tree-sitter';
import { getParser } from './grammars';

interface PathLiteral {
  path: string;
  /** Opening quote, in UTF-16 units from the start of the block body. */
  offset: number;
}

interface MpxConfig {
  pages: PathLiteral[];
  components: (PathLiteral & { name: string })[];
}

function literal(node: Node): string | undefined {
  if (node.type !== 'string' && node.type !== 'template_string') return;
  const raw = node.text;
  if (raw.includes('\\') || raw.includes('${') || raw.includes('{{')) return;
  return raw.slice(1, -1);
}

function children(node: Node): Node[] {
  return node.namedChildren.filter(child => child.type !== 'comment');
}

// A spread or computed key could replace any entry. Duplicate literal keys
// invalidate only that key, even when the second value isn't static.
function fields(object?: Node): Map<string, Node | undefined> {
  const entries = new Map<string, Node | undefined>();
  if (object?.type !== 'object') return entries;
  for (const member of children(object)) {
    const shorthand = member.type === 'shorthand_property_identifier';
    const key = shorthand ? member : member.childForFieldName('key');
    if (!key) return new Map();
    const name = shorthand || key.type === 'property_identifier' ? key.text : literal(key);
    if (!name) return new Map();
    const value = shorthand ? member : member.childForFieldName('value');
    entries.set(name, entries.has(name) ? undefined : value ?? undefined);
  }
  return entries;
}

// Accept declarations followed by one export. In particular, don't follow a
// const array through imperative code that could have changed its contents.
function exportedConfig(root: Node, bindings: Map<string, Node>): Node | undefined {
  const statements = children(root).filter(s => s.type !== 'empty_statement');
  const last = statements.pop();
  if (statements.length) {
    const writes = root.descendantsOfType('assignment_expression');
    if (writes.length > (last?.type === 'expression_statement' ? 1 : 0)) return;
    const effects = ['call_expression', 'new_expression', 'update_expression', 'augmented_assignment_expression', 'unary_expression'];
    if (root.descendantsOfType(effects).length) return;
  }
  for (const statement of statements) {
    if (statement.type !== 'lexical_declaration' || statement.firstChild?.type !== 'const') return;
    for (const decl of children(statement)) {
      const key = decl.childForFieldName('name');
      const value = decl.childForFieldName('value');
      if (key?.type !== 'identifier' || !value || bindings.has(key.text) || key.text === 'module') return;
      bindings.set(key.text, value);
    }
  }
  if (last?.type === 'export_statement') return last.childForFieldName('value') ?? undefined;
  if (last?.type !== 'expression_statement') return;
  const expr = children(last)[0];
  if (expr?.type === 'assignment_expression' && expr.childForFieldName('left')?.text === 'module.exports') {
    return expr.childForFieldName('right') ?? undefined;
  }
  return;
}

/** Read JSON/JSON5 and a static subset of JS config without evaluating project code. */
export function mpxConfig(content: string, js: boolean): MpxConfig {
  const result: MpxConfig = { pages: [], components: [] };
  if (/#(?:if|elif|else|endif)\b/.test(content)) return result;
  // Give bare JSON objects the same AST shape as an exported JS object.
  const prefix = js ? '' : 'export default ';
  const tree = getParser('javascript')?.parse(prefix + content);
  if (!tree) return result;
  try {
    const root = tree.rootNode;
    if (root.hasError) return result;
    const bindings = new Map<string, Node>();
    const resolve = (value?: Node): Node | undefined => {
      if (js && (value?.type === 'identifier' || value?.type === 'shorthand_property_identifier')) {
        return bindings.get(value.text);
      }
      return value;
    };
    const config = fields(resolve(exportedConfig(root, bindings)));
    const offset = (node: Node) => node.startIndex - prefix.length;
    const pages = resolve(config.get('pages'));
    if (pages?.type === 'array') {
      for (const item of children(pages)) {
        const path = literal(item);
        if (path) result.pages.push({ path, offset: offset(item) });
      }
    }
    for (const [name, node] of fields(resolve(config.get('usingComponents')))) {
      const value = resolve(node);
      if (!value) continue;
      const path = literal(value);
      if (path) result.components.push({ name, path, offset: offset(value) });
    }
    return result;
  } finally {
    tree.delete();
  }
}
