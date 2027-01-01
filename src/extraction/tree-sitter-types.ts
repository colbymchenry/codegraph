/**
 * Tree-sitter Extraction Types
 *
 * Defines the LanguageExtractor interface and related types used by
 * the core TreeSitterExtractor and per-language extraction configs.
 * Extracted to a leaf module to avoid circular imports.
 */

import { Node as SyntaxNode } from 'web-tree-sitter';
import {
  Node,
  NodeKind,
  UnresolvedReference,
} from '../types';

/**
 * Information returned by a language's extractImport hook.
 */
export interface ImportInfo {
  /** The module/package name being imported */
  moduleName: string;
  /** Full import statement text for display */
  signature: string;
  /** If true, the hook already created unresolved references itself */
  handledRefs?: boolean;
}

/**
 * Context object passed to language hooks that need to call back into the core extractor.
 * Provides a controlled API surface — hooks can create nodes, visit children, and add
 * references without accessing the full TreeSitterExtractor internals.
 */
export interface ExtractorContext {
  /** Create a node and add it to the extraction result */
  createNode(kind: NodeKind, name: string, node: SyntaxNode, extra?: Partial<Node>): Node | null;
  /** Visit a child node (dispatches through the standard visitNode logic) */
  visitNode(node: SyntaxNode): void;
  /** Visit a function body to extract calls */
  visitFunctionBody(body: SyntaxNode, functionId: string): void;
  /**
   * Walk a declaration's initializer as code the scope on top of the stack
   * runs, the way a function body is walked (`functionId` as for
   * visitFunctionBody). When the hook then reports the node handled, the
   * function-as-value scan the dispatcher runs over it skips what was walked
   * here: the walk captured those candidates already.
   */
  walkInitializer(node: SyntaxNode, functionId?: string): void;
  /**
   * Visit the items of a module that is a namespace and no scope: each is
   * contained by the module, and is otherwise extracted as it would be at the
   * top of the file (a function stays a function, its qualified name has no
   * module in it, and the file's references stay the file's).
   */
  visitModuleItems(body: SyntaxNode, moduleId: string): void;
  /** Reference the types a type annotation names, as a signature's are. */
  referenceTypes(type: SyntaxNode, fromNodeId: string): void;
  /** Add an unresolved reference */
  addUnresolvedReference(ref: UnresolvedReference): void;
  /** Push a node ID onto the scope stack (for containment/qualified name building) */
  pushScope(nodeId: string): void;
  /** Pop the last node ID from the scope stack */
  popScope(): void;
  /** Current file path */
  readonly filePath: string;
  /** Current source text */
  readonly source: string;
  /** Stack of parent node IDs (current scope) */
  readonly nodeStack: readonly string[];
  /** All nodes extracted so far */
  readonly nodes: readonly Node[];
}

/**
 * Language-specific extraction configuration.
 *
 * Each supported language provides an implementation of this interface
 * that configures which AST node types to look for and how to extract
 * language-specific details like signatures, visibility, and imports.
 */
export interface LanguageExtractor {
  /**
   * Optional source transform applied immediately before the grammar parses the
   * file. Used to work around grammar gaps that would otherwise corrupt the
   * parse tree (e.g. C# blanks conditional-compilation directive lines the
   * grammar mis-parses inside enum bodies). MUST preserve byte offsets (replace
   * removed text with spaces, keep newlines) so node positions and getNodeText
   * stay correct; the returned string is used for both parsing and extraction.
   * `filePath` lets a transform key off the concrete file extension when one
   * language id serves several dialects (C++ also parses `.metal` shaders).
   */
  preParse?: (source: string, filePath?: string) => string;
  /**
   * Read `getSignature` from the source as the file has it, not from
   * `preParse`'s output, when the preParse blanks syntax a reader of the
   * signature still wants: a Delphi parameter's attribute, `const [ref] AValue`
   * or `const [MVCFromBody] Person` (#2545). Offsets are the same in both.
   */
  signatureAsWritten?: boolean;
  /**
   * Whether a re-export's import node (`export … from`) keeps its statement as
   * the file writes it, not as `preParse` left it, given the source as
   * written: TypeScript asks for a file whose `export type *` it blanks
   * (#2474). The kernel route reads the same answer (kernel/index.ts).
   */
  reExportAsWritten?: (source: string) => boolean;
  /**
   * Give `preParse`'s output to the grammar only, and read every text from the
   * source as the file has it: for a `preParse` that writes a stand-in where
   * the file writes something the grammar refuses (a reserved word as a JSX
   * name, #3498), so that nothing read from the tree is a stand-in. Offsets
   * are the same in both.
   */
  readAsWritten?: boolean;
  /**
   * With `readAsWritten`: whether the kernel, which reads the bytes it parsed,
   * stored one of `preParse`'s stand-ins, given every string of its tables.
   * Such a file is read by the wasm extractor instead (kernel/index.ts).
   */
  standInStored?: (stored: Buffer) => boolean;

