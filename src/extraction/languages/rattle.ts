import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField, childrenOf } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';

/**
 * Rattle (`.rt`) extraction, adapted from the Rust extractor: the grammar
 * (tree-sitter-rattle) extends tree-sitter-rust, so most node types and
 * fields are Rust's. The Rattle-only shapes and how they are read:
 *
 * - Contracts are opaque. `contract_clause` / `clause_list` (requires /
 *   ensures / ghost clauses on a function), `prove_expression` (`prove! {…}`)
 *   and every `antt_block` (the `{ … }` spec text, which the grammar already
 *   lexes as one token with no named children) mint no symbols and no call
 *   references: names inside a spec are spec vocabulary, not definitions or
 *   call sites. The function body beside the clauses is walked as usual.
 * - Ghost state is real state, spec-typed. A top-level `ghost_item`
 *   (`ghost limit: { ℕ };`) becomes a `variable` node carrying a `ghost`
 *   decorator — findable by name, never confused with a runtime constant —
 *   while its antt type/value stay opaque. A ghost struct field
 *   (`ghost even: { … }`, a `field_declaration` whose `type` is an
 *   `antt_block`) mints no field node at all: it is a proof obligation on
 *   the struct, not storage. `ghost_use` (`ghost { … };`) is opaque.
 * - `asm fn` / `safe fn` are ordinary functions: `asm_modifier` /
 *   `safe_modifier` sit inside `function_modifiers`, the signature keeps
 *   the modifier word, and an `asm` decorator marks the node. A bodiless
 *   `asm fn …;` parses as `function_signature_item`, like a trait method
 *   declaration, and is extracted the same way.
 *
 * Several declaration kinds are claimed in `visitNode` instead of left to
 * the core dispatch, because the core paths are Rust-gated or lossy for
 * this grammar: `const_item` must be kind `constant` (the `.rt`→rust remap
 * mislabelled every const `variable`) and the generic variable fallback
 * would also mint a node for a bare-identifier initializer
 * (`const X: u8 = Y;` → a phantom `Y`); trait and type-alias visibility is
 * only read for Rust in the core; enum-variant fields are never visited by
 * the core enum walk. Everything claimed here still walks its runtime
 * children (initializers, trait bodies, variant fields) through the
 * context, so call edges are unaffected.
 */

function collapse(text: string, cap = 240): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > cap ? flat.slice(0, cap - 1) + '…' : flat;
}

function visibilityOf(node: SyntaxNode): 'public' | 'private' {
  for (const child of childrenOf(node)) {
    if (child.type === 'visibility_modifier') {
      return child.text.includes('pub') ? 'public' : 'private';
    }
  }
  return 'private'; // Rattle defaults to private, like Rust
}

/** Modifier words on a function (`asm`, `safe`, `async`, `const`, …). */
function modifierWords(node: SyntaxNode): string[] {
  const mods = node.namedChildren.find((c) => c.type === 'function_modifiers');
  if (!mods) return [];
  const words: string[] = [];
  for (const child of childrenOf(mods)) {
    if (child.type === 'asm_modifier') words.push('asm');
    else if (child.type === 'safe_modifier') words.push('safe');
    else if (child.type === 'extern_modifier') words.push(collapse(child.text));
    else words.push(child.type); // async / const / unsafe / default / final
  }
  return words;
}

/**
 * Doc comment (`///` line or block form) written above a declaration,
 * stepping over attribute items. Only the comment run touching the
 * declaration is read, so this stays proportional to that run.
 */
function docstringOf(node: SyntaxNode, source: string): string | undefined {
  const lines: string[] = [];
  for (let prev = node.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    if (prev.type === 'attribute_item') continue;
    if (prev.type !== 'line_comment' && prev.type !== 'block_comment') break;
    const text = getNodeText(prev, source).trim();
    if (text.startsWith('///')) lines.push(text.slice(3).trim());
    else if (text.startsWith('/**')) lines.push(text.replace(/^\/\*\*|\*\/$/g, '').trim());
    else break; // a plain comment detaches any doc comment above it
  }
  return lines.length > 0 ? lines.reverse().join('\n') : undefined;
}

