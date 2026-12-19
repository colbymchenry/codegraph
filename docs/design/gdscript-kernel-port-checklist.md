# GDScript kernel port — the bug-for-bug checklist

**Status: PORTED AND ROUTED BY DEFAULT (2026-12-19); walker and gates below.**
Survey basis: every TS-side branch a `.gd` file exercises, with file:line
anchors as of **`dad63573`** (the GDScript work on main, before the port).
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
   `attribute` (`expression`, :186-270, which is also `visitBodyNode`). Of the
   generic ladder only `function_definition` is live (`functionTypes` and
   `methodTypes`); `classTypes: ['class_definition']` is reached only from a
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
4. **Tree ancestors are tracked, not asked for.** `receiverName`
   (gdscript.ts:80-122) climbs `.parent` from every attribute call; native
   `Node::parent()` re-descends from the root. The walker keeps an explicit
   ancestor path (`path`, pushed on every descent, the hook's level-skipping
   descents into a class body, an initializer or an accessor block included)
   and walks THAT. Identical answers.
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
`function_definition`: `extractMethod` (:3047) when the stack top is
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
which is empty here; then a NAMED `function_definition` is a function of its
own (`extractFunction`), a `class_definition` is the generic `extractClass`
(:2964), whose body goes back to the declaration walk; every other node's
named children are walked. The grammar lets a body hold any statement a script
holds, so both are reachable on clean trees (pinned: `with_nested` in
`torture.gd`).

`extract()` wrap: file node (id `file:<path>`, name `path.basename(path)`
(Q6), qualifiedName the path, endLine the count of `\n` plus
one, columns 0, `isExported: false`), the walk, and the parse warning
`parse produced no symbols (tree has errors)` when the tree has an error and
no node but the file node was made. No end-of-file emission: nodes, edges and
refs are each strictly walk-ordered.

## The visitNode hook — reproduction semantics (gdscript.ts:293-375)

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
  `\r?\n`; a signal gets `decorators: ['signal']`; returnType =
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

## `expression` — the call forms (gdscript.ts:186-270)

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
    `references <sig>.emit` / `<sig>.connect`; `connect` then files its
    handlers (`addConnectHandlers`) whatever its first argument is.
  - `super(...)`: `calls super.<method>` when the stack top is a method,
    nothing otherwise.
  - anything else: `calls <name>` (`call("m")` is `calls call`,
    `rpc("m")` is `calls rpc`).
- **`attribute`** (`a.b()`, `a.b.c()`): for each `attribute_call` child at
  index `i ≥ 1` whose method is an identifier, the receiver is child 0 and
  `owner = receiverName(...)`. With no owner (not an identifier: `a()`,
  `a[0]`, `$X`) or `i > 2`, a `connect` files only its handlers, an `emit`
  nothing, and any other method `addChainCall` with
  `chainType(children, i)` (below). Then, in order:
  - `i == 1`, `call` / `call_deferred`, first argument not a complete literal:
    the receiver is a callable, `calls <receiver text>`
    (`_changed.call_deferred()` → `calls _changed`);
  - `rpc` / `rpc_id`: `calls <receiver text>` at `i == 1`, else
    `calls <owner>.<child 1 text>`;
  - `i == 1`, `emit_signal` / `connect` with a non-empty literal: the signal
    is the literal (`self`) or `<owner>.<literal>`; a connect files handlers;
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
  `(sig, self, "m")`; otherwise `callableMethod`: `m`, `self.m`, either with
  `.bind(...)`, or `Callable(self, "m")`. A `function_ref` at the connect's
  own position.

## Receivers and binding types (gdscript.ts:62-122)

`receiverName(receiver, at)`: not an identifier → none; `self` / `super` as
they are; else climb from `at`'s parent:

- a `for_statement` whose `left` is the name: its explicit `type`, else, for
  an identifier collection, the collection's receiver type when it is
  `Array[T]` (`/^Array\[(.+)\]$/`), else none — the climb stops there;
- a `function_definition` or `lambda` whose parameter is the name: that
  parameter's `bindingType`;
- a `body`, `class_body` or `source`: its children from the last, skipping in
  a `body` those that start at or after `at`; a `const_statement`, or a
  `variable_statement` until a class has been passed, of that name gives its
  `bindingType`;