  /**
   * Fill in what the shared paths leave out of a node they just made: a
   * trait's visibility, an alias's signature.
   */
  completeNode?: (created: Node, node: SyntaxNode, source: string) => void;

  // --- Node type mappings ---

  /** Node types that represent functions */
  functionTypes: string[];
  /**
   * A bodiless function that is the function's whole declaration, not one
   * overload of an implementation that follows it: TypeScript's
   * `function_signature` in an ambient context (`declare function f(): void;`,
   * a declaration file's own or its `declare module` body's), never in a
   * namespace. Extracted as a function, like a `functionTypes` node.
   */
  isAmbientFunction?: (node: SyntaxNode, filePath: string) => boolean;
  /** Node types that represent classes */
  classTypes: string[];
  /** Node types that represent methods */
  methodTypes: string[];
  /** Node types that represent interfaces/protocols/traits */
  interfaceTypes: string[];
  /** Node types that represent structs */
  structTypes: string[];
  /** Node types that represent unions */
  unionTypes?: string[];
  /** Node types that represent enums */
  enumTypes: string[];
  /** Node types that represent enum members/cases (e.g. Swift: 'enum_entry', Rust: 'enum_variant') */
  enumMemberTypes?: string[];
  /** Node types that represent type aliases (e.g. `type X = ...`) */
  typeAliasTypes: string[];
  /** Node types that represent imports */
  importTypes: string[];
  /** Node types that represent function calls */
  callTypes: string[];
  /**
   * Node types that represent variable declarations (const, let, var, etc.).
   * By default the core names each declared variable from the node's direct
   * `identifier` or `variable_declarator` children (`extractVariable` in
   * tree-sitter.ts). A grammar that nests the names deeper, like Swift's
   * `pattern` or Lua's `variable_list`, gets its own branch there; there is no
   * per-language hook for it.
   */
  variableTypes: string[];
  /** Node types that represent class fields (extracted as 'field' kind inside class bodies) */
  fieldTypes?: string[];
  /** Node types that represent class properties (extracted as 'property' kind inside class bodies) */
  propertyTypes?: string[];

  // --- Field name mappings ---

  /** Field name for identifier/name */
  nameField: string;
  /** Field name for body */
  bodyField: string;
  /** Field name for parameters */
  paramsField: string;
  /** Field name for return type */
  returnField?: string;

  // --- Existing hooks ---

  /** Override symbol name extraction (e.g. ObjC multi-part selectors). */
  resolveName?: (node: SyntaxNode, source: string) => string | undefined;

  /**
   * Post-process an already-extracted name to recover a real identifier from a
   * name still mangled by a macro the pre-parse didn't blank (C/C++:
   * `MACRO Ret name(` misparses to the name "Ret name"). Applied to every name
   * this extractor produces, so it MUST be a no-op on a well-formed name — only
   * C/C++ set it, because a mangled name there is unambiguous (an internal space),
   * whereas e.g. Kotlin/Scala backtick identifiers legitimately contain spaces.
   */
  recoverMangledName?: (name: string) => string;

