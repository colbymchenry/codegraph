import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField, childrenOf } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';
import { rustExtractor, rustImplItemOwner } from './rust';

/**
 * Rattle (`.rt`) extraction. Rattle is Rust with contracts, and its grammar
 * (tree-sitter-rattle) extends tree-sitter-rust, so everything Rust has goes
 * the way Rust's does: this is `rustExtractor` and the shared paths behind it
 * (see ../../rattle/rules), and the same code gives the same names, scopes
 * and references in both languages. What this file adds is what the Rust graph
 * leaves out (modules, fields, macros, every `use`) and the Rattle-only shapes:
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
 * `const`, `static` and `type` items are claimed in `visitNode`: a const must be
 * kind `constant` (the `.rt`→rust remap mislabelled every const `variable`) and
 * the generic variable fallback would also mint a node for a bare-identifier
 * initializer (`const X: u8 = Y;` → a phantom `Y`). Their initializers are still
 * walked as code. A module is a container and no scope, as its items are named
 * without it in Rust's graph too.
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
  const owner = rustImplItemOwner(node, ctx.source);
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
  if (typeNode && typeNode.type !== 'antt_block') ctx.referenceTypes(typeNode, created.id);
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
  const owner = rustImplItemOwner(node, ctx.source);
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
    if (typeNode) ctx.referenceTypes(typeNode, created.id);
    if (bounds) ctx.referenceTypes(bounds, created.id);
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
  if (created && typeNode) ctx.referenceTypes(typeNode, created.id);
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
    ctx.referenceTypes(body, created.id);
  } else {
    ctx.pushScope(created.id);
    for (const child of body.namedChildren) {
      if (child) ctx.visitNode(child);
    }
    ctx.popScope();
  }
  return true;
}

/** `mod name { … }` and `mod name;`: see visitModuleItems for the items inside. */
function visitModule(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const nameNode = getChildByField(node, 'name');
  const created = nameNode && ctx.createNode('module', getNodeText(nameNode, ctx.source), node, {
    docstring: docstringOf(node, ctx.source),
    visibility: visibilityOf(node),
    isExported: visibilityOf(node) === 'public',
  });
  const body = getChildByField(node, 'body');
  if (created && body) ctx.visitModuleItems(body, created.id);
  return true;
}

export const rattleExtractor: LanguageExtractor = {
  ...rustExtractor,
  importTypes: ['use_declaration', 'extern_crate_declaration'],
  // Variants go through `visitNode` below, which also visits their fields.
  enumMemberTypes: [],
  isAsync: (node) => modifierWords(node).includes('async'),
  completeNode: (created, node, source) => {
    if (node.type !== 'trait_item' || created.kind !== 'trait') return;
    const bounds = getChildByField(node, 'bounds');
    created.visibility = visibilityOf(node);
    created.isExported = created.visibility === 'public';
    if (bounds) created.signature = collapse(`trait ${created.name}${getNodeText(bounds, source)}`);
  },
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
  extractImport: (node, source) => {
    const signature = getNodeText(node, source).trim();
    if (node.type === 'extern_crate_declaration') {
      const name = getChildByField(node, 'name');
      return { moduleName: name ? getNodeText(name, source) : signature, signature };
    }
    // Every `use` form mints exactly one import node, a glob (`use a::b::*;`)
    // and a bare group too, which the Rust extractor drops. It is named by
    // the path's root as Rust's is: a name other paths can hold (`std::fmt`)
    // would be taken for what they import. The signature has the whole path.
    const asRust = rustExtractor.extractImport?.(node, source);
    return asRust ?? { moduleName: /^(?:pub\b[^;]*?\s)?use\s+(?:::)?\s*([\w#]+)/.exec(signature)?.[1] ?? signature, signature, handledRefs: true };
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
      case 'mod_item':
        return visitModule(node, ctx);
      case 'const_item':
      case 'static_item':
      case 'ghost_item':
        return visitValueItem(node, ctx);
      case 'type_item':
      case 'associated_type':
        return visitTypeAlias(node, ctx);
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
      default:
        return false;
    }
  },
};
