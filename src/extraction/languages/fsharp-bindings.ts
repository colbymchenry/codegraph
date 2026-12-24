/**
 * F# names as the syntax tree writes and binds them, for the references the
 * extractor records (see `fsharp.ts`):
 *
 * - a name path as written (`Calc.helper`, `r.Save`, `Other.Lib.Fn.helper`);
 * - the local binding of a name where it is used — a parameter, a local `let`
 *   or `use`, a pattern of `match` or `for`, a member's self identifier, a
 *   type's `as self`, `base`, a primary constructor's parameter — and the type
 *   that binding states: its annotation, or what its initializer evaluates to.
 *   A module's or a class's `let` is no local: it is a declaration the index
 *   holds, whose type (`returnType`) the resolver reads by F#'s scope rules;
 * - what an expression evaluates to, as a path the resolver reads by F#'s
 *   scope rules: `Repo` for `Repo()` or `new Repo()`, `Repo.Load` for
 *   `repo.Load()` when `repo` is a `Repo`, `T` for `e :> T`.
 *
 * A type is written as the path the source gives it, with how many type
 * arguments it has (`withTypeArguments`): `Log` and `Log<int>` are two types.
 * What each scope node binds is read once per parse tree.
 */
import type { Node as SyntaxNode, Tree } from 'web-tree-sitter';
import { getNodeText } from '../tree-sitter-helpers';
import { withTypeArguments, type StatedType, type WrittenType } from './fsharp-store';

/**
 * The node's children that are code: not its punctuation and keywords, nor the
 * comments the grammar places anywhere among them. `null` is an expression the
 * grammar gives as a bare token.
 */
export function codeChildren(node: SyntaxNode): SyntaxNode[] {
  return node.children.filter((c) => (c.isNamed ? c.type !== 'block_comment' && c.type !== 'line_comment' : c.type === 'null'));
}

/** Whether `node` is `()`, which the grammar reads as a constant in parentheses or in a pattern, and bare as an argument. */
export function isUnit(node: SyntaxNode): boolean {
  return node.type === 'unit' || (node.type === 'const' && codeChildren(node)[0]?.type === 'unit');
}

/**
 * The items of a tuple, `[node]` for anything else, each with the operator it
 * is written after. The grammar nests a tuple to the right — `a, b, c` is
 * `(a, (b, c))` — and takes a prefix operator to stand before all of it: F#
 * reads `&a, b` as `(&a), b`.
 */
export function tupleItems(node: SyntaxNode, source: string): Array<{ item: SyntaxNode; prefix: string | null }> {
  if (node.type === 'prefixed_expression') {
    const operand = codeChildren(node).find((c) => c.type !== 'prefix_op');
    const items = operand ? tupleItems(operand, source) : [];
    if (items.length === 0) return [{ item: node, prefix: null }];
    return [{ item: items.length === 1 ? operand! : items[0]!.item, prefix: prefixOf(node, source) }, ...items.slice(1)];
  }
  if (node.type !== 'tuple_expression') return [{ item: node, prefix: null }];
  const children = codeChildren(node);
  const last = children[children.length - 1];
  return children.flatMap((c) => (c === last || c.type === 'prefixed_expression' ? tupleItems(c, source) : [{ item: c, prefix: null }]));
}

/** What a `prefixed_expression` puts before its operand: `&`, `-`, `new`. */
function prefixOf(node: SyntaxNode, source: string): string {
  const op = node.namedChildren.find((c) => c.type === 'prefix_op');
  return op ? getNodeText(op, source) : getNodeText(node.child(0)!, source);
}

/** Node types that are a name path. */
const PATH_NODES: ReadonlySet<string> = new Set(['long_identifier_or_op', 'long_identifier', 'identifier', 'op_identifier']);

/**
 * The identifiers of a name path, in order, with the node of the last one; null
 * when `node` is no name path. The grammar reads a path both as one long
 * identifier and as a member access on a shorter one (`Other.Lib.Fn.map` as
 * `Other.Lib` then `.Fn.map`): either way it is the same path.
 */
