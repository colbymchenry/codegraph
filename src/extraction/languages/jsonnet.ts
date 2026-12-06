import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText, getPrecedingDocstring } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';

/**
 * Jsonnet extraction.
 *
 * Jsonnet is a data-templating language: a file evaluates to ONE value, almost
 * always an object, and libraries (`.libsonnet`) are consumed by `import`ing
 * that value and reaching into it. So the two things that make this extractor
 * useful are both naming decisions, not node-type mappings:
 *
 * 1. **A node's `name` is exactly what a call site uses to reach it.** Object
 *    members carry their dotted member path — `{ dashboard: { new(t):: … } }`
 *    yields `dashboard.new`, not `new`. Leaf-only naming would collide (node
 *    ids hash (file, kind, name, line), so `{a: {name: n}, b: {name: n}}` would
 *    fold into one node), and the dotted form is what lets `g.dashboard.new()`
 *    resolve across files with an exact qualified-name hit.
 * 2. **`isExported` means "reachable as a member of what this file evaluates
 *    to"** — NOT "visible in the emitted JSON". Jsonnet's `::` marks a field
 *    hidden from OUTPUT, but hidden fields are still member-accessible and are
 *    exactly where library APIs live (grafonnet is almost entirely `::`).
 *    Treating `::` as private would delete the public surface of every real
 *    library. Visibility is recorded separately, for display only.
 *
 * The node-explosion guard is the *rooted* test: an object is only walked for
 * symbols when a static member path connects it to the file's returned value.
 * A callable's body is never rooted, so the data payload inside
 * `new(name):: { apiVersion: …, metadata: { … } }` produces ZERO nodes while
 * its calls still attribute to the method. Same for arrays, comprehensions and
 * conditionals — where no static path exists, we stay silent rather than guess.
 */

/** Ancestor-climb / plus-chain recursion bound. */
const MAX_CLIMB = 32;
/** Deepest member path we will name; beyond this the object is data, not API. */
const MAX_PATH_SEGMENTS = 12;

interface MemberPrefix {
  /** Dotted path segments from the file's returned value to this object. */
  path: string[];
  /** Whether that path is reachable from OUTSIDE the file (vs. a local bind). */
  exported: boolean;
  /**
   * This object is a callable's RETURNED value, so only its callable members
   * are API — everything else is the data the builder produces.
   *
   * The builder idiom (`local b = buildEcs(…); b.getExporter()`) puts real,
   * documented methods there, and skipping them wholesale loses them entirely.
   * But the same position is where a generated Kubernetes library puts its
   * manifest payload, and indexing THAT is the node explosion this whole
   * rooted-path scheme exists to prevent. Measured across the benchmark repos,
   * "is it callable" separates the two cleanly: 149 methods in a real
   * builder-heavy infra repo, and exactly ZERO in k8s-libsonnet (whose 36,652
   * in-body members are all data) and kubernetes-mixin.
   */
  methodsOnly?: boolean;
}

/** Text of a string literal, or null when it isn't a simple single-line one. */
function stringValue(node: SyntaxNode, source: string): string | null {
  if (node.type !== 'string') return null;
  const content = node.namedChildren.find((c) => c.type === 'string_content');
  if (!content) return ''; // `''` / `""` — a real, empty literal
  const text = getNodeText(content, source);
  return text.includes('\n') ? null : text;
}

/** `import 'x'` / `importstr 'x'` → `x`. Null for anything non-literal. */
function importPathOf(node: SyntaxNode, source: string): string | null {
  if (node.type !== 'import' && node.type !== 'importstr') return null;
  const str = node.namedChild(0);
  if (!str) return null;
  const value = stringValue(str, source);
  return value ? value : null;
}

function unwrapParens(node: SyntaxNode): SyntaxNode {
  let current = node;
  for (let i = 0; i < MAX_CLIMB && current.type === 'parenthesis'; i++) {
    const inner = current.namedChild(0);
    if (!inner) break;
    current = inner;
  }
  return current;
}

/** `a + b` (object composition) — NOT `a - b`, which shares the `binary` node. */
function isPlusBinary(node: SyntaxNode, source: string): boolean {
  if (node.type !== 'binary') return false;
  const op = node.childForFieldName('operator');
  return !!op && getNodeText(op, source).trim() === '+';
}

/**
 * Flatten an object-composition chain into its operands.
 * `(import 'a') + (import 'b') + { x: 1 }` → [import, import, object].
 */
