import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getChildByField, namedChildrenOf, sliceUnits } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';

/**
 * Haskell extraction (tree-sitter/tree-sitter-haskell).
 *
 * Three grammar facts drive most of what follows.
 *
 * 1. `function` is OVERLOADED: `f x = ...` is a value definition, but the
 *    type-level arrow in a signature is ALSO a `function`, shaped
 *    `{parameter, arrow, result}` with no name. Only a definition with a
 *    name, or one written infix (`a <+> b = ...`), is a symbol — otherwise
 *    every `->` in every signature becomes one.
 * 2. A definition and its type are SEPARATE sibling declarations, so
 *    getSignature walks back through the siblings to find `f :: T`.
 * 3. An argument-less definition (`main = ...`) is a `bind`, not a
 *    `function`. Both index as functions: Haskell draws no distinction, and
 *    `where`/`let` helpers (also `bind`) are worth finding.
 *
 * Type classes map to `trait`, as Rust's do — an instance supplies the
 * implementation from outside the type.
 *
 * Call extraction lives in the core's Haskell branch, not here:
 * visitFunctionBody dispatches callTypes straight to the core and never
 * invokes this hook, so a walker here would be dead inside every body.
 */

const KEYWORD_TOKEN_TYPES = new Set(['import', 'newtype', 'class', 'instance', 'data_type']);

/** Members field, for the shapes that do not use `bodyField`. */
const HASKELL_BODY_FIELDS: Record<string, string> = {
  data_type: 'constructors',
  class: 'declarations',
  instance: 'declarations',
};

const CONSTRUCTOR_TYPES = new Set(['data_constructor', 'newtype_constructor', 'gadt_constructor']);

const DECLARATION_TYPES = new Set(['data_type', 'newtype', 'type_synonym', 'class', 'instance']);

/** A large sum type's whole text would swamp every listing that shows it. */
const DECLARATION_SIGNATURE_UNITS = 300;

/** How many siblings apart a definition and its detached signature may be. */
const SIGNATURE_LOOKBACK = 40;

/** `<+>` of `(<+>)` and `plus` of `` `plus` ``: a name as it is used. */
function unwrapped(name: SyntaxNode): SyntaxNode | null {
  return name.type === 'prefix_id' || name.type === 'infix_id' ? name.firstNamedChild : name;
}

/** `f`, or `<+>` of `(<+>) a b = …` and of `a <+> b = …`, which has no `name` field. */
export function definedName(node: SyntaxNode, source: string): string | undefined {
  const infix = node.type === 'function' && node.firstNamedChild?.type === 'infix' ? node.firstNamedChild : null;
  const name = getChildByField(node, 'name') ?? (infix && getChildByField(infix, 'operator'));
  const used = name && unwrapped(name);
  return used ? getNodeText(used, source) : undefined;
}

/** A type's head written infix, perhaps in parentheses: `a :+: b`, ``(f `Sum` g)``. */
function infixHead(node: SyntaxNode): SyntaxNode | undefined {
  const head = node.namedChildren.find((c) => c?.type === 'infix' || c?.type === 'parens') ?? undefined;
  return head?.type === 'parens' ? infixHead(head) : head;
}

/** `T`, or `:+:` of `data (:+:) a b` and of `data a :+: b`, which has no `name` field. */
function declaredTypeName(node: SyntaxNode, source: string): string | undefined {
  const head = getChildByField(node, 'name') ?? infixHead(node);
  const name = head?.type === 'infix' ? getChildByField(head, 'operator') : head;
  const used = name && unwrapped(name);
  return used ? getNodeText(used, source) : undefined;
}

/** A definition's `f :: T`, which a multi-clause definition's other clauses may stand between. */
function signatureOf(node: SyntaxNode, source: string): SyntaxNode | undefined {
  const name = definedName(node, source);
  if (!name) return undefined;
  let sib = node.previousNamedSibling;
  for (let hops = 0; sib && hops < SIGNATURE_LOOKBACK; hops++) {
    if (sib.type === 'signature' && signatureNames(sib).some((n) => getNodeText(n, source) === name)) return sib;
    sib = sib.previousNamedSibling;
  }
  return undefined;
}

/**
 * The `-- |` or `{- | -}` Haddock right above a declaration or its signature.
 * Found by position, not as a sibling: the grammar hangs the comment before a
 * container's first declaration on the node still open, such as `imports`.
 */
export function haddockFor(node: SyntaxNode, source: string): string | undefined {
  const anchor = (node.type === 'function' || node.type === 'bind' ? signatureOf(node, source) : undefined) ?? node;
  let end = anchor.startIndex;
  while (end > 0 && /\s/.test(source.charAt(end - 1))) end--;
  if (end === 0) return undefined;
  const comment = anchor.tree.rootNode.descendantForIndex(end - 1);
  // `-- ^` documents what comes before it; `-- $` and `-- *` are chunks and headings.
  const opener = /^(?:--|\{-)\s*\|\s?/;
  const text = comment?.type === 'haddock' ? getNodeText(comment, source) : '';
  if (!opener.test(text)) return undefined;
  return text.replace(opener, '').replace(/-\}$/, '').replace(/^\s*--\s?/gm, '').trim() || undefined;
}