/** Bare type names named inside a type subtree (`Vec<Foo>` → Vec, Foo). */
function collectTypeNames(node: SyntaxNode, source: string, out: string[], depth: number): void {
  if (depth > 12 || node.type === 'antt_block') return;
  if (node.type === 'type_identifier') {
    const name = getNodeText(node, source);
    if (name && name !== 'Self') out.push(name);
    return;
  }
  if (node.type === 'scoped_type_identifier') {
    const name = getChildByField(node, 'name');
    if (name) out.push(getNodeText(name, source));
    return;
  }
  for (const child of node.namedChildren) {
    if (child) collectTypeNames(child, source, out, depth + 1);
  }
}

function emitTypeRefs(
  ctx: ExtractorContext,
  fromNodeId: string,
  typeNode: SyntaxNode | null,
  referenceKind: 'references' | 'extends' = 'references',
): void {
  if (!typeNode) return;
  const names: string[] = [];
  collectTypeNames(typeNode, ctx.source, names, 0);
  for (const name of new Set(names)) {
    ctx.addUnresolvedReference({
      fromNodeId,
      referenceName: name,
      referenceKind,
      line: typeNode.startPosition.row + 1,
      column: typeNode.startPosition.column,
    });
  }
}

/**
 * The implementing type's simple name for an `impl` block, read from the
 * grammar's `type` field — the same rule as Rust's `rustImplTypeName`:
 * `impl<T> Source for BufSource<T>`, `impl Trait for &Foo` and
 * `impl Trait for m::Foo` all yield the implementing type. Shapes naming
 * no single type (tuples, primitives, pointers…) yield undefined.
 */
function implTypeName(typeNode: SyntaxNode | null, source: string): string | undefined {
  if (!typeNode) return undefined;
  switch (typeNode.type) {
    case 'type_identifier':
    case 'identifier':
      return getNodeText(typeNode, source);
    case 'generic_type':
      return implTypeName(getChildByField(typeNode, 'type'), source);
    case 'scoped_type_identifier':
    case 'scoped_identifier':
      return implTypeName(getChildByField(typeNode, 'name'), source);
    case 'reference_type':
      return implTypeName(getChildByField(typeNode, 'type'), source);
    default:
      return undefined;
  }
}

/** Owner type for an item written directly in an `impl` block, if any. */
function implItemOwner(node: SyntaxNode, source: string): string | undefined {
  const impl = node.parent?.type === 'declaration_list' ? node.parent.parent : null;
  if (impl?.type !== 'impl_item') return undefined;
  let type = getChildByField(impl, 'type');
  while (type?.type === 'reference_type') type = getChildByField(type, 'type');
  if (!type) return undefined;
  return implTypeName(type, source) ?? collapse(getNodeText(type, source));
}

/** A function's declared return type as a bare type name, as in Rust. */
function returnTypeOf(node: SyntaxNode, source: string): string | undefined {
  let rt = getChildByField(node, 'return_type');
  if (!rt) return undefined;
  if (rt.type === 'reference_type') {
    rt =
      rt.namedChildren.find(
        (c) =>
          c.type === 'type_identifier' ||
          c.type === 'scoped_type_identifier' ||
          c.type === 'generic_type',
      ) ?? rt;
  }
  if (
    !rt ||
    rt.type === 'primitive_type' ||
    rt.type === 'unit_type' ||
    rt.type === 'tuple_type' ||
    rt.type === 'never_type'
  ) {
    return undefined;
  }
  const text = getNodeText(rt, source).trim().replace(/<[^>]*>/g, '');
  const last = text.split('::').pop()?.trim();
  if (!last || !/^[A-Za-z_]\w*$/.test(last)) return undefined;
  return last === 'Self' ? 'self' : last;
}