function flattenComposition(node: SyntaxNode, source: string, out: SyntaxNode[], depth = 0): void {
  if (depth > MAX_CLIMB) return;
  const n = unwrapParens(node);

  if (isPlusBinary(n, source)) {
    const left = n.childForFieldName('left');
    const right = n.childForFieldName('right');
    if (left) flattenComposition(left, source, out, depth + 1);
    if (right) flattenComposition(right, source, out, depth + 1);
    return;
  }
  // `base { override: 1 }` — the sugar form of `base + { … }`.
  if (n.type === 'implicit_plus') {
    for (const child of n.namedChildren) flattenComposition(child, source, out, depth + 1);
    return;
  }
  out.push(n);
}

/** The `id` a `bind` declares (both `x = …` and `f(a) = …` forms). */
function bindName(node: SyntaxNode, source: string): string | null {
  const id = node.childForFieldName('function') ?? node.namedChild(0);
  if (!id || id.type !== 'id') return null;
  return getNodeText(id, source).trim() || null;
}

/**
 * A `bind`'s value. The grammar's generated node-types over-approximates the
 * `body` field to possibly be the `;` terminator, so that is filtered out; the
 * `x = expr` form carries no fields at all and the value is simply last.
 */
function bindBody(node: SyntaxNode): SyntaxNode | null {
  const body = node.childForFieldName('body');
  if (body && body.type !== ';') return body;
  const last = node.namedChild(node.namedChildCount - 1);
  if (!last || last.type === 'id' || last.type === 'params' || last.type === ';') return null;
  return last;
}

/**
 * A field's declared name. Returns null for a computed key (`[expr]: …`) and
 * for a `|||`-block key — neither has a static name, and inventing one would
 * produce a symbol no call site can ever reach.
 */
function fieldNameOf(node: SyntaxNode, source: string): string | null {
  const fieldname =
    node.childForFieldName('function') ?? node.namedChildren.find((c) => c.type === 'fieldname');
  if (!fieldname) return null;

  // `[expr]` — the computed form; its first token is the bracket.
  const firstToken = fieldname.child(0);
  if (firstToken && firstToken.type === '[') return null;

  const inner = fieldname.namedChild(0);
  if (!inner) return null;
  if (inner.type === 'id') return getNodeText(inner, source).trim() || null;
  if (inner.type === 'string') return stringValue(inner, source) || null;
  return null;
}

/**
 * The `:` / `::` / `:::` separator. `h` is an `inline:` rule in the grammar, so
 * the token is an anonymous direct child of `field` rather than a node of its
 * own. Only direct children are scanned, so a `:` nested inside the field's
 * value (a slice, say) can never be mistaken for the separator.
 */
function fieldSeparator(node: SyntaxNode): string {
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child) continue;
    if (child.type === ':::' || child.type === '::' || child.type === ':') return child.type;
  }
  return ':';
}

/** The field's value expression — always the last named child in both forms. */
function fieldValue(node: SyntaxNode): SyntaxNode | null {
  const last = node.namedChild(node.namedChildCount - 1);
  if (!last || last.type === 'fieldname' || last.type === 'params') return null;
  return last;
}

/** `params` node of a callable field/bind, if any. */
function paramsOf(node: SyntaxNode): SyntaxNode | null {
  return node.childForFieldName('params') ?? node.namedChildren.find((c) => c.type === 'params') ?? null;
}

/** `(a, b=1)` — the parameter list as written. */
function paramsText(params: SyntaxNode | null, source: string): string {
  if (!params) return '()';
  return `(${getNodeText(params, source).replace(/\s+/g, ' ').trim()})`;
}

/**
 * Does this field/bind declare a FUNCTION? Either the `name(args)::` sugar or
 * an explicit `function(args)` value. This is what makes a value object a
 * function body (data) instead of a namespace (API) — see `objectPrefix`.
 */
function isCallableDecl(node: SyntaxNode, value: SyntaxNode | null): boolean {
  // The `function` field is what the grammar sets for the `name(…)` sugar on
  // both `field` and `bind`. Checking it rather than `params` is what makes a
  // ZERO-argument declaration (`new():: …`, extremely common in Jsonnet
  // libraries) a callable instead of a plain data member.
  if (node.childForFieldName('function')) return true;
  if (paramsOf(node)) return true;
  return !!value && unwrapParens(value).type === 'anonymous_function';
}