/** The names a signature declares: `f :: T`, `f, g :: T`, or `(<+>) :: T`. */
function signatureNames(signature: SyntaxNode): SyntaxNode[] {
  // Asked for `name`, the grammar answers a list's first.
  const list = getChildByField(signature, 'names');
  const names = list ? list.childrenForFieldName('name') : [getChildByField(signature, 'name')];
  return names.map((n) => n && unwrapped(n)).filter((n): n is SyntaxNode => !!n);
}

function hasDefinitionAfter(signature: SyntaxNode, name: string, source: string): boolean {
  let sib = signature.nextNamedSibling;
  for (let hops = 0; sib && hops < SIGNATURE_LOOKBACK; hops++) {
    if ((sib.type === 'function' || sib.type === 'bind') && definedName(sib, source) === name) return true;
    sib = sib.nextNamedSibling;
  }
  return false;
}

/** What a definition or case alternative binds; written infix, a definition's operands. */
function patternsOf(owner: SyntaxNode | null): SyntaxNode | null {
  if (!owner) return null;
  const infix = owner.firstNamedChild?.type === 'infix' ? owner.firstNamedChild : null;
  return getChildByField(owner, 'patterns') ?? getChildByField(owner, 'pattern') ?? infix;
}

function binds(pattern: SyntaxNode, name: string, source: string): boolean {
  if (pattern.type === 'variable') return getNodeText(pattern, source) === name;
  for (const part of namedChildrenOf(pattern)) if (binds(part, name, source)) return true;
  return false;
}

/** The `T` of a `x :: T` signature or record field, on one line. */
function typeText(holder: SyntaxNode, source: string): string | undefined {
  const type = getChildByField(holder, 'type');
  return type ? getNodeText(type, source).replace(/\s+/g, ' ').trim() : undefined;
}

/** A type declaration as written, on one line and without its comments; a class or instance up to its `where`. */
function declarationText(node: SyntaxNode, source: string): string | undefined {
  if (!DECLARATION_TYPES.has(node.type)) return undefined;
  const members = node.type === 'class' || node.type === 'instance' ? getChildByField(node, 'declarations') : null;
  const end = members?.startIndex ?? node.endIndex;
  let text = '';
  let from = node.startIndex;
  for (const comment of node.descendantsOfType(['comment', 'haddock'])) {
    if (!comment || comment.startIndex >= end) continue;
    text += source.slice(from, comment.startIndex);
    from = comment.endIndex;
  }
  text += source.slice(from, end);
  return sliceUnits(text.replace(/\s+/g, ' ').replace(/ ?\bwhere ?$/, '').trim(), DECLARATION_SIGNATURE_UNITS);
}

const CALLEE_TYPES = new Set(['variable', 'operator', 'constructor', 'constructor_operator']);

/** The name `n` applies, without a backticked name's backticks; a constructor (`Seq.:<|` too) constructs. */
export function haskellCallee(n: SyntaxNode, source: string): { name: string; constructs: boolean } | undefined {
  const named = unwrapped(n);
  const id = named?.type === 'qualified' ? getChildByField(named, 'id') : named;
  if (!named || !id || !CALLEE_TYPES.has(id.type)) return undefined;
  return { name: getNodeText(named, source), constructs: id.type.startsWith('constructor') };
}

/** `f` of `f a b`, which nests as apply(apply(f, a), b). */
export function spineHead(apply: SyntaxNode): SyntaxNode | null {
  let head: SyntaxNode | null = apply;
  while (head?.type === 'apply') head = getChildByField(head, 'function');
  return head;
}

/** `Circle` in `Circle Double`, `Rect { … }` or a GADT's `Lit :: …`; `:+:` written infix. */
function constructorName(node: SyntaxNode, source: string): string | undefined {
  const shape = node.type === 'data_constructor' ? getChildByField(node, 'constructor') : node;
  const name = shape && (getChildByField(shape, 'name') ?? getChildByField(shape, 'operator'));
  return name ? getNodeText(name, source) : undefined;
}

