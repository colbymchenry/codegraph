# GDScript kernel port — the bug-for-bug checklist

**Status: PORTED AND ROUTED BY DEFAULT (2026-12-19); walker and gates below.**
Survey basis: every TS-side branch a `.gd` file exercises, with file:line
anchors as of **`dad63573`** (the GDScript work on main, before the port).
Brought up to **`2285fef9`** (#3225's later GDScript work: `_init`, parameter
defaults, typed collections, reassignment, type tests, Callables and named
calls, builtins, annotations as decorators) on 2026-12-28: the dispatch, the
hook's members, `expression` and the receiver sections are of that revision;
`bindingOf` is of `6dfdbf13` (a parameter of `_init` is a binding, Q7).
Extraction-behavior claims were checked against the wasm extractor (the
parity suite `__tests__/kernel-gdscript-parity.test.ts` and probes of the
built `dist/` extractor), not derived from code reading alone. Read WITH
`docs/design/rust-kernel-migration-plan.md` (§0a recipe, §4 tracker row
"gdscript", §5 gates), the GDScript section of
`docs/design/kernel-error-trees.md`, and the precedents
`nix-kernel-port-checklist.md` and `r-kernel-port-checklist.md` (languages
that work through the `visitNode` hook).

The Godot text resources a project holds beside its scripts (`.tscn`, `.tres`,
`project.godot`) are a document kind, not a grammar language: their reader is
`codegraph-kernel/src/doc/godot.rs`, described in
`docs/design/kernel-documents.md` (Godot resources results).

**Blocking findings: none.** Three structural facts shape everything:

1. **GDScript is a hook language.** `languages/gdscript.ts` (377 lines) leaves
   `importTypes`, `callTypes` and `variableTypes` empty on purpose (the generic
   call walk would lose the receiver and read `emit` and `connect` as calls,
   gdscript.ts:277-284). The `visitNode` hook (:293-375) claims the script
   (`source`), `class_definition`, `class_name_statement`, `extends_statement`,
   `signal_statement` / `variable_statement` / `const_statement`,
   `enum_definition`, and the three expressions `get_node`, `call` and
   `attribute` (`expression`, which is also `visitBodyNode`). Of the
   generic ladder only `function_definition` and `constructor_definition` are
   live (`functionTypes` and `methodTypes`); `classTypes: ['class_definition']` is reached only from a
   body, since the hook claims every class the declaration walk meets.
2. **GDScript is in none of the cross-cutting language sets**: not in
   `VALUE_REF_LANGS` (tree-sitter.ts:966), `STATIC_MEMBER_LANGS` (:413),
   `TYPE_ANNOTATION_LANGUAGES` (:9095), no `FN_REF_SPECS` key, not in
   `COMMONJS_LANGUAGES`, no kind in `INSTANTIATION_KINDS` (:440). Value
   references, function-as-value capture, static member reads, type
   annotations, CommonJS requires and instantiation kinds are dead and stay
   dead. No `preParse`, no package, no file docstring.
3. **Grammar prep is route B with no regeneration**: upstream checks in its
   generated `parser.c` (ABI 14), and the shipped wasm is a straight compile of
   the same files (`docs/grammars/tree-sitter-gdscript.md`).

Error incidence on the gate repos is 0% / 0.40% / 0.43% (§Error incidence).
GDScript entered the kernel on error-tree policy `All` (§Why `All`).

## Grammar prep (route B — vendored C, no wasm change)

`.gd` → `gdscript` (grammars.ts EXTENSION_MAP). No content sniffing, no
dialect, no preParse.

- **Provenance:** PrestonKnopp/tree-sitter-gdscript @
  **`8ecb27ed77c09edd7cca123bbecebd44930b765c`** (MIT), unpatched; upstream's
  checked-in `src/parser.c`, `src/scanner.c` and `src/tree_sitter/*.h`, byte
  for byte, under `codegraph-kernel/grammars/gdscript/`:
  `parser.c` `48a64c3b52b48dc544be2625c6f4b2f007d52075339a24ea95c3cbde4afb0922`,
  `scanner.c` `175188924474f3265c49ac364695036136eb69ced21ac5e6a23e3a9d9c4a2e75`.
  crates.io `tree-sitter-gdscript` 6.1.0 is 13 commits older (no unicode
  identifiers, no inline-`if` lambdas, no annotated-`const` fix) and is not
  used.
- **Fingerprint:** ABI 14, 2,232 states, 226 symbols, 111 tokens, 13 external
  tokens, 18 fields. `kernel-grammar-parity` compares the ABI and the
  node-kind and field tables with the wasm's.
- **The scanner asks the platform nothing**: indentation, newlines, strings and
  the bracket state compare the lexer's characters with ASCII; identifier
  characters come from a table in `parser.c`. So a native tree is the wasm's on
  any text, which is what policy `All` needs.
- **Build:** `codegraph-kernel/build.rs` compiles the two C files; two upstream
  scanner warnings (an unused variable `within_brackets`, an unused function
  `delimiter_string`) are silenced for this grammar only.

