/**
 * Blood name lookup: a dotted path as the code writes it → its declaration.
 *
 * Blood has no imports. A path is looked up in the namespace it is written in,
 * then as written from the root, then in the prelude, and the longest part of
 * it that names a declaration wins; the rest are members of that. What the
 * extractor records for a method call on a value is the same path with the
 * value's type in front (`Pack.works`), or the steps that lead to the type
 * (`load()?.packs[].works`): see `extraction/languages/blood.ts`.
 *
 * Every step is answered by a declaration in the index, or the reference stays
 * unresolved. Nothing here picks a function because it has the right name.
 */
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

/** The names every file has without writing `std.`, and where they are declared. */
const PRELUDE = new Map<string, string>([
  ...['Box', 'Show', 'Map', 'Set', 'NotFound', 'Malformed', 'Eq', 'Ordering', 'Ord', 'Hash', 'Default', 'Option', 'Result',
    'Vec', 'Portable', 'Shareable', 'Copy', 'Clone', 'Discard', 'Storable', 'Gen'].map((n): [string, string] => [n, `std::${n}`]),
  ['Arena', 'std::mem::Arena'],
  ...['Shared', 'Mutex', 'Atomic'].map((n): [string, string] => [n, `std::sync::${n}`]),
]);

/** The namespace that holds the functions of a built-in type: `text.trim()` is `std.text.trim(text)`. */
function builtinHome(type: string): string | null {
  if (type.startsWith('[')) return 'std::slice';
  if (type === 'str') return 'std::text';
  if (/^buf\b/.test(type)) return 'std::buf';
  return /^(?:bool|bytes|char|cstr|[iu](?:8|16|32|64|128)|f(?:16|32|64))$/.test(type) ? `std::${type}` : null;
}

const TYPE_KINDS: ReadonlySet<Node['kind']> = new Set(['struct', 'enum', 'trait', 'interface', 'class', 'type_alias']);
/** `f<T>` written as `f`: what a type's text starts with. */
const HEAD = /^\^?[A-Za-z_][\w]*(?:(?:\.|::)[A-Za-z_]\w*)*/;
const PATHS = /(?<![\w$^.:])[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*/g;
const TYPE_WORDS: ReadonlySet<string> = new Set(['view', 'mut', 'move', 'dyn', 'fn', 'pin', 'buf', 'fails', 'needs', 'from', 'Self']);

/** Where a path is written: its namespace, that of the declaration around it, and its file. */
interface Scope { ns: string; home: string; file: string }

/**
 * What a part of a path stands for: a declaration with what its type
 * parameters are, or a value of a type. A type is text whose names are full
 * paths marked `^` (`^std::Vec<^app::Pack>`), and `$T` for a type parameter.
 * `fallible` is a call of a function that can fail, before its `?`.
 */
type Meaning = { node: Node; args: Map<string, string> } | { type: string; fallible?: boolean };

/** The index of the bracket that closes the one at `open`. */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (c === '(' || c === '<' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}' || (c === '>' && text[i - 1] !== '-')) {
      if (--depth === 0) return i;
    }
  }
  return -1;
}

/** `a, B<c, d>` → `a`, `B<c, d>`. */
function commaSeparated(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let bars = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '(' || c === '<' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}' || (c === '>' && text[i - 1] !== '-')) depth--;
    else if (c === '|' && depth === 0) bars++;
    else if (c === ',' && depth === 0 && bars % 2 === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter((p) => p !== '');
}

const typeArguments = (type: string): string[] => {
  const open = type.indexOf('<');
  return open < 0 ? [] : commaSeparated(type.slice(open + 1, closing(type, open)));
};
const withoutModes = (type: string): string => type.replace(/^(?:(?:view|mut|move|dyn|pin) )+/, '');