- a `class_definition` sets "past a class" (an inner class sees its outer
  classes' constants, not their fields).

Nothing found: the name itself (a global class or autoload).

`bindingType(node, local)`: a `type` field of kind `type`; else a non-empty
`loadedPath(value)`; else `Path.new()` (an attribute of one or more
identifiers ending in an `attribute_call` named `new`) gives the identifiers
joined by `.`: `Battle.new()` is `Battle`, `Outer.Inner.new()` (with `:=` or
`=`) `Outer.Inner`, `A.B.C.new()` `A.B.C`, and `obj.new()` on a variable
`obj` its name `obj`; else, only when the `type` field is an
`inferred_type` (`:=`), `castType(value)`; a cast that is empty or null, in
a local (`local` = the binding was found in a `body`) whose value
is a `call` or an `attribute`, gives `expressionType(value, at = the binding
statement)` (the statement is not in view of its own value). With `=` alone,
or a member or a parameter, no call result types it. Called with
`local = true` only from `receiverName`'s `body` row; the walker passes the
statement's ancestors (`anc[..=k]`) for that climb.

`castType(node)`: parentheses unwrapped (`namedChild(0)`), then a
`binary_operator` whose `op` field is `as` with a `right` that is an
`identifier` or an `attribute` of identifiers only (`Types.Inner`): its text.
`o as Array[int]` names nothing.

`expressionType(node, at)`: an identifier → `receiverName`; a `call` with an
identifier callee other than `preload` / `load` / `super` →
`self.<callee>()`; an `attribute` whose last child is an `attribute_call` →
`chainType(children, children.length)`; anything else → `castType`.

`chainType(children, end, at)`: null when `end - 1 > MAX_CHAIN_LINKS` (3);
else the head's `expressionType`, then for each child before `end` while the
type is truthy, an identifier appends `.<name>`, an `attribute_call` with the
identifier method `new` nothing (the instance's type is the class it is called
on), one with another identifier method `.<method>()`, anything else gives
null. So `play.battle.plan()` is `calls Play.battle.plan`,
`Battle.new().plan()` `calls Battle.plan`, `Outer.Inner.new().plan()`
`calls Outer.Inner.plan`, `_make().plan()`
`calls self._make().plan`, `(o as T).plan().run()` `calls T.plan().run`, and
`a.b.c.d.e()` (four links) nothing. An empty head stops the loop and is
returned, and `addChainCall` drops it.

Recursion: `receiverName` → `bindingType` → `expressionType` →
`chainType` → `expressionType` / `receiverName` climbs only to earlier
statements, so it ends; each of these carries `stack_guard!` as every
recursive walker function does.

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
  `x.emit`, `obj.call(&"m")` takes the string branch like `obj.call("m")`,
  `Callable(self, &"m")` in a `connect` names the handler `m`, `get_node(^"A/B")` and
  `get_node(&"A/B")` reference `$::A::B`; `emit_signal(^"x")` names no signal
  and `obj.call(^"m")` takes the callable branch, `calls obj`. `baseName`
  still reads only a `string` child (an `extends` path is never a
  StringName). Pinned in `torture.gd`'s `string_names`.
- **JavaScript `.`** excludes `\n`, `\r`, `U+2028`, `U+2029`: the leading
  quoted run of `baseName`, the `Array[...]` item type.
- **JavaScript `trim()` and `\s`** (U+FEFF in, U+0085 out): `addNodePathRef`,
  the docstring cleaner, the decorator name (`js_trim`, `is_js_space`).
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
  else `<anonymous>`. A `function` named `<anonymous>` is not made and its body
  is body-walked in the enclosing scope; a `method` named `<anonymous>` is
  made. In a body, an unnamed or `<anonymous>` `function_definition` is walked
  as any node.
- **Signature** (`getSignature`): the `parameters` text plus
  ` -> <return_type text>`; absent without parameters.
- **returnType** (`getReturnType`): on a function and a method, the
  `return_type` field's text (`Variant`, `Array[Plan]` as written), absent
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
- **Q3 — `obj.call("m")` names no method.** The comment says the string names
  another method, but the attribute branch then files
  `calls <owner>.call` (`calls Node2D.call` for a typed field), and a bare
  `call("m")` / `call_deferred("m")` is `calls call` / `calls call_deferred`.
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
- `torture_empty.gd`: an empty file (the file node and the script class), as
  written, with a BOM, CRLF and a lone CR.

Each of the first three is compared as written and as CRLF, lone-CR and BOM
variants derived in memory, plus a broken file read by the kernel. Section 2y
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
- **No `EXTRACTION_VERSION` bump**: the graph is unchanged.