export function pathOf(node: SyntaxNode, source: string): { segments: string[]; last: SyntaxNode } | null {
  if (node.type === 'dot_expression') {
    const base = node.childForFieldName('base');
    const field = node.childForFieldName('field');
    const head = base ? pathOf(base, source) : null;
    const tail = field ? pathOf(field, source) : null;
    return head && tail ? { segments: [...head.segments, ...tail.segments], last: tail.last } : null;
  }
  if (!PATH_NODES.has(node.type)) return null;
  if (node.type === 'identifier' || node.type === 'op_identifier') return { segments: [getNodeText(node, source)], last: node };
  const parts = node.namedChildren.flatMap((c) => {
    const inner = pathOf(c, source);
    return inner ? [inner] : [];
  });
  if (parts.length === 0) return { segments: [getNodeText(node, source).trim()], last: node };
  return { segments: parts.flatMap((p) => p.segments), last: parts[parts.length - 1]!.last };
}

/** A name path's single name: `x` of `x`; null for a dotted path or no path. */
function singleName(node: SyntaxNode | null, source: string): string | null {
  const path = node ? pathOf(node, source) : null;
  return path && path.segments.length === 1 ? path.segments[0]! : null;
}

/**
 * The name a type node writes, and how many type arguments with it: `Shop.Repo`
 * and 1 of `Shop.Repo<int>` and of `int Shop.Repo`. Null for a function, tuple
 * or other compound type.
 */
export function typeName(node: SyntaxNode): { name: SyntaxNode; typeArguments: number } | null {
  const parts = codeChildren(node);
  switch (node.type) {
    case 'simple_type':
    case 'paren_type':
    case 'atomic_type':
      return parts[0] ? typeName(parts[0]) : null;
    case 'generic_type': {
      const generic = parts[0] ? typeName(parts[0]) : null;
      const list = parts.find((c) => c.type === 'type_attributes');
      return generic && { name: generic.name, typeArguments: list ? codeChildren(list).length : 0 };
    }
    case 'postfix_type': {
      // `int list`: the generic type written after its argument.
      const generic = parts.length > 1 ? typeName(parts[parts.length - 1]!) : null;
      return generic && { name: generic.name, typeArguments: 1 };
    }
    case 'long_identifier':
    case 'long_identifier_or_op':
    case 'identifier':
      return { name: node, typeArguments: 0 };
    default:
      return null;
  }
}

/** The path of the type a type node writes (see `withTypeArguments`). Null for a function, tuple or other compound type. */
export function typePath(node: SyntaxNode, source: string): string | null {
  const written = typeName(node);
  const path = written ? pathOf(written.name, source) : null;
  return written && path ? withTypeArguments(path.segments.join('.'), written.typeArguments) : null;
}

/** How many type arguments `Log<int>` writes beside its name in an expression. */
export function expressionTypeArguments(node: SyntaxNode): number {
  const list = node.type === 'typed_expression' ? codeChildren(node).find((c) => c.type === 'types') : undefined;
  return list ? codeChildren(list).length : 0;
}

/** How many type parameters a type definition's `type_name` declares: `Box<'T>` and the postfix `'T Tree` 1. */
export function declaredTypeParameters(typeNameNode: SyntaxNode): SyntaxNode[] {
  const parts = codeChildren(typeNameNode);
  const list = parts.find((c) => c.type === 'type_arguments');
  return list ? codeChildren(list).filter((c) => c.type === 'type_argument_defn') : parts.filter((c) => c.type === 'type_argument');
}

/** How deep `expressionType` follows one binding to another (`let b = a` with `let a = Repo()`). */
const MAX_DEPTH = 6;

/**
 * A local binding: the type it states — an annotation, or what its initializer
 * evaluates to — read the first time it is asked for. Null when F# types the
 * value but the source does not say.
 */
export class Binding {
  private computed = false;
  private value: string | null = null;

  /**
   * `compute` says what the binding holds; `field`, for a name a union case's
   * pattern binds (`s` of `Tag s`), which of the items the pattern takes out of the case it holds;
   * `initializer`, for a `let` or `use` without an annotation, its right side;
   * `annotation`, the type node written for it.
   */
  constructor(
    private readonly compute: (depth: number) => string | null,
    readonly field?: { path: string[]; index: number; of: number },
    readonly initializer?: SyntaxNode | null,
    readonly annotation?: SyntaxNode,
  ) {}

