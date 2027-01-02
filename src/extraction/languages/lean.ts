import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField, sliceUnits } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';
import type { NodeKind } from '../../types';

/**
 * Lean 4 (`.lean`) extraction over Julian/tree-sitter-lean (MIT, ABI 15,
 * external scanner). The grammar is experimental: most files parse clean,
 * some notation (e.g. `≥` in term position) yields ERROR nodes, and
 * extraction simply works around those subtrees.
 *
 * Shapes that drive this extractor:
 * - Every declaration is a `declaration` wrapper around one of `def`,
 *   `theorem`, `abbrev`, `structure` (also `class`), `inductive`,
 *   `instance`, `axiom`, `opaque`, with optional `decl_modifiers`
 *   (`private`, …) as a sibling inside the wrapper. All are claimed here.
 * - `namespace Foo` / `end Foo` are siblings of the declarations they
 *   scope, not parents, so the namespace stack is tracked here (reset at
 *   the `module` root) and folded into qualified names (`A64.decode`).
 * - A call is an `app` node (`fn`/`arg`, curried: `f x y` nests). The
 *   innermost `app` whose `fn` is an identifier mints the `calls`
 *   reference; arguments are walked for nested calls. Bare identifiers
 *   (a function passed as a value, a tactic name) mint nothing.
 * - Proof bodies (`by …`) are walked like term bodies: tactic blocks
 *   apply lemmas, and those applications are real dependencies a
 *   `callers` query should find. `example`/`#check` and other commands
 *   mint no node; applications inside them still reference from the file.
 */

const DECL_KINDS: Record<string, NodeKind> = {
  def: 'function',
  theorem: 'function',
  abbrev: 'type_alias',
  structure: 'struct',
  inductive: 'enum',
  instance: 'variable',
  axiom: 'constant',
  opaque: 'constant',
};

/** Namespace stack for the file being extracted; reset at the root. */
let namespaces: string[] = [];

function collapse(text: string, cap = 240): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return sliceUnits(flat, cap);
}

/** Signature: the declaration head, up to `:=` or `where`. */
function signatureOf(node: SyntaxNode, source: string): string {
  const text = getNodeText(node, source);
  const cut = text.search(/:=|\bwhere\b|\n\s*\|/);
  return collapse(cut >= 0 ? text.slice(0, cut) : text);
}

function docstringOf(node: SyntaxNode, source: string): string | undefined {
  const prev = node.previousNamedSibling;
  if (prev?.type !== 'doc_comment') return undefined;
  const text = getNodeText(prev, source)
    .replace(/^\/--/, '')
    .replace(/-\/$/, '')
    .trim();
  return text || undefined;
}

function isPrivate(wrapper: SyntaxNode, source: string): boolean {
  const mods = wrapper.namedChildren.find((c) => c.type === 'decl_modifiers');
  return mods ? /\bprivate\b/.test(getNodeText(mods, source)) : false;
}

function qualified(name: string): string {
  return namespaces.length ? `${namespaces.join('.')}.${name}` : name;
}

/** Identifiers named in a type subtree, as `references` from the declaration. */
function emitTypeRefs(ctx: ExtractorContext, fromId: string, typeNode: SyntaxNode | null): void {
  if (!typeNode) return;
  const names = new Set<string>();
  const walk = (n: SyntaxNode, depth: number): void => {
    if (depth > 10) return;
    if (n.type === 'identifier') {
      const name = getNodeText(n, ctx.source);
      if (name) names.add(name);
      return;
    }
    for (const child of n.namedChildren) if (child) walk(child, depth + 1);
  };
  walk(typeNode, 0);
  for (const name of names) {
    ctx.addUnresolvedReference({
      fromNodeId: fromId,
      referenceName: name,
      referenceKind: 'references',
      line: typeNode.startPosition.row + 1,
      column: typeNode.startPosition.column,
    });
  }
}

/** Walk a subtree, claiming the shapes this extractor owns. */
function walk(node: SyntaxNode, ctx: ExtractorContext): void {
  if (handle(node, ctx)) return;
  for (const child of node.namedChildren) if (child) walk(child, ctx);
}

