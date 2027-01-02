import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getChildByField, getNodeText, namedChildrenOf } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';

/** Per tree, by a parent's id: what cppExtractor.getVisibility found among its children. */
const CPP_VISIBILITY_SEEN = new WeakMap<object, Map<number, 'public' | 'private' | 'protected' | undefined>>();

/**
 * Resolve the declared identifier inside a C declarator. A `declaration`'s
 * `declarator` field nests the name through `init_declarator` (with value),
 * `pointer_declarator`/`array_declarator`/`parenthesized_declarator`
 * wrappers (each via their own `declarator` field) down to an `identifier`.
 * A `function_declarator` means the declaration is a function prototype (or a
 * function-pointer var) — return null so it isn't extracted as a variable.
 */
export function cDeclaratorIdentifier(node: SyntaxNode | null): SyntaxNode | null {
  let cur: SyntaxNode | null = node;
  let guard = 0;
  while (cur && guard++ < 12) {
    switch (cur.type) {
      case 'identifier':
        return cur;
      case 'function_declarator':
        return null;
      case 'init_declarator':
      case 'pointer_declarator':
      case 'array_declarator':
      case 'parenthesized_declarator':
        cur = getChildByField(cur, 'declarator');
        break;
      default:
        return null;
    }
  }
  return null;
}

/**
 * Whether a C or Objective-C declaration is a constant: a `const` or
 * `static const` file-scope declaration carries a `type_qualifier` child
 * reading "const". Extracted as `constant`, plain globals as `variable`. A
 * `const` inside a pointer declarator (`char *const p`) qualifies the
 * pointer, and the declaration stays a variable.
 */
export function isConstDeclaration(node: SyntaxNode): boolean {
  return node.namedChildren.some((c: SyntaxNode) => c.type === 'type_qualifier' && c.text === 'const');
}

/** C and C++ specifiers that define a class-like type, or an enum, when they carry a body (C has no `class_specifier`). */
const CLASS_LIKE_SPECIFIERS = new Set(['class_specifier', 'struct_specifier', 'union_specifier', 'enum_specifier']);

/** Conditional compilation a class body can hold members in. */
const MEMBER_CONDITIONALS = new Set(['preproc_if', 'preproc_ifdef', 'preproc_else', 'preproc_elif', 'preproc_elifdef']);

/** A type the program computes (`decltype(x)`, `auto`), which names no declaration. */
const COMPUTED_TYPE_SPECIFIERS = new Set(['decltype', 'placeholder_type_specifier']);

/**
 * A name of the C++ standard library, or a type C itself gives a name the
 * grammars read like any other. A project's copy of one is a compiler shim
 * (jemalloc's msvc_compat/C99/stdbool.h), which code elsewhere never means.
 */
const C_STANDARD_TYPE_NAME = /^(?:(?:::\s*)?std\s*::|(?:_Bool|_Complex|wchar_t|char(?:8|16|32)_t|u?intmax_t|u?int_(?:least|fast)\d+_t|max_align_t|nullptr_t)$)/;

/** What a declarator's next part is: a field where the grammar gives one, the first named child where it doesn't. */
function innerDeclarator(declarator: SyntaxNode): SyntaxNode | null {
  return getChildByField(declarator, 'declarator') ?? declarator.namedChild(0);
}

/**
 * Whether a member declarator declares a member function (`Status Get(int);`,
 * `Foo* Make();`, `Slice operator[](int);`), rather than data, which may be a
 * pointer to a function (`void (*cb)(int);`), whose function declarator wraps
 * a parenthesized one.
 */
function declaresMemberFunction(declarator: SyntaxNode): boolean {
  let d: SyntaxNode | null = declarator;
  while (d && (d.type === 'pointer_declarator' || d.type === 'reference_declarator')) d = innerDeclarator(d);
  return d?.type === 'function_declarator' && getChildByField(d, 'declarator')?.type !== 'parenthesized_declarator';
}

/** Is this class-like specifier an unnamed member of another (`struct S { union { … } u; };`)? */
export function isUnnamedMemberType(specifier: SyntaxNode): boolean {
  return !getChildByField(specifier, 'name') && specifier.parent?.type === 'field_declaration';
}

/** A type name a declaration writes: the name as references carry it, and the node it is read at. */
export interface CTypeName {
  name: string;
  node: SyntaxNode;
}

/**
 * The type names a C or C++ class, struct or union's members are declared
 * with, in source order: `pause_event` in `pause_event by_value;`, `*p`, `a[3]`
 * or `(*cb)(pause_event *)`, the `struct` or `enum` a member names by its tag
 * (`struct client *c`), and whatever a template's arguments name, in
 * `std::vector<Foo>` too. `specifier` is the class's own, carrying the body;
 * `ownName` is what the index calls it, which a typedef may decide.
 *
 * A name inside an unnamed member (`union { Foo a; }`, `struct { Foo a; } s;`)
 * is the holder's: its members are members of the holder, and nothing can name
 * the unnamed type (isUnnamedMemberType). A member function's return type
 * counts, since a member a macro trails reads the same (`Version* v GUARDED_BY(mu);`),
 * but not its parameters. Not read: builtins; a type of `std`, though its
 * template arguments are; the class's own name, which a list's `next` writes;
 * a type the program computes; a nested definition that declares no member
 * (`class Rep;`, `struct Node { … };`).
 *
 * Mirrored in the kernel (ccpp/mod.rs).
 */
export function cMemberTypeNames(specifier: SyntaxNode, ownName: string, source: string): CTypeName[] {
  const names: CTypeName[] = [];
  const own = new Set([ownName]);
  const tag = getChildByField(specifier, 'name');
  if (tag) own.add(stripCppTemplateArgs(getNodeText(tag, source)));
  const body = getChildByField(specifier, 'body');
  if (body) collectMemberTypeNames(body, own, source, names);
  return names;
}

/**
 * The type names a C or C++ alias is declared with: `redisObject` in `typedef
 * struct redisObject robj;`, `Foo` in `using Foos = std::vector<Foo>;`. Code
 * names the alias, so this is how a change to the type reaches what holds one.
 * Skipped as in cMemberTypeNames: `typedef struct dict dict;` names no other type.
 */
export function cAliasTypeNames(alias: SyntaxNode, ownName: string, source: string): CTypeName[] {
  const names: CTypeName[] = [];
  const own = new Set([ownName]);
  const type = getChildByField(alias, 'type');
  if (type) collectCTypeNames(type, own, source, names);
  for (const declarator of alias.childrenForFieldName('declarator')) {
    if (declarator) collectDeclaratorTypeNames(declarator, own, source, names);
  }
  return names;
}

function collectMemberTypeNames(list: SyntaxNode, own: ReadonlySet<string>, source: string, names: CTypeName[]): void {
  for (const child of list.namedChildren) {
    if (MEMBER_CONDITIONALS.has(child.type)) {
      collectMemberTypeNames(child, own, source, names);
      continue;
    }
    if (child.type !== 'field_declaration') continue;
    const type = getChildByField(child, 'type');
    if (!type) continue;
    const declarators = child.childrenForFieldName('declarator').filter((d: SyntaxNode | null): d is SyntaxNode => !!d);
    const unnamedBody = CLASS_LIKE_SPECIFIERS.has(type.type) && !getChildByField(type, 'name')
      ? getChildByField(type, 'body')
      : null;
    if (unnamedBody) collectMemberTypeNames(unnamedBody, own, source, names);
    else if (declarators.length > 0) collectCTypeNames(type, own, source, names);
    for (const declarator of declarators) {
      if (!declaresMemberFunction(declarator)) collectDeclaratorTypeNames(declarator, own, source, names);
    }
  }
}

/** The types a declarator names, past the type written before it: a function pointer's parameters. */
function collectDeclaratorTypeNames(declarator: SyntaxNode, own: ReadonlySet<string>, source: string, names: CTypeName[]): void {
  if (declarator.type === 'function_declarator') {
    const parameters = getChildByField(declarator, 'parameters');
    if (parameters) collectCTypeNames(parameters, own, source, names);
  }
  if (!declarator.type.endsWith('declarator')) return;
  const inner = innerDeclarator(declarator);
  if (inner) collectDeclaratorTypeNames(inner, own, source, names);
}

/** Collects the type names under `node` onto `names`, in source order. */
function collectCTypeNames(node: SyntaxNode, own: ReadonlySet<string>, source: string, names: CTypeName[]): void {
  if (COMPUTED_TYPE_SPECIFIERS.has(node.type)) return;
  if (node.type === 'type_identifier' || node.type === 'qualified_identifier' || node.type === 'template_type') {
    const name = stripCppTemplateArgs(getNodeText(node, source)).trim();
    if (name && !own.has(name) && !C_STANDARD_TYPE_NAME.test(name)) names.push({ name, node });
    collectTemplateArguments(node, own, source, names);
    return;
  }
  const tag = CLASS_LIKE_SPECIFIERS.has(node.type) ? getChildByField(node, 'name') : null;
  for (const c of tag ? [tag] : node.namedChildren) collectCTypeNames(c, own, source, names);
}

/** The types the template arguments of a written name name, wherever in the name they are. */
function collectTemplateArguments(node: SyntaxNode, own: ReadonlySet<string>, source: string, names: CTypeName[]): void {
  for (const c of node.namedChildren) {
    if (c.type === 'template_argument_list') collectCTypeNames(c, own, source, names);
    else if (c.type === 'qualified_identifier' || c.type === 'template_type') collectTemplateArguments(c, own, source, names);
  }
}

/**
 * Whether a C/C++ type specifier defines a class, struct, union or enum, as
 * opposed to naming one (`struct Foo *p`, the forward declaration `class Foo;`).
 */
export function isClassLikeDefinition(node: SyntaxNode): boolean {
  return CLASS_LIKE_SPECIFIERS.has(node.type) && getChildByField(node, 'body') !== null;
}

/**
 * The `declaration` a class, struct, union or enum is defined in the type of —
 * `struct Foo { … } foo;` — or null for one written on its own, in a typedef or
 * in a member's type. Objective-C shares it (objc.ts).
 */
export function definingDeclaration(node: SyntaxNode): SyntaxNode | null {
  if (!isClassLikeDefinition(node)) return null;
  const parent = node.parent;
  return parent?.type === 'declaration' && getChildByField(parent, 'type')?.id === node.id ? parent : null;
}

/**
 * The name of an unnamed class, struct, union or enum that a declaration
 * defines: the first variable the declaration declares. No code can name the
 * type of `static struct { … } SPT;` (only `SPT`), so the struct is indexed as
 * `SPT`, the way `typedef struct { … } Name;` is indexed as `Name`. Undefined
 * for a named type, and when the declaration declares no variable (a
 * function's return type). Mirrored in the kernel (ccpp/mod.rs). Objective-C
 * shares it (objc.ts), and has no kernel walker.
 */
export function unnamedTypeVariableName(node: SyntaxNode, source: string): string | undefined {
  if (getChildByField(node, 'name')) return undefined;
  const declaration = definingDeclaration(node);
  if (!declaration) return undefined;
  for (const declarator of declaration.childrenForFieldName('declarator')) {
    const identifier = cDeclaratorIdentifier(declarator);
    if (identifier) return getNodeText(identifier, source);
  }
  return undefined;
}

/**
 * Find the function NAME's `qualified_identifier` (`Foo::bar`) inside a
 * declarator, skipping the `parameter_list` — a parameter with a qualified type
 * (`const std::string& x`) must NOT be mistaken for the method name. Without the
 * skip, a plain free function `std::string TableFileName(const std::string&...)`
 * was named `string` (from the parameter type), so calls to it never resolved
 * and its file looked like nothing depended on it.
 */
function findDeclaratorQualifiedId(declarator: SyntaxNode): SyntaxNode | undefined {
  const queue: SyntaxNode[] = [declarator];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.type === 'qualified_identifier') return current;
    for (const child of namedChildrenOf(current)) {
      // Don't descend into parameters, the trailing return type or the
      // clauses after them — `const std::string&`, `-> std::string`,
      // nlohmann/json's `noexcept(noexcept(JSONSerializer<U>::to_json(…)))`,
      // `throw(std::bad_alloc)`, `requires std::integral<T>` name no function.
      if (child && !DECLARATOR_NON_NAME_PARTS.has(child.type)) {
        queue.push(child);
      }
    }
  }
  return undefined;
}

/** The parts of a function declarator that hold types or expressions, never its name. */
const DECLARATOR_NON_NAME_PARTS: ReadonlySet<string> = new Set([
  'parameter_list', 'trailing_return_type', 'noexcept', 'throw_specifier', 'requires_clause',
]);

/** Recover only when a preceding local #define uses its parameter as the function name. */
function recoverSingleArgMacroDefinedName(node: SyntaxNode, source: string): string | undefined {
  const cached = SINGLE_ARG_MACRO_NAMES.get(node.tree);
  if (cached instanceof Map) return cached.get(node.id);
  const call = singleArgMacroCall(node);
  if (!call) return undefined;

  if (cached) {
    if (cached.nodeId === node.id) return cached.name;
    const names = singleArgMacroNames(node.tree.rootNode, source);
    SINGLE_ARG_MACRO_NAMES.set(node.tree, names);
    return names.get(node.id);
  }

  // C and C++ grammars use this token for both kinds of #define.
  if (!/#[ \t]*define/.test(source)) {
    SINGLE_ARG_MACRO_NAMES.set(node.tree, new Map());
    return undefined;
  }
  const definition = singleArgMacroDefinitionBefore(node, getNodeText(call.macro, source));
  const name = definition && definesSingleArgMacroName(definition, source)
    ? getNodeText(call.argument, source)
    : undefined;
  SINGLE_ARG_MACRO_NAMES.set(node.tree, { nodeId: node.id, name });
  return name;
}

const SINGLE_ARG_MACRO_NAMES = new WeakMap<
  SyntaxNode['tree'], Map<number, string> | { nodeId: number; name: string | undefined }
>();

/** Read the first invocation's preceding siblings in each enclosing scope, skipping their subtrees. */
function singleArgMacroDefinitionBefore(node: SyntaxNode, macroName: string): SyntaxNode | undefined {
  const start = node.startIndex;
  const end = node.endIndex;
  const cursor = node.tree.rootNode.walk();
  let definition: SyntaxNode | undefined;
  try {
    scopes: while (cursor.gotoFirstChild()) {
      do {
        if (cursor.endIndex >= end) {
          const type = cursor.nodeType;
          if (cursor.nodeId === node.id) return definition;
          if (cursor.startIndex > start) break scopes;
          if (type === 'preproc_else' || type.startsWith('preproc_elif')) definition = undefined;
          continue scopes;
        }
        if (!cursor.nodeIsNamed) continue;
        const type = cursor.nodeType;
        if (type.startsWith('preproc_if')) {
          definition = undefined;
        } else if (type === 'preproc_function_def' || type === 'preproc_def' || type === 'preproc_call') {
          const directive = cursor.currentNode;
          if (singleArgMacroDirectiveName(directive, type) === macroName) {
            definition = type === 'preproc_function_def' ? directive : undefined;
          }
        }
      } while (cursor.gotoNextSibling());
      break;
    }
    return undefined;
  } finally {
    cursor.delete();
  }
}

/** The binding affected by #define or #undef. Other preprocessor calls have no binding. */
function singleArgMacroDirectiveName(node: SyntaxNode, type: string): string | undefined {
  if (type !== 'preproc_call') return getChildByField(node, 'name')?.text;
  if (getChildByField(node, 'directive')?.text !== '#undef') return undefined;
  return getChildByField(node, 'argument')?.text.trim();
}

function singleArgMacroCall(node: SyntaxNode): { macro: SyntaxNode; argument: SyntaxNode } | undefined {
  if (node.type !== 'function_definition') return undefined;
  const declarator = getChildByField(node, 'declarator');
  let macro: SyntaxNode | null = null;
  let argument: SyntaxNode | null = null;
  if (declarator?.type === 'parenthesized_declarator' && declarator.namedChildCount === 1) {
    // C: NATIVE_FN is parsed as the return type, (name) as the declarator.
    macro = getChildByField(node, 'type');
    argument = declarator.namedChild(0);
    if (macro?.type !== 'type_identifier' || argument?.type !== 'identifier') return undefined;
  } else if (declarator?.type === 'function_declarator' && !getChildByField(node, 'type')) {
    // C++: NATIVE_FN(name) is parsed as an implicit-return-type function.
    macro = getChildByField(declarator, 'declarator');
    const params = getChildByField(declarator, 'parameters');
    const param = params?.namedChild(0);
    if (macro?.type !== 'identifier' || params?.namedChildCount !== 1 ||
        param?.type !== 'parameter_declaration' || param.namedChildCount !== 1) return undefined;
    argument = param.namedChild(0);
    if (argument?.type !== 'type_identifier') return undefined;
  }
  return macro && argument ? { macro, argument } : undefined;
}