  type(depth = 0): string | null {
    if (!this.computed) {
      this.computed = true;
      this.value = depth > MAX_DEPTH ? null : this.compute(depth);
    }
    return this.value;
  }
}

const UNTYPED = new Binding(() => null);

const typed = (type: string | null): Binding => (type === null ? UNTYPED : new Binding(() => type));

const annotated = (type: SyntaxNode, source: string): Binding => new Binding(() => typePath(type, source), undefined, undefined, type);

/**
 * What a scope node binds: its names, and the one child they are visible in
 * (a local `let`'s continuation) or the children they are not (a function's
 * own left-hand side, a rule's pattern).
 */
interface ScopeTable {
  names: Map<string, Binding>;
  visibleIn?: number;
  hiddenIn?: readonly number[];
}

/** Per parse tree, what each scope node binds, by node id; null for a node that binds nothing. */
const SCOPE_TABLES = new WeakMap<Tree, Map<number, ScopeTable | null>>();

/** Per parse tree, each node's parent, by node id: the runtime finds a parent by descending from the root, every time. */
const PARENTS = new WeakMap<Tree, Map<number, SyntaxNode | null>>();

/** `node`'s parent, read once per node. */
export function parentOf(node: SyntaxNode): SyntaxNode | null {
  let perTree = PARENTS.get(node.tree);
  if (!perTree) PARENTS.set(node.tree, (perTree = new Map()));
  let parent = perTree.get(node.id);
  if (parent === undefined) perTree.set(node.id, (parent = node.parent));
  return parent;
}

/**
 * The local binding of `name` in scope at `at`, nearest first, or undefined
 * when none brings it into scope there: then it is a declaration — a module's
 * or a class's `let`, a module, a type — reached by name.
 */
export function bindingOf(name: string, at: SyntaxNode, source: string): Binding | undefined {
  for (let child = at, p = parentOf(at); p; child = p, p = parentOf(p)) {
    const table = scopeTable(p, source);
    if (!table) continue;
    if (table.visibleIn !== undefined && child.id !== table.visibleIn) continue;
    if (table.hiddenIn?.includes(child.id)) continue;
    const found = table.names.get(name);
    if (found) return found;
  }
  return undefined;
}

/** Whether `name` at `at` is a local of the code around it (see `bindingOf`), which no project declaration is. */
export function isLocalName(name: string, at: SyntaxNode, source: string): boolean {
  return bindingOf(name, at, source) !== undefined;
}

function scopeTable(p: SyntaxNode, source: string): ScopeTable | null {
  let perTree = SCOPE_TABLES.get(p.tree);
  if (!perTree) SCOPE_TABLES.set(p.tree, (perTree = new Map()));
  let table = perTree.get(p.id);
  if (table === undefined) {
    table = readScopeTable(p, source);
    perTree.set(p.id, table);
  }
  return table;
}