function visitDeclaration(wrapper: SyntaxNode, ctx: ExtractorContext): boolean {
  const decl = wrapper.namedChildren.find((c) => c.type in DECL_KINDS);
  if (!decl) return false; // e.g. `variable`, `universe`: no symbol
  const kind = DECL_KINDS[decl.type]!;
  const nameNode = getChildByField(decl, 'name');
  const typeNode = getChildByField(decl, 'type');
  // An unnamed instance is named by its type (`instance : Inhabited Point`).
  const name = nameNode
    ? getNodeText(nameNode, ctx.source)
    : typeNode
      ? collapse(getNodeText(typeNode, ctx.source), 80)
      : '';
  if (!name) return true;
  const priv = isPrivate(wrapper, ctx.source);
  const created = ctx.createNode(kind, name, decl, {
    qualifiedName: qualified(name),
    signature: signatureOf(decl, ctx.source),
    docstring: docstringOf(wrapper, ctx.source),
    visibility: priv ? 'private' : 'public',
    isExported: !priv,
    ...(decl.type === 'theorem' || decl.type === 'instance'
      ? { decorators: [decl.type] }
      : {}),
  });
  if (!created) return true;
  emitTypeRefs(ctx, created.id, typeNode);
  ctx.pushScope(created.id);
  for (const child of decl.namedChildren) {
    if (!child || child === nameNode) continue;
    if (child.type === 'field' || child.type === 'ctor_alt') {
      visitMember(child, ctx, name, decl.type === 'inductive');
    } else if (child.type !== 'binders') {
      walk(child, ctx);
    }
  }
  ctx.popScope();
  return true;
}

/** A structure field or an inductive constructor, qualified by its type. */
function visitMember(
  node: SyntaxNode,
  ctx: ExtractorContext,
  owner: string,
  isCtor: boolean,
): void {
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return;
  const name = getNodeText(nameNode, ctx.source);
  const created = ctx.createNode(isCtor ? 'enum_member' : 'field', name, node, {
    qualifiedName: qualified(`${owner}.${name}`),
    signature: signatureOf(node, ctx.source),
    visibility: 'public',
    isExported: true,
  });
  if (!created) return;
  emitTypeRefs(ctx, created.id, getChildByField(node, 'type'));
  ctx.pushScope(created.id);
  for (const child of node.namedChildren) {
    if (child && child !== nameNode && child.type !== 'binders') walk(child, ctx);
  }
  ctx.popScope();
}

function handle(node: SyntaxNode, ctx: ExtractorContext): boolean {
  switch (node.type) {
    case 'module':
      namespaces = [];
      return false;
    case 'namespace': {
      const nameNode = getChildByField(node, 'name');
      if (nameNode) {
        const name = getNodeText(nameNode, ctx.source);
        namespaces.push(name);
        ctx.createNode('namespace', name, node, { qualifiedName: namespaces.join('.') });
      }
      return true;
    }
    case 'end':
      namespaces.pop();
      return true;
    case 'import': {
      const nameNode = getChildByField(node, 'name');
      if (!nameNode) return true;
      const mod = getNodeText(nameNode, ctx.source);
      const imp = ctx.createNode('import', mod, node, {
        signature: collapse(getNodeText(node, ctx.source), 100),
      });
      const parentId = ctx.nodeStack[ctx.nodeStack.length - 1];
      if (imp && parentId) {
        ctx.addUnresolvedReference({
          fromNodeId: parentId,
          referenceName: mod,
          referenceKind: 'imports',
          line: node.startPosition.row + 1,
          column: node.startPosition.column,
        });
      }
      return true;
    }
    case 'declaration':
      return visitDeclaration(node, ctx);
    case 'app': {
      const fn = getChildByField(node, 'fn');
      const callerId = ctx.nodeStack[ctx.nodeStack.length - 1];
      if (fn?.type === 'identifier' && callerId) {
        ctx.addUnresolvedReference({
          fromNodeId: callerId,
          referenceName: getNodeText(fn, ctx.source),
          referenceKind: 'calls',
          line: fn.startPosition.row + 1,
          column: fn.startPosition.column,
        });
      }
      return false; // walk fn/arg for nested applications
    }
    default:
      return false;
  }
}

export const leanExtractor: LanguageExtractor = {
  // Everything is claimed in visitNode: declarations arrive wrapped,
  // namespaces are siblings, and calls are `app` nodes the core callee
  // logic does not read.
  functionTypes: [],
  classTypes: [],
  methodTypes: [],
  interfaceTypes: [],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: [],
  callTypes: [],
  variableTypes: [],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'binders',
  visitNode: (node, ctx) => handle(node, ctx),
};