/**
 * Member path from the file's returned value down to `obj`, or null when no
 * static path exists ("unrooted"). Unrooted objects contribute no symbols —
 * only their calls — which is the guard that keeps generated-manifest repos
 * from exploding the node count.
 */
function objectPrefix(obj: SyntaxNode, source: string): MemberPrefix | null {
  let current: SyntaxNode = obj;
  // Set once the climb crosses a lambda: everything above is reached only by
  // CALLING it, so the object is a callable's product no matter what encloses
  // it — including a file whose whole value is `function(params) { … }`, a very
  // common library shape whose body is a manifest, not an API surface.
  let crossedCallable = false;
  const result = (p: MemberPrefix | null): MemberPrefix | null =>
    p && crossedCallable ? { ...p, methodsOnly: true } : p;

  for (let i = 0; i < MAX_CLIMB; i++) {
    const parent: SyntaxNode | null = current.parent;
    if (!parent) return null;
    const type = parent.type;

    // Transparent wrappers — composition keeps the same member path.
    if (type === 'parenthesis' || type === 'implicit_plus') {
      current = parent;
      continue;
    }
    if (type === 'binary' && isPlusBinary(parent, source)) {
      current = parent;
      continue;
    }
    // `local x = 1; { … }` — only the BODY is transparent; a bind's own value
    // is reached through the `bind` branch below instead.
    if (type === 'local_bind') {
      const body = parent.namedChild(parent.namedChildCount - 1);
      if (body && body.equals(current)) {
        current = parent;
        continue;
      }
      return null;
    }

    // The file's returned value.
    if (type === 'document') return result({ path: [], exported: true });

    // `function(x) { … }` — the object is the lambda's body. Reaching it means
    // calling the lambda, so mark the crossing and keep climbing to whatever
    // binds it (which may be nothing at all, for a function-valued file).
    if (type === 'anonymous_function') {
      const body = parent.childForFieldName('body');
      if (body && body.equals(current)) {
        crossedCallable = true;
        current = parent;
        continue;
      }
      return null;
    }

    if (type === 'field') {
      const own = fieldPath(parent, source);
      // A callable's returned object is the builder's product: only its
      // callable members are API (see MemberPrefix.methodsOnly).
      if (isCallableDecl(parent, current)) {
        return own ? { ...own, methodsOnly: true } : null;
      }
      return result(own);
    }

    if (type === 'bind') {
      const name = bindName(parent, source);
      // A local is addressed bare in its lexical scope and is never reachable
      // from another file.
      if (!name) return null;
      return isCallableDecl(parent, current)
        ? { path: [name], exported: false, methodsOnly: true }
        : result({ path: [name], exported: false });
    }

    // array, args, conditional, objforloop, error, … — no static path.
    // Silent beats wrong.
    return null;
  }
  return null;
}

/** Member path of a `field` itself (its object's prefix plus its own name). */
function fieldPath(field: SyntaxNode, source: string): MemberPrefix | null {
  const name = fieldNameOf(field, source);
  if (!name) return null;

  // A field inside an object comprehension has an `objforloop` parent, not a
  // `member` — its name varies per iteration, so it is deliberately unrooted.
  const member = field.parent;
  if (!member || member.type !== 'member') return null;
  const obj = member.parent;
  if (!obj || obj.type !== 'object') return null;

  const outer = objectPrefix(obj, source);
  if (!outer || outer.path.length >= MAX_PATH_SEGMENTS) return null;
  // `methodsOnly` must survive the hop: a field nested inside a builder's
  // returned object is still inside it.
  return { path: [...outer.path, name], exported: outer.exported, methodsOnly: outer.methodsOnly };
}

/**
 * Anchor for docstring lookup. A `field`'s own previous sibling is never a
 * comment (its parent `member` has exactly one child), so climb to the wrapper
 * that actually sits among the comments.
 */
function docstringAnchor(node: SyntaxNode): SyntaxNode {
  let anchor = node;
  for (let i = 0; i < MAX_CLIMB; i++) {
    const parent = anchor.parent;
    if (!parent) break;
    if (parent.type === 'member' || parent.type === 'objlocal') {
      anchor = parent;
      continue;
    }
    // `local a = 1, b = 2;` — only the FIRST bind owns the preceding comment.
    if (parent.type === 'local_bind') {
      const first = parent.namedChildren.find((c) => c.type === 'bind');
      if (first && first.equals(anchor)) anchor = parent;
      break;
    }
    break;
  }
  return anchor;
}