/** `const` / `static` / `ghost` items: one node, named by the name field. */
function visitValueItem(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return true; // malformed; consume rather than guess
  const name = getNodeText(nameNode, ctx.source);
  const typeNode = getChildByField(node, 'type');
  const isMutStatic =
    node.type === 'static_item' &&
    node.namedChildren.some((c) => c.type === 'mutable_specifier');
  const kind =
    node.type === 'const_item' || (node.type === 'static_item' && !isMutStatic)
      ? 'constant'
      : 'variable';
  const keyword = node.type === 'const_item' ? 'const' : node.type === 'static_item' ? 'static' : 'ghost';
  const owner = implItemOwner(node, ctx.source);
  const created = ctx.createNode(kind, name, node, {
    docstring: docstringOf(node, ctx.source),
    // The antt type of a ghost item is spec text; keep it out of the signature.
    signature:
      typeNode && typeNode.type !== 'antt_block'
        ? collapse(`${keyword} ${name}: ${getNodeText(typeNode, ctx.source)}`)
        : `${keyword} ${name}`,
    visibility: visibilityOf(node),
    isExported: visibilityOf(node) === 'public',
    isStatic: node.type === 'static_item',
    ...(owner !== undefined ? { qualifiedName: `${owner}::${name}` } : {}),
  });
  if (!created) return true;
  if (typeNode && typeNode.type !== 'antt_block') emitTypeRefs(ctx, created.id, typeNode);
  const value = getChildByField(node, 'value');
  if (value && value.type !== 'antt_block') {
    ctx.pushScope(created.id);
    ctx.walkInitializer(value, created.id);
    ctx.popScope();
  }
  return true;
}

/** `type X = …;` and trait/impl associated types (`type Item;`). */
function visitTypeAlias(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return true;
  const name = getNodeText(nameNode, ctx.source);
  const typeNode = getChildByField(node, 'type');
  const bounds = getChildByField(node, 'bounds');
  const owner = implItemOwner(node, ctx.source);
  const created = ctx.createNode('type_alias', name, node, {
    docstring: docstringOf(node, ctx.source),
    signature: collapse(
      typeNode
        ? `type ${name} = ${getNodeText(typeNode, ctx.source)}`
        : bounds
          ? `type ${name}: ${getNodeText(bounds, ctx.source)}`
          : `type ${name}`,
    ),
    visibility: visibilityOf(node),
    isExported: visibilityOf(node) === 'public',
    ...(owner !== undefined ? { qualifiedName: `${owner}::${name}` } : {}),
  });
  if (created) {
    emitTypeRefs(ctx, created.id, typeNode);
    emitTypeRefs(ctx, created.id, bounds);
  }
  return true;
}

/** `trait` declarations: kind `trait`, supertrait bounds as extends refs. */
function visitTrait(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return true;
  const name = getNodeText(nameNode, ctx.source);
  const bounds = getChildByField(node, 'bounds');
  const created = ctx.createNode('trait', name, node, {
    docstring: docstringOf(node, ctx.source),
    signature: bounds ? collapse(`trait ${name}: ${getNodeText(bounds, ctx.source)}`) : undefined,
    visibility: visibilityOf(node),
    isExported: visibilityOf(node) === 'public',
  });
  if (!created) return true;
  emitTypeRefs(ctx, created.id, bounds, 'extends');
  const body = getChildByField(node, 'body');
  if (body) {
    ctx.pushScope(created.id);
    for (const child of body.namedChildren) {
      if (child) ctx.visitNode(child);
    }
    ctx.popScope();
  }
  return true;
}

/** Struct/union/enum-variant fields; ghost fields mint no node (see header). */
function visitField(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const typeNode = getChildByField(node, 'type');
  if (typeNode?.type === 'antt_block') return true; // ghost field: opaque
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return true;
  const name = getNodeText(nameNode, ctx.source);
  const created = ctx.createNode('field', name, node, {
    docstring: docstringOf(node, ctx.source),
    signature: typeNode ? collapse(`${name}: ${getNodeText(typeNode, ctx.source)}`) : name,
    visibility: visibilityOf(node),
    isExported: visibilityOf(node) === 'public',
  });
  if (created) emitTypeRefs(ctx, created.id, typeNode);
  return true;
}