  /** Extract property name when the generic name walk fails (e.g. ObjC @property). */
  extractPropertyName?: (node: SyntaxNode, source: string) => string | null;

  /** Extract signature from node */
  getSignature?: (node: SyntaxNode, source: string) => string | undefined;
  /**
   * Extract a docstring that lives INSIDE the node's body rather than as a
   * preceding comment sibling — the shape `getPrecedingDocstring` cannot see.
   * Python puts a bare string literal first in the body; Julia and Elixir have
   * their own variants. Returns cleaned prose, or undefined when there is none.
   */
  getBodyDocstring?: (node: SyntaxNode, source: string) => string | undefined;
  /**
   * The node that wraps `node` and stands in its place among the declarations
   * around it, when the grammar adds one. The doc comment and annotations
   * written before the declaration precede that wrapper, so both are looked up
   * from it. Dart wraps a member with no body (`Foo._();`, an abstract
   * `void m();`) in a `declaration` node, and Go a type declared on its own
   * (`type Foo struct{…}`) in a `type_declaration`. Returns undefined when
   * there is none.
   */
  getDeclarationWrapper?: (node: SyntaxNode) => SyntaxNode | undefined;
  /**
   * Node types that may stand between a declaration and the comments written
   * above it without ending the comment run its docstring is read from. Dart
   * writes annotations there (`/// Builds it.` `@override` `Widget build(…)`):
   * each one is stepped over, and comments on either side of it still join.
   */
  docstringStepOverTypes?: string[];
  /**
   * Leave out of a docstring the comments that belong to the line above it:
   * one written after code on its line, and any that begins on the line such
   * a comment ends. In Go, `var origin = Point{} // the origin.` comments that
   * line and never documents the declaration below it.
   */
  docstringSkipsTrailingComments?: boolean;
  /**
   * Keep in a docstring only the comments that end on the line right above
   * the declaration, together with the ones written on the lines just before
   * them: a blank line ends it. That is Go's doc comment, the one go doc
   * shows, so a section banner or a note a blank line separates from a
   * declaration documents nothing.
   */
  docstringSkipsDetachedComments?: boolean;
  /**
   * Leave out of a docstring's text the comment directives Go tools read, like
   * `//go:embed static`, `//nolint:errcheck` or `//export F`, as go doc does:
   * a declaration whose only comment is a directive has no doc.
   */
  docstringSkipsDirectives?: boolean;
  /**
   * Node types that may stand between a declaration and the decorators written
   * before it without ending the scan for them. Dart writes comments there
   * (`@override` `// ignore: must_call_super` `void f()`), and an annotation
   * always belongs to the declaration that follows it.
   */
  decoratorStepOverTypes?: string[];
  /** Extract visibility from node */
  getVisibility?: (node: SyntaxNode) => 'public' | 'private' | 'protected' | 'internal' | undefined;
  /** Check if node is exported */
  isExported?: (node: SyntaxNode, source: string) => boolean;
  /** Check if node is async */
  isAsync?: (node: SyntaxNode) => boolean;
  /** Check if node is static */
  isStatic?: (node: SyntaxNode) => boolean;
  /** Check if a method/class is abstract (C++ pure virtual, Java abstract, …). Return true to set; undefined/false leaves the flag unset. */
  isAbstract?: (node: SyntaxNode) => boolean | undefined;
  /** Check if variable declaration is a constant (const vs let/var) */
  isConst?: (node: SyntaxNode) => boolean;
  /**
   * Extract extra symbol-level modifier keywords to persist on the node's
   * `decorators` list (e.g. Kotlin `expect`/`actual` multiplatform markers).
   * Called generically for every created node; return undefined/[] when none.
   * Used by the resolver to link `expect` declarations to their `actual`
   * implementations across source sets.
   */
  extractModifiers?: (node: SyntaxNode) => string[] | undefined;

  // --- New config properties ---