function definesSingleArgMacroName(node: SyntaxNode, source: string): boolean {
  const params = getChildByField(node, 'parameters');
  const param = params?.namedChild(0);
  const value = getChildByField(node, 'value');
  if (params?.namedChildCount !== 1 || param?.type !== 'identifier' || !value) return false;
  const replacement = getNodeText(value, source).replace(/\\\r?\n/g, ' ').trim();
  const match = replacement.match(/^(?:[A-Za-z_][A-Za-z0-9_:]*\s+)+[*&\s]*([A-Za-z_]\w*)\s*\([^(){};#]*\)\s*$/);
  return !!match && !/\btypedef\b/.test(replacement) && match[1] === param.text;
}

/**
 * Read each scope in source order. A binding is usable only in the branch epoch
 * that saw it. An #else or #elif hides outer bindings inside that branch, and an
 * earlier #if hides them from following siblings. Undo a scope's own writes on
 * exit so its definitions cannot reach other scopes.
 */
function singleArgMacroNames(root: SyntaxNode, source: string): Map<number, string> {
  const names = new Map<number, string>();
  type Binding = { epoch: number; definition: SyntaxNode; valid?: boolean };
  const bindings = new Map<string, Binding>();
  let nextEpoch = 0;

  type Scope = { epoch: number; saved?: Map<string, Binding | undefined> };
  const scopes: Scope[] = [{ epoch: 0 }];
  const cursor = root.walk();
  let leaving = false;
  try {
    if (!cursor.gotoFirstChild()) return names;
    while (scopes.length) {
      const scope = scopes[scopes.length - 1]!;
      if (cursor.nodeIsNamed) {
        const type = cursor.nodeType;
        if (!leaving) {
          if (bindings.size && type === 'function_definition') {
            const child = cursor.currentNode;
            const call = singleArgMacroCall(child);
            if (call) {
              const binding = bindings.get(getNodeText(call.macro, source));
              if (binding?.epoch === scope.epoch &&
                  (binding.valid ??= definesSingleArgMacroName(binding.definition, source))) {
                names.set(child.id, getNodeText(call.argument, source));
              }
            }
          }
          if (cursor.gotoFirstChild()) {
            const alternative = type === 'preproc_else' || type.startsWith('preproc_elif');
            scopes.push({ epoch: alternative ? ++nextEpoch : scope.epoch });
            continue;
          }
        }

        // A directive or conditional affects the siblings after it.
        if (type.startsWith('preproc_if')) {
          scope.epoch = ++nextEpoch;
        } else if (type === 'preproc_function_def' || type === 'preproc_def' || type === 'preproc_call') {
          const child = cursor.currentNode;
          const name = singleArgMacroDirectiveName(child, type);
          if (name !== undefined) {
            scope.saved ??= new Map();
            if (!scope.saved.has(name)) scope.saved.set(name, bindings.get(name));
            // Even an invalid redefinition masks an earlier one. Read its replacement if used.
            if (type === 'preproc_function_def') bindings.set(name, { epoch: scope.epoch, definition: child });
            else bindings.delete(name);
          }
        }
      }

      leaving = !cursor.gotoNextSibling();
      if (leaving) {
        scopes.pop();
        if (scope.saved) {
          for (const [name, previous] of scope.saved) {
            if (previous === undefined) bindings.delete(name);
            else bindings.set(name, previous);
          }
        }
        cursor.gotoParent();
      }
    }
  } finally {
    cursor.delete();
  }
  return names;
}

/**
 * Recover the real function name from the macro-definition idiom
 * `MACRO_NAME(real_name, typed args…) { body }` — flash-attention's
 * `DEFINE_FLASH_FORWARD_KERNEL(flash_fwd_kernel, bool Is_dropout, …) { … }`
 * being the motivating case: tree-sitter parses the invocation as a
 * function_definition NAMED after the macro, so every such kernel shared one
 * name (`DEFINE_FLASH_FORWARD_KERNEL`) and the launch sites' calls to the real
 * names (`flash_fwd_kernel<…><<<…>>>`) could never resolve.
 *
 * Deliberately narrow so name-in-first-arg is unambiguous — ALL of:
 *  - the parsed name is macro-shaped: ALL-CAPS with at least one underscore
 *    (`TEST` never matches; K&R C definitions have lowercase names);
 *  - the first "parameter" is a LONE identifier (no type, no declarator)
 *    containing a lowercase letter — the name being defined;
 *  - at least one more parameter follows and NONE of them is another lone
 *    identifier — a second bare arg means the first isn't the name (gtest's
 *    `TEST_F(Fixture, Name)`, `PYBIND11_MODULE(ext, m)`,
 *    google-benchmark's `BENCHMARK_DEFINE_F(Fix, name)` all bail here).
 */
function recoverCppMacroDefinedName(node: SyntaxNode, source: string): string | undefined {
  if (node.type !== 'function_definition') return undefined;
  const declarator = getChildByField(node, 'declarator');
  if (declarator?.type !== 'function_declarator') return undefined;
  const inner = getChildByField(declarator, 'declarator');
  if (inner?.type !== 'identifier') return undefined;
  const macroName = getNodeText(inner, source);
  if (!/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(macroName)) return undefined;
  const params = getChildByField(declarator, 'parameters');
  if (!params || params.namedChildCount < 2) return undefined;
  const loneIdentText = (p: SyntaxNode): string | null =>
    p.type === 'parameter_declaration' &&
    p.namedChildCount === 1 &&
    p.namedChild(0)?.type === 'type_identifier'
      ? getNodeText(p.namedChild(0)!, source)
      : null;
  const first = params.namedChild(0);
  const name = first ? loneIdentText(first) : null;
  if (!name || !/[a-z]/.test(name)) return undefined;
  for (let i = 1; i < params.namedChildCount; i++) {
    const p = params.namedChild(i);
    if (p && loneIdentText(p) !== null) return undefined;
  }
  return name;
}

const CPP_CLASS_SPECIFIERS: ReadonlySet<string> = new Set(['class_specifier', 'struct_specifier', 'union_specifier']);

/**
 * The `::` segments of a C++ class, struct or union name written with a
 * scope, the scope's template arguments dropped: `['SkipList', 'Node']` for
 * an out-of-line nested class `struct SkipList<Key, Comparator>::Node`. Such
 * a class was indexed `<anonymous>`, so its members were no class's.
 * Undefined for a plain name, and for a specialization (`class
 * FunctionMocker<R(Args...)>`, `struct fmt::formatter<Foo>`): named after its
 * template, it would stand in for the template and every other
 * specialization of it (fmt's `formatter<weekday, Char> : formatter<std::tm,
 * Char>` extended `formatter<day, Char>`). Mirrored in the kernel
 * (ccpp/mod.rs).
 */
function cppWrittenClassParts(node: SyntaxNode, source: string): string[] | undefined {
  if (!CPP_CLASS_SPECIFIERS.has(node.type)) return undefined;
  const written = getChildByField(node, 'name');
  if (written?.type !== 'qualified_identifier') return undefined;
  let innermost: SyntaxNode | null = written;
  while (innermost?.type === 'qualified_identifier') innermost = getChildByField(innermost, 'name');
  if (innermost?.type !== 'type_identifier') return undefined;
  const parts = stripCppTemplateArgs(getNodeText(written, source)).split('::').map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => /^[A-Za-z_]\w*$/.test(p)) ? parts : undefined;
}

/**
 * The name a C++ `qualified_identifier` ends in, past its scopes: the
 * `template_function` `ReadPrimitive<int32_t, WireFormatLite::TYPE_INT32>` for
 * `WireFormatLite::ReadPrimitive<int32_t, WireFormatLite::TYPE_INT32>`. Null
 * when the tree lacks one.
 */
function cppQualifiedIdName(qid: SyntaxNode): SyntaxNode | null {
  let name: SyntaxNode | null = qid;
  while (name?.type === 'qualified_identifier') name = getChildByField(name, 'name');
  return name;
}

/**
 * A C++ definition's name node, as named: an explicit specialization's
 * (`template_function`) without its template arguments, so
 * `ReadPrimitive<int32_t, WireFormatLite::TYPE_INT32>` is `ReadPrimitive`,
 * the name every call to it writes. Mirrored in the kernel (ccpp/mod.rs).
 */
function cppDefinedName(name: SyntaxNode, source: string): string {
  const own = name.type === 'template_function' ? getChildByField(name, 'name') : null;
  return getNodeText(own ?? name, source).trim();
}

function extractCppQualifiedMethodName(node: SyntaxNode, source: string): string | undefined {
  const macroDefined = recoverSingleArgMacroDefinedName(node, source) ?? recoverCppMacroDefinedName(node, source);
  if (macroDefined) return macroDefined;
  const declarator = getChildByField(node, 'declarator');
  if (!declarator) return undefined;
  const qid = findDeclaratorQualifiedId(declarator);
  if (!qid) return undefined;
  const name = cppQualifiedIdName(qid);
  if (name) return cppDefinedName(name, source);
  const parts = getNodeText(qid, source).trim().split('::').filter(Boolean);
  return parts[parts.length - 1];
}

/**
 * The name of a C++ function an explicit specialization defines, without its
 * template arguments: `Swap` for `template <> void Swap<Foo>(Foo& a, Foo& b)`.
 * Undefined for any other definition. Mirrored in the kernel (ccpp/mod.rs).
 */
function cppSpecializedFunctionName(node: SyntaxNode, source: string): string | undefined {
  if (node.type !== 'function_definition') return undefined;
  let declarator = getChildByField(node, 'declarator');
  while (declarator && (declarator.type === 'pointer_declarator' || declarator.type === 'reference_declarator')) {
    declarator = getChildByField(declarator, 'declarator') || declarator.namedChild(0);
  }
  if (declarator?.type !== 'function_declarator') return undefined;
  const inner = getChildByField(declarator, 'declarator');
  return inner?.type === 'template_function' ? cppDefinedName(inner, source) : undefined;
}

function extractCppReceiverType(node: SyntaxNode, source: string): string | undefined {
  const declarator = getChildByField(node, 'declarator');
  if (!declarator) return undefined;
  const qid = findDeclaratorQualifiedId(declarator);
  if (!qid) return undefined;
  // The scopes are what the qualified id writes before its name: a
  // specialization's arguments (`ReadPrimitive<int32_t,
  // WireFormatLite::TYPE_INT32>`) are no scope, though they may write `::`.
  const name = cppQualifiedIdName(qid);
  let scopes = getNodeText(qid, source).trim().split('::').filter(Boolean).slice(0, -1).join('::');
  if (name) {
    scopes = source.slice(qid.startIndex, name.startIndex).trimEnd();
    // A `::` the parser supplied in recovery writes nothing: Metal's `vertex
    // VertexOut vertexShader(…)` reads as `VertexOut::vertexShader`.
    if (!scopes.endsWith('::')) return undefined;
  }
  const parts = scopes.split('::').filter(Boolean);
  if (parts.length === 0) return undefined;
  // An out-of-line template method definition carries the class's template
  // parameter list in the qualifier (`template<typename T> T Box<T>::get()`),
  // but the class node is indexed as bare `Box` — strip `<…>` so the receiver
  // matches it, the same normalization #1043 applies to base-class refs.
  // Multi-line parameter lists otherwise leak whole `<…>` blocks (newlines
  // included) into qualified_name, which can exceed NAME_MAX (#1286).
  const receiver = stripCppTemplateArgs(parts.join('::'));
  return receiver || undefined;
}

/**
 * Built-in / non-class return types that can never be a method receiver. We
 * store no `returnType` for these so resolution never tries to resolve a method
 * on `void` / `int` / etc.
 */
const CPP_NON_CLASS_RETURN = new Set([
  'void', 'bool', 'char', 'short', 'int', 'long', 'float', 'double', 'unsigned',
  'signed', 'size_t', 'ssize_t', 'auto', 'wchar_t', 'char8_t', 'char16_t',
  'char32_t', 'int8_t', 'int16_t', 'int32_t', 'int64_t', 'uint8_t', 'uint16_t',
  'uint32_t', 'uint64_t', 'intptr_t', 'uintptr_t', 'nullptr_t',
]);

/**
 * Normalize a C++ return type to the bare class name a method could be called
 * on. Unwraps smart-pointer / optional wrappers to their element type
 * (`std::unique_ptr<Widget>` → `Widget`) so a factory's `->method()` resolves on
 * the pointee. Strips cv-qualifiers, `&`/`*`, namespace qualifiers, and other
 * template args. Returns undefined for primitives / void / `auto` / empty.
 */
export function normalizeCppReturnType(raw: string): string | undefined {
  let t = raw.trim();
  if (!t) return undefined;
  // Unwrap smart pointers / optional to their pointee (the thing you call `->` on).
  const wrapper = t.match(/\b(?:std\s*::\s*)?(?:unique_ptr|shared_ptr|weak_ptr|optional)\s*<\s*([^,>]+?)\s*>/);
  if (wrapper && wrapper[1]) t = wrapper[1];
  t = t
    .replace(/\b(?:const|volatile|typename|struct|class|enum)\b/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[*&]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return undefined;
  const last = t.split('::').filter(Boolean).pop();
  if (!last) return undefined;
  if (CPP_NON_CLASS_RETURN.has(last)) return undefined;
  if (!/^[A-Za-z_]\w*$/.test(last)) return undefined;
  return last;
}

/**
 * Strip C++ template arguments from a base-type reference name so it matches the
 * bare class/struct the template was DEFINED as. `template<typename T> class
 * Base { … }` is indexed as a node named `Base`, but a derived class
 * `class D : public Base<int>` records its base as the full `Base<int>` (and
 * `class Q : public ns::Tpl<int>` as `ns::Tpl<int>`) — neither name-matches
 * `Base` / `ns::Tpl`, so the `extends` edge never resolves and the derived class
 * looks like it inherits from nothing (#1043).
 *
 * Removes every balanced `<…>` group regardless of nesting or position, so
 * `Base<int>` → `Base`, `ns::Tpl<Foo<int>>` → `ns::Tpl`, and the rare
 * `Outer<int>::Inner` → `Outer::Inner`. The remaining qualified head is exactly
 * what the non-templated base case already produces, so resolution treats them
 * identically. A name with no template args passes through unchanged.
 */
export function stripCppTemplateArgs(name: string): string {
  if (!name.includes('<')) return name;
  let out = '';
  let depth = 0;
  for (const ch of name) {
    if (ch === '<') depth++;
    else if (ch === '>') { if (depth > 0) depth--; }
    else if (depth === 0) out += ch;
  }
  return out.trim();
}


/**
 * Is this C++ `field_declaration` a pure-virtual method (`virtual int read(int key) = 0;`)?
 * tree-sitter-cpp shapes those as a field_declaration whose declarator unwraps to a
 * `function_declarator`, with the pure-virtual `= 0` as a DIRECT `number_literal` "0"
 * child of the field_declaration (default-arg `= 0` lives inside parameter_declaration
 * and must not match). Bodiless method prototypes (`int foo();`) and data members
 * (`int x = 0;`) are excluded — prototypes usually have an out-of-line definition that
 * already mints the method node; pure virtuals never do (#1727).
 */
export function isCppPureVirtualMethodDecl(node: SyntaxNode): boolean {
  if (node.type !== 'field_declaration') return false;
  let declarator: SyntaxNode | null = getChildByField(node, 'declarator');
  if (!declarator) return false;
  while (
    declarator.type === 'pointer_declarator' ||
    declarator.type === 'reference_declarator'
  ) {
    const inner: SyntaxNode | null =
      getChildByField(declarator, 'declarator') || declarator.namedChild(0);
    if (!inner) return false;
    declarator = inner;
  }
  if (declarator.type !== 'function_declarator') return false;
  return node.namedChildren.some(
    (c: SyntaxNode) => c.type === 'number_literal' && c.text === '0'
  );
}

/**
 * A function/method's return type lives in the `function_definition`'s `type`
 * field (`Metrics& Metrics::instance()` → `Metrics`). Constructors, destructors,
 * and conversion operators have no `type` field → undefined.
 */
function extractCppReturnType(node: SyntaxNode, source: string): string | undefined {
  const typeNode = getChildByField(node, 'type');
  if (!typeNode) return undefined;
  return normalizeCppReturnType(getNodeText(typeNode, source));
}

/** C parses an implicit-int definition `f(void) { … }` as a type `f` and declarator `(void)`. */
function implicitCIntFunctionName(node: SyntaxNode, source: string): string | undefined {
  if (node.type !== 'function_definition') return undefined;
  const declarator = getChildByField(node, 'declarator');
  if (declarator?.type !== 'parenthesized_declarator') return undefined;
  const type = getChildByField(node, 'type');
  if (type?.type !== 'type_identifier') return undefined;
  const parts = declarator.namedChildren.filter((child) => child.type !== 'comment');
  const parameter = parts[0];
  if (parts.length !== 1 || parameter?.type !== 'identifier' || getNodeText(parameter, source) !== 'void') return undefined;
  return getNodeText(type, source);
}

export const cExtractor: LanguageExtractor = {
  resolveName: (node, source) =>
    recoverSingleArgMacroDefinedName(node, source) ??
    implicitCIntFunctionName(node, source) ??
    unnamedTypeVariableName(node, source),
  // A struct, union or enum defined in a declaration's type is documented by
  // the comment above the declaration.
  getDeclarationWrapper: (node) => definingDeclaration(node) ?? undefined,
  // CUDA in C-detected headers (content-gated blank; see preParseCSource).
  preParse: preParseCSource,
  // Universal net: recover a real name from any macro-mangled function name.
  recoverMangledName: recoverMangledCppName,
  functionTypes: ['function_definition'],
  classTypes: [],
  methodTypes: [],
  interfaceTypes: [],
  structTypes: ['struct_specifier'],
  // A bodiless `union U;` is a forward declaration; the aggregate extractor
  // applies the same body requirement it uses for C structs.
  unionTypes: ['union_specifier'],
  enumTypes: ['enum_specifier'],
  enumMemberTypes: ['enumerator'],
  typeAliasTypes: ['type_definition'], // typedef
  importTypes: ['preproc_include'],
  callTypes: ['call_expression'],
  variableTypes: ['declaration'],
  nameField: 'declarator',
  bodyField: 'body',
  paramsField: 'parameters',
  isConst: isConstDeclaration,
  // A proven macro takes precedence even for an invocation spelled MACRO(void).
  getReturnType: (node, source, name) =>
    name && implicitCIntFunctionName(node, source) === name ? undefined : extractCppReturnType(node, source),
  resolveTypeAliasKind: (node, _source) => {
    // C typedef: `typedef enum { ... } name;` or `typedef struct { ... } name;`
    // The inner enum_specifier/struct_specifier is anonymous, but we want the typedef name
    // to become the enum/struct node name. `typedef union { ... } name;` takes the
    // same route — otherwise the union body would mint a second, `<anonymous>` node
    // beside the alias.
    for (const child of namedChildrenOf(node)) {
      if (!child) continue;
      if (child.type === 'enum_specifier' && getChildByField(child, 'body')) return 'enum';
      if (
        child.type === 'struct_specifier' &&
        getChildByField(child, 'body')
      )
        return 'struct';
      if (child.type === 'union_specifier' && getChildByField(child, 'body')) return 'union';
    }
    return undefined;
  },
  extractImport: (node, source) => {
    const importText = source.substring(node.startIndex, node.endIndex).trim();
    // C includes: #include <stdio.h>, #include "myheader.h"
    const systemLib = node.namedChildren.find((c: SyntaxNode) => c.type === 'system_lib_string');
    if (systemLib) {
      return { moduleName: getNodeText(systemLib, source).replace(/^<|>$/g, ''), signature: importText };
    }
    const stringLiteral = node.namedChildren.find((c: SyntaxNode) => c.type === 'string_literal');
    if (stringLiteral) {
      const stringContent = stringLiteral.namedChildren.find((c: SyntaxNode) => c.type === 'string_content');
      if (stringContent) {
        return { moduleName: getNodeText(stringContent, source), signature: importText };
      }
    }
    return null;
  },
};

/**
 * Detect tree-sitter's misparse of a macro-annotated class/struct, e.g.
 * `class MACRO Name { … }` or `class MACRO Name : public Base { … }` (#946).
 * Not knowing `MACRO` is a macro, tree-sitter reads `class MACRO` as an
 * *elaborated type specifier* (a bodyless `class_specifier`/`struct_specifier`
 * whose "type name" is the macro) and the rest as a function: `Name` becomes the
 * declarator and the `{ … }` a function body — so the whole declaration surfaces
 * as a `function_definition` named after the class, with a line range spanning
 * the entire class body. (A base clause, when present, additionally lands in an
 * `ERROR` node, but it isn't required — the leading macro alone triggers this.)
 *
 * Two structural signals pin it down with no risk to genuine code:
 *  - the `type` field is a *bodyless* class/struct specifier — an elaborated
 *    type, not a real inline-defined return type like
 *    `struct P { int x; } makeP() { … }` (which carries a field list); and
 *  - the declarator is not a `function_declarator` — a real function definition
 *    always has one, which also leaves the legal-but-rare `class Foo f() { … }`
 *    (an elaborated return type on a genuine function) alone.
 *
 * The class body is mangled by the same misparse and is unrecoverable, so —
 * matching how macro-prefixed C prototypes are handled — we drop the spurious
 * node rather than mint a misleading whole-body `function` that pollutes
 * callers/impact and skews kind statistics.
 */
function isMacroMisparsedTypeDecl(node: SyntaxNode): boolean {
  const typeNode = getChildByField(node, 'type');
  if (!typeNode) return false;
  if (typeNode.type !== 'class_specifier' && typeNode.type !== 'struct_specifier') return false;
  if (typeNode.namedChildren.some((c: SyntaxNode) => c.type === 'field_declaration_list')) return false;
  const declarator = getChildByField(node, 'declarator');
  if (declarator && declarator.type === 'function_declarator') return false;
  return true;
}

/**
 * Blank an export/visibility macro in a `class/struct EXPORT_MACRO Name …`
 * *definition* header before parsing. Not knowing the macro, tree-sitter reads
 * `class EXPORT_MACRO` as an elaborated type specifier and the rest as a
 * function, so the whole class — its name, base clause, and members — drops out
 * of the index (#946 catches the resulting phantom function but can't recover
 * the class), which silently breaks type-hierarchy / inheritance-impact queries
 * for effectively every Unreal-Engine (`*_API`), Qt/Boost (`*_EXPORT`), LLVM
 * (`*_ABI`), … class. Replacing the macro with equal-length spaces preserves
 * every byte offset (and thus line/column), so the declaration then parses as a
 * normal class_specifier and the existing extraction emits the node, members,
 * and `extends` edge. (#1061, follow-up to #946.)
 *
 * Matched tightly so it can't touch the same macro used as an ordinary value
 * elsewhere (`int x = SOME_API;`): the macro is the ALL-CAPS token sitting
 * *between* `class`/`struct` and the type name, and the trailing `[:{]`
 * definition-guard fires only when a base clause or body follows — the only
 * shape that misparses. That guard also leaves elaborated-type variable
 * declarations (`struct FOO var;`, `class FOO obj = …`) untouched, since those
 * end in `;` / `=` / `[`, never `:` / `{`. C++-only (wired into cppExtractor),
 * so C's heavier use of `struct TAG var;` never reaches it.
 *
 * The head may carry several macros, and a macro may take arguments: protobuf's
 * generated `class PROTOBUF_EXPORT PROTOBUF_FUTURE_ADD_EARLY_WARN_UNUSED Any
 * final : public Message`, `class ABSL_ATTRIBUTE_WARN_UNUSED
 * PROTOBUF_DECLSPEC_EMPTY_BASES RepeatedField final`, rocksdb's `struct
 * ALIGN_AS(64U) HandleImpl : public ClockHandle`. The whole run is blanked; the
 * last name before the guard is the class. The name may be followed by template
 * arguments, for a specialization (`class PROTOBUF_DECLSPEC_EMPTY_BASES
 * RepeatedFieldProxyWithSet<ElementType, …> {`). Matched on the code alone, so
 * a comment or string never takes part.
 */
const CPP_CLASS_HEAD_MACROS_RE =
  /\b(?:class|struct)\s+((?:[A-Z][A-Z0-9_]+(?:\s*\((?:[^()]|\([^()]*\))*\))?\s+)+)(?!final\b)[A-Za-z_]\w*(?:\s*::\s*[A-Za-z_]\w*)*/g;
export function blankCppExportMacros(source: string): string {
  if (source.indexOf('class') === -1 && source.indexOf('struct') === -1) return source;
  if (!/\b(?:class|struct)\s+[A-Z][A-Z0-9_]/.test(source)) return source;
  const code = maskCppCode(source);
  const spans: Array<[number, number]> = [];
  const re = new RegExp(CPP_CLASS_HEAD_MACROS_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    let i = skipCppSpace(code, m.index + m[0].length);
    if (code[i] === '<') {
      i = skipCppAngleArgs(code, i);
      if (i < 0) continue;
      i = skipCppSpace(code, i);
    }
    if (/^final\b/.test(code.slice(i, i + 6))) i = skipCppSpace(code, i + 5);
    if (code[i] !== '{' && !(code[i] === ':' && code[i + 1] !== ':')) continue;
    const run = m[1] as string;
    const start = m.index + m[0].indexOf(run);
    pushCppRunTokens(spans, run, start);
  }
  return blankCppSpans(source, spans, code);
}

// Comments and string/char literals (raw strings are masked beforehand by
// maskCppRawStrings). The char-literal boundary leaves digit separators alone.
const CPP_COMMENT = /\/\/(?:\\\r?\n|[^\r\n])*|\/\*[\s\S]*?(?:\*\/|$)/;
const CPP_RAW_OR_COMMENT = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|\b(?:u8|[LuU])?R"([^ \t\v\f\r\n()\\]{0,16})\(/;
const CPP_STRING = /"(?:\\[\s\S]|[^"\\])*(?:"|$)/;
const CPP_CHAR = /(?<!\w)(?:u8|[LuU])?'(?:\\[\s\S]|[^'\\])*(?:'|$)/;
const CPP_COMMENT_OR_LITERAL_RE = new RegExp([CPP_COMMENT, CPP_STRING, CPP_CHAR].map(r => r.source).join('|'), 'g');

// Only an unpaired final backslash can make a quote fail. In that case
// every later quote of its kind was escaped, and starting at any of them
// would read the very same suffix. Match just the failed opener as a last
// alternative, then drop that kind for this scan. Other tokens still count.
function cppTokenScanner(source: string, raw: boolean) {
  let strings = true;
  let chars = true;
  function pattern(): RegExp {
    const parts = [raw ? CPP_RAW_OR_COMMENT : CPP_COMMENT];
    if (strings) parts.push(CPP_STRING);
    if (chars) parts.push(CPP_CHAR);
    if (source.endsWith('\\')) {
      if (strings) parts.push(/(?<failedString>")/);
      if (chars) parts.push(/(?<!\w)(?:u8|[LuU])?(?<failedChar>')/);
    }
    return new RegExp(parts.map(r => r.source).join('|'), 'g');
  }
  let re = pattern();
  return (from: number): RegExpExecArray | null => {
    re.lastIndex = from;
    for (;;) {
      const m = re.exec(source);
      if (m?.groups?.failedString) strings = false;
      else if (m?.groups?.failedChar) chars = false;
      else return m;
      const resume = re.lastIndex;
      re = pattern();
      re.lastIndex = resume;
    }
  };
}

function replaceCppCommentsAndLiterals(source: string, replace: (token: string) => string): string {
  if (!source.endsWith('\\')) return source.replace(CPP_COMMENT_OR_LITERAL_RE, replace);
  const next = cppTokenScanner(source, false);
  const parts: string[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = next(last)) !== null) {
    parts.push(source.slice(last, m.index), replace(m[0]));
    last = m.index + m[0].length;
  }
  return parts.join('') + source.slice(last);
}

/**
 * The source with comments and string/char literals turned to spaces, line
 * endings kept. The macro scans below match on this, so a word in a comment or
 * a literal (`* NOTE: …` in a doc comment) is never blanked, and every offset
 * still lines up with the source.
 */
function maskCppCommentsAndLiterals(source: string): string {
  return replaceCppCommentsAndLiterals(source, (m) => (m.includes('\n') || m.includes('\r') ? m.replace(/[^\r\n]/g, ' ') : ' '.repeat(m.length)));
}

/**
 * The code the macro scans below match on, at the source's offsets: comments
 * are spaces, a string or char literal keeps its place as `\x01`s (it is a
 * token, not space: in `"… using " GTEST_NAME_` the macro does not start a
 * line, and a run of macros never reaches across a literal), and
 * preprocessor directives with their `\` continuation lines are spaces — the
 * `)` ending `#if !defined(__MINGW32__)` closes no parameter list, so the
 * `TEST(file_test, open_windows_file) {` under it is not a trailing macro.
 */
function maskCppCode(source: string): string {
  if (cppMaskMemo !== null && cppMaskMemo.source === source) return cppMaskMemo.code;
  const code = replaceCppCommentsAndLiterals(source, (m) => m.replace(/[^\r\n]/g, m.startsWith('/') ? ' ' : '\x01'))
    .replace(/^[ \t]*#(?:\\\r?\n|[^\r\n])*/gm, (m) => m.replace(/[^\r\n]/g, ' '));
  cppMaskMemo = { source, code };
  return code;
}

// The last source maskCppCode masked. The passes run one after another on
// the same text: one that blanks nothing hands the next the same string, and
// one that blanks hands it a mask blanked the same way (blankCppSpans), so a
// file is masked once rather than once per pass.
let cppMaskMemo: { source: string; code: string } | null = null;

// One macro, with its arguments, inside a run matched on the masked code.
const CPP_RUN_TOKEN_RE = /[A-Z][A-Z0-9_]*(?:\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?/g;

/** Add a span for each macro of `run` (found at `start`), leaving what lies between them. */
function pushCppRunTokens(spans: Array<[number, number]>, run: string, start: number): void {
  for (const t of run.matchAll(CPP_RUN_TOKEN_RE)) spans.push([start + t.index, start + t.index + t[0].length]);
}

/**
 * Replace each [start, end) span of `source` with spaces, keeping line
 * endings. Given the mask the spans were found on, blank it the same way and
 * keep it for the next pass: a span holds whole macros (with their arguments),
 * so the result is what masking the new source would give.
 */
function blankCppSpans(source: string, spans: ReadonlyArray<readonly [number, number]>, code?: string): string {
  if (spans.length === 0) return source;
  const ordered = [...spans].sort((a, b) => a[0] - b[0]);
  const blank = (text: string): string => {
    let out = '';
    let at = 0;
    for (const [start, end] of ordered) {
      const from = Math.max(start, at);
      if (from >= end) continue;
      const span = text.slice(from, end);
      out += text.slice(at, from) + (span.includes('\n') || span.includes('\r') ? span.replace(/[^\r\n]/g, ' ') : ' '.repeat(span.length));
      at = end;
    }
    return out + text.slice(at);
  };
  const out = blank(source);
  if (code !== undefined) cppMaskMemo = { source: out, code: blank(code) };
  return out;
}

function skipCppSpace(code: string, i: number): number {
  while (i < code.length && /\s/.test(code[i] as string)) i++;
  return i;
}

/**
 * The index just past the template argument list opening at `code[open]`
 * (`<`), or -1 when it doesn't close before a `;`, `{` or `}` — then it was a
 * comparison, not template arguments. Angle brackets inside parentheses don't
 * count (`Foo<sizeof(a) < 4>`).
 */
function skipCppAngleArgs(code: string, open: number): number {
  let angles = 0;
  let parens = 0;
  const limit = Math.min(code.length, open + 4000);
  for (let i = open; i < limit; i++) {
    const c = code[i];
    if (c === '(') parens++;
    else if (c === ')') {
      if (--parens < 0) return -1;
    } else if (c === ';' || c === '{' || c === '}') return -1;
    else if (parens === 0 && c === '<') angles++;
    else if (parens === 0 && c === '>' && code[i - 1] !== '-') {
      if (--angles === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Blank attribute macros between a pointer or reference and the name it
 * declares: protobuf's nullability annotations (`const Descriptor*
 * PROTOBUF_NONNULL descriptor()`, `Any* PROTOBUF_RESTRICT PROTOBUF_NONNULL
 * other`, `const FieldDescriptor* PROTOBUF_NULLABLE* PROTOBUF_NONNULL field`).
 * tree-sitter takes the macro for the declared name and the real name for an
 * error: a member keeps a broken declarator, an out-of-line definition gets the
 * macro glued into its qualified name (`PROTOBUF_NONNULL Any::mutable_type_url`),
 * and a definition whose parameter carries one (`void Any::Swap(Any*
 * PROTOBUF_NONNULL other) { … }`) parses as a variable and drops out of the
 * index. Generated `.pb.h`/`.pb.cc` files carry thousands of them.
 *
 * Matched on the code alone: the macro is ALL-CAPS with an underscore, right
 * after `*` or `&`, and followed by the name (or, after `*`, by another `*`).
 * C++ never puts two names in a row there, and a product (`a * MAX_LEN + 1`)
 * or a bit test (`flags & FOO_BIT)`) is followed by an operator or a closer
 * instead; a `*` after `)`, `]` or a number is a product too (`sizeof(int) *
 * CHAR_BIT * 3`). A trailing macro with nothing after it (`Foo*
 * PROTOBUF_NONNULL)`) parses as the parameter name and is left alone.
 * C++-only.
 */
const CPP_POINTER_ANNOTATION_RE =
  /([*&])\s*((?:[A-Z][A-Z0-9]*_[A-Z0-9_]*(?:\s+|(?=\*)))+)(?=\*|::|(?!(?:and|and_eq|bitand|bitor|compl|not|not_eq|or|or_eq|xor|xor_eq)\b)[A-Za-z_~])/g;
export function blankCppPointerAnnotationMacros(source: string): string {
  if (!/[*&]\s*[A-Z][A-Z0-9]*_/.test(source)) return source;
  const code = maskCppCode(source);
  const spans: Array<[number, number]> = [];
  const re = new RegExp(CPP_POINTER_ANNOTATION_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const run = m[2] as string;
    const start = m.index + m[0].length - run.length;
    // After `&`, only a name: `flags & FOO_BIT\n  && ok` is an expression.
    if (m[1] === '&' && code[start + run.length] === '*') continue;
    // A `*` after a closing bracket or a number multiplies: `sizeof(int) * CHAR_BIT * 3`.
    if (/(?:[)\]]|\b\d[\w.]*)\s*$/.test(code.slice(Math.max(0, m.index - 40), m.index))) continue;
    pushCppRunTokens(spans, run, start);
  }
  return blankCppSpans(source, spans, code);
}

// Keywords that take a parenthesized operand: a `)` closing one of these is
// not a parameter list, so a token after it is not a trailing attribute.
// `constexpr` / `consteval` stand before the condition of `if constexpr (…)`.
const CPP_PAREN_KEYWORDS = new Set([
  'if', 'while', 'for', 'switch', 'catch', 'return', 'sizeof', 'alignof', 'alignas', 'decltype',
  'typeid', 'noexcept', 'throw', 'static_assert', 'new', 'delete', 'case', 'requires', 'co_await',
  'co_yield', 'co_return', 'asm', '__asm__', '__attribute__', '__attribute', '__declspec', '_Pragma',
  'else', 'do', 'constexpr', 'consteval', 'explicit', 'typeof', '__typeof__', '__typeof', '_Alignof',
  '__alignof__', 'volatile', '__volatile__',
]);

/**
 * Blank attribute macros after a function's parameter list: protobuf's
 * `unknown_fields() const\n ABSL_ATTRIBUTE_LIFETIME_BOUND {` and `~Any()
 * PROTOBUF_FINAL;`, and the thread-safety annotations of leveldb, rocksdb and
 * abseil (`void Wait() LOCKS_EXCLUDED(mu_) {`, `void Lock()
 * EXCLUSIVE_LOCK_FUNCTION();`). tree-sitter reads the macro as the start of a
 * new declaration, so the method loses its `;` or its body: an inline body
 * becomes a stray block, and in a long run of members the class can end early.
 *
 * Matched on the code alone, so it can't touch an expression:
 *  - the `)` closes a parameter list: the `(` it matches follows a function
 *    name (`name(`, `~Name(`, `operator==(`, `operator()(`), not a keyword
 *    (`if (x) FOO;`), a cast (`= (int) MAX_VALUE;`) or a macro call
 *    (`FMT_PRAGMA_CLANG(…)` above `TEST(std_test, bitint) {`);
 *  - between `)` and the macro only `const`, `volatile`, `&`, `&&`,
 *    `noexcept`, `override` or `final` may stand, and no blank line;
 *  - the macro (ALL-CAPS, optionally with balanced arguments; several may
 *    stack) is followed by what may end a declarator: `{`, `;`, `=`, a
 *    constructor's `:`, `->`, or `override`/`final`/`const`/`noexcept`.
 * C++-only.
 */
const CPP_TRAILING_ATTR_CANDIDATE_RE =
  /\)((?:\s*(?:const|volatile|noexcept|override|final|&&|&)(?![\w]))*)\s*(?=[A-Z][A-Z0-9_]{2,}\b)/g;
// One macro of the run, sticky. The run is `(?:…)+` of these, and as nothing
// follows it, the run is these read one after another, each the one way the
// run reads it: see cppMacroRunEnd.
const CPP_TRAILING_ATTR_ITEM_RE =
  /[A-Z][A-Z0-9_]{2,}\b(?:\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?\s*/y;
const CPP_TRAILING_ATTR_FOLLOW_RE = /(?:\{|;|=(?!=)|:(?!:)|->|(?:override|final|const|noexcept)\b)/y;
export function blankCppTrailingAttributeMacros(source: string): string {
  if (!/\)[\s\w&]*?\b[A-Z][A-Z0-9_]{2,}\b/.test(source)) return source;
  const code = maskCppCode(source);
  const spans: Array<[number, number]> = [];
  const re = new RegExp(CPP_TRAILING_ATTR_CANDIDATE_RE.source, 'g');
  const item = new RegExp(CPP_TRAILING_ATTR_ITEM_RE.source, 'y');
  const follow = new RegExp(CPP_TRAILING_ATTR_FOLLOW_RE.source, 'y');
  const runEnds = new Map<number, number>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const macroStart = m.index + m[0].length;
    if (/\n[ \t]*\r?\n/.test(m[0])) continue;
    const runEnd = cppMacroRunEnd(code, macroStart, item, runEnds);
    if (runEnd === macroStart) continue;
    follow.lastIndex = runEnd;
    if (!follow.test(code)) continue;
    if (!closesParameterList(code, m.index)) continue;
    pushCppRunTokens(spans, code.slice(macroStart, runEnd), macroStart);
    re.lastIndex = runEnd;
  }
  return blankCppSpans(source, spans, code);
}

/**
 * Where the run `(?:item)+` read at `start` ends (`start` itself when no
 * macro starts there), with `item` sticky. Nothing follows the loop, so the
 * run is `item`'s match at `start`, then at where that ends, and so on until
 * it fails; each match depends only on where it starts. So a run read from a
 * macro of an earlier run is the rest of that run and ends where it ends:
 * `ends` keeps that end for the start of every macro read, and a run that
 * reaches one stops there. A candidate inside a macro's arguments starts no
 * macro of the run around it, and reads its own. Without this, a file of
 * thousands of macro lines read every line after each line's `)` (the square
 * of the file); with it, each macro is read once a pass.
 */
function cppMacroRunEnd(code: string, start: number, item: RegExp, ends: Map<number, number>): number {
  const read: number[] = [];
  let at = start;
  let end = ends.get(at);
  while (end === undefined) {
    item.lastIndex = at;
    if (!item.test(code)) {
      end = at;
      break;
    }
    read.push(at);
    at = item.lastIndex;
    end = ends.get(at);
  }
  for (const s of read) ends.set(s, end);
  return end;
}

// Type keywords that may stand right before a declared name (`int count_ …`).
const CPP_TYPE_KEYWORDS = new Set([
  'void', 'bool', 'char', 'char8_t', 'char16_t', 'char32_t', 'wchar_t', 'short', 'int', 'long', 'float',
  'double', 'signed', 'unsigned', 'auto',
]);
const CPP_KEYWORDS = new Set([
  ...CPP_TYPE_KEYWORDS, ...CPP_PAREN_KEYWORDS, 'const', 'volatile', 'static', 'extern', 'inline', 'virtual',
  'explicit', 'constexpr', 'consteval', 'constinit', 'friend', 'mutable', 'thread_local', 'register',
  'typedef', 'using', 'template', 'typename', 'class', 'struct', 'union', 'enum', 'namespace', 'operator',
  'goto', 'break', 'continue', 'default', 'public', 'private', 'protected', 'this', 'true', 'false',
  'nullptr', 'and', 'or', 'not', 'xor', 'bitand', 'bitor', 'compl', 'and_eq', 'or_eq', 'xor_eq', 'not_eq',
]);

/**
 * Blank attribute macros after the name a declaration declares, or after its
 * array brackets: thread-safety annotations on fields (leveldb's `port::CondVar
 * cv GUARDED_BY(mu);`, abseil's `ABSL_GUARDED_BY`), annotated parameters
 * (`const absl::Cord* cord ABSL_ATTRIBUTE_LIFETIME_BOUND)`), and the section
 * attributes of protobuf's generated globals (`Any_globals_
 * PROTOBUF_MESSAGE_GLOBALS_SECTION(.data.rel.ro);`, `offsets[]
 * ABSL_ATTRIBUTE_SECTION_VARIABLE(protodesc_cold) = {`). tree-sitter reads
 * the macro as a second declarator and errors.
 *
 * Matched on the code alone, so it can't touch a variable named in capitals:
 *  - the macro is ALL-CAPS with an underscore, optionally with balanced
 *    arguments, and is followed by `;`, `=`, `,` or `)`;
 *  - before it stands `]`, or a name with a lowercase letter that itself
 *    follows a type: a type name, a type keyword, `*`, `&`, `>`, or `const`
 *    after a pointer. `Foo DEFAULT_OPTIONS;` and `const Foo kMAX_SIZE;`
 *    declare those capitals (nothing names a type before `Foo`), `typedef Foo
 *    BAR_T;` names a type, and `return x FOO;` or `f(a, b FOO)` have no type
 *    before the name.
 * C++-only.
 */
const CPP_DECLARATOR_ATTR_CANDIDATE_RE = /(?<![\w$])[A-Z][A-Z0-9]*_[A-Z0-9_]*\b/g;
// One macro of a declarator's run of them (`(?:…)+` of these is the run),
// sticky: see cppMacroRunEnd.
const CPP_DECLARATOR_ATTR_ITEM_RE =
  /[A-Z][A-Z0-9]*_[A-Z0-9_]*\b(?:\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?\s*/y;
export function blankCppDeclaratorAttributeMacros(source: string): string {
  if (!/[\w\]]\s+[A-Z][A-Z0-9]*_[A-Z0-9_]*\s*[(;=,)]/.test(source)) return source;
  const code = maskCppCode(source);
  const spans: Array<[number, number]> = [];
  const re = new RegExp(CPP_DECLARATOR_ATTR_CANDIDATE_RE.source, 'g');
  const item = new RegExp(CPP_DECLARATOR_ATTR_ITEM_RE.source, 'y');
  const runEnds = new Map<number, number>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const macroStart = m.index;
    // Whitespace before the macro, and before that a name or `]`.
    let last = macroStart - 1;
    while (last >= 0 && /\s/.test(code[last] as string)) last--;
    if (last === macroStart - 1 || last < 0 || !/[\w\]]/.test(code[last] as string)) continue;
    const runEnd = cppMacroRunEnd(code, macroStart, item, runEnds);
    if (runEnd === macroStart || !/^[;,)]|^=(?!=)/.test(code.slice(runEnd, runEnd + 2))) continue;
    if (code[last] !== ']' && !followsDeclaredName(code, last)) continue;
    pushCppRunTokens(spans, code.slice(macroStart, runEnd), macroStart);
    re.lastIndex = runEnd;
  }
  return blankCppSpans(source, spans, code);
}

/** True when the identifier ending at `code[last]` is a name a declaration declares. */
function followsDeclaredName(code: string, last: number): boolean {
  let start = last;
  while (start > 0 && /\w/.test(code[start - 1] as string)) start--;
  const name = code.slice(start, last + 1);
  if (!/^[A-Za-z_]\w*$/.test(name) || !/[a-z]/.test(name) || CPP_KEYWORDS.has(name)) return false;
  let i = start - 1;
  while (i >= 0 && /\s/.test(code[i] as string)) i--;
  const c = code[i];
  if (c === '*' || c === '&') return true;
  if (c === '>') return code[i - 1] !== '-';
  if (!c || !/\w/.test(c)) return false;
  let j = i;
  while (j > 0 && /\w/.test(code[j - 1] as string)) j--;
  const before = code.slice(j, i + 1);
  if (before === 'const' || before === 'volatile') {
    let k = j - 1;
    while (k >= 0 && /\s/.test(code[k] as string)) k--;
    return code[k] === '*' || code[k] === '&';
  }
  if (CPP_TYPE_KEYWORDS.has(before)) return true;
  return /^[A-Za-z_]\w*$/.test(before) && !CPP_KEYWORDS.has(before);
}

/** True when the `)` at `code[close]` closes a function declarator's parameter list. */
function closesParameterList(code: string, close: number): boolean {
  let depth = 0;
  let open = -1;
  for (let i = close; i >= 0 && close - i < 4000; i--) {
    const c = code[i];
    if (c === ')') depth++;
    else if (c === '(') {
      if (--depth === 0) { open = i; break; }
    } else if (c === ';' || c === '{' || c === '}') return false;
  }
  if (open < 0) return false;
  const before = code.slice(Math.max(0, open - 200), open);
  // `operator()(…)`, `operator==(…)`, `operator bool(…)`
  if (/\boperator\s*(?:\(\s*\)|\[\s*\]|[^\s\w()[\]]{1,3}|\s+[A-Za-z_][\w\s:<>*&]*)\s*$/.test(before)) return true;
  const name = /([A-Za-z_]\w*)\s*$/.exec(before)?.[1];
  return !!name && !CPP_PAREN_KEYWORDS.has(name) && !/^[A-Z][A-Z0-9_]*$/.test(name);
}

/**
 * Blank attribute macros that open a declaration, at the start of a line or
 * after a `[[…]]` attribute: protobuf's `PROTOBUF_FUTURE_ADD_EARLY_NODISCARD
 * absl::string_view name() const {` (250 members of descriptor.h alone),
 * `ABSL_ATTRIBUTE_REINITIALIZES void Clear()`, `[[nodiscard]]
 * PROTOBUF_NDEBUG_INLINE Ptr<T> Make(…)`, googletest's `GTEST_API_
 * std::string JoinAsTuple(…)`, {fmt}'s `FMT_EXPORT struct …`. tree-sitter
 * takes the macro for the type and everything after it for an error, which
 * swallows the members that follow. `blankCLeadingAttrMacros` only knows a
 * plain `MACRO Ret name(`; C++ adds qualified and template types, specifiers
 * and keywords.
 *
 * The macro (ALL-CAPS with an underscore; several may stack) must be followed
 * by what can't follow a type name: a declaration keyword (`static`,
 * `inline`, `virtual`, `void`, `struct`, `template`, `return`, `[[`, …) or a
 * whole declaration of its own, a type and then the declared name (`Type
 * name(`, `ns::Type<T>* name;`). A type is followed by the name alone
 * (`DWORD_PTR value = 0;`, `HANDLE_T Open(…)`), so it never matches. `const`
 * after the token could be either (`SIZE_T const n`), so it only counts with a
 * type and name after it. Matched on the code alone. C++-only.
 */
const CPP_TYPE_ARGS = '<(?:[^<>;{}]|<(?:[^<>;{}]|<[^<>;{}]*>)*>)*>';
const CPP_TYPE_NAME = `(?:::\\s*)?(?!(?:const|volatile|operator|return)\\b)[A-Za-z_]\\w*(?:\\s*${CPP_TYPE_ARGS})?(?:\\s*::\\s*[A-Za-z_]\\w*(?:\\s*${CPP_TYPE_ARGS})?)*`;
const CPP_DECLARED_NAME = '(?:(?:::\\s*)?~?[A-Za-z_]\\w*(?:\\s*::\\s*~?[A-Za-z_]\\w*)*\\s*[(;=[{]|operator\\b)';
/**
 * What must follow the macros (the lookahead), its constructor's name the
 * group numbered `nameGroup`.
 */
const cppLeadingAttrFollow = (nameGroup: number): string =>
  '(?:static|inline|virtual|explicit|constexpr|consteval|constinit|friend|extern|thread_local|mutable|' +
  'typedef|using|template|typename|class|struct|union|enum|void|bool|char|char8_t|char16_t|char32_t|' +
  'wchar_t|short|int|long|float|double|signed|unsigned|auto|decltype|return)\\b|\\[\\[|' +
  // An out-of-line constructor or destructor: `Any::Impl_::Impl_(`, `Any::~Any(`.
  `(?:[A-Za-z_]\\w*\\s*::\\s*)*([A-Za-z_]\\w*)\\s*::\\s*~?\\${nameGroup}\\s*\\(|` +
  `(?:(?:const|volatile)\\s+)*${CPP_TYPE_NAME}(?:\\s*(?:const|volatile)\\b)?(?:\\s*[*&]+\\s*|\\s+)(?:(?:const|volatile)\\s+)?${CPP_DECLARED_NAME}`;
/**
 * The pattern, CPP_LEADING_ATTR_RE, is `(^[ \t]*|\]\][ \t]*)((?:ITEM)+)(?=FOLLOW)`
 * under `gm`, with ITEM a macro and the spaces after it, and FOLLOW
 * cppLeadingAttrFollow(3). It is read in three pieces (see
 * cppLeadingRunEnd): where a match may start (a line start or `]]`, its
 * blanks, and a macro), each macro of the run, and the lookahead.
 */
const CPP_LEADING_ATTR_START_RE = /(^[ \t]*|\]\][ \t]*)(?=[A-Z][A-Z0-9]*_[A-Z0-9_]*\s)/gm;
const CPP_LEADING_ATTR_ITEM_RE = /[A-Z][A-Z0-9]*_[A-Z0-9_]*\s+/y;
const CPP_LEADING_ATTR_FOLLOW_RE = new RegExp(`(?=${cppLeadingAttrFollow(1)})`, 'y');
export function blankCppLeadingAttributeMacros(source: string): string {
  if (!/(?:^|\]\])[ \t]*[A-Z][A-Z0-9]*_[A-Z0-9_]*\s/m.test(source)) return source;
  const code = maskCppCode(source);
  const spans: Array<[number, number]> = [];
  const re = new RegExp(CPP_LEADING_ATTR_START_RE.source, 'gm');
  const item = new RegExp(CPP_LEADING_ATTR_ITEM_RE.source, 'y');
  const follow = new RegExp(CPP_LEADING_ATTR_FOLLOW_RE.source, 'y');
  const farthest = new Map<number, number>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const start = m.index + (m[1] as string).length;
    const end = cppLeadingRunEnd(code, start, item, follow, farthest);
    if (end < 0) {
      re.lastIndex = m.index + 1;
      continue;
    }
    pushCppRunTokens(spans, code.slice(start, end), start);
    re.lastIndex = end;
  }
  return blankCppSpans(source, spans, code);
}

/**
 * Where CPP_LEADING_ATTR_RE's run that starts with the macro at `start` ends,
 * or -1 for no match. The run is greedy, and when the lookahead fails after
 * it the engine gives back macros from the end one at a time (a shorter
 * macro or fewer of its spaces leaves a name unit or a space where the
 * lookahead needs neither), so the match ends after the macro farthest along
 * the run after which the lookahead holds. Each macro depends only on where
 * it starts, so the run from a later macro of an earlier run is the rest of
 * it: `farthest` keeps, for the start of every macro read, the farthest place
 * at or after it in its run where the lookahead holds (-1 for none), and a
 * run that reaches one stops there. Without it, a file of macros alone on
 * their lines read every line after each line (the square of the file), and
 * tried the lookahead at each.
 */
function cppLeadingRunEnd(code: string, start: number, item: RegExp, follow: RegExp, farthest: Map<number, number>): number {
  const holds = (at: number): boolean => {
    follow.lastIndex = at;
    return follow.test(code);
  };
  item.lastIndex = start;
  if (!item.test(code)) return -1;
  const read: number[] = [];
  let at = item.lastIndex;
  let found = farthest.get(at);
  while (found === undefined) {
    item.lastIndex = at;
    if (!item.test(code)) {
      // The run's end, after its last macro.
      found = holds(at) ? at : -1;
      break;
    }
    read.push(at);
    at = item.lastIndex;
    found = farthest.get(at);
  }
  for (let k = read.length - 1; k >= 0; k--) {
    const s = read[k] as number;
    if (found < 0 && holds(s)) found = s;
    farthest.set(s, found);
  }
  return found;
}

/**
 * Blank a known inline-specifier macro sitting in front of a function's return
 * type (`FORCEINLINE FString GetName(…)`), before parsing. Not knowing the
 * macro, tree-sitter can't reconcile `MACRO <return-type> <name>(` — an extra
 * type-like token before the name — and drops into error recovery: the macro
 * becomes the return type and, for a non-primitive return, the return type gets
 * glued onto the name (`GetName` → `"FString GetName"`), so the function can't
 * be found by name and its callers don't link. This is pervasive in Unreal
 * Engine (`FORCEINLINE <ret> <name>(…)`) and in vendored third-party libraries
 * that define their own inline macro (pugixml's `PUGI__FN`, Godot's
 * `_FORCE_INLINE_`, Boost's `BOOST_FORCEINLINE`, …). Replacing the macro with
 * equal-length spaces preserves every byte offset (so line/column stay exact)
 * and the declaration then parses as an ordinary function — recovering the real
 * name AND the return type — mirroring how `blankCppExportMacros` recovers
 * macro-annotated classes (#946/#1061).
 *
 * Matched tightly so it can't touch an ordinary identifier: only the exact,
 * curated inline-specifier tokens below (never an arbitrary all-caps token, so a
 * real return type like `HRESULT DoIt()` is untouched), and only in specifier
 * position — immediately followed by whitespace and the identifier that starts
 * the return type or name. That lookahead leaves value/expression uses
 * (`x = FORCEINLINE ? …`), string literals, and longer words
 * (`FORCEINLINE_SOMETHINGELSE`, word-boundary) alone. To cover a new codebase's
 * inline macro, add its exact token to the list.
 */
const CPP_INLINE_MACROS = [
  // Unreal Engine
  'FORCEINLINE_DEBUGGABLE', 'FORCENOINLINE', 'FORCEINLINE',
  // pugixml (ubiquitous vendored XML parser): `#define PUGI__FN inline` before
  // the return type, plus `PUGIXML_FUNCTION` (linkage macro) between the return
  // type and the name — the blank mechanism handles both positions.
  'PUGI__FN_NO_INLINE', 'PUGI__FN', 'PUGIXML_FUNCTION',
  // Godot
  '_ALWAYS_INLINE_', '_FORCE_INLINE_',
  // Boost
  'BOOST_FORCEINLINE', 'BOOST_NOINLINE',
  // Qt (per-method markers + inline)
  'Q_INVOKABLE', 'Q_SCRIPTABLE', 'Q_ALWAYS_INLINE', 'Q_SLOT', 'Q_SIGNAL',
  // Folly / Abseil / LLVM / V8 / Eigen / rapidjson
  'FOLLY_ALWAYS_INLINE', 'FOLLY_NOINLINE',
  'ABSL_ATTRIBUTE_ALWAYS_INLINE', 'ABSL_ATTRIBUTE_NOINLINE',
  'LLVM_ATTRIBUTE_ALWAYS_INLINE', 'LLVM_ATTRIBUTE_NOINLINE',
  'V8_INLINE', 'V8_NOINLINE',
  'EIGEN_STRONG_INLINE', 'EIGEN_ALWAYS_INLINE', 'EIGEN_DEVICE_FUNC',
  'RAPIDJSON_FORCEINLINE',
  // Mozilla / SpiderMonkey
  'MOZ_ALWAYS_INLINE', 'MOZ_NEVER_INLINE',
  // Protocol Buffers
  'PROTOBUF_ALWAYS_INLINE', 'PROTOBUF_NOINLINE',
  // {fmt} / spdlog
  'FMT_CONSTEXPR20', 'FMT_CONSTEXPR', 'FMT_INLINE',
  // Hedley + nlohmann/json (bundles Hedley)
  'JSON_HEDLEY_ALWAYS_INLINE', 'JSON_HEDLEY_NEVER_INLINE',
  'HEDLEY_ALWAYS_INLINE', 'HEDLEY_NEVER_INLINE',
  // GLM (graphics math — pervasive in games/rendering)
  'GLM_FUNC_QUALIFIER', 'GLM_FUNC_DECL', 'GLM_CONSTEXPR', 'GLM_INLINE',
  // Bullet Physics / Skia / OpenCV / EASTL / Cocos2d-x / Chromium-WebKit
  'SIMD_FORCE_INLINE',
  'SK_ALWAYS_INLINE',
  'CV_ALWAYS_INLINE', 'CV_INLINE',
  'EA_FORCE_INLINE', 'EA_NOINLINE',
  'CC_INLINE',
  'NEVER_INLINE',
  // C libraries: GLib, SQLite (internal linkage)
  'G_INLINE_FUNC', 'SQLITE_PRIVATE', 'SQLITE_API',
  // Windows calling conventions (linkage position — recover the return type; the
  // name is salvaged regardless). Only the unambiguous, non-word-like ones.
  'STDMETHODCALLTYPE', 'WINAPIV', 'WINAPI', 'APIENTRY',
  // Common cross-ecosystem inline/attribute hints
  'ALWAYS_INLINE', 'FORCE_INLINE', 'NOINLINE',
] as const;
// One alternation, longest token first so a longer macro wins over a prefix.
const CPP_INLINE_MACRO_RE = new RegExp(
  `\\b(${[...CPP_INLINE_MACROS].sort((a, b) => b.length - a.length).join('|')})\\b(?=\\s+[A-Za-z_])`,
  'g'
);
export function blankCppInlineMacros(source: string): string {
  if (!CPP_INLINE_MACROS.some((m) => source.indexOf(m) !== -1)) return source;
  return source.replace(CPP_INLINE_MACRO_RE, (m) => ' '.repeat(m.length));
}

// Bare C/C++ type/qualifier tokens that must never be taken as a recovered
// function name (guards `recoverMangledCppName` against the `Ret (name)` idiom,
// where the token before the params is the return type, not the name).
const CPP_PRIMITIVE_NAMES = new Set([
  'bool', 'void', 'int', 'char', 'short', 'long', 'float', 'double', 'unsigned',
  'signed', 'wchar_t', 'char8_t', 'char16_t', 'char32_t', 'char_t', 'size_t',
  'auto', 'const', 'struct', 'class', 'enum', 'union', 'typename',
]);

/**
 * Universal fallback (any macro, no list) for a C/C++ function name still mangled
 * because a macro we don't blank sat in front of the return type: `MACRO Ret
 * name(…)` / `Ret MACRO name(…)` misparse so the return type is glued onto the
 * name ("Ret name", "char_t* to_str(double v)"). Recover the real identifier —
 * the token immediately before the parameter list (or the last token). This runs
 * AFTER the curated pre-parse blank, so it only ever sees the residual tail that
 * blanking didn't already fix cleanly (which also recovers the return type).
 *
 * Safe by construction: only touches an ALREADY-mangled name — one with an
 * internal space that isn't a legit `operator …`/destructor — so a well-formed
 * name is returned unchanged. Guarded against the two ways it could mis-pick:
 * the `Ret (name)` parenthesized-name idiom (left as-is, ambiguous), and a token
 * that is a bare primitive/keyword rather than a real identifier.
 */
export function recoverMangledCppName(name: string): string {
  if (!/\s/.test(name) || name.startsWith('operator') || name.startsWith('~')) return name;
  if (/^\S+\s+\([A-Za-z_]\w*\)/.test(name)) return name; // `Ret (name)` idiom — leave alone
  const beforeParams = name.includes('(') ? name.slice(0, name.indexOf('(')) : name;
  const tokens = beforeParams.trim().split(/\s+/);
  const candidate = tokens[tokens.length - 1];
  if (!candidate || !/^[A-Za-z_]\w*$/.test(candidate) || CPP_PRIMITIVE_NAMES.has(candidate)) return name;
  return candidate;
}

// restoreDirectiveLines pairs lines by index, so preserve line endings as well as length.
function blankKeepingLineEndings(match: string): string {
  return match.includes('\n') || match.includes('\r') ? match.replace(/[^\r\n]/g, ' ') : ' '.repeat(match.length);
}

/**
 * Blank Metal Shading Language `[[attribute]]` annotations before parsing.
 * MSL (≈ C++14) puts attributes AFTER the declarator — `float4 position
 * [[position]];`, `constant Uniforms &u [[buffer(0)]]` — a position
 * tree-sitter-cpp can't reconcile: a struct field with a trailing attribute
 * misparses into a shape that emits a spurious `extends` reference from the
 * struct to the field's *type* (`VertexIn extends float3`), which becomes a
 * wrong inheritance edge whenever the repo defines that type itself (simd
 * typedefs in a shared ShaderTypes.h are common). Replacing the attribute with
 * equal-length spaces preserves every byte offset and lets fields and
 * parameters parse as ordinary declarations, mirroring the macro blanks above.
 *
 * Matched tightly to the attribute shape — `[[ident]]`, `[[ident(args)]]`, and
 * comma-separated lists (`[[buffer(0), raster_order_group(0)]]`) — so a
 * subscripted lambda call (`arr[[]{ … }()]`, the only other way `[[` appears in
 * C++-family source) can never match: after `[[` a lambda continues with `]`,
 * never an identifier followed by `]]`. Applied ONLY to `.metal` files — in
 * regular C++ the pre-declarator attribute position (`[[nodiscard]] int f()`)
 * is legal syntax the grammar parses natively, and blanking it would be pure
 * blast radius. (#1121)
 */
const METAL_ATTRIBUTE_RE =
  /\[\[\s*[A-Za-z_]\w*(?:\s*\([^()\n]*\))?(?:\s*,\s*[A-Za-z_]\w*(?:\s*\([^()\n]*\))?)*\s*\]\]/g;
export function blankMetalAttributes(source: string): string {
  if (source.indexOf('[[') === -1) return source;
  return source.replace(METAL_ATTRIBUTE_RE, blankKeepingLineEndings);
}

/**
 * Hide C++ raw literals from the offset-preserving preParse scans (#1505).
 * Neither macro-shaped text in a raw body nor its `)delim"` closer is code.
 * Mask the whole literal with non-whitespace, non-paren tokens, keeping line
 * endings, so even line-based scanners treat a multiline raw argument as opaque.
 * Restore untouched bytes afterward; a real enclosing annotation can still be
 * removed in full. The pipeline masks once, and individual paren blankers also
 * use this helper so they are safe when called directly.
 */
export function maskCppRawStrings(source: string): { source: string; restore: (blanked: string) => string } {
  const unchanged = { source, restore: (blanked: string): string => blanked };
  if (source.indexOf('R"') === -1) return unchanged;
  // Skip comments and ordinary literals before looking for a raw opener. The
  // char-literal boundary leaves numeric digit separators (1'000) alone.
  const next = cppTokenScanner(source, true);
  let cursor = 0;
  const spans: Array<{ start: number; end: number }> = [];
  const parts: string[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = next(cursor)) !== null) {
    cursor = m.index + m[0].length;
    if (m[1] === undefined) continue;
    const closer = `)${m[1]}"`;
    const close = source.indexOf(closer, cursor);
    // An unterminated raw literal owns the rest of the file too.
    const end = close < 0 ? source.length : close + closer.length;
    spans.push({ start: m.index, end });
    parts.push(source.slice(last, m.index), source.slice(m.index, end).replace(/[^\r\n]/g, '\0'));
    last = cursor = end;
  }
  if (spans.length === 0) return unchanged;
  parts.push(source.slice(last));
  const masked = parts.join('');
  return {
    source: masked,
    restore(blanked): string {
      // A length-changing rewrite cannot be restored at the original offsets.
      if (blanked === masked || blanked.length !== source.length) return source;
      const chars = blanked.split('');
      for (const { start, end } of spans) {
        for (let i = start; i < end; i++) {
          if (chars[i] === '\0') chars[i] = source[i] as string;
        }
      }
      return chars.join('');
    },
  };
}

/**
 * A call scanner starts just after its own opener, even inside a quote that
 * an earlier candidate would skip. After a file's worth of direct scans,
 * compute each suffix's first closing parenthesis at depth one. A nested
 * opener jumps past its own close, and a quote jumps past its matching quote.
 * Zero marks a suffix that never closes.
 */
function macroCallEnds(source: string, skipQuotes: boolean): (open: number) => number {
  let remaining = source.length;
  let ends: Uint32Array | undefined;
  return (open) => {
    if (!ends && remaining <= 0) {
      ends = new Uint32Array(source.length + 1);
      let doubleEnd = 0;
      let singleEnd = 0;
      let doubleEndAfterEscape = 0;
      let singleEndAfterEscape = 0;
      for (let i = source.length - 1; i > open; i--) {
        const previousDoubleEnd = doubleEnd;
        const previousSingleEnd = singleEnd;
        let end = ends[i + 1]!;
        const c = source[i];
        if (c === '(') end = ends[end]!;
        else if (c === ')') end = i + 1;
        else if (skipQuotes) {
          if (c === '"') {
            end = ends[doubleEnd]!;
            doubleEnd = i + 1;
          } else if (c === "'") {
            end = ends[singleEnd]!;
            singleEnd = i + 1;
          } else if (c === '\\') {
            doubleEnd = doubleEndAfterEscape;
            singleEnd = singleEndAfterEscape;
          }
        }
        ends[i] = end;
        doubleEndAfterEscape = previousDoubleEnd;
        singleEndAfterEscape = previousSingleEnd;
      }
    }
    if (ends) return ends[open + 1]!;

    let depth = 1;
    let i = open + 1;
    for (; i < source.length; i++) {
      const c = source[i];
      if (skipQuotes && (c === '"' || c === "'")) {
        i++;
        while (i < source.length && source[i] !== c) {
          if (source[i] === '\\') i++;
          i++;
        }
      } else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) break;
    }
    remaining -= i - open;
    return i < source.length ? i + 1 : 0;
  };
}

/**
 * Blank annotation-style macro invocations that decorate a declaration but carry
 * NO terminating semicolon — the pervasive Unreal-Engine reflection markup
 * (`UPROPERTY(...)`, `UFUNCTION(...)`, `UCLASS(...)`, `GENERATED_BODY()`,
 * `UE_DEPRECATED_FORGAME(...)`, `DECLARE_DELEGATE_*(...)`, …) that sits on its
 * own line right before a member/type. tree-sitter's C++ grammar doesn't know
 * these are macros, so each one drops into error recovery; in a big reflected
 * class (`CharacterMovementComponent.h` has ~240 of them) the errors accumulate
 * until the enclosing `class_specifier` can't close and collapses into an ERROR
 * node — the whole class definition, its members, and its `extends` edges vanish
 * from the graph. Neither `blankCppExportMacros` (class-header export macros) nor
 * `blankCppInlineMacros` (return-type inline specifiers) touches these in-body
 * markup macros. Replacing each with equal-length spaces preserves every byte
 * offset (so line/column stay exact) and the class then parses normally.
 *
 * Deliberately name-list-FREE — UE alone has hundreds of such macros and projects
 * add their own — so it keys on structure, not a curated list, matched tightly to
 * avoid touching legitimate C++:
 *  - the macro must be the FIRST non-whitespace token on its line (`^[ \t]*`),
 *    which is where declaration markup lives — so a macro used inside an
 *    expression or condition (`if (CHECK(x))`, `x = MACRO(a) + b`) is never
 *    matched (it isn't line-leading);
 *  - the name must be ALL-CAPS (`[A-Z][A-Z0-9_]{2,}`), since ordinary
 *    function/type names called at line start are lower/mixed case;
 *  - the char after the balanced `(...)` must START A DECLARATION — a letter,
 *    `_`, `~` (destructor), or `#` (a following directive). Declaration markup is
 *    always followed by the thing it decorates (`UPROPERTY(...)\n float X;`,
 *    `UE_DEPRECATED(...) UPROPERTY(...)`), whereas a statement call is followed by
 *    `;` (`FOO(x);`), an init-list item by `,`/`{`, and an expression fragment by
 *    an operator (`MAKE(a) + 1`) — all rejected. String/char literals inside the
 *    args are skipped so an embedded `)` can't mis-close the balance.
 *
 * C runs it too (redis's `REDIS_NO_SANITIZE("bounds")` above a definition),
 * with `keepCReturnTypes`: there a macro that wraps the return type of the
 * function declared after it is no markup, it IS the type — cJSON's
 * `CJSON_PUBLIC(char *) cJSON_Print(const cJSON *item)`, libgit2's
 * `GIT_EXTERN(int) git_blob_dup(…);` — and tree-sitter-c reads it as one (a
 * `macro_type_specifier`). Blanked with its argument, it left `cJSON_Print(…)`
 * and a block, which parse as a call: the function had no node (#2470). See
 * isCReturnTypeMacro for how such a macro is told from markup.
 *
 * A blanked macro inside a block comment is harmless (comments don't parse),
 * and the rare line-leading no-semicolon ALL-CAPS call that isn't markup only
 * loses that one annotation, never a whole class.
 */
export function blankCppAnnotationMacroCalls(source: string, options: { keepCReturnTypes?: boolean } = {}): string {
  if (!/^[ \t]*[A-Z][A-Z0-9_]{2,}\s*\(/m.test(source)) return source;
  const rawStrings = maskCppRawStrings(source);
  source = rawStrings.source;
  const callEnd = macroCallEnds(source, true);
  let chars: string[] | null = null;
  const re = /^([ \t]*)([A-Z][A-Z0-9_]{2,})(\s*)\(/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const macroStart = m.index + (m[1] ?? '').length; // skip leading indent
    const open = m.index + m[0].length - 1; // index of the opening '('
    const end = callEnd(open);
    if (end === 0) continue;
    let j = end;
    while (j < source.length && /\s/.test(source[j] as string)) j++;
    const after = source[j];
    // Only markup is followed by the declaration it decorates; a statement call
    // (`;`), init-list item (`,`/`{`), or expression fragment (operator) is not.
    if (!after || !/[A-Za-z_~#]/.test(after)) continue;
    if (options.keepCReturnTypes && macroStart === m.index && isCReturnTypeMacro(source, m.index, open, end, j)) continue;
    chars ??= source.split('');
    for (let k = macroStart; k < end; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
    }
    re.lastIndex = end;
  }
  return rawStrings.restore(chars ? chars.join('') : source);
}

/** A macro argument that reads as a C type: `char *`, `const cJSON *`, `unsigned long`, `git_repository *`. */
const C_RETURN_TYPE_ARG_RE = /^\s*[A-Za-z_][\w\s*]*$/;
/** A function declarator's name and the `(` of its parameter list. */
const C_DECLARATOR_HEAD_RE = /[A-Za-z_]\w*\s*\(/y;
/**
 * What may end a function declarator: attributes (`__attribute__((format(printf, 1, 2)))`,
 * an ALL-CAPS attribute macro, with or without arguments), then the body's `{` or a prototype's `;`.
 */
const C_DECLARATOR_TAIL_RE = /\s*(?:(?:__attribute__\s*\(\((?:[^()]|\([^()]*\))*\)\)|[A-Z][A-Z0-9_]*(?![\w$])(?:\s*\((?:[^()]|\([^()]*\))*\))?)\s*)*[{;]/y;

/**
 * Whether the column-0 macro call `MACRO(…)` starting at `lineStart` (its
 * argument list from `open` to `end`, the next code at `next`) is the return
 * type of the function declared right after it, not markup:
 *  - its one argument reads as a type, so `ATTR_FORMAT(1, 2)` and
 *    `REDIS_NO_SANITIZE("bounds")` are markup;
 *  - only the function's declarator follows: a name, its parameter list,
 *    attributes, then `{` or `;`. Markup is followed by a declaration with a
 *    type of its own (`ATTR(x) void f(void);`);
 *  - the line above leaves no declaration open. jemalloc writes the type
 *    there: `size_t JEMALLOC_NOTHROW\nJEMALLOC_ATTR(pure)\nje_sallocx(…) {`,
 *    and that macro is the attribute it looks like.
 * Column 0 is where a file-scope declaration starts; an indented statement
 * prefix in a body (`FOREACH(n) visit(n);`) is no return type.
 */
function isCReturnTypeMacro(source: string, lineStart: number, open: number, end: number, next: number): boolean {
  if (!C_RETURN_TYPE_ARG_RE.test(source.slice(open + 1, end - 1))) return false;
  C_DECLARATOR_HEAD_RE.lastIndex = next;
  const head = C_DECLARATOR_HEAD_RE.exec(source);
  if (!head) return false;
  let close = -1;
  let depth = 0;
  for (let i = next + head[0].length - 1; i < source.length && close < 0; i++) {
    const c = source[i];
    if (c === '(') depth++;
    else if (c === ')') { if (--depth === 0) close = i; }
    else if (c === ';' || c === '{' || c === '}') return false;
  }
  if (close < 0) return false;
  C_DECLARATOR_TAIL_RE.lastIndex = close + 1;
  return C_DECLARATOR_TAIL_RE.test(source) && !opensCDeclaration(source, lineStart);
}

/**
 * A line's `//` comment, to the end of the line, for a line cut from the
 * source at its `\n`. In a CRLF file such a line still ends in `\r`, which `.`
 * does not match: with `$` right after the `.*` no comment matched there, and
 * it was read as code.
 */
const LINE_COMMENT_RE = /\/\/.*\r?$/;

/**
 * Whether the line right above `lineStart` leaves a declaration open: its
 * code ends in a type's last token (`unsigned long`, `char *`, `size_t
 * JEMALLOC_NOTHROW`). A blank line, a directive, or a comment closes none.
 */
function opensCDeclaration(source: string, lineStart: number): boolean {
  if (lineStart === 0) return false;
  const from = source.lastIndexOf('\n', lineStart - 2) + 1;
  const line = source.slice(from, lineStart - 1).replace(LINE_COMMENT_RE, '').trim();
  return line !== '' && !line.startsWith('#') && /[\w*]$/.test(line);
}

/**
 * Blank a macro that is the ONLY token on its line — no parens, no semicolon:
 * namespace-management macros (`FMT_BEGIN_NAMESPACE`, `FMT_END_EXPORT`,
 * `JEMALLOC_DIAGNOSTIC_DISABLE_SPURIOUS`), Qt's `Q_OBJECT`, and friends. A
 * bare identifier is not a statement or declaration in C or C++, so
 * tree-sitter drops into error recovery at every one — and since the kernel
 * path defers ANY erroring file to wasm, this single idiom deferred 13/73 fmt
 * files and a comparable share of jemalloc, forfeiting the native-parse win
 * on exactly the header-heavy trees it targets (the wasm path also mis-nests
 * scopes around them today). Replacing the token with equal-length spaces
 * preserves every byte offset and the surrounding declarations parse clean.
 *
 * Matched tightly so a real identifier can never be touched — ALL of:
 *  - the line consists of ONE ALL-CAPS token (≥4 chars, with `_`), optionally
 *    followed by a same-line comment — a lone lowercase identifier or any
 *    second token disqualifies;
 *  - the PREVIOUS non-blank line does not end in a continuation character
 *    (`=`, an operator, `,`, `(`, `?`, `:`, or a `\` macro-definition
 *    continuation) — so an ALL-CAPS operand split onto its own line inside a
 *    multi-line expression (`int x =\n  SOME_CONST\n  | OTHER;`) is left
 *    alone. A preprocessor directive ends at its own line, even one that
 *    ends in `>`: GLib's `G_BEGIN_DECLS` below `#include <glib.h>`, and
 *    Objective-C's `NS_ASSUME_NONNULL_BEGIN` below `#import
 *    <Foundation/Foundation.h>`, are blanked; and
 *  - the NEXT line of code starts like a declaration/scope token
 *    (letter, `_`, `#`, `{`, `}`, or `~`) or the file ends — an operator,
 *    string literal, or `;` continuation rejects the match. Comments in
 *    between are skipped: {fmt}'s `FMT_BEGIN_EXPORT` sits above `// A
 *    generic formatting context …` and then the class it opens.
 * Shared by C and C++ (the idiom is identical in both), and by Objective-C
 * through OBJC_LONE_MACROS.
 */
const LONE_MACRO_LINE_RE = /^[ \t]*([A-Z][A-Z0-9_]{3,})[ \t]*(?:\/\/[^\n\r]*|\/\*[^\n\r]*\*\/[ \t]*)?\r?$/;
const LONE_MACRO_CONTINUATION_END_RE = /[=+\-*/%&|^<>?:,(\\]$/;

/** How a language's code reads around a macro alone on its line. */
interface LoneMacroRules {
  /** What the code after the macro may start with. */
  nextCode: RegExp;
  /** Whether a macro that is a body's only statement, between `{` and `}`, stays. */
  keepsSoleStatement: boolean;
}

const C_LONE_MACROS: LoneMacroRules = { nextCode: /[A-Za-z_#{}~]/, keepsSoleStatement: false };

/**
 * Objective-C's: the code after the macro may be a directive, like the
 * `@interface` below `NS_ASSUME_NONNULL_BEGIN` or the `@end` below
 * `OF_SINGLETON_METHODS`.
 *
 * A macro that is a method's whole body, like ObjFW's `{
 * OF_UNRECOGNIZED_SELECTOR }`, stays: the parser's error there stays inside
 * that body, but blanking it changed how the parser recovered from an
 * earlier misread, and OFMutableString.m lost 11 calls in the methods below.
 */
export const OBJC_LONE_MACROS: LoneMacroRules = { nextCode: /[A-Za-z_#{}~@]/, keepsSoleStatement: true };

export function blankLoneMacroLines(source: string, rules: LoneMacroRules = C_LONE_MACROS): string {
  if (!/^[ \t]*[A-Z][A-Z0-9_]{3,}[ \t]*\r?$/m.test(source)) return source;
  const lines = source.split('\n');
  const content = (l: string): string => l.replace(/\r$/, '').trim();
  let changed = false;
  // The nearest line above whose content is not blank, as the lines are now
  // (a macro blanked above is blank): kept as the loop goes rather than
  // looked for, which walked back over every macro blanked before it. And
  // what the code of that line ends in, read once for it.
  let prev = -1;
  let codeOf = -1;
  let prevCode = '';
  const firstCode = new Map<number, string | null>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (i > 0 && content(lines[i - 1] as string) !== '') prev = i - 1;
    const m = LONE_MACRO_LINE_RE.exec(line);
    if (!m) continue;
    // Underscore requirement rides the macro convention (FMT_BEGIN_NAMESPACE,
    // Q_OBJECT); a solid all-caps word (`NDEBUG`-style) alone is too risky.
    if (!(m[1] as string).includes('_')) continue;
    // Judged on the line's code: a comment — `/// @sa https://…/meta/`, a
    // block comment's `*/` — ends in whatever it likes but continues nothing,
    // while `CURLE_TOO_LARGE, /* 100 */` continues with its comma. A template
    // head (`template<typename T, typename... Args>`) before a declaration
    // continues nothing either.
    if (codeOf !== prev) {
      const prevText = prev >= 0 ? content(lines[prev] as string) : '';
      prevCode = /^(?:\/\/|\/\*|\*)/.test(prevText) ? '' : withoutLineComments(prevText).trim();
      codeOf = prev;
    }
    const directiveEnds = prevCode.startsWith('#') && !prevCode.endsWith('\\');
    if (prevCode !== '' && !directiveEnds && !/^template\s*</.test(prevCode) && LONE_MACRO_CONTINUATION_END_RE.test(prevCode)) continue;
    const first = firstCodeCharAfter(lines, i + 1, firstCode);
    if (first !== undefined && !rules.nextCode.test(first)) continue;
    if (rules.keepsSoleStatement && prevCode.endsWith('{') && first === '}') continue;
    const start = line.indexOf(m[1] as string);
    lines[i] =
      line.slice(0, start) + ' '.repeat((m[1] as string).length) + line.slice(start + (m[1] as string).length);
    changed = true;
  }
  return changed ? lines.join('\n') : source;
}

/** The first character of code at or after line `from`, past blank lines and
 * comments; undefined at the end of the file. A line read with or without a
 * block comment open at its start always gives the same answer, so `known`
 * keeps it by the line and that state, and a search that reaches a line read
 * before stops there: lines of lone macros, each followed by a line that opens
 * a comment closed only far below, read to that close from every macro. */
function firstCodeCharAfter(lines: readonly string[], from: number, known: Map<number, string | null>): string | undefined {
  let inBlock = false;
  const read: number[] = [];
  let found: string | null = null;
  for (let k = from; k < lines.length; k++) {
    const key = 2 * k + (inBlock ? 1 : 0);
    const answer = known.get(key);
    if (answer !== undefined) {
      found = answer;
      break;
    }
    read.push(key);
    let text = (lines[k] as string).trim();
    for (;;) {
      if (inBlock) {
        const end = text.indexOf('*/');
        if (end < 0) { text = ''; break; }
        text = text.slice(end + 2).trim();
        inBlock = false;
      }
      if (text.startsWith('//')) text = '';
      else if (text.startsWith('/*')) { inBlock = true; text = text.slice(2); continue; }
      break;
    }
    if (text !== '') {
      found = text[0] as string;
      break;
    }
  }
  for (const key of read) known.set(key, found);
  return found ?? undefined;
}

/**
 * `text.replace(/\/\*.*?\*\/|\/\/.*$/g, '')`, read once from the left: a
 * comment's opening goes with the first close after it when no line
 * terminator stands between (`.` reads none), and a `//` with the rest when
 * no line terminator follows it (`$` is the text's end). Where the next close
 * and the next line terminator stand is kept and looked for again only once
 * passed: the pattern read the text to its end for every opening with no
 * close after it, and for every `//` before a lone `\r`.
 */
function withoutLineComments(text: string): string {
  let close = -2;
  let terminator = -2;
  const closeFrom = (x: number): number => {
    if (close === -2 || (close !== -1 && close < x)) close = text.indexOf('*/', x);
    return close;
  };
  const terminatorFrom = (x: number): number => {
    if (terminator === -2 || (terminator !== -1 && terminator < x)) {
      const re = /[\n\r\u2028\u2029]/g;
      re.lastIndex = x;
      terminator = re.exec(text)?.index ?? -1;
    }
    return terminator;
  };
  let out = '';
  let kept = 0;
  for (let p = 0; p + 1 < text.length; ) {
    if (text[p] === '/' && text[p + 1] === '*') {
      const c = closeFrom(p + 2);
      const t = terminatorFrom(p + 2);
      if (c >= 0 && (t < 0 || t > c)) {
        out += text.slice(kept, p);
        p = kept = c + 2;
        continue;
      }
    } else if (text[p] === '/' && text[p + 1] === '/' && terminatorFrom(p + 2) < 0) {
      out += text.slice(kept, p);
      kept = text.length;
      break;
    }
    p++;
  }
  return out + text.slice(kept);
}

/**
 * Blank an export/visibility macro sitting in front of a *member* or *method*
 * declaration inside a class/namespace (`ENGINE_API virtual void Tick(…)`,
 * `static ENGINE_API void AddReferencedObjects(…)`, `UE_API FVector GetVel()
 * const`), before parsing. `blankCppExportMacros` only recovers the macro in a
 * `class MACRO Name` *header*; the very same macro also prefixes almost every
 * exported member of a big Unreal-Engine class, and tree-sitter — not knowing
 * it's a macro — reads `MACRO <return-type> <name>(` as an extra type token and
 * drops each such declaration into error recovery. In a heavily-exported header
 * (`Actor.h`, `World.h`, …) hundreds of these accumulate: the return types pile
 * up as orphan ERROR tokens and, combined with other markup, can still tip the
 * enclosing class into collapse. Replacing the macro with equal-length spaces
 * preserves every byte offset (line/column stay exact) and each member parses
 * as an ordinary declaration.
 *
 * Matched tightly so it can't touch the same token used as a value
 * (`int x = SOME_API;`, `if (mode == FOO_API)`): the token must be ALL-CAPS AND
 * end in the conventional visibility-macro suffix `_API` / `_EXPORT` / `_ABI`
 * (Unreal `*_API`, Qt/Boost `*_EXPORT`, LLVM `*_ABI`) — ordinary identifiers
 * effectively never carry these suffixes — and must be immediately followed by
 * whitespace then a declaration token (`\s+[A-Za-z_]`: a type, `virtual`,
 * `static`, or the name). A value use is instead followed by `;`, `)`, `,`,
 * `=`, `::`, or an operator, all of which fail the look-ahead. C++-only (wired
 * into cppExtractor).
 */
const CPP_API_PREFIX_RE = /\b[A-Z][A-Z0-9_]*(?:_API|_EXPORT|_ABI)\b(?=\s+[A-Za-z_])/g;
export function blankCppApiPrefixMacros(source: string): string {
  if (!/_(?:API|EXPORT|ABI)\b/.test(source)) return source;
  return source.replace(CPP_API_PREFIX_RE, (m) => ' '.repeat(m.length));
}

/**
 * Blank an Unreal-Engine annotation macro that appears MID-LINE (not
 * line-leading, so `blankCppAnnotationMacroCalls` never sees it) inside a
 * declaration: an enum value's `UMETA(DisplayName="…")`, a parameter's
 * `UPARAM(ref)`, or a deprecation tag wedged into a `using`/member declaration
 * (`using FOnNetTick UE_DEPRECATED(5.5, "…") = TMulticastDelegate<void(float)>;`
 * in `World.h`, which otherwise collapses `UWorld`). tree-sitter can't reconcile
 * these embedded macro calls and drops into error recovery, and a mid-line one
 * inside a big enum or a class-scope `using` can cascade into the whole enum /
 * class being lost. Replacing the entire `MACRO(...)` (balanced parens, string
 * literals skipped so an embedded `)` can't mis-close) with equal-length spaces
 * preserves every byte offset and the declaration parses normally.
 *
 * Keyed on an explicit UE-only name list (`UMETA`, `UPARAM`, and the
 * `UE_DEPRECATED*` family) — these identifiers are exclusive to Unreal's
 * reflection layer and appear in no standard-C++ or other-library code, so
 * blanking them is zero-risk to non-UE sources. (The line-LEADING forms of
 * `UE_DEPRECATED(...)` are already handled by `blankCppAnnotationMacroCalls`;
 * this covers the mid-line forms it structurally can't.) C++-only.
 */
const CPP_INLINE_ANNOTATION_RE = /\b(?:UMETA|UPARAM|UE_DEPRECATED\w*)\s*\(/g;
export function blankCppInlineAnnotationMacros(source: string): string {
  if (!/\b(?:UMETA|UPARAM|UE_DEPRECATED)/.test(source)) return source;
  const rawStrings = maskCppRawStrings(source);
  source = rawStrings.source;
  const callEnd = macroCallEnds(source, true);
  let chars: string[] | null = null;
  const re = new RegExp(CPP_INLINE_ANNOTATION_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const end = callEnd(m.index + m[0].length - 1);
    if (end === 0) continue;
    chars ??= source.split('');
    for (let k = m.index; k < end; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
    }
    re.lastIndex = end;
  }
  return rawStrings.restore(chars ? chars.join('') : source);
}

/**
 * Blank CUDA-specific constructs before parsing `.cu`/`.cuh` files (parsed with
 * the C++ grammar). Three shapes tree-sitter-cpp can't reconcile, each replaced
 * with equal-length whitespace so every byte offset survives (#387):
 *
 * 1. Execution-space / storage specifiers: in `__global__ void step(…)` or
 *    `__shared__ float tile[256]` the specifier parses as the declaration's
 *    TYPE and shunts the real return/value type into an ERROR node — mangling
 *    signatures and, for `__shared__` arrays, the declared name itself. Blanked
 *    unconditionally (no following-token lookahead) so extended lambdas
 *    (`[=] __device__ (int i) { … }`) recover too. `__restrict__` is deliberately
 *    absent: the grammar already parses it natively as a type_qualifier.
 * 2. `__launch_bounds__(…)` between specifier and declarator — same misparse.
 *    The parenthesized form is blanked first; a bare leftover token is caught
 *    by the specifier list.
 * 3. Kernel-launch configs `step<<<grid, block, smem, stream>>>(args)`: the
 *    chevrons lex as shift operators around an empty-named template, so no
 *    call_expression exists and the host→kernel call edge — the main reason to
 *    index CUDA at all — is lost. Blanking the `<<<…>>>` span leaves
 *    `step                              (args)`, a plain call the grammar
 *    parses natively (templated launches `k<T, 256><<<…>>>(…)` included).
 *
 * The launch-config match is deliberately bounded — statement/brace characters
 * excluded, span capped, newlines preserved by the replacer — so a stray `<<<`
 * (a committed merge-conflict marker, a string literal) can never blank a run
 * of real code: an unmatched launch degrades to the status quo for that call
 * site (no call edge), never to corruption. Applied to `.cu`/`.cuh` files and —
 * because much real CUDA lives in extension-less headers (cutlass launches the
 * majority of its kernels from `.h`; flash-attention's launch templates are
 * `.h`; llm.c keeps device helpers in C-detected `.h`) — to any C/C++-family
 * file whose CONTENT carries a strong CUDA marker (`looksLikeCudaSource`).
 * Unlike Metal's `[[attribute]]` (legal C++ syntax elsewhere, hence Metal's
 * strict extension gate), no CUDA marker is valid C++ anywhere: `<<<` isn't
 * legal syntax and the dunder specifiers are implementation-reserved names no
 * real codebase defines — so a content-triggered blank on a non-CUDA file can
 * only ever whitespace tokens inside comments or strings, which parse the same.
 */
const CUDA_LAUNCH_BOUNDS_RE = /\b__launch_bounds__\s*\([^()\n]*\)/g;
const CUDA_SPECIFIER_RE =
  /\b__(?:global|device|host|constant|shared|managed|grid_constant|forceinline|noinline|launch_bounds)__\b/g;
// `;` stays excluded (launch configs are expressions; a stray `<<<` spanning
// real statements always crosses one) and the span is capped. Braces are
// allowed through the regex — `k<<<dim3{1,1,1}, dim3{256,1,1}>>>(…)` is a real
// launch shape — but the replacer only blanks a BALANCED match: a merge
// conflict's `<<<<<<< … >>>>>>>` region that dodges every `;` still opens
// braces it never closes, so it fails the balance check and stays untouched.
const CUDA_LAUNCH_CONFIG_RE = /<<<[^;]{0,400}?>>>/g;
export function blankCudaConstructs(source: string): string {
  let out = source;
  if (out.indexOf('__') !== -1) {
    out = out
      .replace(CUDA_LAUNCH_BOUNDS_RE, blankKeepingLineEndings)
      .replace(CUDA_SPECIFIER_RE, (m) => ' '.repeat(m.length));
  }
  if (out.indexOf('<<<') !== -1) {
    out = out.replace(CUDA_LAUNCH_CONFIG_RE, (m) => {
      let depth = 0;
      for (let i = 0; i < m.length; i++) {
        const ch = m.charCodeAt(i);
        if (ch === 0x7b /* { */) depth++;
        else if (ch === 0x7d /* } */ && --depth < 0) return m;
      }
      return depth === 0 ? blankKeepingLineEndings(m) : m;
    });
  }
  return out;
}

/** Strong content markers for CUDA source in files without a CUDA extension
 * (headers). The dunders are execution-space specifiers that only nvcc defines;
 * `cudaStream_t` is the runtime's stream handle, pervasive in launcher headers
 * that themselves declare no kernel. Deliberately excludes weak markers (`dim3`,
 * `<<<`) that could plausibly appear in non-CUDA text. */
function looksLikeCudaSource(source: string): boolean {
  return (
    source.indexOf('__global__') !== -1 ||
    source.indexOf('__device__') !== -1 ||
    source.indexOf('__constant__') !== -1 ||
    source.indexOf('cudaStream_t') !== -1
  );
}

/**
 * Restore preprocessor-directive lines to their original bytes after the
 * blanking passes ran. The token-level blanks match on shape, not context, so
 * a macro name that happens to sit inside a DIRECTIVE gets blanked too — and
 * blanking the name position of `#define FMT_API FMT_VISIBILITY("default")`
 * leaves a nameless `#  define        FMT_VISIBILITY(…)`, which is a parse
 * ERROR (fmt's base.h carries several). Inside a directive the blanks were
 * never useful anyway: tree-sitter stores `#define` bodies as raw
 * preproc_arg text it doesn't parse, so blanking there can only ever break
 * the directive itself. Copying the original directive lines back (including
 * `\`-continuation lines of multi-line defines) is offset-preserving by
 * construction and strictly reduces parse errors on both extraction arms.
 */
function restoreDirectiveLines(original: string, blanked: string): string {
  if (blanked === original || original.indexOf('#') === -1) return blanked;
  const o = original.split('\n');
  const b = blanked.split('\n');
  let changed = false;
  let continuation: boolean = false;
  for (let i = 0; i < o.length && i < b.length; i++) {
    const line = o[i] as string;
    const isDirective: boolean = continuation || /^[ \t]*#/.test(line);
    if (isDirective && b[i] !== line) {
      b[i] = line;
      changed = true;
    }
    continuation = isDirective && /\\\s*$/.test(line.replace(/\r$/, ''));
  }
  return changed ? b.join('\n') : blanked;
}

/** Recover MSVC's COM alias only at type-definition sites. Match on a lexical
 * mask so comments, literals and directives cannot supply declaration evidence;
 * replace just the keyword, preserving source offsets on both parser arms. */
function normalizeCppComInterfaces(source: string): string {
  if (!source.includes('interface')) return source;
  // Raw strings have already been masked by preParseCppSource.
  let code = maskCppCommentsAndLiterals(source);
  const hasAlias = /^[ \t]*#[ \t]*define[ \t]+interface[ \t]+struct\b/m.test(code);
  code = code.replace(/^[ \t]*#(?:\\\r?\n|[^\r\n])*/gm, (m) => m.replace(/[^\r\n]/g, '\0'));
  const declaration = /(^|[;{}])\s*\binterface\s+[A-Za-z_]\w*\s*(:[^;{}]+)?\{/gm;
  const offsets: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = declaration.exec(code)) !== null) {
    const bodyEnd = code.indexOf('}', declaration.lastIndex);
    const hasVirtual = /\bvirtual\b/.test(code.slice(declaration.lastIndex, bodyEnd < 0 ? code.length : bodyEnd));
    if (!hasAlias && !match[2] && !hasVirtual) continue;
    offsets.push(match.index + match[0].indexOf('interface'));
    declaration.lastIndex--; // allow the opening brace to start a nested declaration
  }
  for (const offset of offsets) {
    source = source.slice(0, offset) + 'struct   ' + source.slice(offset + 9);
  }
  return source;
}

/** C/C++ source pre-processing before tree-sitter: recover macro-annotated class
 * definitions, macro-prefixed function definitions, macro-prefixed members, and
 * macro-decorated members (Unreal-Engine reflection markup) — plus the non-C++
 * surface of the dialects parsed with the C++ grammar: `.metal` MSL attribute
 * annotations, and CUDA specifiers + launch syntax (by `.cu`/`.cuh` extension
 * or by content, for CUDA living in `.h`/`.hpp` headers). Offset-preserving;
 * directive lines are restored at the end (see restoreDirectiveLines). */
/**
 * An access specifier spelled as a macro — nlohmann/json's
 * `JSON_PRIVATE_UNLESS_TESTED:` (private, or public under test), Qt's
 * `Q_SIGNALS:` — is rewritten to the keyword it stands for, padded to the
 * same length. tree-sitter-cpp reads `NAME:` inside a class as an error, and
 * json.hpp's recovery lost members around each one.
 */
const ACCESS_MACRO_LINE = /^([ \t]*)([A-Z][A-Z0-9]*_[A-Z0-9_]*)([ \t]*):(?!:)(?=[ \t]*(?:\/\/[^\n]*)?\r?$)/gm;
export function rewriteCppAccessMacros(source: string): string {
  if (!/_[A-Z0-9_]*[ \t]*:(?!:)/.test(source)) return source;
  return source.replace(ACCESS_MACRO_LINE, (m, indent: string, name: string, gap: string) => {
    const keyword = /PRIVATE/.test(name) ? 'private' : /PROTECTED/.test(name) ? 'protected'
      : /PUBLIC|^Q_SIGNALS$|^Q_SLOTS$/.test(name) ? 'public' : null;
    if (!keyword || keyword.length > name.length + gap.length) return m;
    return `${indent}${keyword}${' '.repeat(name.length + gap.length - keyword.length)}:`;
  });
}

/**
 * A preprocessor conditional in the middle of a declaration or expression —
 * inside a constructor's member-initializer list (nlohmann/json's
 * `noexcept\n#ifdef JSON_NO_THREAD_LOCAL\n : m_okay(false)\n#else\n :
 * m_okay(…)\n#endif`), between a template head and its function
 * (`template <…>\n#if defined(JSON_HAS_CPP_14)\n constexpr\n#endif\n auto
 * get()`), inside an argument list — is an error to tree-sitter-cpp, and
 * json.hpp's recovery took the whole `basic_json` class with it. Where the
 * code before the `#if` has not ended a statement or declaration (`;`, `{`,
 * `}`, a label's `:`), its directives are blanked and so is every branch
 * after the first: one consistent configuration, every newline and offset
 * kept. A conditional between whole declarations is left alone.
 */
export function flattenMidStatementConditionals(source: string): string {
  if (!source.includes('#')) return source;
  const lines = source.split('\n');
  const directive = (i: number) => /^[ \t]*#[ \t]*(\w+)/.exec(lines[i] ?? '')?.[1] ?? null;
  const code = (i: number) => (lines[i] ?? '').replace(LINE_COMMENT_RE, '').replace(/\/\*.*?\*\//g, '').trim();
  let changed = false;
  const blank = (i: number) => {
    lines[i] = (lines[i] ?? '').replace(/[^\r]/g, ' ');
    changed = true;
  };
  let lastCode = '';          // the last non-directive code line, trimmed
  let inBlockComment = false;
  let region = 0;             // #if depth inside a flattened conditional (0 = none)
  let skipFrom = 0;           // the depth whose later branches are blanked (0 = none)
  let continued = false;      // inside a `\`-continued directive (a multi-line #define)
  for (let i = 0; i < lines.length; i++) {
    if (continued) {
      continued = /\\\s*$/.test(lines[i] ?? '');
      continue;
    }
    const d = directive(i);
    if (d !== null && !inBlockComment) {
      // A directive continued with `\` spans lines; its body is not code.
      if (/\\\s*$/.test(lines[i]!)) {
        continued = true;
        if (region === 0) continue;
      }
      const opens = /^if/.test(d);
      if (region === 0) {
        // Not after a statement macro written without its `;`
        // (`RAPIDJSON_DIAG_OFF(padded)`), either.
        const mid = opens && lastCode !== '' && !/[;{}]$|^[\w\s]*:$|\*\/$/.test(lastCode) &&
          !/^(?:public|private|protected)\s*:$/.test(lastCode) && !/^[A-Z][A-Z0-9_]*(?:\s*\(.*\))?$/.test(lastCode);
        if (!mid) continue;
        region = 1;
        blank(i);
        continue;
      }
      if (opens) region++;
      else if ((d === 'else' || d === 'elif') && skipFrom === 0) skipFrom = region;
      else if (d === 'endif') {
        if (skipFrom === region) skipFrom = 0;
        region--;
      }
      if (/^(?:if|ifdef|ifndef|else|elif|elifdef|elifndef|endif)$/.test(d)) blank(i);
      continue;
    }
    const text = lines[i] ?? '';
    if (region > 0 && skipFrom > 0) {
      if (text.trim() !== '') blank(i);
      continue;
    }
    // Track block comments so a `#` or `;` inside one is not read as code.
    const trimmed = code(i);
    if (inBlockComment) {
      if (text.includes('*/')) inBlockComment = false;
      continue;
    }
    if (/\/\*(?!.*\*\/)/.test(text.replace(LINE_COMMENT_RE, ''))) {
      inBlockComment = true;
      const before = trimmed.split('/*')[0]!.trim();
      if (before !== '') lastCode = before;
      continue;
    }
    if (trimmed !== '') lastCode = trimmed;
  }
  return changed ? lines.join('\n') : source;
}

// Foundation's enum macros and their CoreFoundation forms, with an optional
// `typedef` before them: `typedef NS_ENUM(NSInteger, SDImageCacheType)`.
const FOUNDATION_ENUM_MACRO_RE =
  /\b(?:(typedef)(\s+))?(NS_ENUM|NS_OPTIONS|NS_CLOSED_ENUM|NS_ERROR_ENUM|CF_ENUM|CF_OPTIONS|CF_CLOSED_ENUM)(\s*)\(([^(),]*),(\s*)([A-Za-z_]\w*)(\s*)\)/g;

/**
 * Rewrite a Foundation enum macro as the enum it declares, in place:
 * `typedef NS_ENUM(NSInteger, SDImageCacheType) {` becomes
 * `        enum               SDImageCacheType  {`. The parser reads the
 * macro as a broken typedef, so the enum and every value in it were missing
 * (SDWebImage had no enum at all). The `typedef`, the rest of the macro's
 * name, its parentheses and its first argument (the underlying type, or an
 * NS_ERROR_ENUM's domain) become spaces, so every offset stays. Matched on
 * the code with comments, literals and directives masked: the `#define` of
 * the macro itself is left alone. Shared by Objective-C, C and C++, whose
 * headers all use the macros.
 */
export function rewriteFoundationEnumMacros(source: string): string {
  if (!/\b(?:NS|CF)_[A-Z_]*(?:ENUM|OPTIONS)\s*\(/.test(source)) return source;
  let out: string[] | null = null;
  for (const m of maskCppCode(source).matchAll(FOUNDATION_ENUM_MACRO_RE)) {
    out ??= source.split('');
    const blank = (from: number, to: number): void => {
      for (let k = from; k < to; k++) if (out![k] !== '\n' && out![k] !== '\r') out![k] = ' ';
    };
    let at = m.index;
    if (m[1]) {
      blank(at, at + m[1].length);
      at += m[1].length + (m[2] as string).length;
    }
    const macro = m[3] as string;
    out.splice(at, 4, 'e', 'n', 'u', 'm');
    blank(at + 4, at + macro.length);
    at += macro.length + (m[4] as string).length;
    // `(`, the first argument and the `,`.
    blank(at, at + 1 + (m[5] as string).length + 1);
    at += 1 + (m[5] as string).length + 1 + (m[6] as string).length + (m[7] as string).length + (m[8] as string).length;
    blank(at, at + 1); // `)`
  }
  return out ? out.join('') : source;
}

const LINKAGE_IDENTIFIER = /^(?:[A-Za-z_]|[^\x00-\x7f\s])(?:\w|[^\x00-\x7f\s])*$/;

function linkageSpecifier(word: string): boolean {
  return CPP_TYPE_KEYWORDS.has(word) || word === 'const' || word === 'volatile';
}

// The typedef reader takes a single declarator. Only unwrap a plain name
// after a named type or a sequence of built-in type specifiers. In particular,
// it can lose later declarators or read a calling convention as the name.
function plainLinkageTypedef(body: string): boolean {
  const words = body.trim().split(/\s+/);
  const name = words.pop()!;
  if (!LINKAGE_IDENTIFIER.test(name) || CPP_KEYWORDS.has(name)) return false;
  if (words.length === 1) return LINKAGE_IDENTIFIER.test(words[0]!);
  return words.length > 1 && words.every(linkageSpecifier);
}

// Even a single pair of parentheses can be a cast in a template argument
// or a discarded annotation macro. Only accept (*) with built-in types,
// so the reader cannot mistake a macro for a return type or parameter.
function plainLinkageUsing(body: string): boolean {
  const eq = body.indexOf('=');
  if (eq < 0) return !/[\[()]/.test(body); // using namespace
  const type = body.slice(eq + 1).trim();
  const builtin = (part: string): boolean => part.trim().split(/\s+/).every(linkageSpecifier);
  const open = type.indexOf('(');
  if (open < 0) {
    if (builtin(type)) return true;
    const name = type.startsWith('::') ? type.slice(2) : type;
    return name.split('::').every((part) => LINKAGE_IDENTIFIER.test(part.trim()));
  }
  if (!builtin(type.slice(0, open))) return false;
  const pointer = /^\(\s*\*\s*\)\s*\(([^()]*)\)$/.exec(type.slice(open));
  return !!pointer && (!pointer[1]!.trim() || pointer[1]!.split(',').every(builtin));
}

/**
 * In a single linkage declaration tree-sitter can read `typedef` or `using` as
 * a variable's type. Let the ordinary alias and using readers see the same
 * declaration as inside braces. Match at a declaration boundary on the mask,
 * checking the language literal itself on the source. Keep comments and
 * columns by blanking only the two tokens, and never cross a directive.
 */
function blankCppAliasLinkage(source: string): string {
  if (!source.includes('extern') || !source.includes('"C')) return source;
  const code = maskCppCode(source);
  const spans: Array<[number, number]> = [];
  // A qualified using-declaration (including a comma-separated list) already
  // parses under the linkage. Only an alias or a namespace directive needs help.
  const usingHead = /using\s+(?:namespace(?=\s|::)|(?:[A-Za-z_]|[^\x00-\x7f\s])(?:\w|[^\x00-\x7f\s])*\s*=(?!=))/y;
  const boundary = /[;{}]/g;
  let cursor = 0;
  let parens = 0;
  const splice = /\\[ \t]*\r?\n/y;
  candidates: for (const m of code.matchAll(/extern(\s*)(\x01{3}|\x01{5})\s+(?=(?:typedef|using)\s)/g)) {
    let before = m.index;
    while (before > 0 && /\s/.test(code[before - 1]!)) before--;
    if (before > 0 && !/[;{}]/.test(code[before - 1]!)) continue;
    const start = m.index + 6 + m[1]!.length;
    const end = start + m[2]!.length;
    const language = source.slice(start, end);
    if (language !== '"C"' && language !== '"C++"') continue;
    const kw = m.index + m[0].length;
    if (source.slice(m.index, kw).includes('#')) continue;
    usingHead.lastIndex = kw;
    if (code[kw] === 'u' && !usingHead.test(code)) continue;

    // A semicolon or brace in a macro argument cannot start a declaration.
    // Carry the depth forward between candidates, ignoring masked punctuation.
    for (; cursor < m.index; cursor++) {
      // A splice can form a comment delimiter or extend a line comment.
      // A directive in an argument can hide a closing parenthesis. Beyond
      // either ambiguity we cannot rely on the depth to rule out macros.
      if (source[cursor] === '\\' && (/[*/]/.test(source[cursor - 1]!) || /[ \t]/.test(source[cursor + 1]!))) {
        splice.lastIndex = cursor;
        if (splice.test(source)) break candidates;
      }
      if (parens && source[cursor] === '#' && code[cursor] === ' ') break candidates;
      if (code[cursor] === '(') parens++;
      else if (code[cursor] === ')' && parens > 0) parens--;
    }
    if (parens) continue;

    // Leave embedded bodies (e.g. a lambda in decltype) to the original
    // parser. Each scan stops at or before the next possible candidate.
    boundary.lastIndex = kw;
    const stop = boundary.exec(code);
    if (!stop || stop[0] !== ';') continue;
    if (source.slice(kw, stop.index).includes('#')) continue;
    if (code[kw] === 't') {
      if (!plainLinkageTypedef(code.slice(kw + 7, stop.index))) continue;
    } else if (!plainLinkageUsing(code.slice(kw, stop.index))) {
      continue;
    }
    spans.push([m.index, m.index + 6], [start, end]);
  }
  return blankCppSpans(source, spans, code);
}

function preParseCppSource(source: string, filePath?: string): string {
  const rawStrings = maskCppRawStrings(source);
  source = blankCppAliasLinkage(rawStrings.source);
  source = flattenMidStatementConditionals(rewriteCppAccessMacros(rewriteFoundationEnumMacros(source)));
  // blankCLeadingAttrMacros runs AFTER the api-prefix blank so a stacked
  // `FMT_NORETURN FMT_API void f(…)` reduces to the `MACRO Ret name(` shape
  // it matches (the _API token is already spaces by then). The C++ leading
  // blank runs after the pointer, trailing and declarator ones, so the
  // declaration it looks for (`Type* name(`, `Type name;`) is already free of
  // their macros.
  let blanked = blankLoneMacroLines(
    blankCppLeadingAttributeMacros(
      blankCLeadingAttrMacros(
        blankCppAnnotationMacroCalls(
          blankCppDeclaratorAttributeMacros(
            blankCppTrailingAttributeMacros(
              blankCppPointerAnnotationMacros(
                blankCppInlineAnnotationMacros(
                  blankCppApiPrefixMacros(blankCppInlineMacros(blankCppExportMacros(normalizeCppComInterfaces(source))))
                )
              )
            )
          )
        )
      )
    )
  );
  const lower = filePath ? filePath.toLowerCase() : '';
  if (lower.endsWith('.metal')) {
    blanked = blankMetalAttributes(blanked);
  } else if (lower.endsWith('.cu') || lower.endsWith('.cuh') || looksLikeCudaSource(source)) {
    blanked = blankCudaConstructs(blanked);
  }
  return rawStrings.restore(restoreDirectiveLines(source, blanked));
}

/**
 * Blank an unknown attribute macro sitting in front of a C function
 * definition's return type: `SEC_ATTR UINT32 LostName(VOID) { … }` (macro
 * wrapping `__attribute__((…))`, common in embedded/kernel C). tree-sitter's
 * C grammar reads the macro as the declaration's type, the real return type
 * as the declarator, and stores the PARAMETER LIST as the function name —
 * `LostName` indexes as `"(VOID)"` and is unfindable (#1211). The C++ grammar
 * recovers this shape differently (glued name, salvaged post-hoc by
 * `recoverMangledCppName`), but in C the real name never reaches the mangled
 * string, so only a pre-parse blank can recover it.
 *
 * Attribute macros are project-specific (`SEC_ATTR`, `INIT_TEXT`, …), so this
 * keys on structure, not a curated list, matched tightly:
 *  - line-leading (`^[ \t]*`) — declaration position, never an expression use;
 *  - ALL-CAPS token of ≥3 chars (`[A-Z][A-Z0-9_]{2,}`) — ordinary C types in
 *    definitions are rarely spelled this way, and when they are (`UINT32 f()`)
 *    they're followed by ONE identifier + `(`, which the lookahead rejects;
 *  - followed by TWO identifier tokens (return type, then name — `*` allowed
 *    for pointer returns) and then `(` — i.e. exactly the
 *    `MACRO Ret name(` definition shape. `MACRO name(` calls, `#define`
 *    lines (start with `#`), and multi-word builtin returns
 *    (`MACRO unsigned int f(` — where the C grammar already keeps the name)
 *    are all left untouched.
 * Equal-length spaces preserve every byte offset, like the C++ blanks above.
 */
const C_LEADING_ATTR_MACRO_RE =
  /^([ \t]*)([A-Z][A-Z0-9_]{2,})(?=\s+[A-Za-z_]\w*[\s*]+[A-Za-z_]\w*\s*\()/gm;
export function blankCLeadingAttrMacros(source: string): string {
  return source.replace(
    C_LEADING_ATTR_MACRO_RE,
    (_m, ws: string, macro: string) => ws + ' '.repeat(macro.length)
  );
}

/**
 * Blank the body of `#ifdef __cplusplus … #endif` guard regions in C sources.
 * The ubiquitous C-header compatibility idiom
 *
 *   #ifdef __cplusplus
 *   extern "C" {
 *   #endif
 *
 * is NOT valid C — `extern "C" {` (and any other C++-only line under the
 * guard) drops tree-sitter-c into error recovery, so effectively every public
 * C header carries parse errors. The wasm path shrugs (recovery keeps the
 * rest); the kernel path defers EVERY erroring file to wasm by policy — so
 * this one idiom pushed C-header deferral to ~32% on redis (vs the <10%
 * gate) and forfeited the native-parse win exactly where C repos have the
 * most files. A C compiler never sees the guarded lines (`__cplusplus` is
 * only defined for C++), so blanking the region BODY mirrors the
 * preprocessor's own view of the file.
 *
 * Matched conservatively, line-based and offset-preserving:
 *  - the opener must be `#ifdef __cplusplus` / `#if defined(__cplusplus)`;
 *  - the body may contain NO other preprocessor directive (a nested `#if`,
 *    `#else`, or `#define` bails the whole region — those need real
 *    preprocessing, so the file keeps its current behavior);
 *  - the region must close with `#endif` within a few lines (guards are
 *    tiny; a giant region is something else).
 * The `#ifdef`/`#endif` directive lines themselves are kept — an empty
 * preproc_ifdef parses clean — and every blanked byte becomes a space with
 * `\r` preserved, so offsets, lines, and columns survive on CRLF checkouts.
 */
const C_CPLUSPLUS_GUARD_OPEN_RE =
  /^[ \t]*#[ \t]*(?:ifdef[ \t]+__cplusplus\b|if[ \t]+defined[ \t]*\(?[ \t]*__cplusplus[ \t]*\)?)/;
const C_PREPROC_DIRECTIVE_RE = /^[ \t]*#/;
const C_PREPROC_ENDIF_RE = /^[ \t]*#[ \t]*endif\b/;
const C_CPLUSPLUS_GUARD_MAX_BODY_LINES = 40;
export function blankCCplusplusGuardBodies(source: string): string {
  if (source.indexOf('__cplusplus') === -1) return source;
  const lines = source.split('\n');
  const stripCr = (l: string): string => (l.endsWith('\r') ? l.slice(0, -1) : l);
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    if (!C_CPLUSPLUS_GUARD_OPEN_RE.test(stripCr(lines[i] as string))) continue;
    let end = -1;
    for (let j = i + 1; j < lines.length && j - i - 1 <= C_CPLUSPLUS_GUARD_MAX_BODY_LINES; j++) {
      const line = stripCr(lines[j] as string);
      if (C_PREPROC_ENDIF_RE.test(line)) {
        end = j;
        break;
      }
      if (C_PREPROC_DIRECTIVE_RE.test(line)) break; // nested directive — bail
    }
    if (end < 0) continue;
    for (let k = i + 1; k < end; k++) {
      lines[k] = (lines[k] as string).replace(/[^\r]/g, ' ');
    }
    changed = true;
    i = end;
  }
  return changed ? lines.join('\n') : source;
}

/**
 * Blank a C iterator-macro call in STATEMENT position — `ql_foreach(iter,
 * &arena->tcache_ql, link) { … }` (jemalloc), `for_each_string_list_item(item,
 * &list) { … }` (git), `list_for_each_entry(pos, head, member) { … }` (the
 * Linux kernel's core iteration idiom). A call followed by a brace block is
 * not a C statement, so tree-sitter-c drops into error recovery at every use —
 * these macros are the single largest source of parse errors in macro-heavy C
 * trees (git: ~39% of files error; the kernel path defers each one to wasm).
 * Blanking JUST the macro call leaves the brace block as a bare compound
 * statement — valid C — so the body's calls/locals extract normally on both
 * arms instead of riding error recovery.
 *
 * A statement of a function body keeps the macro's name, as `name;`: the
 * function still uses the macro (`TEST_CONTEXT("…") {` in redis, `XXH_ASSERT(c)`
 * in xxhash, which writes no `;`), and that is how a change to the macro reaches
 * it. Anywhere else (an initializer, a struct body, another macro's arguments)
 * a `;` would be the very error this avoids, so the whole call goes.
 *
 * C-ONLY, and matched tightly:
 *  - the call must be INDENTED (statement position; file-scope definitions
 *    start at column 0, and an unbraced file-scope `name(args) { }` is a
 *    valid implicit-int function definition that must not be touched);
 *  - lowercase-led identifier (iterator macros are lowercase by convention;
 *    this also excludes constructors if the file is really C++) that is not a
 *    control keyword;
 *  - the parens balance ON the line (string literals skipped), and after
 *    them only `{` or end-of-line may follow — a `;` (a real call statement),
 *    an operator, or any other token disqualifies;
 *  - when the line ends at `)`, the NEXT non-blank line must begin with `{`.
 * C++ deliberately does NOT get this pass: an indented snake_case
 * constructor (`basic_string_view(const Char* s) : … {`) is exactly this
 * shape, and blanking it would corrupt every STL-style class.
 */
const C_STMT_MACRO_KEYWORDS = new Set([
  'if', 'while', 'for', 'switch', 'return', 'do', 'else', 'sizeof',
]);

/** What an open brace holds, for cStatementLines: a `(` or `[` is held as its offset. */
const C_BLOCK = -1;
const C_OTHER_BRACES = -2;

/** Can a statement follow this code character, inside a block? (After `)`, a macro without its `;`.) */
const cStatementFollows = (ch: string | undefined): boolean =>
  ch === ';' || ch === '{' || ch === '}' || ch === ':' || ch === ')';

/**
 * Which lines of a C file start a statement of a function body, given the
 * file's code (maskCppCode: directives and comments are spaces). A brace opens
 * a block after a function or control head, or where a statement could start
 * inside another block; `= {`, `struct s {` and `enum {` hold no statements,
 * and neither do parentheses. A line that is the body of an `if`, a `for`, an
 * `else` or the like is left out: a `;` there would end the body, and leave the
 * `else` or `while` after the block with nothing to belong to. A branch of an
 * `#if` that leaves a bracket open costs at most the rest of its block, which
 * then reads as no statement.
 */
function cStatementLines(code: string): boolean[] {
  const statements: boolean[] = [];
  const open: number[] = [];
  let line = 0;
  let atLineStart = true;
  let prev = -1;
  // Whether the `)` at `prev` closes a control head, whose body comes next.
  let afterControlHead = false;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === '\n') {
      line++;
      atLineStart = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') continue;
    const top = open[open.length - 1];
    if (atLineStart) {
      atLineStart = false;
      statements[line] = top === C_BLOCK && !afterControlHead && cStatementFollows(code[prev]);
    }
    afterControlHead = false;
    if (ch === '(' || ch === '[') {
      open.push(i);
    } else if (ch === ')' || ch === ']') {
      if (top !== undefined && top >= 0) {
        open.pop();
        afterControlHead = /\b(?:if|for|while|switch)\s*$/.test(code.slice(Math.max(0, top - 10), top));
      }
    } else if (ch === '{') {
      const opensBlock =
        code[prev] === '(' || // `({ … })`, a GNU statement expression
        (code[prev] === ')' && top === undefined) ||
        (top === C_BLOCK && (cStatementFollows(code[prev]) || /(?:^|\W)(?:else|do)$/.test(code.slice(Math.max(0, prev - 4), prev + 1))));
      open.push(opensBlock ? C_BLOCK : C_OTHER_BRACES);
    } else if (ch === '}') {
      while (open.length > 0 && (open.pop() as number) >= 0);
    }
    prev = i;
  }
  return statements;
}

export function blankCStatementMacroCalls(source: string): string {
  const rawStrings = maskCppRawStrings(source);
  source = rawStrings.source;
  const lines = source.split('\n');
  let changed = false;
  let statementLines: boolean[] | null = null;
  const content = (l: string): string => l.replace(/\r$/, '').trim();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    // Lowercase iterator macros, or an all-caps block macro
    // (`ATOMIC_BLOCK(NVIC_PRIO_MAX) {`, `PG_FOREACH(reg) {` — betaflight);
    // a PascalCase name is left alone (a constructor, if the file is C++).
    const m = /^[ \t]+([a-z_][a-z0-9_]*|[A-Z_][A-Z0-9_]*)[ \t]*\(/.exec(line);
    if (!m || C_STMT_MACRO_KEYWORDS.has(m[1] as string)) continue;
    const open = line.indexOf('(', m[0].length - 1);
    let depth = 0;
    let close = -1;
    for (let k = open; k < line.length; k++) {
      const ch = line[k];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        k++;
        while (k < line.length && line[k] !== quote) {
          if (line[k] === '\\') k++;
          k++;
        }
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          close = k;
          break;
        }
      }
    }
    let endLine = i;
    if (close < 0) {
      // Parens don't balance on the head line — the kernel wraps iterator
      // macros (`hlist_for_each_entry_rcu(p, head, hlist,\n\t\t
      // lockdep_is_held(&kprobe_mutex)) {`). Continue the same
      // string-skipping paren scan over a few continuation lines. A `;` or
      // a brace anywhere in the span means a real statement or compound
      // literal — bail (missing a blank is safe; corrupting one is not).
      if (line.indexOf(';') !== -1) continue;
      for (let j = i + 1; j <= i + 5 && j < lines.length && close < 0; j++) {
        const cont = lines[j] as string;
        let bail = false;
        for (let k = 0; k < cont.length; k++) {
          const ch = cont[k];
          if (ch === '"' || ch === "'") {
            const quote = ch;
            k++;
            while (k < cont.length && cont[k] !== quote) {
              if (cont[k] === '\\') k++;
              k++;
            }
            continue;
          }
          if (ch === ';' || ch === '{' || ch === '}') {
            bail = true;
            break;
          }
          if (ch === '(') depth++;
          else if (ch === ')') {
            depth--;
            if (depth === 0) {
              close = k;
              endLine = j;
              break;
            }
          }
        }
        if (bail) break;
      }
      if (close < 0) continue;
    }
    const endLineStr = lines[endLine] as string;
    const after = endLineStr.slice(close + 1).replace(/\r$/, '').trim();
    if (after === '') {
      // Brace on the next line (`ql_foreach(…)\n{`) or a brace-less
      // single-statement body (`for_each_subsys(ss, i)\n\tstmt;` — blanking
      // leaves the bare statement, valid C). A next line starting with an
      // operator/string/`;` is an expression continuation — bail.
      let next = endLine + 1;
      while (next < lines.length && content(lines[next] as string) === '') next++;
      if (next >= lines.length) continue;
      const first = content(lines[next] as string)[0];
      if (!first || !/[A-Za-z_{]/.test(first)) continue;
    } else if (after !== '{') {
      continue;
    }
    const identStart = line.indexOf(m[1] as string);
    statementLines ??= cStatementLines(maskCppCode(source));
    const kept = statementLines[i] ? `${m[1] as string};` : '';
    if (endLine === i) {
      lines[i] =
        line.slice(0, identStart) +
        kept.padEnd(close + 1 - identStart) +
        line.slice(close + 1);
    } else {
      lines[i] = line.slice(0, identStart) + kept + line.slice(identStart + kept.length).replace(/[^\r]/g, ' ');
      for (let j = i + 1; j < endLine; j++) {
        lines[j] = (lines[j] as string).replace(/[^\r]/g, ' ');
      }
      lines[endLine] =
        endLineStr.slice(0, close + 1).replace(/[^\r]/g, ' ') + endLineStr.slice(close + 1);
      i = endLine; // the blanked span can't host another head
    }
    changed = true;
  }
  return rawStrings.restore(changed ? lines.join('\n') : source);
}

/**
 * Blank a lowercase compiler-annotation word SANDWICHED between a storage
 * class and the rest of a declaration — `static notrace void tick(…)`,
 * `static nokprobe_inline void arm(…)` (kernel compiler.h markers). The
 * dunder word-list can't carry these bare-word forms: `notrace` is a
 * plausible identifier. The sandwich IS the guard — the token counts only
 * when directly preceded by `static`/`extern`/`inline` AND followed by
 * another word, a position where it cannot be a variable name (an archaic
 * implicit-int `static notrace = 1;` fails the following-word requirement).
 * C-only.
 */
const C_SANDWICHED_ANNOTATIONS = [
  'noinline_for_stack', 'nokprobe_inline', 'noinline', 'notrace', 'noinstr',
] as const;
const C_SANDWICH_RE = new RegExp(
  `\\b(static|extern|inline)([ \\t]+)(${C_SANDWICHED_ANNOTATIONS.join('|')})\\b(?=[ \\t]+[A-Za-z_])`,
  'g'
);
export function blankCSandwichedAnnotations(source: string): string {
  C_SANDWICH_RE.lastIndex = 0;
  if (!C_SANDWICH_RE.test(source)) return source;
  C_SANDWICH_RE.lastIndex = 0;
  return source.replace(
    C_SANDWICH_RE,
    (_m, storage: string, ws: string, ann: string) => storage + ws + ' '.repeat(ann.length)
  );
}

/**
 * Blank a C23 `auto` type-inference keyword — `auto hb = hbr.hb;` (the
 * futex code; tree-sitter-c predates C23 auto and errors the enclosing
 * function). The old storage-class reading (`auto int x = 1;`) has a TYPE
 * between `auto` and the `=` and is untouched — the match requires
 * `auto IDENT =` directly, which only the C23 form exhibits. Blanking
 * leaves a plain assignment statement. C-only.
 */
const C_AUTO_INFER_RE = /\bauto(?=[ \t]+[A-Za-z_]\w*[ \t]*=)/g;
export function blankCAutoInference(source: string): string {
  C_AUTO_INFER_RE.lastIndex = 0;
  if (!C_AUTO_INFER_RE.test(source)) return source;
  C_AUTO_INFER_RE.lastIndex = 0;
  return source.replace(C_AUTO_INFER_RE, () => '    ');
}

/**
 * Blank a trailing parameter-attribute macro — `int argc UNUSED,` /
 * `struct repository *repo UNUSED)` — git's house style for
 * `__attribute__((unused))` on nearly every callback parameter (and the same
 * shape as `MAYBE_UNUSED`/`G_GNUC_UNUSED` elsewhere). tree-sitter-c can't
 * parse a second identifier after the parameter name, so every such
 * SIGNATURE drops into error recovery — the single largest deferral bucket
 * on git (~150 files). Blanking the macro leaves an ordinary parameter.
 *
 * Matched tightly: an identifier, whitespace, then an ALL-CAPS ≥3-char token
 * immediately before `,` or `)`. Two juxtaposed identifiers in that position
 * have no other valid-C reading — in a CALL the would-be macro is preceded
 * by `,`/`(`, an operator, or a literal, never by a bare identifier. C-only:
 * C++ grammars accept more juxtapositions (user-defined suffixes, macro'd
 * `final`/`override`), so cpp keeps its existing recovery there.
 */
const C_TRAILING_PARAM_ATTR_RE = /\b([A-Za-z_]\w*)([ \t]+)([A-Z][A-Z0-9_]{2,})(?=[ \t]*[,)])/g;
export function blankCTrailingParamAttrMacros(source: string): string {
  if (!C_TRAILING_PARAM_ATTR_RE.test(source)) {
    C_TRAILING_PARAM_ATTR_RE.lastIndex = 0;
    return source;
  }
  C_TRAILING_PARAM_ATTR_RE.lastIndex = 0;
  return source.replace(
    C_TRAILING_PARAM_ATTR_RE,
    (_m, name: string, ws: string, macro: string) => name + ws + ' '.repeat(macro.length)
  );
}

/**
 * Blank the Linux-kernel/sparse declaration-annotation macros — `static int
 * __init audit_init(void)`, `void __user *buf`, `__bpf_kfunc void f(…)`,
 * `int x __ro_after_init;`. These lowercase double-underscore annotations sit
 * between storage/type tokens and the declarator, a position tree-sitter-c
 * can't reconcile, and they blanket the Linux tree: measured on the kernel's
 * own `kernel/` + `mm/` subtrees, they are the largest single deferral cause
 * (the `__init` family alone heads ~37% of erroring files).
 *
 * A structural match is IMPOSSIBLE here: `__u32 count` (a real typedef) and
 * `__init foo` (an annotation) are byte-shape identical — so unlike the
 * shape-keyed blanks above, this is a CURATED list (the CPP_INLINE_MACROS
 * precedent) of well-known sparse/section/compiler annotations that are
 * reserved-namespace macros in every codebase that spells them. Whole-word,
 * equal-length spaces, C-only (the C++ grammar's kernel exposure is
 * negligible and cpp keeps its narrower blank set).
 */
const C_KERNEL_ANNOTATIONS = [
  '__init', '__exit', '__initdata', '__initconst', '__exitdata',
  '__devinit', '__devexit', '__cpuinit', '__meminit', '__meminitdata',
  '__net_init', '__net_exit', '__net_initdata', '__init_or_module',
  '__user', '__kernel', '__iomem', '__percpu', '__rcu', '__force', '__nocast',
  '__must_check', '__maybe_unused', '__always_unused', '__used', '__cold',
  '__hot', '__weak', '__pure', '__sched', '__malloc', '__visible',
  '__deprecated', '__ro_after_init', '__read_mostly', '__refdata',
  '__latent_entropy', '__randomize_layout', '__no_randomize_layout',
  '__bpf_kfunc', '__function_aligned', '__always_inline', '__noreturn',
  // Round-2 additions, each measured heading first-error lines on the
  // v7.2-rc2 kernel/+mm/ census (2026-07-17): cacheline placement, sparse
  // lock/section markers, and bpf/typecheck annotations. Real dunder TYPES
  // (`__u32`, `__s64`) and operators (`__alignof__`) are deliberately absent.
  '__cacheline_aligned_in_smp', '__cacheline_aligned',
  '__cacheline_internodealigned_in_smp', '____cacheline_aligned_in_smp',
  '____cacheline_aligned', '____cacheline_internodealigned_in_smp',
  '__noclone', '__lockfunc', '__ref', '__private', '__bitwise',
  '__nosavedata', '__no_kcsan', '__cpuidle', '__ksym',
  '__initdata_memblock', '__initdata_or_meminfo',
] as const;
// `(?!\s*\()` keeps the parameterized annotations (`__printf(1, 2)`,
// `__aligned(8)`, `__section("x")`) intact — blanking just their name would
// strand the argument list as a floating parenthesis and CREATE an error.
const C_KERNEL_ANNOTATION_RE = new RegExp(
  `\\b(${[...C_KERNEL_ANNOTATIONS].sort((a, b) => b.length - a.length).join('|')})\\b(?!\\s*\\()`,
  'g'
);
export function blankCKernelAnnotations(source: string): string {
  if (source.indexOf('__') === -1) return source;
  C_KERNEL_ANNOTATION_RE.lastIndex = 0;
  if (!C_KERNEL_ANNOTATION_RE.test(source)) return source;
  let out = source.replace(C_KERNEL_ANNOTATION_RE, (m) => ' '.repeat(m.length));
  // `container_of(ptr, struct T, member)` — the type-keyword argument is the
  // one call shape tree-sitter-c cannot read (a macro taking a TYPE), and it
  // is pervasive across the Linux tree. Blanking just the `struct`/`union`
  // keyword leaves `container_of(ptr,        T, member)` — a plain
  // identifier argument the grammar parses natively. Keyed to the macro name
  // so no other `struct` keyword anywhere is ever touched.
  if (out.indexOf('container_of') !== -1) {
    out = out.replace(
      /(\bcontainer_of\s*\([^;()]*?,\s*)(struct|union)(\s+)/g,
      (_m, head: string, kw: string, ws: string) => head + ' '.repeat(kw.length) + ws
    );
  }
  return out;
}

/**
 * Blank the PARAMETERIZED sparse/compiler annotations whole — name AND
 * argument list — `struct file *f __free(fput) = NULL;`, `static void
 * __printf(4, 0) log_it(…)`, `} owners[] __counted_by(count);`,
 * `__bpf_md_ptr(struct bpf_iter_meta *, meta);`. The word-list blank above
 * deliberately skips these via `(?!\s*\()` because blanking just the NAME
 * strands `(args)` as a floating parenthesis — so every such file kept
 * deferring (the v7.2-rc2 kernel/+mm/ census puts `__free`/`__printf`/
 * `__counted_by`/`__aligned` at the head of 39 first-error lines). Blanking
 * the whole `__name(args)` span leaves an ordinary declaration.
 *
 * CURATED for the same reason as the word list: `__aligned(8)` (annotation)
 * and `__hash(key)` (a real static helper call) are byte-shape identical, so
 * only reserved-namespace names that are annotations in every codebase that
 * spells them are listed. One nesting level of parens is allowed
 * (`__aligned(sizeof(struct x))`); newlines inside the span survive so byte
 * offsets are preserved. C-only.
 */
const C_PARAMETERIZED_ANNOTATIONS = [
  '__free', '__printf', '__scanf', '__counted_by', '__counted_by_le',
  '__counted_by_be', '__guarded_by', '__pt_guarded_by', '__acquires',
  '__releases', '__must_hold', '__cleanup', '__aligned', '__section',
  '__bpf_md_ptr', '__assume_aligned',
] as const;
const C_PARAM_ANNOTATION_RE = new RegExp(
  `\\b(${[...C_PARAMETERIZED_ANNOTATIONS].sort((a, b) => b.length - a.length).join('|')})[ \\t]*\\((?:[^()]|\\([^()]*\\))*\\)`,
  'g'
);
export function blankCParameterizedAnnotationMacros(source: string): string {
  if (source.indexOf('__') === -1) return source;
  const rawStrings = maskCppRawStrings(source);
  source = rawStrings.source;
  C_PARAM_ANNOTATION_RE.lastIndex = 0;
  let result = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = C_PARAM_ANNOTATION_RE.exec(source)) !== null) {
    const start = m.index;
    let end = start + (m[0] as string).length;
    // Field-position form — `__bpf_md_ptr(struct bpf_iter_meta *, meta);` as
    // the whole line: a lone `;` field is ITSELF a parse error (measured;
    // an empty struct body is fine), so the semicolon blanks with it. A
    // mid-line match (`… __free(fput) = NULL;`) keeps its statement tail.
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    if (/^[ \t]*$/.test(source.slice(lineStart, start))) {
      const after = /^[ \t]*;/.exec(source.slice(end));
      if (after) end += after[0].length;
    }
    result += source.slice(last, start) + source.slice(start, end).replace(/[^\n\r]/g, ' ');
    last = end;
  }
  return rawStrings.restore(result + source.slice(last));
}

/**
 * Blank a bare `struct`/`union`/`enum` TYPE-keyword argument inside a macro
 * call — `kzalloc_obj(struct bpf_mount_opts)`, `alloc_percpu(struct irqstat)`,
 * `list_first_entry(&pending,\n\t\tstruct async_entry, domain_list)` — the
 * `container_of` disease generalized (that blank stays as the keyed
 * precedent). A bare type is never a valid C expression argument, so
 * tree-sitter drops into error recovery at every such call; removing just the
 * keyword leaves a plain identifier argument the grammar parses natively.
 * This single shape heads ~35 first-error lines on the kernel/+mm/ census
 * (kzalloc_obj/list_entry/alloc_percpu + multi-line continuations).
 *
 * Guarded three ways, because `f(struct T)` has VALID look-alikes:
 *  - head exclusions: `sizeof(struct T)` / `offsetof(struct T, m)` /
 *    `_Generic(x, struct T *: …)` all parse natively (probed) and must keep
 *    their keyword; `va_arg` gets its own dedicated blank below.
 *  - call-vs-declaration: in `int wf(struct a, struct b);` (a wrapped
 *    prototype — valid C) the head is preceded by a TYPE, so any identifier
 *    or `*` before the head rejects the match — except the word `return`,
 *    which precedes real calls. Newline/`=`/`,`/`(`/`;`/`{`/`>` etc. accept.
 *  - the keyword must OPEN a top-level argument and the argument must be
 *    exactly `struct T` (optionally `struct T *`, whose stars blank too —
 *    `DEFINE_PER_CPU(struct task_struct *, ksoftirqd)` leaves two plain
 *    identifier arguments): a cast (`f((struct T *)p)`) opens a nested
 *    group, and a declaration argument (`TP_PROTO(struct foo *bar)`) trails
 *    an extra identifier — neither matches.
 * A hand-rolled bounded scanner rather than a nested-alternation regex:
 * preceding args may themselves contain calls
 * (`hlist_entry_safe(rcu_dereference_raw(hlist_next_rcu(&d->h)),\n
 * struct bpf_dtab_netdev, index_hlist)`), and lazy nested regex groups over
 * untrusted repo text invite catastrophic backtracking. C-only.
 */
const C_TYPE_ARG_HEAD_EXCLUSIONS = new Set([
  'sizeof', 'alignof', '_Alignof', 'typeof', '__typeof__', '__typeof',
  'offsetof', '_Generic', 'va_arg', 'if', 'while', 'for', 'switch', 'case',
]);
const C_TYPE_ARG_HEAD_RE = /\b([A-Za-z_]\w*)[ \t]*\(/g;
const C_TYPE_ARG_OPENER_RE = /^(struct|union|enum)([ \t\r\n]+)([A-Za-z_]\w*)([ \t\r\n]*\*+)?(?=[ \t\r\n]*[,)])/;
const C_TYPE_ARG_SCAN_CAP = 600;
export function blankCTypeKeywordArgs(source: string): string {
  if (!/\b(?:struct|union|enum)[ \t\r\n]/.test(source)) return source;
  const rawStrings = maskCppRawStrings(source);
  source = rawStrings.source;
  let chars: string[] | null = null;
  C_TYPE_ARG_HEAD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = C_TYPE_ARG_HEAD_RE.exec(source)) !== null) {
    const head = m[1] as string;
    if (C_TYPE_ARG_HEAD_EXCLUSIONS.has(head)) continue;
    // Reject declaration shapes: an identifier or `*` (a return/field type)
    // immediately before the head — unless that word is `return`.
    let j = m.index - 1;
    while (j >= 0 && (source[j] === ' ' || source[j] === '\t')) j--;
    const prev = j >= 0 ? (source[j] as string) : '';
    if (/[\w*]/.test(prev)) {
      let w = j;
      while (w >= 0 && /\w/.test(source[w] as string)) w--;
      if (source.slice(w + 1, j + 1) !== 'return') continue;
    }
    const open = m.index + (m[0] as string).length - 1;
    let depth = 1;
    let atArgStart = true;
    for (let k = open + 1; k < source.length && k - open <= C_TYPE_ARG_SCAN_CAP; k++) {
      const ch = source[k] as string;
      if (ch === '"' || ch === "'") {
        const quote = ch;
        k++;
        while (k < source.length && source[k] !== quote) {
          if (source[k] === '\\') k++;
          k++;
        }
        atArgStart = false;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
      if (ch === '(') {
        depth++;
        atArgStart = false;
        continue;
      }
      if (ch === ')') {
        depth--;
        if (depth === 0) break;
        atArgStart = false;
        continue;
      }
      if (ch === ';' || ch === '{' || ch === '}') break; // not an argument list
      if (ch === ',') {
        if (depth === 1) atArgStart = true;
        continue;
      }
      if (depth === 1 && atArgStart) {
        const opener = C_TYPE_ARG_OPENER_RE.exec(source.slice(k, k + 160));
        if (opener) {
          chars ??= [...source];
          const kw = opener[1] as string;
          for (let b = k; b < k + kw.length; b++) chars[b] = ' ';
          if (opener[4]) {
            const tail = opener[4] as string;
            const stars = (/\*+$/.exec(tail) as RegExpExecArray)[0].length;
            const starsStart =
              k + kw.length + (opener[2] as string).length + (opener[3] as string).length + (tail.length - stars);
            for (let b = starsStart; b < starsStart + stars; b++) chars[b] = ' ';
          }
          k += (opener[0] as string).length - 1;
        }
      }
      atArgStart = false;
    }
  }
  return rawStrings.restore(chars ? chars.join('') : source);
}

/**
 * Blank a file-scope `static`/`extern`-prefixed ALL-CAPS declaration macro —
 * `static DEFINE_PER_CPU(struct llist_head, rstat_backlog_list);`,
 * `static DECLARE_WORK(init_free_wq, do_free_init);`,
 * `static DEFINE_RATELIMIT_STATE(ratelimit, 5 * HZ, 5);` — the single
 * largest deferral family on the kernel/+mm/ census (~45 first-error lines
 * across the DEFINE_/DECLARE_ variants). A storage-class specifier followed
 * by a call expression is never valid C, so every one errors; the whole line
 * blanks to spaces (the macro-declared variable was invisible to extraction
 * anyway, and the file's remaining symbols recover).
 *
 * The UNPREFIXED form (`EXPORT_SYMBOL(x);`, `DEFINE_MUTEX(lock);` at column
 * 0) parses natively as a K&R implicit-int declaration (probed) — extraction
 * ignores declarations, so those lines are left alone; the type-keyword-arg
 * blank above already recovers the `DEFINE_PER_CPU(struct T, x);` bare form.
 * Matched tightly: `static`/`extern` first on the line (indentation allowed —
 * `static DEFINE_RATELIMIT_STATE(…)` appears at BLOCK scope too, and the
 * storage-class-plus-call shape is invalid at every scope), CAPS macro name,
 * parens balancing ON the line (string literals skipped), then exactly `;`
 * to end of line. Initializer forms (`… ) = { …`) are deliberately not
 * matched — blanking the head would strand the brace block. C-only.
 */
const C_PREFIXED_DECL_MACRO_RE = /^[ \t]*(?:static|extern)[ \t]+[A-Z][A-Z0-9_]{2,}[ \t]*\(/;
export function blankCFileScopePrefixedDeclMacros(source: string): string {
  if (!/^[ \t]*(?:static|extern)[ \t]+[A-Z]/m.test(source)) return source;
  const rawStrings = maskCppRawStrings(source);
  source = rawStrings.source;
  const lines = source.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const m = C_PREFIXED_DECL_MACRO_RE.exec(line);
    if (!m) continue;
    const open = line.indexOf('(', m[0].length - 1);
    let depth = 0;
    let close = -1;
    for (let k = open; k < line.length; k++) {
      const ch = line[k];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        k++;
        while (k < line.length && line[k] !== quote) {
          if (line[k] === '\\') k++;
          k++;
        }
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          close = k;
          break;
        }
      }
    }
    if (close < 0) continue; // spans lines — leave for a future round
    if (line.slice(close + 1).replace(/\r$/, '').trim() !== ';') continue;
    lines[i] = line.replace(/[^\n\r]/g, ' ');
    changed = true;
  }
  return rawStrings.restore(changed ? lines.join('\n') : source);
}

/**
 * REWRITE (the one non-blank pass in this family — it moves a token) a
 * 2-argument `static CAPS_MACRO(type, name) = {`-style initialized
 * declaration macro into the declaration it expands to — `static
 * DEFINE_PER_CPU(struct cpuhp_cpu_state, cpuhp_state) = {` becomes `static
 * struct cpuhp_cpu_state       cpuhp_state) …` → `static struct
 * cpuhp_cpu_state` + padding + `cpuhp_state` + padding + `= {`. The blank
 * family can't help here: blanking the head strands the brace block, and
 * dropping the whole span would discard the initializer's function
 * references (`.startup.single = bringup_cpu` — real cFnPtr wiring). The
 * NAME keeps its exact original column and the `= {` tail keeps its exact
 * offsets (`d`-flag group indices); only the TYPE token sits left of where
 * the macro name was, and type tokens contribute strings, not positions.
 * Only the two-argument `(<type-ish>, <ident>)` form with an `=` tail
 * matches; three-argument macros and `;`-terminated forms (the blank above)
 * never do. C-only.
 */
const C_PREFIXED_DECL_MACRO_INIT_RE = /^([ \t]*)static[ \t]+[A-Z][A-Z0-9_]{2,}[ \t]*\(([^();'"]*?),[ \t]*([A-Za-z_]\w*)[ \t]*\)([ \t]*=[ \t]*\{?[ \t]*\r?)$/d;
export function rewriteCPrefixedDeclMacroInitializers(source: string): string {
  if (!/^[ \t]*static[ \t]+[A-Z]/m.test(source)) return source;
  const lines = source.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const m = C_PREFIXED_DECL_MACRO_INIT_RE.exec(line);
    if (!m) continue;
    const indices = (m as RegExpExecArray & { indices: Array<[number, number]> }).indices;
    const arg1 = (m[2] as string).trim().replace(/[ \t]+/g, ' ');
    if (!/^[A-Za-z_][\w \t*]*$/.test(arg1)) continue; // a type-token run only
    const name = m[3] as string;
    const nameStart = (indices[3] as [number, number])[0];
    const tailStart = (indices[4] as [number, number])[0];
    const prefix = (m[1] as string) + 'static ' + arg1;
    if (prefix.length + 1 > nameStart) continue; // rewrite must fit left of the name
    lines[i] =
      prefix +
      ' '.repeat(nameStart - prefix.length) +
      name +
      ' '.repeat(tailStart - nameStart - name.length) +
      line.slice(tailStart);
    changed = true;
  }
  return changed ? lines.join('\n') : source;
}

/**
 * Blank a QUALIFIED/POINTER type argument of `va_arg` — `va_arg(ap, const
 * char *)`, `va_arg(args, unsigned long)`. tree-sitter-c parses the
 * single-token forms (`va_arg(ap, int)`, `va_arg(ap, foo_t)`) natively
 * (probed), but multi-token type descriptors error the whole enclosing
 * function. Blanking the comma and the entire second argument leaves
 * `va_arg(ap              )` — a one-argument call the grammar accepts.
 * Function-pointer types (`va_arg(ap, void (*)(int))`) contain parens and
 * are deliberately unmatched. C-only.
 */
const C_VA_ARG_RE = /\bva_arg[ \t]*\(([^(),]+)(,[^()]*)\)/g;
export function blankCVaArgQualifiedTypeArgs(source: string): string {
  if (source.indexOf('va_arg') === -1) return source;
  C_VA_ARG_RE.lastIndex = 0;
  return source.replace(C_VA_ARG_RE, (m, arg1: string, rest: string) => {
    if (/^,[ \t]*[A-Za-z_]\w*[ \t]*$/.test(rest)) return m; // single token — parses natively
    return `va_arg(${arg1}${rest.replace(/[^\n\r]/g, ' ')})`;
  });
}

/**
 * Blank the DOTS of a GNU NAMED-variadic function-like `#define` parameter —
 * `#define verbose(env, fmt, args...) …` → `#define verbose(env, fmt,
 * args   ) …`. The `ident...` parameter form (unlike standard `...`) errors
 * the DIRECTIVE itself (measured — and so does trailing whitespace after a
 * bare `#define NAME`, which is why the tail is NOT blanked wholesale); with
 * just the dots blanked the params parse as ordinary identifiers and the
 * body (`##args` included — the preproc body is opaque to the grammar) is
 * untouched. `restoreDirectiveLines` exists to keep directives out of the
 * other blanks' blast radius, so this pass runs AFTER the restore and edits
 * the directive deliberately. Multi-line bodies are fine — the params always
 * sit on the `#define` line. C-only (the census hits are the kernel's bpf
 * verifier headers).
 */
const C_NAMED_VARIADIC_DEFINE_RE = /^([ \t]*#[ \t]*define[ \t]+[A-Za-z_]\w*\([^()\n]*?\b\w+)\.\.\./;
export function blankCNamedVariadicDefineDots(source: string): string {
  if (source.indexOf('...') === -1) return source;
  const lines = source.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const m = C_NAMED_VARIADIC_DEFINE_RE.exec(line);
    if (!m) continue;
    const keep = m[1] as string;
    lines[i] = keep + '   ' + line.slice(keep.length + 3);
    changed = true;
  }
  return changed ? lines.join('\n') : source;
}

function holdsCDesignator(args: string): boolean {
  // Match fields and simple brackets directly. Capture a second '[' in
  // a bracket candidate before its first ']' to switch to the bounded scan.
  const match = /(?:^|[,{(\s])(?:\.[A-Za-z_]\w*\s*=[^=]|\[[^[\]]+(?:\]\s*=[^=]|(\[))|(\[\[))/.exec(args);
  if (!match) return false;
  if (!(match[1] || match[2])) return true;

  const candidates = /(?:^|[,{(\s])(?:\.|\[)/g;
  const field = /\.[A-Za-z_]\w*\s*=[^=]/y;
  const assignment = /\s*=[^=]/y;
  let bracketSearchFrom = 0;
  candidates.lastIndex = match.index;
  while (candidates.test(args)) {
    const start = candidates.lastIndex - 1;
    if (args[start] === '.') {
      field.lastIndex = start;
      if (field.test(args)) return true;
    } else if (start >= bracketSearchFrom) {
      // Only the first eligible '[' before a ']' can give a new answer.
      // Later '[' candidates see the same suffix, or have empty brackets.
      const close = args.indexOf(']', start + 1);
      bracketSearchFrom = close === -1 ? args.length : close + 1;
      if (close <= start + 1) continue;
      assignment.lastIndex = close + 1;
      if (assignment.test(args)) return true;
    }
  }
  return false;
}

/** C source pre-processing: neutralize `#ifdef __cplusplus` compat-guard
 * bodies (invisible to a C compiler; `extern "C" {` otherwise errors every
 * public header), blank declaration-markup macro calls and lone macro lines
 * (`REDIS_NO_SANITIZE("bounds")` before a definition, jemalloc's diagnostic
 * toggles — the same structural shapes the C++ side already blanks), recover
 * functions hidden behind a leading attribute macro (#1211), then — for
 * C-detected headers in CUDA projects (llm.c keeps `__device__` helpers and
 * kernel prototypes in plain `.h`) — the same content-gated CUDA blank as
 * C++. Offset-preserving. */
/**
 * Blank the argument list of a statement-level `MACRO( … );` call whose
 * arguments are designated initializers — betaflight's
 *
 *     RESET_CONFIG(pidProfile_t, pidProfile,
 *         .pid = { [PID_ROLL] = PID_ROLL_DEFAULT, … },
 *         .pidSumLimit = PIDSUM_LIMIT,
 *         …
 *     );
 *
 * tree-sitter-c has no rule for `.field = value` as a call argument. Even a
 * small statement-level `M(a, b, .x = 1, .y = { 1, 2 },);` with a trailing
 * comma recovers by extending the enclosing `function_definition` to EOF —
 * the next function vanishes and later ones nest under the first (#1729 —
 * 310 functions in 73 files on a betaflight tree, which name matching then
 * treated as unreachable closures). Emptying the argument list to spaces,
 * newlines kept, leaves `RESET_CONFIG(\n\n…\n);` — a call the grammar parses
 * cleanly — at the cost of the references inside the initializer, which the
 * broken parse was not yielding either. Statement-level only (`);` follows),
 * macro-cased name only, offsets preserved. Runs before the kernel route
 * point, so both the wasm and kernel C arms see the same bytes.
 */
export function blankCDesignatedMacroArgs(source: string): string {
  if (source.indexOf('=') === -1) return source;
  const rawStrings = maskCppRawStrings(source);
  source = rawStrings.source;
  const callEnd = macroCallEnds(source, false);
  let out: string[] | null = null;
  const re = /^[ \t]*([A-Z_][A-Z0-9_]*)\s*\(/gm;
  const statementEnd = /\s*;/y;
  let designatorMissEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const open = m.index + m[0].length - 1;
    const end = callEnd(open);
    if (end === 0) continue;
    const close = end - 1;
    // A nested call starts after '(' (an allowed designator boundary) and
    // closes earlier, so it cannot contain a designator missed by its parent.
    if (close <= designatorMissEnd) continue;
    statementEnd.lastIndex = end;
    if (!statementEnd.test(source)) continue;
    const args = source.slice(open + 1, close);
    if (!holdsCDesignator(args)) {
      designatorMissEnd = close;
      continue;
    }
    out ??= source.split('');
    for (let k = open + 1; k < close; k++) if (out[k] !== '\n') out[k] = ' ';
    re.lastIndex = close;
  }
  return rawStrings.restore(out ? out.join('') : source);
}

/**
 * Open up a `#if … #elif … #else … #endif` group whose branches are not
 * self-contained statements. tree-sitter-c keeps EVERY branch of a
 * conditional group and parses each as a run of block items, so a group is
 * only harmless when each branch is complete on its own. Three shapes in
 * real C are not, and each ends in a phantom function (K&R
 * `if(cond) { … }` reads as an implicit-int function definition named `if`,
 * and the extractor then files it — and every symbol after it — under the
 * enclosing function; 265 on a betaflight tree, #1729 follow-up):
 *
 *  - a branch that BEGINS with `else` — `} #ifdef X  else if (…) { … } #endif`
 *    (a conditional arm of an if-chain);
 *  - a branch that ENDS with a bare `if (…)` / `else if (…)` header whose
 *    body sits after the `#endif` (the ST HAL's per-device latency tables);
 *  - a branch whose braces do not balance — a function signature or a `{`
 *    that differs per configuration, with the body shared.
 *
 * The group's directive lines are blanked to spaces (newlines and `\r` kept,
 * so offsets survive). When every branch's braces and parentheses balance,
 * all branches stay, read in a row. Otherwise one branch stays verbatim and
 * the rest become spaces too, which is what the preprocessor would hand a
 * compiler for that configuration: the `#else` of a feature test, the first
 * branch of `#ifndef`, the live one of `#if 0` or `#if 1`. Groups whose
 * branches are whole statements — the vast majority — are untouched. This
 * pass edits directive lines on purpose, so it runs AFTER
 * `restoreDirectiveLines` (like the named-variadic pass).
 * Groups are handled innermost-first; an inner group inside a blanked branch
 * simply disappears with it.
 */
const C_COND_OPEN_RE = /^[ \t]*#[ \t]*(if|ifdef|ifndef)\b[ \t]*(.*)$/;
const C_COND_NEXT_RE = /^[ \t]*#[ \t]*(elif|else)\b/;
const C_COND_ENDIF_RE = /^[ \t]*#[ \t]*endif\b/;
export function blankCUnbalancedConditionalBranches(source: string): string {
  if (source.indexOf('#') === -1) return source;
  const lines = source.split('\n');
  // The same lines with comments and string / char literals as spaces: a `{`
  // in a block comment over several lines (Lua's `** {======` banners) or a
  // `#` line inside one is not code. Blanked along with `lines`, so an outer
  // group reads an inner one as collapsed.
  const masked = maskCppCommentsAndLiterals(source).split('\n');
  const stripCr = (l: string): string => (l.endsWith('\r') ? l.slice(0, -1) : l);
  // Code content of a line.
  const code = (k: number): string => stripCr(masked[k] as string).trim();
  const blank = (l: string): string => l.replace(/[^\r]/g, ' ');
  const blankLine = (k: number): void => {
    lines[k] = blank(lines[k] as string);
    masked[k] = blank(masked[k] as string);
  };
  // Directive line indices of each open group, innermost last.
  // `positive`: the group opens on a feature test (`#ifdef X`, `#if defined(X)`,
  // `#if X`), whose `#else` branch is the default build. `elseAt`: index into
  // marks of that `#else`, if any. `literal`: `#if 0` or `#if 1`.
  const stack: Array<{ marks: number[]; dead: boolean; literal: boolean; positive: boolean; elseAt: number }> = [];
  const directive: boolean[] = [];
  // Lines that continue the directive above them with a `\`.
  const continued: boolean[] = [];
  let changed = false;
  let continuation = false;
  for (let i = 0; i < lines.length; i++) {
    const line = stripCr(masked[i] as string);
    const isDirective: boolean = continuation || /^[ \t]*#/.test(line);
    directive[i] = isDirective;
    continued[i] = continuation;
    const wasContinuation = continuation;
    // Read on the raw line: a `\` that ends a line splices it even inside a
    // comment (a multi-line comment in a `#define` body), and masking would
    // hide it.
    continuation = isDirective && /\\\s*$/.test(stripCr(lines[i] as string));
    if (!isDirective || wasContinuation) continue;
    let m: RegExpExecArray | null;
    if ((m = C_COND_OPEN_RE.exec(line))) {
      const cond = (m[2] as string).trim();
      const dead = m[1] === 'if' && /^0\b/.test(cond);
      // `#if 1` is the other way round from `#if 0`: its first branch is the live one.
      const live = m[1] === 'if' && /^1\b/.test(cond);
      const positive = m[1] === 'ifdef' || (m[1] === 'if' && !dead && !live && !/^!/.test(cond));
      stack.push({ marks: [i], dead, literal: dead || live, positive, elseAt: -1 });
      continue;
    }
    const top = stack[stack.length - 1];
    if (!top) continue;
    if (C_COND_NEXT_RE.test(line)) {
      if (/^[ \t]*#[ \t]*else\b/.test(line)) top.elseAt = top.marks.length;
      top.marks.push(i);
      continue;
    }
    if (!C_COND_ENDIF_RE.test(line)) continue;
    stack.pop();
    top.marks.push(i);
    // Which branch survives: never `#if 0`'s; for a feature test with an
    // `#else`, the `#else` branch — the build without the feature is the one
    // that defines `main`, not `umain` (jq's `#ifdef WIN32`); otherwise the
    // first. A kept branch is verbatim; the others become spaces.
    const keep = top.dead ? 1 : top.positive && top.elseAt > 0 ? top.elseAt : 0;
    if (keep >= top.marks.length - 1) continue; // `#if 0` with nothing to keep
    let damaged = false;
    // Whether each branch's braces and parentheses balance on their own.
    let balanced = true;
    for (let b = 0; b < top.marks.length - 1; b++) {
      const body: string[] = [];
      for (let k = (top.marks[b] as number) + 1; k < (top.marks[b + 1] as number); k++) {
        if (directive[k]) continue; // a `\`-continued directive line
        const c = code(k);
        if (c) body.push(c);
      }
      if (body.length === 0) continue;
      const first = body[0] as string;
      const last = body[body.length - 1] as string;
      let depth = 0;
      let parens = 0;
      let dips = false;
      for (const l of body) {
        for (const ch of l) {
          depth += ch === '{' ? 1 : ch === '}' ? -1 : 0;
          parens += ch === '(' ? 1 : ch === ')' ? -1 : 0;
          if (depth < 0) dips = true; // closes a block it did not open (`} else if (…) {`)
        }
      }
      if (depth !== 0 || parens !== 0) balanced = false;
      damaged ||=
        depth !== 0 ||
        dips ||
        /^else\b/.test(first) ||
        // A fragment of an expression: `|| (h4 == NULL)` inside an `if (…)`,
        // `isEmpty(s) ||` before the rest of the condition.
        /^(\|\||&&|,|\)|:|\?)/.test(first) ||
        /(\|\||&&|,|\(|\?|:)$/.test(last) ||
        (/^(else[ \t]+)?if[ \t]*\(/.test(last) && /\)$/.test(last));
    }
    if (!damaged) continue;
    // A group on a flag whose branches each balance keeps them all: read in
    // a row they are still C (`} else if (a) {…} else if (b) {…}`, list
    // entries, `|| x || y`), and the parser needed only the directive lines
    // gone. Dropping one would lose real code of a build the project may
    // well use (betaflight's ENABLE_RESCUE_PLAN arms). A branch that opens or
    // closes more than it should, or a literal `#if 0` / `#if 1`, keeps one.
    const keepAll = balanced && !top.literal;
    for (let b = 0; b < top.marks.length - 1; b++) {
      const from = top.marks[b] as number;
      const to = top.marks[b + 1] as number;
      // The directive line (with its `\`-continuations), then — unless this
      // is the kept branch — the branch body.
      // Only its own `\` continuations: a `#define` or `#include` right under
      // it is a line of the branch, kept with a kept branch.
      for (let k = from; k < to && (k === from || continued[k]); k++) blankLine(k);
      if (b === keep || keepAll) continue;
      for (let k = from + 1; k < to; k++) blankLine(k);
    }
    blankLine(i);
    changed = true;
  }
  return changed ? lines.join('\n') : source;
}

function preParseCSource(source: string): string {
  const rawStrings = maskCppRawStrings(source);
  source = rewriteFoundationEnumMacros(rawStrings.source);
  const inner = blankCDesignatedMacroArgs(blankCKernelAnnotations(blankCCplusplusGuardBodies(source)));
  let blanked = blankCLeadingAttrMacros(
    blankLoneMacroLines(
      blankCStatementMacroCalls(
        blankCTrailingParamAttrMacros(
          blankCppAnnotationMacroCalls(
            rewriteCPrefixedDeclMacroInitializers(
              blankCFileScopePrefixedDeclMacros(
                blankCVaArgQualifiedTypeArgs(
                  blankCTypeKeywordArgs(
                    blankCParameterizedAnnotationMacros(
                      blankCAutoInference(blankCSandwichedAnnotations(inner))
                    )
                  )
                )
              )
            ),
            { keepCReturnTypes: true }
          )
        )
      )
    )
  );
  if (looksLikeCudaSource(blanked)) blanked = blankCudaConstructs(blanked);
  // The named-variadic `#define` pass and the conditional-group collapse run
  // AFTER the directive restore — they deliberately edit directive lines (see
  // their doc comments) — and BEFORE the raw-string restore: both are
  // length-preserving, and the collapse must count braces with raw-string
  // bodies still masked.
  return rawStrings.restore(
    blankCUnbalancedConditionalBranches(
      blankCNamedVariadicDefineDots(restoreDirectiveLines(source, blanked))
    )
  );
}

/** A constructor prototype carries defaults even when its body is in another file. */
export function isCppConstructorDeclaration(node: SyntaxNode): boolean {
  if (node.type !== 'declaration' || getChildByField(node, 'type')) return false;
  const owner = node.parent?.parent;
  if (!owner || !['class_specifier', 'struct_specifier', 'union_specifier'].includes(owner.type)) return false;
  const declarator = getChildByField(node, 'declarator');
  return declarator?.type === 'function_declarator'
    && getChildByField(declarator, 'declarator')?.text === getChildByField(owner, 'name')?.text;
}

export const cppExtractor: LanguageExtractor = {
  // Recover macro-annotated class/struct definitions (`class MYMODULE_API Foo : Base`,
  // #1061/#946) and macro-prefixed functions (`FORCEINLINE FString Foo()`, #1093
  // follow-up) that tree-sitter otherwise misparses.
  preParse: preParseCppSource,
  // Universal net for any macro the curated blank list misses.
  recoverMangledName: recoverMangledCppName,
  functionTypes: ['function_definition'],
  classTypes: ['class_specifier'],
  // A bodiless `class_specifier` is a forward declaration (`class Foo;`) or an
  // elaborated type reference, not a definition. Skip it so dozens of forward
  // decls across headers don't mint phantom `class` nodes that crowd out — and
  // get picked as the blast-radius representative over — the single real
  // definition, exactly as bodiless struct/enum specifiers are already skipped. (#1093)
  skipBodilessClass: true,
  // `function_definition` covers inline / out-of-line bodies; `field_declaration`
  // covers pure-virtual methods (`virtual int read(int key) = 0;`), which have no
  // body and would otherwise mint no node — so calls through the abstract base and
  // cpp-override synthesis had nothing to attach to (#1727). classifyMethodNode
  // keeps ordinary data members / prototypes on the children-walk path.
  methodTypes: ['function_definition', 'field_declaration'],
  classifyMethodNode: (node) => {
    if (node.type !== 'field_declaration') return 'method';
    return isCppPureVirtualMethodDecl(node) ? 'method' : 'skip';
  },
  isAbstract: (node) => (isCppPureVirtualMethodDecl(node) ? true : undefined),
  interfaceTypes: [],
  structTypes: ['struct_specifier'],
  // C++ unions additionally carry member functions, which extract through the
  // same aggregate-body walk as structs while preserving their distinct kind.
  unionTypes: ['union_specifier'],
  enumTypes: ['enum_specifier'],
  enumMemberTypes: ['enumerator'],
  typeAliasTypes: ['type_definition', 'alias_declaration'], // typedef and using
  importTypes: ['preproc_include'],
  callTypes: ['call_expression'],
  variableTypes: ['declaration'],
  nameField: 'declarator',
  bodyField: 'body',
  paramsField: 'parameters',
  resolveName: (node, source) =>
    extractCppQualifiedMethodName(node, source) ?? unnamedTypeVariableName(node, source) ?? cppWrittenClassParts(node, source)?.at(-1) ??
    cppSpecializedFunctionName(node, source),
  getDeclarationWrapper: (node) => definingDeclaration(node) ?? undefined,
  getReceiverType: extractCppReceiverType,
  getClassScope: (node, source) => cppWrittenClassParts(node, source)?.slice(0, -1).join('::') || undefined,
  getReturnType: extractCppReturnType,
  // Constructors (definitions and class-body declarations) carry their
  // parameter list as the signature; a trailing semicolon marks a prototype, so a local `T obj(args)` can be matched
  // to the one overload with a compatible arity (#1839). Macro-shaped
  // definitions whose real name was recovered from an argument are excluded:
  // their "parameters" are macro arguments. Mirrored in the kernel.
  getSignature: (node, source) => {
    if ((node.type !== 'function_definition' && !isCppConstructorDeclaration(node)) || getChildByField(node, 'type')) return undefined;
    if (recoverCppMacroDefinedName(node, source)) return undefined;
    const declarator = getChildByField(node, 'declarator');
    const parameters = declarator && getChildByField(declarator, 'parameters');
    return parameters ? getNodeText(parameters, source) + (node.type === 'declaration' ? ';' : '') : undefined;
  },
  getVisibility: (node) => {
    // Check for access specifier in parent. The answer is the parent's, so
    // it is read once for each parent and kept: read again for every member,
    // a file of twenty thousand functions spent a minute on it, each one
    // reading every sibling it has.
    const parent = node.parent;
    if (!parent) return undefined;
    const tree = node.tree;
    let seen = CPP_VISIBILITY_SEEN.get(tree);
    if (!seen) CPP_VISIBILITY_SEEN.set(tree, (seen = new Map()));
    if (seen.has(parent.id)) return seen.get(parent.id);
    let found: 'public' | 'private' | 'protected' | undefined;
    for (let child = parent.firstChild; child && !found; child = child.nextSibling) {
      if (child.type !== 'access_specifier') continue;
      const text = child.text;
      if (text.includes('public')) found = 'public';
      else if (text.includes('private')) found = 'private';
      else if (text.includes('protected')) found = 'protected';
    }
    seen.set(parent.id, found);
    return found;
  },
  resolveTypeAliasKind: (node, _source) => {
    // C++ typedef: `typedef enum { ... } name;`, `typedef struct { ... } name;`,
    // or `typedef union { ... } name;` — see the C extractor.
    for (const child of namedChildrenOf(node)) {
      if (!child) continue;
      if (child.type === 'enum_specifier' && getChildByField(child, 'body')) return 'enum';
      if (
        child.type === 'struct_specifier' &&
        getChildByField(child, 'body')
      )
        return 'struct';
      if (child.type === 'union_specifier' && getChildByField(child, 'body')) return 'union';
    }
    return undefined;
  },
  isMisparsedFunction: (name, node) => {
    // C++ macros like NLOHMANN_JSON_NAMESPACE_BEGIN cause tree-sitter to misparse
    // namespace blocks as function_definitions (e.g. name = "namespace detail").
    // Also filter C++ keywords that tree-sitter occasionally misinterprets as
    // function/method names (e.g. switch statements inside macro-confused scopes).
    if (name.startsWith('namespace')) return true;
    const cppKeywords = ['switch', 'if', 'for', 'while', 'do', 'case', 'return'];
    if (cppKeywords.includes(name)) return true;
    // `class MACRO Name : public Base { … }` misparses to a function_definition
    // named after the class. `blankCppExportMacros` (preParse) recovers the
    // common ALL-CAPS export-macro shape; this drop is the fallback for any
    // residual misparse it doesn't blank — still no phantom function (#1061/#946).
    return isMacroMisparsedTypeDecl(node);
  },
  extractImport: (node, source) => {
    const importText = source.substring(node.startIndex, node.endIndex).trim();
    // C++ includes: #include <iostream>, #include "myheader.h"
    const systemLib = node.namedChildren.find((c: SyntaxNode) => c.type === 'system_lib_string');
    if (systemLib) {
      return { moduleName: getNodeText(systemLib, source).replace(/^<|>$/g, ''), signature: importText };
    }
    const stringLiteral = node.namedChildren.find((c: SyntaxNode) => c.type === 'string_literal');
    if (stringLiteral) {
      const stringContent = stringLiteral.namedChildren.find((c: SyntaxNode) => c.type === 'string_content');
      if (stringContent) {
        return { moduleName: getNodeText(stringContent, source), signature: importText };
      }
    }
    return null;
  },
};