/**
 * Is this `import` an operand of the file's ROOT expression? Those forward the
 * whole imported value into this file's members, so a member lookup that misses
 * locally must continue into them (see the resolver's whole-file forward rule).
 */
function isRootForward(node: SyntaxNode, source: string): boolean {
  let current: SyntaxNode = node;
  for (let i = 0; i < MAX_CLIMB; i++) {
    const parent: SyntaxNode | null = current.parent;
    if (!parent) return false;
    if (parent.type === 'document') return true;
    if (
      parent.type === 'parenthesis' ||
      parent.type === 'implicit_plus' ||
      (parent.type === 'binary' && isPlusBinary(parent, source))
    ) {
      current = parent;
      continue;
    }
    // `local` statements NEST — `local a = …; local b = …; <expr>` parses as
    // local_bind(a, local_bind(b, <expr>)) — so a file that binds its imports
    // before returning its value still has that value at the "root". Only the
    // body leg is transparent; a bind's own value is not a root operand.
    if (parent.type === 'local_bind') {
      const body = parent.namedChild(parent.namedChildCount - 1);
      if (body && body.equals(current)) {
        current = parent;
        continue;
      }
      return false;
    }
    return false;
  }
  return false;
}

/** Unresolved `imports` reference from the innermost enclosing symbol. */
function addImportRef(ctx: ExtractorContext, importPath: string, anchor: SyntaxNode): void {
  if (ctx.nodeStack.length === 0) return;
  const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
  if (!fromNodeId) return;
  ctx.addUnresolvedReference({
    fromNodeId,
    referenceName: importPath,
    referenceKind: 'imports',
    line: anchor.startPosition.row + 1,
    column: anchor.startPosition.column,
  });
}

/** An anonymous (`local g = import …` / bare) import node plus its reference. */
function emitFileImport(
  ctx: ExtractorContext,
  importPath: string,
  anchor: SyntaxNode,
  source: string,
  isExported = false
): void {
  ctx.createNode('import', importPath, anchor, {
    signature: getNodeText(anchor, source).replace(/\s+/g, ' ').trim().slice(0, 100),
    isExported,
  });
  addImportRef(ctx, importPath, anchor);
}

/**
 * Callee name for a `functioncall`, in the form a reader would write it.
 * `$`/`self` are rewritten to the member path they denote so they resolve like
 * any other member; `super`, computed indexing and inline-import callees have no
 * statically knowable target and are dropped.
 */
function calleeName(callee: SyntaxNode, source: string): string | null {
  const parts: string[] = [];
  let current = callee;

  for (let i = 0; i < MAX_CLIMB && current.type === 'fieldaccess'; i++) {
    const last = current.childForFieldName('last');
    if (!last) return null;
    parts.unshift(getNodeText(last, source).trim());
    const next = current.namedChild(0);
    if (!next) return null;
    current = next;
  }
  current = unwrapParens(current);

  if (current.type === 'id') {
    parts.unshift(getNodeText(current, source).trim());
    return parts.join('.') || null;
  }

  if (current.type === 'dollar') {
    // `$` is the file's outermost object. Only trust it when that object really
    // is the file's returned value.
    let outermost: SyntaxNode | null = null;
    let walk: SyntaxNode | null = current;
    for (let i = 0; i < MAX_CLIMB && walk; i++) {
      if (walk.type === 'object') outermost = walk;
      walk = walk.parent;
    }
    if (!outermost) return null;
    const prefix = objectPrefix(outermost, source);
    if (!prefix || prefix.path.length > 0 || !prefix.exported) return null;
    return parts.join('.') || null;
  }

  if (current.type === 'self') {
    // `self` is the innermost object literal under construction — which inside
    // a method body is the returned data, not the library object. Unrooted
    // there, so nothing is emitted, which is exactly right.
    let enclosing: SyntaxNode | null = current.parent;
    for (let i = 0; i < MAX_CLIMB && enclosing && enclosing.type !== 'object'; i++) {
      enclosing = enclosing.parent;
    }
    if (!enclosing || enclosing.type !== 'object') return null;
    const prefix = objectPrefix(enclosing, source);
    if (!prefix) return null;
    return [...prefix.path, ...parts].join('.') || null;
  }

  // A receiver we cannot type: an index expression (`resources.cluster[env].m()`)
  // or another call's result (`buildEcs(…).m()`). Jsonnet has no type
  // annotations and we do no return-value inference, so the receiver is a dead
  // end — but the METHOD name is still real. Emit it behind a leading dot, the
  // marker convention ArkTS uses for chained attributes, which routes the ref
  // to the unique-method-name matcher instead of ordinary lexical resolution.
  if (current.type === 'indexing' || current.type === 'functioncall') {
    return parts.length > 0 ? `.${parts.join('.')}` : null;
  }

  return null;
}