## Architecture decisions

1. **No preParse, no POST_PASSES.** `preParsedSource` is identity;
   `tryKernelExtractRaw` stays eligible.
2. **No framework resolver reads the tree.** The signal pass (`<signal>.emit`
   / `<signal>.connect` paired with the handlers a connect files), the
   `$::Scene::Node` path references and the scene/script bindings all run
   after extraction on stored rows; the walker only has to emit the same rows.
3. **One walker module** `codegraph-kernel/src/gdscript.rs`: the file node,
   ONE `visit` implementing `dispatchNode`'s hook-first rule, the hook, the
   body walk, `extractFunction` / `extractMethod` / `extractClass` as they run
   for GDScript, and `expression` shared by both walks.
4. **Parents are read once, not asked for.** Receiver typing (`bindingOf`,
   `narrowedType`, `isReassigned`, `enclosingClass`) climbs `.parent` from
   any node of the file, an assignment far from the walk included; native
   `Node::parent()` re-descends from the root. The walker reads every node's
   parent once, before the walk (`parents`, by node id), so a climb is a
   lookup per step. Identical answers: a parent is the nearest visible
   ancestor on both sides. The reference's caches are kept too: every
   assignment of the file by name, gathered once (`assignmentsByTree`), and
   the bindings being typed (`typingBindings`), both by node id.
5. **The `super` owner is the stack top.** The reference finds it with
   `ctx.nodes.find(id === top)` (gdscript.ts:217), a scan of every node made
   so far for every `super(...)`; the walker keeps the top's kind and name on
   its own scope stack.
6. **JS string semantics, ported** (§Text semantics).
7. **A tree with an error is read, not deferred**: policy `All` in
   `tree::policy_for` (§Why `All`).

## Why `All`, and not `Defer`

Every other language of the kernel reached a tree with errors in two steps:
it shipped on `Defer` (a broken file returns `defer:` and the wasm reads it),
then moved to `Ascii` or `All` once its walker had been checked against the
reference on trees with errors (`kernel-error-trees.md`, the recipe at its
end). GDScript went straight to `All`, for three reasons:

- **The test suite forbids a shipped `Defer`.** Section 3 of
  `__tests__/kernel-error-tree-parity.test.ts` lists the policy every language
  ships with, and its last test asserts that none is `defer`
  (`no language ships on Defer, and an id the table does not know is on
  Defer`). A new language on `Defer` fails it; the only legal start is a
  checked walker on `All` or `Ascii`.
- **`All` is safe for this grammar.** The scanner asks the platform nothing
  (above), so the UTF-16 tree `tree::parse` hands the walker on a text with an
  error is the wasm's tree, whatever characters it holds; `Ascii` would only
  defer a broken file outside ASCII for no reason.
- **Parity on trees with errors was proven before the policy line landed.**
  The walker was written against every path of `gdscript.ts`,
  `tree-sitter.ts` and `tree-sitter-helpers.ts` a GDScript node reaches, with
  the reference's fallbacks (an empty name is no node, `extractName`'s
  identifier fallback, a missing field is absent, an `ERROR` node is walked
  as any node no hook claims), and checked by sweeps: every `.gd` file of the
  three gate repos (760, 3 with an error tree), then `--damage 15 --scramble 70`
  with seeds 101 and 202 (130,720 compares, 114,463 on a tree with an error),
  earlier rounds with seeds 11 and 23 (20,742 compares, 13,869 on a tree with
  an error): 0 differences, 0 kernel failures, 0 timeouts. Twelve error
  shapes are pinned in section 2y of the error-tree test, LF and CRLF, with the
  parse warning of a file whose tree gave no symbol. No GDScript file defers
  for a parse error; any deferral is a walker-bug signal (or the depth guard).

`kernel-error-trees.md` still says, in "What still defers" and in the recipe's
heading, that a language added later starts on `Defer`; the test above says it
cannot ship there. GDScript follows the test.

## The dispatch — what runs for GDScript

`visitNode` → `dispatchNode` (tree-sitter.ts:1751). For EVERY node: the hook
first; a claimed node returns. Unclaimed: every ladder row tests an empty list,
an absent optional hook, a language gate or a kind this grammar lacks, except
`function_definition` and `constructor_definition` (`func _init()`, named
`_init` by `resolveName`): `extractMethod` (:3056) when the stack top is
class-like (`class`, `struct`, `union`, `interface`, `trait`, `enum`,
`module`, `enum_member`), `extractFunction` (:2484) otherwise. Everything else:
named children in order, comments included.

The script's own class is on the stack under every top-level declaration, so
a top-level `func` is a method, and so is a `func` of an inner class. A
`function` is made by the body walk (a named function nested in a body or an
accessor block), and by the declaration walk only where the top is not
class-like: every top-level `func` of a script whose class has no name (Q4).