/** The steps of a recorded path: its first name or type, then `.name`, `<…>`, `()`, `?`, `!`, `[]`, `#0` and `@0`. */
function steps(path: string): string[] {
  const out: string[] = [];
  let i = 0;
  if (/^[([]/.test(path)) {
    const end = closing(path, 0);
    if (end < 0) return [];
    out.push(path.slice(0, end + 1));
    i = end + 1;
  }
  while (i < path.length) {
    const c = path[i]!;
    if (c === '<' || c === '(' || c === '[') {
      const end = closing(path, i);
      if (end < 0) return [];
      out.push(path.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    const word = /^(?:[?!]|[#@]\d+|\.?\w+)/.exec(path.slice(i, i + 200));
    if (!word) return [];
    out.push(word[0]);
    i += word[0].length;
  }
  return out;
}

/** By a file's nodes, as the context hands them out: its namespaces, in the order they are written. */
const NAMESPACES = new WeakMap<readonly Node[], Node[]>();

function namespaceAt(file: string, line: number, context: ResolutionContext): string {
  const nodes = context.getNodesInFile(file);
  let spaces = NAMESPACES.get(nodes);
  if (!spaces) {
    spaces = nodes.filter((n) => n.kind === 'namespace').sort((a, b) => a.startLine - b.startLine);
    NAMESPACES.set(nodes, spaces);
  }
  let low = 0;
  let high = spaces.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (spaces[mid]!.startLine <= line) low = mid + 1;
    else high = mid;
  }
  return spaces[low - 1]?.qualifiedName ?? (/^std\//.test(file) ? 'std' : '');
}

/** A scope for a path written at `line` in or on `node`. `fn std.json.put()` is at home in `std.json`, wherever it is written. */
function scopeOf(node: Node | null | undefined, file: string, line: number, context: ResolutionContext): Scope {
  const ns = namespaceAt(file, line, context);
  const path = node && node.kind !== 'file' && node.kind !== 'namespace' ? node.qualifiedName.split('::').slice(0, -1) : null;
  const type = path?.findIndex((part) => /^[A-Z]/.test(part)) ?? -1;
  const home = path ? (type < 0 ? path : path.slice(0, type)).join('::') : ns;
  return { ns, home, file };
}

const join = (ns: string, path: string): string => (ns ? `${ns}::${path}` : path);

/** How many leading folders two files share. */
function shared(a: string, b: string): number {
  let n = 0;
  for (let i = 0; i < a.length && a[i] === b[i]; i++) if (a[i] === '/') n++;
  return n;
}

/**
 * The declaration with exactly this qualified name that `scope` can see. Two
 * packages of one repository can declare the same path (each example has its
 * own `app.main`): the nearest file's is the one of the same package.
 */
function declared(qualifiedName: string, scope: Scope, context: ResolutionContext): Node | null {
  let best: Node | null = null;
  let rank = -1;
  for (const node of context.getNodesByQualifiedName(qualifiedName)) {
    if (node.language !== 'blood' || node.kind === 'namespace' || node.kind === 'file') continue;
    const own = node.filePath === scope.file;
    // A private function of a type is its file's alone; a private free one is its namespace's.
    if (!own && node.kind === 'method' && node.visibility === 'private') continue;
    // A type's own function comes before a trait's of the same name, which has no visibility of its own.
    const near = (own ? 1000 : shared(node.filePath, scope.file)) * 2 + (node.visibility ? 1 : 0);
    if (near > rank) {
      best = node;
      rank = near;
    }
  }
  return best;
}

/** The longest start of `names` that names a declaration, and how many names it took. */
function longest(names: string[], scope: Scope, context: ResolutionContext): { node: Node; length: number } | null {
  // A path of several names that starts with `std` is always read from the root.
  const spaces = names[0] === 'std' && names.length > 1 ? [''] : [...new Set([scope.ns, scope.home, ''])];
  for (let length = names.length; length > 0; length--) {
    const path = names.slice(0, length).join('::');
    for (const ns of spaces) {
      const node = declared(join(ns, path), scope, context);
      if (node) return { node, length };
    }
    if (length === 1 && PRELUDE.has(path)) {
      const node = declared(PRELUDE.get(path)!, scope, context);
      if (node) return { node, length };
    }
  }
  return null;
}

/** A type as `scope` reads it: its names as full paths, its type parameters as `$T`. An unknown name is `_`. */
function absolute(type: string, scope: Scope, params: ReadonlySet<string>, context: ResolutionContext): string {
  return withoutModes(type).replace(PATHS, (path) => {
    if (TYPE_WORDS.has(path) || builtinHome(path) !== null || path === '_') return path;
    if (params.has(path)) return `$${path}`;
    const names = path.split('.');
    const hit = longest(names, scope, context);
    if (hit && hit.length === names.length) return `^${hit.node.qualifiedName}`;
    // The prelude's containers are known without the standard library's source.
    return PRELUDE.has(path) ? `^${PRELUDE.get(path)}` : path.startsWith('std.') ? `^${names.join('::')}` : '_';
  });
}

/** The type `node` is declared with (a field, a constant, a function's result), as full paths. */
function declaredType(node: Node, text: string, args: Map<string, string>, context: ResolutionContext): string {
  const owner = node.kind === 'function' || node.kind === 'constant' ? undefined : ownerOf(node, context);
  const params = new Set([...(node.typeParameters ?? []), ...(owner?.typeParameters ?? [])]);
  const scope = scopeOf(node, node.filePath, node.startLine, context);
  return absolute(text, scope, params, context).replace(/\$(\w+)/g, (all, name: string) => args.get(name) ?? all);
}

/** The type a member's qualified name is under; for a variant's field, the enum. */
function ownerOf(node: Node, context: ResolutionContext): Node | undefined {
  const path = node.qualifiedName.split('::').slice(0, -1);
  const scope: Scope = { ns: '', home: '', file: node.filePath };
  const owner = path.length > 0 ? declared(path.join('::'), scope, context) : null;
  return owner?.kind === 'enum_member' ? ownerOf(owner, context) : owner ?? undefined;
}

/** `Vec<Pack>` for `Vec<T>`: what the type parameters of `node` are, when a value of it has type `type`. */
function argumentsOf(node: Node, type: string): Map<string, string> {
  const given = typeArguments(type);
  return new Map((node.typeParameters ?? []).flatMap((name, i): Array<[string, string]> => (given[i] ? [[name, given[i]!]] : [])));
}

/** What a value of `meaning` has as its type. */
function typeOf(meaning: Meaning, context: ResolutionContext): string | null {
  if (!('node' in meaning)) return withoutModes(meaning.type);
  const { node, args } = meaning;
  if (node.kind === 'enum_member') return `^${node.qualifiedName.split('::').slice(0, -1).join('::')}`;
  if (TYPE_KINDS.has(node.kind)) {
    const given = (node.typeParameters ?? []).map((p) => args.get(p) ?? '_');
    return `^${node.qualifiedName}${given.length > 0 ? `<${given.join(', ')}>` : ''}`;
  }
  // A function read without a call is a built-in property: `text.len`.
  return node.returnType ? withoutModes(declaredType(node, node.returnType, args, context)) : null;
}

/** The type under a refined one: `u16` for `type Port = u16 where self > 0`. */
function underlying(type: string, context: ResolutionContext): string {
  for (let depth = 0; depth < 4; depth++) {
    const head = /^\^[\w:]+/.exec(type)?.[0].slice(1);
    const alias = head && context.getNodesByQualifiedName(head).find((n) => n.language === 'blood' && n.kind === 'type_alias');
    if (!alias || !alias.returnType) break;
    type = withoutModes(declaredType(alias, alias.returnType, argumentsOf(alias, type), context));
  }
  return type;
}

/** What `.name` on a value or type gives. */
function member(meaning: Meaning, name: string, scope: Scope, context: ResolutionContext): Meaning | null {
  if ('node' in meaning && meaning.node.kind === 'enum_member') {
    // Inside a variant: a field by its name, or by its place.
    const variant = meaning.node;
    const place = /^\d+$/.test(name);
    const field = place ? null : declared(`${variant.qualifiedName}::${name}`, scope, context);
    if (field) return { node: field, args: meaning.args };
    const payload = place && variant.signature ? variantPayload(variant.signature)[Number(name)] : undefined;
    if (payload) return { type: declaredType(variant, payload, meaning.args, context) };
    if (place) return null;
  }
  const type = typeOf(meaning, context);
  if (!type) return null;
  const plain = underlying(type, context);
  return memberOf(type, name, scope, context) ?? (plain !== type ? memberOf(plain, name, scope, context) : null);
}

function memberOf(type: string, name: string, scope: Scope, context: ResolutionContext): Meaning | null {
  if (/^\d+$/.test(name)) {
    const item = type.startsWith('(') ? commaSeparated(type.slice(1, -1))[Number(name)] : undefined;
    return item ? { type: item } : null;
  }

  const head = HEAD.exec(type)?.[0] ?? '';
  const path = head.startsWith('^') ? head.slice(1) : null;
  const simple = path ? path.slice(path.lastIndexOf('::') + 2 || 0) : type;
  const homes = path ? [path] : [];
  const builtin = builtinHome(type);
  if (builtin) homes.push(builtin);
  if (path === 'std::Vec') homes.push('std::slice');
  // `impl Trait for Type` in another namespace than the type's.
  if (path || builtin) homes.push(join(scope.home, simple.split('::').pop()!), join('std', simple));
  for (const home of homes) {
    const node = declared(`${home}::${name}`, scope, context);
    if (!node) continue;
    const owner = path ? declared(path, scope, context) : null;
    const args = owner ? argumentsOf(owner, type) : new Map<string, string>();
    // A function's own type parameters are read off its first parameter: `fn Vec.map<T, U>(v: Vec<T>, …)`.
    const first = node.signature ? parameterTypes(node.signature)[0] : undefined;
    if (first && node.typeParameters) {
      const text = withoutModes(first);
      const given = typeArguments(text).length > 0 ? typeArguments(type) : /^\[/.test(text) ? [element(type) ?? '_'] : [];
      const wanted = typeArguments(text).length > 0 ? typeArguments(text) : [text.replace(/^\[|(?:;.*)?\]$/g, '')];
      wanted.forEach((want, i) => {
        if (node.typeParameters!.includes(want) && given[i]) args.set(want, given[i]!);
      });
    }
    return { node, args };
  }

  // Without the standard library in the index, what its containers hold is still plain.
  const held = typeArguments(type);
  if (path === 'std::Option' && name === 'Some') return { type: `(${held[0] ?? '_'},)` };
  if (path === 'std::Result' && (name === 'Ok' || name === 'Err')) return { type: `(${held[name === 'Ok' ? 0 : 1] ?? '_'},)` };
  return null;
}

/** The types in `Line(Point, Point)` or `Line { from: Point, to: Point }`. */
function variantPayload(signature: string): string[] {
  const open = signature.search(/[({]/);
  if (open < 0) return [];
  const items = commaSeparated(signature.slice(open + 1, closing(signature, open)));
  return signature[open] === '(' ? items : items.map((item) => item.replace(/^(?:pub |priv )?\w+\s*:\s*/, '').replace(/\s*=.*$/, ''));
}

/** The type of each parameter in a function's signature. */
function parameterTypes(signature: string): string[] {
  if (!signature.startsWith('(')) return [];
  return commaSeparated(signature.slice(1, closing(signature, 0))).map((p) => p.replace(/^(?:(?:mut|move|view) )?\w+\s*:\s*/, ''));
}

/** What a container holds: the value of `?` on an option, or an item of a list. */
function element(type: string): string | null {
  if (type.startsWith('[')) return type.slice(1, closing(type, 0)).replace(/;.*$/, '').trim();
  const held = typeArguments(type);
  if (/^\^std::Map</.test(type)) return held.length === 2 ? `(${held[0]}, ${held[1]})` : null;
  return /^\^std::(?:Vec|Set|Option|Gen|SmallVec|Deque)</.test(type) ? held[0] ?? null : null;
}

/** What parameter `index` of the closure passed to `fn` is. */
function closureParameter(fn: Meaning, index: number, context: ResolutionContext): Meaning | null {
  if (!('node' in fn) || !fn.node.signature) return null;
  for (const type of parameterTypes(fn.node.signature).reverse()) {
    const text = withoutModes(type);
    const list = /^\|(.*?)\| *->/.exec(text)?.[1] ??
      (text.startsWith('(') && text.slice(closing(text, 0) + 1).trimStart().startsWith('->') ? text.slice(1, closing(text, 0)) : undefined);
    if (list === undefined) continue;
    const param = commaSeparated(list)[index];
    return param ? { type: declaredType(fn.node, param.replace(/^\w+\s*:\s*/, ''), fn.args, context) } : null;
  }
  return null;
}

/** What `fn` takes as argument `index`; for a variant, what it holds there. */
function argument(fn: Meaning, index: number, scope: Scope, context: ResolutionContext): Meaning | null {
  if (!('node' in fn)) return null;
  if (fn.node.kind === 'enum_member') return member(fn, String(index), scope, context);
  const type = fn.node.signature ? parameterTypes(fn.node.signature)[index] : undefined;
  // `limit: u64 = 3`
  return type ? { type: withoutModes(declaredType(fn.node, type.replace(/ = .*$/, ''), fn.args, context)) } : null;
}

function step(meaning: Meaning, op: string, scope: Scope, context: ResolutionContext): Meaning | null {
  if (op.startsWith('.')) return member(meaning, op.slice(1), scope, context);
  if (op.startsWith('@')) return argument(meaning, Number(op.slice(1)), scope, context);
  if (op.startsWith('#')) return closureParameter(meaning, Number(op.slice(1)), context);
  if (op.startsWith('<')) {
    if (!('node' in meaning)) return null;
    const given = commaSeparated(op.slice(1, -1)).map((t) => absolute(t, scope, new Set(), context));
    const args = new Map(meaning.args);
    (meaning.node.typeParameters ?? []).forEach((name, i) => { if (given[i]) args.set(name, given[i]!); });
    return { node: meaning.node, args };
  }
  if (op === '()') {
    if (!('node' in meaning)) return null;
    const { node, args } = meaning;
    if (node.kind !== 'function' && node.kind !== 'method') return node.kind === 'enum_member' ? { type: typeOf(meaning, context)! } : null;
    const after = node.signature?.slice(closing(node.signature, 0) + 1) ?? '';
    const type = node.returnType ? declaredType(node, node.returnType, args, context) : '()';
    return { type, fallible: /\bfails\b/.test(after) };
  }
  const known = typeOf(meaning, context);
  if (!known) return null;
  const type = underlying(known, context);
  if (op === '[]') {
    const item = element(type);
    return item ? { type: item } : null;
  }
  // `try f()`: the value or the failure.
  if (op === '!') return { type: `^std::Result<${type}, _>` };
  // `?` hands on a function's failure, or takes the value out of an option or result.
  if ('fallible' in meaning && meaning.fallible) return { type };
  const taken = /^\^std::(?:Option|Result)</.test(type) ? typeArguments(type)[0] : type;
  return taken ? { type: taken } : null;
}

/** The declaration a path recorded in a Blood file names, or null. */
export function matchBloodPath(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const parts = steps(ref.referenceName);
  if (parts.length === 0 || parts[0] === '_') return null;
  const scope = scopeOf(context.getNodeById?.(ref.fromNodeId), ref.filePath, ref.line, context);

  // The names before the first step that is not one.
  const names: string[] = [];
  if (/^\w/.test(parts[0]!)) {
    names.push(parts[0]!);
    while (names.length < parts.length && /^\.[A-Za-z_]/.test(parts[names.length]!)) names.push(parts[names.length]!.slice(1));
  }
  const hit = longest(names, scope, context);
  let meaning: Meaning | null;
  let at: number;
  if (hit) {
    meaning = { node: hit.node, args: new Map() };
    at = hit.length;
  } else {
    // A built-in type, or one of the prelude's with its source not in the index.
    at = 1;
    let head = parts[0]!;
    if (names[0] === 'std' && names[1] && /^[A-Z]/.test(names[1])) head += parts[at++]!;
    if (parts[at]?.startsWith('<')) head += parts[at++]!;
    meaning = { type: absolute(head, scope, new Set(), context) };
  }
  for (; meaning && at < parts.length; at++) {
    // `.clone()` is the compiler's, and gives what it is called on.
    if (parts[at] === '.clone' && parts[at + 1] === '()') {
      const type = typeOf(meaning, context);
      meaning = type ? { type } : null;
      at++;
    } else {
      meaning = step(meaning, parts[at]!, scope, context);
    }
  }
  if (!meaning || !('node' in meaning) || meaning.node.id === ref.fromNodeId && ref.referenceKind !== 'calls') return null;
  return { original: ref, targetNodeId: meaning.node.id, confidence: 0.95, resolvedBy: 'qualified-name' };
}
