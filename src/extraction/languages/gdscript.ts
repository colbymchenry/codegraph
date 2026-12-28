import * as path from 'path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getChildByField, getNodeText } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';

// PrestonKnopp/tree-sitter-gdscript (ABI 14). Where the wasm comes from and how
// to rebuild it: docs/grammars/tree-sitter-gdscript.md.
const text = (node: SyntaxNode, ctx: ExtractorContext): string => getNodeText(node, ctx.source);

/**
 * Only a complete literal is static: never search inside a nested expression.
 * A StringName `&"x"` names what a string does; a NodePath `^"x"` only where a
 * node path is read.
 */
function stringValue(node: SyntaxNode | null | undefined, ctx: ExtractorContext, nodePath = false): string | null {
  if (node?.type !== 'string' && node?.type !== 'string_name' && !(nodePath && node?.type === 'node_path')) return null;
  const value = text(node, ctx);
  const match = /^[&^]?(["'])([^\r\n\\]*?)\1$/.exec(value);
  return match?.[2] ?? null;
}

function addRef(ctx: ExtractorContext, node: SyntaxNode, name: string, kind: 'calls' | 'references' | 'function_ref' | 'imports' | 'extends' | 'instantiates'): void {
  const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
  if (fromNodeId && name) ctx.addUnresolvedReference({
    fromNodeId, referenceName: name, referenceKind: kind,
    line: node.startPosition.row + 1, column: node.startPosition.column,
  });
}

/**
 * A scene node reference: `$::Panel::Label` for `$Panel/Label`. The `$` tells it
 * from a signal or a class of the same name, and `::` keeps the node's own name
 * as the tail a failed reference waits under, so it binds again when its scene
 * comes back. Godot allows neither `:` nor `/` in a node name. A `%` only says
 * the name is unique in its scene.
 */
function addNodePathRef(ctx: ExtractorContext, node: SyntaxNode, nodePath: string): void {
  const segments = nodePath.trim().replace(/%/g, '').split('/').filter((s) => s !== '' && s !== '.' && s !== '..');
  if (segments.length > 0) addRef(ctx, node, `$::${segments.join('::')}`, 'references');
}

function visitChildren(node: SyntaxNode, ctx: ExtractorContext): void {
  for (const child of node.namedChildren) ctx.visitNode(child);
}

function baseName(node: SyntaxNode, ctx: ExtractorContext): string | null {
  const literal = node.namedChildren.find((c) => c.type === 'string');
  if (literal) return stringValue(literal, ctx);
  const type = node.namedChildren.find((c) => c.type === 'type');
  // `extends "res://base.gd".Inner` is a type whose attribute starts with the path.
  return type ? text(type, ctx).replace(/^(["'])(.*?)\1/, '$2') : null;
}

function argumentsOf(call: SyntaxNode): SyntaxNode[] {
  return getChildByField(call, 'arguments')?.namedChildren ?? [];
}

/** The file `node` loads, when it is a `preload` or `load` call of a literal path. */
function loadedPath(node: SyntaxNode | null | undefined, ctx: ExtractorContext): string | null {
  const callee = node?.type === 'call' ? node.namedChild(0) : null;
  if (callee?.type !== 'identifier') return null;
  const name = text(callee, ctx);
  return name === 'preload' || name === 'load' ? stringValue(argumentsOf(node!)[0], ctx) : null;
}

/** The type an `as` cast names: `o as T`, `(o as T)`, `o as Types.Inner`. */
function castType(node: SyntaxNode | null | undefined, ctx: ExtractorContext): string | null {
  while (node?.type === 'parenthesized_expression') node = node.namedChild(0);
  if (node?.type !== 'binary_operator' || getChildByField(node, 'op')?.type !== 'as') return null;
  const type = getChildByField(node, 'right');
  const named = type?.type === 'identifier' || (type?.type === 'attribute' && type.namedChildren.every((c) => c.type === 'identifier'));
  return named ? text(type!, ctx) : null;
}

/**
 * What a bare call of these names runs whatever the class declares: Godot 4's
 * Variant types, whose call constructs one, the `@GlobalScope` utility functions
 * and the `@GDScript` functions. A method of the same name is reached only as
 * `self.f()`, so `Vector2().normalized()` is no call on self.
 */
const GDSCRIPT_BUILTIN_CALLS: ReadonlySet<string> = new Set([
  // Variant types.
  'bool', 'int', 'float', 'String', 'StringName', 'NodePath', 'RID', 'Object', 'Callable', 'Signal',
  'Dictionary', 'Array', 'Vector2', 'Vector2i', 'Vector3', 'Vector3i', 'Vector4', 'Vector4i', 'Rect2',
  'Rect2i', 'Transform2D', 'Transform3D', 'Basis', 'Quaternion', 'AABB', 'Plane', 'Projection', 'Color',
  'PackedByteArray', 'PackedInt32Array', 'PackedInt64Array', 'PackedFloat32Array', 'PackedFloat64Array',
  'PackedStringArray', 'PackedVector2Array', 'PackedVector3Array', 'PackedVector4Array', 'PackedColorArray',
  // @GlobalScope.
  'abs', 'absf', 'absi', 'acos', 'acosh', 'angle_difference', 'asin', 'asinh', 'atan', 'atan2', 'atanh',
  'bezier_derivative', 'bezier_interpolate', 'bytes_to_var', 'bytes_to_var_with_objects', 'ceil', 'ceilf',
  'ceili', 'clamp', 'clampf', 'clampi', 'cos', 'cosh', 'cubic_interpolate', 'cubic_interpolate_angle',
  'cubic_interpolate_angle_in_time', 'cubic_interpolate_in_time', 'db_to_linear', 'deg_to_rad', 'ease',
  'error_string', 'exp', 'floor', 'floorf', 'floori', 'fmod', 'fposmod', 'hash', 'instance_from_id',
  'inverse_lerp', 'is_equal_approx', 'is_finite', 'is_inf', 'is_instance_id_valid', 'is_instance_valid',
  'is_nan', 'is_same', 'is_zero_approx', 'lerp', 'lerp_angle', 'lerpf', 'linear_to_db', 'log', 'max', 'maxf',
  'maxi', 'min', 'minf', 'mini', 'move_toward', 'nearest_po2', 'pingpong', 'posmod', 'pow', 'print',
  'print_rich', 'print_verbose', 'printerr', 'printraw', 'prints', 'printt', 'push_error', 'push_warning',
  'rad_to_deg', 'rand_from_seed', 'randf', 'randf_range', 'randfn', 'randi', 'randi_range', 'randomize',
  'remap', 'rid_allocate_id', 'rid_from_int64', 'rotate_toward', 'round', 'roundf', 'roundi', 'seed', 'sign',
  'signf', 'signi', 'sin', 'sinh', 'smoothstep', 'snapped', 'snappedf', 'snappedi', 'sqrt', 'step_decimals',
  'str', 'str_to_var', 'tan', 'tanh', 'type_convert', 'type_string', 'typeof', 'var_to_bytes',
  'var_to_bytes_with_objects', 'var_to_str', 'weakref', 'wrap', 'wrapf', 'wrapi',
  // @GDScript.
  'Color8', 'assert', 'char', 'convert', 'dict_to_inst', 'get_stack', 'inst_to_dict', 'is_instance_of', 'len',
  'load', 'ord', 'preload', 'print_debug', 'print_stack', 'range', 'type_exists',
]);

/**
 * A method held as a Callable: `m.bind(x)` refers to `m`, and `m.call(...)`,
 * `m.call_deferred(...)` and `m.callv(args)` run it, whatever the arguments.
 * A Callable's `callv` takes the arguments alone, so `object.callv(name, args)`
 * is Object's.
 */
function callableUse(name: string, call: SyntaxNode, ctx: ExtractorContext): 'function_ref' | 'calls' | null {
  const args = argumentsOf(call);
  if (name === 'bind') return 'function_ref';
  if (name === 'callv') return args.length === 1 && stringValue(args[0], ctx) === null ? 'calls' : null;
  return name === 'call' || name === 'call_deferred' ? 'calls' : null;
}

/**
 * The method Object's `call("m")`, `call_deferred(&"m")` or `callv("m", args)`
 * runs on what it is called on. On a method held as a Callable the string is an
 * argument instead: each is filed, and only the one that is a method resolves.
 */
function namedCall(name: string, call: SyntaxNode, ctx: ExtractorContext): string | null {
  if (name !== 'call' && name !== 'call_deferred' && name !== 'callv') return null;
  const method = stringValue(argumentsOf(call)[0], ctx);
  return method && /^[\p{L}_][\p{L}\p{N}_]*$/u.test(method) ? method : null;
}

/** A chain longer than this, in links after its head, is left without a receiver. */
const MAX_CHAIN_LINKS = 3;

/**
 * The receiver a chain's links before `end` make, as the resolver walks it: the
 * head's type, then `.field` for a member read, `.method()` for a call's result
 * and `[]` for an element of a typed collection, so `play.battle` is
 * `Play.battle`, `_make()` is `self._make()` and `walls[0]` is `Array[Wall][]`.
 * Null when a link is anything else.
 */
function chainType(children: SyntaxNode[], end: number, at: SyntaxNode, ctx: ExtractorContext): string | null {
  if (end - 1 > MAX_CHAIN_LINKS) return null;
  let type = expressionType(children[0], at, ctx);
  for (let i = 1; i < end && type; i++) {
    const link = children[i]!;
    const method = link.type === 'attribute_call' ? link.namedChild(0) : null;
    const indexed = link.type === 'attribute_subscript' ? link.namedChild(0) : null;
    if (link.type === 'identifier') type += `.${text(link, ctx)}`;
    // `.new()` makes an instance of the class it is called on, not a method's result.
    else if (method?.type === 'identifier' && text(method, ctx) === 'new') continue;
    else if (method?.type === 'identifier') type += `.${text(method, ctx)}()`;
    else if (indexed?.type === 'identifier') type += `.${text(indexed, ctx)}[]`;
    else return null;
  }
  return type;
}

/**
 * What a receiver expression is: a binding, a cast, a loaded file, a call on
 * self, an element of a typed collection, or a chain of those.
 */
function expressionType(node: SyntaxNode | undefined, at: SyntaxNode, ctx: ExtractorContext): string | null {
  if (!node) return null;
  if (node.type === 'identifier') return receiverName(node, at, ctx);
  if (node.type === 'call') {
    const loaded = loadedPath(node, ctx);
    if (loaded) return loaded;
    const callee = node.namedChild(0);
    if (callee?.type !== 'identifier') return null;
    const name = text(callee, ctx);
    return name === 'super' || GDSCRIPT_BUILTIN_CALLS.has(name) ? null : `self.${name}()`;
  }
  if (node.type === 'attribute') return chainType(node.namedChildren, node.namedChildCount, at, ctx);
  if (node.type === 'subscript') {
    const collection = expressionType(node.namedChild(0) ?? undefined, at, ctx);
    return collection && `${collection}[]`;
  }
  const cast = castType(node, ctx);
  if (cast || node.type !== 'parenthesized_expression') return cast;
  return expressionType(node.namedChild(0) ?? undefined, at, ctx);
}

/** A type as written, without the spaces `Dictionary[Key, Wall]` may have: the resolver reads it as one name. */
function writtenType(type: SyntaxNode, ctx: ExtractorContext): string {
  return text(type, ctx).replace(/\s+/g, '');
}

/** Bindings whose type is being worked out: `var a = b.f()` and `var b = a.g()` read each other. */
const typingBindings = new Set<number>();

/** Every assignment of a file, by the name it assigns: `x = v`, `x += v` and `self.x = v`. */
const assignmentsByTree = new WeakMap<object, Map<string, SyntaxNode[]>>();

function assignmentsTo(name: string, node: SyntaxNode, ctx: ExtractorContext): SyntaxNode[] {
  let byName = assignmentsByTree.get(node.tree);
  if (!byName) {
    assignmentsByTree.set(node.tree, byName = new Map());
    const pending = [node.tree.rootNode];
    for (let next = pending.pop(); next; next = pending.pop()) {
      for (const child of next.namedChildren) pending[pending.length] = child;
      if (next.type !== 'assignment' && next.type !== 'augmented_assignment') continue;
      const left = getChildByField(next, 'left');
      const parts = left?.type === 'attribute' ? left.namedChildren : [];
      const target = left?.type === 'identifier' ? left
        : parts.length === 2 && text(parts[0]!, ctx) === 'self' && parts[1]!.type === 'identifier' ? parts[1]! : null;
      if (!target) continue;
      const list = byName.get(text(target, ctx));
      if (list) list[list.length] = next;
      else byName.set(text(target, ctx), [next]);
    }
  }
  return byName.get(name) ?? [];
}

/** The class a node is in: a class_definition, or the script's source. */
function enclosingClass(node: SyntaxNode): SyntaxNode | null {
  let scope = node.parent;
  while (scope && scope.type !== 'class_definition' && scope.type !== 'source') scope = scope.parent;
  return scope;
}

/**
 * Whether a binding is given a value of another type than `made`, its
 * initializer's: anything but `null` or what makes the same. A local's
 * assignments are the rest of its block, a parameter's its function's body; a
 * member's are anywhere in its class, as `self.x`, or as `x` where no local,
 * parameter or `for` variable of that name is in view.
 */
function isReassigned(binding: SyntaxNode, made: string, ctx: ExtractorContext): boolean {
  const parameter = binding.parent?.type === 'parameters';
  const id = parameter ? binding.namedChildren.find((c) => c.type === 'identifier') : getChildByField(binding, 'name');
  const member = binding.parent?.type === 'class_body' || binding.parent?.type === 'source';
  const scope = member ? enclosingClass(binding) : parameter ? binding.parent!.parent : binding.parent;
  if (!id || !scope) return false;
  const from = member ? scope.startIndex : binding.endIndex;
  const name = text(id, ctx);
  return assignmentsTo(name, binding, ctx).some((assignment) => {
    if (assignment.startIndex < from || assignment.endIndex > scope.endIndex) return false;
    const left = getChildByField(assignment, 'left');
    const self = left?.type === 'attribute';
    if ((self && !member) || (member && enclosingClass(assignment)?.id !== scope.id)) return false;
    // `x = v` assigns what declares `x` there: a local or a parameter of that name, not the member.
    if (!self && left && bindingOf(name, left, ctx)?.id !== binding.id) return false;
    const value = getChildByField(assignment, 'right');
    if (assignment.type === 'augmented_assignment') return true;
    return value?.type !== 'null' && expressionType(value ?? undefined, assignment, ctx) !== made;
  });
}

/**
 * A static binding's type, or the exact script a preload/load names. Without a
 * written type, a binding is what its initializer makes, as a receiver the
 * resolver walks from where the binding is: a class, a cast, a call's result,
 * an element of a typed collection. A variable declared with a plain `=` and
 * given a value of another type later is a Variant.
 */
function bindingType(node: SyntaxNode, ctx: ExtractorContext): string | null {
  const type = getChildByField(node, 'type');
  if (type?.type === 'type') return writtenType(type, ctx);
  const value = getChildByField(node, 'value');
  if (!value || typingBindings.has(node.id)) return null;
  typingBindings.add(node.id);
  try {
    // The binding's own statement: it is not in view of its value.
    const made = loadedPath(value, ctx) ?? expressionType(value, node, ctx);
    // `:=` fixes the type for good; only a plain `=` leaves a variable open to another.
    const open = type?.type !== 'inferred_type' && (node.type === 'variable_statement' || node.parent?.type === 'parameters');
    return made && open && isReassigned(node, made, ctx) ? null : made;
  } finally {
    typingBindings.delete(node.id);
  }
}

/**
 * What declares the `name` read at `at`: a `for` variable, a parameter of a
 * function, `_init` or a lambda, or a binding in view. Parameters and
 * preceding locals shadow class members, and bindings in a sibling method or
 * inner class are never in view. Past a class, an inner class sees its outer
 * classes' constants, but not their instance fields. Null when no binding is
 * in view: a method, a signal, a class, or an unresolved dynamic name.
 */
function bindingOf(name: string, at: SyntaxNode, ctx: ExtractorContext): SyntaxNode | null {
  let pastClass = false;
  let scope: SyntaxNode | null = at.parent;
  const named = (node: SyntaxNode, field: string): boolean => {
    const child = getChildByField(node, field);
    return !!child && text(child, ctx) === name;
  };
  while (scope) {
    if (scope.type === 'for_statement' && named(scope, 'left')) return scope;
    if (scope.type === 'function_definition' || scope.type === 'constructor_definition' || scope.type === 'lambda') {
      const params = getChildByField(scope, 'parameters');
      for (const param of params?.namedChildren ?? []) {
        const id = param.type === 'identifier' ? param : param.namedChildren.find((c) => c.type === 'identifier');
        if (id && text(id, ctx) === name) return param;
      }
    }
    if (scope.type === 'body' || scope.type === 'class_body' || scope.type === 'source') {
      for (const child of [...scope.namedChildren].reverse()) {
        if (scope.type === 'body' && child.startIndex >= at.startIndex) continue;
        const inView = child.type === 'const_statement' || (child.type === 'variable_statement' && !pastClass);
        if (inView && named(child, 'name')) return child;
      }
    }
    if (scope.type === 'class_definition') pastClass = true;
    scope = scope.parent;
  }
  return null;
}

/**
 * The type a condition says `name` is when it is `holds`: `name is T`, a side
 * of an `and` that is true, `not` turning it about, or a side of an `or` that
 * is false. `name is not T` is the test negated.
 */
function testedType(test: SyntaxNode | null, name: string, holds: boolean, ctx: ExtractorContext): string | null {
  while (test?.type === 'parenthesized_expression') test = test.namedChild(0);
  if (test?.type === 'unary_operator') {
    const op = test.child(0)?.type;
    return op === 'not' || op === '!' ? testedType(test.namedChild(0), name, !holds, ctx) : null;
  }
  if (test?.type !== 'binary_operator') return null;
  const ops = test.childrenForFieldName('op').map((op) => op.type);
  const [left, right] = [getChildByField(test, 'left'), getChildByField(test, 'right')];
  if (ops.length === 1 && (ops[0] === 'and' || ops[0] === '&&') && holds) {
    return testedType(left, name, true, ctx) ?? testedType(right, name, true, ctx);
  }
  if (ops.length === 1 && (ops[0] === 'or' || ops[0] === '||') && !holds) {
    return testedType(left, name, false, ctx) ?? testedType(right, name, false, ctx);
  }
  if (ops[0] !== 'is' || holds === ops.includes('not') || left?.type !== 'identifier' || text(left, ctx) !== name) return null;
  const named = right?.type === 'identifier' || (right?.type === 'attribute' && right.namedChildren.every((c) => c.type === 'identifier'));
  return named ? text(right!, ctx) : null;
}

/** Whether `name` is assigned anything between two points of a file. */
function assignedBetween(name: string, from: number, to: number, at: SyntaxNode, ctx: ExtractorContext): boolean {
  return assignmentsTo(name, at, ctx).some((assignment) => assignment.startIndex >= from && assignment.startIndex < to);
}

/** The statements a branch ends every way through it with: what follows the `if` runs only when its condition is false. */
const LEAVING_STATEMENTS: ReadonlySet<string> = new Set(['return_statement', 'break_statement', 'continue_statement']);

/**
 * The type a type test gives `name` read at `at`, within one function: inside
 * `if name is T:` or `elif name is T:`, never their `else`, and after an
 * `if not name is T:` whose branch has no `elif` or `else` and ends in
 * `return`, `break` or `continue`. The innermost test counts, and only while
 * nothing is assigned to `name` between the test and `at`.
 */
function narrowedType(name: string, at: SyntaxNode, ctx: ExtractorContext): string | null {
  const declared = bindingOf(name, at, ctx);
  const same = (test: SyntaxNode): boolean => bindingOf(name, test, ctx)?.id === declared?.id;
  for (let node = at; node.parent; node = node.parent) {
    const scope = node.parent;
    if (scope.type === 'function_definition' || scope.type === 'constructor_definition' || scope.type === 'lambda' ||
      scope.type === 'class_definition' || scope.type === 'source') return null;
    if (scope.type !== 'body') continue;
    const earlier = scope.namedChildren.filter((c) => c.endIndex <= node.startIndex && c.type === 'if_statement').reverse();
    for (const exit of earlier) {
      const condition = getChildByField(exit, 'condition');
      const branch = getChildByField(exit, 'body')?.namedChildren.filter((c) => c.type !== 'comment');
      const leaves = !!branch && branch.length > 0 && LEAVING_STATEMENTS.has(branch[branch.length - 1]!.type);
      if (!condition || !leaves || getChildByField(exit, 'alternative')) continue;
      const type = testedType(condition, name, false, ctx);
      if (type && same(condition)) return assignedBetween(name, condition.endIndex, at.startIndex, at, ctx) ? null : type;
    }
    const branch = scope.parent;
    if ((branch?.type === 'if_statement' || branch?.type === 'elif_clause') && getChildByField(branch, 'body')?.id === scope.id) {
      const condition = getChildByField(branch, 'condition');
      const type = condition && testedType(condition, name, true, ctx);
      if (type && same(condition)) return assignedBetween(name, condition.endIndex, at.startIndex, at, ctx) ? null : type;
    }
  }
  return null;
}

/** Keep receiver evidence rather than reducing every object call to a bare name. */
function receiverName(receiver: SyntaxNode, at: SyntaxNode, ctx: ExtractorContext): string | null {
  if (receiver.type !== 'identifier') return null;
  const name = text(receiver, ctx);
  if (name === 'self' || name === 'super') return name;
  const narrowed = narrowedType(name, at, ctx);
  if (narrowed) return narrowed;
  const binding = bindingOf(name, at, ctx);
  if (!binding) return name; // a globally registered class, or an unresolved dynamic receiver
  if (binding.type !== 'for_statement') return bindingType(binding, ctx);
  const explicit = getChildByField(binding, 'type');
  if (explicit) return writtenType(explicit, ctx);
  // `[*]`: what iterating gives, an Array's element or a Dictionary's key.
  const collection = expressionType(getChildByField(binding, 'right') ?? undefined, binding, ctx);
  return collection && `${collection}[*]`;
}

/**
 * The method a callable names: `m`, `self.m` or `a.b.m`, each maybe with
 * `.bind(...)` or `.unbind(n)`, or `Callable(o, "m")`. A method on another
 * object is filed on what the links before it make, as a call is. A bare `m`
 * that a parameter, a `for` variable or a binding in view declares is the
 * value it holds, not a method.
 */
function callableMethod(node: SyntaxNode | undefined, ctx: ExtractorContext): string | null {
  if (node?.type === 'identifier') return bindingOf(text(node, ctx), node, ctx) ? null : text(node, ctx);
  if (node?.type === 'attribute') {
    const parts = node.namedChildren;
    const last = parts[parts.length - 1];
    const bound = last?.type === 'attribute_call' ? last.namedChild(0) : null;
    const end = bound && (text(bound, ctx) === 'bind' || text(bound, ctx) === 'unbind') ? parts.length - 1 : parts.length;
    const method = parts[end - 1];
    if (method?.type !== 'identifier') return null;
    if (end === 1) return callableMethod(method, ctx);
    const owner = chainType(parts, end - 1, node, ctx);
    return owner && `${owner}.${text(method, ctx)}`;
  }
  if (node?.type === 'call' && node.namedChild(0) && text(node.namedChild(0)!, ctx) === 'Callable') {
    const [target, name] = argumentsOf(node);
    const method = stringValue(name, ctx);
    if (!target || !method) return null;
    if (text(target, ctx) === 'self') return method;
    const owner = expressionType(target, node, ctx);
    return owner && `${owner}.${method}`;
  }
  return null;
}

/**
 * The handler a connect registers, at the connect's own position so the signal
 * pass can pair the two. Godot 3 names it in two arguments: `self, "m"`.
 */
function addHandlerRef(ctx: ExtractorContext, site: SyntaxNode, args: SyntaxNode[], at: number): void {
  const target = args[at];
  const godot3 = target?.type === 'identifier' && text(target, ctx) === 'self';
  const method = godot3 ? stringValue(args[at + 1], ctx) : callableMethod(target, ctx);
  if (method) addRef(ctx, site, method, 'function_ref');
}

/**
 * The handlers a connect registers. A first argument that is a string names the
 * signal, and three arguments mean `Object.connect(sig, self, "m")`, with the
 * signal maybe in a variable. Two arguments can be `sig.connect(m, flags)` or
 * `object.connect(sig, m)`, which only resolution can tell: each that isn't
 * written as flags is filed, and only a method of that name binds.
 */
function addConnectHandlers(ctx: ExtractorContext, site: SyntaxNode, args: SyntaxNode[]): void {
  if (stringValue(args[0], ctx) !== null || args.length >= 3) {
    addHandlerRef(ctx, site, args, 1);
    return;
  }
  addHandlerRef(ctx, site, args, 0);
  const second = args[1];
  if (second && second.type !== 'integer' && !/\bCONNECT_/.test(text(second, ctx))) addHandlerRef(ctx, site, args, 1);
}

/** Three arguments are `Object.connect`: the receiver isn't a signal, whatever else it is. */
function isObjectConnect(args: SyntaxNode[]): boolean {
  return args.length >= 3;
}

/**
 * A signal's use is filed as `<signal>.emit` or `<signal>.connect`. The name is
 * what tells the signal pass the two apart: it stays on the edge as `refName`.
 */
function addSignalUse(ctx: ExtractorContext, site: SyntaxNode, signal: string, method: string): void {
  addRef(ctx, site, `${signal}.${method === 'connect' ? 'connect' : 'emit'}`, 'references');
}

/**
 * A signal a string names is `&name` after what the call is on, so that
 * `obj.connect("s", h)` is `Obj.&s.connect` and `obj.s.connect(h)` stays
 * `Obj.s.connect`: resolution tells by it what the call is on, and reads a
 * project method of the called name there as that method's call.
 */
function addNamedSignalUse(ctx: ExtractorContext, site: SyntaxNode, owner: string, signal: string, method: string): void {
  addSignalUse(ctx, site, owner === 'self' ? `&${signal}` : `${owner}.&${signal}`, method);
}

/** A call of `name` on what `receiver` is; `new` makes one of that class. */
function addChainCall(ctx: ExtractorContext, call: SyntaxNode, name: string, receiver: string | null): void {
  if (!receiver) return;
  if (name === 'new') addRef(ctx, call, receiver, 'instantiates');
  else addRef(ctx, call, `${receiver}.${name}`, 'calls');
}

/** Shared by declaration and function-body walkers. The caller walks children. */
function expression(node: SyntaxNode, ctx: ExtractorContext): boolean {
  if (node.type === 'get_node') {
    addNodePathRef(ctx, node, text(node, ctx).replace(/^\$/, '').replace(/["']/g, ''));
    return true;
  }
  if (node.type === 'call') {
    const callee = node.namedChild(0);
    if (callee?.type !== 'identifier') return true;
    const name = text(callee, ctx);
    const args = argumentsOf(node);
    if (name === 'preload' || name === 'load') {
      const file = loadedPath(node, ctx);
      if (file) {
        ctx.createNode('import', file, node, { signature: text(node, ctx) });
        addRef(ctx, node, file, 'imports');
        // A second reference from the file itself: the symbol's says who loads
        // it, and the file's is the one a file's list of imports reads.
        const fileId = ctx.nodeStack[0];
        if (fileId && fileId !== ctx.nodeStack[ctx.nodeStack.length - 1]) {
          ctx.addUnresolvedReference({ fromNodeId: fileId, referenceName: file, referenceKind: 'imports',
            line: node.startPosition.row + 1, column: node.startPosition.column });
        }
      }
    } else if (name === 'get_node' || name === 'get_node_or_null' || name === 'has_node') {
      const nodePath = stringValue(args[0], ctx, true);
      if (nodePath) addNodePathRef(ctx, node, nodePath);
    } else if (name === 'emit_signal' || name === 'connect') {
      const signal = stringValue(args[0], ctx);
      if (signal) addNamedSignalUse(ctx, node, 'self', signal, name);
      if (name === 'connect') addConnectHandlers(ctx, node, args);
    } else if (name === 'super') {
      const owner = ctx.nodes.find((n) => n.id === ctx.nodeStack[ctx.nodeStack.length - 1]);
      if (owner?.kind === 'method') addRef(ctx, node, `super.${owner.name}`, 'calls');
    } else if (name === 'Callable') {
      // `Callable(o, "m")` holds o's method m, wherever it is written.
      const method = callableMethod(node, ctx);
      if (method) addRef(ctx, node, method, 'function_ref');
    } else if (namedCall(name, node, ctx)) {
      addRef(ctx, node, namedCall(name, node, ctx)!, 'calls');
    } else if (!GDSCRIPT_BUILTIN_CALLS.has(name)) {
      // A bare call of a builtin's name runs the builtin, not a method of that name.
      addRef(ctx, node, name, 'calls');
    }
    return true;
  }
  if (node.type === 'attribute') {
    const children = node.namedChildren;
    for (let i = 1; i < children.length; i++) {
      const call = children[i]!;
      if (call.type !== 'attribute_call') continue;
      const method = call.namedChild(0);
      if (method?.type !== 'identifier') continue;
      const name = text(method, ctx);
      const receiver = children[0]!;
      const held = callableUse(name, call, ctx);
      const named = namedCall(name, call, ctx);
      const addNamedCall = (on: string | null): void => {
        if (named && on) addRef(ctx, call, `${on}.${named}`, 'calls');
      };
      // `a.b.m.bind(x)`: the method is the last member read, on what the links before it make.
      // Only resolution tells a method from a field, and a field's Callable leads nowhere.
      if (held && i >= 2 && children[i - 1]!.type === 'identifier') {
        const type = chainType(children, i - 1, node, ctx);
        if (type) addRef(ctx, call, `${type}.${text(children[i - 1]!, ctx)}`, held);
        addNamedCall(chainType(children, i, node, ctx));
        continue;
      }
      const owner = receiverName(receiver, node, ctx);
      // An unknown receiver or a long chain hides which signal this is, but not its handler.
      if (!owner || i > 2) {
        if (name === 'connect') addConnectHandlers(ctx, call, argumentsOf(call));
        else if (named) addNamedCall(chainType(children, i, node, ctx));
        else if (name !== 'emit') addChainCall(ctx, call, name, chainType(children, i, node, ctx));
        continue;
      }
      // A method held as a callable: `_changed.call_deferred()`, `_on_pick.bind(i)`. A
      // binding of that name holds a Callable or an object, whose `call` is its own.
      const head = text(receiver, ctx);
      if (i === 1 && held && owner === head && head !== 'self' && head !== 'super') {
        addRef(ctx, call, head, held);
        addNamedCall(head);
        continue;
      }
      if (named) {
        addNamedCall(i === 1 ? owner : chainType(children, i, node, ctx));
        continue;
      }
      // Godot 4's named RPC callable executes that method on remote peers.
      // Keep its actual method name; an unknown callable resolves to nothing,
      // and so does a binding, which holds a Callable of its own.
      if (name === 'rpc' || name === 'rpc_id') {
        if (i > 1) addRef(ctx, call, `${owner}.${text(children[1]!, ctx)}`, 'calls');
        else if (!bindingOf(head, receiver, ctx)) addRef(ctx, call, head, 'calls');
        continue;
      }
      const args = argumentsOf(call);
      const signalArgument = stringValue(args[0], ctx);
      if (i === 1 && (name === 'emit_signal' || name === 'connect') && signalArgument) {
        addNamedSignalUse(ctx, call, owner, signalArgument, name);
        if (name === 'connect') addConnectHandlers(ctx, call, args);
      } else if (name === 'emit' || name === 'connect') {
        if (name === 'emit' || !isObjectConnect(args)) {
          addSignalUse(ctx, call, i === 1 ? owner : `${owner}.${text(children[1]!, ctx)}`, name);
        }
        if (name === 'connect') addConnectHandlers(ctx, call, args);
      } else if (i === 1) {
        addChainCall(ctx, call, name, owner);
      } else {
        addChainCall(ctx, call, name, chainType(children, i, node, ctx));
      }
    }
    return true;
  }
  return false;
}

export const gdscriptExtractor: LanguageExtractor = {
  // `func _init()` parses as a constructor_definition, which has no name of its own.
  functionTypes: ['function_definition', 'constructor_definition'],
  methodTypes: ['function_definition', 'constructor_definition'],
  resolveName: (node) => (node.type === 'constructor_definition' ? '_init' : undefined),
  classTypes: ['class_definition'],
  interfaceTypes: [], structTypes: [], enumTypes: [], typeAliasTypes: [],
  // The generic walk is off: `expression` below files every call, since the
  // generic one would lose the receiver and read `emit` and `connect` as calls.
  // It covers `f()`, `super()`, `a.b()`, `Type.new()`, `sig.emit()`, the two forms
  // of connect, `rpc` / `rpc_id`, `preload` / `load`, node paths and a method held
  // as a Callable (`a.m.bind(x)`, `a.m.call()`). A call on a cast, on a call's
  // result, on a loaded file or through fields (`_make().b()`, `a.b.c()`,
  // `preload("x.tscn").instantiate().b()`) is filed with the receiver as a chain
  // the resolver walks. Left out on purpose,
  // as there's no receiver type to go by: a call on a subscript (`a[0].b()`).
  // A connect's handler is filed from any of those: it's in the arguments.
  importTypes: [], callTypes: [], variableTypes: [],
  nameField: 'name', bodyField: 'body', paramsField: 'parameters', returnField: 'return_type',
  docstringStepOverTypes: ['annotation'],
  getSignature: (node, source) => {
    const params = getChildByField(node, 'parameters');
    const result = getChildByField(node, 'return_type');
    return params ? getNodeText(params, source) + (result ? ` -> ${getNodeText(result, source)}` : '') : undefined;
  },
  // A call's result is a receiver: `_make().plan()`, `var b := _make()`.
  getReturnType: (node, source) => {
    const result = getChildByField(node, 'return_type');
    const type = result ? getNodeText(result, source).replace(/\s+/g, '') : undefined;
    return type === 'void' ? undefined : type;
  },
  isStatic: (node) => node.namedChildren.some((c) => c.type === 'static_keyword'),
  visitNode: (node, ctx) => {
    if (node.type === 'source') {
      // A .gd file IS a class; class_name only registers its global name.
      // Its declaration and extends are siblings of its methods in this AST.
      const declaration = node.namedChildren.find((c) => c.type === 'class_name_statement');
      const name = declaration && getChildByField(declaration, 'name');
      const extendsClause = node.namedChildren.find((c) => c.type === 'extends_statement') ??
        declaration?.namedChildren.find((c) => c.type === 'extends_statement');
      const cls = ctx.createNode('class', name ? text(name, ctx) : path.posix.basename(ctx.filePath, path.posix.extname(ctx.filePath)), node, {
        isExported: !!name,
        signature: extendsClause ? text(extendsClause, ctx) : undefined,
      });
      if (cls) ctx.pushScope(cls.id);
      visitChildren(node, ctx);
      if (cls) ctx.popScope();
      return true;
    }
    if (node.type === 'class_definition') {
      const name = getChildByField(node, 'name');
      const body = getChildByField(node, 'body');
      const base = getChildByField(node, 'extends');
      if (name) {
        const cls = ctx.createNode('class', text(name, ctx), node, { signature: base ? text(base, ctx) : undefined });
        if (cls) ctx.pushScope(cls.id);
        if (base) ctx.visitNode(base);
        if (body) visitChildren(body, ctx);
        if (cls) ctx.popScope();
      }
      return true;
    }
    if (node.type === 'class_name_statement') {
      visitChildren(node, ctx); // Godot 3 permits `class_name Player extends Node`.
      return true;
    }
    if (node.type === 'extends_statement') {
      const base = baseName(node, ctx);
      if (base) addRef(ctx, node, base, 'extends');
      return true;
    }
    if (node.type === 'signal_statement' || node.type === 'variable_statement' || node.type === 'const_statement') {
      const name = getChildByField(node, 'name');
      const accessors = getChildByField(node, 'setget');
      const value = getChildByField(node, 'value');
      // `const Foo = preload("foo.gd")`: the script is the binding's type. A
      // subclass reads it from here, as it can't see the declaration.
      const script = node.type === 'signal_statement' ? null : loadedPath(value, ctx) ?? bindingType(node, ctx);
      // `@export`, `@onready`, `@export_range(...)`: by name, as written.
      const annotations = node.namedChildren.filter((c) => c.type === 'annotations').flatMap((a) => a.namedChildren)
        .map((a) => text(a, ctx).split('(')[0]!.trim()).filter(Boolean);
      const decorators = [...(node.type === 'signal_statement' ? ['signal'] : []), ...annotations];
      const member = name && ctx.createNode(accessors ? 'property' : node.type === 'const_statement' ? 'constant' : 'field', text(name, ctx), node, {
        signature: text(node, ctx).split(/\r?\n/)[0],
        ...(decorators.length > 0 ? { decorators } : {}),
        ...(script ? { returnType: script } : {}),
        ...(node.namedChildren.some((c) => c.type === 'static_keyword') ? { isStatic: true } : {}),
      });
      // Initializer calls belong to the enclosing class, and use the body
      // walker so nested lambdas keep the normal function boundary behavior.
      if (value) ctx.walkInitializer(value);
      if (accessors && member) {
        ctx.pushScope(member.id);
        // `var hp: int: set = _set_hp`: the accessor is a named method.
        for (const part of accessors.namedChildren) {
          if (part.type === 'setter' || part.type === 'getter') addRef(ctx, part, text(part, ctx), 'function_ref');
        }
        ctx.visitFunctionBody(accessors, member.id);
        ctx.popScope();
      }
      return true;
    }
    if (node.type === 'enum_definition') {
      const name = getChildByField(node, 'name');
      const en = name ? ctx.createNode('enum', text(name, ctx), node) : null;
      if (en) ctx.pushScope(en.id);
      const body = getChildByField(node, 'body');
      for (const member of body?.namedChildren ?? []) {
        const id = getChildByField(member, 'left');
        if (id) ctx.createNode('enum_member', text(id, ctx), member, { signature: text(member, ctx) });
      }
      if (en) ctx.popScope();
      return true;
    }
    if (expression(node, ctx)) {
      visitChildren(node, ctx);
      return true;
    }
    return false;
  },
  visitBodyNode: expression,
};