  /** Additional node types to treat as class declarations (e.g. Dart: 'mixin_declaration') */
  extraClassNodeTypes?: string[];
  /** Whether methods can be top-level without enclosing class (Go: true) */
  methodsAreTopLevel?: boolean;
  /**
   * Skip a bodiless class node as a forward declaration / elaborated type,
   * mirroring the bodiless-struct/enum skip. Set only for languages where a
   * bodiless `class` specifier is NOT a complete definition — C/C++
   * (`class Foo;` is a forward decl). Leave unset for languages where a
   * bodiless class IS complete (Kotlin `class Empty`, Scala `case object`). (#1093)
   */
  skipBodilessClass?: boolean;
  /**
   * Keep a bodiless struct node — it IS a complete definition, not a forward
   * declaration. Set only for languages where a bodiless `struct` is complete:
   * Rust's unit struct (`struct Unit;`). Leave unset for C/C++, where
   * `struct Foo;` is a forward declaration.
   *
   * Opposite polarity from `skipBodilessClass` (#1093) because the defaults
   * differ: a bodiless CLASS is kept unless a language opts into skipping,
   * a bodiless STRUCT is skipped unless a language opts into keeping. The
   * hardcoded C# `record_declaration` carve-out (#831) is the same situation
   * predating this flag.
   */
  allowBodilessStruct?: boolean;
  /** NodeKind to use for interface-like declarations (Rust: 'trait'). Default: 'interface' */
  interfaceKind?: NodeKind;

  // --- New hooks ---

  /**
   * Custom node visitor. Return true if the node was fully handled (skip default dispatch).
   * Used by languages with fundamentally different AST structures (e.g. Pascal).
   */
  visitNode?: (node: SyntaxNode, ctx: ExtractorContext) => boolean;

  /**
   * Synthesize members that exist at compile time but not in the source AST,
   * called at the end of class extraction with the class still on the scope
   * stack (so `ctx.createNode` attaches containment + qualified names) and the
   * class's real members already extracted (so the hook can skip a member the
   * source explicitly declares). Used by Java for Lombok-generated accessors
   * (`@Getter`/`@Setter`/`@Data`/`@Value`/`@Builder` → `getX`/`setX`/`builder`/
   * `equals`/`hashCode`/`toString` + the `log` field), which are otherwise
   * invisible and break call-chain analysis (#912). The created nodes carry a
   * `lombok` decorator + a docstring naming the generating annotation, so an
   * agent can tell them apart from hand-written code.
   */
  synthesizeMembers?: (classNode: SyntaxNode, ctx: ExtractorContext) => void;

  /**
   * Classify a class_declaration node when the grammar reuses one node type
   * for multiple concepts (e.g. Swift uses class_declaration for classes, structs, and enums).
   */
  classifyClassNode?: (node: SyntaxNode) => 'class' | 'struct' | 'enum' | 'interface' | 'trait' | 'module';

  /**
   * Classify a methodTypes node when the grammar reuses one node type for
   * both callable and data members (#808): TS/JS class FIELDS
   * (`public_field_definition` / `field_definition`) are methods only when
   * their value is callable (`onClick = () => {}`); a plain field
   * (`public fonts: Fonts;`, `count = 0`) is a property. C++ also lists
   * `field_declaration` in methodTypes so pure-virtual methods (`= 0`) can
   * mint nodes (#1727); non-callable field_declarations return `'skip'` so
   * the walker still descends (data-member initializers keep their call
   * edges). Default: 'method'.
   */
  classifyMethodNode?: (node: SyntaxNode) => 'method' | 'property' | 'skip';

  /**
   * Resolve the body node for a function/method/class when it's not a child field.
   * (e.g. Dart puts function_body as a sibling, not a child.)
   */
  resolveBody?: (node: SyntaxNode, bodyField: string) => SyntaxNode | null;