/** Walk the members of a rooted object, emitting symbols under `prefix`. */
function emitObjectMembers(obj: SyntaxNode, prefix: MemberPrefix, ctx: ExtractorContext): void {
  for (const member of obj.namedChildren) {
    if (member.type !== 'member') {
      // `objforloop` (comprehension) and anything unexpected: no symbols, but
      // their calls still matter.
      ctx.visitNode(member);
      continue;
    }
    const inner = member.namedChild(0);
    if (!inner) continue;
    if (inner.type === 'field') {
      emitField(inner, prefix, ctx);
    } else {
      // `objlocal` (→ its `bind`) and `assert` route through the normal walk.
      ctx.visitNode(inner);
    }
  }
}

function emitField(field: SyntaxNode, prefix: MemberPrefix, ctx: ExtractorContext): void {
  const { source } = ctx;
  const value = fieldValue(field);
  const name = fieldNameOf(field, source);

  // Computed / non-static key: no symbol, but keep the calls inside it.
  if (!name) {
    if (value) ctx.visitNode(value);
    return;
  }
  // docsonnet metadata (`'#withName':: d.fn(help=…)`) documents the sibling
  // field rather than declaring anything. In generated k8s libraries these are
  // roughly half of all fields.
  if (name.startsWith('#')) return;

  const path = [...prefix.path, name];
  if (path.length > MAX_PATH_SEGMENTS) {
    if (value) ctx.visitNode(value);
    return;
  }

  const qualifiedName = path.join('.');
  const separator = fieldSeparator(field);
  const common = {
    qualifiedName,
    isExported: prefix.exported,
    visibility: (separator === '::' ? 'internal' : 'public') as 'internal' | 'public',
    docstring: getPrecedingDocstring(docstringAnchor(field), source),
  };

  // --- callable member -------------------------------------------------
  if (isCallableDecl(field, value)) {
    const params = paramsOf(field) ?? (value ? paramsOf(unwrapParens(value)) : null);
    const created = ctx.createNode('method', qualifiedName, field, {
      ...common,
      signature: `${paramsText(params, source)}${separator}`,
    });
    if (created && value) {
      ctx.pushScope(created.id);
      ctx.visitNode(value);
      ctx.popScope();
    } else if (value) {
      ctx.visitNode(value);
    }
    return;
  }

  // Inside a builder's returned object, everything that is not itself callable
  // is the produced data. Emit no node for it, but keep walking: a method can
  // sit deeper (`main():: { spec: { getArn():: … } }`), and calls in the data
  // still belong to the enclosing symbol.
  if (prefix.methodsOnly) {
    if (value) {
      const inner: SyntaxNode[] = [];
      flattenComposition(value, source, inner);
      const nestedObjects = inner.filter((o) => o.type === 'object');
      if (nestedObjects.length > 0) {
        const nested: MemberPrefix = { path, exported: prefix.exported, methodsOnly: true };
        for (const operand of nestedObjects) emitObjectMembers(operand, nested, ctx);
        for (const operand of inner) {
          if (operand.type !== 'object') ctx.visitNode(operand);
        }
      } else {
        ctx.visitNode(value);
      }
    }
    return;
  }

  const operands: SyntaxNode[] = [];
  if (value) flattenComposition(value, source, operands);
  const importOperands = operands.filter((o) => o.type === 'import' || o.type === 'importstr');
  const objectOperands = operands.filter((o) => o.type === 'object');

  // --- named re-export: `dashboard: import 'dashboard.libsonnet'` ------
  // The member path is carried on `qualifiedName` while `name` stays the import
  // path, so the resolver can forward a member lookup through it with no
  // string parsing.
  for (const imp of importOperands) {
    const importPath = importPathOf(imp, source);
    if (!importPath) continue;
    ctx.createNode('import', importPath, imp, {
      ...common,
      signature: `${qualifiedName}${separator} import '${importPath}'`,
    });
    addImportRef(ctx, importPath, imp);
  }

  // --- namespace: an object-valued member ------------------------------
  if (objectOperands.length > 0) {
    const created = ctx.createNode('namespace', qualifiedName, field, {
      ...common,
      signature: `${qualifiedName}${separator} { … }`,
    });
    const nested: MemberPrefix = { path, exported: prefix.exported };
    if (created) ctx.pushScope(created.id);
    for (const operand of objectOperands) emitObjectMembers(operand, nested, ctx);
    // Non-object operands of a composition (`base + { … }`) still hold calls.
    for (const operand of operands) {
      if (operand.type !== 'object' && operand.type !== 'import' && operand.type !== 'importstr') {
        ctx.visitNode(operand);
      }
    }
    if (created) ctx.popScope();
    return;
  }

  if (importOperands.length > 0) return;

  // --- plain data member ------------------------------------------------
  const initText = value ? getNodeText(value, source).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  const created = ctx.createNode('property', qualifiedName, field, {
    ...common,
    signature: initText ? `${qualifiedName}${separator} ${initText}${initText.length >= 80 ? '…' : ''}` : undefined,
  });
  if (value) {
    if (created) ctx.pushScope(created.id);
    ctx.visitNode(value);
    if (created) ctx.popScope();
  }
}

