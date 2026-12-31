import { getNodeText, getChildByField, childrenOf, namedChildrenOf } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';
import { hasFlowPragma } from '../grammars';
import type { Node as SyntaxNode, Tree } from 'web-tree-sitter';

/**
 * Whether a class member is written `static`: its own `static` keyword, never
 * a member named `static()`. Shared by the TypeScript and JavaScript
 * extractors, which parse class bodies alike.
 */
export function hasStaticModifier(node: SyntaxNode): boolean {
  for (const child of childrenOf(node)) {
    if (child.type === 'static') return true;
  }
  return false;
}

/**
 * A TS/JS class field (`public_field_definition` / `field_definition`) is a
 * METHOD only when its value is callable — an arrow function, a function
 * expression, or a HOF call wrapping one (`onScroll = throttle(() => {…})`),
 * exactly mirroring what `resolveBody` below knows how to walk. Everything
 * else (`public fonts: Fonts;`, `count = 0`, `static defaults = {…}`) is a
 * PROPERTY. Previously every field extracted as method-kind (#808), which
 * misrepresented class shape and defeated kind-based filtering — the reason
 * #756's function-ref resolution had to restrict TS/JS bare identifiers to
 * function targets.
 */
export function classifyTsClassMember(node: SyntaxNode): 'method' | 'property' {
  if (node.type !== 'public_field_definition' && node.type !== 'field_definition') {
    return 'method'; // method_definition, getters/setters — untouched
  }
  for (const child of namedChildrenOf(node)) {
    if (!child) continue;
    if (child.type === 'arrow_function' || child.type === 'function_expression') {
      return 'method';
    }
    if (child.type === 'call_expression') {
      const args = getChildByField(child, 'arguments');
      if (args) {
        for (const arg of namedChildrenOf(args)) {
          if (arg && (arg.type === 'arrow_function' || arg.type === 'function_expression')) {
            return 'method';
          }
        }
      }
    }
  }
  return 'property';
}

/**
 * Flow's own syntax, blanked to spaces (offsets survive) so a Flow file reads
 * as TSX: exact object types `{| a: T |}`, a maybe type's `?` (`x: ?string`,
 * `Array<?T>`), an inexact object's `...`, `import typeof`, `opaque type`. Only files with the `@flow`
 * pragma — the ones `detectLanguage` sends here from `.js`.
 */
