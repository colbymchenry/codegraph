/**
 * Tree-sitter Shared Helpers
 *
 * Utility functions used by the core TreeSitterExtractor and per-language extractors.
 * Extracted to a leaf module to avoid circular imports between tree-sitter.ts and languages/.
 */

import { Node as SyntaxNode } from 'web-tree-sitter';
import * as crypto from 'crypto';
import { NodeKind } from '../types';
import type { ExtractorContext } from './tree-sitter-types';

/**
 * Generate a unique node ID
 *
 * Uses a 32-character (128-bit) hash to avoid collisions when indexing
 * large codebases with many files containing similar symbols.
 *
 * The id begins with the node's kind, and the kind of a node is never
 * changed after its id is made. A walk leaves unread the edges to the kinds
 * it does not keep by that (QueryBuilder.getOutgoingEdgesToKinds), and
 * `__tests__/node-id-kind.test.ts` holds every extractor to it. A bridge
 * that makes an id of its own (`expo-module:…`) must not begin it with a
 * kind's name unless the node is of that kind: the same test holds it to that.
 */
export function generateNodeId(
  filePath: string,
  kind: NodeKind,
  name: string,
  line: number
): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${filePath}:${kind}:${name}:${line}`)
    .digest('hex')
    .substring(0, 32);
  return `${kind}:${hash}`;
}

/**
 * The first `units` characters of `text`, as `text.slice(0, units)` gives
 * them, except that the cut never leaves half of a surrogate pair. Half of one
 * is no character: the index stores a replacement mark for it, and the kernel
 * (textutil.rs slice_utf16), which cannot hold a half, stops before the pair.
 * Every length-limited piece of source text a node keeps is cut with this, so
 * both extractors keep the same text.
 */
export function sliceUnits(text: string, units: number): string {
  if (text.length <= units) return text;
  const last = text.charCodeAt(units - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? units - 1 : units);
}

/** As much of an initializer as its declaration's signature shows. */
export const INIT_SIGNATURE_CHARS = 100;

/**
 * A declaration's signature from its initializer: `= ` and the first hundred
 * characters, then `...` when the initializer is that long (the kernel's
 * init_signature). Undefined for no text.
 */
export function initSignature(text: string | undefined): string | undefined {
  if (!text) return undefined;
  return `= ${sliceUnits(text, INIT_SIGNATURE_CHARS)}${text.length >= INIT_SIGNATURE_CHARS ? '...' : ''}`;
}

/** Per-extraction identities: preserve legacy IDs unless distinct source positions collide. */
export class NodeIdAllocator {
  private firstColumns = new Map<string, number>();

  generate(filePath: string, kind: NodeKind, name: string, line: number, column: number): string {
    const id = generateNodeId(filePath, kind, name, line);
    const firstColumn = this.firstColumns.get(id);
    if (firstColumn === undefined) {
      this.firstColumns.set(id, column);
      return id;
    }
    // Columns are zero-based UTF-16 code units in both wasm and the kernel.
    // Revisiting the same declaration must still produce the same identity.
    return firstColumn === column ? id : `${id}:${column}`;
  }
}

/**
 * A node's children, one after another.
 *
 * `node.child(i)` reads the children before the i-th to reach it when they
 * are a flat run, as some thousand comment lines under one parent are, so a
 * loop over them by index takes the square of their number: a megabyte of
 * comment lines under a VB.NET module, four seconds. A cursor steps from
 * each child to the next. Leaving the loop early releases the cursor.
 */
export function* childrenOf(node: SyntaxNode): Generator<SyntaxNode, void, undefined> {
  const cursor = node.walk();
  try {
    if (!cursor.gotoFirstChild()) return;
    do {
      yield cursor.currentNode;
    } while (cursor.gotoNextSibling());
  } finally {
    cursor.delete();
  }
}

/** A node's named children, one after another (see childrenOf). */
export function* namedChildrenOf(node: SyntaxNode): Generator<SyntaxNode, void, undefined> {
  const cursor = node.walk();
  try {
    if (!cursor.gotoFirstChild()) return;
    do {
      if (cursor.nodeIsNamed) yield cursor.currentNode;
    } while (cursor.gotoNextSibling());
  } finally {
    cursor.delete();
  }
}

/**
 * Extract text from a syntax node
 */
export function getNodeText(node: SyntaxNode, source: string): string {
  return source.substring(node.startIndex, node.endIndex);
}

/**
 * Find a child node by field name
 */
export function getChildByField(node: SyntaxNode, fieldName: string): SyntaxNode | null {
  return node.childForFieldName(fieldName);
}

/**
 * Built-in/primitive type names that shouldn't create references. Shared by the
 * core type-annotation walker and the per-language ones (Dart's), so every type
 * position skips the same names.
 */
export const BUILTIN_TYPE_NAMES: ReadonlySet<string> = new Set([
  'string', 'number', 'boolean', 'void', 'null', 'undefined', 'never', 'any', 'unknown',
  'object', 'symbol', 'bigint', 'true', 'false',
  // Rust
  'str', 'bool', 'i8', 'i16', 'i32', 'i64', 'i128', 'isize',
  'u8', 'u16', 'u32', 'u64', 'u128', 'usize', 'f32', 'f64', 'char',
  // Java/C#
  'int', 'long', 'short', 'byte', 'float', 'double', 'char',
  // Go
  'int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64',
  'float32', 'float64', 'complex64', 'complex128', 'rune', 'error',
  // Scala (capitalized primitives + ubiquitous stdlib aliases)
  'Int', 'Long', 'Short', 'Byte', 'Float', 'Double', 'Boolean', 'Char', 'Unit',
  'String', 'Any', 'AnyRef', 'AnyVal', 'Nothing', 'Null',
]);

/**
 * Node types that *wrap* a declaration so a leading comment is a sibling of the
 * wrapper, not of the emitted (inner) declaration node. CodeGraph emits the
 * inner node, so before looking for its preceding comment we climb out through
 * these. Examples: `export class X {}` (export_statement), `@dec\ndef f()`
 * (decorated_definition), `const f = () => {}` (lexical_declaration →
 * variable_declarator), and each method, function or declaration of an
 * Objective-C `@implementation` (implementation_definition). Each wraps
 * exactly one declaration, so climbing can't mis-attribute a comment to a
 * sibling. (#780)
 */
const DOCSTRING_WRAPPER_TYPES = new Set([
  'export_statement', // JS/TS: export class/function/const ...
  'decorated_definition', // Python: @decorator over def/class
  'lexical_declaration', // JS/TS: const/let x = () => {}
  'variable_declaration', // JS/TS: var x = ...
  'variable_declarator', // JS/TS: the `x = () => {}` inside the declaration
  'ambient_declaration', // TS: declare ...
  'implementation_definition', // ObjC: each method, function or declaration of an @implementation
]);

/**
 * Strip comment-syntax markers from a raw comment so the stored docstring is
 * just the prose. Covers the marker styles across every supported language:
 * C-family line and block comments and their doc variants, Rust/Swift/Kotlin
 * triple-slash and bang doc lines, hash lines (Python/Ruby/shell), Lua/Luau
 * line and long-bracket comments, and Pascal brace and paren-star comments.
 * (#780)
 *
 * Paired block delimiters are stripped only when the comment OPENS with one,
 * so a line comment that merely happens to END with a closing delimiter is
 * never truncated. The per-line markers are anchored at line start, so
 * they're safe to apply to any comment.
 */
function cleanCommentMarkers(comment: string): string {
  let c = comment.trim();
  if (c.startsWith('/*')) c = c.replace(/^\/\*+!?/, '').replace(/\*+\/$/, '');
  else if (c.startsWith('--[')) c = c.replace(/^--\[=*\[/, '').replace(/\]=*\]$/, '');
  else if (c.startsWith('(*')) c = c.replace(/^\(\*/, '').replace(/\*\)$/, '');
  else if (c.startsWith('{')) c = c.replace(/^\{/, '').replace(/\}$/, '');
  return c
    .replace(/^\/\/[/!]?\s?/gm, '') // // , and Rust/Swift doc lines /// //!
    .replace(/^--\s?/gm, '') //        Lua/Luau line comments
    .replace(/^#\s?/gm, '') //         Python/Ruby/shell line comments
    .replace(/^%+\s?/gm, '') //        Erlang line comments (% / %% / %%%)
    .replace(/^\s*\*\s?/gm, '') //     block-comment continuation (* foo)
    .trim();
}

/**
 * Number of ARGUMENTS in an `args` node — its named children minus comments.
 *
 * tree-sitter reports `comment` as a NAMED child, so a comment written at the
 * top level of a parameter or argument list (`f(A, % why\n B)`) inflates a
 * plain `namedChildCount`. Anywhere that count is an arity — and arity is part
 * of an Erlang function's identity (#1610) — the comment must not be counted.
 */
export function namedArgCount(argsNode: SyntaxNode | null | undefined): number {
  if (!argsNode) return 0;
  return argsNode.namedChildren.filter((c) => c.type !== 'comment').length;
}

/** A parent's named children and where each node sits among them, per syntax tree. */
interface NamedSiblings {
  children: SyntaxNode[];
  indexById: Map<number, number>;
}
// Keyed by the tree object, so it lives as long as the parse it describes.
const NAMED_CHILDREN_CACHE = new WeakMap<object, Map<number, NamedSiblings>>();

function namedSiblingsOf(node: SyntaxNode): NamedSiblings | null {
  const parent = node.parent;
  if (!parent) return null;
  let byParent = NAMED_CHILDREN_CACHE.get(parent.tree);
  if (!byParent) {
    byParent = new Map();
    NAMED_CHILDREN_CACHE.set(parent.tree, byParent);
  }
  let entry = byParent.get(parent.id);
  if (!entry) {
    const children = parent.namedChildren;
    const indexById = new Map<number, number>();
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child) indexById.set(child.id, i);
    }
    entry = { children, indexById };
    byParent.set(parent.id, entry);
  }
  return entry;
}

function isCommentNode(node: SyntaxNode): boolean {
  return (
    node.type === 'comment' ||
    node.type === 'line_comment' ||
    node.type === 'block_comment' ||
    node.type === 'documentation_comment'
  );
}

/**
 * Get the docstring/comment preceding a node
 *
 * `stepOver` lists node types that may stand between the comments and the
 * declaration without ending the run: Dart's annotations, in `/// Builds it.`
 * `@override` `Widget build(…)`. They are not part of the docstring, and the
 * comments on either side of one join as if it weren't there. Default: none.
 *
 * `skipTrailing` leaves out the comments the run opens with that belong to
 * the line above: one written after code on its line (`const n = 4 // four.`),
 * and any that begins on the line such a comment ends. Go reads them as that
 * line's comment, never the next declaration's doc. Default: off.
 *
 * `skipDetached` keeps only the comments that end on the line right above the
 * declaration, together with the ones written on the lines just before them:
 * a blank line ends the docstring, and a comment that ends on the
 * declaration's own line documents nothing. That is Go's doc comment, the one
 * go doc shows. Default: off.
 *
 * `skipDirectives` leaves the comment directives Go tools read, like
 * `//go:embed static` or `//nolint:errcheck`, out of the docstring's text, as
 * go doc does. They still count as comments when the other options decide
 * where the docstring starts. Default: off.
 */