  /**
   * The code a class header holds, in source order: a constructor parameter's
   * default value, the arguments of a superclass constructor, a delegate
   * (Kotlin's `class A(c: Clock = SystemClock()) : Base(load()), I by Impl()`).
   * A class or enum with a body walks these before its body, with itself in
   * scope, so the calls written there are its own. A bodiless class walks its
   * whole header as its body and doesn't read this.
   */
  classHeaderCode?: (node: SyntaxNode) => SyntaxNode[];

  /**
   * Extract import information from an import node.
   * Return null if the node isn't a recognized import form.
   */
  extractImport?: (node: SyntaxNode, source: string) => ImportInfo | null;

  /**
   * Extract receiver/owner type name from a method declaration.
   * Used by Go to get the struct receiver (e.g., "scrapeLoop" from "func (sl *scrapeLoop) run()").
   * When present, the receiver type is included in the qualified name for better searchability.
   */
  getReceiverType?: (node: SyntaxNode, source: string) => string | undefined;

  /**
   * The scope a class, struct or union declaration writes its name in, when
   * it does: C++'s `SkipList` for an out-of-line nested class `struct
   * SkipList<Key, Comparator>::Node`. The class is qualified under it the way
   * an out-of-line method is under its receiver, and so are its members.
   */
  getClassScope?: (node: SyntaxNode, source: string) => string | undefined;

  /**
   * Extract a function/method's normalized return type name (bare class name,
   * smart-pointer pointee unwrapped), stored on the node as `returnType`. Used
   * by C/C++ so resolution can infer a chained receiver's type from what the
   * inner call returns (`Foo::instance().bar()` → resolve `bar` on `Foo`,
   * issue #645). Return undefined for primitives / void / constructors.
   */
  getReturnType?: (node: SyntaxNode, source: string, name?: string) => string | undefined;

  /**
   * Resolve the actual node kind for a type alias declaration.
   * Used by Go where `type_spec` is the named declaration wrapper for structs/interfaces:
   *   `type Foo struct { ... }` → type_spec (name: "Foo") → struct_type
   * Returns 'struct', 'interface', etc. to override the default 'type_alias' kind,
   * or undefined to keep it as a type alias.
   */
  resolveTypeAliasKind?: (node: SyntaxNode, source: string) => NodeKind | undefined;

  /**
   * Check if a function/method name is a misparse artifact that should be skipped.
   * Used by C/C++ where macros (e.g. NLOHMANN_JSON_NAMESPACE_BEGIN) cause tree-sitter
   * to misparse namespace blocks as function_definitions. When this returns true,
   * the function node is NOT created, but the body is still visited for calls and
   * structural nodes (classes, structs, enums).
   */
  isMisparsedFunction?: (name: string, node: SyntaxNode) => boolean;

  /**
   * Detect bare method calls that don't use call expression syntax.
   * Used by Ruby where `reset` (no parens, no receiver) is a method call but
   * tree-sitter parses it as a plain `identifier` node instead of `call`/`method_call`.
   * Returns the callee name if this node is a bare call, or undefined if not.
   */
  extractBareCall?: (node: SyntaxNode, source: string) => string | undefined;

  /**
   * Detect a member read that may run code — Dart's `x.area`, which calls the
   * getter `area` when `area` is one. Returns the ref name (`x.area`) and the
   * node to position it on, or undefined. Emitted as a `references` ref from
   * the function the read is in; the resolver links it only to a getter, with
   * a `calls` edge (a plain field read links nothing). `parent` is the node's
   * parent, handed down by the body walker.
   */
  extractMemberRead?: (node: SyntaxNode, parent?: SyntaxNode) => { name: string; node: SyntaxNode } | undefined;

  /**
   * Node types representing a file-level package/namespace declaration
   * (e.g. Kotlin `package_header`, Java `package_declaration`). When set,
   * the core wraps every top-level declaration in an implicit `namespace`
   * node carrying the FQN, so cross-file import resolution can match by
   * qualifiedName instead of filename (Kotlin filename ≠ class name).
   */
  packageTypes?: string[];

  /** Extract the dotted package name from a package declaration node. */
  extractPackage?: (node: SyntaxNode, source: string) => string | null;
}