export function blankFlowSyntax(source: string, filePath?: string): string {
  if (!filePath || !/\.(?:jsx?|mjs|cjs)$/.test(filePath) || !hasFlowPragma(source)) return source;
  return source
    .replace(/\{\|/g, '{ ')
    .replace(/\|\}/g, ' }')
    .replace(/([:<,]\s*)\?(?=[\w$({[])/g, '$1 ')
    .replace(/\bimport\s+typeof\b/g, (m) => 'import' + ' '.repeat(m.length - 'import'.length))
    .replace(/\bopaque(?=\s+type\b)/g, '      ')
    // An inexact object type's bare `...` (`{a: T, ...}`) — never a value spread.
    .replace(/\.\.\.(?=\s*[},])/g, '   ');
}

/** Whether the file writes `export type *` anywhere: most files don't, and skip the rest. */
const EXPORT_TYPE_STAR_HINT = /export\s+type\s*\*/;
/**
 * `export type *` where a statement starts (a line's first word, or after `;`,
 * `{`, `}` or the end of a block comment), followed by `from` or `as`.
 */
const EXPORT_TYPE_STAR = /(^|[;{}]|\*\/)([ \t]*export\s+)type(?=\s*\*\s*(?:from|as)\b)/gm;

/**
 * TypeScript 5.0's type-only re-export of a whole module, `export type * from
 * './types'` and `export type * as ns from './types'`, with its `type` blanked
 * to spaces (offsets survive), so it reads as the `export *` it is to the
 * graph. The grammar has no rule for it (nor does upstream's): `type` parsed
 * as an error, so a barrel of re-exports was reported as producing no symbols
 * and counted by `codegraph status` as a file it could not parse, and the
 * kernel handed every such file to the wasm parser (#2474). Only a statement
 * start is blanked, so a mention in a comment or a doc keeps its text. The
 * import resolver reads the statement as written, `type` included, from the
 * file itself (`extractReExports`), and so does the import node the statement
 * makes ({@link blanksExportTypeStar}). Applied before both engines parse (the
 * kernel's preParse hoist), so they agree.
 */
export function blankExportTypeStar(source: string): string {
  if (!EXPORT_TYPE_STAR_HINT.test(source)) return source;
  return source.replace(EXPORT_TYPE_STAR, '$1$2    ');
}

/**
 * Whether {@link blankExportTypeStar} blanks anything in `source`. Such a
 * file's re-exports keep their statements as written in the graph, `type`
 * included (`reExportAsWritten`).
 */
export function blanksExportTypeStar(source: string): boolean {
  return EXPORT_TYPE_STAR_HINT.test(source) && blankExportTypeStar(source) !== source;
}

/** Whether the file may write a variance annotation: most files don't, and skip the scan. */
const VARIANCE_HINT = /[<,]\s*(?:const\s+)?(?:in|out)\s+[A-Za-z_$]/;
/**
 * The head of a declaration whose type parameters may carry variance
 * annotations (a class, an interface or a type alias, and a function, where
 * TypeScript reports them but the code is still code), where a statement
 * starts (a line's first word, or after `;`, `{`, `}` or the end of a block
 * comment), up to the `<` that opens the type parameters.
 */
const VARIANCE_HEAD = /(?:^|[;{}]|\*\/)[ \t]*(?:(?:export|default|declare|abstract|async)\s+)*(?:interface|class|type|function\*?)\s+[A-Za-z_$][\w$]*\s*</gm;
/** A word of a type parameter: a modifier or its name. */
const TYPE_PARAMETER_WORD = /[A-Za-z_$][\w$]*/y;
/** Most characters read for one type parameter list; a real one is far shorter. */
const MAX_TYPE_PARAMETERS_SPAN = 8000;

/**
 * TypeScript 4.7's variance annotations on a type parameter (`interface
 * Effect<out A, in E>`, `class Box<in out T>`, `type Sink<const in T>`) with
 * each `in` and `out` blanked to spaces, offsets kept. The grammar has no rule
 * for them (upstream tree-sitter-typescript#370): the modifier parsed as an
 * error, and although the declaration itself was still read, references later
 * in a file with many of them were lost, and the kernel handed every such file
 * to the wasm parser (#3276). Variance changes nothing the graph records, so
 * the list reads as `<A, E>` to both engines (the kernel's preParse hoist).
 *
 * Only the type parameter list of a declaration that starts a statement is
 * read, so prose in a comment, a string or JSX text (`in, out there,`) keeps
 * its words. Within a list a parameter's last word is its name
 * (`<in out>` declares `out`, contravariant) and `const` stays, which the
 * grammar reads.
 */
export function blankVarianceAnnotations(source: string): string {
  if (!VARIANCE_HINT.test(source)) return source;
  const blanks: Array<[number, number]> = [];
  VARIANCE_HEAD.lastIndex = 0;
  for (let head = VARIANCE_HEAD.exec(source); head; head = VARIANCE_HEAD.exec(source)) {
    collectVarianceWords(source, VARIANCE_HEAD.lastIndex, blanks);
  }
  if (blanks.length === 0) return source;
  blanks.sort((a, b) => a[0] - b[0]);
  let out = '';
  let at = 0;
  for (const [start, end] of blanks) {
    if (start < at) continue;
    out += source.slice(at, start) + ' '.repeat(end - start);
    at = end;
  }
  return out + source.slice(at);
}

/**
 * The `in` and `out` modifiers of the type parameter list that opens just
 * before `from`, as spans to blank. Stops at the list's closing `>`, or at
 * the first sign that it was not a list (a stray closer, a `;`).
 */
function collectVarianceWords(source: string, from: number, blanks: Array<[number, number]>): void {
  const end = Math.min(source.length, from + MAX_TYPE_PARAMETERS_SPAN);
  let angle = 1; // depth in <…>
  let other = 0; // depth in (…), […] and {…} of a constraint or a default
  let atParameter = true;
  let i = from;
  while (i < end && angle > 0) {
    const ch = source[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i++; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      const eol = source.indexOf('\n', i);
      i = eol < 0 ? end : eol + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      i = close < 0 ? end : close + 2;
      continue;
    }
    if (atParameter) {
      atParameter = false;
      i = varianceWordsOfParameter(source, i, end, blanks);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < end && source[j] !== ch) j += source[j] === '\\' ? 2 : 1;
      i = j + 1;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') other++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (other === 0) return;
      other--;
    } else if (other === 0) {
      if (ch === ';') return;
      if (ch === '<') angle++;
      else if (ch === '>' && source[i - 1] !== '=') angle--;
      else if (ch === ',' && angle === 1) atParameter = true;
    }
    i++;
  }
}

/**
 * Reads the words a type parameter starts with at `at` (`in out T`, `const
 * T`, `T`) and records each `in` and `out` before the last one, which is
 * the parameter's name. Returns where the name ends, or `at` when no word
 * starts there.
 */
function varianceWordsOfParameter(source: string, at: number, end: number, blanks: Array<[number, number]>): number {
  const words: Array<[number, number, string]> = [];
  let i = at;
  while (i < end) {
    TYPE_PARAMETER_WORD.lastIndex = i;
    const word = TYPE_PARAMETER_WORD.exec(source)?.[0];
    // `extends` after a word is the constraint: the word before it is the name.
    if (!word || (word === 'extends' && words.length > 0)) break;
    words.push([i, i + word.length, word]);
    i += word.length;
    let next = i;
    while (next < end && /\s/.test(source[next]!)) next++;
    if (next === i) break;
    i = next;
  }
  if (words.length === 0) return at;
  for (const [start, stop, word] of words.slice(0, -1)) {
    if (word === 'in' || word === 'out') blanks.push([start, stop]);
  }
  return words[words.length - 1]![1];
}

const enum ExportScope {
  Local = 0,
  Explicit = 1,
  Ambient = 2,
}

const EXPORT_SCOPES = new WeakMap<Tree, Map<number, ExportScope>>();

/** The export context this node passes to its children. */
function exportScopeOf(node: SyntaxNode | null): ExportScope {
  if (!node || node.type === 'program') return ExportScope.Local;

  const tree = node.tree;
  let scopes = EXPORT_SCOPES.get(tree);
  if (!scopes) EXPORT_SCOPES.set(tree, (scopes = new Map()));
  const known = scopes.get(node.id);
  if (known !== undefined) return known;

  // Declarations nested in parameter defaults share most of their ancestors.
  // Resolve each new stretch once, keeping only node IDs and flags per tree.
  const path = [node];
  let scope = ExportScope.Local;
  for (let current = node.parent; current; current = current.parent) {
    const inherited = scopes.get(current.id);
    if (inherited !== undefined) {
      scope = inherited;
      break;
    }
    if (current.type === 'program') break;
    path.push(current);
  }

  // A block can clear an inherited ambient export. An explicit export still
  // applies, and an inner ambient declaration can introduce ambient exports.
  for (let i = path.length - 1; i >= 0; i--) {
    const current = path[i]!;
    switch (current.type) {
      case 'export_statement':
        scope |= ExportScope.Explicit;
        break;
      case 'statement_block':
        if ((scope & ExportScope.Ambient) && hasExportDeclaration(current)) {
          scope &= ~ExportScope.Ambient;
        }
        break;
      case 'ambient_declaration':
        if (isAmbientExportContainer(current)) scope |= ExportScope.Ambient;
        break;
    }
    scopes.set(current.id, scope);
  }
  return scope;
}

/**
 * Whether `node` is declared in a `declare module 'x' { … }` or `declare
 * global { … }` body, which exports it without an `export` keyword.
 *
 * This is TypeScript's own rule: the binder makes an ambient module body an
 * export context unless the body holds an export declaration (`export {…}`,
 * `export * from`, `export =`, `export default x`), and a namespace nested in
 * one is ambient too. What such a body declares belongs to that module or to
 * the global scope, not to this file (`interface Window`, chart.js's
 * `PluginOptionsByType`): other files reach it through them, and so does the
 * library whose type it extends. `declare namespace X` is not one: in a module
 * file, X belongs to that file. Mirrored in the kernel (tsjs/mod.rs
 * `is_ambient_export`).
 */
export function isAmbientExport(node: SyntaxNode): boolean {
  return (exportScopeOf(node.parent) & ExportScope.Ambient) !== 0;
}

function isAmbientExportContainer(node: SyntaxNode): boolean {
  // `declare global` is the keyword and a bare block, with no field names.
  for (const child of childrenOf(node)) {
    if (child.type === 'global') return true;
  }
  const declared = node.namedChild(0);
  return declared?.type === 'module' && getChildByField(declared, 'name')?.type === 'string';
}

/** A statement in `block` that exports by name or by assignment, not by declaring. */
function hasExportDeclaration(block: SyntaxNode): boolean {
  for (const statement of namedChildrenOf(block)) {
    if (statement?.type === 'export_statement' && !getChildByField(statement, 'declaration')) return true;
  }
  return false;
}

/** A TypeScript declaration file: `.d.ts`, `.d.mts`, `.d.cts`. */
const DECLARATION_FILE = /\.d\.[cm]?ts$/i;

/**
 * Whether a bodiless `function_signature` is a function's declaration rather
 * than an overload of an implementation that follows it, and one a name or
 * an import reaches.
 *
 * TypeScript writes a function without a body in two places. Before the
 * implementation it overloads (`function f(a: number): void;`, then `function
 * f(a) {…}`), and there the implementation is the function's node. In an
 * ambient context nothing follows, and the signature is all the declaration
 * there is: a `declare function`, a function in a `declare global` body, a
 * declaration file's own functions, which are ambient with or without
 * `declare`, and a function a declaration file's `declare module 'x'` body
 * declares, which an import of `x` reaches (see resolution/ambient-modules).
 * Without a node, `import { convertToHtml } from 'mammoth'` had nothing to
 * bind to. Two are left out: a namespace's function is only ever reached
 * through the namespace (`semver.compare`, `vscode.window.showMessage`), which
 * the index doesn't model, so on its own it is only a bare name for unrelated
 * calls to land on; and a `declare module` body in an ordinary module file
 * augments the package's own module, whose functions the import means.
 * Mirrored in the kernel (tsjs/mod.rs `is_ambient_function_signature`).
 */
export function isAmbientFunctionSignature(node: SyntaxNode, filePath: string): boolean {
  if (node.type !== 'function_signature') return false;
  const declarationFile = DECLARATION_FILE.test(filePath);
  let ambient = false;
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'internal_module') return false;
    if (current.type === 'module') {
      // `declare module 'x'`; `module Foo {}` is a namespace.
      if (getChildByField(current, 'name')?.type !== 'string') return false;
      return declarationFile;
    }
    if (current.type === 'ambient_declaration') ambient = true;
  }
  return ambient || declarationFile;
}