export const haskellExtractor: LanguageExtractor = {
  functionTypes: ['function', 'bind'],
  // The container its method definitions live in; naming it "Cls Ty" (see
  // resolveName) keeps them attached rather than floating at file scope.
  classTypes: ['instance'],
  methodTypes: [],
  interfaceTypes: ['class'],
  interfaceKind: 'trait',
  structTypes: ['data_type', 'newtype'],
  enumTypes: [],
  typeAliasTypes: ['type_synonym'],
  importTypes: ['import'],
  // Both dispatch to the core's Haskell branch (see extractCall):
  // application is curried, and operators are applications written infix.
  callTypes: ['apply', 'infix'],
  variableTypes: [],
  // Record fields are built in visitNode: one declaration can name several.
  fieldTypes: [],
  nameField: 'name',
  bodyField: 'match',
  paramsField: 'patterns',

  // `module Data.Foo where` scopes the file, so a symbol's qualified name
  // leads with its module and an `import Data.Foo` has a node to land on.
  packageTypes: ['header'],
  extractPackage: (node, source) => {
    const moduleNode = getChildByField(node, 'module');
    return moduleNode ? getNodeText(moduleNode, source) : null;
  },

  // A newtype's one constructor is its own field, not in a container, so the
  // newtype is its body.
  resolveBody: (node, bodyField) =>
    node.type === 'newtype' ? node : getChildByField(node, HASKELL_BODY_FIELDS[node.type] ?? bodyField),

  resolveName: (node, source) => {
    if (node.type === 'function' || node.type === 'bind') return definedName(node, source);
    if (node.type !== 'instance') return DECLARATION_TYPES.has(node.type) ? declaredTypeName(node, source) : undefined;
    // `name` is the class, `patterns` the type it is instantiated at.
    const cls = getChildByField(node, 'name');
    if (!cls) return undefined;
    const target = getChildByField(node, 'patterns');
    const clsText = getNodeText(cls, source);
    // On one line, and without a kind annotation `(a :: Type)`: `::` separates a qualified name's parts.
    const type = target && getNodeText(target, source).replace(/\s*::[^()]*(?=\))/g, '').replace(/::/g, ' ').replace(/\s+/g, ' ').trim();
    return type ? `${clsText} ${type}` : clsText;
  },

  getSignature: (node, source) => {
    const holder = node.type === 'function' || node.type === 'bind' ? signatureOf(node, source) : undefined;
    return holder && typeText(holder, source);
  },

  getDeclarationSignature: declarationText,

  // Not inside the body: haddockFor finds what the preceding-comment lookup can't.
  getBodyDocstring: haddockFor,

  // A name that is a whole `do` statement, a `<-`'s right side or a whole
  // body runs with no argument written: `setup`, `cfg <- loadConfig`,
  // `main = runApp`. No apply or infix node holds it.
  extractBareCall: (node, source) => {
    const parent = node.parent;
    const whole = parent?.type === 'exp' ||
      ((parent?.type === 'bind' || parent?.type === 'match') && getChildByField(parent, 'expression')?.id === node.id);
    const callee = whole ? haskellCallee(node, source) : undefined;
    if (!callee || callee.constructs) return undefined;
    // A body that is one of its own parameters (`go acc [] = acc`) returns it.
    const bound = parent?.type === 'match' ? patternsOf(parent.parent) : null;
    return bound && binds(bound, callee.name, source) ? undefined : callee.name;
  },

  extractImport: (node, source) => {
    const moduleNode = getChildByField(node, 'module');
    if (!moduleNode) return null;
    return {
      moduleName: getNodeText(moduleNode, source),
      signature: getNodeText(node, source).replace(/\s+/g, ' ').trim(),
    };
  },

  visitNode: (node, ctx) => {
    // Each is also a childless keyword token of the same name, which would mint a nameless node.
    if (KEYWORD_TOKEN_TYPES.has(node.type) && node.childCount === 0) return true;

    // Quirk 1: nothing defined means the type-level arrow.
    if (node.type === 'function' && !definedName(node, ctx.source)) return true;

    // A constructor is its type's member, as an enum's case is, so `Circle 5.0`
    // resolves to it. Left unhandled, so the walk still reaches record fields.
    if (CONSTRUCTOR_TYPES.has(node.type)) {
      const name = constructorName(node, ctx.source);
      if (name) ctx.createNode('enum_member', name, node, { docstring: haddockFor(node, ctx.source) });
    }

    // A class's `area, perimeter :: a -> Double` declares methods. One with a
    // default definition is that definition's, which takes this signature.
    if (node.type === 'signature' && node.parent?.type === 'class_declarations') {
      const docstring = haddockFor(node, ctx.source);
      const signature = typeText(node, ctx.source);
      for (const name of signatureNames(node)) {
        const text = getNodeText(name, ctx.source);
        if (!hasDefinitionAfter(node, text, ctx.source)) ctx.createNode('method', text, node, { docstring, signature });
      }
      return true;
    }

    if (node.type === 'field') {
      const docstring = haddockFor(node, ctx.source);
      const signature = typeText(node, ctx.source);
      for (const name of node.childrenForFieldName('name')) {
        if (name) ctx.createNode('field', getNodeText(name, ctx.source), node, { docstring, signature });
      }
      return true;
    }

    return false;
  },
};