function readScopeTable(p: SyntaxNode, source: string): ScopeTable | null {
  const names = new Map<string, Binding>();
  switch (p.type) {
    case 'fun_expression': {
      const args = p.namedChildren.filter((c) => c.type === 'argument_patterns');
      for (const a of args) collectPattern(a, source, names);
      return { names, hiddenIn: args.map((a) => a.id) };
    }
    case 'function_or_value_defn': {
      // A function's parameters are in scope in its body, not in its own left-hand side;
      // a local `let rec f … and g …` sees its own names too.
      const lefts = p.namedChildren.filter((c) => c.type === 'function_declaration_left' || c.type === 'value_declaration_left');
      const recursiveLocal = isLocalDefn(p) && p.children.some((c) => !c.isNamed && c.type === 'rec');
      for (const left of lefts) {
        const params = left.type === 'function_declaration_left'
          ? left.namedChildren.filter((c) => c.type === 'argument_patterns')
          : left.namedChildren.flatMap((c) => (c.type === 'identifier_pattern' ? c.namedChildren.slice(1) : []));
        for (const param of params) collectPattern(param, source, names);
        const own = ownName(left, source);
        if (recursiveLocal && own !== null && !names.has(own)) names.set(own, UNTYPED);
      }
      return { names, hiddenIn: lefts.map((l) => l.id) };
    }
    case 'declaration_expression': {
      // A local `let` / `use` is in scope in its continuation (the `in` part); a module's `let` is a declaration.
      const continuation = p.childForFieldName('in');
      if (!continuation) return null;
      const children = p.namedChildren.filter((c) => c.id !== continuation.id);
      children.forEach((c, i) => {
        // `use r = new Repo()` / `use! c = conn ()`: the name, then its initializer, straight under the declaration.
        if (c.type === 'identifier') {
          const init = children[i + 1] ?? null;
          if (hasKeyword(p, 'use!')) names.set(getNodeText(c, source), UNTYPED);
          else names.set(getNodeText(c, source), new Binding((depth) => expressionType(init, source, depth + 1), undefined, init));
        } else if (c.type === 'function_or_value_defn') {
          collectDefn(c, source, names);
        }
      });
      return { names, visibleIn: continuation.id };
    }
    case 'rule': {
      // `| Some v -> g v`: what the pattern binds is in scope past it.
      const pattern = p.childForFieldName('pattern');
      if (!pattern) return null;
      collectPattern(pattern, source, names);
      return { names, hiddenIn: [pattern.id] };
    }
    case 'for_expression':
    case 'short_comp_expression': {
      // `for x in xs do g x`, `for i = 0 to n do g i`, `[ for x in xs -> g x ]`: what the loop binds is in scope in its body alone.
      const parts = codeChildren(p);
      const [bound] = parts;
      const body = parts[parts.length - 1];
      if (!bound || !body || parts.length < 3) return null;
      if (bound.type === 'identifier') names.set(getNodeText(bound, source), typed('int'));
      else collectPattern(bound, source, names);
      return { names, visibleIn: body.id };
    }
    case 'method_or_prop_defn': {
      // `member this.M (r: Repo) = …`: the self identifier is the type the member is declared in.
      const self = p.childForFieldName('name')?.childForFieldName('instance');
      for (const arg of p.childrenForFieldName('args')) if (arg) collectPattern(arg, source, names);
      if (self) names.set(getNodeText(self, source), new Binding(() => enclosingTypeName(p, source)));
      return { names };
    }
    default: {
      if (!isTypeDefinition(p)) return null;
      // A type's `as self`, its primary constructor's parameters, and `base`.
      const ctor = p.namedChildren.find((c) => c.type === 'primary_constr_args');
      if (ctor) {
        collectPattern(ctor, source, names);
        const self = ctor.descendantsOfType('class_as_reference')[0]?.namedChild(0);
        if (self) names.set(getNodeText(self, source), new Binding(() => ownTypeName(p, source)));
      }
      const inherit = p.descendantsOfType('class_inherits_decl')[0];
      if (inherit) {
        const base = inherit.namedChildren.find((c) => typePath(c, source) !== null);
        names.set('base', typed(base ? typePath(base, source) : null));
      }
      return names.size > 0 ? { names } : null;
    }
  }
}

/** Whether `node` is written with keyword `word` of its own. */
function hasKeyword(node: SyntaxNode, word: string): boolean {
  return node.children.some((c) => !c.isNamed && c.type === word);
}

/** Whether a `let` is local to an expression, rather than a module's or a class's declaration. */
function isLocalDefn(defn: SyntaxNode): boolean {
  const decl = defn.parent;
  return decl?.type === 'declaration_expression' && decl.childForFieldName('in') !== null;
}

/** The name a binding's left-hand side declares: `f` of `f x y`, `x` of `x : int`. */
function ownName(left: SyntaxNode, source: string): string | null {
  const head = left.type === 'function_declaration_left'
    ? left.namedChildren.find((c) => PATH_NODES.has(c.type))
    : left.namedChildren.find((c) => c.type === 'identifier_pattern')?.namedChild(0);
  return singleName(head ?? null, source);
}

/** A type definition node: its children hold the type's name, its primary constructor and its body. */
function isTypeDefinition(node: SyntaxNode): boolean {
  return node.type.endsWith('_type_defn') || node.type === 'type_extension';
}

/** The name of the type a member is declared in. */
function enclosingTypeName(at: SyntaxNode, source: string): string | null {
  for (let p = at.parent; p; p = p.parent) if (isTypeDefinition(p)) return ownTypeName(p, source);
  return null;
}