export function getPrecedingDocstring(
  node: SyntaxNode,
  source: string,
  stepOver: readonly string[] = [],
  skipTrailing = false,
  skipDetached = false,
  skipDirectives = false
): string | undefined {
  // Climb out of any wrapper(s) so a comment preceding the WHOLE construct
  // (export-, decorator-, or const-arrow-wrapped) is reachable as a sibling.
  // The emitted node's own `previousNamedSibling` is empty (export/const) or a
  // decorator (Python) in those cases, so without this the docstring was
  // dropped. (#780)
  let anchor = node;
  while (anchor.parent && DOCSTRING_WRAPPER_TYPES.has(anchor.parent.type)) {
    anchor = anchor.parent;
  }

  // Read the parent's named children once rather than stepping back with
  // previousNamedSibling, which rescans the parent's children for every step
  // (the square of a long comment run).
  const comments: SyntaxNode[] = [];
  const siblings = namedSiblingsOf(anchor);
  const at = siblings?.indexById.get(anchor.id);
  if (siblings && at !== undefined) {
    for (let i = at - 1; i >= 0; i--) {
      const sibling = siblings.children[i];
      if (!sibling) continue;
      if (isCommentNode(sibling)) {
        comments.push(sibling);
      } else if (!stepOver.includes(sibling.type)) {
        break;
      }
    }
    comments.reverse();
  }

  let first = 0;
  if (skipTrailing) {
    let endRow = -1;
    for (const comment of comments) {
      const trails =
        first === 0 ? followsCodeOnItsLine(comment, source) : comment.startPosition.row === endRow;
      if (!trails) break;
      endRow = comment.endPosition.row;
      first++;
    }
  }
  if (skipDetached) {
    // Walk back from the declaration: the last comment must end on the line
    // above it, and each one before joins while it ends on the line the next
    // one starts, or the line before that.
    let start = comments.length;
    if (start > first && comments[start - 1]!.endPosition.row + 1 === anchor.startPosition.row) {
      start--;
      while (start > first && comments[start - 1]!.endPosition.row + 1 >= comments[start]!.startPosition.row) {
        start--;
      }
    }
    first = start;
  }
  const docComments = comments
    .slice(first)
    .filter((c) => !skipDirectives || !isDirective(getNodeText(c, source)));
  if (docComments.length === 0) return undefined;

  // Strip each comment's syntax markers (language-aware), then join.
  return docComments
    .map((c) => cleanCommentMarkers(getNodeText(c, source)))
    .join('\n')
    .trim();
}

