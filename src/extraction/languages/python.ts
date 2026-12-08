import { getNodeText, getChildByField } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';
import { minOf } from '../../utils';
import type { Node as SyntaxNode } from 'web-tree-sitter';

/** A literal file path named by Python's two file-loader APIs. */
export function pythonLiteralPathImport(node: SyntaxNode, source: string): string | null {
  const fn = getChildByField(node, 'function');
  const callee = fn && getNodeText(fn, source);
  const kind = callee === 'importlib.util.spec_from_file_location' ? 'spec' : callee === 'runpy.run_path' ? 'runpy' : null;
  if (!kind) return null;
  const args = getChildByField(node, 'arguments');
  if (!args) return null;
  const positional: SyntaxNode[] = [];
  let keyword: SyntaxNode | null = null;
  for (const arg of args.namedChildren) {
    if (arg.type === 'comment') continue;
    if (arg.type === 'list_splat' || arg.type === 'dictionary_splat') return null;
    if (arg.type === 'keyword_argument') {
      const name = getChildByField(arg, 'name');
      if (name && getNodeText(name, source) === (kind === 'spec' ? 'location' : 'path_name')) {
        if (keyword) return null;
        keyword = getChildByField(arg, 'value');
        if (!keyword) return null;
      }
    } else positional.push(arg);
  }
  const position = kind === 'spec' ? 1 : 0;
  if (keyword && positional.length > position) return null;
  const value = keyword ?? positional[position];
  if (!value) return null;
  let environment: string | null = null;
  let pathValue = value;
  if (value.type === 'call') {
    const callee = getChildByField(value, 'function');
    const callArgs = getChildByField(value, 'arguments');
    if (!callee || getNodeText(callee, source) !== 'os.environ.get' || !callArgs) return null;
    const values = callArgs.namedChildren.filter((arg) => arg.type !== 'comment');
    if (values.length !== 2 || values.some((arg) => arg.type !== 'string')) return null;
    const keyText = getNodeText(values[0]!, source);
    const key = plainPythonString(keyText);
    const path = plainPythonString(getNodeText(values[1]!, source));
    if (key === null || key.length === 0 || key.includes('\0') || path === null || !path.startsWith('/')) return null;
    environment = key;
    pathValue = values[1]!;
  }
  if (pathValue.type !== 'string') return null;
  const literal = plainPythonString(getNodeText(pathValue, source));
  if (literal === null || !literal.endsWith('.py')) return null;
  const stem = literal.slice(literal.lastIndexOf('/') + 1).split('.')[0];
  return stem ? environment === null
    ? '@python-path.' + stem + '.' + kind + ':' + literal
    : '@python-path.' + stem + '.' + kind + '?' + environment.length + ':' + environment + literal
    : null;
}

/** Parse only an unprefixed, single-quoted or double-quoted plain string. */
function plainPythonString(text: string): string | null {
  const quote = text[0];
  if ((quote !== "'" && quote !== '"') || text.length < 2 ||
      text[text.length - 1] !== quote || /[\\\r\n]/.test(text.slice(1, -1)) || text.slice(1, -1).includes(quote)) return null;
  return text.slice(1, -1);
}

export const pythonExtractor: LanguageExtractor = {
  functionTypes: ['function_definition'],
  classTypes: ['class_definition'],
  methodTypes: ['function_definition'], // Methods are functions inside classes
  interfaceTypes: [],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: ['import_statement', 'import_from_statement'],
  callTypes: ['call'],
  variableTypes: ['assignment'], // Python uses assignment for variable declarations
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'parameters',
  returnField: 'return_type',
  /**
   * Python states intent in a docstring — a bare string literal as the first
   * statement of the body — not in a preceding comment, so the comment-sibling
   * walk never reached it and the prose never entered the index (#1905).
   *
   * Reads `string_content` rather than slicing quotes off the raw text: the
   * grammar already separates delimiters from body, which keeps `r`/`u`
   * prefixes and both `"""` and `'''` forms working without a regex per case.
   * Bytes and f-strings are not Python docstrings.
   */
  getBodyDocstring: (node, source) => {
    const body = node.type === 'module' ? node : getChildByField(node, 'body');
    if (!body) return undefined;
    const first = body.namedChildren.find((c) => c.type !== 'comment');
    if (!first || first.type !== 'expression_statement') return undefined;
    if (first.namedChildCount !== 1 || first.children.some((c) => c.type === ',')) return undefined;
    let literal = first.namedChild(0);
    while (literal?.type === 'parenthesized_expression') {
      literal = literal.namedChildren.find((c) => c.type !== 'comment') ?? null;
    }
    if (!literal) return undefined;
    const strings = literal.type === 'concatenated_string'
      ? literal.namedChildren.filter((c) => c.type !== 'comment') : [literal];
    let raw = '';
    for (const string of strings) {
      if (string.type !== 'string') return undefined;
      const start = string.namedChildren.find((c) => c.type === 'string_start');
      if (!start || /[bf]/i.test(getNodeText(start, source))) return undefined;
      if (!string.namedChildren.some((c) => c.type === 'string_end')) return undefined;
      const content = string.namedChildren.find((c) => c.type === 'string_content');
      if (content) raw += getNodeText(content, source);
    }
    return dedentDocstring(raw) || undefined;
  },
  getSignature: (node, source) => {
    const params = getChildByField(node, 'parameters');
    const returnType = getChildByField(node, 'return_type');
    if (!params) return undefined;
    let sig = getNodeText(params, source);
    if (returnType) {
      sig += ' -> ' + getNodeText(returnType, source);
    }
    return sig;
  },
  isAsync: (node) => {
    const prev = node.previousSibling;
    return prev?.type === 'async';
  },
  isStatic: (node) => {
    // Check for @staticmethod decorator
    const prev = node.previousNamedSibling;
    if (prev?.type === 'decorator') {
      const text = prev.text;
      return text.includes('staticmethod');
    }
    return false;
  },
  extractImport: (node, source) => {
    const importText = source.substring(node.startIndex, node.endIndex).trim();
    if (node.type === 'import_from_statement') {
      const moduleNode = node.childForFieldName('module_name');
      if (moduleNode) {
        return { moduleName: source.substring(moduleNode.startIndex, moduleNode.endIndex), signature: importText };
      }
    }
    // import_statement creates multiple imports - return null for core fallback
    return null;
  },
};

/**
 * A docstring is indented to its definition, so every line after the first
 * carries that indentation. Strip the common prefix (PEP 257's rule: the first
 * line is exempt because it starts right after the opening quotes) and drop
 * blank edges, so the stored prose reads the same as a comment-derived one.
 */
function dedentDocstring(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n').map((line) => {
    let column = 0;
    return Array.from(line, (char) => {
      const width = char === '\t' ? 8 - column % 8 : 1;
      column += width;
      return char === '\t' ? ' '.repeat(width) : char;
    }).join('');
  });
  const rest = lines.slice(1).filter((l) => l.trim().length > 0);
  const indent = rest.length === 0
    ? 0
    : minOf(rest.map((l) => l.length - l.trimStart().length));
  const out = [
    lines[0]?.trim() ?? '',
    ...lines.slice(1).map((l) => l.slice(indent).trimEnd()),
  ];
  while (out.length > 0 && out[0]!.trim() === '') out.shift();
  while (out.length > 0 && out[out.length - 1]!.trim() === '') out.pop();
  return out.join('\n');
}