/** The type a type definition declares, by its name and how many type parameters it has (see `withTypeArguments`). */
function ownTypeName(defn: SyntaxNode, source: string): string | null {
  const declared = defn.namedChildren.find((c) => c.type === 'type_name');
  const id = declared?.childForFieldName('type_name') ?? declared?.namedChild(0);
  return declared && id ? withTypeArguments(getNodeText(id, source), declaredTypeParameters(declared).length) : null;
}

/** What a local `let name … = body` binds: `name` typed by its annotation, else by its body's value; a function's own name untyped. */
function collectDefn(defn: SyntaxNode, source: string, into: Map<string, Binding>): void {
  for (const left of defn.namedChildren) {
    if (left.type === 'function_declaration_left') {
      const own = ownName(left, source);
      if (own === 'struct') {
        // The keyword of `let struct (a, b) = …`, which the grammar takes for a function's name.
        for (const taken of left.namedChildren) if (taken.type === 'argument_patterns') collectPattern(taken, source, into);
        continue;
      }
      if (own !== null && !into.has(own)) into.set(own, UNTYPED);
      continue;
    }
    if (left.type !== 'value_declaration_left') continue;
    const pattern = left.namedChildren.find((c) => c.type.endsWith('_pattern'));
    if (!pattern) continue;
    const name = pattern.type === 'identifier_pattern' && pattern.namedChildCount === 1 ? singleName(pattern.namedChild(0), source) : null;
    if (name === null) {
      // A destructuring or parameterised pattern: its own annotations, if any.
      collectPattern(pattern, source, into);
      continue;
    }
    const body = defn.childForFieldName('body');
    const annotation = defn.namedChildren.find((c) => !c.equals(left) && !(body && c.equals(body)) && writtenType(c, source) !== null);
    // `let! x = work` binds what running `work` gives, which its builder decides.
    if (!into.has(name)) into.set(name, annotation ? annotated(annotation, source) : hasKeyword(defn, 'let!') ? UNTYPED : new Binding((depth) => expressionType(body, source, depth + 1), undefined, body));
  }
}

/** The names a pattern binds, each with the type the pattern states for it: `(r: Repo)`, `:? Repo as r`. */
/** The items of `(a, b)` in a pattern, which the grammar reads as a parenthesised `repeat_pattern`. */
function tuplePatternItems(paren: SyntaxNode): SyntaxNode[] {
  const inner = paren.namedChildren[0];
  if (!inner) return [];
  return inner.type === 'repeat_pattern' ? inner.namedChildren : [inner];
}

function collectPattern(pattern: SyntaxNode, source: string, into: Map<string, Binding>): void {
  const add = (name: string | null, binding: Binding): void => {
    if (name !== null && !into.has(name)) into.set(name, binding);
  };
  switch (pattern.type) {
    case 'typed_pattern': {
      const inner = pattern.namedChild(0);
      if (!inner) return;
      // `r: Repo` types the name. Around anything else — `(x: int, y) : Result`, a member's
      // arguments and its result type — the annotation is not the name's: what is inside says.
      if (inner.type === 'identifier_pattern' && inner.namedChildCount === 1) {
        const type = pattern.namedChildren.find((c, i) => i > 0 && writtenType(c, source) !== null);
        add(singleName(inner.namedChild(0), source), type ? annotated(type, source) : UNTYPED);
      } else {
        collectPattern(inner, source, into);
      }
      return;
    }
    case 'type_check_pattern': {
      const as = pattern.namedChildren.find((c) => c.type === 'identifier');
      const type = pattern.namedChildren.find((c) => typePath(c, source) !== null && c.type !== 'identifier');
      if (as) add(getNodeText(as, source), typed(type ? typePath(type, source) : null));
      return;
    }
    case 'identifier_pattern': {
      // `x` binds `x`; `Some v`, `Circle r` name a case, then bind what its fields hold:
      // a name written as a field holds that field.
      const [head, ...fields] = pattern.namedChildren;
      if (fields.length === 0) {
        add(singleName(head ?? null, source), UNTYPED);
        return;
      }
      const casePath = head ? pathOf(head, source) : null;
      const items = fields.length === 1 && fields[0]!.type === 'paren_pattern' ? tuplePatternItems(fields[0]!) : fields;
      items.forEach((item, index) => {
        const name = item.type === 'identifier_pattern' && item.namedChildCount === 1 ? singleName(item.namedChild(0), source) : null;
        if (name !== null && casePath) add(name, new Binding(() => null, { path: casePath.segments, index, of: items.length }));
        else collectPattern(item, source, into);
      });
      return;
    }
    case 'identifier':
      add(getNodeText(pattern, source), UNTYPED);
      return;
    default:
      for (const c of pattern.namedChildren) {
        // A type written in a pattern binds nothing.
        if (c.type.endsWith('_type')) continue;
        if (PATH_NODES.has(c.type)) add(singleName(c, source), UNTYPED);
        else collectPattern(c, source, into);
      }
  }
}