/** Enum variants, with their named fields extracted under the variant. */
function visitEnumVariant(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return true;
  const name = getNodeText(nameNode, ctx.source);
  const body = getChildByField(node, 'body');
  const created = ctx.createNode('enum_member', name, node, {
    docstring: docstringOf(node, ctx.source),
    signature: body ? collapse(`${name}${getNodeText(body, ctx.source)}`) : undefined,
    visibility: visibilityOf(node),
  });
  if (!created || !body) return true;
  if (body.type === 'ordered_field_declaration_list') {
    emitTypeRefs(ctx, created.id, body);
  } else {
    ctx.pushScope(created.id);
    for (const child of body.namedChildren) {
      if (child) ctx.visitNode(child);
    }
    ctx.popScope();
  }
  return true;
}

/**
 * A free function written in a `mod` (or `extern` block). The core dispatch
 * would mint it as a method — a module counts as class-like there — but a
 * Rattle `mod` is a namespace, so its functions are functions, qualified by
 * containment like the items beside them.
 */
function visitFreeFunction(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return true;
  const name = getNodeText(nameNode, ctx.source);
  const created = ctx.createNode('function', name, node, {
    docstring: docstringOf(node, ctx.source),
    signature: rattleExtractor.getSignature?.(node, ctx.source),
    visibility: visibilityOf(node),
    isExported: visibilityOf(node) === 'public',
    isAsync: modifierWords(node).includes('async'),
    returnType: returnTypeOf(node, ctx.source),
  });
  if (!created) return true;
  emitTypeRefs(ctx, created.id, getChildByField(node, 'parameters'));
  emitTypeRefs(ctx, created.id, getChildByField(node, 'return_type'));
  const body = getChildByField(node, 'body');
  if (body) {
    ctx.pushScope(created.id);
    ctx.visitFunctionBody(body, created.id);
    ctx.popScope();
  }
  return true;
}