/**
 * Whether a comment is a directive Go tools read, which go doc leaves out of a
 * doc comment's text (go/ast's isDirective): a `//` comment with no space
 * after the slashes that is `//line `, `//extern ` or `//export ` followed by
 * text, or that opens with a lowercase word, a colon and a lowercase letter or
 * digit, like `//go:embed static` or `//nolint:errcheck`.
 */
function isDirective(comment: string): boolean {
  if (!comment.startsWith('//')) return false;
  const text = comment.slice(2);
  return /^(?:line|extern|export) /.test(text) || /^[a-z0-9]+:[a-z0-9]/.test(text);
}

/** Whether code comes before `node` on the line it starts on. */
function followsCodeOnItsLine(node: SyntaxNode, source: string): boolean {
  let i = node.startIndex;
  while (i > 0 && (source[i - 1] === ' ' || source[i - 1] === '\t')) i--;
  return i > 0 && source[i - 1] !== '\n' && source[i - 1] !== '\r';
}

/** Import node + unresolved `imports` ref for a file named by a static path (Nix `import`, Bash `source`). */
export function emitFileImport(ctx: ExtractorContext, importPath: string, anchorNode: SyntaxNode, source: string): void {
  const impNode = ctx.createNode('import', importPath, anchorNode, {
    signature: sliceUnits(getNodeText(anchorNode, source).trim(), 100),
  });

  if (impNode && ctx.nodeStack.length > 0) {
    const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
    if (fromNodeId) {
      ctx.addUnresolvedReference({
        fromNodeId,
        referenceName: importPath,
        referenceKind: 'imports',
        line: anchorNode.startPosition.row + 1,
        column: anchorNode.startPosition.column,
      });
    }
  }
}