/** F#'s names for the types of its literals, by the node the grammar reads each as. */
const LITERAL_TYPES: Readonly<Record<string, string>> = {
  int: 'int', xint: 'int', int64: 'int64', int16: 'int16', uint16: 'uint16', uint32: 'uint32', uint64: 'uint64',
  sbyte: 'sbyte', byte: 'byte', nativeint: 'nativeint', unativeint: 'unativeint', bignum: 'bigint',
  float: 'float', ieee32: 'float32', ieee64: 'float', decimal: 'decimal',
  string: 'string', verbatim_string: 'string', triple_quoted_string: 'string', bytearray: 'byte[]',
  char: 'char', bool: 'bool', unit: 'unit',
};


/** The F# type of a literal (`1` → `int`, `"a"` → `string`); null for anything else. */
export function literalType(node: SyntaxNode, source: string): string | null {
  if (isUnit(node)) return 'unit';
  if (node.type !== 'const') return null;
  const literal = node.namedChildren.find((c) => c.type !== 'block_comment' && c.type !== 'line_comment');
  if (!literal) return null;
  // `'a'B` is a byte; the grammar has one token for it and for `'a'`.
  if (literal.type === 'char' && getNodeText(literal, source).endsWith('B')) return 'byte';
  return LITERAL_TYPES[literal.type] ?? null;
}

/**
 * What `expr` evaluates to, as a path the resolver reads by F#'s scope rules —
 * a type, or a function, member or value whose own result type it takes — or
 * null when the source does not say. A path that starts at a local value has
 * that value's type in its place.
 */
export function expressionType(expr: SyntaxNode | null, source: string, depth = 0): string | null {
  if (!expr || depth > MAX_DEPTH) return null;
  switch (expr.type) {
    case 'paren_expression':
      return expressionType(expr.namedChild(expr.namedChildCount - 1), source, depth);
    case 'prefixed_expression': {
      const [first, ...rest] = tupleItems(expr, source);
      return first && rest.length === 0 && (first.prefix === null || first.prefix === 'new') ? expressionType(first.item, source, depth) : null;
    }
    case 'typecast_expression': {
      // `e :> T`, `e :?> T`.
      const type = expr.namedChildren.find((c, i) => i > 0 && typePath(c, source) !== null);
      return type ? typePath(type, source) : null;
    }
    case 'application_expression': {
      const applied = applicationOf(expr);
      return applied ? valuePath(applied.fn, source, depth) : null;
    }
    case 'typed_expression': {
      // `Repo<int>()` and `Factory.make<int> ()`: the name beside its type arguments.
      const path = expr.namedChild(0) ? valuePath(expr.namedChild(0)!, source, depth) : null;
      return path === null ? null : withTypeArguments(path, expressionTypeArguments(expr));
    }
    case 'declaration_expression':
      return expressionType(expr.childForFieldName('in'), source, depth);
    case 'sequential_expression':
      return expressionType(expr.namedChild(expr.namedChildCount - 1), source, depth);
    case 'const':
    case 'unit':
      return literalType(expr, source);
    default:
      return valuePath(expr, source, depth);
  }
}

/** What an application applies, and to how many argument groups; null for `xs[0]`, which takes an item out of what it is written after. */
function applicationOf(expr: SyntaxNode): { fn: SyntaxNode; groups: number } | null {
  let [fn, groups] = [expr, 0];
  while (fn.type === 'application_expression') {
    const [head, ...args] = codeChildren(fn);
    if (!head || args.some((a) => a.type === 'list_expression' && a.startIndex === head.endIndex)) return null;
    [fn, groups] = [head, groups + args.length];
  }
  return { fn, groups };
}