function emitBind(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const { source } = ctx;
  const name = bindName(node, source);
  if (!name) return false;

  const body = bindBody(node);
  const peeled = body ? unwrapParens(body) : null;

  // `local g = import 'g.libsonnet';` — the alias itself is not a symbol; it is
  // an import, and the alias→file binding is recovered by the resolver's import
  // mappings. Emitting a `variable` here too would just be a duplicate.
  if (!paramsOf(node) && peeled && (peeled.type === 'import' || peeled.type === 'importstr')) {
    const importPath = importPathOf(peeled, source);
    if (importPath) {
      emitFileImport(ctx, importPath, node, source);
      return true;
    }
  }

  const docstring = getPrecedingDocstring(docstringAnchor(node), source);

  if (isCallableDecl(node, body)) {
    const params = paramsOf(node) ?? (peeled ? paramsOf(peeled) : null);
    const created = ctx.createNode('function', name, node, {
      signature: paramsText(params, source),
      isExported: false,
      docstring,
    });
    if (created && body) {
      ctx.pushScope(created.id);
      ctx.visitNode(body);
      ctx.popScope();
    } else if (body) {
      ctx.visitNode(body);
    }
    return true;
  }

  const initText = body ? getNodeText(body, source).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  const created = ctx.createNode('variable', name, node, {
    signature: initText ? `= ${initText}${initText.length >= 80 ? '…' : ''}` : undefined,
    isExported: false,
    docstring,
  });
  if (body) {
    if (created) ctx.pushScope(created.id);
    ctx.visitNode(body);
    if (created) ctx.popScope();
  }
  return true;
}

export const jsonnetExtractor: LanguageExtractor = {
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
  nameField: '',
  bodyField: '',
  paramsField: '',

  visitNode: (node, ctx) => {
    const { source } = ctx;

    if (node.type === 'object') {
      const prefix = objectPrefix(node, source);
      // Unrooted (function body, array element, comprehension, conditional
      // branch): emit nothing, but return false so the core walk still collects
      // the calls inside it and attributes them to the enclosing symbol.
      if (!prefix) return false;
      emitObjectMembers(node, prefix, ctx);
      return true;
    }

    if (node.type === 'bind') {
      return emitBind(node, ctx);
    }

    // A bare import that no `bind` or `field` already claimed — a root-level
    // composition operand, or one used inline as an argument.
    if (node.type === 'import' || node.type === 'importstr') {
      const importPath = importPathOf(node, source);
      if (importPath) emitFileImport(ctx, importPath, node, source, isRootForward(node, source));
      return true;
    }

    if (node.type === 'functioncall') {
      const callee = node.namedChild(0);
      const name = callee ? calleeName(callee, source) : null;
      if (name && ctx.nodeStack.length > 0) {
        const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
        if (fromNodeId) {
          ctx.addUnresolvedReference({
            fromNodeId,
            referenceName: name,
            referenceKind: 'calls',
            line: node.startPosition.row + 1,
            column: node.startPosition.column,
          });
        }
      }
      // Fall through: the core walk descends into the callee and the arguments,
      // so `f(g(1))` yields `f` and `g` exactly once each. Unlike a curried
      // apply chain, a Jsonnet `functioncall` never nests for one call site.
      return false;
    }

    return false;
  },
};