export const typescriptExtractor: LanguageExtractor = {
  preParse: (source, filePath) => blankVarianceAnnotations(blankExportTypeStar(blankFlowSyntax(source, filePath))),
  reExportAsWritten: blanksExportTypeStar,
  functionTypes: ['function_declaration', 'generator_function_declaration', 'arrow_function', 'function_expression', 'generator_function'],
  isAmbientFunction: isAmbientFunctionSignature,
  // `class` is a class expression, `register(class Widget extends Base {…})`:
  // a named one is a class with its members and supertypes (#2499), and an
  // anonymous one is passed over (TreeSitterExtractor.isClassTypeNode).
  classTypes: ['class_declaration', 'abstract_class_declaration', 'class'],
  // `method_signature` is the interface/type-literal form of a method; without it
  // an interface's members never enter the graph, so a `.d.ts` platform API has
  // no declaration node for call sites to attach to (#1638). Java/C# don't need
  // an equivalent — their grammars reuse `method_declaration`.
  methodTypes: ['method_definition', 'public_field_definition', 'method_signature', 'abstract_method_signature'],
  classifyMethodNode: classifyTsClassMember,
  // The interface counterpart of `public_field_definition`. It carries no value,
  // so it is always a property and never needs classifyMethodNode.
  propertyTypes: ['property_signature'],
  interfaceTypes: ['interface_declaration'],
  structTypes: [],
  enumTypes: ['enum_declaration'],
  enumMemberTypes: ['property_identifier', 'enum_assignment'],
  typeAliasTypes: ['type_alias_declaration'],
  importTypes: ['import_statement'],
  callTypes: ['call_expression'],
  variableTypes: ['lexical_declaration', 'variable_declaration'],
  nameField: 'name',
  bodyField: 'body',
  resolveBody: (node, bodyField) => {
    // public_field_definition (arrow function class fields) nest the body inside
    // an arrow_function or function_expression child:
    //   public_field_definition → arrow_function → body (statement_block)
    // Also handles wrapper patterns like: field = withBatchedUpdates((e) => { ... })
    //   public_field_definition → call_expression → arguments → arrow_function → body
    if (node.type === 'public_field_definition') {
      for (const child of namedChildrenOf(node)) {
        if (!child) continue;
        if (child.type === 'arrow_function' || child.type === 'function_expression') {
          return getChildByField(child, bodyField);
        }
        // Check inside call_expression arguments (HOF wrappers like throttle, debounce)
        if (child.type === 'call_expression') {
          const args = getChildByField(child, 'arguments');
          if (args) {
            for (const arg of namedChildrenOf(args)) {
              if (arg && (arg.type === 'arrow_function' || arg.type === 'function_expression')) {
                return getChildByField(arg, bodyField);
              }
            }
          }
        }
      }
    }
    return null;
  },
  paramsField: 'parameters',
  returnField: 'return_type',
  getSignature: (node, source) => {
    const params = getChildByField(node, 'parameters');
    const returnType = getChildByField(node, 'return_type');
    if (!params) return undefined;
    let sig = getNodeText(params, source);
    if (returnType) {
      sig += ': ' + getNodeText(returnType, source).replace(/^:\s*/, '');
    }
    return sig;
  },
  getVisibility: (node) => {
    for (const child of childrenOf(node)) {
      if (child?.type === 'accessibility_modifier') {
        const text = child.text;
        if (text === 'public') return 'public';
        if (text === 'private') return 'private';
        if (text === 'protected') return 'protected';
      }
    }
    return undefined;
  },
  isExported: (node) => {
    // At file scope, declarations and their variable initializers can answer
    // without a cache. Variable wrappers do not change either export flag.
    for (let parent = node.parent; parent; parent = parent.parent) {
      switch (parent.type) {
        case 'variable_declarator':
        case 'lexical_declaration':
        case 'variable_declaration':
          continue;
        case 'export_statement':
          return true;
        case 'program':
          return false;
        default:
          return exportScopeOf(parent) !== ExportScope.Local;
      }
    }
    return false;
  },
  isAsync: (node) => {
    for (const child of childrenOf(node)) {
      if (child?.type === 'async') return true;
    }
    return false;
  },
  isStatic: hasStaticModifier,
  isConst: (node) => {
    // For lexical_declaration, check if it's 'const' or 'let'
    // For variable_declaration, it's always 'var'
    if (node.type === 'lexical_declaration') {
      for (const child of childrenOf(node)) {
        if (child?.type === 'const') return true;
      }
    }
    return false;
  },
  extractImport: (node, source) => {
    const sourceField = node.childForFieldName('source');
    if (sourceField) {
      const moduleName = source.substring(sourceField.startIndex, sourceField.endIndex).replace(/['"]/g, '');
      if (moduleName) {
        return { moduleName, signature: source.substring(node.startIndex, node.endIndex).trim() };
      }
    }
    return null;
  },
};