/**
 * What the type of the value `expr` gives is, as far as the tree shows it: a
 * type written there or where the local it names is bound, or the path of the
 * declaration that states it.
 */
export function statedType(expr: SyntaxNode | null, source: string, depth = 0): StatedType | undefined {
  if (!expr || depth > MAX_DEPTH) return undefined;
  const written = (type: WrittenType | null | undefined): StatedType | undefined => (type ? { kind: 'written', type } : undefined);
  const literal = literalType(expr, source);
  if (literal !== null) return written(namedType(literal));
  switch (expr.type) {
    case 'paren_expression':
      return statedType(codeChildren(expr)[0] ?? null, source, depth);
    case 'declaration_expression':
      return statedType(expr.childForFieldName('in'), source, depth);
    case 'sequential_expression': {
      const parts = codeChildren(expr);
      return statedType(parts[parts.length - 1] ?? null, source, depth);
    }
    case 'typecast_expression': {
      // `e :> T`, `e :?> T`, `(e : T)`.
      const type = codeChildren(expr).slice(1).map((c) => writtenType(c, source)).find((t) => t !== null);
      return written(type);
    }
    case 'prefixed_expression': {
      const [first, ...rest] = tupleItems(expr, source);
      if (!first || rest.length > 0) return undefined;
      return first.prefix === null ? undefined : prefixedType(first.prefix, first.item, source, depth);
    }
    case 'list_expression':
      return written({ kind: 'name', name: 'list`1', arguments: [itemType(expr, source)] });
    case 'array_expression':
      return written({ kind: 'array', of: itemType(expr, source) });
    case 'tuple_expression':
      return written({ kind: 'tuple', items: tupleItems(expr, source).map(({ item, prefix }) => {
        const type = prefix === null ? statedType(item, source, depth + 1) : prefixedType(prefix, item, source, depth + 1);
        return type?.kind === 'written' ? type.type : UNREAD;
      }) });
    case 'fun_expression':
      return written(functionType(expr, source));
    case 'application_expression': {
      const applied = applicationOf(expr);
      const path = applied ? valuePath(applied.fn, source, depth) : null;
      return applied && path !== null ? { kind: 'path', path, applied: applied.groups } : undefined;
    }
  }
  const path = pathOf(expr, source);
  const local = path?.segments.length === 1 ? bindingOf(path.segments[0]!, expr, source) : undefined;
  if (local) {
    if (local.field) return { kind: 'field', casePath: local.field.path.join('.'), index: local.field.index, of: local.field.of };
    if (local.annotation) return written(writtenType(local.annotation, source));
    if (local.initializer) return statedType(local.initializer, source, depth + 1);
    const type = local.type(depth);
    return type === null ? undefined : written(namedType(type));
  }
  const value = valuePath(expr, source, depth);
  return value === null ? undefined : { kind: 'path', path: value, applied: 0 };
}

/** The type of `operand` written after `prefix`: `new Repo()`, `-1`; of what is pointed to for `&x`. */
export function prefixedType(prefix: string, operand: SyntaxNode, source: string, depth = 0): StatedType | undefined {
  const type = statedType(operand, source, depth);
  if (prefix === 'new' || prefix === '&') return type;
  return type && (prefix === '-' || prefix === '+') ? { kind: 'signed', of: type } : undefined;
}

/** The type of the items written in a list or an array, where every one is a literal of that type. */
function itemType(list: SyntaxNode, source: string): WrittenType {
  const [first, ...rest] = codeChildren(list).map((item) => literalType(item, source));
  return first != null && rest.every((type) => type === first) ? namedType(first) : UNREAD;
}

/** The type of `fun (x: int) y -> …`: what it gives is not read. */
function functionType(lambda: SyntaxNode, source: string): WrittenType {
  const parameters = codeChildren(lambda).filter((c) => c.type === 'argument_patterns').flatMap(codeChildren);
  return parameters.reduceRight<WrittenType>((to, parameter) => {
    const type = parameter.type === 'typed_pattern' ? codeChildren(parameter).slice(1).map((c) => writtenType(c, source)).find((t) => t !== null) : undefined;
    return { kind: 'function', from: type ?? UNREAD, to };
  }, UNREAD);
}