export const rattleExtractor: LanguageExtractor = {
  // `function_signature_item` covers trait method declarations and bodiless
  // `asm fn …;` declarations — both are the callable's whole declaration.
  functionTypes: ['function_item', 'function_signature_item'],
  // `mod` is the only class-shaped container; classifyClassNode names it.
  classTypes: ['mod_item'],
  classifyClassNode: () => 'module',
  methodTypes: ['function_item', 'function_signature_item'],
  interfaceTypes: ['trait_item'],
  interfaceKind: 'trait',
  structTypes: ['struct_item'],
  // `struct Unit;` is a complete definition, not a forward declaration.
  allowBodilessStruct: true,
  unionTypes: ['union_item'],
  enumTypes: ['enum_item'],
  // Deliberately empty: listing `enum_variant` here makes the core enum
  // walk mint members itself and never visit their fields; leaving it out
  // routes variants through `visitNode` below instead.
  enumMemberTypes: [],
  typeAliasTypes: ['type_item', 'associated_type'],
  importTypes: ['use_declaration', 'extern_crate_declaration'],
  callTypes: ['call_expression'],
  // No `let_declaration`: locals are not symbols, and the generic fallback
  // would mint a node per identifier child of a top-level `let`.
  variableTypes: ['const_item', 'static_item', 'ghost_item'],
  fieldTypes: ['field_declaration'],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'parameters',
  returnField: 'return_type',
  getReturnType: returnTypeOf,
  getSignature: (node, source) => {
    const params = getChildByField(node, 'parameters');
    if (!params) return undefined;
    const mods = modifierWords(node);
    let sig = (mods.length > 0 ? mods.join(' ') + ' ' : '') + getNodeText(params, source);
    const returnType = getChildByField(node, 'return_type');
    if (returnType) sig += ' -> ' + getNodeText(returnType, source);
    return collapse(sig, 400);
  },
  getVisibility: (node) => visibilityOf(node),
  isExported: (node) => visibilityOf(node) === 'public',
  isAsync: (node) => modifierWords(node).includes('async'),
  isStatic: (node) => {
    if (node.type === 'static_item') return true;
    // An associated function (in an impl/trait, no `self` parameter) is
    // called on the type, not an instance.
    const parent = node.parent?.type === 'declaration_list' ? node.parent.parent : null;
    if (parent?.type !== 'impl_item' && parent?.type !== 'trait_item') return false;
    const params = getChildByField(node, 'parameters');
    return !params?.namedChildren.some((c) => c.type === 'self_parameter');
  },
  isConst: (node) =>
    node.type === 'const_item' ||
    (node.type === 'static_item' &&
      !node.namedChildren.some((c) => c.type === 'mutable_specifier')),
  extractModifiers: (node) => {
    if (node.type === 'ghost_item') return ['ghost'];
    if (node.type === 'macro_definition') return ['macro'];
    if (
      (node.type === 'function_item' || node.type === 'function_signature_item') &&
      modifierWords(node).includes('asm')
    ) {
      return ['asm'];
    }
    return undefined;
  },
  getReceiverType: (node, source) => {
    // The nearest enclosing impl block names the receiver; stop at a
    // function body so a nested fn is not qualified by an outer impl.
    let parent = node.parent;
    while (parent && parent.type !== 'block' && parent.type !== 'source_file') {
      if (parent.type === 'impl_item') {
        return implTypeName(getChildByField(parent, 'type'), source);
      }
      parent = parent.parent;
    }
    return undefined;
  },
  extractImport: (node, source) => {
    const signature = getNodeText(node, source).trim();
    if (node.type === 'extern_crate_declaration') {
      const name = getChildByField(node, 'name');
      return { moduleName: name ? getNodeText(name, source) : signature, signature };
    }
    const argument = getChildByField(node, 'argument');
    if (!argument) return { moduleName: signature, signature };
    // Every `use` form mints exactly one import node — simple, glob
    // (`use a::b::*;`, a `use_wildcard` the Rust extractor drops), grouped
    // (`use a::{B, C};`), aliased (`use a::B as C;`, named by its path) and
    // `pub use`. The module name is the full path as written, not just the
    // root crate, so distinct imports stay distinct nodes.
    const path =
      argument.type === 'use_as_clause' ? getChildByField(argument, 'path') : argument;
    return {
      moduleName: collapse(getNodeText(path ?? argument, source)),
      signature,
    };
  },
  visitNode: (node, ctx) => {
    switch (node.type) {
      // Opaque spec text: no symbols, no calls (see header).
      case 'contract_clause':
      case 'clause_list':
      case 'antt_block':
      case 'ghost_use':
      case 'prove_expression':
        return true;
      case 'const_item':
      case 'static_item':
      case 'ghost_item':
        return visitValueItem(node, ctx);
      case 'type_item':
      case 'associated_type':
        return visitTypeAlias(node, ctx);
      case 'trait_item':
        return visitTrait(node, ctx);
      case 'field_declaration':
        return visitField(node, ctx);
      case 'enum_variant':
        return visitEnumVariant(node, ctx);
      case 'macro_definition': {
        const nameNode = getChildByField(node, 'name');
        if (nameNode) {
          const name = getNodeText(nameNode, ctx.source);
          ctx.createNode('constant', name, node, {
            docstring: docstringOf(node, ctx.source),
            signature: `macro_rules! ${name}`,
            visibility: visibilityOf(node),
          });
        }
        return true;
      }
      case 'function_item':
      case 'function_signature_item': {
        const container =
          node.parent?.type === 'declaration_list' ? node.parent.parent : null;
        if (container?.type === 'mod_item' || container?.type === 'foreign_mod_item') {
          return visitFreeFunction(node, ctx);
        }
        return false; // impl/trait methods and top-level functions: core path
      }
      case 'foreign_mod_item': {
        // `extern "C" { fn …; }`: the declarations inside are the symbols.
        const body = getChildByField(node, 'body');
        if (body) {
          for (const child of body.namedChildren) {
            if (child) ctx.visitNode(child);
          }
        }
        return true;
      }
      default:
        return false;
    }
  },
};