`visitFunctionBody` (:8254) for GDScript: `visitBodyNode` (= `expression`)
runs on every node first and its answer only skips the generic call handling,
which is empty here; then a NAMED `function_definition` or a
`constructor_definition` is a function of its own (`extractFunction`), a
`class_definition` is the generic `extractClass`
(:2964), whose body goes back to the declaration walk; every other node's
named children are walked. The grammar lets a body hold any statement a script
holds, so both are reachable on clean trees (pinned: `with_nested` in
`torture.gd`, `_init` in `torture_receivers.gd`'s `with_nested`).

Parameter defaults (`visitParameterDefaults`, TS/JS and GDScript only): in
`extractFunction` and `extractMethod`, once the function is on the stack and
only when it has a body, each `default_parameter` /
`typed_default_parameter` child of a `parameters` field files its `value`
through the body walk (`func f(a = make(), b := Wall.new())`); a function
named `<anonymous>` walks them in the enclosing scope before its body.

`extract()` wrap: file node (id `file:<path>`, name `path.basename(path)`
(Q6), qualifiedName the path, endLine the count of `\n` plus
one, columns 0, `isExported: false`), the walk, and the parse warning
`parse produced no symbols (tree has errors)` when the tree has an error and
no node but the file node was made. No end-of-file emission: nodes, edges and
refs are each strictly walk-ordered.

## The visitNode hook — reproduction semantics (gdscript.ts:634-721)

- **`source`** (:294-309): the script is a class named by `class_name`'s
  `name` field, else `path.posix.basename(filePath, path.posix.extname(filePath))`
  (`/` only; `dir/.gd` → `.gd`, `a/..gd` → `.`, `/` → empty, so no class);
  `isExported` = has `class_name`; signature = the text of the first top-level
  `extends_statement`, else of one inside `class_name_statement` (Godot 3's
  `class_name X extends Y`). Its children are walked inside its scope.
- **`class_definition`** (:310-322): nothing at all without a `name` field
  (not even its body). Signature = the `extends` field's text; the `extends`
  child is walked (an `extends` ref), then the body's children.
- **`class_name_statement`**: its children are walked (the Godot 3 `extends`
  inside it gives the ref).
- **`extends_statement`** (`baseName`, :42-48): a `string` child gives its
  `stringValue` (an incomplete literal gives no ref); else a `type` child's
  text with a leading quoted run unquoted
  (`"res://base.gd".Inner` → `res://base.gd.Inner`).
- **`signal_statement` / `variable_statement` / `const_statement`**
  (:332-357): kind `property` when a `setget` field is present, `constant` for
  `const`, `field` otherwise; signature = the statement's text up to the first
  `\r?\n`; decorators = `signal` for a signal, then the named children of
  each `annotations` child by name (their text up to the first `(`,
  `trim()`med, empty ones dropped: `@export_range(0, 10)` is
  `@export_range`); `isStatic: true` with a `static_keyword` child, absent
  otherwise; returnType =
  `loadedPath(value) ?? bindingType(node)` when non-empty (below). The `value`
  is walked by the body walk in the enclosing scope (`walkInitializer`), then,
  for a property, each `setter` / `getter` child files a `function_ref` with
  its text, and the accessor block is body-walked with the property as the
  stack top.
- **`enum_definition`** (:358-369): an `enum` node when named (scope pushed);
  each body member with a `left` field is an `enum_member` with its whole text
  as signature, made under whatever is on top (an anonymous enum's members
  belong to the class).
- **The three expressions**: claimed in the declaration walk too; their
  children are walked again by the declaration walk.

## `expression` — the call forms (gdscript.ts:486-600)

- **`get_node`** (`$Panel/Label`, `$"E/F"`, `%Unique`): the text without a
  leading `$` and without any quote, then `addNodePathRef`: `trim()`, every
  `%` removed, split on `/`, empty, `.` and `..` segments dropped,
  `references $::A::B`.
- **`call` with an identifier callee** (any other callee: claimed, nothing
  filed):
  - `preload` / `load` of a complete literal: an `import` node named by the
    path (signature = the call's text), `imports` from the stack top, and a
    second `imports` from the file node when the top is not the file
    (pinned: `res://scenes/level.tscn` twice). An empty literal makes nothing.
  - `get_node` / `get_node_or_null` / `has_node` with a non-empty literal: a
    node path reference.
  - `emit_signal` / `connect` with a non-empty literal first argument:
    `references &<sig>.emit` / `&<sig>.connect` (`addNamedSignalUse`: a
    signal a string names is `&name`); `connect` then files its handlers
    (`addConnectHandlers`) whatever its first argument is.
  - `super(...)`: `calls super.<method>` when the stack top is a method,
    nothing otherwise.
  - `Callable(...)`: a `function_ref` to `callableMethod` of the call, when
    it names one (`Callable(o, "m")` holds o's method m wherever it is
    written).
  - `call` / `call_deferred` / `callv` whose first argument is a string that
    `namedCall` reads as a method name (`/^[\p{L}_][\p{L}\p{N}_]*$/u`):
    `calls <string>` (`call("_go")` is `calls _go`).
  - any other name not in `GDSCRIPT_BUILTIN_CALLS` (Godot 4's Variant types,
    the `@GlobalScope` and `@GDScript` functions): `calls <name>`; a
    builtin's name files nothing (`print(1)`, `Vector2()`), `self.print(1)`
    stays a call on self.
- **`attribute`** (`a.b()`, `a.b.c()`): for each `attribute_call` child at
  index `i ≥ 1` whose method is an identifier, the receiver is child 0;
  `held = callableUse(name)` (`bind` → `function_ref`; `call`,
  `call_deferred` → `calls`; `callv` → `calls` with one argument that is no
  string) and `named = namedCall(name)`; `addNamedCall(on)` files
  `calls <on>.<named>` when both are known. Then, in order:
  - `held`, `i ≥ 2` and the link before an identifier (`a.b.m.bind(x)`,
    `service.undo.call()`): `<chainType(children, i - 1)>.<link>` with
    `held`, then `addNamedCall(chainType(children, i))`; done;
  - `owner = receiverName(...)`. With no owner (not an identifier: `a()`,
    `a[0]`, `$X`) or `i > 2`: a `connect` files only its handlers, a named
    call `addNamedCall(chainType(children, i))`, an `emit` nothing, any other
    method `addChainCall` with `chainType(children, i)`; done;
  - `i == 1`, `held`, the owner is the receiver's own text and not `self` /
    `super` (no binding typed it: a method held as a Callable,
    `_changed.call_deferred()`, `_go.bind(1)`): `<receiver text>` with
    `held`, then `addNamedCall(receiver text)`;
  - a named call: `addNamedCall` on the owner at `i == 1`, else on
    `chainType(children, i)` (`service.child.call("undo")` is
    `calls Service.child.undo`);
  - `rpc` / `rpc_id`: `calls <owner>.<child 1 text>` at `i > 1`; at `i == 1`
    `calls <receiver text>` unless a binding of that name is in view;
  - `i == 1`, `emit_signal` / `connect` with a non-empty literal:
    `addNamedSignalUse(owner, literal)`: `&<literal>` on `self`, else
    `<owner>.&<literal>`; a connect files handlers;
  - `emit` / `connect`: the signal is the owner at `i == 1`, else
    `<owner>.<child 1 text>`, skipped for a connect of three or more arguments
    (`Object.connect`); a connect files handlers;
  - `i == 1`: `addChainCall` with the owner;
  - otherwise (`i == 2`): `addChainCall` with `chainType(children, 2)`, so
    `a.b.emit_signal("x")` is `calls A.b.emit_signal` and
    `Outer.Inner.new()` is `instantiates Outer.Inner`.
- **`addChainCall(call, name, receiver)`**: nothing for a null or empty
  receiver; `new` is `instantiates <receiver>`, anything else
  `calls <receiver>.<name>`, at the `attribute_call`'s position.
- **`addConnectHandlers`**: a literal first argument or three or more
  arguments → the handler is argument 1; otherwise argument 0, and argument 1
  too unless it is an `integer` or its text holds `\bCONNECT_`.
  **`addHandlerRef`**: `self` followed by a literal is Godot 3's
  `(sig, self, "m")`; otherwise `callableMethod` (below). A `function_ref` at
  the connect's own position.

## Receivers and binding types (gdscript.ts:75-420)

`receiverName(receiver, at)`: not an identifier → none; `self` / `super` as
they are; else `narrowedType(name, at)` when it gives a type; else the binding
`bindingOf(name, at)` finds: none → the name itself (a global class or
autoload); a `for_statement` → its explicit `type` (`writtenType`), else the
collection's `expressionType` with `[*]` appended (an Array's element, a
Dictionary's key: `Array[Wall][*]`), an empty type kept as it is; anything
else → its `bindingType`.

`bindingOf(name, at)`: climb from `at`'s parent:

- a `for_statement` whose `left` is the name: that statement;
- a `function_definition`, `constructor_definition` or `lambda` whose
  parameter is the name (the parameter itself when an `identifier`, else its
  first identifier child): that parameter;
- a `body`, `class_body` or `source`: its children from the last, skipping in
  a `body` those that start at or after `at`; a `const_statement`, or a
  `variable_statement` until a class has been passed, named so;
- a `class_definition` sets "past a class" (an inner class sees its outer
  classes' constants, not their fields).

`bindingType(node)`: a `type` field of kind `type` → `writtenType` (the text
without JavaScript `\s`, so `Dictionary[String,  Wall]` is
`Dictionary[String,Wall]`); no `value` field, or the binding already being
typed (`typingBindings`, by node id: `var a = b.f()` and `var b = a.g()` read
each other) → none; else what the value makes, `loadedPath(value) ??
expressionType(value, at = the binding)` (an empty literal is `""`, kept).
A plain `=` (no `inferred_type`) on a `variable_statement` or a parameter
leaves the binding open: when what it makes is non-empty and `isReassigned`,
it is a Variant (none). `:=` fixes it, and a `const_statement` is never open.

`isReassigned(binding, made)`: the binding's name (a parameter's identifier
child, else the `name` field), its scope (a member's: the class it is in, a
class_definition or the source; a parameter's: its function; a local's: its
block) and every assignment of the file to that name (`assignmentsTo`: every
`assignment` and `augmented_assignment` whose `left` is the identifier or
`self.<identifier>`, gathered once per tree, depth first from the root, the
last child first). An assignment counts when it lies in the scope (from the
binding's end, or the class's start for a member), is not `self.x` for a
local or a parameter, is in the member's own class, and, written `x = v`, is
of what `bindingOf` finds there. A counted `+=` reassigns; otherwise a value
that is not `null` and whose `expressionType` is not `made` does.

`narrowedType(name, at)`: climb from `at`; a `function_definition`,
`constructor_definition`, `lambda`, `class_definition` or `source` ends it
(none). In a `body`: the `if_statement`s ending before the climbed node, the
nearest first, whose branch (comments dropped) ends in `return`, `break` or
`continue` and has no `alternative`: the first whose condition, taken false,
tests the name (`testedType`) and declares it as `at` does (`bindingOf` of the
condition, by node id; none and none are the same); then, when the body is the
`body` of an `if_statement` or `elif_clause`, its condition taken true. A type
found is returned unless the name is assigned between the condition's end and
`at`'s start (`assignedBetween`), in which case the answer is none.

`testedType(test, name, holds)`: parentheses unwrapped; `not` / `!` turns
`holds` about; an `and` / `&&` while holding and an `or` / `||` while not try
the left side, then the right (`??`: an empty type is an answer); else a
`binary_operator` whose first `op` child is `is`, `not` among the ops exactly
when it does not hold, the left the identifier `name` and the right an
identifier or an attribute of identifiers: the right's text.

`castType(node)`: parentheses unwrapped (`namedChild(0)`), then a
`binary_operator` whose `op` field is `as` with a `right` that is an
`identifier` or an `attribute` of identifiers only (`Types.Inner`): its text.
`o as Array[int]` names nothing.

`expressionType(node, at)`: an identifier → `receiverName`; a `call`: a
non-empty `loadedPath` (the file is the receiver: `preload("x.gd").new()`,
`preload("x.tscn").instantiate()`), else, with an identifier callee other than
`super` and the builtins (`GDSCRIPT_BUILTIN_CALLS`, `preload` and `load`
among them), `self.<callee>()`; an `attribute` → `chainType(children,
children.length)`; a `subscript` → its collection's type with `[]` (an empty
one kept); else `castType`, and, when that is empty or null on a
`parenthesized_expression`, the type of what the parentheses hold.

`chainType(children, end, at)`: null when `end - 1 > MAX_CHAIN_LINKS` (3);
else the head's `expressionType`, then for each child before `end` while the
type is truthy, an identifier appends `.<name>`, an `attribute_call` with the
identifier method `new` nothing (the instance's type is the class it is called
on), one with another identifier method `.<method>()`, an
`attribute_subscript` with an identifier `.<field>[]`, anything else gives
null. So `play.battle.plan()` is `calls Play.battle.plan`,
`Battle.new().plan()` `calls Battle.plan`, `_make().plan()`
`calls self._make().plan`, `walls[0].fire()` `calls Array[Wall][].fire`,
`self.walls[0].fire()` `calls self.walls[].fire`, and `a.b.c.d.e()` (four
links) nothing. An empty head stops the loop and is returned, and
`addChainCall` drops it.

`callableMethod(node)`: an identifier → its name unless `bindingOf` finds a
binding of it (a parameter, a `for` variable or a binding in view holds a
value, not a method); an `attribute`, its last child a `bind` / `unbind`
call dropped: its last member read must be an identifier, alone →
`callableMethod` of it, else `chainType` of the links before it with
`.<member>` (`self.m` → `self.m`, `s.undo` → `Service.undo`); a call whose
callee's text is `Callable` with a target and a non-empty string: `self` →
the string, else the target's `expressionType` with `.<string>`.

Recursion: `receiverName` → `narrowedType` / `bindingType` →
`expressionType` / `isReassigned` → `chainType` → `expressionType` /
`receiverName`, bounded by the bindings being typed and the climb to earlier
statements; each recursive function carries `stack_guard!` as every recursive
walker function does.

## Text semantics

- **`stringValue`** (:10-20): `/^[&^]?(["'])([^\r\n\\]*?)\1$/` over a
  literal node's text: an optional `&` or `^`, one quote kind, no `\r`, `\n`
  or backslash inside, the lazy body still reaching the end (so `"a"b"` is
  `a"b`, and a triple-quoted `"""t"""` is `""t""`). `U+2028` / `U+2029` are
  allowed inside. Which nodes it reads: a `string` and a StringName
  `string_name` (`&"x"`, `&'x'`) everywhere; a NodePath `node_path` (`^"x"`)
  only where a node path is read — the first argument of `get_node`,
  `get_node_or_null` and `has_node` (the reference's `nodePath = true`, the
  walker's `literal_value(node, true)`). So `emit_signal(&"x")` references
  `&x.emit`, `obj.call(&"m")` names `m` like `obj.call("m")`,
  `Callable(self, &"m")` in a `connect` names the handler `m`, `get_node(^"A/B")` and
  `get_node(&"A/B")` reference `$::A::B`; `emit_signal(^"x")` names no signal
  and `obj.call(^"m")` names no method, `calls <owner>.call`. `baseName`
  still reads only a `string` child (an `extends` path is never a
  StringName). Pinned in `torture.gd`'s `string_names`.
- **JavaScript `.`** excludes `\n`, `\r`, `U+2028`, `U+2029`: the leading
  quoted run of `baseName`.
- **`\p{L}` and `\p{N}` follow the running Node** (`namedCall`'s
  `/^[\p{L}_][\p{L}\p{N}_]*$/u`, docs/design/kernel-js-semantics.md): ASCII
  is decided in place; outside it `\p{L}` and `Nd` are read from the
  runtime's tables (`jsunicode`). A character those leave open (not a letter
  and not a decimal digit past the first place, where `No` / `Nl` would still
  match, or any character outside ASCII when the runtime has no table) defers
  the file, `named-call-character` (below), unless an ASCII character the
  pattern refuses already decides the string.
- **JavaScript `trim()` and `\s`** (U+FEFF in, U+0085 out): `addNodePathRef`,
  the docstring cleaner, the decorator name, an annotation's name,
  `writtenType` and a function's returnType (`js_trim`, `is_js_space`).
- **`\b` and `\w` are ASCII**: `\bCONNECT_` (`XCONNECT_A` is no flag).
- **Signatures split on `\r?\n`**: a lone `\r` is no line end there, so a
  member signature in a lone-CR file runs on past its line; tree-sitter starts
  a row only at `\n` too, and the file node counts `\n`.
- **Columns and end columns are UTF-16 units** (`col16`); slices are byte
  ranges of the tree's own nodes, so no slice cuts a character.

## Declarations made by the shared code

- **Name** (`extractName`, tree-sitter.ts:120): the `name` field's text (an
  empty one, a zero-width MISSING node, makes no node), else the first
  `identifier` / `type_identifier` / `simple_identifier` / `constant` child,
  else `<anonymous>`; a `constructor_definition` is `_init` before all of
  them (`resolveName`). A `function` named `<anonymous>` is not made and its body
  is body-walked in the enclosing scope; a `method` named `<anonymous>` is
  made. In a body, an unnamed or `<anonymous>` `function_definition` is walked
  as any node.
