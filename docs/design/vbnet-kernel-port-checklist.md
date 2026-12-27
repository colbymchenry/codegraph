# VB.NET kernel port — the bug-for-bug checklist

**Status: PORT COMPLETE (2026-11-30)** — walker `codegraph-kernel/src/vbnet.rs`, every gate passed (§Results). This doc stays the quirk reference for the walker.
Survey basis: every TS-side branch a `.vb` file exercises, with file:line
anchors as of base **`1dd70eb2`** (main, the 1.6.7 release). Every behaviour
claim below was **probed against the real `dist/` extractor** (`CODEGRAPH_KERNEL=0`,
the shipped wasm) — probe sources and outputs in the kit
(`D:\cgwork\rkport\vbnet\probes\p1.vb`, `p2.vb`, `*.tree.txt`, `*.ext.txt`;
`tools/probe.mjs` prints the tree and the reference result). Read WITH
`docs/design/rust-kernel-migration-plan.md` (§0a recipe, §5 gates) and the
csharp checklist (format precedent; `csharp.rs` is the walker skeleton).
**Blocking findings: none.**

## Grammar provenance (verified, not assumed)

- Shipped wasm: `src/extraction/wasm/tree-sitter-vbnet.wasm`, sha256
  `5a8aa2911e28e43e22b077ae56c8143ccfe52485bb6719152b60e2e66a1a9e53`
  (6,614,160 bytes; last changed by #2365, `fe7542b6`).
  `docs/grammars/tree-sitter-vbnet.md`: govindbanura/tree-sitter-vbnet at
  `538b7087bf80e86004531b392fe1186379c0a2b5` + `docs/grammars/tree-sitter-vbnet.patch`
  (grammar.js edits + a new external scanner). Upstream checks in no
  generated `src/`, so `parser.c` is `tree-sitter generate` output.
- Regenerated here: clone at `538b7087`, `git apply` of the patch **as the
  index holds it (LF)** — the CRLF worktree copy applies too but warns —
  plus the doc's `tree-sitter.json`; tree-sitter-cli **0.25.10**
  (`da6fe9be`) `generate` (37 s):
  - `parser.c` sha256 `d0c29e9a77416fb24e60c8e7f832d60b0cbbf7f40e375f179b119790b0ff0d78`,
    **40,961,970 bytes** (under the brief's 50 MB line; GitHub warns at 50 MB).
  - `scanner.c` sha256 `51a81d6616e6499bdce1ee58aacd7798b34623a098a3d7d5a89bd1d61c7842a5` (the patch's file, verbatim; LF as committed — a checkout under `core.autocrlf` writes CRLF, which compiles the same).
  - `tree_sitter/{alloc,array,parser}.h` sha256 `b29c1c9f…` / `5bdf6ed1…` / `180b893c…` (cli 0.25.10's).
  - LICENSE (MIT, Govind Banura) sha256 `fa7ab39bcf92c216d429e8aa8be8a5a40db85bfbe4ff14a7bb0ecbbcca937454`.
- **Identity proof — byte level:** `tree-sitter build --wasm` (emsdk 4.0.4)
  on exactly these sources reproduces the shipped wasm **byte for byte**
  (sha256 `5a8aa291…` both). The earlier "did not rebuild byte for byte"
  note was about the wasm #2365 replaced; the current one does.
- **Fingerprint** (wasm = parser.c header): ABI **15** (`LANGUAGE_VERSION 15`),
  `stateCount` **14842** (`STATE_COUNT 14842`), `nodeTypeCount` **498**
  (`SYMBOL_COUNT 498 + ALIAS_COUNT 0`), `fieldCount` **52**
  (`FIELD_COUNT 52`), 2 external tokens. The grammar-parity row compares the
  node-kind and field tables id by id.
- **Route B (vendored C)**, `codegraph-kernel/grammars/vbnet/`, compiled in
  `build.rs` like kotlin/lua/scala/dart/swift. No crates.io crate exists.
  Scanner is plain C99 (`string.h`, `wctype.h`); no `_Static_assert`.
- **No wasm change.** No grammar bump, no `EXTRACTION_VERSION` bump.

## Architecture decisions

1. **preParse stays TS-side — already hoisted, port NOTHING.**
   `vbnetExtractor.preParse = ensureTrailingNewline` (languages/vbnet.ts:12)
   appends one `\n` when the source does not end with `\n` (the grammar's
   `_eof` is a literal-`$` placeholder; without it the last statement ends in
   a MISSING-newline error). `preParsedSource` (kernel/index.ts:141) applies
   `EXTRACTORS[language].preParse` generically, so both kernel entry points
   receive the appended byte; the wasm extractor applies it itself
   (tree-sitter.ts:1172) or reuses the deferred memo (`takeDeferredPreParse`,
   tree-sitter.ts:11011). It only ever adds a byte at the end, so offsets,
   lines and columns before it are untouched on both arms. A CRLF file
   ending `\r\n` gets nothing; one ending without a newline gets an LF.
   The file node's `endLine` counts the appended newline on both arms
   (`source.split('\n').length` of the pre-parsed source). Pinned by the
   no-final-newline LF/CRLF fixtures. Gate repos: 354 of 1,646 files lack a
   final newline (SCrawler 275 of 314).
2. **No framework `extract()` hook** for VB (no resolver lists `vbnet`), so
   every VB file rides the raw buffers-to-store transport.
3. **One walker module** `vbnet.rs`, csharp.rs skeleton; per-file
   `has_error()` → `defer:`.
4. **Ancestor chain instead of `parent()`.** The reference reads
   `node.parent` in `vbWithTarget` (up to the root), in
   `extractVbMemberRead` (`member_initializer`'s grandparent) and as the
   body walker's `parent` fallback at a body's root. tree-sitter's
   `ts_node_parent` re-descends from the root, iterating each level's
   children, so the walker keeps an explicit ancestor stack (the nodes
   between the root and the node being visited) and reads parents from it.
   Same answers; no per-read cost that grows with a module's member count
   (docs/design/large-file-performance.md).
5. **What the port leaves out because VB never reaches it:** no
   function-as-value capture (`FN_REF_SPECS` has no `vbnet`,
   function-ref.ts:410 — `maybeCaptureFnRefs` and `scanFnRefSubtree` are
   no-ops), no value-reference edges (`VALUE_REF_LANGS`,
   tree-sitter.ts:964, has no `vbnet`), no type-annotation refs
   (`TYPE_ANNOTATION_LANGUAGES`, tree-sitter.ts:9084, has no `vbnet`), no
   decorators (§decorators), no CommonJS requires (`COMMONJS_LANGUAGES`).
   So the only edges are `contains`; every other fact is an unresolved ref.

## Extractor config (languages/vbnet.ts — 144 lines)

functionTypes=[] · classTypes=[`class_declaration`, `module_declaration`]
(no classifyClassNode → both kind `class`) · methodTypes=[`method_declaration`,
`constructor_declaration`, `external_method_declaration`,
`interface_method_declaration`, `abstract_method_declaration`] ·
interfaceTypes=[`interface_declaration`] · structTypes=[`structure_declaration`]
· enumTypes=[`enum_declaration`] · enumMemberTypes=[`enum_member_declaration`]
· typeAliasTypes=[`delegate_declaration`] · packageTypes=[`namespace_declaration`]
· importTypes=[`imports_statement`] · callTypes=[`invocation_expression`,
`array_access_expression`, `generic_invocation_expression`] ·
variableTypes=[`declaration_statement`] · fieldTypes=[`field_declaration`] ·
propertyTypes=[`property_declaration`, `interface_property_declaration`,
`abstract_property_declaration`] · nameField `name`, bodyField `body`,
paramsField `parameters`.

Hooks PRESENT (port each exactly):

- **resolveBody: `node => node`** (vbnet.ts:87) — the most consequential
  line. Every class/module/struct/interface/enum "body" is the declaration
  node itself, so their walks visit EVERY named child (attribute_list,
  member_modifier, the name identifier, type_parameter_list,
  inherits/implements statements, comments, members). Every method body is
  the method node: `visitFunctionBody(node)` walks attributes, parameters
  (defaults), as_clause, handles/implements clauses and statements.
  createNode's endLine extension (tree-sitter.ts:2259) is a no-op.
- **getReturnType = extractVbnetReturnType** (vbnet.ts:32) — FIRST named
  child of type `as_clause`; its `declared_type` field; `predefined_type` /
  `array_type` → undefined; else text, JS `trim`, strip `/\?+$/`, strip
  `/\(\s*Of\b[^)]*\)/gi` (non-nesting: `Dictionary(Of String, List(Of
  Integer))` leaves `Dictionary)` → fails the ident test → undefined), last
  `.`-segment, JS `trim`, must match `/^[A-Za-z_]\w*$/` (ASCII; `Résumé` →
  undefined). `Integer?` is a `nullable_type` → `Integer` (probed). Subs and
  `As New` clauses (no `declared_type`) → undefined. Called by
  extractMethod/extractFunction only.
- **getVisibility** (vbnet.ts:92) — scans ALL children (named and not) for
  `member_modifier` whose text matches, case-insensitively: any `private` →
  `private`; else any `protected` → `protected`; else any `friend` →
  `internal`; else `public` (also with no modifiers). `Protected Friend` →
  protected (two modifiers since #2365). JS `/i` without `u`: ASCII-only
  folding (ported as `eq_ignore_ascii_case`).
- **isStatic** `shared`; **isAsync** `async`; **isConst** `const`, or `shared`
  + `readonly` — isConst is read only by extractVariable (on a
  declaration_statement, whose modifiers are `local_declaration_modifier`,
  so always false → kind `variable`) and extractField's kind gate, which is
  java/csharp-only (tree-sitter.ts:3508) → **VB fields are always `field`,
  `Const` included**.
- **extractPackage** — `name` field text, else null.
- **extractImport** (vbnet.ts:101) — signature = JS-`trim`med node text;
  moduleName = text of the LAST named child (reversed scan) of type
  `qualified_name` / `simple_name` / `global_qualified_name` / `identifier`.
  QUIRKS (probed, PRESERVE): `Imports Global.Company.Product` →
  `Global.Company.Product`; `Imports Alias1 = Some.Namespace` → the target;
  **`Imports Gen = List(Of String)` → the target is a `generic_name` (not
  searched) → the ALIAS `Gen`**; a qualified target ending in a generic
  keeps the generic text (`System.Collections.Generic.List(Of String)`);
  a trailing comment on the line (a comment extra INSIDE the node, which
  may begin with the preceding blank lines) is part of the signature.
- **visitNode hook** (vbnet.ts:116), runs before the whole dispatch ladder:
  - `event_declaration` / `custom_event_declaration` → `field` node from the
    `name` field, NO extra (no docstring/visibility/isStatic); a custom
    event is pushed and its whole node walked by visitFunctionBody (its
    AddHandler/RemoveHandler/RaiseEvent bodies' calls are the event's).
    Returns handled → children skipped. `interface_event_declaration` is
    NOT handled → no node, children visited (probed).
  - `constructor_declaration` → `method` named `New`, NO extra (no
    visibility/isStatic/isAsync/docstring), pushed, whole node walked.
    `MyBase.New(...)` is a `constructor_initializer`, not a call → only
    calls in its arguments are recorded.

Hooks ABSENT: getSignature (methods/classes have no signature), isExported
(undefined everywhere except variables' `?? false`), getReceiverType,
resolveName, classifyMethodNode, extractPropertyName, extractModifiers,
synthesizeMembers, extractBareCall, extractMemberRead, classHeaderCode,
getBodyDocstring, getDeclarationWrapper, docstring step-over options.

## The namespace node (extractFilePackage, tree-sitter.ts:2333)

The FIRST `namespace_declaration` among the root's direct named children (not
necessarily the first child — imports and comments may precede it) mints ONE
`namespace` node (name = `name` field text, e.g. `Foo.Bar`; QN `Foo.Bar`)
before the walk, contains-edged from the file, and it stays pushed for the
WHOLE walk. Consequences (probed, PRESERVE): imports ABOVE the namespace hang
off it (`Foo.Bar::System.Collections.Generic`, imports refs from the
namespace); the namespace_declaration node itself has no branch (the C#
nested-namespace branch is csharp-gated, tree-sitter.ts:1828), so its
children are walked generically; a second top-level `Namespace Second`
leaves no trace (`Second.Other` gets QN `Foo.Bar::Other`); a nested
namespace likewise.

## tree-sitter.ts branches (anchors as of `1dd70eb2`)

### dispatchNode (1749) — what each VB node hits, in ladder order

| Node | Branch | Behaviour |
|---|---|---|
| any | visitNode hook (1756) | events / custom events / constructors above |
| `assignment_expression` | 1853 `extractAssignedObjectOwner` | no-op: `ownedObjectValue` and `extractModuleValueMembers` need TS/JS object literals (`ownsObjectLiterals`) |
| `class_declaration`, `module_declaration` | isClassTypeNode 1874 → extractClass (2962) | kind `class`; skip children |
| method types | 1900 → extractMethod (3045) | skip children |
| `interface_declaration` | 1940 → extractInterface (3158) | skip |
| `structure_declaration` | 1945 → extractStruct → extractAggregate (3202) | skip |
| `enum_declaration` | 1955 → extractEnum (3288) | skip |
| `delegate_declaration` | 1963 → extractTypeAlias (5101) | `type_alias` node (docstring only; no visibility); returns false → children walked (parameter defaults' calls go to the scope above) |
| property types, inside class-like | 1967 → extractProperty (3373) + propertyBodies (3454) = `[node]` | the whole property walked as the property; skip |
| `field_declaration`, inside class-like | 1988 → extractField (3495) | skip |
| `declaration_statement`, NOT inside class-like | 2006 → extractVariable (4588) generic fallback (4980) | top-level `Dim`: one `variable` node per `variable_declarator` (extractName → `name`), `{docstring, isExported:false}`, initializer NOT walked; skip children |
| `imports_statement` | 2135 → extractImport (5435) | hook path; children walked (nothing) |
| call types | 2173 → extractCall (5971) | vbnet branch (6010); children walked |
| `object_creation_expression`, ctor-shaped `array_creation_expression` | 2183 → extractInstantiation (7249) | children walked; no anonymous class (`findAnonymousClassBody` needs class_body/declaration_list) |
| everything else | — | children walked, no node: `namespace_declaration`, `type_declaration_in_type` (a nested type's wrapper), `operator_declaration` (its body's calls/instantiations go to the CLASS, in dispatch mode: no member reads), `interface_event_declaration`, statements written in a class body or at file level (`_type_member_declaration` and `source_file` accept statements), `declaration_statement` inside a class-like scope, `option_statements`, `global_attribute_section`, attribute lists (calls in attribute arguments go to the enclosing scope) |

The dispatch walk never calls extractStaticMemberRef — member reads come
from the body walker only.

### visitFunctionBody (8252) — the body walker

Per node, in order: fn-ref capture (no-op); `variable_declarator` →
extractLocalObjectOwner (no `value` field in VB → false);
`assignment_expression` → extractAssignedObjectOwner (false); call types →
extractCall, else instantiation kinds (incl. the VB array shape) →
extractInstantiation (+ anonymous-class check, never true); **then
extractStaticMemberRef(node, parent) → extractVbMemberRead** (7499); no
member-read hook; no type annotations; functionTypes empty; class/module →
extractClass, structure → extractStruct, enum → extractEnum, interface →
extractInterface (each returns); else recurse into named children with
`parent = node`. Roots (parent undefined → `node.parent`) are always
declarations: method/ctor nodes, property nodes, field declarators, custom
events.

### Node creation, IDs, qualified names

createNode (2235): skip empty names; id = NodeIdAllocator (`kind:sha32`,
`:col16` suffix on a later same-key node at another column); QN =
stack names (non-file) joined `::` (buildQualifiedName 2394; no
namespacePrefix, no objectPathOwners for VB); start/end line+column from the
node (UTF-16 columns); contains edge from the stack top. File node:
`file:<path>`, basename, QN = path, endLine = `split('\n').length`,
isExported false. isInsideClassLikeNode (2448): top kind ∈ class, struct,
union, interface, trait, enum, module, enum_member.

### extractClass (2962) / extractAggregate (3202) / extractInterface (3158) / extractEnum (3288)

- class: name, docstring, visibility, isExported undefined → createNode
  (`class`) → extractInheritance → (C/C#/Dart passes gated off) →
  extractDecoratorsFor (no-op) → push → visit EVERY named child of the node
  → pop.
- struct: createNode(`struct`, {docstring, visibility}) → extractInheritance
  → push → every named child → pop (body = node, so never bodiless).
- interface: createNode(`interface`, {docstring}) — **no visibility** —
  extractInheritance → push → every named child → pop. Interface members:
  `interface_method_declaration` → method (visibility `public`, isAsync,
  isStatic, returnType), `interface_property_declaration` → property with
  signature `As Integer Value` (no modifiers → the as_clause is the first
  named child, probed).
- enum: createNode(`enum`, {docstring, visibility}); extractInheritance
  (`As Byte` is an as_clause → nothing); push; for each named child:
  `enum_member_declaration` → `enum_member` node named by its `name`
  field, spanning the member node (attribute included), NO extra; values
  are NOT walked; every other child → visitNode.

### extractMethod (3045) / extractFunction (2482)

Inside class-like: name, docstring, signature undefined, visibility,
isAsync, isStatic, isAbstract undefined, returnType, isExported undefined →
createNode(`method`) → (type annotations, decorators: no-ops) → push →
visitFunctionBody(node) → pop. Outside a class-like scope it is
extractFunction: same extras, kind `function`, `<anonymous>` → body walked
with no node. (Unreachable on a clean tree: a method is only ever a type
member.)

### extractProperty (3373) + propertyBodies (3454)

docstring, visibility, isStatic (`?? false`). Name: `name` field. Signature:
typeNode = FIRST named child whose type is not
`modifier`/`modifiers`/`identifier`/`accessor_list`/`accessors`/`equals_value_clause`
— in VB that is the first **`member_modifier`** (`Public Name`), or the
attribute_list when one leads (`<Browsable(False), Category(GetCat())>
Attributed`), or the as_clause when there are neither (`As String NoMods`);
`.replace(/^:\s*/, '')` (inert); `typeText name`. Then (decorators, type
annotations, object members: no-ops) and the whole property node is walked
with the property pushed — attribute-argument calls, `= initializer`, `As
New T(...)`, Get/Set bodies all attribute to the property (probed).

### extractField (3495)

docstring, visibility, isStatic; kind always `field`; declarators = the
direct `variable_declarator` children. typeNode = first named child not
`modifiers`/`modifier`/`variable_declarator`/`variable_declaration`/
`marker_annotation`/`annotation` → the first member_modifier (`Private
_count`, `Dim a`, `Const MaxSize`) or a leading attribute_list (`<Obsolete>
_f`). Per declarator (name = `name` field, else first identifier): node at
the DECLARATOR (`signature = typeText name`), then the whole declarator
walked with the field pushed (`wholeDeclarator`, 3602): its
`= initializer` and `As New T(...)` clause.

### extractTypeAlias (5101) — delegate_declaration

name (extractName); `<anonymous>` → return false; createNode(`type_alias`,
{docstring, isExported undefined}); the rest is TS/Go/Dart/C-gated; returns
false → the delegate's children are walked by dispatch.

### extractImport (5435)

Hook path: createNode(`import`, moduleName, node, {signature}); one
`imports` ref from the stack top (the namespace node when the file has one)
at the statement start; the TS/py/rust/php/ruby binding emitters are gated
off. Hook null → nothing (never on a clean tree).

### extractCall (5971) — the vbnet branch (6010–6054)

callee field = `function` ?? `array`. `member_access_expression` → member
text (empty → nothing); receiver `object` of type `identifier` whose
lowercased text is not `me`/`mybase`/`myclass` → `recv.member`, else just
`member` (`Me.Save` → `Save`, `Factory.Create().Build()` → `Build`,
`New System.Windows.Forms.ListBox()` → `ListBox`); `identifier` → its text;
`with_member_access_expression` → member = namedChild(0) must be an
identifier, receiver = vbReceiverPath(vbWithTarget(fn)), refused when null or
its first `.`-segment is a VB_NON_TYPE_RECEIVERS word; `Me`/`MyBase`/`MyClass`
receiver → bare member, else `receiver.member` (`Me._h.Inner.Run`); anything
else → nothing. One `calls` ref at the call node.

### extractInstantiation (7249) + isVbnetConstructorShapedArrayCreation (7239)

The type node = `constructor` ?? `type` ?? `name` ?? namedChild(0); text;
cut at first `<` (index > 0); **vbnet: cut at first `(` (index > 0)**; keep
after the last `.`/`::` minus one leading `:`/`.`; JS `trim`. `New
List(Of T)()` → `List`; split `New System.Windows...` → `System`. An
`array_creation_expression` counts when its `type` is not predefined/array
and it has no `array_initializer` child (`New Widget(5)`), not `New
Widget(5) {}`.

### extractVbMemberRead (7560) — vbnet ∈ STATIC_MEMBER_LANGS (411)

Body walker only. `member_access_expression` (receiver = vbReceiverPath of
`object`, null when the object is a split `New`: isVbSplitNew 7648),
`with_member_access_expression` (member = namedChild(0), receiver through
vbWithTarget 7659), `member_initializer` (member = `name`, receiver = the
grandparent when it is an `object_creation_expression`). Refused: no
receiver, member not an identifier, first segment in VB_NON_TYPE_RECEIVERS
(430, ASCII-case-insensitive), or the node is the callee (start offset
equal to `function` ?? `method` ?? namedChild(0)) of a call-type parent.
One `references` ref named `receiver.member` at the access.
vbReceiverPath (7599, depth ≤ 6): identifier; `Me`/`MyClass`/`MyBase`;
parenthesized → inner; member/with access → `head.member`; cast /
object creation → `{T}` (JS `\s+`→` `, `New T()` reads the array type's
element type when the rank is `()`), refused for predefined/array types
and `System.`/`Microsoft.`/`My.` (ASCII `/i`). vbWithTarget: up the
ancestors; a `with_statement` whose `expression` is not the child we came
from → that expression; `object_initializer` → its object creation;
`anonymous_object_creation_expression` → null.

### Inheritance — extractInheritance (8582), the vbnet branch (8893)

Over the declaration's named children: `inherits_statement` → `extends`,
`implements_statement` → `implements`; per named child of type
`simple_name`/`qualified_name`/`generic_name`/`global_qualified_name`:
text, strip `/\(\s*Of\b[^)]*\)/gi`, keep after the last `.`, JS `trim`;
position = that child. QUIRK: nested generics
`Inherits Base(Of Outer(Of Inner))` → `Base)` (probed). No other generic
branch matches a VB node type (checked against the grammar's 178 named
types: no extends_clause/base_list/implements_clause/… exist).

### Decorators — NO-OP (extractDecoratorsFor 7827)

`attribute` exists in the grammar but only inside `attribute_list` /
`global_attribute_section`, never as a declaration's direct child; no VB node
is `decorator`/`annotation`/`marker_annotation`/`modifiers`. Zero `decorates`
refs.

### Docstrings (tree-sitter-helpers.ts:238)

Default options (no step-over, no trailing/detached rules). VB's `comment`
is an extra and its token can begin with the blank lines before it
(`"\n\n' Banner comment"`), trimmed away by cleanCommentMarkers; `'` is not a
stripped marker, so `''' <summary>` lines are kept as written. A comment
followed by a blank line before a member is separated from it by an
`empty_statement` → no docstring (probed: the constructor). Ported via the
shared `docstring::preceding_docstring`.

## Quirk list (all PRESERVED — follow-ups belong on both sides)

1. Nested-generic inheritance names keep a `)`: `Base(Of Outer(Of Inner))` → `Base)`.
2. `Imports Alias = Generic(Of T)` records the ALIAS as the module name.
3. VB `Const` / `Shared ReadOnly` fields are `field`, never `constant` (isConst unused).
4. Property and field signatures carry the first modifier or the attribute
   list instead of the type (`Public Name`, `<Obsolete> _f`, `As String NoMods`).
5. Constructors and events get no visibility, static flag or docstring.
6. Interface events (`interface_event_declaration`) mint no node.
7. The first top-level namespace scopes the whole file (imports above it,
   later namespaces) — `Namespace Second` types get the first's QN.
8. Operator bodies and class-level statements are walked in dispatch mode:
   calls and instantiations attributed to the class, member reads dropped.
9. Return types with nested generics or non-ASCII names are dropped.
10. A top-level `Dim` mints variables but its initializer is never walked.

## Error incidence on the gate repos (wasm, after preParse)

| Repo | sha | `.vb` files | with errors | no final `\n` |
|---|---|---|---|---|
| IridiumIO/CompactGUI | `a71142fd` | 61 | 1 (1.6%) | 7 |
| Fleex255/PolicyPlus | `e26bca2f` | 94 | 0 (0.0%) | 49 |
| Meloong-Git/PCL | `732fd777` | 113 | 14 (12.4%) | 5 |
| staxrip/staxrip | `2283bfd0` | 145 | 4 (2.8%) | 18 |
| AAndyProgram/SCrawler | `161e53f6` | 314 | 42 (13.4%) | 275 |
| dotnet/roslyn `src/Compilers/VisualBasic/Portable` | `0cafd59c` | 919 | 33 (3.6%) | 0 |

These are the deferral rates the sweeps should show (the kernel defers
exactly the files whose tree has an error). SCrawler and PCL are above the
sweep's default 10% guard (column-0 GoTo labels, `x!Key` dictionary access —
docs/grammars/tree-sitter-vbnet.md), so their sweeps run `--max-deferral 0.2`.
Also found while building the fixtures: a `Default Public Property Item(…)`
(VB's default indexer) is an ERROR in this grammar (`Default` reads as a
label).

## Reference findings worth a follow-up (neither side changed)

- **Run-to-run graph variance on roslyn's VB compiler, on BOTH arms.** A
  partial class split over two files (`BoundObjectCreationExpression` in
  `BoundTree/*.vb` and `Generated/BoundNodes.xml.Generated.vb`) declares
  `Update` in both; the parallel resolver pool picks either for `x.Update`
  calls, so three default-mode indexes of the same tree gave three different
  dumps on the reference arm alone (5 edges differ). With
  `CODEGRAPH_NO_PARALLEL_RESOLVE=1` both arms are deterministic and
  identical. Resolution-side, language-independent in principle.
- The quirk list above (nested-generic `Base)`, alias-as-module, `Const`
  fields as `field`, modifier-as-type signatures, unindexed interface
  events, the file-wide first namespace).

## Results (gates on the final tree)

- **Build:** `npm run build` clean; `bash scripts/build-kernel.sh` clean
  (the 3 warnings are pre-existing, go.rs/rustlang.rs). `cargo clippy
  --release`: nothing in vbnet.rs (one `unnecessary_to_owned` fixed); the 31
  findings it still reports are in other modules and predate this port.
- **Kernel suites:** `CODEGRAPH_KERNEL_EXPECT=1 npx vitest run
  __tests__/kernel-*.test.ts` — 20 files, 356 tests, all green (incl. the new
  kernel-vbnet-parity suite, the grammar-parity row and vbnet in the
  deep-nesting guard).
- **Parity sweeps** (`scripts/kernel-parity.mjs --lang vbnet`), full objects
  in emission order, **0 diffs**:

  | Repo | compared | diffs | deferred |
  |---|---|---|---|
  | CompactGUI + PolicyPlus | 154/155 | 0 | 1 (0.6%) |
  | PCL | 99/113 | 0 | 14 (12.4%) |
  | staxrip | 141/145 | 0 | 4 (2.8%) |
  | SCrawler | 272/314 | 0 | 42 (13.4%) |
  | roslyn VB Portable | 886/919 | 0 | 33 (3.6%) |

  Every deferral count equals the wasm's own parse-error count for those
  files (table above): the walker defers exactly the erroring trees.
- **Full-index dumps** (`codegraph init -y` per arm, private HOME,
  `CODEGRAPH_DIR` per arm, every CLI step exit 0): byte-identical on
  CompactGUI (9,761 lines), PolicyPlus (16,405), PCL (41,139), staxrip
  (134,141), SCrawler (91,107); roslyn VB Portable (347,505) identical under
  `CODEGRAPH_NO_PARALLEL_RESOLVE=1` (twice), varying in default mode on both
  arms (above). `compare-graphs.mjs` base `dist` (1dd70eb2) against this
  branch's over the six repos + `__tests__/fixtures`: 7 the same, 0 differ,
  with the kernel and with `CODEGRAPH_KERNEL=0`.
- **Large files** (`other-languages.mjs`, kernel / reference, s):
  `vbnet/members` 1.0 / 1.1 · 2.9 / 3.1 · 6.6 / 7.4 at 0.3 · 1.2 · 3.9 MB;
  `vbnet/hex` 0.4 / 0.4 · 0.5 / 0.5 · 0.6 / 0.7; `vbnet/comments` 0.4 / 0.4 ·
  0.5 / 0.8 · 0.7 / 1.5. Four times the size costs under four times the time;
  the kernel arm is never slower.
- **Speed** (roslyn VB Portable, 919 files, median of 3 interleaved):
  extraction alone 6,686 ms kernel vs 9,178 ms reference; whole `init` 14.0 s
  vs 16.6 s (the CLI's figure).