const UNREAD: WrittenType = { kind: 'unread' };

/** The type a path without type arguments names (`int`), or one whose type arguments are only counted (`` Repo`1 ``). */
function namedType(name: string): WrittenType {
  return name.endsWith('[]') ? { kind: 'array', of: namedType(name.slice(0, -2)) } : { kind: 'name', name };
}

/** A type as the tree writes it; null for a node that is no type. */
export function writtenType(node: SyntaxNode, source: string): WrittenType | null {
  const parts = codeChildren(node);
  const read = (type: SyntaxNode | undefined): WrittenType => (type ? (writtenType(type, source) ?? UNREAD) : UNREAD);
  switch (node.type) {
    case 'simple_type':
    case 'paren_type':
    case 'atomic_type':
    case 'type_attribute':
      return parts.length === 1 ? writtenType(parts[0]!, source) : null;
    case 'long_identifier':
    case 'long_identifier_or_op':
    case 'identifier': {
      const name = typePath(node, source);
      return name === null ? null : { kind: 'name', name };
    }
    case 'generic_type':
    case 'postfix_type': {
      const name = typePath(node, source);
      if (name === null) return UNREAD;
      const list = node.type === 'generic_type' ? parts.find((c) => c.type === 'type_attributes') : undefined;
      return { kind: 'name', name, arguments: (node.type === 'postfix_type' ? parts.slice(0, 1) : list ? codeChildren(list) : []).map(read) };
    }
    case 'list_type':
      // `int[,]` is another type than `int[]`.
      return node.children.some((c) => !c.isNamed && c.type === '[]') ? { kind: 'array', of: read(parts[0]) } : UNREAD;
    case 'function_type':
      return { kind: 'function', from: read(parts[0]), to: read(parts[1]) };
    case 'compound_type': {
      const items = compoundItems(node);
      const last = items[items.length - 1]!;
      // The grammar takes `a * b -> c` for `a * (b -> c)`; F# reads `(a * b) -> c`.
      if (last.type !== 'function_type') return { kind: 'tuple', items: items.map(read) };
      const [lastItem, to] = codeChildren(last);
      return { kind: 'function', from: { kind: 'tuple', items: [...items.slice(0, -1), lastItem].map((c) => read(c)) }, to: read(to) };
    }
    case 'type_argument':
      // `^t` takes the types with the members its body calls.
      return hasKeyword(node, '^') || parts.length === 0 ? UNREAD : { kind: 'variable', name: getNodeText(parts[0]!, source) };
    case 'flexible_type':
    case 'struct_type':
    case 'anon_record_type':
    case 'constrained_type':
      return UNREAD;
    default:
      return null;
  }
}

/** The items of `a * b * c`, which the grammar nests to the right. */
function compoundItems(node: SyntaxNode): SyntaxNode[] {
  return codeChildren(node).flatMap((c) => (c.type === 'compound_type' ? compoundItems(c) : [c]));
}

/** The path a name or member-access expression stands for, its head replaced by the type a local binding states. */
function valuePath(node: SyntaxNode, source: string, depth: number): string | null {
  const path = pathOf(node, source);
  if (path) return receiverPath(path.segments, node, source, depth);
  if (node.type !== 'dot_expression') return node.type === 'typed_expression' ? expressionType(node, source, depth) : null;
  const base = node.childForFieldName('base');
  const field = node.childForFieldName('field');
  const owner = base ? expressionType(base, source, depth + 1) : null;
  const member = field ? pathOf(field, source) : null;
  return owner && member ? [owner, ...member.segments].join('.') : null;
}

/**
 * `segments` with a local head replaced by its type (`r.Items.Add` with
 * `r: Repo` → `Repo.Items.Add`); as written when no local binds the head (a
 * module, a type, a module or class value); null when a local binds it and the
 * source does not state its type.
 */
export function receiverPath(segments: readonly string[], at: SyntaxNode, source: string, depth = 0): string | null {
  const [head, ...rest] = segments;
  if (head === undefined) return null;
  const binding = bindingOf(head, at, source);
  if (binding === undefined) return segments.join('.');
  const type = binding.type(depth);
  return type === null ? null : [type, ...rest].join('.');
}