- **Signature** (`getSignature`): the `parameters` text plus
  ` -> <return_type text>`; absent without parameters.
- **returnType** (`getReturnType`): on a function and a method, the
  `return_type` field's text without JavaScript `\s` (`Variant`,
  `Dictionary[String,int]` for `Dictionary[ String, int ]`), absent
  without one and for `void`. `returnField` otherwise only feeds type annotations, dead here. A
  member's returnType is its script or binding type (above).
- **isStatic**: a `static_keyword` child; written on every function and
  method, `false` included.
- **Docstring**: the comments before the declaration, stepping over
  `annotation` siblings (`docstringStepOverTypes`), cleaned by the shared
  cleaner, which strips one `#`: `## doc` is `# doc`, `# doc` is `doc`
  (pinned: `BodyClass`).
- **Decorators** (`extractDecoratorsFor`): decorator-shaped direct children
  (none in this grammar), then the `annotation` siblings before a function or
  a body class, **nearest first**, up to the first other sibling; each files
  `decorates` from the declaration with the annotation's name (the part after
  the last `.` or `::`, cut at `<`). `@rpc` on a method decorates it;
  `@export` / `@onready` on a variable decorate nothing (the hook makes the
  variable, not `extractDecoratorsFor`).
- **Node ids** (`NodeIdAllocator`): `generateNodeId(path, kind, name, line)`,
  and a later same-id node at another column gets `:<column>`.
- **qualifiedName**: the stack's names joined `::`, the file skipped.

## Quirks preserved (bugs to fix on both sides later, never in the port)

- **Q2 — an empty literal stops the `??`.** `loadedPath(value) ??
  bindingType(node)` gets `""` from `preload("")`, which is not null, so
  `bindingType` never runs: `var x: Foo = preload("")` has no returnType, not
  `Foo` (pinned: `EMPTY`). Receiver typing calls `bindingType` directly and
  still reads `Foo` (`a.go()` is `calls Foo.go`).
- **Q3 — gone.** `obj.call("m")` now names `m` (`namedCall`); a string that
  is no method name (`call("not a name")`, `call("")`) still files
  `calls call`.
- **Q4 — a script whose class has no name.** The path `/` (or an empty one)
  gives `basename` nothing, so no script class is made; its top-level
  functions are then `function`s, and a broken file of that path gets the
  parse warning.
- **Q5 — annotations decorate only what the shared code makes.** `@export`,
  `@onready`, `@tool`, `@icon` and an annotation before an inner class the
  hook claims (`@abstract class Inner`) file nothing, and such a class gets no
  docstring either; the same annotation before a function or a class nested
  in a body files `decorates` (pinned: `@rpc` on `_ready`,
  `@warning_ignore` on `inner_fn`, two on `BodyClass`).
- **Q6 — not a reference quirk, a shared-kernel one: the file node's name on
  a path holding `\`.** The reference names the file node
  `path.basename(filePath)`, which splits on `/` only on macOS and Linux and on
  both separators on Windows; every walker, this one included, splits on both
  (`rsplit(['/', '\\'])`). On macOS, `a\b.gd` is a file node named `a\b.gd` in
  the reference and `b.gd` in the kernel (the script class is `a\b` on both,
  `path.posix.basename`). The indexer hands extraction `/`-separated relative
  paths (`normalizePath`), so no indexed file reaches it; a fix belongs to
  every walker at once.
- **Q7 — gone.** A parameter of `_init` (`constructor_definition`) is a
  binding (`bindingOf`), as one of any other function: in
  `func _init(a = make()): a.plan()` the receiver is `self.make()`, a typed
  one goes by its type, not by the member of its name, and a Callable one
  passed to `connect` or called with `.rpc()` names no method (pinned: the
  script's `_init` and one in a body, `torture_receivers.gd`). An inner
  class's `func _init` parses as a `function_definition` and was a binding
  already.

## Deferral classes

A `.gd` file defers (the walk's `defer:`, the TypeScript extractor reads it)
in two classes of its own, besides the shared stack and arena guards:

- **`named-call-character`**: a `call` / `call_deferred` / `callv` string
  with a character outside ASCII that the runtime's Unicode tables leave
  open (§Text semantics). Pinned by an inline text (`call("x²")`); on the
  four gate projects none as written, 1 of the 40,880 compares of the
  damage and scramble sweep (seed 202, §Results).
- **`nul-decorator`**: an annotation's name holding a NUL, which the
  NUL-joined decorator list cannot carry. Not met.

## Fixtures

`__tests__/fixtures/kernel-parity/`:

- `torture.gd`: `class_name` and a quoted `extends` path, signals with every
  `emit` / `connect` form and the string forms, the `&"StringName"` and
  `^"NodePath"` forms and `call` / `call_deferred` with a string (Q3), autoload calls, `preload` /
  `load` (Q2), Godot 4 accessors, enums, constants, lambdas, `@export` /
  `@onready` / `@rpc`, docstrings stepping over annotations, typed receivers
  from parameters, locals, loops and outer classes, inner classes, a function
  and a class nested in a body; return types (`-> T`, `-> Variant`,
  `-> Array[T]`, `-> void`, none), `:=` from `_make()`, `self._make()` and
  `obj.make()` on a typed `obj`, `=` from a call (no type), `as` in a binding
  and in parentheses as a receiver, chains through fields of two, three and
  more than three links, chains through calls, `Outer.Inner.new()` /
  `Outer.Inner.m()`, and members and parameters bound with `:=`; a call on
  `new()`'s instance (`Battle.new().plan()`, `Outer.Inner.new().plan()`,
  `A.B.C.new().plan()`, `typed.new().plan()`), bindings from a path's `new()`
  with `:=` and `=` (`Outer.Inner`, `A.B.C`), and `obj.new()` on a variable.
- `torture_godot3.gd`: Godot 3's `export` / `onready` keywords, `setget`,
  `yield`, `connect(sig, self, "m")` and `.method()` super calls.
- `torture_noclass.gd`: a script named by its file, UTF-16 columns after
  characters outside the BMP.
- `torture_receivers.gd`: `_init` as a method, in an inner class and nested
  in a body, its docstring and annotation, its parameters as bindings (a
  default, a type, a Callable a method's name); parameter defaults (calls, `new`,
  builtins) on methods, a static method, an inner class's `_init` and a body
  class's; annotations as decorators (`@export`, `@export_range(…)`, two on
  one variable), `static var`; written types with spaces; elements of typed
  arrays and dictionaries by index, by iteration, through `self.` and
  parentheses and a cast; members reassigned (another type, `null`, the same
  type through `self.`, a local shadowing the member), locals and parameters
  with `=` and `:=` reassigned, `+=`, a cycle of two bindings; type tests
  (`is`, `is not`, `not … is`, `!(…)`, `and` / `&&`, `or`, parentheses,
  `elif` / `else`, a leaving branch with comments after it, an `else` that
  keeps it open, an assignment that ends it, a lambda parameter); methods
  held as Callables (`bind`, `unbind`, `call`, `call_deferred`, `callv` on
  a binding, a field, a chain and self), `call` / `call_deferred` / `callv`
  strings (ASCII, outside ASCII, none a method name, empty), `Callable(o,
  "m")` on a typed parameter, a chain, a call result and `self` with an
  empty string, lambda handlers, `connect` / `emit_signal` strings on self
  and on objects, the Godot 3 three-argument connect; builtin calls and
  `self.` ones; `preload` / `load` / a preloaded scene as receivers
  (`new()`, `instantiate()`), an empty preload.
- `torture_empty.gd`: an empty file (the file node and the script class), as
  written, with a BOM, CRLF and a lone CR.

Each but the empty file is compared as written and as CRLF, lone-CR and BOM
variants derived in memory, plus a broken file read by the kernel and the
`named-call-character` deferral with its decided neighbours. Section 2y
of `kernel-error-tree-parity.test.ts` holds the error shapes; GDScript is in
`kernel-deep-nesting` and `scripts/kernel-parity.mjs`.

## Error incidence & gate repos

| Repo | sha | `.gd` files | with an error tree |
|---|---|---|---|
| Lorien | `17e32227` | 50 | 0 |
| Pixelorama | `3bfdc273` | 249 | 1 |
| godot-demo-projects | `b761b4cd` | 461 | 2 |

The three are newer GDScript than the pinned grammar in places
(docs/grammars/tree-sitter-gdscript.md, Known gaps); both arms parse them the
same way.

## Results (2026-12-19, macOS, Apple silicon)

- **Parity sweeps** (`scripts/kernel-parity.mjs --lang gdscript`,
  order-sensitive full objects): 760 of 760 files, 0 differences, 0
  deferrals. With `--damage 15 --scramble 70`, seeds 101 and 202: 130,720
  compares, 114,463 on a tree with an error, 0 differences, 0 kernel failures.
  Re-run after the StringName / NodePath reading (a91fb7bc), with a private
  Godot 4 game client added (261 `.gd` files; the four hold 1,128 `&"…"`
  and 110 `^"…"` literal lines): 1,021 of 1,021 files, 0 differences, 0
  deferrals; with `--damage 3 --scramble 6`, seeds 101, 202 and 11: 30,630
  compares, 21,854 on a tree with an error, 0 differences, 0 kernel failures.
  Re-run after receivers through casts, call results and chains (a26035ee),
  the same four: 1,022 of 1,022 `.gd` files, 0 differences, 0 deferrals; with
  `--damage 3 --scramble 6`, seeds 101, 202 and 11: 30,660 compares, 21,873 on
  a tree with an error, 0 differences, 0 kernel failures.
- **Crash check** (the walker and the Godot resource reader fed cut and
  damaged GDScript, scene, resource and TypeScript files through
  `extractFile` and `extractDocument`): 17,480 cases, 0 crashes, 0 errors
  that were neither `defer:` nor `timeout:`.
- **Full-init dumps** (`scripts/dump-graph.mjs`) with the kernel and with
  `CODEGRAPH_KERNEL=0`: byte-identical on all three projects, and on all
  four (the game client too) after the StringName / NodePath reading, and on all four after the chained receivers.

Re-run on 2026-12-28 after the port of `2285fef9`'s extraction (§Status), on
the three gate projects at the same commits and the game client (262 `.gd`
files), the kernel rebased on `upstream/main` `6b9839fe`:

- **Parity sweep** (`--lang gdscript,godot_resource`): 1,022 of 1,022 `.gd`
  files (3 on a tree with an error) and 929 of 929 resource documents, 0
  differences, 0 deferrals, 0 kernel failures. With `--damage 3 --scramble
  6`, seeds 101, 202, 11 and 23: 40,880 `.gd` compares, 29,084 on a tree with
  an error, 0 differences, 0 kernel failures, 1 deferred
  (`named-call-character`, seed 202); the first three seeds alone are
  30,660 compares, 21,873 on a tree with an error, as before.
- **Full-init dumps**: the kernel against `CODEGRAPH_KERNEL=0` byte-identical
  on all four; `CODEGRAPH_KERNEL=0` of this branch against `CODEGRAPH_KERNEL=0`
  of #3225's `2285fef9` byte-identical on all four (the rebase lost nothing).
- **`EXTRACTION_VERSION`** stays 32, #3225's own bump: the kernel changes no
  graph.
- **No `EXTRACTION_VERSION` bump**: the graph is unchanged.

Re-run on 2026-12-28 after `bindingOf` took `6dfdbf13` (Q7 gone), under
#3225's `46ec0722`, the same four: the parity sweep and the damage and
scramble sweep give the same numbers as above (1,022 of 1,022 `.gd` files and
929 of 929 documents, 0 differences; 40,880 compares, 29,084 on a tree with an
error, 0 differences, 0 kernel failures, 1 deferred `named-call-character`,
seed 202). Full-init dumps: the kernel against `CODEGRAPH_KERNEL=0`
byte-identical on all four, and `CODEGRAPH_KERNEL=0` of this branch against
`CODEGRAPH_KERNEL=0` of `46ec0722` byte-identical on all four.
