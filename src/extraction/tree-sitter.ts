/**
 * Tree-sitter Parser Wrapper
 *
 * Handles parsing source code and extracting structural information.
 */

import { Node as SyntaxNode, Tree, type Parser } from 'web-tree-sitter';
import * as path from 'path';
import {
  Language,
  Node,
  Edge,
  NodeKind,
  ExtractionResult,
  ExtractionError,
  UnresolvedReference,
} from '../types';
import { getParser, detectLanguage, isLanguageSupported, isFileLevelOnlyLanguage, isGrammarLoaded } from './grammars';
import { NodeIdAllocator, getNodeText, getChildByField, getPrecedingDocstring, BUILTIN_TYPE_NAMES, namedArgCount, namedChildrenOf, childrenOf, sliceUnits, initSignature as initSignatureOf, INIT_SIGNATURE_CHARS } from './tree-sitter-helpers';
import { FN_REF_SPECS, captureFnRefCandidates, goScopedFnRefScopes, type FnRefSpec, type FnRefCandidate } from './function-ref';
import { isGeneratedFile, isMinifiedContent } from './generated-detection';
import type { LanguageExtractor, ExtractorContext } from './tree-sitter-types';
import { EXTRACTORS } from './languages';
import { stripCppTemplateArgs, isCppConstructorDeclaration, cAliasTypeNames, cDeclaratorIdentifier, cMemberTypeNames, isClassLikeDefinition, isUnnamedMemberType, type CTypeName } from './languages/c-cpp';
import { NestedIntervals, recoverCppCastComparison, scanCppBraceScopes, type CppBraceScopes } from './languages/cpp-brace-scopes';
import { appendCppMacroMethods } from './languages/cpp-macro-methods';
import {
  findRubyQuotedAppend, mayHaveRubyQuotedAppend, rubyQuotedAppendInRootError, rubyQuotedAppendIsShift,
  RUBY_QUOTED_APPEND_RETRIES,
  RubyBlockParameters, rubyBoundReads,
} from './languages/ruby';
import { rustImplItemOwner, rustImplTypeName } from './languages/rust';
import { rustDeclaredExpressionMacros, rustMacroArgRefs } from './languages/rust-macro-calls';
import { joinSwiftCommentRuns } from './languages/swift';
import { goAliasTypeNames, goEmbeddedTypeName, goInterfaceMethodTypeNames, goStructFieldTypeNames } from './languages/go';
import {
  dartMisparsedCtor, dartMisparsedCtorIn, dartMisparsedGenericCall, dartReceiverOf, dartTypeArgumentsType,
  isDartTypeName, pushDartTypeAliasRefs, pushDartTypeRefs,
} from './languages/dart';
import { cfmlConstructedComponent, cfmlCreatedComponent, isCfIncludeCall } from './languages/cfscript';
import { LiquidExtractor } from './liquid-extractor';
import { RazorExtractor } from './razor-extractor';
import { SvelteExtractor } from './svelte-extractor';
import { AstroExtractor } from './astro-extractor';
import { DfmExtractor } from './dfm-extractor';
import { PASCAL_SYSTEM_NAMES } from './languages/pascal-system';
import { VueExtractor } from './vue-extractor';
import { MyBatisExtractor } from './mybatis-extractor';
import { CfmlExtractor } from './cfml-extractor';
import {
  applyCfmlQueryMasks, cfmlQueryExpressions, mergeCfmlQueryMasks, opaqueCfmlQuerySource, planCfmlQueryMasks,
  type CfmlOpaqueQuery, type CfmlQueryDispute,
} from './cfml-interpolation';
import { extractObjcpp } from './objcpp-extractor';
import { tryKernelExtract, takeDeferredPreParse } from './kernel';
import { kernelMintedCppMacroMethods } from './kernel';
import { indexParseBudgetMs, parseBeforeDeadline, parseTimeoutMessage, parseWithinBudget } from './parse-budget';
import { commonJsRequireRefs } from './commonjs-requires';
import { frameworks } from './lazy-frameworks';
import { pushAll } from '../utils';
import { indexedMemberName } from '../search/object-member-names';

// Re-export for backward compatibility
export { generateNodeId } from './tree-sitter-helpers';

/**
 * RTK Query generated-hook naming convention: `use` + PascalCase endpoint (with
 * an optional `Lazy` variant prefix) + `Query`/`Mutation`. Matches the hook
 * bindings to extract from an `export const {...} = api` destructuring. Kept in
 * sync with the same convention in `callback-synthesizer.ts` (the synth side).
 */
const RTK_HOOK_NAME_RE = /^use[A-Z][A-Za-z0-9]*(?:Query|Mutation)$/;

/** React HOC callees whose result is itself a component — a PascalCase const
 *  initialized with one of these is a component, not a constant (#841). */
const REACT_COMPONENT_HOCS = new Set(['forwardRef', 'memo', 'React.forwardRef', 'React.memo']);

/**
 * Method node types that spell a SIGNATURE — a declaration with no body (#1638).
 *
 * They are a method of whatever type declares them and nothing on their own, so
 * they must not take `extractMethod`'s "no class-like parent, so treat it as a
 * free function" fallback. The other `methodTypes` can: a `method_definition`
 * outside a class really is a function. This one appears outside a class only
 * inside a type literal (`type Handle = { stop(): void }`), whose members
 * `extractTypeAlias` already extracts and attaches to the alias (#359) — take
 * the fallback and the file gains a phantom top-level `function stop` beside
 * the real `Handle::stop`. An abstract class's `abstract send(): void` is
 * one too.
 */
const SIGNATURE_METHOD_NODE_TYPES = new Set(['method_signature', 'abstract_method_signature']);

/** Vue store collections whose object-literal members are the symbols an agent
 *  looks for. Extracted as function nodes so `actions`/`mutations`/`getters` are
 *  findable + readable (the foundation under any later dispatch-bridge synth). */
const VUE_STORE_COLLECTION_NAMES = new Set(['actions', 'mutations', 'getters']);
/** Store-definition callees whose config object carries those collections. */
const VUE_STORE_FACTORY_CALLEES = new Set(['defineStore', 'createStore']);
/** Distinct signals that a file is a Vuex/Pinia store (≥2 ⇒ treat a bare
 *  `const actions = {…}` as a store collection — see looksLikeVueStoreFile). */
const VUE_STORE_FILE_SIGNAL = /\bdefineStore\b|\bcreateStore\b|\bVuex\b|\bmutations\b|\bactions\b|\bgetters\b|\bnamespaced\b/g;

/**
 * Erlang calls that take their real callee as (Module, Function, Args)
 * ARGUMENTS — the spawn/apply family. Keys are the callee as the call site
 * spells it: bare for auto-imported BIFs, `module:function` for remote calls.
 * Used by the erlang branch of extractCall to lift a static MFA pair into a
 * call edge (the spawned/applied function is otherwise invisible to the graph).
 */
/** Compiler-predefined Erlang macros — no `-define` exists to link a use to. */
const ERLANG_PREDEFINED_MACROS = new Set([
  'MODULE', 'MODULE_STRING', 'FILE', 'LINE', 'MACHINE',
  'FUNCTION_NAME', 'FUNCTION_ARITY', 'OTP_RELEASE',
  'FEATURE_AVAILABLE', 'FEATURE_ENABLED',
]);

const ERLANG_MFA_CALLS = new Set([
  'spawn', 'spawn_link', 'spawn_monitor', 'spawn_opt', 'apply',
  'erlang:spawn', 'erlang:spawn_link', 'erlang:spawn_monitor', 'erlang:spawn_opt', 'erlang:apply',
  'proc_lib:spawn', 'proc_lib:spawn_link', 'proc_lib:spawn_opt', 'proc_lib:start', 'proc_lib:start_link',
  'timer:apply_after', 'timer:apply_interval',
  'rpc:call', 'rpc:cast', 'rpc:async_call',
  'erpc:call', 'erpc:cast',
]);

/**
 * Extract the name from a node based on language
 */
function extractName(node: SyntaxNode, source: string, extractor: LanguageExtractor): string {
  const name = extractNameRaw(node, source, extractor);
  // Universal fallback: recover a real identifier from a name still mangled by a
  // macro the pre-parse didn't blank (C/C++ only — see recoverMangledName). A
  // no-op on well-formed names, so a clean name is never altered.
  return extractor.recoverMangledName ? extractor.recoverMangledName(name) : name;
}

function extractNameRaw(node: SyntaxNode, source: string, extractor: LanguageExtractor): string {
  const hookName = extractor.resolveName?.(node, source);
  if (hookName) return hookName;

  // Try field name first
  const nameNode = getChildByField(node, extractor.nameField);
  if (nameNode) {
    // Unwrap pointer_declarator / reference_declarator for C/C++ pointer and
    // reference return types (`int* f()`, `int& f()`, `int&& f()`). Without
    // unwrapping the reference wrapper an inline reference-returning method is
    // named "& f() const" instead of "f" — common in Unreal Engine gameplay
    // headers (`const FGameplayTagContainer& GetActiveTags() const`). Out-of-line
    // defs (`T& C::f()`) already resolve via the qualified-name hook. A
    // pointer_declarator exposes its inner through a `declarator` field; a
    // reference_declarator has none, so it's reached via namedChild(0).
    let resolved = nameNode;
    while (resolved.type === 'pointer_declarator' || resolved.type === 'reference_declarator') {
      const inner = getChildByField(resolved, 'declarator') || resolved.namedChild(0);
      if (!inner) break;
      resolved = inner;
    }
    // C++ user-defined conversion operator: the declarator is an `operator_cast`
    // whose first child is the target type and second is the `() const` tail. Name
    // it `operator <type>` (the conventional spelling) rather than the whole
    // `operator EALSMovementState() const` declarator, so it matches symbolic
    // overloads (`operator+`) and is findable by the type name.
    if (resolved.type === 'operator_cast') {
      const typeNode = resolved.namedChild(0);
      return typeNode ? `operator ${getNodeText(typeNode, source).trim()}` : getNodeText(resolved, source);
    }
    // Handle complex declarators (C/C++)
    if (resolved.type === 'function_declarator' || resolved.type === 'declarator') {
      const innerName = getChildByField(resolved, 'declarator') || resolved.namedChild(0);
      return innerName ? getNodeText(innerName, source) : getNodeText(resolved, source);
    }
    // Lua: `function t.f()` / `function t:m()` — the name node is a dot/method
    // index expression; the simple name is the trailing field/method (the table
    // receiver is captured separately via getReceiverType).
    if (resolved.type === 'dot_index_expression') {
      const field = getChildByField(resolved, 'field');
      if (field) return getNodeText(field, source);
    }
    if (resolved.type === 'method_index_expression') {
      const method = getChildByField(resolved, 'method');
      if (method) return getNodeText(method, source);
    }
    return getNodeText(resolved, source);
  }

  // For Dart method_signature, look inside inner signature types
  if (node.type === 'method_signature') {
    for (const child of namedChildrenOf(node)) {
      if (child && (
        child.type === 'function_signature' ||
        child.type === 'getter_signature' ||
        child.type === 'setter_signature' ||
        child.type === 'constructor_signature' ||
        child.type === 'factory_constructor_signature'
      )) {
        // Find identifier inside the inner signature
        for (const inner of namedChildrenOf(child)) {
          if (inner?.type === 'identifier') {
            return getNodeText(inner, source);
          }
        }
      }
    }
  }

  // Arrow/function expressions get their name from the parent variable_declarator,
  // not from identifiers in their body. Without this, single-expression arrow
  // functions like `const fn = () => someIdentifier` get named "someIdentifier"
  // instead of "fn", because the fallback below finds the body identifier.
  if (node.type === 'arrow_function' || node.type === 'function_expression' || node.type === 'generator_function') {
    return '<anonymous>';
  }

  // Fall back to first identifier child
  for (const child of namedChildrenOf(node)) {
    if (
      child &&
      (child.type === 'identifier' ||
        child.type === 'type_identifier' ||
        child.type === 'simple_identifier' ||
        child.type === 'constant')
    ) {
      return getNodeText(child, source);
    }
  }

  return '<anonymous>';
}

/**
 * The type a Java or TypeScript supertype clause names, without its type
 * arguments: `Store` for `implements Store<String>`, `a.Base` for `extends
 * a.Base<Integer>`, `ns.Other` for TypeScript's `implements ns.Other<number>`.
 * The grammars wrap a parameterized supertype in a `generic_type` whose first
 * child is the name; the index holds the interface or class under that name,
 * so the full text (`Store<String>`) matched nothing and a class implementing
 * a generic interface had no `implements` edge, nor the interface-impl links
 * that follow from it. Any other node is its own text, as before.
 */
function supertypeName(node: SyntaxNode, source: string): string {
  if (node.type === 'generic_type') {
    const named = node.namedChildren.find((c: SyntaxNode) => c.type !== 'type_arguments');
    if (named) return getNodeText(named, source);
  }
  return getNodeText(node, source);
}

/**
 * Resolve a Scala type node to its base type NAME for name-matching — unwrapping
 * `generic_type` (`Monoid[Int]` → `Monoid`), taking the last segment of a
 * qualified `stable_type_identifier` (`cats.Functor` → `Functor`), and falling
 * back to a descendant `type_identifier`. Returns null for non-type nodes.
 * Shared by Scala inheritance and type-reference extraction.
 */
function scalaBaseTypeName(node: SyntaxNode | null, source: string): string | null {
  if (!node) return null;
  switch (node.type) {
    case 'type_identifier':
    case 'identifier':
      return getNodeText(node, source);
    case 'generic_type':
      // `<base> type_arguments` — the base type is the first named child.
      return scalaBaseTypeName(node.namedChild(0), source);
    case 'stable_type_identifier':
    case 'stable_identifier': {
      // Qualified `a.b.C` — match on the simple (last) segment.
      const ids = node.namedChildren.filter(
        (c: SyntaxNode) => c.type === 'type_identifier' || c.type === 'identifier'
      );
      const last = ids[ids.length - 1];
      return last ? getNodeText(last, source) : null;
    }
    default: {
      const id = node.namedChildren.find((c: SyntaxNode) => c.type === 'type_identifier');
      return id ? getNodeText(id, source) : null;
    }
  }
}

/**
 * A C# callee without the type arguments it ends in: `store.Get<int>` →
 * `store.Get` (#4089). Those of its receiver (`Cache<int>.Get`) stay. Mirrored
 * in the kernel (csharp.rs strip_type_args).
 */
function stripCsharpTypeArgs(callee: string): string {
  if (!callee.endsWith('>')) return callee;
  let depth = 0;
  for (let i = callee.length - 1; i > 0; i--) {
    if (callee[i] === '>') depth++;
    else if (callee[i] === '<' && --depth === 0) return callee.slice(0, i).trimEnd();
  }
  return callee;
}

/**
 * The class a C# declared type names, as `new T()` would name it: `Foo`,
 * `List<Foo>` → `List`, `Ns.Foo` / `global::Foo` → `Foo`, `Foo?` → `Foo`.
 * Predefined, array, tuple and pointer types name no class → null. Mirrored
 * in the kernel (csharp.rs class_type_name).
 */
function csharpClassTypeName(node: SyntaxNode | null, source: string): string | null {
  if (!node) return null;
  switch (node.type) {
    case 'identifier':
      return getNodeText(node, source) || null;
    case 'generic_name':
      return csharpClassTypeName(node.namedChildren.find((c: SyntaxNode) => c.type === 'identifier') ?? null, source);
    case 'qualified_name':
    case 'alias_qualified_name':
      return csharpClassTypeName(getChildByField(node, 'name'), source);
    case 'nullable_type':
      return csharpClassTypeName(getChildByField(node, 'type'), source);
    default:
      return null;
  }
}

/** First `simple_identifier` in `node`'s subtree (breadth-ish, first-found).
 * Swift's property name nests as `property_declaration → <name> pattern →
 * bound_identifier → simple_identifier`; this resolves it (and the bound name of
 * a Kotlin/Swift property declarator for the shadow prune). For a tuple pattern
 * (`let (a, b)`) it returns the first — acceptable, those are rare for consts. */
function firstSimpleIdentifier(node: SyntaxNode | null): SyntaxNode | null {
  const stack: SyntaxNode[] = node ? [node] : [];
  let guard = 0;
  while (stack.length > 0 && guard++ < 40) {
    const n = stack.shift()!;
    if (n.type === 'simple_identifier') return n;
    for (const c of n.namedChildren) {
      if (c) stack.push(c);
    }
  }
  return null;
}

const PAREN_CALLEE = /^\(\s*(?:\*\s*)?([A-Za-z_][\w.]*)\s*\)$/;

/** A Swift tuple has sibling patterns. Peel grouping parentheses so that
 * `((a, b))` counts but `(a)` does not. Wildcards are patterns too. */
function isSwiftTuplePattern(pattern: SyntaxNode): boolean {
  while (pattern.type === 'pattern') {
    const parts = pattern.namedChildren.filter((c) => c?.type === 'pattern');
    if (parts.length > 1) return true;
    if (!parts[0]) break;
    pattern = parts[0];
  }
  return false;
}

/** Swift property facts: the bound name, whether it's a `let`, and whether it's
 * a *computed* property (a getter block, no stored value — never a constant). */
function swiftPropertyInfo(
  node: SyntaxNode,
  source: string,
): { nameNode: SyntaxNode | null; isLet: boolean; isComputed: boolean } {
  const pattern =
    getChildByField(node, 'name') ??
    node.namedChildren.find((c) => c.type === 'value_binding_pattern' || c.type === 'pattern') ??
    null;
  const binding = node.namedChildren.find((c) => c.type === 'value_binding_pattern');
  const isLet = binding != null && getNodeText(binding, source).trimStart().startsWith('let');
  const isComputed = node.namedChildren.some(
    (c) => c.type === 'computed_property' || c.type === 'protocol_property_requirements',
  );
  return { nameNode: firstSimpleIdentifier(pattern), isLet, isComputed };
}

/**
 * A Ruby constant, or a `scope_resolution` path of constants (`A::B::C`, a
 * top-level `::A` / `::A::B`): what Ruby reads as a constant. A path through
 * a value (`obj::Thing`, `self.class::LIMIT`) is not one.
 */
function isRubyConstantPath(node: SyntaxNode): boolean {
  if (node.type === 'constant') return true;
  if (node.type !== 'scope_resolution') return false;
  const scope = getChildByField(node, 'scope');
  return getChildByField(node, 'name')?.type === 'constant' && (!scope || isRubyConstantPath(scope));
}

/**
 * The class a Ruby call receiver constructs, as written: `Foo` for
 * `Foo.new(key)`, `Billing::Card` for `Billing::Card.new`, `::Foo` for
 * `::Foo.new`. Null for any other receiver, a `new` on a value (`klass.new`)
 * among them.
 */
function rubyConstructedClass(receiver: SyntaxNode, source: string): string | null {
  if (receiver.type !== 'call') return null;
  const method = getChildByField(receiver, 'method');
  const made = getChildByField(receiver, 'receiver');
  if (!method || getNodeText(method, source) !== 'new' || !made || !isRubyConstantPath(made)) return null;
  return getNodeText(made, source);
}

/** True when `node` is (transitively) inside a C function body — i.e. a local,
 * not a file/namespace-scope declaration. Walks the parent chain to the root. */
function hasFunctionAncestor(node: SyntaxNode): boolean {
  let p = node.parent;
  while (p) {
    if (p.type === 'function_definition') return true;
    p = p.parent;
  }
  return false;
}

/**
 * PHP type-position wrapper node kinds (a type-hint is `named_type`,
 * `?Foo` is `optional_type`, `A|B` is `union_type`, `A&B` is
 * `intersection_type`). Used to find the type subtree inside a parameter /
 * property / return position before walking it for class references.
 */
const PHP_TYPE_NODES: ReadonlySet<string> = new Set([
  'named_type', 'optional_type', 'nullable_type',
  'union_type', 'intersection_type', 'disjunctive_normal_form_type',
  'primitive_type',
]);

/**
 * Member-access node kinds whose receiver, when it's a capitalized
 * type/enum/class name, is a real dependency — `Enum.value`, `Type.CONST`,
 * `Foo::BAR`. These VALUE reads (as opposed to `Type.method()` calls, already
 * handled) produced no edge, so a type used only via a static member or enum
 * value looked like nothing depended on it. See {@link extractStaticMemberRef}.
 */
const MEMBER_ACCESS_TYPES: ReadonlySet<string> = new Set([
  'field_access',                       // java (`Foo.BAR`)
  'member_access_expression',           // c# / vb.net (`Foo.Bar`)
  'navigation_expression',              // kotlin / swift (`Foo.bar`)
  'field_expression',                   // scala (`Foo.bar`)
  'class_constant_access_expression',   // php (`Foo::CONST`, `Foo::class`)
  'scoped_property_access_expression',  // php (`Foo::$bar`)
  'qualified_identifier',               // c++ (`Foo::bar`)
]);

/**
 * Languages whose types are Capitalized by convention, so a capitalized
 * member-access receiver is reliably a type (not a local/variable). The
 * static-member/value-read pass is gated to these — the ones where it was the
 * confirmed residual frontier (enum-value / static-field reads). TS/JS/Python
 * are deliberately excluded, and a measured A/B confirms the call: extending the
 * pass to them adds ZERO coverage — in import-based languages you must `import` a
 * type before any `Type.MEMBER` read, so the import edge already covers it (the
 * static read is pure duplication) — while adding real graph noise (+1813 edges /
 * +2448 `references` on excalidraw, the retrieval-perf benchmark, all pointing at
 * already-covered types). Don't re-add `member_expression`/`attribute` here.
 * VB.NET (#2305) sends every member read with its receiver instead, and its
 * resolver decides whether the receiver is a type (see extractVbMemberRead).
 * Rust imports too, but a variant is usually written through a path that names
 * its module, not its enum (`mode::Mode::A` under `use crate::mode;`), so no
 * `use` names the enum at all (#2328).
 */
const STATIC_MEMBER_LANGS: ReadonlySet<string> = new Set([
  'java', 'csharp', 'kotlin', 'swift', 'scala', 'dart', 'php', 'cpp', 'vbnet', 'rust',
]);

/**
 * Parents of a Rust `scoped_identifier` that is not a member written as a
 * value or a pattern: the prefix of a longer path, or a `use` tree.
 */
const RUST_NON_MEMBER_PATH_PARENTS: ReadonlySet<string> = new Set([
  'scoped_identifier', 'scoped_type_identifier',
  'use_declaration', 'use_list', 'scoped_use_list', 'use_as_clause', 'use_wildcard',
]);

/**
 * VB.NET receivers no project type can be named: the namespace roots
 * (`System.IO.Path`, `My.Settings`, `Global.X`) and the built-in type keywords
 * (`String.Empty`, `Integer.MaxValue`). A read through one, or a path that
 * starts with one, is never sent.
 */
const VB_NON_TYPE_RECEIVERS =
  /^(?:Global|System|Microsoft|My|Boolean|Byte|Char|Date|Decimal|Double|Integer|Long|Object|SByte|Short|Single|String|UInteger|ULong|UShort)$/i;

/**
 * Tree-sitter node kinds that represent constructor invocations
 * (`new Foo()` and friends). Used by extractInstantiation to emit
 * an `instantiates` reference targeting the class name.
 */
const INSTANTIATION_KINDS: ReadonlySet<string> = new Set([
  'new_expression',                  // typescript / javascript / tsx / jsx
  'object_creation_expression',      // java / c#
  'instance_creation_expression',    // some grammars
  'composite_literal',               // go — `Widget{...}` / `pkga.Widget{...}`
  'struct_expression',               // rust — `Widget { n: 1 }` / `m::Widget { .. }`
  'instance_expression',             // scala — `new Monoid[Int] { ... }`
]);

/**
 * TreeSitterExtractor - Main extraction class
 */
/**
 * tree-sitter node types (across grammars) for literal expressions in method-
 * call RECEIVER position. A literal's methods are the language's builtins —
 * `", ".join`, `"x".toUpperCase()`, `5.times`, `[].concat` — never project
 * symbols, so a member call on one must not emit a `calls` ref that bare-name
 * matching could bind to an unrelated same-named project function (#1230).
 */
const LITERAL_RECEIVER_TYPES = new Set([
  // strings
  'string', 'string_literal', 'interpreted_string_literal', 'raw_string_literal',
  'template_string', 'concatenated_string', 'formatted_string', 'f_string',
  'line_string_literal', 'string_content', 'heredoc_body',
  // numbers
  'number', 'number_literal', 'integer', 'integer_literal', 'float',
  'float_literal', 'int_literal', 'decimal_integer_literal', 'real_literal',
  // chars / runes / regex / booleans / null-likes
  'char_literal', 'character_literal', 'rune_literal', 'regex', 'regex_literal',
  'true', 'false', 'boolean_literal', 'bool_literal', 'none', 'null', 'nil',
  'nil_literal', 'null_literal', 'undefined',
  // collection literals
  'list', 'list_literal', 'array', 'array_literal', 'array_creation_expression',
  'dictionary', 'dict_literal', 'object', 'tuple', 'set',
]);

/** A Kotlin receiver chain the resolver can type: `a.b`, `this.a`, up to four segments. */
const KOTLIN_RECEIVER_CHAIN = /^(?:this|[A-Za-z_]\w*)(?:\.[A-Za-z_]\w*){1,3}$/;
/**
 * Languages whose member calls go through the TS/JS grammars.
 */
const TS_JS_CHAIN_LANGUAGES = new Set(['typescript', 'tsx', 'javascript', 'jsx']);

/** Languages whose `class` node is a class expression (#2499). */
const CLASS_EXPRESSION_LANGUAGES = new Set(['typescript', 'tsx', 'javascript', 'jsx', 'arkts']);

/** A class expression's head, `class Widget extends Base`: its text up to the body. Mirrored in the kernel (tsjs extract_class). */
function classExpressionHead(source: string, node: SyntaxNode, body: SyntaxNode): string {
  return source.substring(node.startIndex, body.startIndex).replace(/[ \t\r\n]+$/, '');
}

/** Receiver node types (TS/JS grammars) that continue a member chain downward. */
const TS_JS_CHAIN_RECEIVER_TYPES = new Set(['member_expression', 'subscript_expression']);

/**
 * A named object literal owns its function members (#2300): `const api = {
 * load() {…}, save: () => {…} }`, the same object inside an IIFE or another
 * function, or one hung on a path — `window.App = {…}`, `App.utils = {…}`.
 * Each member is a `function` node qualified under its owner (`api::load`,
 * `window.App::init`), and the calls written in it are its own. These are the
 * values a member can hold, and the keys that name one — a computed `[expr]`
 * key names nothing static, so its member's code stays with the owner.
 * Mirrored in the kernel (tsjs/extractors.rs).
 */
const OBJECT_MEMBER_FUNCTION_TYPES: ReadonlySet<string> = new Set(['arrow_function', 'function_expression', 'generator_function']);
const STATIC_OBJECT_KEY_TYPES: ReadonlySet<string> = new Set(['property_identifier', 'string', 'number']);
/**
 * A named object literal's data members (#3408):
 *
 *     const SETTINGS = {
 *       /** How long a session may sit idle. *\/
 *       idleMinutes: 30,
 *       flags: { /** Show the new billing page. *\/ billing: false },
 *     };
 *
 * The owner's signature keeps the first 100 characters of its initializer, and
 * that was the only text of the literal search could reach. A comment written
 * above a member further down was in no node at all, so neither it nor the
 * member it describes could be found.
 *
 * A data member with a comment of its own is a `field` node under its owner
 * (`SETTINGS::idleMinutes`), with the comment as its docstring. A member that
 * holds a nested literal gets one too when something under it does, so that a
 * nested member keeps its whole path (`SETTINGS::flags::billing`).
 *
 * A node only for members with a comment. Giving every member of a long
 * literal a node was measured: a project of a thousand files of plain settings
 * grew to seventeen times its index and took three times as long to build.
 *
 * Every member is listed by name on the owner instead (`objectMembers`:
 * search/object-member-names.ts), when the literal is longer than the owner's
 * signature shows, and a search by name reads that list. Thirty bytes a member
 * where a node is a thousand, so a member without a comment is found by its
 * name too, and any member by a word of its name.
 *
 * A key has to read as a name (`timeoutMs`, `'timeout_ms'`; not `'en-US'` or
 * `42`), and an array's rows are not followed. Function members are the
 * owner's `function` nodes already (#2300). The resolver is never shown these
 * nodes (resolution/object-members.ts), and a listed member is no node at all.
 * Mirrored in the kernel (tsjs/extractors.rs extract_object_data_members).
 */
const OBJECT_LITERAL_WRAPPER_TYPES: ReadonlySet<string> = new Set(['as_expression', 'satisfies_expression', 'parenthesized_expression']);
/** Nesting followed, as a bound on the recursion: no literal a person wrote is this deep. */
const OBJECT_DATA_MEMBER_MAX_DEPTH = 32;
const OBJECT_DATA_MEMBER_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
/** As much of a data member's value as its signature shows. */
const OBJECT_DATA_MEMBER_VALUE_CHARS = 60;
/** The words a value can be that no function and no object literal begins with (plainLeafMemberName). */
const PLAIN_LEAF_WORDS = ['true', 'false', 'null'] as const;
/** A space, a tab or a line break: what stands between a key, its colon and its value. Anything rarer is left to the tree. */
function isPlainSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}
/**
 * The members being listed for one owner: `line` is the last listed member's.
 * `newline` is the first line break at or after `newlineFrom` (-1 for none),
 * which is kept between members.
 */
interface ObjectMemberList {
  names: string[];
  lines: string[];
  line: number;
  newline: number;
  newlineFrom: number;
}
/**
 * Path roots that are the global object: `window.App = {…}` defines the global
 * `App`. (`self` is the global only in a worker; in page code it is far more
 * often `var self = this`, so `self.x = {…}` stays an ordinary path.)
 */
const HOST_GLOBAL_ROOTS: ReadonlySet<string> = new Set(['window', 'globalThis']);
/**
 * A single-file component, whose script blocks the TS/JS extractor reads under
 * the component's own path: what a Vue script default-exports is the component
 * (#3393). Mirrored in the kernel (tsjs/extractors.rs), which never sees one.
 */
const SFC_SCRIPT_HOST_FILE = /\.(?:vue|svelte|astro)$/i;
/** The field of a `this.<field>.<method>()` receiver: public or ES private (#1496, #1987). */
const THIS_FIELD_PROPERTY_TYPES = new Set(['property_identifier', 'private_property_identifier']);
/** A Swift receiver that is a path of types, `API.PackageController.GetRoute` — two segments or more, each capitalized. */
const SWIFT_TYPE_PATH_RECEIVER = /^(?!Self\.)[A-Z]\w*(?:\.[A-Z]\w*)+$/;
/**
 * Go builtins whose result the call writes the type of — `new(T)`, `make(T, …)`,
 * `append(xs, …)` — and so no factory chain's head (#3237). Mirrored in the
 * kernel's extract_call (go.rs).
 */
const GO_TYPED_BUILTINS: ReadonlySet<string> = new Set(['new', 'make', 'append']);
/** tree-sitter-go nodes of a named type, one that can have methods: `Route`, `pkg.Route`, `List[int]`. */
const GO_NAMED_TYPE_NODES: ReadonlySet<string> = new Set(['type_identifier', 'qualified_type', 'generic_type']);

/**
 * The named type a Go `new(T)` / `make(T, …)` call writes, without its
 * whitespace (`new(pkg.Route)` → `pkg.Route`); null for any other type
 * (`new(*T)`, `make([]T, n)`). Mirrored in the kernel's extract_call (go.rs).
 */
function goBuiltinNamedType(call: SyntaxNode, source: string): string | null {
  const first = getChildByField(call, 'arguments')?.namedChild(0);
  return first && GO_NAMED_TYPE_NODES.has(first.type) ? getNodeText(first, source).replace(/\s+/g, '') : null;
}

/**
 * Swift wrappers that leave a call's target the same. tree-sitter-swift binds
 * a prefix operator to the leftmost operand, so `!isReady()` parses as
 * `(!isReady)()` and `!store.contains(x)` as `(!store).contains(x)`; and
 * `try`/`await` (and Swift 6.2's `unsafe`) before a chain bind to the part
 * before its last call, so `try! A().b()` parses as `(try! A()).b()`. An
 * implicit member's leading `.` (`.success(x)`) is part of the name, not a
 * wrapper. Mirrored in the kernel's swift.rs.
 */
function isSwiftCallWrapper(node: SyntaxNode, source: string, kind = node.type): boolean {
  if (kind === 'try_expression' || kind === 'await_expression' || kind === 'unsafe_expression') return true;
  return kind === 'prefix_expression' && !getNodeText(node, source).startsWith('.');
}

/** The operand a {@link isSwiftCallWrapper} wraps. */
function swiftWrappedOperand(node: SyntaxNode): SyntaxNode | null {
  return getChildByField(node, node.type === 'prefix_expression' ? 'target' : 'expr');
}

/** Strip {@link isSwiftCallWrapper} wrappers off a Swift callee or receiver. */
function peelSwiftCallWrappers(node: SyntaxNode, source: string): SyntaxNode {
  let cur = node;
  while (isSwiftCallWrapper(cur, source)) {
    const inner = swiftWrappedOperand(cur);
    if (!inner) break;
    cur = inner;
  }
  return cur;
}

// Keeping every prefix of Factory.a().b()... would produce quadratic output.
const SWIFT_INITIALIZER_CHAIN_MAX_LINKS = 16;

interface SwiftInitializerCall {
  operand?: SyntaxNode;
  name: string;
  links: number;
  reference: boolean;
}

function swiftInitializerTarget(
  node: SyntaxNode, source: string, hasOperator: (value: SyntaxNode) => boolean,
): SyntaxNode {
  const kind = node.type;
  if (kind === 'simple_identifier' || kind === 'navigation_expression' || kind === 'call_expression') return node;
  // Follow arithmetic before unwrapping groups: x + (f)() calls f, (x + f)() does not.
  return swiftGroupedTarget(swiftCallTarget(node, source) ?? node, source, hasOperator);
}

/** A grouped callee has exactly one value, independently of comments. */
function swiftGroupedTarget(
  target: SyntaxNode, source: string, hasOperator?: (value: SyntaxNode) => boolean,
): SyntaxNode {
  while (target.type === 'tuple_expression') {
    const values = target.childrenForFieldName('value');
    if (values.length !== 1 || !values[0]) break;
    // In (x + Factory.make().apply)() or (-f(_:))(), the group names
    // the operator result. Check through calls and navigation before peeling.
    if (hasOperator?.(values[0])) break;
    target = peelSwiftCallWrappers(values[0], source);
  }
  return target;
}

/** Follow the same receiver rules as extractCall, using only the identifiers
 * and calls in the initializer. Mirrored in swift.rs. */
function swiftInitializerName(
  node: SyntaxNode, source: string, resolved: Map<number, SwiftInitializerCall>,
  hasOperator: (value: SyntaxNode) => boolean,
): [name: string, links: number] | null {
  let callee = swiftInitializerTarget(node, source, hasOperator);
  // Unwrap the function in left!(1) only here. In service!.right(2) the
  // unwrap belongs to the receiver, whose existing name rules still apply.
  while (callee.type === 'postfix_expression' && callee.childForFieldName('operation')?.type === 'bang') {
    const target = callee.childForFieldName('target');
    if (!target) return null;
    callee = swiftInitializerTarget(target, source, hasOperator);
  }
  const calleeKind = callee.type;
  if (calleeKind === 'call_expression') {
    // f(_:)(1) invokes f. A second suffix on maker()() has no name.
    const inner = resolved.get(callee.id);
    return inner?.reference ? [inner.name, inner.links] : null;
  }
  if (calleeKind === 'simple_identifier' || calleeKind === 'bang') {
    return [getNodeText(callee, source), 1];
  }
  if (calleeKind === 'prefix_expression' && callee.firstChild?.type === '.') {
    const member = callee.childForFieldName('target');
    return member?.type === 'simple_identifier' ? ['.' + getNodeText(member, source), 1] : null;
  }
  if (calleeKind !== 'navigation_expression') return null;
  const member = callee.childForFieldName('suffix')?.childForFieldName('suffix');
  const target = callee.childForFieldName('target');
  // A numeric suffix selects a tuple position, even in (handlers.0)(x).
  if (member?.type !== 'simple_identifier' || !target) return null;
  const method = getNodeText(member, source);
  let receiver = swiftInitializerTarget(target, source, hasOperator);
  const receiverKind = receiver.type;
  if (LITERAL_RECEIVER_TYPES.has(receiverKind)) return null;
  if (receiverKind === 'call_expression') {
    const inner = resolved.get(receiver.id);
    if (!inner || inner.reference) return [method, 1];
    // Keep the count saturated so an uppercase method cannot restart the chain.
    if (inner.links >= SWIFT_INITIALIZER_CHAIN_MAX_LINKS) return [method, inner.links];
    return [/^[A-Z]/.test(inner.name) ? `${inner.name}().${method}` : method, inner.links + 1];
  }
  if (receiverKind === 'simple_identifier') {
    const name = getNodeText(receiver, source);
    const implicit = ['self', 'this', 'cls', 'super'].includes(name);
    return [implicit ? method : `${name}.${method}`, 1];
  }

  // Keep qualified type paths like API /* ... */ .Service, omit instance paths.
  const path: string[] = [];
  while (receiver.type === 'navigation_expression') {
    const suffix = receiver.childForFieldName('suffix')?.childForFieldName('suffix');
    const parent = receiver.childForFieldName('target');
    if (suffix?.type !== 'simple_identifier' || !parent) return [method, 1];
    path.push(getNodeText(suffix, source));
    receiver = swiftInitializerTarget(parent, source, hasOperator);
  }
  if (receiver.type !== 'simple_identifier') return [method, 1];
  path.push(getNodeText(receiver, source));
  const name = path.reverse().join('.');
  return [SWIFT_TYPE_PATH_RECEIVER.test(name) ? `${name}.${method}` : method, 1];
}

/**
 * A Rust callee path without its turbofish type arguments: `Vec::<u8>::new`
 * calls `Vec::new`, `Store::with_capacity::<u8>` calls `Store::with_capacity`.
 * The arguments' brackets nest (`::<Vec<u8>>`), and the `>` of a `->` is no
 * closing one (`::<fn() -> u8>`). Mirrored in the kernel's strip_turbofish
 * (rustlang.rs): both emit the same bytes.
 */
function stripRustTurbofish(text: string): string {
  if (!text.includes('::<')) return text;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith('::<', i)) {
      let depth = 0;
      let j = i + 2;
      for (; j < text.length; j++) {
        const c = text[j];
        if (c === '<') depth++;
        else if (c === '>' && text[j - 1] !== '-' && --depth === 0) break;
      }
      i = j;
      continue;
    }
    out += text[i];
  }
  return out;
}

/** The most links a Rust receiver chain is kept with (rustReceiverChain). */
const RUST_RECEIVER_CHAIN_MAX_LINKS = 16;

/**
 * The receiver chain a Rust method call is written on, when it is fields and
 * method calls on `self` or on a name: `self.services.store`, `self.store()`,
 * `vis.map`, `self.0`, `x.get::<u8>(1)` — each field by its name or index,
 * each call as `name()`, its arguments and turbofish dropped. Null for any
 * other receiver (a path's call, a literal, parentheses, `?`, `.await`, an
 * index, a macro), and past RUST_RECEIVER_CHAIN_MAX_LINKS links, which keep
 * the bare method name. Mirrored in the kernel's receiver_chain
 * (rustlang.rs): both emit the same bytes.
 */
function rustReceiverChain(node: SyntaxNode, source: string): string | null {
  const links: string[] = [];
  let cur: SyntaxNode | null = node;
  while (cur && links.length <= RUST_RECEIVER_CHAIN_MAX_LINKS) {
    if (cur.type === 'self' || cur.type === 'identifier') {
      const root = getNodeText(cur, source);
      if (links.length === 0 || !/^[A-Za-z_]\w*$/.test(root)) return null;
      return [root, ...links.reverse()].join('.');
    }
    let fieldOf: SyntaxNode | null = cur;
    let call = false;
    if (cur.type === 'call_expression') {
      fieldOf = getChildByField(cur, 'function');
      if (fieldOf?.type === 'generic_function') fieldOf = getChildByField(fieldOf, 'function');
      call = true;
    }
    if (fieldOf?.type !== 'field_expression') return null;
    const field = getChildByField(fieldOf, 'field');
    const name = field ? getNodeText(field, source) : '';
    if (call ? !/^[A-Za-z_]\w*$/.test(name) : !/^(?:[A-Za-z_]\w*|\d+)$/.test(name)) return null;
    links.push(call ? `${name}()` : name);
    cur = getChildByField(fieldOf, 'value');
  }
  return null;
}

// A receiver shares the comments on its inner calls. Keep their spans in
// reverse source order so each link adds only its own comments.
interface SwiftCallComment {
  node: SyntaxNode;
  previous?: SwiftCallComment;
}

/**
 * tree-sitter-swift can attach the call suffix to the whole arithmetic
 * expression: `x + 2 * f()` parses as `(x + 2 * f)()`. Follow only those
 * rhs fields. Parentheses around a function-valued expression stop us.
 * Mirrored in swift.rs.
 */
function isSwiftArithmetic(kind: string): boolean {
  return kind === 'additive_expression' || kind === 'multiplicative_expression';
}

function swiftCallTarget(node: SyntaxNode, source: string): SyntaxNode | null {
  let cur = peelSwiftCallWrappers(node, source);
  while (isSwiftArithmetic(cur.type)) {
    const rhs = getChildByField(cur, 'rhs');
    // `x + -(y)` has only an anonymous operator token before the suffix.
    if (!rhs?.isNamed) return null;
    cur = peelSwiftCallWrappers(rhs, source);
  }
  return cur;
}

/**
 * Identifier-rooted member chains have no inferred property type (#1566),
 * including host API chains (#1707). Keep the existing `window.MyNamespace`
 * escape for project globals; call-result and `this` receivers have their own
 * paths and are outside this guard.
 */
function isUnresolvedTsJsChain(node: SyntaxNode, source: string): boolean {
  let cur: SyntaxNode | null = node;
  while (cur && TS_JS_CHAIN_RECEIVER_TYPES.has(cur.type)) {
    cur = getChildByField(cur, 'object');
  }
  return !!cur && cur.type === 'identifier' && getNodeText(cur, source) !== 'window';
}

/**
 * TS/JS wrappers that leave a member call's receiver the same object:
 * `(x).m()`, `x!.m()`, `(x as T).m()`, `(x satisfies T).m()`, `(<T>x).m()`
 * and `(await x).m()` all call `m` on what `x` holds.
 */
const TS_JS_TRANSPARENT_RECEIVER_TYPES = new Set([
  'parenthesized_expression', 'non_null_expression', 'as_expression',
  'satisfies_expression', 'type_assertion', 'await_expression',
]);

/**
 * tree-sitter-typescript parses `await f<T>(x)` as a call whose callee is
 * `await f` (#2586), and a prefix operator over a generic call the same way:
 * `!settings.get<boolean>('X')`, `void apiRequest<T>()`, `typeof load<T>()`.
 * The call is to `f`. Peels every `await` and prefix operator, skipping a
 * comment written after an `await`. Mirrored in the kernel (tsjs/extractors.rs).
 */
function peelTsPrefixedCallee(node: SyntaxNode): SyntaxNode {
  let cur = node;
  while (cur.type === 'await_expression' || cur.type === 'unary_expression') {
    const inner = cur.type === 'unary_expression'
      ? getChildByField(cur, 'argument')
      : cur.namedChildren.find((c: SyntaxNode) => c.type !== 'comment');
    if (!inner) break;
    cur = inner;
  }
  return cur;
}

/**
 * Strip {@link TS_JS_TRANSPARENT_RECEIVER_TYPES} wrappers off a receiver.
 * tree-sitter-typescript parses `a && b!.c()` as `(a && b)!.c()`; the `!`
 * belongs to the right operand, so a non-null over a binary expression peels
 * to that operand.
 */
function peelTsJsReceiver(node: SyntaxNode): SyntaxNode {
  let cur = node;
  while (TS_JS_TRANSPARENT_RECEIVER_TYPES.has(cur.type)) {
    let inner = cur.type === 'type_assertion'
      ? cur.namedChild(cur.namedChildCount - 1)
      : cur.namedChild(0);
    if (cur.type === 'non_null_expression') {
      while (inner?.type === 'binary_expression') inner = getChildByField(inner, 'right');
    }
    if (!inner) break;
    cur = inner;
  }
  return cur;
}

/**
 * The name a TS/JS call's callee writes when it is no member access, past the
 * wrappers that keep it the same callee — `(fn)()`, `fn!()`, `(fn as F)()`,
 * `await f<T>()`, the type arguments of a tagged template's tag
 * (`css<Props>\`…\``) — or null when it names nothing: a call (`connect(map)
 * (View)`, `create<T>()(…)`, `breakpoint('tablet')\`…\``), a function (an
 * IIFE), a subscript (`handlers[type]()`), `(0, fn)()`. Its text used to be
 * the reference's name, an IIFE's whole body among them, which no symbol is.
 * A dotted chain in parentheses keeps its text, `(a.b)()` → `a.b`, as the
 * parenthesized-callee normalization in extractCall reads it. `at` is where the
 * name starts, which is where the reference sits, as a plain `fn()` call's does:
 * scope checks read the name there (a parameter `fn` shadows a namesake).
 */
function tsJsCalleeName(func: SyntaxNode, source: string): { name: string; at: SyntaxNode } | null {
  let cur = peelTsJsReceiver(func);
  while (cur.type === 'instantiation_expression') {
    const inner = getChildByField(cur, 'function') ?? cur.namedChild(0);
    if (!inner) return null;
    cur = peelTsJsReceiver(inner);
  }
  if (cur.type === 'identifier' || cur.type === 'super' || cur.type === 'import') return { name: getNodeText(cur, source), at: cur };
  if (cur.type !== 'member_expression') return null;
  const chain = getNodeText(cur, source).replace(/\s+/g, '');
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(chain) ? { name: chain, at: cur } : null;
}

/**
 * The name a JS/TS string literal spells when it is a plain identifier: `'svc'`
 * or `"getItems"` → the text between the quotes. Null for anything else,
 * including a string with an escape or a character no identifier can hold.
 * Mirrored in the kernel's quoted_identifier.
 */
function quotedIdentifier(node: SyntaxNode | null, source: string): string | null {
  if (node?.type !== 'string') return null;
  return /^(['"])([A-Za-z_$][\w$]*)\1$/.exec(getNodeText(node, source))?.[2] ?? null;
}

/**
 * A TS/JS receiver that subscripts the enclosing class's object: an element
 * of a field, `this.<field>[k]` → `this.<field>[]`, or a field named by a
 * string key, `this['svc']` → `this.svc`. Null for any other subscript.
 * Mirrored in the kernel's this_subscript_of.
 */
function tsThisSubscriptReceiver(node: SyntaxNode, source: string): string | null {
  if (node.type !== 'subscript_expression') return null;
  const objectNode = getChildByField(node, 'object');
  if (!objectNode) return null;
  const object = peelTsJsReceiver(objectNode);
  if (object.type === 'this') {
    const key = quotedIdentifier(getChildByField(node, 'index'), source);
    return key ? `this.${key}` : null;
  }
  if (object.type !== 'member_expression' || getChildByField(object, 'object')?.type !== 'this') return null;
  const property = getChildByField(object, 'property');
  if (!property || !THIS_FIELD_PROPERTY_TYPES.has(property.type)) return null;
  return `this.${getNodeText(property, source)}[]`;
}

/**
 * Whether a TS/JS receiver still collapses to the bare method name: `this` /
 * `super` (the resolver reads the owner off the enclosing class) and a member
 * chain rooted at either or at `window` (the project-global escape of
 * {@link isUnresolvedTsJsChain}). `new C().m()` has its own encoding. A
 * subscript anywhere in the chain does not: the resolver cannot read the
 * receiver back from it, so the bare name would exact-match any project
 * method of that name. (An element of a this-field is typed instead, see
 * {@link tsThisSubscriptReceiver}.)
 */
function keepsBareTsJsReceiver(node: SyntaxNode, source: string): boolean {
  let cur: SyntaxNode | null = node;
  while (cur && TS_JS_CHAIN_RECEIVER_TYPES.has(cur.type)) {
    if (cur.type === 'subscript_expression') return false;
    const object = getChildByField(cur, 'object');
    cur = object ? peelTsJsReceiver(object) : null;
  }
  if (!cur) return false;
  if (cur.type === 'this' || cur.type === 'super') return true;
  return cur.type === 'identifier' && getNodeText(cur, source) === 'window';
}

/**
 * React hooks that bind a NAME to a handler function (`const onPress =
 * useCallback(() => {…}, [])`). The arrow inside is extracted as a function
 * node named by the declarator — see `reactHookBoundName`.
 */
const REACT_HANDLER_HOOKS = /^(?:React\.)?use(?:Callback|EffectEvent|Event)$/;

/** Bare Pascal names that are never a project routine's call (#2514), lowercased. */
const PASCAL_NOT_ROUTINES: ReadonlySet<string> = new Set(['self', 'result', 'true', 'false', 'nil', 'exit', 'break', 'continue']);

/** A routine header of the Pascal source text, for a broken tree's regions (#2514). */
interface PascalTextRoutine {
  line: number;
  classQn: string | null;
  routine: string | null;
  locals: Map<string, string | null>;
}

/**
 * How a Pascal name written without parentheses may run a routine (#2514):
 * as a statement (`call`), for its value (`read`), as an event's method
 * (`ref`), or as a receiver or an indexed value (`recv`). See
 * resolution/pascal-scope.
 */
type PascalNameMode = 'call' | 'read' | 'ref' | 'recv';

/**
 * The declared type a Pascal local takes when it is written out as a routine
 * type (`procedure of object`, `reference to function: Integer`), which no
 * class stands for: a method given to it is a method pointer (#2550). The
 * source text reads the same word off such a declaration.
 */
const PASCAL_ROUTINE_TYPE = 'procedure';

/** A routine header in Pascal source text, its indentation and its dotted name captured (#2514). */
const PASCAL_TEXT_HEADER = /^(\s*)(?:class\s+)?(?:procedure|function|constructor|destructor|operator)\s+([A-Za-z_]\w*(?:<[^>]*>)?(?:\.[A-Za-z_]\w*(?:<[^>]*>)?)*)/i;

/**
 * Names Delphi's conventions give to data, never to a routine: a field
 * (`FCount`), a type (`TList`, `EAbort`), a constant (`MAX_PATH`, `CRLF`).
 * A C library's functions keep their own case (`ERR_get_error`).
 */
const PASCAL_DATA_NAME = /^(?:F[A-Z][a-z]|[TE][A-Z][a-z]|[A-Z][A-Z0-9_]*$)/;

const PASCAL_ROUTINE_KEYWORDS = new Set(['kProcedure', 'kFunction', 'kConstructor', 'kDestructor', 'kOperator']);

/** Type names an implementation header may write for the type its declaration names otherwise. */
const PASCAL_TYPE_SYNONYMS = new Map([['longint', 'integer'], ['longword', 'cardinal'], ['dword', 'cardinal']]);

/** A Pascal routine's declaration, as an implementation header is matched to it (#3453). */
interface PascalRoutineCandidate {
  node: Node;
  /** One `modifier:type` per parameter: what tells overloads apart, with the result type. */
  params: string[];
  signature: string;
  /** The result type a function or an operator declares; '' for a procedure. */
  result: string;
  implemented: boolean;
  overloaded: boolean;
  /** The implementation the node was located at. */
  body?: SyntaxNode;
}

type PendingVisit =
  | null // Leave the function scope after its queued body.
  | { node: SyntaxNode; parent?: SyntaxNode }
  | { node: SyntaxNode; body: SyntaxNode; specs: SyntaxNode[] }
  | { leaveScope: () => void }
  | { node: SyntaxNode; rubySingleton: RubySingletonParts; queueBody: QueueFunctionBody };

function pushChildren(pending: PendingVisit[], parent: SyntaxNode, children: SyntaxNode[]): void {
  // Carry parents forward because reading node.parent walks from the tree root.
  // Push in reverse so the depth-first walk visits siblings in source order.
  for (let i = children.length - 1; i >= 0; i--) {
    const node = children[i];
    if (node) pending.push({ node, parent });
  }
}

type QueueFunctionBody = (body: SyntaxNode | null, defaults: readonly SyntaxNode[]) => void;

interface RubyReceiver {
  definition: SyntaxNode;
  end: number;
  visible: boolean;
}

interface RubyHeredocs {
  openers: Map<number, number>;
  receiverBodies: Map<number, SyntaxNode[]>;
  relocatedDefaults: Map<number, { body: SyntaxNode; walkCalls: boolean }[]>;
  // A scoped body is skipped at its original position. Its flag says whether
  // visiting its children there would activate the file-wide heredoc walk.
  scopedBodies?: Map<number, boolean>;
  bodiesByOpener: Map<number, SyntaxNode>;
  relocatedBodies: Set<number>;
  singletonValueChildren: Map<number, SyntaxNode[]>;
}

interface RubySingletonParts {
  firstNamedChild: boolean;
  enclosing: SyntaxNode[];
  defaults: SyntaxNode[];
  movedHeredocs: readonly SyntaxNode[];
}

/** Match Ruby's FIFO openers, with interpolation heredocs queued inside their parent body. */
function rubyHeredocs(root: SyntaxNode, source: string): RubyHeredocs {
  const openers = new Map<number, number>();
  const receiverBodies = new Map<number, SyntaxNode[]>();
  const relocatedDefaults: RubyHeredocs['relocatedDefaults'] = new Map();
  const bodiesByOpener = new Map<number, SyntaxNode>();
  const relocatedBodies = new Set<number>();
  const singletonValueChildren = new Map<number, SyntaxNode[]>();
  // The outermost method stays the same across nested siblings, even after
  // several defs end. An ordinary header has an outer method but no call scope.
  type MethodContext = { outer?: number; singletonPart?: number; scope?: SyntaxNode };
  type WalkScope = 'file' | 'class' | 'method' | 'header' | 'omitted';
  type HeredocSite = {
    node: SyntaxNode;
    context: MethodContext;
    walk: WalkScope;
    outsideMethod: boolean;
    receiver?: RubyReceiver;
    // The indexed declaration whose default the call walk skips.
    skippedDefault?: SyntaxNode;
    // The hidden singleton whose own reads are excluded by an enclosing singleton.
    hiddenSingleton?: number;
  };
  const outside: MethodContext = {};
  const pending: ((HeredocSite & { parentId?: number }) | null)[] = [
    { node: root, context: outside, walk: 'file', outsideMethod: true },
  ];
  const levels = [{ openers: [] as HeredocSite[], next: 0, valuesOnly: false }];
  while (pending.length > 0) {
    const step = pending.pop();
    if (!step) {
      levels.pop();
      continue;
    }
    const { node, parentId, receiver } = step;
    let context = step.context;
    let walk = step.walk;
    let outsideMethod = step.outsideMethod;
    let hiddenSingleton = step.hiddenSingleton;
    const level = levels[levels.length - 1]!;
    let valuesOnly = level.valuesOnly;
    const children = node.namedChildren;
    const kind = node.type;
    if (kind === 'heredoc_beginning') {
      level.openers.push(step);
    } else if (kind === 'heredoc_body') {
      const opener = level.openers[level.next];
      if (opener) {
        openers.set(node.id, opener.node.startIndex);
        level.next++;
        // Interpolations walk with the opener, even if the parser put the body
        // outside that scope. Use it when matching heredocs nested in the body.
        const openerScope = opener.context.scope;
        if (openerScope) context = opener.context;
        outsideMethod = opener.outsideMethod;
        hiddenSingleton = opener.hiddenSingleton;
        // The parser can place the receiver's heredoc deep in the parameters
        // or body. Direct children are classified by their opener at the def.
        const owner = opener.receiver;
        const bodyEnd = node.endIndex;
        if (valuesOnly) {
          // The call walk never enters this interpolation. For singleton
          // readers, follow its inner heredocs from their openers so a
          // detached default stays separate from a detached receiver.
          singletonValueChildren.set(opener.node.id, children);
          singletonValueChildren.set(node.id, []);
        } else if (owner?.visible && bodyEnd > owner.end && bodyEnd <= owner.definition.endIndex) {
          if (node.startIndex >= owner.end && parentId !== owner.definition.id) {
            const id = owner.definition.id;
            const bodies = receiverBodies.get(id);
            if (bodies) bodies.push(node);
            else receiverBodies.set(id, [node]);
          }
        } else {
          // The value walk reads ordinary headers. Follow the opener whenever
          // a nested singleton separates it from its body, including receivers.
          const skipped = opener.skippedDefault;
          const landing = step.context;
          // Cross-method recovery needs a real owner and a visited destination
          // declaration. An ordinary header is eligible for value reads only.
          const movedDefault = skipped && (
            (opener.context.outer === landing.outer &&
              opener.context.singletonPart !== landing.singletonPart) ||
            (opener.walk === 'header' && step.walk === (landing.scope ? 'method' : 'header') &&
              landing.outer !== undefined && node.startIndex >= skipped.endIndex)
          );
          if (movedDefault) {
            context = opener.context;
            // A body landing in another header moves only its reads.
            const defaults = relocatedDefaults.get(skipped.id) ?? [];
            defaults.push({ body: node, walkCalls: !!landing.scope });
            relocatedDefaults.set(skipped.id, defaults);
            if (landing.scope) {
              context = { ...context, scope: skipped };
            } else {
              valuesOnly = true;
            }
          }
          if (movedDefault || (openerScope && openerScope.id !== landing.scope?.id &&
              parentId !== openerScope.id)) {
            bodiesByOpener.set(opener.node.id, node);
            relocatedBodies.add(node.id);
            if (!valuesOnly && walk !== 'omitted' && (opener.walk === 'method' || opener.walk === 'header')) {
              walk = 'method';
            }
          } else if (hiddenSingleton !== step.hiddenSingleton) {
            // Moving across a hidden singleton only changes singleton readers.
            singletonValueChildren.set(opener.node.id, children);
            singletonValueChildren.set(node.id, []);
          }
        }
        // Only nested singleton readers exclude a body opened outside a method.
        if (outsideMethod) singletonValueChildren.set(node.id, []);
      }
      if (valuesOnly) walk = 'omitted';
      levels.push({ openers: [], next: 0, valuesOnly });
      pending.push(null);
    }
    const singleton = kind === 'singleton_method';
    const method = kind === 'method';
    const object = singleton ? getChildByField(node, 'object') : null;
    const body = singleton || method ? getChildByField(node, 'body') : null;
    const parameters = singleton || method ? getChildByField(node, 'parameters') : null;
    // A def inside a skipped header cannot restart the call walk. For a
    // visited nested singleton, the receiver still runs in the enclosing scope.
    const visible = context.outer === undefined || context.scope !== undefined;
    const walksParameters = singleton && context.scope !== undefined;
    let header = context;
    let inside = context;
    if (visible && (singleton || method)) {
      header = {
        outer: context.outer ?? node.id,
        singletonPart: walksParameters ? node.id : context.singletonPart,
        scope: walksParameters ? context.scope : undefined,
      };
      inside = { ...header, scope: node };
    } else if (visible && kind === 'class') {
      header = inside = outside;
    }
    const childReceiver = object ? { definition: node, end: object.endIndex, visible } : undefined;
    const startsScope = singleton || method || kind === 'class';
    const inherited = startsScope ? undefined : receiver;
    // Match the declaration dispatcher's subtree skips. Inside a method it
    // is the call walker instead, which traverses assignments and modules.
    const dispatches = walk === 'file' || walk === 'class';
    const classLike = kind === 'class' || (dispatches && kind === 'module');
    const classBody = classLike ? getChildByField(node, 'body') : null;
    const name = singleton || method ? getChildByField(node, 'name') : null;
    const skippedAssignment = kind === 'assignment' && (walk === 'file' || (walk === 'class' &&
      (getChildByField(node, 'left') ?? children[0])?.type === 'constant'));
    const callName = dispatches && kind === 'call' && !getChildByField(node, 'receiver')
      ? getChildByField(node, 'method') : null;
    const callText = callName ? getNodeText(callName, source) : undefined;
    const skippedMixin = (callText === 'include' || callText === 'extend' || callText === 'prepend') &&
      (getChildByField(node, 'arguments') || children.some(child => child.type === 'argument_list'));
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (!child) continue;
      const entersScope = child.id === body?.id || (walksParameters && child.id === parameters?.id);
      const isReceiver = child.id === object?.id;
      // An unvisited declaration keeps the nearest indexed default owner.
      const skippedDefault = (startsScope && visible && !isReceiver) || kind === 'heredoc_body'
        ? undefined : step.skippedDefault;
      const hiddenPart = singleton && !visible && !isReceiver;
      let childContext = entersScope ? inside : header;
      // A default opened in the receiver can land inside this very singleton.
      if (isReceiver && walksParameters) childContext = { ...header, singletonPart: child.id };
      let childWalk = walk;
      if (walk === 'omitted' || ((startsScope || kind === 'module') && walk === 'header') ||
          skippedAssignment || skippedMixin) {
        childWalk = 'omitted';
      } else if (singleton || method) {
        if (!name || name.isMissing) childWalk = 'omitted';
        else if (entersScope || walksParameters) childWalk = 'method';
        else childWalk = 'header';
      } else if (classLike) {
        childWalk = classBody ? (child.id === classBody.id ? 'class' : 'omitted')
          : (kind === 'class' ? 'class' : 'omitted');
      }
      pending.push({
        node: child,
        parentId: node.id,
        context: childContext,
        walk: childWalk,
        // A method receiver evaluates in the surrounding scope.
        outsideMethod: visible && startsScope && !isReceiver ? kind === 'class' : outsideMethod,
        receiver: isReceiver ? childReceiver : inherited,
        skippedDefault: visible && !walksParameters && child.id === parameters?.id ? node : skippedDefault,
        hiddenSingleton: hiddenPart ? node.id : hiddenSingleton,
      });
    }
  }
  return { openers, receiverBodies, relocatedDefaults, bodiesByOpener, relocatedBodies, singletonValueChildren };
}

interface CfmlQuerySpan {
  nested: boolean;
  joined?: boolean;
  start: number;
  end: number;
  rejected: boolean;
}

interface CfmlQuerySite {
  text: string;
  offset: number;
  line: number;
  column: number;
  owner: string;
  joined?: boolean;
  refs: UnresolvedReference[];
}

export class TreeSitterExtractor {
  /**
   * The node's prose, from either place it can live: a preceding comment
   * sibling (every language) or a docstring inside the body (Python's bare
   * first-statement string, and the same shape in other languages that opt in
   * via `getBodyDocstring`). When a node carries both, they are joined rather
   * than one winning — they are two separate things the author wrote about the
   * same symbol, and the column holds free text (#1905).
   */
  private docstringFor(node: SyntaxNode): string | undefined {
    const anchor = this.extractor?.getDeclarationWrapper?.(node) ?? node;
    const preceding = getPrecedingDocstring(
      anchor,
      this.source,
      this.extractor?.docstringStepOverTypes,
      this.extractor?.docstringSkipsTrailingComments,
      this.extractor?.docstringSkipsDetachedComments,
      this.extractor?.docstringSkipsDirectives
    );
    const body = this.extractor?.getBodyDocstring?.(node, this.source);
    if (preceding && body) return `${preceding}\n\n${body}`;
    return body || preceding;
  }

  private filePath: string;
  private language: Language;
  private source: string;
  private cfmlQueryBounds?: readonly CfmlQuerySpan[];
  private cfmlQueryExpressions: CfmlQuerySite[] = [];
  private tree: Tree | null = null;
  private rubyHeredocCache?: RubyHeredocs;
  private rubyHeredocs?: RubyHeredocs;
  private rubySingletons = new Map<number, RubySingletonParts>();
  private rubyMovedHeredocs = new Set<number>();
  private nodes: Node[] = [];
  /**
   * The file's nodes by id, the first of an id as `nodes.find` finds it. A
   * member's qualified name is built from the ids on the stack above it, and
   * each was looked for among all the nodes extracted so far: a file of
   * fourteen thousand small classes went through them for every member.
   */
  private nodesById = new Map<string, Node>();
  private nodeIds = new NodeIdAllocator();
  private edges: Edge[] = [];
  private unresolvedReferences: UnresolvedReference[] = [];
  // Spans in the append-only reference list, one per parameter list already scanned inside another.
  private nestedParameterTypeRefs?: Map<number, { start: number; end: number }>;
  private swiftCallStarts?: Map<number, { start: SyntaxNode | null; comment?: SwiftCallComment }>;
  private rubyBoundReads?: Set<number>;
  // Value-reference edges (default ON; set CODEGRAPH_VALUE_REFS=0 to disable; see flushValueRefs).
  // Same-file reads of file-scope const/var symbols → `references` edges so impact analysis catches
  // value consumers ("change this constant/table, affect its readers").
  private static readonly VALUE_REF_LANGS = new Set<string>(['typescript', 'javascript', 'tsx', 'jsx', 'arkts', 'go', 'python', 'rust', 'ruby', 'c', 'java', 'csharp', 'php', 'scala', 'kotlin', 'swift', 'dart', 'pascal']);
  private static readonly MAX_VALUE_REF_NODES = 20_000;
  private readonly valueRefsEnabled = process.env.CODEGRAPH_VALUE_REFS !== '0';
  private fileScopeValues = new Map<string, string>();
  private fileScopeValueCounts = new Map<string, number>(); // file-scope nodes per name (conditional-def detection)
  private valueRefScopes: Array<{ id: string; node: SyntaxNode; name: string }> = [];
  private errors: ExtractionError[] = [];
  // Import nodes made for `export … from` statements: no symbols of the file's own.
  private reExportImports = 0;
  private extractor: LanguageExtractor | null = null;
  private nodeStack: string[] = []; // Stack of parent node IDs
  private inSwiftClosure = false;
  // C/C++ enclosing `namespace ns { … }` names, prepended to every contained
  // symbol's qualifiedName (see visitNode). Prefix-only by design — no
  // namespace NODE is created: `namespace cutlass {` opens in thousands of
  // files, and a node per block would flood search with same-named symbols
  // (the #1093 crowd-out failure mode). Always empty outside C/C++.
  private namespacePrefix: string[] = [];
  // A C++ file whose tree has errors is walked in the scopes its braces
  // open (see enterCppBraceScope): the scan of them, null for every other
  // file, and the class-like nodes extracted so far by the braces of their
  // bodies.
  private cppBraceScopes: CppBraceScopes | null = null;
  private cppPreservedVariables: ReadonlySet<number> | null = null;
  private cppClassScopes = new NestedIntervals<string>();
  private cppClassScopeIds = new Set<string>();
  // C, C++ and Objective-C: whether a class, struct, union or enum defined in
  // the type of a declaration outside any body is walked (see visitNode). Not
  // in a C++ file whose tree has errors and whose braces don't balance: error
  // recovery can close a namespace or a class at the wrong `}`, or run a class
  // past its own, and with no brace scopes to correct it the walked class
  // would land in the wrong scope. C and Objective-C files take the walk even
  // with errors: neither grammar has a namespace or a class written as a type
  // (an @interface or @implementation is not one), and a struct, union or
  // enum body holds fields and enumerators, not functions. Most Objective-C
  // trees have errors; a macro such as `NS_ASSUME_NONNULL_BEGIN` is enough.
  private walkDeclaredTypes = false;
  // C++ local function-pointer bindings, per enclosing symbol:
  // `auto kernel = &flash_fwd_kernel<…>;` recorded as callerId → kernel →
  // {flash_fwd_kernel}, so a later `kernel<<<grid, block>>>(params)` (or plain
  // `kernel(args)`) in the same body emits calls refs to the real target(s)
  // instead of an unresolvable local name. Branch reassignments accumulate —
  // each assigned target is a genuine possible callee. Same-body locality is
  // the precision guard (the #932 table-dispatch philosophy scoped to locals).
  private cppLocalFnPtrs = new Map<string, Map<string, Set<string>>>();
  private pascalRoutineIndex = new Map<string, PascalRoutineCandidate[]>();
  // Paren-less Pascal names (#2514): the names each routine or anonymous
  // method being walked declares itself (innermost last), the class the
  // routine belongs to, how many `with` bodies the walk is inside (a bare name
  // there may be the `with` object's), and per class the names its own data
  // and the unit's data take (lowercased).
  private pascalScopes: Array<{
    locals: Map<string, string | null>;
    classQn: string | null;
    routine: string | null;
    /** The line of the routine's header (0: none), for a broken tree's regions. */
    startLine: number;
  }> = [];
  /** The routine headers of the source text, by line, for a broken tree's regions (#2514). */
  private pascalTextRoutines: PascalTextRoutine[] | null = null;
  private pascalSourceLines: string[] | null = null;
  /** The names a later statement of the file exports, read on first use (see isExportedLater). */
  private laterExports: Set<string> | null = null;
  private pascalWithDepth = 0;
  private pascalDataNameSets = new Map<string, Set<string>>();
  /** Bare names read in an expression, kept until the file shows which are variables (#2514). */
  private pascalReads: Array<{ ref: UnresolvedReference; scope: string; name: string }> = [];
  /** Per routine class (`''`: none), the names the file assigns to or passes to `Inc`/`Dec`. */
  private pascalAssigned = new Map<string, Set<string>>();
  // Function-as-value capture (#756): per-language spec + candidates collected
  // during the walk, gated & flushed into unresolvedReferences at end-of-file
  // (see flushFnRefCandidates).
  private fnRefSpec: FnRefSpec | undefined;
  // A Go candidate also keeps the value container it came from: the flush
  // reads its scope from there when the function shadows the name (#2596).
  private fnRefCandidates: Array<FnRefCandidate & { fromNodeId: string; goNode?: SyntaxNode }> = [];
  /** The Rust macros this file declares to take Rust code (rustDeclaredExpressionMacros); null until a macro is met. */
  private rustDeclaredMacros: ReadonlySet<string> | null = null;
  /**
   * Function values read from Rust macro tokens (#3484). They join
   * fnRefCandidates behind the syntax tree's own at the flush, which keeps
   * one reference per function and name: a value plain code writes stays
   * the one kept, where it was, whatever a macro before it names.
   */
  private rustMacroFnRefCandidates: Array<FnRefCandidate & { fromNodeId: string }> = [];
  // Memoized "is this a Vue store file" verdict (per-extractor = per-file).
  private vueStoreFile: boolean | null = null;
  // An object literal hung on a path (`window.App = {…}`, `ns.mod = {…}`) is
  // named by the path's last link but qualified by the whole path, which its
  // members are then qualified under (see buildQualifiedName, #2300).
  private objectPathOwners = new Map<string, string>();
  // The functions and classes each scope declares, by `${scope id}\0${name}`:
  // what a `Ctor.prototype.m = function () {…}` or `Ctor.m = function () {…}`
  // written in that scope hangs its method on (#2966). TS/JS only.
  private scopeDeclarations = new Map<string, Node>();
  // The function of a `module.exports = {…}` member being extracted: the
  // module exports it, as it does an `exports.x = function` (#2966, #1675).
  private exportedMemberFn: number | null = null;
  // Memoized ownsObjectLiterals verdict (per-extractor = per-file).
  private ownsObjects: boolean | null = null;
  // The members a file lists for the values no declaration holds (extractModuleValueMembers).
  private fileMemberList: ObjectMemberList | null = null;
  // Where a comment could begin in the source, in order: commentMarks().
  private commentMarkOffsets: Int32Array | null = null;
  // Source already went through the extractor's preParse at the kernel route
  // point (this instance is the wasm fallback for a kernel-deferred file) —
  // don't blank it a second time.
  private sourceIsPreParsed = false;
  // The source as the file has it, kept when preParse changed it (by this
  // instance, or at the kernel route point for a deferred file), for an
  // extractor whose signatures read it (`signatureAsWritten`) or whose
  // re-exports keep their statements as written (`reExportAsWritten`).
  private sourceAsWritten: string | null = null;
  // Memoized reExportAsWritten verdict (per-extractor = per-file).
  private reExportsAsWritten: boolean | null = null;

  constructor(
    filePath: string,
    source: string,
    language?: Language,
    options?: { sourceIsPreParsed?: boolean; sourceAsWritten?: string }
  ) {
    this.filePath = filePath;
    this.source = source;
    this.language = language || detectLanguage(filePath, source);
    this.extractor = EXTRACTORS[this.language] || null;
    this.fnRefSpec = FN_REF_SPECS[this.language];
    this.sourceIsPreParsed = options?.sourceIsPreParsed === true;
    if (options?.sourceAsWritten !== undefined && options.sourceAsWritten !== source) {
      this.sourceAsWritten = options.sourceAsWritten;
    }
  }

  /** The text `getSignature` reads: the source as written when the extractor asks for it. */
  private get signatureSource(): string {
    return this.extractor?.signatureAsWritten && this.sourceAsWritten !== null ? this.sourceAsWritten : this.source;
  }

  /**
   * The text an import node reads its statement from: for a re-export, the
   * source as written when the extractor asks (`reExportAsWritten`), so
   * `export type * from './x'` keeps its `type` (#2474).
   */
  private importSource(node: SyntaxNode): string {
    if (node.type !== 'export_statement' || this.sourceAsWritten === null) return this.source;
    this.reExportsAsWritten ??= this.extractor?.reExportAsWritten?.(this.sourceAsWritten) === true;
    return this.reExportsAsWritten ? this.sourceAsWritten : this.source;
  }

  /**
   * Parse and extract from the source code
   */
  extract(parseBudgetMs?: number): ExtractionResult {
    const startTime = Date.now();

    if (!isLanguageSupported(this.language)) {
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [
          {
            message: `Unsupported language: ${this.language}`,
            filePath: this.filePath,
            severity: 'error',
            code: 'unsupported_language',
          },
        ],
        durationMs: Date.now() - startTime,
      };
    }

    const parser = getParser(this.language);
    if (!parser) {
      return {
        nodes: [],
        edges: [],
        unresolvedReferences: [],
        errors: [
          {
            message: `Failed to get parser for language: ${this.language}`,
            filePath: this.filePath,
            severity: 'error',
            code: 'parser_error',
          },
        ],
        durationMs: Date.now() - startTime,
      };
    }

    try {
      // Optional pre-parse source transform (offset-preserving) to work around
      // grammar gaps — e.g. C# blanks conditional-compilation directive lines
      // the grammar mis-parses inside enum bodies (#237). We reassign
      // this.source so downstream getNodeText reads the same bytes the parser
      // saw (identical outside the blanked directive lines). Skipped when the
      // kernel route point already applied it (sourceIsPreParsed).
      //
      // An extractor that reads as written (`readAsWritten`) gives the
      // grammar its preParse output and keeps this.source the file's own:
      // its preParse writes stand-ins, which nothing read from the tree may
      // be (#3498).
      let parsed = this.source;
      if (this.extractor?.readAsWritten) {
        if (this.sourceIsPreParsed) {
          if (this.sourceAsWritten !== null) this.source = this.sourceAsWritten;
        } else if (this.extractor.preParse) {
          parsed = this.extractor.preParse(this.source, this.filePath);
        }
        this.sourceAsWritten = null;
      } else if (this.extractor?.preParse && !this.sourceIsPreParsed) {
        const preParsed = this.extractor.preParse(this.source, this.filePath);
        if (preParsed !== this.source) this.sourceAsWritten = this.source;
        this.source = preParsed;
        parsed = preParsed;
      }
      // Join Swift comments only for the wasm grammar, even on a kernel
      // deferral. References can include a whole closure's text. Read it
      // from this.source, where only composition continuations have moved.
      if (this.language === 'swift') parsed = joinSwiftCommentRuns(parsed);
      // Within the file's budget: a parse that never ends (#3274) is cancelled.
      const budgetMs = parseBudgetMs ?? indexParseBudgetMs(parsed.length);
      const rubyDeadline = this.language === 'ruby' ? Date.now() + budgetMs : 0;
      const cppDeadline = this.language === 'cpp' ? Date.now() + budgetMs : 0;
      const recoveryDeadline = rubyDeadline || cppDeadline;
      if (this.language === 'cfscript') {
        this.tree = parseCfmlQueryMasks(parser, parsed, Date.now() + budgetMs, this.cfmlQueryBounds);
      } else {
        this.tree = recoveryDeadline
          ? parseBeforeDeadline(parser, parsed, recoveryDeadline)
          : parseWithinBudget(parser, parsed, budgetMs);
      }
      this.rubyHeredocCache = undefined;
      this.rubyHeredocs = undefined;
      this.rubySingletons.clear();
      this.rubyMovedHeredocs.clear();
      if (!this.tree) {
        throw new ParseTimeoutError(budgetMs);
      }
      if (this.language === 'ruby' && mayHaveRubyQuotedAppend(parsed, this.tree)) {
        let rubySource = parsed;
        const visibleSites = new Map<number, string>();
        let tentative: Tree | null = null;
        const rootErrorAppend = rubyQuotedAppendInRootError(this.tree.rootNode, parsed, rubyDeadline, visibleSites);
        try {
          for (let attempt = 0; Date.now() < rubyDeadline; attempt++) {
            const append = attempt === 0 && rootErrorAppend ? rootErrorAppend : findRubyQuotedAppend(
              (tentative ?? this.tree).rootNode, rubySource, rubyDeadline, visibleSites, tentative !== null,
              rootErrorAppend ?? undefined,
            );
            if (append === null && tentative && Date.now() < rubyDeadline) {
              this.tree.delete();
              this.tree = tentative;
              tentative = null;
            }
            if (!append || attempt === RUBY_QUOTED_APPEND_RETRIES ||
              (rootErrorAppend && attempt > 0) || Date.now() >= rubyDeadline) break;
            const { operator } = append;
            // Move one ASCII space or tab. Keep the first tree until the whole repair is proved.
            const corrected = rubySource.slice(0, operator - 1) + '<<' +
              rubySource.charAt(operator - 1) + rubySource.slice(operator + 2);
            const retry = parseBeforeDeadline(parser, corrected, rubyDeadline);
            if (!retry) break;
            if ((rootErrorAppend && retry.rootNode.hasError) || !rubyQuotedAppendIsShift(retry.rootNode, append)) {
              retry.delete();
              break;
            }
            tentative?.delete();
            tentative = retry;
            rubySource = corrected;
          }
        } finally {
          tentative?.delete();
        }
      }
      if (this.cfmlQueryBounds && this.tree.rootNode.hasError) {
        // Recovery can put the next wrapper inside an ERROR or read
        // it as arguments. Accept only a clean pair at the exact offsets.
        for (const span of this.cfmlQueryBounds) span.rejected = true;
        const pending = [this.tree.rootNode];
        while (pending.length) {
          const node = pending.pop()!;
          if (!node.hasError && (node.type === 'parenthesized_expression' || node.type === 'arguments')) {
            const span = this.cfmlQueryBounds[node.startPosition.row];
            if (span && node.startIndex + 1 === span.start && node.endIndex === span.end + 1) {
              span.rejected = false;
              continue;
            }
          }
          for (const child of namedChildrenOf(node)) pending.push(child);
        }
      }
      if (this.language === 'cpp' && this.tree.rootNode.hasError) {
        this.cppBraceScopes = scanCppBraceScopes(this.source, Date.now() < cppDeadline);
        if (this.cppBraceScopes) {
          const retry = recoverCppCastComparison(this.tree.rootNode, parsed, this.cppBraceScopes, cppDeadline,
            (corrected) => parseBeforeDeadline(parser, corrected, cppDeadline));
          if (retry) {
            this.tree.delete();
            this.tree = retry.tree;
            if (retry.preservedVariables.size > 0) this.cppPreservedVariables = retry.preservedVariables;
            if (!retry.tree.rootNode.hasError && !this.cppPreservedVariables) this.cppBraceScopes = null;
          }
        }
      }
      this.walkDeclaredTypes =
        this.language === 'c' ||
        this.language === 'objc' ||
        (this.language === 'cpp' && (!this.tree.rootNode.hasError || this.cppBraceScopes !== null));

      // Create file node representing the source file
      const fileNode: Node = {
        id: `file:${this.filePath}`,
        kind: 'file',
        name: path.basename(this.filePath),
        qualifiedName: this.filePath,
        filePath: this.filePath,
        language: this.language,
        startLine: 1,
        endLine: this.source.split('\n').length,
        startColumn: 0,
        endColumn: 0,
        isExported: false,
        updatedAt: Date.now(),
      };
      const fileDocstring = this.extractor?.getBodyDocstring?.(this.tree.rootNode, this.source);
      if (fileDocstring) fileNode.docstring = fileDocstring;
      this.nodes.push(fileNode);
      if (!this.nodesById.has(fileNode.id)) this.nodesById.set(fileNode.id, fileNode);

      // Push file node onto stack so top-level declarations get contains edges
      this.nodeStack.push(fileNode.id);

      // File-level package declaration (Kotlin/Java). Creates an implicit
      // `namespace` node wrapping every top-level declaration so their
      // qualifiedName carries the FQN — required for cross-file import
      // resolution on JVM languages where filename ≠ class name.
      const packageNodeId = this.extractFilePackage(this.tree.rootNode);
      if (packageNodeId) this.nodeStack.push(packageNodeId);

      if (this.language === 'ruby') {
        this.rubyBoundReads = rubyBoundReads(this.tree.rootNode, this.source);
      }
      this.visitNode(this.tree.rootNode);
      if (this.cfmlQueryExpressions.length > 0) {
        this.extractCfmlQueryCalls(budgetMs, startTime);
      }

      // Gate + flush function-as-value candidates (#756) while the file's
      // nodes and import refs are complete and the file node is still pushed.
      this.flushFnRefCandidates();
      this.flushValueRefs();
      if (this.fileMemberList && this.fileMemberList.names.length > 0) {
        fileNode.objectMembers = { names: this.fileMemberList.names.join(' '), lines: this.fileMemberList.lines.join(' ') };
      }
      this.flushPascalReads();

      if (packageNodeId) this.nodeStack.pop();
      this.nodeStack.pop();

      // A CommonJS `require('./x')` is a file import, like ESM's `import`. The
      // kernel reads the same (kernel/index.ts and the parse worker's transport).
      pushAll(this.unresolvedReferences, commonJsRequireRefs(this.filePath, this.source, this.language));

      // hasError is routine for several grammars; warn only when no symbols survived.
      // (A re-export's import of its module is none: a barrel whose other lines
      // failed to parse has lost what it passes on.)
      const symbolCount = this.nodes.filter((n) => n.kind !== 'file').length - this.reExportImports;
      if (this.tree?.rootNode.hasError && symbolCount === 0) {
        this.errors.push({
          message:
            `${this.filePath}: parse produced no symbols (tree has errors) — ` +
            `the file is indexed but contributes nothing to the graph`,
          severity: 'warning',
          code: 'parse_error',
        });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);

      // WASM memory errors leave the module in a corrupted state — all subsequent
      // parses would also fail. Re-throw so the worker can detect and crash,
      // forcing a clean restart with a fresh heap.
      if (msg.includes('memory access out of bounds') || msg.includes('out of memory')) {
        throw error;
      }

      this.errors.push({
        message: error instanceof ParseTimeoutError ? msg : `Parse error: ${msg}`,
        filePath: this.filePath,
        severity: 'error',
        code: 'parse_error',
      });
    } finally {
      // Free tree-sitter WASM memory immediately — trees hold native heap memory
      // invisible to V8's GC that accumulates across thousands of files.
      if (this.tree) {
        this.tree.delete();
        this.tree = null;
      }
      // Release source string to reduce GC pressure
      this.source = '';
      this.sourceAsWritten = null;
      this.cfmlQueryExpressions = [];
      this.rubyBoundReads = undefined;
      this.swiftCallStarts = undefined;
    }

    return {
      nodes: this.nodes,
      edges: this.edges,
      unresolvedReferences: this.unresolvedReferences,
      errors: this.errors,
      durationMs: Date.now() - startTime,
    };
  }

  /**
   * Function-as-value capture (#756): if this node is one of the language's
   * value-position containers (call arguments, assignment RHS, struct/object
   * initializer, array/table literal), collect candidate function names from
   * it. Candidates are gated & flushed at end-of-file (flushFnRefCandidates).
   */
  private maybeCaptureFnRefs(node: SyntaxNode, nodeType: string): void {
    const spec = this.fnRefSpec;
    if (!spec) return;
    const rule = spec.dispatch.get(nodeType);
    if (!rule || this.nodeStack.length === 0) return;
    const fromNodeId = this.nodeStack[this.nodeStack.length - 1];
    if (!fromNodeId) return;
    const goNode = this.language === 'go' ? node : undefined;
    for (const cand of captureFnRefCandidates(node, rule, spec, this.source)) {
      this.fnRefCandidates.push({ ...cand, fromNodeId, goNode });
    }
  }

  /**
   * Candidates-only scan of a subtree the main walkers won't traverse
   * (top-level variable initializers). No extraction side effects. Halts at
   * nested function definitions: their bodies are walked — and their
   * candidates attributed — by extractFunction's own body walk.
   */
  private scanFnRefSubtree(node: SyntaxNode, depth: number, walked?: ReadonlySet<number>): void {
    if (!this.fnRefSpec || depth > 12) return;
    // Subtrees the body walker has already been through.
    if (walked?.has(node.id)) return;
    const nodeType = node.type;
    if (depth > 0 && (
      this.extractor?.functionTypes.includes(nodeType) ||
      ((this.language === 'lua' || this.language === 'luau') && nodeType === 'function_definition') ||
      nodeType === 'arrow_function' ||
      nodeType === 'function_expression' ||
      nodeType === 'lambda_literal' ||
      nodeType === 'lambda_expression'
    )) {
      return;
    }
    this.maybeCaptureFnRefs(node, nodeType);
    for (const child of node.namedChildren) {
      if (child) this.scanFnRefSubtree(child, depth + 1, walked);
    }
  }

  /**
   * Gate captured function-as-value candidates and push survivors as
   * `function_ref` unresolved references.
   *
   * The gate bounds volume and protects precision: a candidate survives only
   * if its name matches a function/method DEFINED IN THIS FILE or a name this
   * file imports/references. Everything else (locals, params, fields passed
   * as arguments) is dropped before it ever reaches the database. Resolution
   * then matches survivors against function/method nodes only
   * (matchFunctionRef) and emits `references` edges — which callers/impact
   * already traverse.
   *
   * Known v1 limit, deliberate: a C/C++ callback registered in a DIFFERENT
   * translation unit than its definition (extern, no symbol imports to match)
   * is not captured. Same-file registration — the dominant C pattern (static
   * callback + same-file ops struct) — is.
   */
  private flushFnRefCandidates(): void {
    if (this.rustMacroFnRefCandidates.length > 0) {
      pushAll(this.fnRefCandidates, this.rustMacroFnRefCandidates);
      this.rustMacroFnRefCandidates = [];
    }
    if (this.fnRefCandidates.length === 0) return;
    const candidates = this.fnRefCandidates;
    this.fnRefCandidates = [];

    // Generated/minified files (vendored jquery.min.js and friends): their
    // function-as-value edges are noise — single-letter minified symbols
    // resolve everywhere. Same policy as the callback synthesizer.
    if (isGeneratedFile(this.filePath)) return;

    const definedHere = new Set<string>();
    for (const n of this.nodes) {
      if (n.kind === 'function' || n.kind === 'method') definedHere.add(n.name);
      // Python only (#1478): class-as-value is a first-class idiom (DRF
      // get_serializer_class, Meta.model, registry dicts), so same-file CLASS
      // names pass the gate too. Other languages keep the function/method
      // gate — TS/JS recover class references through type annotations, and
      // resolution's kind filter would drop their class candidates anyway.
      else if (this.language === 'python' && n.kind === 'class') definedHere.add(n.name);
    }

    // Import-binding names only (all binding emitters push kind 'imports').
    // Deliberately NOT 'references': those carry type-annotation and
    // interface-member names, which let local variables that share a type
    // member's name slip through the gate (excalidraw A/B finding). A dotted
    // import (JVM `import com.example.OtherClass`) also contributes its LAST
    // segment — the simple name Java/Kotlin code uses in `OtherClass::method`
    // references.
    const SIMPLE_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
    // JVM imports are dotted (`com.example.OtherClass`); PHP `use` imports
    // are backslashed (`App\Services\Mailer`). Both contribute their last
    // segment — the simple name code uses to reference them.
    const QUALIFIED_IMPORT = /^[A-Za-z_$][A-Za-z0-9_$.\\]*[.\\]([A-Za-z_$][A-Za-z0-9_$]*)$/;
    const importedNames = new Set<string>();
    for (const r of this.unresolvedReferences) {
      if (r.referenceKind !== 'imports') continue;
      if (SIMPLE_NAME.test(r.referenceName)) {
        importedNames.add(r.referenceName);
      } else {
        const qualified = r.referenceName.match(QUALIFIED_IMPORT);
        if (qualified) importedNames.add(qualified[1]!);
      }
    }

    const ungated = this.fnRefSpec?.ungatedModes;
    const addressOfOnly = this.fnRefSpec?.addressOfOnly === true;
    const survivors: typeof candidates = [];
    for (const c of candidates) {
      const atFileScope = c.fromNodeId.startsWith('file:');
      // C++ (addressOfOnly): a BARE identifier qualifies only inside a
      // file-scope initializer table. Everywhere else — args, assignments,
      // local braced-init lists like `{begin, size}` — only explicit `&`
      // forms count (fmt A/B finding: generic names `begin`/`out`/`size`
      // collide with locals and members).
      if (
        addressOfOnly &&
        !c.explicitRef &&
        !(atFileScope && (c.mode === 'value' || c.mode === 'list'))
      ) {
        continue;
      }
      // Gate policy by candidate shape:
      //  - `this.<member>`: ALWAYS flush — the member may be inherited from a
      //    class in another file (definedHere can't see it), volume is
      //    naturally bounded by real `this.X` expressions, and resolution is
      //    strictly class-scoped (own members or the validated supertype
      //    pass), so nothing fuzzy can leak.
      //  - `Scope::member` (C++ member-pointers, Java/Kotlin type-qualified
      //    method refs, PHP `'Cls::m'`, Rust paths, which resolve as the same
      //    path's call does, gates included): ALWAYS flush — the explicit-ref
      //    syntax is self-selecting, the referenced type often needs NO
      //    import (Java/Kotlin same-package, Kotlin companions), and
      //    resolution is scope-suffix-anchored + unique-or-drop, so a
      //    same-named member on another class can't match.
      //  - C-family file-scope initializers skip the gate entirely
      //    (constant-expression context — see FnRefSpec.ungatedModes).
      //  - everything else: name ∈ same-file functions/methods ∪ imports.
      if (!c.name.startsWith('this.') && !c.name.includes('::')) {
        const skipGate =
          (ungated?.has(c.mode) === true && atFileScope) ||
          c.skipGate === true; // PHP HOF-position string callables (see FnRefCandidate.skipGate)
        if (!skipGate && !definedHere.has(c.name) && !importedNames.has(c.name)) {
          continue;
        }
      }
      survivors.push(c);
    }

    // One reference per function and name, at its first use. In Go, a
    // function that binds the name itself gets one per scope instead (#2596):
    // its first use may be the local, which resolution drops, while a later
    // use in another scope is the package function.
    const goScopes = this.language === 'go' ? goScopedFnRefScopes(survivors, this.source) : null;
    const seen = new Set<string>();
    for (const c of survivors) {
      const scope = goScopes?.get(c);
      const key = scope === undefined ? `${c.fromNodeId}|${c.name}` : `${c.fromNodeId}|${c.name}|${scope}`;
      if (seen.has(key)) continue;
      seen.add(key);
      this.unresolvedReferences.push({
        fromNodeId: c.fromNodeId,
        referenceName: c.name,
        referenceKind: 'function_ref',
        line: c.line,
        column: c.column,
      });
    }
  }

  /**
   * Record value-reference bookkeeping as nodes are created: file-scope const/var symbols with
   * distinctive names become reference targets; function/method/const/var symbols become reader
   * scopes whose bodies flushValueRefs scans, and so do React wrapper components, whose
   * declaration reads values as a constant's does (`${BaseMenuItemCSS}` in a styled template).
   */
  private captureValueRefScope(kind: NodeKind, name: string, id: string, node: SyntaxNode, valueTarget = true): void {
    // Pascal targets `constant` only: its extractor emits function PARAMETERS
    // (`Dest: TBufferWriter`) and class fields (`declField`) as `variable` at the
    // enclosing scope, which would otherwise become noisy targets (a param name
    // shared across many procs collapses to one file-wide target). Genuine
    // Pascal shared values are `const` (`constant`), so restrict to that. (Unit
    // `var` globals are the rare cost; the parameter/field noise dominates.)
    const targetKindOk =
      this.language === 'pascal' ? kind === 'constant' : kind === 'constant' || kind === 'variable';
    if (valueTarget && targetKindOk && name.length >= 3 && /[A-Z_]/.test(name)) {
      const parentId = this.nodeStack[this.nodeStack.length - 1];
      // file-scope OR class/module/struct/enum-scope constants are targets.
      // Class/module scope matters for languages (Ruby) that keep nearly all
      // constants inside a class or module; struct/enum scope matters for Swift,
      // which namespaces shared constants in `struct`/`enum` (`enum Constants {
      // static let X }`). Readers are same-file methods of that type.
      if (
        parentId &&
        (parentId.startsWith('file:') || parentId.startsWith('class:') ||
          parentId.startsWith('module:') || parentId.startsWith('struct:') ||
          parentId.startsWith('enum:'))
      ) {
        this.fileScopeValues.set(name, id);
        // How many target nodes carry this name. A conditional def
        // (`try: X = a; except: X = b`) makes >1 — distinct from a local shadow,
        // which adds a binding the prune must catch (see flushValueRefs).
        this.fileScopeValueCounts.set(name, (this.fileScopeValueCounts.get(name) ?? 0) + 1);
      }
    }
    if (kind === 'function' || kind === 'method' || kind === 'constant' || kind === 'variable' || kind === 'component') {
      this.valueRefScopes.push({ id, node, name });
    }
  }

  /**
   * Emit same-file `references` edges from a symbol to the file-scope const/var it reads (TS/JS).
   * The engine doesn't edge const→consumer, so impact analysis misses "change this table, affect
   * its readers" (the ReScript-PR false positive). Same-file only (resolution is unambiguous),
   * distinctive target names only (dodges the local-shadowing precision trap documented on
   * function_ref), deduped per (reader, target). Default on (CODEGRAPH_VALUE_REFS=0 disables) +
   * additive. Shadowed targets are pruned — see below.
   */
  private flushValueRefs(): void {
    const scopes = this.valueRefScopes;
    const targets = this.fileScopeValues;
    const fileScopeCounts = this.fileScopeValueCounts;
    this.valueRefScopes = [];
    this.fileScopeValues = new Map();
    this.fileScopeValueCounts = new Map();
    if (!this.valueRefsEnabled || !TreeSitterExtractor.VALUE_REF_LANGS.has(this.language)) return;
    if (targets.size === 0 || scopes.length === 0 || isGeneratedFile(this.filePath)) return;

    // Prune SHADOWED targets. A target re-bound in an INNER scope (a
    // bundled/Emscripten `const Module` re-declared as a nested `var Module`; a
    // Go package `const Timeout` shadowed by a local `Timeout := …`; a Python
    // module `CONFIG` shadowed by a local `CONFIG = …`) resolves to the inner
    // binding for nested readers, so a file-scope edge is a false positive.
    // Inner re-bindings aren't graph nodes, so detect them at the syntax level:
    // count every declarator of the name across the tree and compare against how
    // many FILE-SCOPE nodes carry it. A real shadow makes (declarators >
    // file-scope nodes) — the excess is the local binding. A conditional
    // module-level def (`try: X = a; except: X = b`) makes them EQUAL (both
    // declarators are file-scope nodes), so it's correctly kept. Complements the
    // path-based isGeneratedFile() check, which can't catch content-minified
    // bundles.
    //
    // Declarator node types are per-grammar; a file only contains its own
    // language's nodes, so matching all of them in one switch is safe.
    if (this.tree) {
      const declCounts = new Map<string, number>();
      const bump = (nameNode: SyntaxNode | null) => {
        // `simple_identifier` is Kotlin's name node (a property declarator's name).
        if (nameNode && (nameNode.type === 'identifier' || nameNode.type === 'simple_identifier')) {
          const nm = getNodeText(nameNode, this.source);
          if (targets.has(nm)) declCounts.set(nm, (declCounts.get(nm) ?? 0) + 1);
        }
      };
      const dstack: SyntaxNode[] = [this.tree.rootNode];
      let dvisited = 0;
      while (dstack.length > 0 && dvisited < TreeSitterExtractor.MAX_VALUE_REF_NODES) {
        const n = dstack.pop()!;
        dvisited++;
        switch (n.type) {
          case 'variable_declarator': // TS/JS/tsx
          case 'const_spec':          // Go  `const X = …`
          case 'var_spec':            // Go  `var X = …`
            bump(n.namedChild(0));
            break;
          case 'const_item':          // Rust  `const X: T = …`
          case 'static_item':         // Rust  `static X: T = …`
            bump(getChildByField(n, 'name'));
            break;
          case 'let_declaration':       // Rust  `let x = …` (locals — the shadow source)
          case 'short_var_declaration': // Go    `x, Y := …`
          case 'assignment': {          // Python `X = …` / `X: T = …` / `A, B = …`
            const left = getChildByField(n, 'left') ?? getChildByField(n, 'pattern') ?? n.namedChild(0);
            if (left?.type === 'identifier') bump(left);
            else if (left) for (const c of left.namedChildren) bump(c);
            break;
          }
          case 'init_declarator':       // C  `T X = …` (file-scope const AND the local that shadows it)
            bump(cDeclaratorIdentifier(n));
            break;
          case 'val_definition':        // Scala  `val X = …` (object/top-level const AND a method-local that shadows it)
          case 'var_definition': {      // Scala  `var X = …`
            const pat = getChildByField(n, 'pattern');
            if (pat?.type === 'identifier') bump(pat);
            break;
          }
          case 'static_final_declaration':         // Dart  top-level/`static` `const`/`final` (the target itself)
          case 'initialized_identifier':           // Dart  instance field / `var`
          case 'initialized_variable_definition': { // Dart  a method-local `const`/`final`/`var` that shadows a const
            const id = n.namedChildren.find((c) => c.type === 'identifier');
            if (id) bump(id);
            break;
          }
          case 'declConst':  // Pascal  unit/class `const` (the target itself) AND a function-local `const` that shadows it
          case 'declVar': {  // Pascal  a function-local `var` that shadows a const
            bump(getChildByField(n, 'name'));
            break;
          }
          case 'property_declaration': { // Kotlin / Swift  `val`/`let X = …` (object/static const AND a method-local that shadows it)
            // Kotlin: variable_declaration → simple_identifier; Swift: a `pattern`
            // (`<name>` field) → simple_identifier. Resolve either shape.
            const vd = n.namedChildren.find((c) => c.type === 'variable_declaration');
            const id = vd
              ? vd.namedChildren.find((c) => c.type === 'simple_identifier')
              : firstSimpleIdentifier(
                  getChildByField(n, 'name') ??
                    n.namedChildren.find((c) => c.type === 'value_binding_pattern' || c.type === 'pattern') ??
                    null,
                );
            if (id) bump(id);
            break;
          }
        }
        for (const c of n.namedChildren) {
          if (c) dstack.push(c);
        }
      }
      for (const [nm, c] of declCounts) if (c > (fileScopeCounts.get(nm) ?? 1)) targets.delete(nm);
      if (targets.size === 0) return;
    }

    const rubyHeredocs = this.rubyHeredocCache;
    const relocatedBodies = this.rubyHeredocs?.relocatedBodies ?? rubyHeredocs?.scopedBodies;
    for (const scope of scopes) {
      const seen = new Set<string>();
      const rubySingleton = this.rubySingletons.get(scope.node.id);
      const stack = rubySingleton ? [...rubySingleton.defaults] : [scope.node];
      if (rubySingleton) {
        const body = getChildByField(scope.node, 'body');
        if (body) stack.push(body);
      }
      // Dart and Pascal attach a function/method BODY as a *next sibling* of the
      // signature node that is stored as the reader scope (Dart `method_signature`
      // ← `function_body`; Pascal `declProc` ← `block`, both under a `defProc`),
      // not as a child — so the scope subtree is just the signature and the reads
      // live in the sibling. Pull it in. (A body as a next sibling of the scope
      // node is unique to Dart/Pascal among the value-ref languages — every other
      // grammar nests the body inside the function node — so this is inert
      // elsewhere.) A Pascal routine nested in another is stored as its whole
      // `defProc`, body included, and the `block` after it is the outer
      // routine's body: its reads are not the nested routine's.
      const sib = rubySingleton || scope.node.type === 'defProc' ? null : scope.node.nextNamedSibling;
      if (sib && (sib.type === 'function_body' || sib.type === 'block')) stack.push(sib);
      let visited = 0;
      while (stack.length > 0 && visited < TreeSitterExtractor.MAX_VALUE_REF_NODES) {
        const n = stack.pop()!;
        visited++;
        if (relocatedBodies?.has(n.id)) continue;
        if (rubyHeredocs && this.rubyMovedHeredocs.has(n.id)) {
          // A receiver heredoc can land inside a later ordinary method.
          // Keep the broad reads of enclosing methods that contain its opener.
          if (rubySingleton) continue;
          const opener = rubyHeredocs.openers.get(n.id);
          if (opener !== undefined && opener < scope.node.startIndex) continue;
        }
        if (rubySingleton) {
          const children = this.rubyHeredocs?.singletonValueChildren.get(n.id);
          if (children) {
            pushAll(stack, children);
            continue;
          }
          if (n.type === 'singleton_method') {
            // A nested singleton evaluates its receiver here, even when its
            // declaration was skipped by the call walk.
            const nested = this.rubySingletons.get(n.id);
            if (nested) {
              for (const expression of nested.enclosing) {
                if (this.rubyMovedHeredocs.has(expression.id)) pushAll(stack, expression.namedChildren);
                else stack.push(expression);
              }
            } else {
              const receiver = getChildByField(n, 'object');
              if (receiver) stack.push(receiver);
            }
            continue;
          }
        }
        // `constant` covers Ruby, where both a constant's definition and its
        // references are `constant`-typed nodes, not `identifier`. `name` covers
        // PHP, where a constant reference — bare `MAX_ITEMS` or the const half of
        // `self::MAX_ITEMS` / `Foo::MAX_ITEMS` — is a `name` node (a `$var` local
        // is a `variable_name`, a different namespace, so it can never shadow a
        // bare constant — no prune wiring needed). `simple_identifier` covers
        // Kotlin, whose every name reference (a const read included) is that
        // node type. Safe across languages: a file only holds its own grammar's
        // nodes; `name` is PHP-only and `simple_identifier` is Kotlin-only here.
        if (
          n.type === 'identifier' || n.type === 'constant' ||
          n.type === 'name' || n.type === 'simple_identifier'
        ) {
          const refName = getNodeText(n, this.source);
          const targetId = targets.get(refName);
          // Skip self and same-name targets: a symbol referencing a file-scope
          // sibling of its own name (the two halves of a conditional `try: X=…;
          // except: X=…`) is never a meaningful value read.
          if (targetId && targetId !== scope.id && refName !== scope.name && !seen.has(targetId) && !this.isForeignJavaField(n, targetId)) {
            seen.add(targetId);
            this.edges.push({
              source: scope.id,
              target: targetId,
              kind: 'references',
              metadata: { valueRef: true },
            });
          }
        }
        const body = rubyHeredocs?.bodiesByOpener.get(n.id);
        const expression = body && relocatedBodies?.has(body.id) ? body : n;
        for (const c of expression.namedChildren) {
          if (c) stack.push(c);
        }
      }
    }
  }

  /**
   * Whether a Java field read is another type's: `InferenceString.PARSER` reads
   * that class's constant, not the `PARSER` of the file reading it. This file's
   * own is read bare, through `this`, or through the class that declares it.
   */
  private isForeignJavaField(n: SyntaxNode, targetId: string): boolean {
    if (this.language !== 'java' || n.parent?.type !== 'field_access') return false;
    const access = n.parent;
    const object = getChildByField(access, 'object');
    if (!object || getChildByField(access, 'field')?.startIndex !== n.startIndex) return false;
    const written = getNodeText(object, this.source);
    const qualifier = written.slice(written.lastIndexOf('.') + 1).trim();
    if (qualifier === 'this') return false;
    const segments = this.nodesById.get(targetId)?.qualifiedName.split('::') ?? [];
    return segments[segments.length - 2] !== qualifier;
  }

  /**
   * Visit a node and extract information
   */
  private visitNode(node: SyntaxNode): void {
    // Generic descent keeps its own stack. Structural handlers can still
    // call visitNode synchronously while their scopes are active.
    const pending: (SyntaxNode | (() => void))[] = [node];
    const braceScopes = this.cppBraceScopes;
    while (pending.length > 0) {
      const next = pending.pop()!;
      if (typeof next === 'function') {
        next();
        continue;
      }
      if (braceScopes) pending.push(this.enterCppBraceScope(next, braceScopes));
      // A closure inside a file-level call has no scope on the symbol stack.
      if (this.language === 'swift' && !this.inSwiftClosure && next.type === 'lambda_literal') {
        this.inSwiftClosure = true;
        pending.push(() => { this.inSwiftClosure = false; });
      }
      const children = this.dispatchNode(next);
      if (!children) continue;
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child) pending.push(child);
      }
    }
  }

  /**
   * Walk a node of a C++ file whose tree has errors in the namespaces and
   * classes its source braces put it in. That is where the tree put it unless
   * error recovery closed a scope at the wrong `}` or ran one past its own —
   * the rest of a class then parses as declarations of the namespace around
   * it (rocksdb's `struct Opts`), and the rest of each namespace one level out
   * (protobuf's `FieldDescriptor` at the top level). See cpp-brace-scopes.ts.
   *
   * The namespaces apply everywhere. The enclosing classes are set only at
   * declaration level, where the stack above the file node holds nothing but
   * class scopes; inside a function (a local class's members) the walk's own
   * stack stands.
   */
  private enterCppBraceScope(node: SyntaxNode, scopes: CppBraceScopes): () => void {
    const at = node.startIndex;
    const namespaces = this.namespacePrefix;
    this.namespacePrefix = scopes.namespacesAt(at);
    const stack = this.nodeStack;
    let base = stack.length;
    while (base > 1 && this.cppClassScopeIds.has(stack[base - 1]!)) base--;
    let walked: string[] | null = null;
    if (base === 1) {
      const classes = this.cppClassScopes.at(at);
      if (classes.length !== stack.length - base || classes.some((id, i) => stack[base + i] !== id)) {
        walked = stack.splice(base);
        stack.push(...classes);
      }
    }
    return () => {
      if (walked) stack.splice(base, stack.length - base, ...walked);
      this.namespacePrefix = namespaces;
    };
  }

  /**
   * The textual extent of a C++ class-like body while the file is walked in
   * brace scopes: where the node ends (the `}` that closes its body) to pass
   * to createNode, or null to keep the tree's.
   */
  private cppBodyEnd(body: SyntaxNode | null | undefined): Partial<Node> | null {
    const close = body ? this.cppBraceScopes?.closeOf(body.startIndex) : undefined;
    if (close === undefined) return null;
    const end = this.cppBraceScopes!.positionOf(close + 1);
    return { endLine: end.line, endColumn: end.column };
  }

  /** Open a class-like node's body as a scope for enterCppBraceScope. */
  private openCppClassScope(node: Node, body: SyntaxNode | null | undefined): void {
    if (!body) return;
    const close = this.cppBraceScopes?.closeOf(body.startIndex);
    if (close !== undefined && this.cppClassScopes.add(body.startIndex, close, node.id)) {
      this.cppClassScopeIds.add(node.id);
    }
  }

  private dispatchNode(node: SyntaxNode, pending?: PendingVisit[]): SyntaxNode[] | undefined {
    if (!this.extractor) return;

    const nodeType = node.type;
    if (nodeType === 'heredoc_body' && this.skipRubyHeredocBody(node)) return;
    let skipChildren = false;

    // Language-specific custom visitor hook
    if (this.extractor.visitNode) {
      const ctx = this.makeExtractorContext();
      const handled = this.extractor.visitNode(node, ctx);
      if (handled) {
        // The hook consumed this subtree, so the walkers below never descend
        // into it — scan it for function-as-value candidates (#756). Scala's
        // hook handles val/var definitions (`val table = Seq(targetCb)`), for
        // example. The scan is capture-only and halts at nested functions;
        // an initializer the hook walked has captured its own.
        this.scanFnRefSubtree(node, 0, ctx.walked ?? undefined);
        return;
      }
    }

    // Pascal-specific AST handling
    if (this.language === 'pascal') {
      skipChildren = this.visitPascalNode(node);
      if (skipChildren) return;
    }

    if (this.language === 'cpp' && isCppConstructorDeclaration(node)) {
      this.extractMethod(node);
      return;
    }

    // C/C++ function-like macros (`#define TRACE(x) ...`) become `constant`
    // nodes carrying the directive as their signature. A macro is a value,
    // never an executable callee: the resolver reads these to recognize a
    // call whose name is a macro visible in the translation unit and refuses
    // to bind it to a same-named function elsewhere (#1838). Mirrored in the
    // kernel (ccpp/mod.rs visit_node).
    if ((this.language === 'c' || this.language === 'cpp') && nodeType === 'preproc_function_def') {
      const name = getChildByField(node, 'name');
      if (name) {
        this.createNode('constant', getNodeText(name, this.source), node, {
          signature: getNodeText(node, this.source).trim(),
        });
      }
      return;
    }

    // C++ namespace blocks: carry the namespace name as a qualifiedName prefix
    // while walking the body, so `namespace flash { void compute_attn(); }`
    // indexes compute_attn with qualifiedName `flash::compute_attn` and a
    // namespace-qualified call (`flash::compute_attn(...)`) resolves by exact
    // qualified match instead of never resolving — C++ namespaces previously
    // left no trace in qualifiedNames at all, so every `ns::fn()` call site
    // was a permanently dead edge (surfaced by #387 flow validation on
    // flash-attention/cutlass, whose kernel dispatch is namespace-qualified).
    // C++17 nested forms (`namespace a::b {`) prefix as written. An anonymous
    // namespace falls through to the generic walk — its contents stay bare,
    // matching how call sites spell them.
    if (this.language === 'cpp' && nodeType === 'namespace_definition') {
      const nameNode = getChildByField(node, 'name');
      const nsName = nameNode ? getNodeText(nameNode, this.source) : '';
      if (nsName) {
        this.namespacePrefix.push(nsName);
        for (const child of node.namedChildren) {
          if (child) this.visitNode(child);
        }
        this.namespacePrefix.pop();
        return;
      }
    }

    // C# block namespaces scope only their own body: serilog's Guard.cs opens
    // `namespace JetBrains.Annotations { … }` and then declares `static class
    // Guard` at the top level, and a file's second namespace is its own. A
    // namespace written inside another is `Outer.Inner` — the dotted name a
    // type's qualifiedName leads with — so it takes the outer's place on the
    // scope while its body is walked. (A file-scoped `namespace X;` covers
    // the whole file: extractFilePackage.) Mirrored in the kernel (csharp.rs).
    if (this.language === 'csharp' && nodeType === 'namespace_declaration') {
      const nsName = this.extractor.extractPackage?.(node, this.source);
      if (nsName) {
        const topId = this.nodeStack[this.nodeStack.length - 1];
        const top = topId === undefined ? undefined : this.nodesById.get(topId);
        const outer = top?.kind === 'namespace' ? top : null;
        if (outer) this.nodeStack.pop();
        const ns = this.createNode('namespace', outer ? `${outer.name}.${nsName}` : nsName, node);
        if (ns) this.nodeStack.push(ns.id);
        for (const child of node.namedChildren) {
          if (child) this.visitNode(child);
        }
        if (ns) this.nodeStack.pop();
        if (outer) this.nodeStack.push(outer.id);
        return;
      }
    }

    // Function-as-value capture (#756) — independent of the dispatch ladder
    // below (the captured container types have no other handler there), so it
    // can never shadow or be shadowed by an extraction branch.
    this.maybeCaptureFnRefs(node, nodeType);

    // `window.App = {…}` / `App.utils = {…}`: the object's functions are the
    // path's members (#2300). Its whole subtree is handled there.
    if (nodeType === 'assignment_expression' && this.extractAssignedObjectOwner(node, true)) return;

    // Check for function declarations
    // For Python/Ruby, function_definition inside a class should be treated as method
    if (this.extractor.functionTypes.includes(nodeType)) {
      if (this.isInsideClassLikeNode() && this.extractor.methodTypes.includes(nodeType)) {
        // Inside a class - treat as method
        this.extractMethod(node);
        skipChildren = true; // extractMethod visits children via visitFunctionBody
      } else {
        this.extractFunction(node);
        skipChildren = true; // extractFunction visits children via visitFunctionBody
      }
    }
    // A bodiless function that no implementation follows: a TypeScript
    // `declare function`, a `.d.ts` file's own or its `declare module` body's.
    else if (nodeType === 'function_signature' && this.extractor.isAmbientFunction?.(node, this.filePath)) {
      this.extractFunction(node);
      skipChildren = true;
    }
    // Check for class declarations
    else if (this.isClassTypeNode(node, nodeType)) {
      // Some languages reuse class_declaration for structs/enums (e.g. Swift)
      const classification = this.extractor.classifyClassNode?.(node) ?? 'class';
      if (classification === 'struct') {
        this.extractStruct(node);
      } else if (classification === 'enum') {
        this.extractEnum(node);
      } else if (classification === 'interface') {
        this.extractInterface(node);
      } else if (classification === 'trait') {
        this.extractClass(node, 'trait');
      } else if (classification === 'module') {
        this.extractClass(node, 'module');
      } else {
        this.extractClass(node);
      }
      skipChildren = true; // extractClass visits body children
    }
    // Extra class node types (e.g. Dart mixin_declaration, extension_declaration)
    else if (this.extractor.extraClassNodeTypes?.includes(nodeType)) {
      this.extractClass(node);
      skipChildren = true;
    }
    // Check for method declarations (only if not already handled by functionTypes).
    // A bodiless SIGNATURE only counts as one where a type declares it — see
    // SIGNATURE_METHOD_NODE_TYPES for what falling through would otherwise mint.
    else if (
      this.extractor.methodTypes.includes(nodeType)
      && (!(TS_JS_CHAIN_LANGUAGES.has(this.language) || this.language === 'arkts')
        || !SIGNATURE_METHOD_NODE_TYPES.has(nodeType) || this.isInsideClassLikeNode())
    ) {
      // TS/JS class fields parse as a methodTypes node; only function-valued
      // fields are methods — a plain field (`public fonts: Fonts;`) is a
      // property (#808). C++ lists `field_declaration` so pure-virtual methods
      // mint nodes (#1727); non-callable ones return 'skip' and fall through to
      // the children walk. classifyMethodNode is absent for other languages.
      const methodClass = this.extractor.classifyMethodNode?.(node) ?? 'method';
      if (methodClass === 'skip') {
        // Not a method — leave skipChildren false so data-member initializers
        // still contribute call/instantiation edges under the enclosing class.
      } else if (methodClass === 'property') {
        const propNode = this.extractProperty(node);
        // Walk the initializer so its calls/instantiations attribute to the
        // property (`history = createHistory()` → history calls
        // createHistory). The old field-as-method path never walked these
        // (resolveBody only resolves function bodies), so this is additive.
        const valueNode = getChildByField(node, 'value');
        if (propNode && valueNode) {
          this.nodeStack.push(propNode.id);
          this.visitFunctionBody(valueNode, '');
          this.nodeStack.pop();
        }
        // A field initializer can also register callbacks
        // (`static handlers = { click: onClick }`). The walk above took those
        // for the property, so the scan for function-as-value candidates
        // (capture-only, halts at functions) skips the initializer it walked
        // and covers the rest of the field: the class would keep a second
        // reference to each function from the same spot.
        this.scanFnRefSubtree(node, 0, propNode && valueNode ? new Set([valueNode.id]) : undefined);
        skipChildren = true;
      } else {
        this.extractMethod(node);
        skipChildren = true; // extractMethod visits children via visitFunctionBody
      }
    }
    // Check for interface/protocol/trait declarations
    else if (this.extractor.interfaceTypes.includes(nodeType)) {
      this.extractInterface(node);
      skipChildren = true; // extractInterface visits body children
    }
    // Check for struct declarations
    else if (this.extractor.structTypes.includes(nodeType)) {
      this.extractStruct(node);
      skipChildren = true; // extractStruct visits body children
    }
    // Check for union declarations
    else if (this.extractor.unionTypes?.includes(nodeType)) {
      this.extractUnion(node);
      skipChildren = true; // extractUnion visits body children
    }
    // Check for enum declarations
    else if (this.extractor.enumTypes.includes(nodeType)) {
      this.extractEnum(node);
      skipChildren = true; // extractEnum visits body children
    }
    // Check for type alias declarations (e.g. `type X = ...` in TypeScript)
    // For Go, type_spec (and type_alias, `type A = B`) wraps struct/interface
    // definitions — resolveTypeAliasKind detects these and extractTypeAlias
    // creates the correct node kind.
    else if (this.extractor.typeAliasTypes.includes(nodeType)) {
      skipChildren = this.extractTypeAlias(node);
    }
    // Check for class properties (e.g. C# property_declaration)
    else if (this.extractor.propertyTypes?.includes(nodeType) && this.isInsideClassLikeNode()) {
      const propNode = this.extractProperty(node);
      // The code a property runs is the property's: its calls,
      // instantiations and reads attribute to it, as a method's do.
      const bodies = propNode ? this.propertyBodies(node) : [];
      if (propNode && bodies.length > 0) {
        this.nodeStack.push(propNode.id);
        const declaredType = getChildByField(node, 'type');
        for (const body of bodies) {
          this.extractTargetTypedNew(body, declaredType);
          this.visitFunctionBody(body, propNode.id);
        }
        this.nodeStack.pop();
      }
      // Whatever the body walk didn't cover (a C# property's attributes, any
      // other language's whole declaration) is scanned for function-as-value
      // candidates (#756); the bodies captured their own.
      this.scanFnRefSubtree(node, 0, new Set(bodies.map((b) => b.id)));
      skipChildren = true;
    }
    // Check for class fields (e.g. Java field_declaration, C# field_declaration)
    else if (this.extractor.fieldTypes?.includes(nodeType) && this.isInsideClassLikeNode()) {
      const walked = this.extractField(node);
      // Scan the declaration for function-as-value candidates (#756): Java
      // `List<IntConsumer> table = List.of(Main::cb)`. A C# declarator
      // extractField walked captured its own (`List<Action<int>> table =
      // new() { TargetCb }` is the field's), so the scan skips it.
      this.scanFnRefSubtree(node, 0, walked);
      skipChildren = true;
    }
    // Check for variable declarations (const, let, var, etc.)
    // Only extract top-level variables (not inside functions/methods) — plus
    // class/module-scope CONSTANTS, which Ruby (and other const-in-class
    // languages) keep almost exclusively inside a class/module. A Ruby `CONST =
    // …` has a `constant`-typed LHS; other languages don't put one here, so this
    // is effectively Ruby-only and doesn't disturb their class-internal locals.
    // An Objective-C declaration written in an `@implementation`
    // (`static NSString *const kKey = @"…";`) is file-scope C, though it sits
    // between `@implementation` and `@end`.
    else if (
      this.extractor.variableTypes.includes(nodeType) &&
      (!this.isInsideClassLikeNode() ||
        this.isClassScopeConstantAssignment(node) ||
        (this.language === 'objc' && node.parent?.type === 'implementation_definition'))
    ) {
      // C, C++ and Objective-C: a class, struct, union or enum defined in the
      // declaration's type (`struct Foo { … } foo;`, `static struct { … }
      // SPT;`) is a definition like one written on its own, and the variables
      // keep their nodes beside it. So is a class the tree reads as a
      // declaration's type in a file walked in brace scopes (`class X {…}`
      // glued to the tokens after it by error recovery). In a class or
      // function body the children walk reaches it; here, this branch skips
      // that walk. Mirrored in the kernel (ccpp/mod.rs visit_node), which has
      // no Objective-C walker.
      const declaredType = this.walkDeclaredTypes ? getChildByField(node, 'type') : null;
      const definedType = declaredType && isClassLikeDefinition(declaredType) ? declaredType : null;
      if (definedType) this.visitNode(definedType);
      const walked = this.extractVariable(node);
      // extractVariable doesn't walk every initializer (a store's members are
      // extracted one by one, and Swift tuples only walk calls), so scan
      // the declaration subtree for function-as-value candidates
      // — `const routes = { home: renderHome }`, `handlers = {"recv":
      // target_cb}`. The scan halts at nested function definitions (their
      // bodies are walked — and attributed — separately). It skips what was
      // walked already: a type walked above, and every initializer
      // extractVariable walked under the symbol it declares — a constant's, a
      // component wrapper's (which must not hand the component it wraps to the
      // file). Those captured their own, and flush-time dedup keys on the
      // source, so the file would keep a second reference to each function
      // from the same spot.
      this.scanFnRefSubtree(node, 0, definedType ? new Set([definedType.id]) : walked);
      skipChildren = true; // extractVariable handles children
    }
    // Swift properties inside a type. A stored instance property becomes a `field`
    // node; a `static let`/`static var` member becomes `constant`/`variable`
    // (Swift's `static`-namespacing idiom — value-reference edges can then target
    // it); a COMPUTED property (getter block, no stored value) becomes a `property`
    // node whose getter is walked below so its calls attribute to it. A property's
    // PROPERTY WRAPPER (`@Argument`/`@Published`/`@State`/custom) and declared type
    // are dependencies attributed to the enclosing type. (Other languages extract
    // properties via property/field types.)
    else if (
      this.language === 'swift' &&
      (nodeType === 'property_declaration' || nodeType === 'protocol_property_declaration') &&
      this.isInsideClassLikeNode()
    ) {
      const ownerId = this.nodeStack[this.nodeStack.length - 1];
      const { nameNode, isLet, isComputed } = swiftPropertyInfo(node, this.source);
      let computedPropId: string | undefined;
      if (nameNode) {
        if (isComputed) {
          // Computed property — accessed like a property but its getter holds real
          // logic. Index as `property` so search/explore find it (#1020: computed
          // props such as a heavily-read `var isCloudProxy: Bool` returned "No
          // results found"); pushed below so the getter's calls attribute to it
          // rather than flattening onto the owning type (SwiftUI `var body: some
          // View { … }` — the whole subview tree — is the canonical case).
          const prop = this.createNode('property', getNodeText(nameNode, this.source), node, {
            visibility: this.extractor.getVisibility?.(node),
            isStatic: this.extractor.isStatic?.(node) ?? false,
          });
          computedPropId = prop?.id;
        } else {
          // A `static let`/`static var` member is a SHARED constant of the type
          // (esp. in `enum`/`struct`); an instance stored property stays a `field`
          // (per-instance — Swift instance properties otherwise aren't own nodes).
          const isStatic = this.extractor.isStatic?.(node) ?? false;
          this.createNode(isStatic ? (isLet ? 'constant' : 'variable') : 'field',
            getNodeText(nameNode, this.source), node, {
              visibility: this.extractor.getVisibility?.(node),
              isStatic,
            });
        }
      }
      if (ownerId) {
        this.extractDecoratorsFor(node, ownerId);
        this.extractVariableTypeAnnotation(node, ownerId);
        // Fluent / SwiftUI property-wrapper attributes often reference a model or
        // type by metatype in their ARGUMENTS — `@Siblings(through: Pivot.self,
        // …)`, `@Group(…)`. extractDecoratorsFor captures the wrapper type
        // (`Siblings`); this pulls the TYPE out of the argument expressions
        // (`Pivot.self` → a dependency on Pivot), so a model reached ONLY through
        // a relationship (a many-to-many pivot/join model) isn't left orphaned.
        // extractStaticMemberRef self-filters to `Type.member` navigation, so the
        // `\.$keypath` arguments and the wrapper `user_type` are skipped.
        const modifiers = node.namedChildren.find((c: SyntaxNode) => c.type === 'modifiers');
        if (modifiers) {
          const walkAttrArgs = (n: SyntaxNode): void => {
            this.extractStaticMemberRef(n);
            for (const c of n.namedChildren) {
              if (c) walkAttrArgs(c);
            }
          };
          walkAttrArgs(modifiers);
        }
      }
      // A computed property's getter holds real logic — walk it with the property
      // node pushed so its calls/instantiations attribute to the property (a
      // SwiftUI `body`'s subview tree becomes the property's callees). skipChildren
      // then stops the generic walker from re-walking the getter (and the
      // modifiers/type annotation already handled above).
      if (computedPropId) {
        const getter = node.namedChildren.find(
          (c: SyntaxNode) =>
            c.type === 'computed_property' || c.type === 'protocol_property_requirements',
        );
        if (getter) {
          this.nodeStack.push(computedPropId);
          this.visitFunctionBody(getter, '');
          this.nodeStack.pop();
        }
        skipChildren = true;
      }
    }
    // `export_statement` itself is not extracted — the walker descends
    // into children, where the inner declaration (lexical_declaration,
    // function_declaration, class_declaration, etc.) is dispatched to
    // its own extractor. `isExported` walks the parent chain, so the
    // exported flag is preserved automatically.
    //
    // Calling extractExportedVariables here AND descending caused every
    // `export const X = ...` to produce two nodes for the same symbol —
    // one kind:'variable' from extractExportedVariables and one
    // kind:'constant' from extractVariable. The dedicated dispatch is
    // the correct one (it picks kind from isConst, captures the
    // initializer signature, and walks type annotations); the
    // export-statement helper was redundant.
    // Check for imports
    else if (this.extractor.importTypes.includes(nodeType)) {
      this.extractImport(node);
    }
    // Re-export from another module — `export { X } from './y'`, `export * from
    // './y'` (TS/JS). A re-export is a dependency on the source module just like
    // an import, but the export_statement is otherwise only descended into (no
    // declaration to extract), so a barrel that ONLY re-exports produced zero
    // edges and showed 0 dependents. It imports the module as `import … from`
    // does — an import node and a reference to the module, which links the
    // barrel to the file it names (so a barrel of barrels can be followed) —
    // and links each re-exported name to its definition. Children are still
    // visited (a non-re-export `export const X = …` has no `source` and falls
    // through to its normal declaration extraction).
    else if (
      nodeType === 'export_statement' &&
      (this.language === 'typescript' || this.language === 'tsx' ||
       this.language === 'javascript' || this.language === 'jsx' ||
       this.language === 'arkts') &&
      getChildByField(node, 'source')
    ) {
      const before = this.nodes.length;
      this.extractImport(node);
      this.reExportImports += this.nodes.length - before;
      const parentId = this.nodeStack[this.nodeStack.length - 1];
      if (parentId) this.emitReExportRefs(node, parentId);
    }
    // `export default { … }` — a Vuex module, or any other object with
    // function members (extractDefaultExportObject). Skip the subtree when it
    // was handled.
    else if (
      nodeType === 'export_statement' &&
      (this.language === 'typescript' || this.language === 'tsx' ||
       this.language === 'javascript' || this.language === 'jsx') &&
      this.extractDefaultExportObject(node)
    ) {
      skipChildren = true;
    }
    else if (this.language === 'cfscript' && nodeType === 'query_text') {
      this.collectCfmlQueryExpressions(node);
    }
    // Check for function calls
    else if (this.extractor.callTypes.includes(nodeType)) {
      this.extractCall(node);
    }
    else if (this.language === 'kotlin' && nodeType === 'infix_expression') {
      this.extractKotlinInfixCall(node);
    }
    // `new Foo(...)` / `Foo::new(...)` / object_creation_expression —
    // produce an `instantiates` reference. Children still walked so
    // nested calls inside the constructor args (`new Foo(bar())`) get
    // their own `calls` refs.
    else if (INSTANTIATION_KINDS.has(nodeType) || this.isVbnetConstructorShapedArrayCreation(node)) {
      this.extractInstantiation(node);
      // Java/C# `new T(...) { ... }` — anonymous class with body. Without
      // extracting it as a class node + its methods, the interface→impl
      // synthesizer (Phase 5.5) can't bridge T's abstract methods to the
      // anonymous overrides, and an agent investigating a call through T
      // (`strategy.iterator(...)` where strategy is a Strategy lambda body)
      // has to Read the file to find the actual implementation.
      const anonBody = this.findAnonymousClassBody(node);
      if (anonBody) {
        this.extractAnonymousClass(node, anonBody);
        skipChildren = true;
      }
    }
    // Kotlin `object : Api.Listener { … }`: an anonymous class, as Java's
    // `new Api.Listener() { … }` is (extractKotlinObjectLiteral).
    else if (this.language === 'kotlin' && nodeType === 'object_literal' &&
      this.extractKotlinObjectLiteral(node, pending)) {
      skipChildren = true;
    }
    // (Decorator handling lives inside the symbol-creating extractors
    // — extractClass / extractFunction / extractProperty — because the
    // decorator node sits BEFORE the symbol in the AST and the walker
    // would otherwise see the wrong nodeStack head.)
    // Rust: `impl Trait for Type { ... }` — creates implements edge from Type to Trait
    else if (nodeType === 'impl_item') {
      this.extractRustImplItem(node);
    }
    // NOTE: `property_signature` / `method_signature` used to be handled here,
    // hanging their type annotations off the ENCLOSING INTERFACE — the only
    // anchor available while the members themselves went unextracted. Since
    // #1638 they are in the TS extractor's `methodTypes` / `propertyTypes`, so
    // the branches above claim them first (under the same `isInsideClassLikeNode`
    // guard this branch had, so nothing it used to reach is now missed) and this
    // one was dead. The `references` edges survive — `extractMethod` and
    // `extractProperty` each call `extractTypeAnnotations` — but now hang off
    // the member, which is the more precise anchor: `Api::fetch → PageId` says
    // which member wants the type, where `Api → PageId` only said the file did.

    return skipChildren ? undefined : node.namedChildren;
  }

  /**
   * Create a Node object
   */
  private createNode(
    kind: NodeKind,
    name: string,
    node: SyntaxNode,
    extra?: Partial<Node>,
    // False for a value no other scope names by this name — a local, or an
    // object hung on a dotted path (see captureValueRefScope).
    valueTarget = true
  ): Node | null {
    // Skip nodes with empty/missing names — they are not meaningful symbols
    // and would cause FK violations when edges reference them (see issue #42)
    if (!name) {
      return null;
    }

    const id = this.nodeIds.generate(this.filePath, kind, name, node.startPosition.row + 1, node.startPosition.column);

    // Some grammars (e.g. Dart) model a function/method body as a *sibling* of
    // the signature node, so the declaration node's own range is just the
    // signature line. Extend endLine to the resolved body when it sits beyond
    // the node so the node spans its body — required for any body-level analysis
    // (callees, the callback synthesizer's body scan, context slices). Guarded to
    // only ever extend: for child-body grammars the body is within range (no-op).
    let endLine = node.endPosition.row + 1;
    if (kind === 'function' || kind === 'method') {
      const body = this.extractor?.resolveBody?.(node, this.extractor.bodyField);
      if (body && body.endPosition.row + 1 > endLine) {
        endLine = body.endPosition.row + 1;
      }
    }

    const newNode: Node = {
      id,
      kind,
      name,
      qualifiedName: this.buildQualifiedName(name),
      filePath: this.filePath,
      language: this.language,
      startLine: node.startPosition.row + 1,
      endLine,
      startColumn: node.startPosition.column,
      endColumn: node.endPosition.column,
      updatedAt: Date.now(),
      ...extra,
    };

    // Persist extra symbol-level modifiers (e.g. Kotlin `expect`/`actual`) onto
    // the node's decorators list so the resolver can pair multiplatform
    // declarations with their implementations. Merged, not overwritten, so a
    // language that also captures real annotations keeps both.
    const mods = this.extractor?.extractModifiers?.(node);
    if (mods && mods.length > 0) {
      newNode.decorators = [...(newNode.decorators ?? []), ...mods];
    }

    this.nodes.push(newNode);
    if (!this.nodesById.has(newNode.id)) this.nodesById.set(newNode.id, newNode);
    if (this.language === 'pascal' && node.type === 'declProc' && (kind === 'method' || kind === 'function')) {
      this.indexPascalRoutine(newNode, node);
    }

    // Add containment edge from parent
    if (this.nodeStack.length > 0) {
      const parentId = this.nodeStack[this.nodeStack.length - 1];
      if (parentId) {
        this.edges.push({
          source: parentId,
          target: id,
          kind: 'contains',
        });
        if ((kind === 'function' || kind === 'class') && TS_JS_CHAIN_LANGUAGES.has(this.language)) {
          this.scopeDeclarations.set(`${parentId}\0${name}`, newNode);
        }
      }
    }

    if (this.valueRefsEnabled) this.captureValueRefScope(kind, name, id, node, valueTarget);

    return newNode;
  }

  /**
   * Find first named child whose type is in the given list.
   * Used to locate inner type nodes (e.g. enum_specifier inside a typedef).
   */
  private findChildByTypes(node: SyntaxNode, types: string[]): SyntaxNode | null {
    for (const child of namedChildrenOf(node)) {
      if (child && types.includes(child.type)) return child;
    }
    return null;
  }

  /**
   * Find a `packageTypes` child under the root, create a `namespace` node
   * for it, and return its id so the caller can scope top-level
   * declarations underneath. Returns null when no package header is
   * present (script files, .kts without a package).
   */
  private extractFilePackage(rootNode: SyntaxNode): string | null {
    const types = this.extractor?.packageTypes;
    if (!types || types.length === 0 || !this.extractor?.extractPackage) return null;

    let pkgNode: SyntaxNode | null = null;
    for (const child of namedChildrenOf(rootNode)) {
      if (child && types.includes(child.type)) {
        pkgNode = child;
        break;
      }
    }
    if (!pkgNode) return null;

    const pkgName = this.extractor.extractPackage(pkgNode, this.source);
    if (!pkgName) return null;

    const ns = this.createNode('namespace', pkgName, pkgNode);
    return ns?.id ?? null;
  }

  /**
   * Qualified name for a method defined out-of-line via a receiver qualifier
   * (`Type::method() {}`). The declarator spells the receiver RELATIVE to the
   * enclosing namespace, so the active C++ namespace prefix must be composed
   * in — `namespace sim { Output ManifestStartup::Apply() {} }` previously
   * indexed as `ManifestStartup::Apply` while the class node carried
   * `sim::ManifestStartup`, so qualified call sites
   * (`sim::ManifestStartup::Apply(...)`) never resolved (#1291).
   *
   * The source may also re-spell part or all of the namespace path
   * (`namespace sim { void sim::M::f() {} }` is legal), so the receiver is
   * anchored at the first prefix segment it names: everything before that
   * anchor is taken from the prefix, the receiver supplies the rest. A
   * receiver naming no prefix segment gets the whole prefix prepended.
   * `namespacePrefix` is only ever non-empty for C++, so every other
   * receiver language (Go, Rust, Kotlin, Lua) passes through unchanged.
   */
  private composeReceiverQualifiedName(receiverType: string, name: string): string {
    const base = `${receiverType}::${name}`;
    if (this.namespacePrefix.length === 0) return base;
    const receiverHead = receiverType.split('::')[0];
    const anchor = this.namespacePrefix.indexOf(receiverHead!);
    const prefix = anchor === -1 ? this.namespacePrefix : this.namespacePrefix.slice(0, anchor);
    return prefix.length > 0 ? `${prefix.join('::')}::${base}` : base;
  }

  /**
   * The qualified name of a class, struct or union whose declaration writes
   * its name in a scope (getClassScope): C++'s out-of-line nested `struct
   * SkipList<Key, Comparator>::Node` is `leveldb::SkipList::Node`, composed
   * like an out-of-line method's. Its members are qualified under it
   * (objectPathOwners). Undefined for any other.
   */
  private writtenScopeQualifiedName(node: SyntaxNode, name: string): string | undefined {
    const scope = this.extractor?.getClassScope?.(node, this.source);
    return scope ? this.composeReceiverQualifiedName(scope, name) : undefined;
  }

  /**
   * Build qualified name from node stack
   */
  private buildQualifiedName(name: string): string {
    // Build a qualified name from the semantic hierarchy only (no file path).
    // The file path is stored separately in filePath and pollutes FTS if included here.
    // C/C++ enclosing namespaces prefix first (empty for every other language).
    const parts: string[] = [...this.namespacePrefix];
    for (const nodeId of this.nodeStack) {
      // An object literal hung on a path qualifies what it holds by that path
      // (`window.App::init`), which already carries its own scope.
      const pathOwner = this.objectPathOwners.get(nodeId);
      if (pathOwner !== undefined) {
        parts.splice(0, parts.length, pathOwner);
        continue;
      }
      const node = this.nodesById.get(nodeId);
      if (node && node.kind !== 'file') {
        parts.push(node.name);
      }
    }
    parts.push(name);
    return parts.join('::');
  }

  /**
   * Build an ExtractorContext for passing to language-specific visitNode hooks.
   * `walked` collects the initializers the hook walks, for the dispatcher's
   * function-as-value scan to skip.
   */
  private makeExtractorContext(): ExtractorContext & { walked: Set<number> | null } {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const ctx: ExtractorContext & { walked: Set<number> | null } = {
      walked: null,
      createNode: (kind, name, node, extra) => self.createNode(kind, name, node, extra),
      visitNode: (node) => self.visitNode(node),
      visitFunctionBody: (body, functionId) => self.visitFunctionBody(body, functionId),
      walkInitializer: (node, functionId = '') => {
        (ctx.walked ??= new Set()).add(node.id);
        self.visitFunctionBody(node, functionId);
      },
      addUnresolvedReference: (ref) => self.unresolvedReferences.push(ref),
      pushScope: (nodeId) => self.nodeStack.push(nodeId),
      popScope: () => self.nodeStack.pop(),
      get filePath() { return self.filePath; },
      get source() { return self.source; },
      get nodeStack() { return self.nodeStack; },
      get nodes() { return self.nodes; },
    };
    return ctx;
  }

  /**
   * Check if the current node stack indicates we are inside a class-like node
   * (class, struct, union, interface, trait). File nodes do not count as class-like.
   */
  private isInsideClassLikeNode(): boolean {
    if (this.nodeStack.length === 0) return false;
    const parentId = this.nodeStack[this.nodeStack.length - 1];
    if (!parentId) return false;
    const parentNode = this.nodesById.get(parentId);
    if (!parentNode) return false;
    return (
      parentNode.kind === 'class' ||
      parentNode.kind === 'struct' ||
      parentNode.kind === 'union' ||
      parentNode.kind === 'interface' ||
      parentNode.kind === 'trait' ||
      parentNode.kind === 'enum' ||
      parentNode.kind === 'module' ||
      // A Java / Kotlin enum constant with a body of its own (see extractEnum).
      parentNode.kind === 'enum_member'
    );
  }

  /**
   * Ruby `CONST = …` assignment whose LHS is a `constant` node — a class/module
   * (or top-level) constant worth extracting as a symbol even inside a class.
   * Other languages don't give an assignment a `constant`-typed LHS, so this
   * gate is effectively Ruby-only.
   */
  private isClassScopeConstantAssignment(node: SyntaxNode): boolean {
    if (node.type !== 'assignment') return false;
    const left = getChildByField(node, 'left') ?? node.namedChild(0);
    return left?.type === 'constant';
  }

  /**
   * Extract a function
   */
  private extractFunction(
    node: SyntaxNode,
    nameOverride?: string,
    queueBody?: QueueFunctionBody,
    rubySingleton?: RubySingletonParts,
  ): void {
    if (!this.extractor) return;

    // If the language provides getReceiverType and this function has a receiver
    // (e.g., Rust function_item inside an impl block), extract as method instead
    if (this.extractor.getReceiverType?.(node, this.source)) {
      this.extractMethod(node);
      return;
    }

    // `Ctor.prototype.m = function () {…}` / `Ctor.m = function () {…}`: a
    // method of the constructor (or class) the scope declares (#2966).
    if (
      !nameOverride &&
      (node.type === 'function_expression' || node.type === 'arrow_function' || node.type === 'generator_function') &&
      node.parent?.type === 'assignment_expression'
    ) {
      const member = this.constructorMember(node.parent, node);
      if (member) {
        this.extractConstructorMember(node, node.parent, member);
        return;
      }
    }

    // nameOverride is supplied only for explicitly-named anonymous functions the
    // caller resolved itself (e.g. arrow values of exported-const object members
    // — SvelteKit actions). Inline-object arrows reached by the general walker
    // get no override, so they still fall through to the <anonymous> skip below.
    let name = nameOverride ?? extractName(node, this.source, this.extractor);
    // A CommonJS export assignment names the function it holds — see below.
    let commonJsExport = false;
    // For arrow functions and function expressions assigned to variables,
    // resolve the name from the parent variable_declarator.
    // e.g. `export const useAuth = () => { ... }` — the arrow_function node
    // has no `name` field; the name lives on the variable_declarator.
    if (
      !nameOverride &&
      name === '<anonymous>' &&
      (node.type === 'arrow_function' || node.type === 'function_expression' || node.type === 'generator_function')
    ) {
      const parent = node.parent;
      if (parent?.type === 'variable_declarator') {
        const varName = getChildByField(parent, 'name');
        if (varName) {
          name = getNodeText(varName, this.source);
        }
      } else if (parent?.type === 'assignment_expression') {
        // `exports.getItems = async (req, res) => {…}` / `module.exports.x =
        // function () {…}` — the CommonJS controller style. The function is
        // anonymous only syntactically: the export property is the name every
        // `router.get('/items', getItems)` resolves. Without a node the handler
        // is invisible to callers/impact and its calls attribute to the file
        // (#1675). Same treatment `const X = () => {}` already gets.
        const exportName = this.commonJsExportName(parent, node);
        if (exportName) {
          name = exportName;
          commonJsExport = true;
        }
      }
    }
    if (name === '<anonymous>') {
      // Don't emit a node for the anonymous wrapper itself, but still visit its
      // body: AMD/RequireJS and CommonJS module wrappers (`define([], function(){…})`,
      // `(function(){…})()`) hold named inner functions and calls that would
      // otherwise be lost — the dispatcher set skipChildren, so nothing else
      // descends into this subtree. (#528)
      const body = this.extractor.resolveBody?.(node, this.extractor.bodyField)
        ?? getChildByField(node, this.extractor.bodyField);
      this.visitParameterDefaults(node, body);
      if (body) {
        this.visitFunctionBody(body, '');
      }
      return;
    }

    // Check for misparse artifacts (e.g. C++ macros causing "namespace detail" functions)
    // Skip the node but still visit the body for calls and structural nodes
    if (this.extractor.isMisparsedFunction?.(name, node)) {
      const body = this.extractor.resolveBody?.(node, this.extractor.bodyField)
        ?? getChildByField(node, this.extractor.bodyField);
      if (body) {
        this.visitFunctionBody(body, '');
      }
      return;
    }

    // A nested Ruby singleton with no earlier sibling has no preceding
    // comment or visibility marker. Asking for each from the node itself
    // walks down from the root again at every level of a nested receiver.
    const firstRubySingleton = rubySingleton?.firstNamedChild;
    const docstring = firstRubySingleton ? undefined : this.docstringFor(node);
    const signature = this.extractor.getSignature?.(node, this.signatureSource);
    const visibility = firstRubySingleton ? 'public' : this.extractor.getVisibility?.(node);
    const isExported = commonJsExport || this.exportedMemberFn === node.id || this.extractor.isExported?.(node, this.source);
    const isAsync = this.extractor.isAsync?.(node);
    const isStatic = this.extractor.isStatic?.(node);
    const returnType = this.extractor.getReturnType?.(node, this.source, name);

    const funcNode = this.createNode('function', name, node, {
      docstring,
      signature,
      visibility,
      isExported,
      isAsync,
      isStatic,
      returnType,
    });
    if (!funcNode) return;

    // Extract type annotations (parameter types and return type)
    this.extractTypeAnnotations(node, funcNode.id);

    // Extract decorators applied to the function (rare in JS/TS but
    // present in Python `@decorator def f():` and Java/Kotlin
    // annotations on free functions).
    if (!firstRubySingleton) this.extractDecoratorsFor(node, funcNode.id);

    // Push to stack and visit body
    this.nodeStack.push(funcNode.id);
    const body = this.extractor.resolveBody?.(node, this.extractor.bodyField)
      ?? getChildByField(node, this.extractor.bodyField);
    if (queueBody && (body || rubySingleton?.defaults.length)) {
      const defaults = rubySingleton?.defaults ?? [];
      this.visitParameterDefaults(node, body, (value) => defaults.push(value));
      // The body walker keeps this scope active for the defaults and body.
      queueBody(body, defaults);
      return;
    }
    this.visitParameterDefaults(node, body);
    // A nested method can end before its default heredoc, even without a body.
    this.visitRelocatedRubyDefaults(node);
    if (body) this.visitFunctionBody(body, funcNode.id);
    this.nodeStack.pop();
  }

  /**
   * The constructor (or class) a function assigned to `Ctor.prototype.m` or
   * `Ctor.m` is a method of, with the method's name, when `Ctor` is a function
   * or class declared in the scope the assignment is written in (#2966) — the
   * classic way to give a constructor its methods, and its static ones. Null
   * for anything else: another target (`exports.x`, `app.use`, a computed
   * key), a constructor declared elsewhere or later, a generated or minified
   * bundle. The function must be the assignment's whole right-hand side.
   * Mirrored in the kernel (tsjs/extractors.rs constructor_member).
   */
  private constructorMember(assignment: SyntaxNode, value: SyntaxNode): { owner: Node; name: string; isStatic: boolean } | null {
    if (!this.ownsObjectLiterals()) return null;
    const right = getChildByField(assignment, 'right');
    if (!right || right.startIndex !== value.startIndex || right.endIndex !== value.endIndex) return null;
    const left = getChildByField(assignment, 'left');
    if (left?.type !== 'member_expression') return null;
    const property = getChildByField(left, 'property');
    if (property?.type !== 'property_identifier') return null;
    const name = getNodeText(property, this.source);
    if (name === 'prototype') return null;
    let object = getChildByField(left, 'object');
    let isStatic = true;
    if (object?.type === 'member_expression') {
      const link = getChildByField(object, 'property');
      if (link?.type !== 'property_identifier' || getNodeText(link, this.source) !== 'prototype') return null;
      object = getChildByField(object, 'object');
      isStatic = false;
    }
    if (object?.type !== 'identifier') return null;
    const scopeId = this.nodeStack[this.nodeStack.length - 1];
    const owner = scopeId ? this.scopeDeclarations.get(`${scopeId}\0${getNodeText(object, this.source)}`) : undefined;
    return owner ? { owner, name, isStatic } : null;
  }

  /**
   * Extract a function assigned to `Ctor.prototype.m` / `Ctor.m` as method `m`
   * of `Ctor`: contained by it and qualified under it (`Ctor::m`), as a class's
   * method is, static for `Ctor.m`. Its body is walked under the method.
   */
  private extractConstructorMember(
    node: SyntaxNode,
    assignment: SyntaxNode,
    member: { owner: Node; name: string; isStatic: boolean }
  ): void {
    const statement = assignment.parent?.type === 'expression_statement' ? assignment.parent : assignment;
    const saved = this.nodeStack;
    this.nodeStack = [...saved, member.owner.id];
    const method = this.createNode('method', member.name, node, {
      docstring: this.docstringFor(statement),
      signature: this.extractor!.getSignature?.(node, this.signatureSource),
      visibility: this.extractor!.getVisibility?.(node),
      isAsync: this.extractor!.isAsync?.(node),
      isStatic: member.isStatic,
      returnType: this.extractor!.getReturnType?.(node, this.source, member.name),
    });
    if (method) {
      this.extractTypeAnnotations(node, method.id);
      this.extractDecoratorsFor(node, method.id);
      this.nodeStack.push(method.id);
      const body = this.extractor!.resolveBody?.(node, this.extractor!.bodyField)
        ?? getChildByField(node, this.extractor!.bodyField);
      this.visitParameterDefaults(node, body);
      if (body) this.visitFunctionBody(body, method.id);
      this.nodeStack.pop();
    }
    this.nodeStack = saved;
  }

  /**
   * A parameter's default value is code the function runs, each time a call
   * leaves that argument out (#2588): `function render(note = buildNote())`
   * calls buildNote as surely as `const note = buildNote()` in its body would.
   * Each default, and a computed key in a destructured parameter, is walked as
   * the body is, with the same scope on the stack, so its calls and `new`
   * attribute to the function. The names a parameter binds and its type
   * annotation are not walked. TS/JS only: elsewhere a default may run once,
   * when the definition does (Python). A function with no body never runs.
   * Mirrored in the kernel (tsjs/extractors.rs visit_parameter_defaults).
   */
  private visitParameterDefaults(
    fn: SyntaxNode,
    body: SyntaxNode | null | undefined,
    visit: (value: SyntaxNode) => void = (value) => this.visitFunctionBody(value, ''),
  ): void {
    if (!body || !TS_JS_CHAIN_LANGUAGES.has(this.language)) return;
    // A class field holds its function: `onPick = (item = first()) => {…}`.
    const owner = fn.type === 'public_field_definition' || fn.type === 'field_definition' ? body.parent : fn;
    const params = owner ? getChildByField(owner, 'parameters') : null;
    if (params) this.visitPatternDefaults(params, visit);
  }

  /** The defaults in a parameter list or a destructuring pattern, in source order. */
  private visitPatternDefaults(node: SyntaxNode, visit: (value: SyntaxNode) => void): void {
    switch (node.type) {
      case 'formal_parameters':
      case 'object_pattern':
      case 'array_pattern':
      case 'rest_pattern':
        for (const child of node.namedChildren) {
          if (child) this.visitPatternDefaults(child, visit);
        }
        return;
      case 'required_parameter':
      case 'optional_parameter': {
        const pattern = getChildByField(node, 'pattern');
        if (pattern) this.visitPatternDefaults(pattern, visit);
        const value = getChildByField(node, 'value');
        if (value) visit(value);
        return;
      }
      case 'assignment_pattern':
      case 'object_assignment_pattern': {
        const left = getChildByField(node, 'left');
        if (left) this.visitPatternDefaults(left, visit);
        const right = getChildByField(node, 'right');
        if (right) visit(right);
        return;
      }
      case 'pair_pattern': {
        const key = getChildByField(node, 'key');
        if (key?.type === 'computed_property_name') visit(key);
        const value = getChildByField(node, 'value');
        if (value) this.visitPatternDefaults(value, visit);
        return;
      }
    }
  }

  /**
   * Detect a React component declared via an HOC wrapper whose result is itself a
   * component: `forwardRef(...)`, `memo(...)`, `React.forwardRef/memo(...)`, and
   * styled-components / emotion `styled.tag\`…\`` / `styled(Base)\`…\``, typed
   * (`styled.tag<Props>\`…\``) or not. These
   * initializers are a call / tagged-template (not a bare arrow), so the const is
   * otherwise classified `constant` — and a constant is skipped by both the
   * JSX-render edge synthesizer and component resolution, so `<Button/>` usages
   * get no edge and callers/impact silently return empty (#841).
   *
   * Returns `{ inner }` — the inline render function to extract as the component
   * body, or `null` when the wrapper has no inline function (`memo(Imported)`,
   * `styled.button\`…\``) and only a bodyless component node is minted — or
   * `undefined` when this initializer is not a recognized component wrapper.
   */
  private reactComponentHoc(valueNode: SyntaxNode): { inner: SyntaxNode | null } | undefined {
    if (this.isTypedStyledTemplate(valueNode)) return { inner: null };
    if (valueNode.type !== 'call_expression') return undefined;
    const callee = getChildByField(valueNode, 'function');
    if (!callee) return undefined;
    const calleeText = getNodeText(callee, this.source);
    // styled-components / emotion: `styled.button\`…\`` / `styled(Base)\`…\``.
    // tree-sitter models these tagged templates as a call_expression whose callee
    // is the `styled.x` / `styled(Base)` tag (\b avoids matching `styledFoo`).
    // No inline render fn — the argument is the CSS template.
    if (/^styled\b/.test(calleeText)) return { inner: null };
    // React HOCs: `forwardRef`/`memo`/`React.forwardRef`/`React.memo`.
    if (!REACT_COMPONENT_HOCS.has(calleeText)) return undefined;
    // The first arrow / function-expression argument is the render fn (if inline;
    // `memo(Imported)` passes a bare identifier and has none).
    const args = getChildByField(valueNode, 'arguments');
    let inner: SyntaxNode | null = null;
    if (args) {
      for (const a of namedChildrenOf(args)) {
        if (a && (a.type === 'arrow_function' || a.type === 'function_expression')) {
          inner = a;
          break;
        }
      }
    }
    return { inner };
  }

  /**
   * A styled tag with type arguments: `styled.div<Props>\`…\``,
   * `styled(Base)<Props>\`…\``. tree-sitter's tagged-template call takes no type
   * arguments, so when the type argument also reads as an expression the
   * initializer parses as comparisons around it: `(styled.div < Props) > \`…\``.
   * (A type argument that can't be an expression, like `<{ open: boolean }>`,
   * error-recovers into a call on the tag instead, which the callee test in
   * reactComponentHoc takes.) The tag is the leftmost operand, against a `<`;
   * the template is the rightmost, against a `>` (`>>` when the type argument
   * ends in its own `<…>`). Operators in between belong to the type argument:
   * `<A & B>` parses as `(styled.div < A) & (B > \`…\`)`. Mirrored in the
   * kernel (tsjs/extractors.rs is_typed_styled_template).
   */
  private isTypedStyledTemplate(valueNode: SyntaxNode): boolean {
    if (valueNode.type !== 'binary_expression') return false;
    let tagParent = valueNode;
    let tag = getChildByField(valueNode, 'left');
    while (tag?.type === 'binary_expression') {
      tagParent = tag;
      tag = getChildByField(tag, 'left');
    }
    let templateParent = valueNode;
    let template = getChildByField(valueNode, 'right');
    while (template?.type === 'binary_expression') {
      templateParent = template;
      template = getChildByField(template, 'right');
    }
    return (
      !!tag &&
      template?.type === 'template_string' &&
      getChildByField(tagParent, 'operator')?.type === '<' &&
      /^>+$/.test(getChildByField(templateParent, 'operator')?.type ?? '') &&
      /^styled\b/.test(getNodeText(tag, this.source))
    );
  }

  /**
   * Emit a `component` node for an HOC-wrapped React component declaration (see
   * reactComponentHoc). Named by the declarator (`Button`) and located at it so
   * the node range spans the body. When the wrapper has an inline render
   * function, its body is walked so the component's callees (hooks, helpers) are
   * captured under the component node — matching how a plain
   * `const Foo = () => …` arrow component already behaves. Without one, the
   * initializer is walked instead (walkComponentWrapper).
   */
  private extractReactComponentNode(
    name: string,
    declarator: SyntaxNode,
    innerFn: SyntaxNode | null,
    extra: { docstring?: string; signature?: string; isExported?: boolean }
  ): void {
    const compNode = this.createNode('component', name, declarator, extra);
    if (!compNode || !this.extractor) return;
    this.nodeStack.push(compNode.id);
    if (innerFn) {
      const body = this.extractor.resolveBody?.(innerFn, this.extractor.bodyField)
        ?? getChildByField(innerFn, this.extractor.bodyField);
      this.visitParameterDefaults(innerFn, body);
      if (body) this.visitFunctionBody(body, compNode.id);
    } else {
      const value = getChildByField(declarator, 'value');
      if (value) this.walkComponentWrapper(value);
    }
    this.nodeStack.pop();
  }

  /**
   * Walk a wrapper with no render function of its own — `styled.div\`…\``,
   * `styled(Base).attrs(…)<P>\`…\``, emotion's and MUI's `styled(Base)(styles)`,
   * `memo(Base)` — with its component on the stack, the way a constant's
   * initializer is walked with the constant on it (#693). The template's
   * interpolations, the `.attrs()` / `.withConfig()` / options arguments, a
   * style function and a `memo` comparator are the component's own code.
   *
   * The wrapper's own chain is the library it is declared with: `styled`,
   * `styled.div`, `.attrs`, `memo` name no project code, so their calls are not
   * recorded (every one would park as a reference nothing answers). Nor is the
   * component it wraps (`styled(ActionButton)`, `memo(Button)`) a function
   * passed as a value: React renders it whenever it renders this one, so the
   * JSX synthesizer links it as a render, a hop explore can follow. A type
   * argument read as comparisons (`styled.div<Props>`, see
   * isTypedStyledTemplate) is a type, and is not walked. Mirrored in the kernel
   * (tsjs/extractors.rs walk_component_wrapper).
   */
  private walkComponentWrapper(link: SyntaxNode): void {
    switch (link.type) {
      case 'binary_expression': {
        // `(styled(Base) < Props) > \`…\``: the tag is the leftmost operand
        // and the template the rightmost; the operands between are the type.
        let tag: SyntaxNode | null = link;
        while (tag?.type === 'binary_expression') tag = getChildByField(tag, 'left');
        let template: SyntaxNode | null = link;
        while (template?.type === 'binary_expression') template = getChildByField(template, 'right');
        if (tag) this.walkComponentWrapper(tag);
        if (template) this.visitFunctionBody(template, '');
        return;
      }
      case 'call_expression': {
        const callee = getChildByField(link, 'function');
        if (callee) this.walkComponentWrapper(callee);
        const args = getChildByField(link, 'arguments');
        if (!args) return;
        // A tagged template's argument is its template: the styles.
        if (args.type !== 'arguments') {
          this.visitFunctionBody(args, '');
          return;
        }
        // `styled(Base)`, `memo(Base)`: the first argument is the component
        // wrapped, or a wrapper around it (`memo(forwardRef(Inner))`).
        const calleeText = callee ? getNodeText(callee, this.source) : '';
        const root = calleeText === 'styled' || REACT_COMPONENT_HOCS.has(calleeText);
        const first = args.namedChild(0);
        const base = root && (first?.type === 'identifier' || first?.type === 'member_expression') ? first : null;
        for (const [i, arg] of args.namedChildren.entries()) {
          if (!arg || (base && arg.startIndex === base.startIndex)) continue;
          if (root && i === 0 && arg.type === 'call_expression' && this.isComponentWrapperCall(arg)) {
            this.walkComponentWrapper(arg);
          } else if (arg.type === 'arrow_function' || arg.type === 'function_expression') {
            // A style or `.attrs()` function runs as the component's code; its
            // body is walked as a render function's is, never named for the
            // declarator (curriedWrapperBoundName would take MUI's
            // `styled(Box)(({ theme }) => …)` for a function of its own).
            const body = this.extractor!.resolveBody?.(arg, this.extractor!.bodyField)
              ?? getChildByField(arg, this.extractor!.bodyField);
            this.visitParameterDefaults(arg, body);
            if (body) this.visitFunctionBody(body, '');
          } else {
            this.visitFunctionBody(arg, '');
          }
        }
        this.captureWrapperArgumentRefs(args, base);
        return;
      }
      case 'member_expression':
      case 'subscript_expression': {
        const object = getChildByField(link, 'object');
        if (object) this.walkComponentWrapper(object);
        return;
      }
      case 'non_null_expression':
      case 'parenthesized_expression':
      case 'instantiation_expression': {
        // `styled.div<{ open: boolean }>` error-recovers into a call on
        // `non_null_expression(instantiation_expression(styled.div, …))`.
        const inner = getChildByField(link, 'function') ?? link.namedChild(0);
        if (inner) this.walkComponentWrapper(inner);
        return;
      }
    }
  }

  /** A call of the kind reactComponentHoc reads as a component wrapper: `styled…(…)`, `memo(…)`, `forwardRef(…)`. */
  private isComponentWrapperCall(call: SyntaxNode): boolean {
    const callee = getChildByField(call, 'function');
    if (!callee) return false;
    const text = getNodeText(callee, this.source);
    return /^styled\b/.test(text) || REACT_COMPONENT_HOCS.has(text);
  }

  /**
   * Function-as-value candidates (#756) among a wrapper call's arguments — a
   * `memo` comparator, a style function passed by name — attributed to the
   * component. The component the call wraps is not one: it is what the
   * component renders.
   */
  private captureWrapperArgumentRefs(args: SyntaxNode, base: SyntaxNode | null): void {
    const spec = this.fnRefSpec;
    const rule = spec?.dispatch.get(args.type);
    const fromNodeId = this.nodeStack[this.nodeStack.length - 1];
    if (!spec || !rule || !fromNodeId) return;
    for (const cand of captureFnRefCandidates(args, rule, spec, this.source)) {
      if (base && cand.line === base.startPosition.row + 1 && cand.column === base.startPosition.column) continue;
      this.fnRefCandidates.push({ ...cand, fromNodeId });
    }
  }

  /**
   * Extract a class
   */
  /**
   * Whether `node` is a class to extract: one of the language's class types,
   * except a TS/JS class expression without a name (`register(class extends
   * Base {…})`), which is passed over as before (#2499).
   */
  private isClassTypeNode(node: SyntaxNode, nodeType: string): boolean {
    if (!this.extractor!.classTypes.includes(nodeType)) return false;
    return nodeType !== 'class' || !CLASS_EXPRESSION_LANGUAGES.has(this.language) || !!getChildByField(node, 'name');
  }

  private extractClass(node: SyntaxNode, kind: NodeKind = 'class'): void {
    if (!this.extractor) return;

    // Skip forward declarations / elaborated type references (`class Foo;`) in
    // languages that opt in — bodiless there means "not a definition", so it
    // would otherwise mint a phantom node competing with the real definition
    // (#1093). Languages where a bodiless class is complete (Kotlin, Scala)
    // leave the flag unset. Resolved once here and reused for the body walk.
    const resolvedBody = this.extractor.resolveBody?.(node, this.extractor.bodyField)
      ?? getChildByField(node, this.extractor.bodyField);
    if (this.extractor.skipBodilessClass && !resolvedBody) return;

    const name = extractName(node, this.source, this.extractor);
    const docstring = this.docstringFor(node);
    const visibility = this.extractor.getVisibility?.(node);
    // A class expression's name is bound inside the expression alone, so the
    // class is never what a module exports by it, and it carries its head
    // (`class Widget extends Base`) as its signature: a class declaration
    // has none, which is how resolution tells the two apart (#2499).
    const expression = node.type === 'class' && CLASS_EXPRESSION_LANGUAGES.has(this.language);
    const isExported = expression ? false : this.extractor.isExported?.(node, this.source);
    const scoped = this.writtenScopeQualifiedName(node, name);

    const classNode = this.createNode(kind, name, node, {
      docstring,
      visibility,
      isExported,
      ...(expression && resolvedBody ? { signature: classExpressionHead(this.source, node, resolvedBody) } : {}),
      ...this.cppBodyEnd(resolvedBody),
      ...(scoped !== undefined ? { qualifiedName: scoped } : {}),
    });
    if (!classNode) return;
    if (scoped !== undefined) this.objectPathOwners.set(classNode.id, scoped);
    this.openCppClassScope(classNode, resolvedBody);

    // Extract extends/implements
    this.extractInheritance(node, classNode.id);
    this.extractCMemberTypeRefs(node, classNode);

    // C# primary-constructor parameter dependencies (`class Svc(IRepo r, …)`).
    this.extractCsharpPrimaryCtorParamRefs(node, classNode.id);
    this.extractDartPrimaryCtorRefs(node, classNode.id);

    // Extract decorators applied to the class (`@Foo class X {}`).
    this.extractDecoratorsFor(node, classNode.id);

    // Push to stack and visit body
    this.nodeStack.push(classNode.id);
    this.extractDartNamedPrimaryCtor(node, classNode.name);
    // The code in a bodied class's header (a Kotlin `I by Impl()`) is the
    // class's own; a bodiless class walks its whole header just below.
    if (resolvedBody) this.visitClassHeaderCode(node);
    const body = resolvedBody ?? node;

    // Visit all children for methods and properties
    for (const child of body.namedChildren) {
      if (child) {
        this.visitNode(child);
      }
    }

    // Synthesize compile-time-generated members (Lombok accessors, #912). Runs
    // after the body so the hook can dedup against hand-written members, and
    // while the class is still on the stack so containment/QNs attach.
    if (this.extractor.synthesizeMembers) {
      this.extractor.synthesizeMembers(node, this.makeExtractorContext());
    }

    this.nodeStack.pop();
  }

  /**
   * Walk the code a class's header holds (`classHeaderCode`) with the class
   * on the stack, as the walk of a bodiless class's header does. Mirrored in
   * the kernel (kotlin.rs `class_header_code`).
   */
  private visitClassHeaderCode(node: SyntaxNode): void {
    for (const code of this.extractor?.classHeaderCode?.(node) ?? []) this.visitNode(code);
  }

  /**
   * Extract a method
   */
  private extractMethod(node: SyntaxNode): void {
    if (!this.extractor) return;

    // For languages with receiver types (Go, Rust), include receiver in qualified name
    // so FTS can match "scrapeLoop.run" → qualified_name "...::scrapeLoop::run"
    const receiverType = this.extractor.getReceiverType?.(node, this.source);

    // For most languages, only extract as method if inside a class-like node
    // Languages with methodsAreTopLevel (e.g. Go) always treat them as methods
    // Languages with getReceiverType (e.g. Rust) extract as method when receiver is found
    if (!this.isInsideClassLikeNode() && !this.extractor.methodsAreTopLevel && !receiverType) {
      // Skip method_definition nodes inside object literals (getters/setters/methods
      // in inline objects). These are ephemeral and create noise (e.g., Svelte context
      // objects: `ctx.set({ get view() { ... } })`).
      if (node.parent?.type === 'object' || node.parent?.type === 'object_expression') {
        const body = this.extractor.resolveBody?.(node, this.extractor.bodyField)
          ?? getChildByField(node, this.extractor.bodyField);
        this.visitParameterDefaults(node, body);
        if (body) {
          this.visitFunctionBody(body, '');
        }
        return;
      }
      // Not inside a class-like node and no receiver type, treat as function
      this.extractFunction(node);
      return;
    }

    const name = extractName(node, this.source, this.extractor);

    // Check for misparse artifacts (e.g. C++ "switch" inside macro-confused class body)
    if (this.extractor.isMisparsedFunction?.(name, node)) {
      const body = this.extractor.resolveBody?.(node, this.extractor.bodyField)
        ?? getChildByField(node, this.extractor.bodyField);
      if (body) {
        this.visitFunctionBody(body, '');
      }
      return;
    }

    const docstring = this.docstringFor(node);
    const signature = this.extractor.getSignature?.(node, this.signatureSource);
    const visibility = this.extractor.getVisibility?.(node);
    const isAsync = this.extractor.isAsync?.(node);
    const isStatic = this.extractor.isStatic?.(node);
    // Only persist abstract when true — a false return must not mint `isAbstract: false`
    // on every ordinary method (breaks kernel↔wasm parity JSON equality).
    const isAbstract = this.extractor.isAbstract?.(node) ? true : undefined;
    const returnType = this.extractor.getReturnType?.(node, this.source, name);
    // A method that is a top-level declaration (Go: `func (r *T) Name()`) has
    // the same exportedness rule as a function — the name's case — and a
    // consumer asking "can another package name this?" needs it on methods
    // too. Class members keep the flag unset: their reachability is the
    // class's, and the languages whose isExported walks the parent chain
    // (JS/TS) would otherwise re-mark every member of an exported class.
    const isExported = this.extractor.methodsAreTopLevel
      ? this.extractor.isExported?.(node, this.source)
      : undefined;
    const extraProps: Partial<Node> = {
      docstring,
      signature,
      visibility,
      isExported,
      isAsync,
      isStatic,
      isAbstract,
      returnType,
    };
    if (receiverType) {
      extraProps.qualifiedName = this.composeReceiverQualifiedName(receiverType, name);
    }

    const methodNode = this.createNode('method', name, node, extraProps);
    if (!methodNode) return;

    // For methods with a receiver type but no class-like parent on the stack
    // (e.g., Rust impl blocks), add a contains edge from the owning struct/trait
    if (receiverType && !this.isInsideClassLikeNode()) {
      const ownerNode = this.nodes.find(
        (n) =>
          n.name === receiverType &&
          n.filePath === this.filePath &&
          (n.kind === 'struct' || n.kind === 'union' || n.kind === 'class' || n.kind === 'enum' || n.kind === 'trait')
      );
      if (ownerNode) {
        this.edges.push({
          source: ownerNode.id,
          target: methodNode.id,
          kind: 'contains',
        });
      }
    }

    // Extract type annotations (parameter types and return type)
    this.extractTypeAnnotations(node, methodNode.id);

    // Extract decorators (`@Get('/list') list() {}`).
    this.extractDecoratorsFor(node, methodNode.id);

    // Push to stack and visit body
    this.nodeStack.push(methodNode.id);
    const body = this.extractor.resolveBody?.(node, this.extractor.bodyField)
      ?? getChildByField(node, this.extractor.bodyField);
    this.visitParameterDefaults(node, body);
    this.visitRelocatedRubyDefaults(node, !body);
    if (body) {
      this.visitFunctionBody(body, methodNode.id);
    }
    this.nodeStack.pop();
  }

  /**
   * Extract an interface/protocol/trait
   */
  private extractInterface(node: SyntaxNode): void {
    if (!this.extractor) return;

    const name = extractName(node, this.source, this.extractor);
    const docstring = this.docstringFor(node);
    const isExported = this.extractor.isExported?.(node, this.source);

    const kind: NodeKind = this.extractor.interfaceKind ?? 'interface';

    const interfaceNode = this.createNode(kind, name, node, {
      docstring,
      isExported,
    });
    if (!interfaceNode) return;

    // Extract extends (interface inheritance)
    this.extractInheritance(node, interfaceNode.id);

    // Visit body children for interface methods and nested types
    this.nodeStack.push(interfaceNode.id);
    let body = this.extractor.resolveBody?.(node, this.extractor.bodyField)
      ?? getChildByField(node, this.extractor.bodyField);
    if (!body) body = node;
    for (const child of body.namedChildren) {
      if (child) {
        this.visitNode(child);
      }
    }
    this.nodeStack.pop();
  }

  /**
   * Extract a struct
   */
  private extractStruct(node: SyntaxNode): void {
    this.extractAggregate(node, 'struct');
  }

  /** Extract a union while sharing the member-walk behavior of aggregate types. */
  private extractUnion(node: SyntaxNode): void {
    this.extractAggregate(node, 'union');
  }

  /** Extract a struct-like declaration without conflating its semantic kind. */
  private extractAggregate(node: SyntaxNode, kind: 'struct' | 'union'): void {
    if (!this.extractor) return;

    // Skip forward declarations and type references (no body = not a definition)
    // — EXCEPT C# positional records (`record struct M(decimal Amount);`),
    // complete definitions with no body block. (#831)
    //
    // `allowBodilessStruct` is the per-language escape hatch for the same
    // situation: a bodiless struct that IS a complete definition (Rust's unit
    // struct `struct Unit;`). Opposite polarity from `skipBodilessClass`
    // (#1093) because the two defaults differ — a bodiless CLASS is kept
    // unless a language opts into skipping, a bodiless STRUCT is skipped
    // unless a language opts into keeping.
    //
    // resolveBody first, as for classes and enums: a VB.NET Structure tags
    // every member as its own `body` field, so the field alone yields only
    // the first member.
    const body = this.extractor.resolveBody?.(node, this.extractor.bodyField)
      ?? getChildByField(node, this.extractor.bodyField);
    if (!body && node.type !== 'record_declaration' && !this.extractor.allowBodilessStruct)
      return;

    const name = extractName(node, this.source, this.extractor);
    const docstring = this.docstringFor(node);
    const visibility = this.extractor.getVisibility?.(node);
    const isExported = this.extractor.isExported?.(node, this.source);
    const scoped = this.writtenScopeQualifiedName(node, name);

    const aggregateNode = this.createNode(kind, name, node, {
      docstring,
      visibility,
      isExported,
      ...this.cppBodyEnd(body),
      ...(scoped !== undefined ? { qualifiedName: scoped } : {}),
    });
    if (!aggregateNode) return;
    if (scoped !== undefined) this.objectPathOwners.set(aggregateNode.id, scoped);
    this.openCppClassScope(aggregateNode, body);

    // Extract inheritance (e.g. Swift: struct HTTPMethod: RawRepresentable)
    this.extractInheritance(node, aggregateNode.id);
    this.extractCMemberTypeRefs(node, aggregateNode);

    // C# primary-constructor parameter dependencies (`struct P(int x)`, and
    // `record struct M(decimal Amount)` which the grammar nests here).
    this.extractCsharpPrimaryCtorParamRefs(node, aggregateNode.id);

    // Push to stack for field extraction (bodiless positional records have
    // no members to visit)
    if (body) {
      this.nodeStack.push(aggregateNode.id);
      for (const child of body.namedChildren) {
        if (child) {
          this.visitNode(child);
        }
      }
      this.nodeStack.pop();
    }
  }

  /**
   * A C or C++ class, struct or union references the types its members are
   * declared with, as the class: members mint no nodes, and impact never climbs
   * from a member to its container (Go's and Dart's fields are the same, #2655,
   * #2327). Mirrored in the kernel (ccpp/mod.rs).
   */
  private extractCMemberTypeRefs(specifier: SyntaxNode, owner: Node): void {
    if ((this.language !== 'c' && this.language !== 'cpp' && this.language !== 'objc') || isUnnamedMemberType(specifier)) return;
    this.pushCTypeRefs(cMemberTypeNames(specifier, owner.name, this.source), owner);
  }

  private pushCTypeRefs(types: readonly CTypeName[], owner: Node): void {
    for (const { name, node } of types) {
      this.unresolvedReferences.push({
        fromNodeId: owner.id,
        referenceName: name,
        referenceKind: 'references',
        line: node.startPosition.row + 1,
        column: node.startPosition.column,
      });
    }
  }

  /**
   * Extract an enum
   */
  private extractEnum(node: SyntaxNode): void {
    if (!this.extractor) return;

    // Skip forward declarations and type references (no body = not a definition)
    const body = this.extractor.resolveBody?.(node, this.extractor.bodyField)
      ?? getChildByField(node, this.extractor.bodyField);
    if (!body) return;

    const name = extractName(node, this.source, this.extractor);
    const docstring = this.docstringFor(node);
    const visibility = this.extractor.getVisibility?.(node);
    const isExported = this.extractor.isExported?.(node, this.source);

    const enumNode = this.createNode('enum', name, node, {
      docstring,
      visibility,
      isExported,
    });
    if (!enumNode) return;

    // Extract inheritance (e.g. Swift: enum AFError: Error)
    this.extractInheritance(node, enumNode.id);
    this.extractDartPrimaryCtorRefs(node, enumNode.id);

    // Push to stack and visit body children (enum members, nested types, methods)
    this.nodeStack.push(enumNode.id);
    this.extractDartNamedPrimaryCtor(node, enumNode.name);
    this.visitClassHeaderCode(node);

    const memberTypes = this.extractor.enumMemberTypes;
    for (const child of body.namedChildren) {
      if (!child) continue;

      if (memberTypes?.includes(child.type)) {
        const member = this.extractEnumMembers(child);
        // Java's `PLUS { int apply(…) { … } }`, Kotlin's `NewBuffer { override
        // fun pipe() … }`: the constant's own body declares members of its own.
        const entryBody = member ? child.namedChildren.find((c) => c.type === 'class_body') : undefined;
        if (member && entryBody) {
          this.nodeStack.push(member.id);
          for (const inner of entryBody.namedChildren) {
            if (inner) this.visitNode(inner);
          }
          this.nodeStack.pop();
        }
      } else {
        this.visitNode(child);
      }
    }
    this.nodeStack.pop();
  }

  /**
   * Extract enum member names from an enum member node.
   * Handles multi-case declarations (Swift: `case put, delete`) and single-case patterns.
   */
  private extractEnumMembers(node: SyntaxNode): Node | null {
    // Try field-based name first (e.g. Rust enum_variant has a 'name' field)
    const nameNode = getChildByField(node, 'name');
    if (nameNode) {
      return this.createNode('enum_member', getNodeText(nameNode, this.source), node);
    }

    // Check for identifier-like children (Swift: simple_identifier, TS: property_identifier)
    let first: Node | null = null;
    let found = false;
    for (const child of node.namedChildren) {
      if (child && (child.type === 'simple_identifier' || child.type === 'identifier' || child.type === 'property_identifier')) {
        const created = this.createNode('enum_member', getNodeText(child, this.source), child);
        first ??= created;
        found = true;
      }
    }

    // If the node itself IS the identifier (e.g. TS property_identifier directly in enum body)
    if (!found && node.namedChildCount === 0) {
      return this.createNode('enum_member', getNodeText(node, this.source), node);
    }
    return first;
  }

  /**
   * Extract a class property declaration (e.g. C# `public string Name { get; set; }`).
   * Extracts as 'property' kind node inside the owning class.
   */
  private extractProperty(node: SyntaxNode): Node | null {
    if (!this.extractor) return null;

    const docstring = this.docstringFor(node);
    const visibility = this.extractor.getVisibility?.(node);
    const isStatic = this.extractor.isStatic?.(node) ?? false;

    const hookName = this.extractor.extractPropertyName?.(node, this.source);
    // JS `field_definition` names its key the `property` field (TS uses
    // `name`) — try both before the generic identifier scan (#808).
    const nameNode = hookName
      ? null
      : getChildByField(node, 'name') ||
        getChildByField(node, 'property') ||
        node.namedChildren.find(c => c.type === 'identifier');
    const name = hookName ?? (nameNode ? getNodeText(nameNode, this.source) : null);
    if (!name) return null;

    // Get property type. TS/JS field definitions carry an explicit `type`
    // field (a `type_annotation`); their other named children are the name
    // and the initializer VALUE, which the generic finder below would
    // wrongly pick — so fields use the type field only (#808). Other
    // languages (C# property_declaration) keep the generic scan.
    //
    // A `property_signature` (an interface member, #1638) carries a `type`
    // field and no value, so it reads the type field too. It cannot take the
    // generic scan: that scan's exclusion list covers `identifier` but not the
    // `property_identifier` an interface member is named with, so it stops on
    // the name and `interface Stats { counts: Record<string, number> }` yields
    // `signature: "counts counts"` instead of the type. Named explicitly
    // rather than folded into the field test so no other language's
    // `property_declaration` moves off the generic scan.
    const isTsJsField =
      node.type === 'public_field_definition' || node.type === 'field_definition'
      || node.type === 'property_signature';
    const typeNode = isTsJsField
      ? getChildByField(node, 'type')
      : node.namedChildren.find(
          c => c.type !== 'modifier' && c.type !== 'modifiers'
            && c.type !== 'identifier' && c.type !== 'accessor_list'
            && c.type !== 'accessors' && c.type !== 'equals_value_clause'
        );
    const typeText = typeNode
      ? getNodeText(typeNode, this.source).replace(/^:\s*/, '')
      : undefined;
    const signature = typeText ? `${typeText} ${name}` : name;

    const propNode = this.createNode('property', name, node, {
      docstring,
      signature,
      visibility,
      isStatic,
    });

    // `@Inject() private svc: Foo` and similar — capture the
    // decorator->target relationship for class properties too.
    if (propNode) {
      this.extractDecoratorsFor(node, propNode.id);
      // Emit `references` edges from the property to types named in its
      // type annotation (#381). The generic walker handles TS-style
      // `type_annotation` children; the C# branch walks the `type` field.
      this.extractTypeAnnotations(node, propNode.id);
      // A class property that holds an object literal (`static defaults = {…}`)
      // has its members as a declaration's are (#3408). Its signature is its
      // type and shows nothing of the literal, so every member is listed.
      if (node.type === 'public_field_definition' || node.type === 'field_definition') {
        this.extractObjectDataMembers(getChildByField(node, 'value'), propNode, 0);
      }
    }
    return propNode;
  }

  /**
   * The parts of a property declaration that run code, for the body walker.
   * VB.NET writes its `Get` / `Set` blocks, `= initializer` and `As New T`
   * as children of the declaration itself, so the declaration is walked
   * whole, the way its methods are (resolveBody). C# runs code in each
   * accessor's body (`get { … }`, `set => …`) and in the property's `value`:
   * an expression body's `=> …` or an `= initializer`. Its attributes are
   * not walked. Mirrored in the kernel (csharp.rs property_bodies).
   */
  private propertyBodies(node: SyntaxNode): SyntaxNode[] {
    if (this.language === 'vbnet') return [node];
    if (this.language !== 'csharp') return [];
    const bodies: SyntaxNode[] = [];
    for (const accessor of getChildByField(node, 'accessors')?.namedChildren ?? []) {
      const body = accessor.type === 'accessor_declaration' ? getChildByField(accessor, 'body') : null;
      if (body) bodies.push(body);
    }
    const value = getChildByField(node, 'value');
    if (value) bodies.push(value);
    return bodies;
  }

  /**
   * A C# target-typed `new()` names no type, which is why INSTANTIATION_KINDS
   * leaves `implicit_object_creation_expression` out. As a field's or
   * property's initializer, though, it constructs the declared type:
   * `private readonly List<Foo> _items = new();` instantiates List, as
   * `new List<Foo>()` does. Emitted from the node-stack top (the member).
   * Mirrored in the kernel (csharp.rs extract_target_typed_new).
   */
  private extractTargetTypedNew(value: SyntaxNode | null, declaredType: SyntaxNode | null): void {
    if (this.language !== 'csharp' || value?.type !== 'implicit_object_creation_expression') return;
    const className = declaredType ? csharpClassTypeName(declaredType, this.source) : null;
    const fromNodeId = this.nodeStack[this.nodeStack.length - 1];
    if (!className || !fromNodeId) return;
    this.unresolvedReferences.push({
      fromNodeId,
      referenceName: className,
      referenceKind: 'instantiates',
      line: value.startPosition.row + 1,
      column: value.startPosition.column,
    });
  }

  /**
   * Extract a class field declaration (e.g. Java field_declaration, C# field_declaration).
   * Extracts each declarator as a 'field' kind node inside the owning class.
   * Returns the initializers it walked (a C# declarator, a Java `value`), for
   * the function-as-value scan to skip.
   */
  private extractField(node: SyntaxNode): Set<number> {
    const walked = new Set<number>();
    if (!this.extractor) return walked;

    const docstring = this.docstringFor(node);
    const visibility = this.extractor.getVisibility?.(node);
    const isStatic = this.extractor.isStatic?.(node) ?? false;

    // A class field that is actually a CONSTANT (Java `static final`, C# `const`
    // / `static readonly`) is extracted as `constant` kind, not `field`, so
    // value-reference edges treat it as a target (the gate accepts
    // constant/variable, not field). Scoped to languages whose `isConst`
    // predicate is field-shaped — other languages' fields stay `field`.
    const fieldKind: NodeKind =
      (this.language === 'java' || this.language === 'csharp') &&
      (this.extractor.isConst?.(node) ?? false)
        ? 'constant'
        : 'field';

    // Java field_declaration: "private final String name = value;" → variable_declarator(s) are direct children
    // C# field_declaration: wraps in variable_declaration → variable_declarator(s)
    let declarators = node.namedChildren.filter(
      c => c.type === 'variable_declarator'
    );
    // C#: look inside variable_declaration wrapper
    if (declarators.length === 0) {
      const varDecl = node.namedChildren.find(c => c.type === 'variable_declaration');
      if (varDecl) {
        declarators = varDecl.namedChildren.filter(c => c.type === 'variable_declarator');
      }
    }

    // PHP property_declaration: property_element → variable_name → name
    if (declarators.length === 0) {
      const propElements = node.namedChildren.filter(c => c.type === 'property_element');
      if (propElements.length > 0) {
        // Get type annotation if present (e.g. "string", "int", "?Foo")
        const typeNode = node.namedChildren.find(
          c => c.type !== 'visibility_modifier' && c.type !== 'static_modifier'
            && c.type !== 'readonly_modifier' && c.type !== 'property_element'
            && c.type !== 'var_modifier'
        );
        const typeText = typeNode ? getNodeText(typeNode, this.source) : undefined;

        for (const elem of propElements) {
          const varName = elem.namedChildren.find(c => c.type === 'variable_name');
          const nameNode = varName?.namedChildren.find(c => c.type === 'name');
          if (!nameNode) continue;
          const name = getNodeText(nameNode, this.source);
          const signature = typeText ? `${typeText} $${name}` : `$${name}`;
          this.createNode('field', name, elem, {
            docstring,
            signature,
            visibility,
            isStatic,
          });
        }
        return walked;
      }
    }

    if (declarators.length > 0) {
      // Get field type from the type child
      // Java: type is a direct child of field_declaration
      // C#: type is inside variable_declaration wrapper
      const varDecl = node.namedChildren.find(c => c.type === 'variable_declaration');
      const typeSearchNode = varDecl ?? node;
      const typeNode = typeSearchNode.namedChildren.find(
        c => c.type !== 'modifiers' && c.type !== 'modifier' && c.type !== 'variable_declarator'
          && c.type !== 'variable_declaration' && c.type !== 'marker_annotation' && c.type !== 'annotation'
      );
      const typeText = typeNode ? getNodeText(typeNode, this.source) : undefined;

      for (const decl of declarators) {
        const nameNode = getChildByField(decl, 'name')
          || decl.namedChildren.find(c => c.type === 'identifier');
        if (!nameNode) continue;
        const name = getNodeText(nameNode, this.source);
        const signature = typeText ? `${typeText} ${name}` : name;
        const fieldNode = this.createNode(fieldKind, name, decl, {
          docstring,
          signature,
          visibility,
          isStatic,
        });
        // Java/Kotlin annotations / TS field decorators sit on the
        // outer field_declaration, not on the individual declarator.
        if (fieldNode) {
          this.extractDecoratorsFor(node, fieldNode.id);
          // Same as properties: emit `references` to the field's annotated
          // type. The outer `field_declaration` is the right scope to
          // search from — C# carries the `type` inside `variable_declaration`
          // and the language-aware path in `extractTypeAnnotations` descends
          // into that wrapper (#381).
          this.extractTypeAnnotations(node, fieldNode.id);
          // Walk the initializer ATTRIBUTED to the declared field (#693, the
          // Go fix; same shape as the TS/JS class-field walk above). The
          // dispatcher only scanned this subtree for function-as-value
          // candidates, so a lambda / method reference / anonymous class in
          // `private final Runnable r = () -> target();` contributed NO call
          // edge at all and `target` looked callerless. Keyed on the `value`
          // FIELD, which only Java's `variable_declarator` carries. VB.NET
          // writes `= expr` (the declarator's `initializer`) or `As New T(…)`
          // (inside its as_clause), and C# writes `= expr` as the
          // declarator's last, unnamed child, so both walk the whole
          // declarator. PHP spells its initializer differently and is
          // untouched.
          const wholeDeclarator = this.language === 'vbnet' || this.language === 'csharp';
          const valueNode = wholeDeclarator ? decl : getChildByField(decl, 'value');
          if (valueNode) {
            this.nodeStack.push(fieldNode.id);
            if (this.language === 'csharp') {
              this.extractTargetTypedNew(
                decl.namedChild(decl.namedChildCount - 1),
                varDecl ? getChildByField(varDecl, 'type') : null,
              );
            }
            // Its function-as-value candidates are the field's, captured here
            // once (VB.NET captures none): the scan would take Java's again for
            // the class.
            walked.add(valueNode.id);
            this.visitFunctionBody(valueNode, fieldNode.id);
            this.nodeStack.pop();
          }
        }
      }
    } else {
      // Fallback: try to find an identifier child directly
      const nameNode = getChildByField(node, 'name')
        || node.namedChildren.find(c => c.type === 'identifier');
      if (nameNode) {
        const name = getNodeText(nameNode, this.source);
        this.createNode(fieldKind, name, node, {
          docstring,
          visibility,
          isStatic,
        });
      }
    }
    return walked;
  }

  /**
   * Whether a named object literal in this file owns its function members
   * (#2300). TS/JS only; a generated or minified bundle — named so
   * (`*.min.js`) or not (a vendored `bundle.js`, by its content) — keeps the
   * old shape, so its single-letter objects don't become hundreds of nodes.
   * Mirrored in the kernel (tsjs/extractors.rs owns_object_literals).
   */
  private ownsObjectLiterals(): boolean {
    this.ownsObjects ??= TS_JS_CHAIN_LANGUAGES.has(this.language) && !isGeneratedFile(this.filePath) &&
      !isMinifiedContent(this.filePath, this.source);
    return this.ownsObjects;
  }

  /**
   * The function an owned literal's member becomes, named by its static key:
   * `load() {…}`, `load: () => {…}`, `load: function () {…}`, `load: function* () {…}`.
   * Null for every other member — a computed key, a value, a shorthand, a spread.
   */
  private ownedMemberFunction(member: SyntaxNode): { fn: SyntaxNode; name: string } | null {
    if (member.type === 'method_definition') {
      const key = getChildByField(member, 'name');
      return key && STATIC_OBJECT_KEY_TYPES.has(key.type) ? { fn: member, name: this.objectKeyName(key) } : null;
    }
    if (member.type !== 'pair') return null;
    const key = getChildByField(member, 'key');
    const value = getChildByField(member, 'value');
    if (!key || !value || !STATIC_OBJECT_KEY_TYPES.has(key.type) || !OBJECT_MEMBER_FUNCTION_TYPES.has(value.type)) return null;
    return { fn: value, name: this.objectKeyName(key) };
  }

  /** The object literal `value` is, through `as const`, `satisfies T` and parentheses; else null. */
  private objectLiteralOf(value: SyntaxNode | null): SyntaxNode | null {
    let node = value;
    while (node && OBJECT_LITERAL_WRAPPER_TYPES.has(node.type)) {
      node = node.namedChildren.find((child) => child !== null && child.type !== 'comment') ?? null;
    }
    return node && (node.type === 'object' || node.type === 'object_expression') ? node : null;
  }

  /**
   * Every offset in the source where a comment could begin: each `//` and
   * `/*`, in order. Read once for the file, in one pass, the first time a
   * literal asks.
   *
   * A stretch of source with none of these holds no comment, so a literal of
   * plain values is told from one somebody documented by a search of this
   * list, without visiting a member. More than the comments (`'a//b'` in a
   * string is one), never fewer: a comment node begins with one of the two.
   * The `//` of `https://` is left out, as no comment that documents a member
   * follows a `:` directly (one there is inside the member, between its key
   * and its value), and a table of URLs is the commonest literal with a `//`.
   */
  private commentMarks(): Int32Array {
    if (this.commentMarkOffsets) return this.commentMarkOffsets;
    const source = this.source;
    const marks: number[] = [];
    for (let at = source.indexOf('/'); at !== -1; at = source.indexOf('/', at + 1)) {
      const next = source.charCodeAt(at + 1);
      if (next === 42 /* * */) {
        marks.push(at);
        at++;
      } else if (next === 47 /* / */) {
        if (at === 0 || source.charCodeAt(at - 1) !== 58 /* : */) marks.push(at);
        at++;
      }
    }
    this.commentMarkOffsets = Int32Array.from(marks);
    return this.commentMarkOffsets;
  }

  /** Whether a comment could begin in `[start, end)` of the source. */
  private mayHoldComment(start: number, end: number): boolean {
    const marks = this.commentMarks();
    let low = 0;
    let high = marks.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (marks[mid]! < start) low = mid + 1;
      else high = mid;
    }
    return low < marks.length && marks[low]! < end;
  }

  /**
   * The data members of the literal a module-scope owner is initialized with
   * (#3408; see OBJECT_DATA_MEMBER_MAX_DEPTH for which). A documented member
   * gets a `field` node. All of them are listed on the owner by name
   * (`objectMembers`, see ObjectMemberNames), so one without a node is found
   * without costing one, and any of them by a word of its name. Nodes and
   * names only: the calls and references written in a member's value are
   * extracted where they always were.
   *
   * A literal the owner's signature shows whole lists nothing, and one no
   * comment is written in gets no nodes. With neither, which is most literals,
   * no member is visited.
   *
   * The owner is the declaration the value initializes, or the file for a
   * value no declaration holds (extractModuleValueMembers).
   */
  private extractObjectDataMembers(value: SyntaxNode | null, owner: Node, shown = INIT_SIGNATURE_CHARS): void {
    if (!value || !this.ownsObjectLiterals()) return;
    const literals = this.memberLiteralsOf(value);
    if (literals.length === 0) return;
    // `shown` is how much of the value the owner's signature shows: a hundred
    // characters for a declaration, none for the file.
    const listed = value.endIndex - value.startIndex > shown;
    const ofFile = owner.kind === 'file';
    const newList = (): ObjectMemberList => ({ names: [], lines: [], line: 0, newline: -1, newlineFrom: Infinity });
    // A file keeps one list for everything it holds with no declaration of its own.
    const list = !listed ? null : ofFile ? (this.fileMemberList ??= newList()) : newList();
    const enclosing = this.nodeStack;
    if (!ofFile) this.nodeStack = [...enclosing, owner.id];
    for (const literal of literals) {
      if (!list && !this.mayHoldComment(literal.startIndex, literal.endIndex)) continue;
      this.walkObjectDataMembers(literal, 1, [], list);
    }
    this.nodeStack = enclosing;
    if (list && !ofFile && list.names.length > 0) {
      owner.objectMembers = { names: list.names.join(' '), lines: list.lines.join(' ') };
    }
  }

  /**
   * The object literals whose members a value gives its owner: the value
   * itself, through `as const`, `satisfies` and parentheses, or the literals
   * handed directly to the call or the `new` it is (`defineConfig({…})`,
   * `defineStore('cart', {…})`, `new Vuex.Store({…})`). A configuration is
   * as often written the second way as the first.
   */
  private memberLiteralsOf(value: SyntaxNode): SyntaxNode[] {
    let node: SyntaxNode | null = value;
    while (node && OBJECT_LITERAL_WRAPPER_TYPES.has(node.type)) {
      node = node.namedChildren.find((child) => child !== null && child.type !== 'comment') ?? null;
    }
    if (!node) return [];
    if (node.type === 'object' || node.type === 'object_expression') return [node];
    if (node.type !== 'call_expression' && node.type !== 'new_expression') return [];
    const literals: SyntaxNode[] = [];
    for (const argument of getChildByField(node, 'arguments')?.namedChildren ?? []) {
      const literal = argument ? this.objectLiteralOf(argument) : null;
      if (literal) literals.push(literal);
    }
    return literals;
  }

  /**
   * The members of what a module exports or assigns with no declaration to
   * hold them: `export default {…}`, `export default defineConfig({…})`,
   * `module.exports = {…}`, `window.APP_CONFIG = {…}`. They are listed on the
   * file, and a documented one is a `field` node at file scope. Not in a
   * single-file component, whose default export is the component: every one
   * of them has a `name`, a `props` and a `data`.
   */
  private extractModuleValueMembers(value: SyntaxNode | null): void {
    if (!value || SFC_SCRIPT_HOST_FILE.test(this.filePath)) return;
    const file = this.nodesById.get(`file:${this.filePath}`);
    if (file) this.extractObjectDataMembers(value, file, 0);
  }

  /** Whether an assignment's target is a name or a path of names (`config`, `module.exports`, `window.App.config`), not `this.x` or `a[k]`. */
  private assignsToNames(left: SyntaxNode | null): boolean {
    if (!left || (left.type !== 'identifier' && left.type !== 'member_expression')) return false;
    const text = getNodeText(left, this.source);
    return /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(text) && !text.startsWith('this.');
  }

  /**
   * `holders` are the members between the owner and `obj` that have no node
   * yet, outermost first: each holds the literal the next is written in. The
   * first documented member found under them gives them their nodes, in that
   * order, and puts them on the stack; a branch with nothing documented in it
   * leaves no node behind.
   *
   * `list` takes the name of every member, in source order, with `{` and `}`
   * around the members of a nested literal and `#` before one that has a
   * node; null when the owner lists none.
   */
  private walkObjectDataMembers(
    obj: SyntaxNode,
    depth: number,
    holders: Array<{ member: SyntaxNode; name: string; made: boolean }>,
    list: ObjectMemberList | null,
  ): void {
    // Whether the named child before this one is a comment: what
    // `previousNamedSibling` would say, kept from the pass itself.
    let underComment = false;
    for (const member of obj.namedChildren) {
      if (!member) continue;
      const commented = underComment;
      const type = member.type;
      underComment = type === 'comment';
      if (type !== 'pair') continue;
      // Neither a comment above it nor room for one inside it: a plain value,
      // or a literal of them. Nothing here can have a node.
      const end = member.endIndex;
      const plain = !commented && !this.mayHoldComment(member.startIndex, end);
      if (plain) {
        if (!list) continue;
        // Most members of a listed literal are a name and a number or a
        // string, and are listed from the source without another question
        // of the parser.
        const name = this.plainLeafMemberName(member.startIndex, end);
        if (name !== null) {
          this.listObjectMember(list, name, member, end);
          continue;
        }
      }
      if (this.ownedMemberFunction(member)) continue;
      const key = getChildByField(member, 'key');
      if (!key || (key.type !== 'property_identifier' && key.type !== 'string')) continue;
      const name = this.objectKeyName(key);
      if (!OBJECT_DATA_MEMBER_NAME.test(name)) continue;
      const value = getChildByField(member, 'value');
      const nested = depth < OBJECT_DATA_MEMBER_MAX_DEPTH ? this.objectLiteralOf(value) : null;
      // The comment above the member. One written after the member before it,
      // on that member's line (`retries: 3, // per request`), is not this one's.
      const docstring = commented ? getPrecedingDocstring(member, this.source, [], true) : undefined;
      let node: Node | null = null;
      if (docstring) {
        for (const holder of holders) {
          if (holder.made) continue;
          const made = this.createNode('field', holder.name, holder.member, {}, false);
          if (made) this.nodeStack.push(made.id);
          holder.made = made !== null;
        }
        // The start of the value, cut from the source where it stands: a member
        // can hold a megabyte of rows, and only what is shown is copied. A cut
        // never splits a surrogate pair (the kernel's slice_utf16).
        const length = nested || !value ? 0 : value.endIndex - value.startIndex;
        let shown = Math.min(length, OBJECT_DATA_MEMBER_VALUE_CHARS);
        if (shown < length && shown > 0) {
          const last = this.source.charCodeAt(value!.startIndex + shown - 1);
          if (last >= 0xd800 && last <= 0xdbff) shown--;
        }
        node = this.createNode('field', name, member, {
          docstring,
          signature: length > 0
            ? `= ${this.source.substring(value!.startIndex, value!.startIndex + shown)}${length > shown ? '...' : ''}`
            : undefined,
        }, false);
      }
      // Listed before what it holds, and marked below if it has a node or
      // is given one by a documented member found under it.
      const at = list ? list.names.length : 0;
      if (list) this.listObjectMember(list, name, member, end);
      const holder = node ? null : { member, name, made: false };
      if (nested && (list || this.mayHoldComment(nested.startIndex, nested.endIndex))) {
        const inner = list ? list.names.push('{') : 0;
        if (node) {
          this.nodeStack.push(node.id);
          this.walkObjectDataMembers(nested, depth + 1, [], list);
          this.nodeStack.pop();
        } else {
          holders.push(holder!);
          this.walkObjectDataMembers(nested, depth + 1, holders, list);
          holders.pop();
          if (holder!.made) this.nodeStack.pop();
        }
        if (list) {
          if (list.names.length === inner) list.names.pop();
          else list.names.push('}');
        }
      }
      if (list && (node || holder?.made)) list.names[at] = `#${list.names[at]}`;
    }
  }

  /**
   * The name of the member written in `[start, end)` of the source, when its
   * text alone says it is a data member that holds no literal: a key that
   * reads as a name, a colon, and a value that begins as no function and no
   * object literal can (a digit, a quote, `[`, a sign, `true`, `false`,
   * `null`). Null for every other member, which the tree is asked about. The
   * member has no comment above it or in it.
   *
   * What this says of a member is what walkObjectDataMembers finds by asking:
   * a function begins with a name, `(` or `<`, an object literal with `{` or
   * `(`, and both are left to it.
   */
  private plainLeafMemberName(start: number, end: number): string | null {
    const source = this.source;
    let at = start;
    const first = source.charCodeAt(at);
    let name: string;
    if (first === 39 /* ' */ || first === 34 /* " */) {
      const close = source.indexOf(first === 39 ? "'" : '"', at + 1);
      if (close === -1 || close >= end) return null;
      name = source.substring(at + 1, close);
      at = close + 1;
    } else {
      let to = at;
      for (let c = first; (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36; c = source.charCodeAt(to)) to++;
      if (to === at) return null;
      name = source.substring(at, to);
      at = to;
    }
    if (!OBJECT_DATA_MEMBER_NAME.test(name)) return null;
    while (at < end && isPlainSpace(source.charCodeAt(at))) at++;
    if (source.charCodeAt(at) !== 58 /* : */) return null;
    at++;
    while (at < end && isPlainSpace(source.charCodeAt(at))) at++;
    if (at >= end) return null;
    const c = source.charCodeAt(at);
    if ((c >= 48 && c <= 57) || c === 39 || c === 34 || c === 96 /* ` */ || c === 91 /* [ */ || c === 45 /* - */ || c === 43 /* + */) {
      return name;
    }
    for (const word of PLAIN_LEAF_WORDS) {
      if (source.startsWith(word, at)) {
        const after = source.charCodeAt(at + word.length);
        // The whole word: `nullable` and `true$` are names, and a name can begin a function.
        if (at + word.length >= end || !((after >= 97 && after <= 122) || (after >= 65 && after <= 90) || (after >= 48 && after <= 57) || after === 95 || after === 36 || after === 92 || after >= 128)) return name;
      }
    }
    return null;
  }

  /** Add `member`, which ends at `end`, to its owner's list: its name as the index reads it, and where it is. */
  private listObjectMember(list: ObjectMemberList, name: string, member: SyntaxNode, end: number): void {
    list.names.push(indexedMemberName(name));
    const line = member.startPosition.row + 1;
    // The lines the member runs past its first, counted in the source: nearly
    // every member has none. The next line break is looked for once it is
    // passed and not for each member: a literal written on one line has none
    // to find, and looking from each of its members reads to the end of the
    // file every time.
    // What is kept answers for a member that starts between where it was
    // looked for and where it was found: the next member, and not one inside
    // a member already counted, which starts before.
    const start = member.startIndex;
    if (start < list.newlineFrom || (list.newline !== -1 && list.newline < start)) {
      list.newline = this.source.indexOf('\n', start);
      list.newlineFrom = start;
    }
    let more = 0;
    while (list.newline !== -1 && list.newline < end) {
      more++;
      list.newlineFrom = list.newline + 1;
      list.newline = this.source.indexOf('\n', list.newlineFrom);
    }
    const delta = (line - list.line).toString(36);
    list.lines.push(more > 0 ? `${delta}+${more.toString(36)}` : delta);
    list.line = line;
  }

  /** `value` when it is an object literal that owns at least one function member, else null. */
  private ownedObjectValue(value: SyntaxNode | null): SyntaxNode | null {
    if (!value || (value.type !== 'object' && value.type !== 'object_expression') || !this.ownsObjectLiterals()) return null;
    for (const member of namedChildrenOf(value)) {
      if (member && this.ownedMemberFunction(member)) return value;
    }
    return null;
  }

  /**
   * Extract an owned literal's members: each function member becomes a node
   * of its own, qualified under the owner (at file scope for one on the global
   * object, `global`). Every other member — a value, a computed key, a spread —
   * runs where the literal is written, so it is walked there: under the owner
   * for a module-scope declaration (`valuesUnderOwner`, its initializer's calls
   * are the constant's, #693), under the enclosing function for a local or an
   * assignment, as they were before members had nodes. The literal's shorthand
   * members (`{ load }`) go to the function-as-value capture the same way. The
   * members of the module's export object (`exported`) are exported.
   */
  private extractOwnedObjectMembers(obj: SyntaxNode, ownerId: string, valuesUnderOwner: boolean, global: boolean, exported = false): void {
    const enclosing = this.nodeStack;
    const ownerStack = [...(global ? enclosing.slice(0, 1) : enclosing), ownerId];
    const valueStack = valuesUnderOwner ? ownerStack : enclosing;
    this.nodeStack = valueStack;
    this.maybeCaptureFnRefs(obj, obj.type);
    for (const member of obj.namedChildren) {
      if (!member) continue;
      const owned = this.ownedMemberFunction(member);
      this.nodeStack = owned ? ownerStack : valueStack;
      if (owned) {
        this.exportedMemberFn = exported ? owned.fn.id : null;
        this.extractFunction(owned.fn, owned.name);
        this.exportedMemberFn = null;
      } else {
        this.visitFunctionBody(member, '');
      }
    }
    this.nodeStack = enclosing;
  }

  /**
   * `const api = { load() {…} }` written in a function body or an IIFE: the
   * owner gets the node a module-scope declaration would, and its members are
   * extracted under it (#2300). Returns false when the declarator holds no
   * owned literal, leaving it to the walker.
   */
  private extractLocalObjectOwner(declarator: SyntaxNode): boolean {
    const nameNode = getChildByField(declarator, 'name');
    if (nameNode?.type !== 'identifier') return false;
    const obj = this.ownedObjectValue(getChildByField(declarator, 'value'));
    if (!obj) return false;
    const declaration = declarator.parent;
    const isConst = declaration ? (this.extractor?.isConst?.(declaration) ?? false) : false;
    const initSignature = initSignatureOf(getNodeText(obj, this.source));
    // A local: never the target of another scope's value read.
    const owner = this.createNode(isConst ? 'constant' : 'variable', getNodeText(nameNode, this.source), declarator, {
      docstring: this.docstringFor(declarator),
      signature: initSignature,
      isExported: false,
    }, false);
    if (!owner) return false;
    this.extractVariableTypeAnnotation(declarator, owner.id);
    this.extractObjectDataMembers(obj, owner);
    this.extractOwnedObjectMembers(obj, owner.id, false, false);
    return true;
  }

  /**
   * `window.App = {…}` / `App.utils = {…}` / `dw_page = {…}`: an object
   * literal assigned to a name owns its function members like a declared one
   * (#2300). Assigned to a plain identifier — an implicit global, or a binding
   * declared elsewhere — it is qualified like a declaration. Hung on a path,
   * the owner is named by the path's last link and qualified by the path as
   * written — `window.App`, `App.utils` — so its members read
   * `window.App::init`: a property is reached through its object, not through
   * the function that happened to assign it (Lua's `M.helpers::a` reads the
   * same way). A path on the global object is global wherever it is written,
   * so it is also contained by the file. The module's own export object,
   * `module.exports = {…}`, owns its members the same way (`module.exports::m`,
   * #2966); other CommonJS export targets and prototypes are not namespaces
   * and are left alone. Returns false (nothing extracted) for any other
   * assignment.
   */
  private extractAssignedObjectOwner(node: SyntaxNode, moduleLevel: boolean): boolean {
    const right = getChildByField(node, 'right');
    const obj = this.ownedObjectValue(right);
    const path = obj ? this.objectOwnerPath(getChildByField(node, 'left')) : null;
    // A plain name assigned at module level is a global (`dw_page = {…}`); in
    // a function it is a local being reassigned (`e = {…}` in a bundle's IIFE).
    if (!obj || !path || (path.length === 1 && !moduleLevel)) {
      // An object that owns no function gets no node here. Assigned to a name
      // at module level it is a module's settings all the same
      // (`module.exports = {…}`): its members are the file's (#3408).
      if (moduleLevel && this.assignsToNames(getChildByField(node, 'left'))) this.extractModuleValueMembers(right);
      return false;
    }
    const qualifiedName = path.length > 1 ? path.join('.') : undefined;
    const global = path.length > 1 && HOST_GLOBAL_ROOTS.has(path[0]!);
    const saved = this.nodeStack;
    if (global) this.nodeStack = saved.slice(0, 1);
    const initSignature = initSignatureOf(getNodeText(obj, this.source));
    const statement = node.parent?.type === 'expression_statement' ? node.parent : node;
    // `App.utils` is read as `App.utils`, never as a bare `utils`: only a name
    // the code reads by that name is a value-read target.
    const owner = this.createNode('variable', path[path.length - 1]!, node, {
      docstring: this.docstringFor(statement),
      signature: initSignature,
      isExported: false,
      ...(qualifiedName !== undefined ? { qualifiedName } : {}),
    }, path.length === 1 || global);
    this.nodeStack = saved;
    if (!owner) return false;
    if (qualifiedName !== undefined) this.objectPathOwners.set(owner.id, qualifiedName);
    this.extractObjectDataMembers(obj, owner);
    this.extractOwnedObjectMembers(obj, owner.id, false, global, qualifiedName === 'module.exports');
    return true;
  }

  /**
   * `export default { … }` (TS/JS), read one of two ways; true when the
   * statement's subtree is handled here:
   * - A Vuex MODULE in a store file (the ≥2-signal heuristic), `export default
   *   { namespaced, actions: {…}, mutations: {…} }`: the methods of its
   *   actions/mutations/getters collections are extracted as nodes
   *   (extractStoreCollectionMethods). A store file's default object with
   *   neither a collection nor a function member is skipped, as before.
   * - Any other object with function members owns them as a named literal
   *   does (#2300, #3393): a Vuex module split into files (`actions.js` is
   *   `export default { fetchUser() {…} }`), an API module. It has no name of
   *   its own, so its owner is named for the export, `default`, as
   *   `module.exports = {…}` is named for its own (#2966): the members read
   *   `default::fetchUser`. The owner is the statement, a constant (the export
   *   binding is never reassigned) and the module's default export; its
   *   members are exported with it, and the rest of the literal is walked
   *   under it, as a module-scope declaration's is (#693). A single-file
   *   component's script is not read so: what it default-exports is the
   *   component, whose options the Vue extractor names (vue-options-api).
   * Mirrored in the kernel (tsjs/extractors.rs extract_default_export_object).
   */
  private extractDefaultExportObject(statement: SyntaxNode): boolean {
    const value = getChildByField(statement, 'value');
    if (value?.type !== 'object' && value?.type !== 'object_expression') {
      // `export default defineConfig({…})`, `export default {…} satisfies Config`:
      // no node of its own, and its members are the file's (#3408).
      this.extractModuleValueMembers(value);
      return false;
    }
    if (this.looksLikeVueStoreFile() && this.extractStoreCollectionMethods(value)) return true;
    const obj = SFC_SCRIPT_HOST_FILE.test(this.filePath) ? null : this.ownedObjectValue(value);
    if (!obj) {
      // An object of values, as a file of settings or of messages exports.
      this.extractModuleValueMembers(value);
      return this.looksLikeVueStoreFile();
    }
    const initSignature = initSignatureOf(getNodeText(obj, this.source));
    const owner = this.createNode('constant', 'default', statement, {
      docstring: this.docstringFor(statement),
      signature: initSignature,
      isExported: true,
    });
    if (!owner) return this.looksLikeVueStoreFile();
    this.extractObjectDataMembers(obj, owner);
    this.extractOwnedObjectMembers(obj, owner.id, true, false);
    return true;
  }

  /**
   * The links of an assignment target written as plain names — `dw_page` →
   * `['dw_page']`, `window.App` → `['window', 'App']`, `App.utils.dom` →
   * `['App', 'utils', 'dom']`, `module.exports` (the module's export object,
   * #2966) — or null for anything else: `this.x`, a computed `a[k]`, a call,
   * another CommonJS export target (`exports.x`, `module.exports.x`), or a
   * prototype.
   */
  private objectOwnerPath(left: SyntaxNode | null): string[] | null {
    const path: string[] = [];
    let cur = left;
    while (cur?.type === 'member_expression') {
      const property = getChildByField(cur, 'property');
      if (property?.type !== 'property_identifier') return null;
      path.unshift(getNodeText(property, this.source));
      cur = getChildByField(cur, 'object');
    }
    if (cur?.type !== 'identifier') return null;
    const root = getNodeText(cur, this.source);
    const exportObject = root === 'module' && path.length === 1 && path[0] === 'exports';
    if (!exportObject && (root === 'module' || root === 'exports' || path.includes('prototype'))) return null;
    path.unshift(root);
    return path;
  }

  /**
   * Extract function-valued properties of an object literal as named function
   * nodes (named by their property key). Shared by the two object-of-functions
   * shapes in extractVariable: the object as a direct const value, and the
   * object returned by a store-initializer call. Handles both `key: () => {}` /
   * `key: function() {}` pairs and method shorthand `key() {}`.
   */
  private extractObjectLiteralFunctions(obj: SyntaxNode): void {
    for (const member of obj.namedChildren) {
      if (!member) continue;
      if (member.type === 'pair') {
        const key = getChildByField(member, 'key');
        const value = getChildByField(member, 'value');
        if (key && value && (value.type === 'arrow_function' || value.type === 'function_expression')) {
          this.extractFunction(value, this.objectKeyName(key));
        } else if (value?.type === 'call_expression') {
          // `key: Effect.fn("…")(function* () {…})` — see curriedWrapperBoundName.
          const fn = getChildByField(value, 'arguments')?.namedChild(0);
          const bound = fn ? this.curriedWrapperBoundName(fn) : null;
          if (fn && bound) this.extractFunction(fn, bound);
        }
      } else if (member.type === 'method_definition') {
        // Method shorthand: `{ fetchUser() {...} }`. extractMethod deliberately
        // skips object-literal methods, so route through extractFunction with an
        // explicit name (method_definition exposes a `body` field, so resolveBody
        // falls through to it and the node spans the full method).
        const key = getChildByField(member, 'name');
        if (key) this.extractFunction(member, this.objectKeyName(key));
      }
    }
  }

  /**
   * A top-level binding exported by a LATER statement rather than at its
   * declaration: `export default NAME`, `export { NAME }`, `export { NAME as
   * default }`. The declaration's own `isExported` (an `export_statement`
   * ancestor) cannot see these, so a store written as `const useStore =
   * create(…)` + `export default useStore` read as unexported and its actions
   * were never extracted. JS-family callers only.
   *
   * The file is read for them once: every name an `export default NAME` or an
   * `export { … }` names. Read again for each name, with a pattern compiled
   * for it, a file of twenty thousand unexported constants took a second for
   * every megabyte, and four times that for each doubling.
   */
  private isExportedLater(name: string): boolean {
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) return false;
    if (!this.laterExports) {
      const names = new Set<string>();
      // One statement, tried where a line opens with `export`. Inside
      // `{ … }` a name is bounded by a character that can't continue an
      // identifier, not by `\b`, which takes a `$` for a separator: it can't
      // bound `items$` and finds `items` inside it. Spelled in ASCII, as the
      // kernel spells it, since the kernel's `\w` is Unicode.
      const statement = /[ \t]*export\s+(?:default\s+([A-Za-z_$][0-9A-Za-z_$]*)\s*;?[ \t]*$|\{([^}]*)\})/my;
      for (const line of this.source.matchAll(/^[ \t]*export(?=\s)/gm)) {
        statement.lastIndex = line.index!;
        const found = statement.exec(this.source);
        if (!found) continue;
        if (found[1] !== undefined) names.add(found[1]);
        else for (const word of found[2]!.match(/[0-9A-Za-z_$]+/g) ?? []) names.add(word);
      }
      this.laterExports = names;
    }
    return this.laterExports.has(name);
  }

  /** Property-key text with surrounding quotes stripped (`'foo'` → `foo`). */
  private objectKeyName(key: SyntaxNode): string {
    return getNodeText(key, this.source).replace(/^['"`]|['"`]$/g, '');
  }

  /**
   * Given a `call_expression` initializer (`create((set, get) => ({...}))`),
   * find the object literal RETURNED by a function argument — descending through
   * nested call_expression arguments so middleware wrappers are unwrapped
   * (`create(persist((set, get) => ({...}), {...}))`, devtools, immer,
   * subscribeWithSelector). Returns null when no such object is found — the
   * common case for ordinary call initializers — so this stays cheap and silent
   * rather than guessing. Keyed purely on AST shape; no library names.
   */
  private findInitializerReturnedObject(callNode: SyntaxNode, depth = 0): SyntaxNode | null {
    if (depth > 4) return null;
    const args = getChildByField(callNode, 'arguments');
    if (!args) return null;
    for (const arg of namedChildrenOf(args)) {
      if (!arg) continue;
      if (arg.type === 'arrow_function' || arg.type === 'function_expression') {
        const obj = this.functionReturnedObject(arg);
        if (obj) return obj;
      } else if (arg.type === 'call_expression') {
        const obj = this.findInitializerReturnedObject(arg, depth + 1);
        if (obj) return obj;
      }
    }
    return null;
  }

  /**
   * The object literal a function expression returns — either the `=> ({...})`
   * arrow form (a parenthesized_expression wrapping an object) or a
   * `=> { return {...} }` block. Returns null for any other body shape.
   */
  private functionReturnedObject(fnNode: SyntaxNode): SyntaxNode | null {
    const body = getChildByField(fnNode, 'body');
    if (!body) return null;
    const asObject = (n: SyntaxNode | null): SyntaxNode | null => {
      if (!n) return null;
      if (n.type === 'object' || n.type === 'object_expression') return n;
      if (n.type === 'parenthesized_expression') {
        for (let i = 0; i < n.namedChildCount; i++) {
          const inner = asObject(n.namedChild(i));
          if (inner) return inner;
        }
      }
      return null;
    };
    // `(set, get) => ({...})` — body is the (parenthesized) object directly.
    const direct = asObject(body);
    if (direct) return direct;
    // `(set, get) => { return {...} }` — scan top-level return statements.
    if (body.type === 'statement_block') {
      for (const stmt of namedChildrenOf(body)) {
        if (stmt?.type !== 'return_statement') continue;
        for (let j = 0; j < stmt.namedChildCount; j++) {
          const obj = asObject(stmt.namedChild(j));
          if (obj) return obj;
        }
      }
    }
    return null;
  }

  /**
   * RTK Query: from a `createApi({ ..., endpoints: build => ({...}) })` or a
   * `baseApi.injectEndpoints({ endpoints: build => ({...}) })` call initializer,
   * return the object literal of endpoint definitions (the object the `endpoints`
   * arrow returns). Returns null for any other call — the common case — so this
   * stays cheap and silent. Keyed on the RTK entry-point names (`createApi` /
   * `injectEndpoints`) like the framework extractors key on their library APIs.
   */
  private findRtkEndpointsObject(callNode: SyntaxNode): SyntaxNode | null {
    const callee = getChildByField(callNode, 'function');
    if (!callee) return null;
    const calleeName =
      callee.type === 'identifier'
        ? getNodeText(callee, this.source)
        : callee.type === 'member_expression'
          ? getNodeText(getChildByField(callee, 'property') ?? callee, this.source)
          : '';
    if (calleeName !== 'createApi' && calleeName !== 'injectEndpoints') return null;
    const args = getChildByField(callNode, 'arguments');
    if (!args) return null;
    for (const arg of namedChildrenOf(args)) {
      if (arg?.type !== 'object' && arg?.type !== 'object_expression') continue;
      for (const member of namedChildrenOf(arg)) {
        // Two equally-common spellings: `endpoints: build => ({...})` (pair with an
        // arrow value) and `endpoints(build) { return {...} }` (method shorthand).
        if (member?.type === 'pair') {
          const key = getChildByField(member, 'key');
          if (!key || getNodeText(key, this.source) !== 'endpoints') continue;
          const value = getChildByField(member, 'value');
          if (value && (value.type === 'arrow_function' || value.type === 'function_expression')) {
            return this.functionReturnedObject(value);
          }
        } else if (member?.type === 'method_definition') {
          const key = getChildByField(member, 'name');
          if (!key || getNodeText(key, this.source) !== 'endpoints') continue;
          return this.functionReturnedObject(member);
        }
      }
    }
    return null;
  }

  /**
   * Extract each RTK Query endpoint (`getX: build.query({...})` / `build.mutation`)
   * as a function node named by the endpoint key, spanning its primary handler
   * (the `queryFn`/`query` arrow) so the fetch logic's calls attribute to the
   * endpoint. Without this an endpoint exists only as an object-literal property —
   * never a node — so the generated `useXQuery` hook can't be bridged to it.
   */
  private extractRtkEndpoints(obj: SyntaxNode): void {
    for (const member of obj.namedChildren) {
      if (member?.type !== 'pair') continue;
      const key = getChildByField(member, 'key');
      const value = getChildByField(member, 'value');
      if (!key || value?.type !== 'call_expression') continue;
      // The value must be a builder dispatch `<builder>.query|mutation(...)`.
      const callee = getChildByField(value, 'function');
      if (callee?.type !== 'member_expression') continue;
      const method = getNodeText(getChildByField(callee, 'property') ?? callee, this.source);
      if (method !== 'query' && method !== 'mutation' && method !== 'infiniteQuery') continue;
      const handler = this.rtkEndpointHandler(value);
      if (handler) {
        this.extractFunction(handler, this.objectKeyName(key));
      } else {
        // Factory / config-only handler (`queryFn: makeQueryFn(url)`): no function
        // literal to name. Mint a bare endpoint node spanning the builder call so
        // the generated hook still bridges to it, and walk the call so its handler
        // factory (and any inline transform) is captured as an outgoing edge.
        const epNode = this.createNode('function', this.objectKeyName(key), value, {
          signature: sliceUnits(getNodeText(value, this.source), 80),
        });
        if (epNode) {
          this.nodeStack.push(epNode.id);
          this.visitFunctionBody(value, epNode.id);
          this.nodeStack.pop();
        }
      }
    }
  }

  /**
   * The primary handler arrow of a `build.query({ queryFn|query: (…) => … })`
   * endpoint — prefers `queryFn`, then `query`, else the first function-valued
   * property. Returns null when the endpoint is config-only (no handler arrow).
   */
  private rtkEndpointHandler(callNode: SyntaxNode): SyntaxNode | null {
    const args = getChildByField(callNode, 'arguments');
    if (!args) return null;
    for (const arg of namedChildrenOf(args)) {
      if (arg?.type !== 'object' && arg?.type !== 'object_expression') continue;
      let queryFn: SyntaxNode | null = null;
      let query: SyntaxNode | null = null;
      let firstFn: SyntaxNode | null = null;
      for (const member of arg.namedChildren) {
        // The handler may be `queryFn: () => …` / `query: () => …` (pair) or the
        // method-shorthand `query(arg) { … }` / `queryFn(arg) { … }`.
        let fn: SyntaxNode | null = null;
        let kn = '';
        if (member?.type === 'pair') {
          const v = getChildByField(member, 'value');
          if (v?.type === 'arrow_function' || v?.type === 'function_expression') {
            fn = v;
            const k = getChildByField(member, 'key');
            kn = k ? getNodeText(k, this.source) : '';
          }
        } else if (member?.type === 'method_definition') {
          fn = member;
          const k = getChildByField(member, 'name');
          kn = k ? getNodeText(k, this.source) : '';
        }
        if (!fn) continue;
        if (kn === 'queryFn') queryFn = fn;
        else if (kn === 'query') query = fn;
        if (!firstFn) firstFn = fn;
      }
      if (queryFn) return queryFn;
      if (query) return query;
      if (firstFn) return firstFn;
    }
    return null;
  }

  /**
   * RTK Query generated-hook bindings. `export const { useGetXQuery,
   * useUpdateYMutation } = someApi` destructures the hooks RTK generates per
   * endpoint off a createApi result. They are real exported symbols that
   * components import, but destructured bindings aren't otherwise extracted —
   * mint a function node per binding matching the RTK hook convention so the hook
   * resolves and the synthesizer can bridge it to its endpoint. Gated tight by the
   * caller (object-pattern off a bare identifier) + the name convention here, so
   * ordinary destructures stay unextracted.
   */
  private extractRtkHookBindings(pattern: SyntaxNode, isExported: boolean): void {
    for (const binding of pattern.namedChildren) {
      if (binding?.type !== 'shorthand_property_identifier_pattern') continue;
      const name = getNodeText(binding, this.source);
      if (!RTK_HOOK_NAME_RE.test(name)) continue;
      this.createNode('function', name, binding, {
        isExported,
        signature: '= RTK Query generated hook',
      });
    }
  }

  /** Cheap per-file heuristic: the file carries ≥2 distinct Vue-store signals
   *  (defineStore/createStore/Vuex, or the actions/mutations/getters/namespaced
   *  vocabulary). Gates the non-exported `const actions = {…}` Vuex-module form so
   *  a stray `const actions` in unrelated code is never mistaken for a store. */
  private looksLikeVueStoreFile(): boolean {
    if (this.vueStoreFile !== null) return this.vueStoreFile;
    const seen = new Set<string>();
    VUE_STORE_FILE_SIGNAL.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = VUE_STORE_FILE_SIGNAL.exec(this.source))) {
      seen.add(m[0]);
      if (seen.size >= 2) break;
    }
    this.vueStoreFile = seen.size >= 2;
    return this.vueStoreFile;
  }

  /** True if an object literal has ≥1 inline function member (`key: () => …` /
   *  `method(){}`) — distinguishes an inline action map (zustand/SvelteKit form
   *  actions) from a Pinia SETUP store's all-shorthand `return { foo, bar }`
   *  (whose functions are body-local consts, walked normally instead). */
  private objectHasInlineFunctions(obj: SyntaxNode): boolean {
    for (const member of namedChildrenOf(obj)) {
      if (member?.type === 'method_definition') return true;
      if (member?.type === 'pair') {
        const v = getChildByField(member, 'value');
        if (v?.type === 'arrow_function' || v?.type === 'function_expression') return true;
      }
    }
    return false;
  }

  /** Vue store action/mutation/getter collections defined INLINE in a store call:
   *  `defineStore({ actions: {…}, getters: {…} })` (Pinia options form),
   *  `defineStore('id', { actions: {…} })`, `createStore({ mutations: {…} })`,
   *  `new Vuex.Store({ actions: {…} })`. Returns the object literals under those
   *  keys so their methods become nodes. Gated on the store-factory callee. */
  private findVueStoreCollectionObjects(callNode: SyntaxNode): SyntaxNode[] {
    const callee = getChildByField(callNode, 'function') ?? getChildByField(callNode, 'constructor');
    if (!callee) return [];
    const calleeName =
      callee.type === 'identifier'
        ? getNodeText(callee, this.source)
        : callee.type === 'member_expression'
          ? getNodeText(getChildByField(callee, 'property') ?? callee, this.source)
          : '';
    if (!VUE_STORE_FACTORY_CALLEES.has(calleeName) && calleeName !== 'Store') return [];
    const args = getChildByField(callNode, 'arguments');
    if (!args) return [];
    const objects: SyntaxNode[] = [];
    for (const arg of args.namedChildren) {
      if (arg?.type !== 'object' && arg?.type !== 'object_expression') continue;
      for (const member of arg.namedChildren) {
        if (member?.type !== 'pair') continue;
        const key = getChildByField(member, 'key');
        if (!key || !VUE_STORE_COLLECTION_NAMES.has(getNodeText(key, this.source))) continue;
        const value = getChildByField(member, 'value');
        if (value && (value.type === 'object' || value.type === 'object_expression')) {
          objects.push(value);
        }
      }
    }
    return objects;
  }

  /** Extract the methods of a store-config object's `actions`/`mutations`/`getters`
   *  properties. Used for the canonical Vuex MODULE shape `export default {
   *  namespaced, actions: {…}, mutations: {…} }` — object-literal methods aren't
   *  otherwise extracted, so the actions/mutations would never be nodes. Returns
   *  whether the object has such a collection. */
  private extractStoreCollectionMethods(configObj: SyntaxNode): boolean {
    let found = false;
    for (const member of configObj.namedChildren) {
      if (member?.type !== 'pair') continue;
      const key = getChildByField(member, 'key');
      if (!key || !VUE_STORE_COLLECTION_NAMES.has(getNodeText(key, this.source))) continue;
      const value = getChildByField(member, 'value');
      if (value && (value.type === 'object' || value.type === 'object_expression')) {
        this.extractObjectLiteralFunctions(value);
        found = true;
      }
    }
    return found;
  }

  /** The SETUP function of a Pinia setup store (`defineStore('id', () => {…})`)
   *  — an arrow/function arg with a block body. Returns null for the options form
   *  (`defineStore({…})`) and for any non-defineStore call. The setup body's local
   *  function consts are the store's actions; the generic body walk doesn't reach
   *  them (nested functions are separate scopes), so they're extracted explicitly. */
  private findPiniaSetupFn(callNode: SyntaxNode): SyntaxNode | null {
    const callee = getChildByField(callNode, 'function');
    if (!callee || callee.type !== 'identifier' || getNodeText(callee, this.source) !== 'defineStore') return null;
    const args = getChildByField(callNode, 'arguments');
    if (!args) return null;
    for (const arg of namedChildrenOf(args)) {
      if (arg?.type !== 'arrow_function' && arg?.type !== 'function_expression') continue;
      const body = getChildByField(arg, 'body');
      if (body?.type === 'statement_block') return arg; // block body ⇒ setup form
    }
    return null;
  }

  /** Extract a Pinia setup store's actions: the body-local `const foo = () => …`
   *  / `function foo(){}` declarations, named by the binding. (State refs and other
   *  consts are left to the normal value-extraction; only the functions matter as
   *  the store's callable surface.) */
  private extractPiniaSetupBody(setupFn: SyntaxNode): void {
    const body = getChildByField(setupFn, 'body');
    if (!body || body.type !== 'statement_block') return;
    for (const stmt of body.namedChildren) {
      if (!stmt) continue;
      if (stmt.type === 'function_declaration') {
        this.extractFunction(stmt);
      } else if (this.extractor!.variableTypes.includes(stmt.type)) {
        for (const decl of stmt.namedChildren) {
          if (decl?.type !== 'variable_declarator') continue;
          const v = getChildByField(decl, 'value');
          if (v?.type === 'arrow_function' || v?.type === 'function_expression') {
            this.extractFunction(v); // name resolved from the parent declarator
          }
        }
      }
    }
  }

  /** Each tuple RHS runs once in the enclosing file, even for `(_, _)`.
   * Match fields in order: in `var x: Int, (a,b) = pair()` x has no value.
   * Keep the normal function-as-value scan separate. Mirrored in swift.rs. */
  private extractSwiftTupleCalls(node: SyntaxNode): void {
    const cursor = node.walk();
    try {
      if (!cursor.gotoFirstChild()) return;
      let tuple = false;
      do {
        const field = cursor.currentFieldName;
        if (field === 'name') tuple = isSwiftTuplePattern(cursor.currentNode);
        if (tuple && field === 'value') {
          this.scanSwiftInitializerCalls(cursor.currentNode);
          tuple = false;
        }
      } while (cursor.gotoNextSibling());
    } finally {
      cursor.delete();
    }
  }

  private scanSwiftInitializerCalls(value: SyntaxNode): void {
    const fromNodeId = this.nodeStack[this.nodeStack.length - 1];
    if (!fromNodeId) return;
    // In preorder the first arithmetic node after a call is either in its
    // target or already past it. Only the former can move the call's start.
    const arithmetic: number[] = [];
    const calls: { call: SyntaxNode; target: SyntaxNode; suffix: SyntaxNode | null; next: number }[] = [];
    const pending = [value];
    while (pending.length) {
      const n = pending.pop()!;
      const kind = n.type;
      if (kind === 'lambda_literal' || kind.endsWith('_declaration')) continue;
      if (isSwiftArithmetic(kind)) arithmetic.push(n.startIndex);
      const children = n.namedChildren;
      let emptySuffix: SyntaxNode | undefined;
      if (kind === 'call_expression') {
        const target = children[0];
        const suffix = children.find((child) => child?.type === 'call_suffix');
        if (target && suffix && this.source[suffix.startIndex] !== '[') {
          // Empty parentheses contain neither a call nor a reference specifier.
          if (this.source.startsWith('()', suffix.startIndex) && suffix.endIndex === suffix.startIndex + 2) {
            emptySuffix = suffix;
          }
          calls.push({ call: n, target, suffix: emptySuffix ? null : suffix, next: arithmetic.length });
        }
      }
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child && child !== emptySuffix) pending.push(child);
      }
    }

    // Resolve inner calls first so a receiver chain never needs to be reparsed
    // from source. Emit in the original preorder, including argument calls.
    const resolved = new Map<number, SwiftInitializerCall>();
    const hasOperator = (value: SyntaxNode) => this.swiftCallStart(value, 'group').start !== value;
    for (let i = calls.length - 1; i >= 0; i--) {
      const { call, target, suffix, next } = calls[i]!;
      const result = swiftInitializerName(target, this.source, resolved, hasOperator);
      if (!result) continue;
      const [name, links] = result;
      if (!name) continue;
      // A single argument holds all labels in a reference like build(from:using:).
      const args = suffix?.namedChildren.find((c) => c?.type === 'value_arguments');
      const arg = args?.namedChildren.find((c) => c?.type === 'value_argument');
      const reference = !!arg?.childForFieldName('reference_specifier');
      let operand: SyntaxNode | undefined;
      if (next < arithmetic.length && arithmetic[next]! < target.endIndex) {
        // Follow the same first child as swiftCallStart. A direct call already
        // knows its operand. Do not carry it across parentheses or wrappers.
        const receiver = target.type === 'navigation_expression' ? target.namedChildren[0] : target;
        const inner = receiver && resolved.get(receiver.id);
        if (inner) operand = inner.operand;
        else {
          const { start } = this.swiftCallStart(call, 'position', target);
          if (start !== call) operand = start;
        }
      }
      resolved.set(call.id, { name, links, reference, operand });
    }
    for (const { call } of calls) {
      const result = resolved.get(call.id);
      if (!result || result.reference) continue;
      const position = (result.operand ?? call).startPosition;
      this.unresolvedReferences.push({
        fromNodeId, referenceName: result.name, referenceKind: 'calls',
        line: position.row + 1, column: position.column,
      });
    }
  }

  /**
   * Extract a variable declaration (const, let, var, etc.)
   *
   * Extracts top-level and module-level variable declarations.
   * Captures the variable name and first 100 chars of initializer in signature for searchability.
   *
   * Returns the initializers it walked under the symbol they declare — a
   * constant's or a variable's (#693), a component wrapper's — whose
   * function-as-value candidates that walk already took for the symbol. The
   * caller's scan of the declaration skips them: it would take each again for
   * the file, as a second reference to the same function from the same spot.
   */
  private extractVariable(node: SyntaxNode): Set<number> | undefined {
    if (!this.extractor) return undefined;
    let walked: Set<number> | undefined;

    // Different languages have different variable declaration structures
    // TypeScript/JavaScript: lexical_declaration contains variable_declarator children
    // Python: assignment has left (identifier) and right (value)
    // Go: var_declaration, short_var_declaration, const_declaration

    const isConst = this.extractor.isConst?.(node) ?? false;
    const kind: NodeKind = isConst ? 'constant' : 'variable';
    const docstring = this.docstringFor(node);
    const isExported = this.extractor.isExported?.(node, this.source) ?? false;

    // Extract variable declarators based on language
    if (this.language === 'typescript' || this.language === 'javascript' ||
        this.language === 'tsx' || this.language === 'jsx' || this.language === 'cfscript' ||
        this.language === 'arkts') {
      // Handle lexical_declaration and variable_declaration
      // These contain one or more variable_declarator children
      for (const child of namedChildrenOf(node)) {
        if (child?.type === 'variable_declarator') {
          const nameNode = getChildByField(child, 'name');
          const valueNode = getChildByField(child, 'value');

          if (nameNode) {
            // Skip destructured patterns (e.g., `let { x, y } = $props()` in Svelte)
            // These produce ugly multi-line names like "{ class: className }".
            // EXCEPT `export const { useGetXQuery } = someApi` — the RTK Query
            // generated hooks: real exported symbols destructured off a createApi
            // result. Mint a node per binding matching the hook convention (gated
            // on a bare-identifier RHS so ordinary destructures stay skipped).
            if (nameNode.type === 'object_pattern' || nameNode.type === 'array_pattern') {
              if (nameNode.type === 'object_pattern' && valueNode?.type === 'identifier') {
                this.extractRtkHookBindings(nameNode, isExported);
              }
              // A pattern declares no symbol of its own, but its initializer
              // (and any default value in the pattern) still runs. Walk the
              // declarator the way a function body walks it, with the
              // enclosing scope on the stack: the file for module code, which
              // a `<script setup>` block hands to its component. Without this
              // `const { data } = useFetch()` recorded no call at all (#2340).
              // Mirrored in the kernel (tsjs/extractors.rs extract_variable).
              this.visitFunctionBody(child, '');
              continue;
            }
            const name = getNodeText(nameNode, this.source);
            // Arrow functions / function expressions: extract as function instead of variable
            if (valueNode && (valueNode.type === 'arrow_function' || valueNode.type === 'function_expression' || valueNode.type === 'generator_function')) {
              this.extractFunction(valueNode);
              continue;
            }

            // Capture first 100 chars of initializer for context (stored in signature for searchability)
            const initSignature = initSignatureOf(valueNode ? getNodeText(valueNode, this.source) : undefined);

            // React HOC-wrapped components (`forwardRef`/`memo`/`styled`) — see
            // reactComponentHoc. The initializer is a call / tagged-template (not
            // a bare arrow), so without this the const is a plain `constant`,
            // which the JSX-render synthesizer and component resolution both skip
            // → `<Button/>` usages get no edge and callers/impact return empty
            // (the whole shadcn/ui design-system pattern, #841). PascalCase-gated
            // to the component naming convention so a memoization util
            // (`const cache = memo(fn)`) stays a constant.
            if (valueNode && /^[A-Z]/.test(name)) {
              const hoc = this.reactComponentHoc(valueNode);
              if (hoc) {
                this.extractReactComponentNode(name, child, hoc.inner, {
                  docstring,
                  signature: initSignature,
                  isExported,
                });
                if (!hoc.inner) (walked ??= new Set()).add(valueNode.id);
                continue;
              }
            }

            const varNode = this.createNode(kind, name, child, {
              docstring,
              signature: initSignature,
              isExported,
            });

            // Extract type annotation references (e.g., const x: ITextModel = ...)
            if (varNode) {
              this.extractVariableTypeAnnotation(child, varNode.id);
              // The literal's data members: a node for each documented one,
              // and the names of the rest (#3408).
              this.extractObjectDataMembers(valueNode ?? null, varNode);
            }

            // A named object literal owns its function members, exported or
            // not (#2300): `const api = { load() {…} }` gives `api::load`, and
            // the calls written in a member are the member's. The rest of the
            // literal is walked under the owner. (The same literal inside a
            // function or an IIFE goes through visitFunctionBody.)
            const ownedObject = varNode ? this.ownedObjectValue(valueNode) : null;
            if (varNode && ownedObject) {
              this.extractOwnedObjectMembers(ownedObject, varNode.id, true, false);
              (walked ??= new Set()).add(ownedObject.id);
              continue;
            }

            // Exported const object-of-functions — extract each function-valued
            // property as a function named by its key + walk its body so its
            // calls are captured. Two shapes, both keyed on AST shape (not on any
            // library name):
            //   `export const actions = { default: async () => {} }` — object is
            //     the DIRECT value (SvelteKit form actions / handler maps / route
            //     tables).
            //   `export const useStore = create((set, get) => ({ fetchUser:
            //     async () => {} }))` — object is RETURNED by an initializer call,
            //     possibly through middleware wrappers (persist/devtools/immer).
            //     Covers Zustand/Redux/Pinia/MobX stores generically. Without
            //     this, store actions exist only as object-literal properties —
            //     never nodes — so `node`/`callers` on `fetchUser` return "not
            //     found" and the agent Reads the store to reconstruct the flow.
            // Scoped to EXPORTED consts to exclude inline-object noise
            // (`ctx.set({...})`) the object-method skip deliberately avoids —
            // where "exported" includes the two-statement form `const useStore
            // = create(…)` … `export default useStore` (see isExportedLater),
            // the shape most React Native stores are written in.
            const objectOfFns =
              valueNode && (valueNode.type === 'object' || valueNode.type === 'object_expression')
                ? valueNode
                : valueNode?.type === 'call_expression'
                  ? this.findInitializerReturnedObject(valueNode)
                  : null;
            // Only treat as an inline object-of-functions when the object actually
            // HAS inline functions. A Pinia SETUP store `defineStore('id', () => {
            // const foo = …; return { foo } })` returns an ALL-SHORTHAND object
            // whose functions are body-local consts — it must fall through to a
            // normal body walk (extracting those consts), not be skipped here.
            const hasInlineFns = !!objectOfFns && this.objectHasInlineFunctions(objectOfFns);
            const extractObjectMethods =
              (isExported || this.isExportedLater(name)) && !!objectOfFns && hasInlineFns;

            // RTK Query: `createApi`/`injectEndpoints` define endpoints as
            // object-literal properties whose values are `build.query/mutation(...)`
            // calls — nested under an `endpoints` arrow, so neither the
            // object-of-functions path above nor the normal walk extracts them.
            // Extract each endpoint as a function node (named by its key), and skip
            // walking the createApi call body (its handler arrows are extracted
            // individually below, exactly like the store-factory case).
            const rtkEndpoints =
              valueNode?.type === 'call_expression' ? this.findRtkEndpointsObject(valueNode) : null;

            // Pinia SETUP store: `defineStore('id', () => { const foo = …; return {…} })`.
            // Its actions are body-local consts the generic walk can't reach.
            const piniaSetup =
              valueNode?.type === 'call_expression' ? this.findPiniaSetupFn(valueNode) : null;

            // Vue store collections — make `actions`/`mutations`/`getters` findable
            // function nodes (the foundation under any later dispatch-bridge synth).
            // Two positions: INLINE in a store call (`defineStore({ actions: {…} })`
            // / `createStore` / `new Vuex.Store`), and the non-exported Vuex-MODULE
            // form (`const actions = {…}` at a store file's top level, wired via a
            // `export default { actions }`). The Pinia SETUP form is handled by the
            // body walk above (its actions are local consts).
            const storeCollections: SyntaxNode[] = [];
            if (valueNode?.type === 'call_expression' || valueNode?.type === 'new_expression') {
              storeCollections.push(...this.findVueStoreCollectionObjects(valueNode));
            }
            if (objectOfFns && !extractObjectMethods &&
                VUE_STORE_COLLECTION_NAMES.has(name) && this.looksLikeVueStoreFile()) {
              storeCollections.push(objectOfFns);
            }

            // Visit the initializer body for calls, ATTRIBUTED to the declared
            // symbol (#693) — EXCEPT the shapes whose members are extracted
            // one-by-one below (the store-factory / createApi / store-collection
            // objects), where walking the whole initializer would re-visit each
            // member arrow and double-count its calls.
            //
            // Two things were wrong here before. The walk ran with only the FILE
            // on the stack, so `const cfg = load()` recorded the FILE as load's
            // caller — the exact leak Go's #693 fixed. And an object literal was
            // skipped outright, so `const obj = { handler: () => target() }`
            // contributed nothing at all unless the const was exported (only then
            // does extractObjectLiteralFunctions mint the members).
            const membersExtractedSeparately =
              extractObjectMethods || !!rtkEndpoints || !!piniaSetup || storeCollections.length > 0;
            if (valueNode && !membersExtractedSeparately) {
              if (varNode) this.nodeStack.push(varNode.id);
              this.visitFunctionBody(valueNode, '');
              if (varNode) this.nodeStack.pop();
              if (varNode) (walked ??= new Set()).add(valueNode.id);
            }

            if (extractObjectMethods && objectOfFns) {
              this.extractObjectLiteralFunctions(objectOfFns);
            }
            if (rtkEndpoints) {
              this.extractRtkEndpoints(rtkEndpoints);
            }
            if (piniaSetup) {
              this.extractPiniaSetupBody(piniaSetup);
            }
            for (const coll of storeCollections) {
              this.extractObjectLiteralFunctions(coll);
            }
          }
        }
      }
    } else if (this.language === 'python' || this.language === 'ruby') {
      // Python/Ruby assignment: left = right
      const left = getChildByField(node, 'left') || node.namedChild(0);
      const right = getChildByField(node, 'right') || node.namedChild(1);

      // Ruby constant assignments (`MAX = 3`) have a `constant`-typed LHS, not
      // `identifier`; without this they were never extracted as symbols at all.
      let assigned: Node | null = null;
      if (left && (left.type === 'identifier' || left.type === 'constant')) {
        const name = getNodeText(left, this.source);
        // Skip if name starts with lowercase and looks like a function call result
        // Python constants are usually UPPER_CASE
        const initSignature = initSignatureOf(right ? getNodeText(right, this.source) : undefined);

        assigned = this.createNode(kind, name, node, {
          docstring,
          signature: initSignature,
        });
      }
      // Walk the initializer ATTRIBUTED to the assigned name (#693). A
      // module-level `app = FastAPI()` / `ENGINE = create_engine(url)` /
      // `handler = lambda: run()` dropped every call on the right-hand side, so
      // whatever the module builds at import time linked to nothing. A tuple
      // target (`a, b = f(), g()`) mints no symbol, so its RHS is walked at the
      // enclosing scope rather than lost. Python only: Ruby shares this branch
      // and gets its own turn.
      if (this.language === 'python' && right) {
        if (assigned) this.nodeStack.push(assigned.id);
        this.visitFunctionBody(right, '');
        if (assigned) this.nodeStack.pop();
        if (assigned) (walked ??= new Set()).add(right.id);
      }
    } else if (this.language === 'go') {
      // Go: var_declaration, short_var_declaration, const_declaration
      // These can have multiple identifiers on the left. A `var ( … )` group
      // wraps its specs in a `var_spec_list`; a `const ( … )` group holds them
      // directly.
      const specs = node.namedChildren
        .flatMap((c) => (c.type === 'var_spec_list' ? c.namedChildren : [c]))
        .filter((c) => c.type === 'var_spec' || c.type === 'const_spec');

      for (const spec of specs) {
        const nameNode = spec.namedChild(0);
        let varNode: Node | null = null;
        if (nameNode && nameNode.type === 'identifier') {
          const name = getNodeText(nameNode, this.source);
          const valueNode = spec.namedChildCount > 1 ? spec.namedChild(spec.namedChildCount - 1) : null;
          const initSignature = initSignatureOf(valueNode ? getNodeText(valueNode, this.source) : undefined);

          // A member of a `const ( … )` or `var ( … )` group has its own doc
          // comment beside it in the parentheses; one without keeps the group's.
          // Exported by its own name's case, read from the spec: the
          // declaration around it has no name, so `var Hook = …` and
          // `const Limit = 3` read as unexported and `a.Hook()` from another
          // package linked to nothing.
          varNode = this.createNode(node.type === 'const_declaration' ? 'constant' : 'variable', name, spec, {
            docstring: this.docstringFor(spec) ?? docstring,
            signature: initSignature,
            isExported: this.extractor.isExported?.(spec, this.source),
          });
        }
        // Walk the initializer so composite literals and calls in a
        // package-level `var Query Binding = queryBinding{}` (a registry of
        // implementations) or `var c = pkg.New()` are extracted as
        // instantiates/calls dependencies — the body walker only covers
        // initializers inside functions, not these top-level declarations.
        // Scope the walk to the declared symbol so a call inside an anonymous
        // func_literal initializer — a cobra `RunE: func(){…}` handler, a
        // goroutine or callback closure — attributes to the var instead of
        // leaking to the file node (which reads as "no caller"), issue #693.
        const valueField = getChildByField(spec, 'value');
        if (valueField) {
          if (varNode) this.nodeStack.push(varNode.id);
          this.visitFunctionBody(valueField, varNode?.id ?? '');
          if (varNode) this.nodeStack.pop();
          if (varNode) (walked ??= new Set()).add(valueField.id);
        }
      }

      // Handle short_var_declaration (:=)
      if (node.type === 'short_var_declaration') {
        const left = getChildByField(node, 'left');
        const right = getChildByField(node, 'right');

        if (left) {
          // Can be expression_list with multiple identifiers
          const identifiers = left.type === 'expression_list'
            ? left.namedChildren.filter(c => c.type === 'identifier')
            : [left];

          for (const id of identifiers) {
            const name = getNodeText(id, this.source);
            const initSignature = initSignatureOf(right ? getNodeText(right, this.source) : undefined);

            this.createNode('variable', name, node, {
              docstring,
              signature: initSignature,
            });
          }
        }
      }
    } else if (this.language === 'lua' || this.language === 'luau') {
      // Lua/Luau: variable_declaration → assignment_statement → variable_list
      //      (name: identifier...) = expression_list. `local x, y = 1, 2`
      //      declares multiple names; only plain identifiers are locals.
      const assign = node.namedChildren.find((c) => c.type === 'assignment_statement') ?? node;
      const varList = assign.namedChildren.find((c) => c.type === 'variable_list');
      const exprList = assign.namedChildren.find((c) => c.type === 'expression_list');
      const values = exprList ? exprList.namedChildren : [];
      const targets = varList ? varList.namedChildren : [];
      targets.forEach((nameNode, i) => {
        const valueNode = values[i];
        const target = this.luaAssignmentTarget(nameNode);
        if (!target) return;

        if (valueNode?.type === 'function_definition') {
          this.extractLuaFunctionValue(valueNode, target.name, target.receiver, docstring);
          return;
        }

        if (valueNode?.type === 'table_constructor') {
          this.extractLuaTableFunctions(valueNode, target.fullName);
        }

        // A dotted assignment updates a table member; it is not a standalone
        // variable node. Function-valued members were handled above.
        if (target.receiver || node.type === 'assignment_statement') return;

        const initSignature = initSignatureOf(valueNode ? getNodeText(valueNode, this.source) : undefined);
        this.createNode(kind, target.name, nameNode, { docstring, signature: initSignature, isExported });
      });
    } else if (this.language === 'c' || this.language === 'objc') {
      // C and Objective-C: a `declaration` node's name nests inside the `declarator` field —
      // `init_declarator` (with value) or bare/pointer/array declarators (no
      // value); a `function_declarator` is a prototype, not a variable. The
      // generic fallback below only finds a *direct* identifier child, which C
      // never has, so file-scope consts/globals went unextracted entirely (and
      // so had no impact-radius edges). Only file-scope declarations are tracked
      // — locals inside a function body are skipped (a `static const` table read
      // by same-file functions is the value the impact graph wants, not every
      // block-local). C allows several declarators per declaration
      // (`int a = 1, b = 2;`), so iterate them.
      if (!hasFunctionAncestor(node)) {
        for (const child of namedChildrenOf(node)) {
          if (!child) continue;
          // Accept only `init_declarator` (has a value) and pointer/array
          // declarators. A *bare* `identifier` declarator is deliberately
          // skipped: an unknown leading macro (`CURL_EXTERN`, `XXH_PUBLIC_API`)
          // makes tree-sitter-c misparse a prototype `MACRO RetType fn(args);`
          // as a declaration whose "variable" is the bare return-type
          // identifier, splitting `fn(args)` off as a bogus expression — minting
          // a spurious type-named global for every macro-prefixed prototype in a
          // header. Those misparses are always bare identifiers; real
          // consts/tables always carry an initializer. The only legit loss is
          // uninitialized scalar globals (`static int g;`). Objective-C keeps
          // them, as it did before it shared this branch: until then it read
          // nothing but bare identifiers, and missed every
          // `NSString *const kKey = @"…";`.
          if (
            child.type !== 'init_declarator' &&
            child.type !== 'pointer_declarator' &&
            child.type !== 'array_declarator' &&
            !(this.language === 'objc' && child.type === 'identifier')
          ) {
            continue;
          }
          const nameNode = cDeclaratorIdentifier(child);
          if (!nameNode) continue;
          const name = getNodeText(nameNode, this.source);
          if (!name) continue;
          const valueNode =
            child.type === 'init_declarator' ? getChildByField(child, 'value') : null;
          const initSignature = initSignatureOf(valueNode ? getNodeText(valueNode, this.source) : undefined);
          this.createNode(kind, name, child, { docstring, signature: initSignature, isExported });
        }
      }
    } else if (this.language === 'swift') {
      // Swift top-level property (`let X = …` / `var Y = …`). The name nests in
      // a `pattern`, which the generic fallback can't read, so top-level Swift
      // constants/globals went unextracted. A top-level `let`→`constant`,
      // `var`→`variable`; a computed property (getter, no value) is skipped.
      const { nameNode, isLet, isComputed } = swiftPropertyInfo(node, this.source);
      if (nameNode && !isComputed) {
        this.createNode(isLet ? 'constant' : 'variable', getNodeText(nameNode, this.source), node, {
          docstring,
          isExported,
        });
      }
      if (!this.inSwiftClosure) this.extractSwiftTupleCalls(node);
    } else {
      // Generic fallback for other languages
      // Try to find identifier children
      const nameField = getChildByField(node, 'name');
      // A Rust impl's associated const is its type's (`Limits::MAX`), as its methods are.
      const owner = this.language === 'rust' ? rustImplItemOwner(node, this.source) : undefined;
      let declared: Node | null = null;
      for (let child of node.namedChildren) {
        if (child?.type === 'init_declarator' && this.cppPreservedVariables) {
          const identifier = getChildByField(child, 'declarator');
          if (identifier && this.cppPreservedVariables.has(identifier.startIndex)) child = identifier;
        }
        if (child?.type === 'identifier' || child?.type === 'variable_declarator') {
          const name = child.type === 'identifier'
            ? getNodeText(child, this.source)
            : extractName(child, this.source, this.extractor);

          if (name && name !== '<anonymous>') {
            const created = this.createNode(kind, name, child, {
              docstring,
              isExported,
              ...(owner !== undefined ? { qualifiedName: `${owner}::${name}` } : {}),
            });
            if (created && nameField && child.startIndex === nameField.startIndex) {
              declared = created;
            }
          }
        }
      }
      // Walk the initializer ATTRIBUTED to the declared symbol (#693). Rust
      // only for now: `const N: usize = compute()` and
      // `static REGISTRY: Lazy<T> = Lazy::new(|| build())` dropped every call
      // inside the initializer, so a handler table or a lazily-built singleton
      // linked to nothing. The other languages sharing this fallback spell
      // their initializer differently and get their own turn.
      if (this.language === 'rust') {
        const valueNode = getChildByField(node, 'value');
        if (valueNode) {
          if (declared) this.nodeStack.push(declared.id);
          this.visitFunctionBody(valueNode, '');
          if (declared) this.nodeStack.pop();
          if (declared) (walked ??= new Set()).add(valueNode.id);
        }
      }
    }
    return walked;
  }

  /** Resolve a Lua assignment target into its callable name and optional table receiver. */
  private luaAssignmentTarget(node: SyntaxNode): { name: string; receiver?: string; fullName: string } | null {
    if (node.type === 'identifier') {
      const name = getNodeText(node, this.source).trim();
      return name ? { name, fullName: name } : null;
    }
    if (
      node.type !== 'dot_index_expression' &&
      node.type !== 'method_index_expression' &&
      node.type !== 'bracket_index_expression'
    ) return null;
    const table = getChildByField(node, 'table');
    const field = getChildByField(node, 'field') ?? getChildByField(node, 'method');
    if (!table || !field) return null;
    const receiver = getNodeText(table, this.source).trim();
    const name = this.luaStaticFieldName(field, node.type === 'bracket_index_expression');
    if (!receiver || !name) return null;
    return { name, receiver, fullName: `${receiver}.${name}` };
  }

  /** A statically-known Lua field name; dynamic bracket keys are not callable identities. */
  private luaStaticFieldName(node: SyntaxNode, bracketed: boolean): string {
    if (node.type === 'identifier') {
      return bracketed ? '' : getNodeText(node, this.source).trim();
    }
    if (node.type === 'string') {
      const content = node.namedChildren.find((child) => child.type === 'string_content');
      return content ? getNodeText(content, this.source).trim() : '';
    }
    return '';
  }

  /** Extract an anonymous Lua function using the name supplied by its assignment target. */
  private extractLuaFunctionValue(
    node: SyntaxNode,
    name: string,
    receiver?: string,
    docstring?: string
  ): void {
    if (!this.extractor) return;
    const signature = this.extractor.getSignature?.(node, this.signatureSource);
    const extra: Partial<Node> = { docstring, signature };
    if (receiver) extra.qualifiedName = this.composeReceiverQualifiedName(receiver, name);
    else extra.isExported = this.extractor.isExported?.(node, this.source);

    const functionNode = this.createNode(receiver ? 'method' : 'function', name, node, extra);
    if (!functionNode) return;
    this.nodeStack.push(functionNode.id);
    const body = getChildByField(node, this.extractor.bodyField);
    if (body) this.visitFunctionBody(body, functionNode.id);
    this.nodeStack.pop();
  }

  /** Extract function-valued keyed fields from a Lua table, including nested tables. */
  private extractLuaTableFunctions(table: SyntaxNode, receiver: string): void {
    for (const field of table.namedChildren) {
      if (field.type !== 'field') continue;
      const nameNode = getChildByField(field, 'name');
      const valueNode = getChildByField(field, 'value');
      if (!nameNode || !valueNode) continue;
      const bracketed = getNodeText(field, this.source).trimStart().startsWith('[');
      const name = this.luaStaticFieldName(nameNode, bracketed);
      if (!name) continue;
      if (valueNode.type === 'function_definition') {
        this.extractLuaFunctionValue(valueNode, name, receiver);
      } else if (valueNode.type === 'table_constructor') {
        this.extractLuaTableFunctions(valueNode, `${receiver}.${name}`);
      }
    }
  }

  /**
   * Extract a type alias (e.g. `export type X = ...` in TypeScript).
   * For languages like Go, resolveTypeAliasKind detects when the type_spec
   * wraps a struct or interface definition and creates the correct node kind.
   * Returns true if children should be skipped (struct/interface handled body visiting).
   */
  private extractTypeAlias(node: SyntaxNode): boolean {
    if (!this.extractor) return false;

    const name = extractName(node, this.source, this.extractor);
    if (name === '<anonymous>') return false;
    const docstring = this.docstringFor(node);
    const isExported = this.extractor.isExported?.(node, this.source);

    // Check if this type alias is actually a struct or interface definition
    // (e.g. Go: `type Foo struct { ... }` is a type_spec wrapping struct_type)
    const resolvedKind = this.extractor.resolveTypeAliasKind?.(node, this.source);

    if (resolvedKind === 'struct' || resolvedKind === 'union') {
      const aggregateNode = this.createNode(resolvedKind, name, node, { docstring, isExported });
      if (!aggregateNode) return true;
      // Visit body children for field extraction
      this.nodeStack.push(aggregateNode.id);
      // Try Go-style 'type' field first, then find the matching inner aggregate child.
      const typeChild = getChildByField(node, 'type')
        || this.findChildByTypes(
          node,
          resolvedKind === 'union' ? (this.extractor.unionTypes ?? []) : this.extractor.structTypes
        );
      if (typeChild) {
        // Extract struct embedding (e.g. Go: `type DB struct { *Head; Queryable }`)
        this.extractInheritance(typeChild, aggregateNode.id);
        this.extractCMemberTypeRefs(typeChild, aggregateNode);
        // A Go struct references the types its fields are declared with, as
        // the struct: Go fields mint no nodes, and impact never climbs from a
        // member to its container (Dart's fields are the same, #2327).
        if (this.language === 'go') {
          for (const type of goStructFieldTypeNames(node, this.source)) {
            this.unresolvedReferences.push({
              fromNodeId: aggregateNode.id,
              referenceName: getNodeText(type, this.source),
              referenceKind: 'references',
              line: type.startPosition.row + 1,
              column: type.startPosition.column,
            });
          }
        }
        const body = getChildByField(typeChild, this.extractor.bodyField) || typeChild;
        for (const child of body.namedChildren) {
          if (child) this.visitNode(child);
        }
      }
      this.nodeStack.pop();
      return true;
    }

    if (resolvedKind === 'enum') {
      const enumNode = this.createNode('enum', name, node, { docstring, isExported });
      if (!enumNode) return true;
      this.nodeStack.push(enumNode.id);
      // Find the inner enum type child (e.g. C: typedef enum { ... } name)
      const innerEnum = this.findChildByTypes(node, this.extractor.enumTypes);
      if (innerEnum) {
        this.extractInheritance(innerEnum, enumNode.id);
        const body = this.extractor.resolveBody?.(innerEnum, this.extractor.bodyField)
          ?? getChildByField(innerEnum, this.extractor.bodyField);
        if (body) {
          const memberTypes = this.extractor.enumMemberTypes;
          for (const child of body.namedChildren) {
            if (!child) continue;
            if (memberTypes?.includes(child.type)) {
              this.extractEnumMembers(child);
            } else {
              this.visitNode(child);
            }
          }
        }
      }
      this.nodeStack.pop();
      return true;
    }

    if (resolvedKind === 'interface') {
      const kind: NodeKind = this.extractor.interfaceKind ?? 'interface';
      const interfaceNode = this.createNode(kind, name, node, { docstring, isExported });
      if (!interfaceNode) return true;
      // Extract interface inheritance from the inner type node
      const typeChild = getChildByField(node, 'type');
      if (typeChild) this.extractInheritance(typeChild, interfaceNode.id);
      // Go: extract the interface's method specs as `method` nodes so implicit
      // interface satisfaction (a struct's method set ⊇ the interface's) and
      // impl-navigation can see the contract. Go has no `implements` keyword, so
      // without the interface's method set there's nothing to match against.
      if (this.language === 'go' && typeChild) {
        this.extractGoInterfaceMethods(typeChild, interfaceNode.id, node);
      }
      return true;
    }

    const owner = this.language === 'rust' ? rustImplItemOwner(node, this.source) : undefined;
    const typeAliasNode = this.createNode('type_alias', name, node, {
      docstring,
      isExported,
      // A Rust alias is private to its module unless `pub` (any form): the
      // resolver keeps a private one to its own module (isRustNameInScope).
      ...(this.language === 'rust' ? { visibility: this.extractor.getVisibility?.(node) } : {}),
      // An impl's associated type is its type's (`ValueHint::Err`), named only
      // through a path, never bare (isRustAssociatedItem).
      ...(owner !== undefined ? { qualifiedName: `${owner}::${name}` } : {}),
    });

    // A C or C++ alias references what it names, so a change to a struct
    // reaches the members declared through `typedef struct redisObject robj;`.
    if (typeAliasNode && (this.language === 'c' || this.language === 'cpp' || this.language === 'objc')) {
      this.pushCTypeRefs(cAliasTypeNames(node, name, this.source), typeAliasNode);
    }

    // Extract type references from the alias value (e.g., `type X = ITextModel | null`)
    if (typeAliasNode && this.TYPE_ANNOTATION_LANGUAGES.has(this.language)) {
      // The value is everything after the `=`, which is typically the last named child
      // In tree-sitter TS: type_alias_declaration has name + value children
      const value = getChildByField(node, 'value');
      if (value) {
        this.extractTypeRefsFromSubtree(value, typeAliasNode.id);
        // `type X = { foo: T; bar(): T }` — make the members first-class
        // property/method nodes under the type alias so `recorder.stop()`
        // can attach the call edge to `RecorderHandle.stop` instead of
        // an unrelated class method picked by path-proximity (#359).
        if (this.language === 'typescript' || this.language === 'tsx' || this.language === 'arkts') {
          this.extractTsTypeAliasMembers(value, typeAliasNode);
          // `type List = [ Service<'name', Req, Resp>, … ]` — surface each
          // entry's string-literal name as a searchable member (issue #634).
          this.extractTsTupleContractNames(value, typeAliasNode);
        }
      } else if (this.language === 'go') {
        // Go's `type Event = mvccpb.Event` names its type in the `type` field,
        // and so does a defined type, `type WatchChan <-chan WatchResponse`.
        for (const type of goAliasTypeNames(node, this.source)) {
          this.unresolvedReferences.push({
            fromNodeId: typeAliasNode.id,
            referenceName: getNodeText(type, this.source),
            referenceKind: 'references',
            line: type.startPosition.row + 1,
            column: type.startPosition.column,
          });
        }
      } else if (this.language === 'dart') {
        // A Dart typedef has no fields either: the type it aliases is the
        // rest of the declaration, `void Function(Report r)` in `typedef
        // ReportCallback = void Function(Report r);`, or a legacy one's
        // return and parameter types (#2327).
        pushDartTypeAliasRefs(node, typeAliasNode.id, (ref) => this.unresolvedReferences.push(ref));
      }
    }
    return false;
  }

  /**
   * Extract the method specs of a Go `interface_type` body as `method` nodes
   * contained by the interface (e.g. `Marshal`, `Unmarshal` of a `Core`
   * interface). tree-sitter-go names these `method_elem` (newer) or
   * `method_spec` (older). Embedded interfaces (`Reader` inside `ReadWriter`)
   * are `type_elem`s, not methods, and are left to inheritance extraction.
   * Each method references the types its signature names, as a function does
   * (`decl` declares the interface): a call through the interface reaches the
   * method, so impact on a type reaches its callers.
   */
  private extractGoInterfaceMethods(interfaceType: SyntaxNode, ifaceId: string, decl: SyntaxNode): void {
    this.nodeStack.push(ifaceId);
    for (const m of interfaceType.namedChildren) {
      if (!m || (m.type !== 'method_elem' && m.type !== 'method_spec')) continue;
      const nameNode = getChildByField(m, 'name') ?? m.namedChild(0);
      if (!nameNode) continue;
      const mname = getNodeText(nameNode, this.source);
      if (mname) {
        const methodNode = this.createNode('method', mname, m, {
          signature: this.extractor?.getSignature?.(m, this.signatureSource),
        });
        if (methodNode) {
          for (const type of goInterfaceMethodTypeNames(m, decl, this.source)) {
            this.unresolvedReferences.push({
              fromNodeId: methodNode.id,
              referenceName: getNodeText(type, this.source),
              referenceKind: 'references',
              line: type.startPosition.row + 1,
              column: type.startPosition.column,
            });
          }
        }
      }
    }
    this.nodeStack.pop();
  }

  /**
   * Surface the members of a TypeScript `type X = { ... }` (or intersection
   * thereof) as `property` / `method` nodes under the type-alias node. Only
   * walks the immediate object_type / intersection operands so anonymous
   * nested object types inside generic arguments (`Promise<{ ok: true }>`)
   * don't produce phantom members.
   */
  private extractTsTypeAliasMembers(value: SyntaxNode, typeAliasNode: Node): void {
    const objectTypes: SyntaxNode[] = [];
    if (value.type === 'object_type') {
      objectTypes.push(value);
    } else if (value.type === 'intersection_type') {
      for (const op of value.namedChildren) {
        if (op && op.type === 'object_type') objectTypes.push(op);
      }
    } else {
      return;
    }

    this.nodeStack.push(typeAliasNode.id);
    for (const objType of objectTypes) {
      for (const child of objType.namedChildren) {
        if (!child) continue;
        if (child.type !== 'property_signature' && child.type !== 'method_signature') continue;

        const nameNode = getChildByField(child, 'name');
        const memberName = nameNode ? getNodeText(nameNode, this.source) : '';
        if (!memberName) continue;

        // `foo: () => T` and `foo(): T` are functionally a method on the
        // type contract. Treat the property_signature with a function-typed
        // annotation as a method too so call sites can resolve to it.
        const memberKind: NodeKind = child.type === 'method_signature'
          ? 'method'
          : this.isTsFunctionTypedProperty(child) ? 'method' : 'property';

        const docstring = this.docstringFor(child);
        const signature = getNodeText(child, this.source);
        this.createNode(memberKind, memberName, child, {
          docstring,
          signature,
          qualifiedName: `${typeAliasNode.name}::${memberName}`,
        });

        // Emit `references` edges from the type alias to types named in the
        // member's signature, matching the interface-member behavior added in
        // #432. We attach refs to the type-alias parent (consistent with
        // interface property_signature treatment).
        this.extractTypeAnnotations(child, typeAliasNode.id);
      }
    }
    this.nodeStack.pop();
  }

  /**
   * Surface the string-literal "names" of a TypeScript service/contract
   * registry written as a tuple of generic instantiations:
   *
   *   type MyServiceList = [
   *     Service<'query_apply_record', Req, Resp>,
   *     Service<'apply_confirm', Req, Resp>,
   *   ];
   *
   * Each `Service<'name', …>` tags an entry with a string-literal name that a
   * dynamic factory (`createService<MyServiceList>()`) turns into a callable
   * property (`api.query_apply_record(…)`). Static extraction otherwise never
   * sees that name — it's a type argument, not a declaration — so
   * `codegraph query query_apply_record` returned nothing (issue #634). We emit
   * each name as a `method` node under the type alias (qualifiedName
   * `MyServiceList::query_apply_record`) so it's searchable and resolvable as a
   * symbol. (A call through the proxy, `api.query_apply_record(…)`, still
   * resolves to the imported `api` binding — the receiver's type isn't known —
   * so this fixes discoverability, not the per-method call edge.)
   *
   * Scope is deliberately narrow to avoid noise: only a string literal that is
   * a DIRECT type argument of a `generic_type` that is itself a DIRECT element
   * of a `tuple_type`. This excludes utility types (`Pick`/`Omit`/`Record` are
   * never written as tuples) and string args nested deeper
   * (`Service<'a', Pick<U, 'id'>>` yields only `a`, never `id`). Names must be
   * valid identifiers, which also rules out route paths / arbitrary strings.
   */
  private extractTsTupleContractNames(value: SyntaxNode, typeAliasNode: Node): void {
    const tuples: SyntaxNode[] = [];
    const collectTuples = (n: SyntaxNode, depth: number): void => {
      if (depth > 6) return; // a type expression is shallow; cap defensively
      if (n.type === 'tuple_type') tuples.push(n);
      for (const c of n.namedChildren) {
        if (c) collectTuples(c, depth + 1);
      }
    };
    collectTuples(value, 0);
    if (tuples.length === 0) return;

    this.nodeStack.push(typeAliasNode.id);
    for (const tuple of tuples) {
      for (const entry of tuple.namedChildren) {
        if (!entry || entry.type !== 'generic_type') continue;
        const typeArgs = getChildByField(entry, 'type_arguments');
        if (!typeArgs) continue;
        for (const arg of typeArgs.namedChildren) {
          if (!arg || arg.type !== 'literal_type') continue;
          // literal_type wraps the actual literal; only a string is a name.
          const strNode = arg.namedChild(0);
          if (!strNode || strNode.type !== 'string') continue;
          const name = getNodeText(strNode, this.source)
            .trim()
            .replace(/^['"`]/, '')
            .replace(/['"`]$/, '');
          if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) continue;
          const signature = sliceUnits(getNodeText(entry, this.source).replace(/\s+/g, ' ').trim(), 120);
          this.createNode('method', name, entry, {
            signature,
            qualifiedName: `${typeAliasNode.name}::${name}`,
          });
        }
      }
    }
    this.nodeStack.pop();
  }

  /**
   * `foo: () => T` → property_signature whose type_annotation contains a
   * `function_type`. Treat that as a method-shaped contract member, since
   * the call site `obj.foo()` has identical semantics to `bar(): T`.
   */
  private isTsFunctionTypedProperty(propertySignature: SyntaxNode): boolean {
    const typeAnno = getChildByField(propertySignature, 'type');
    if (!typeAnno) return false;
    for (const inner of namedChildrenOf(typeAnno)) {
      if (inner && inner.type === 'function_type') return true;
    }
    return false;
  }

  // extractExportedVariables removed — the walker now descends into
  // export_statement children and the inner declaration's dedicated
  // extractor (extractVariable, extractFunction, extractClass, etc.)
  // handles the symbol with isExported=true via parent-walk in the
  // language extractor's isExported predicate.

  /**
   * Extract an import
   *
   * Creates an import node with the full import statement stored in signature for searchability.
   * Also creates unresolved references for resolution purposes.
   */
  private extractImport(node: SyntaxNode): void {
    if (!this.extractor) return;

    const statementSource = this.importSource(node);
    const importText = getNodeText(node, statementSource).trim();

    // Try language-specific hook first
    if (this.extractor.extractImport) {
      const info = this.extractor.extractImport(node, statementSource);
      if (info) {
        this.createNode('import', info.moduleName, node, {
          signature: info.signature,
        });
        // Create unresolved reference unless the hook handled it
        if (!info.handledRefs && info.moduleName && this.nodeStack.length > 0) {
          const parentId = this.nodeStack[this.nodeStack.length - 1];
          if (parentId) {
            this.unresolvedReferences.push({
              fromNodeId: parentId,
              referenceName: info.moduleName,
              referenceKind: 'imports',
              line: node.startPosition.row + 1,
              column: node.startPosition.column,
            });
          }
        }
        // Link each imported binding to its definition so imported-but-not-
        // called/typed symbols still record a cross-file dependency (TS/JS only).
        if (
          this.language === 'typescript' || this.language === 'tsx' ||
          this.language === 'javascript' || this.language === 'jsx' ||
          this.language === 'arkts'
        ) {
          const parentId = this.nodeStack[this.nodeStack.length - 1];
          if (parentId) this.emitImportBindingRefs(node, parentId);
        }
        // Python `from module import X, Y` — link each imported name to its
        // definition (covers `__init__.py` re-export barrels, which are just
        // `from .sub import X`). Same recall gap as TS: a name imported and
        // used in a non-call position created no dependency edge.
        if (this.language === 'python' && node.type === 'import_from_statement') {
          const parentId = this.nodeStack[this.nodeStack.length - 1];
          if (parentId) this.emitPyFromImportRefs(node, parentId);
        }
        // Rust `use crate::m::Item;` / `pub use self::sub::Item;` — link each
        // imported leaf to its definition. Covers `pub use` re-export hubs
        // (a `mod.rs` re-exporting submodule items, e.g. tokio's `fs/mod.rs`)
        // and items imported but used in non-call/non-type positions.
        if (this.language === 'rust' && node.type === 'use_declaration') {
          const parentId = this.nodeStack[this.nodeStack.length - 1];
          if (parentId) this.emitRustUseBindingRefs(node, parentId);
        }
        // PHP `use Foo\Bar\Baz;` — link to the namespace-qualified definition so
        // an imported-but-DI-injected contract (Laravel's pattern) records a
        // cross-file dependency. Grouped imports are handled in their own branch.
        if (this.language === 'php' && node.type === 'namespace_use_declaration') {
          const parentId = this.nodeStack[this.nodeStack.length - 1];
          if (parentId) this.emitPhpUseRefs(node, parentId);
        }
        // Ruby `require "lib/foo"` / `require_relative "../foo"` — resolve to the
        // required FILE so a file pulled in only by `require` (config-loaded
        // components, gems that don't autoload) records a cross-file dependency.
        if (this.language === 'ruby' && node.type === 'call') {
          const parentId = this.nodeStack[this.nodeStack.length - 1];
          if (parentId) this.emitRubyRequireRefs(node, parentId);
        }
        return;
      }
      // Hook returned null — fall through to multi-import inline handlers only
      // (hook returning null means "I didn't handle this" for multi-import cases,
      // NOT "use generic fallback" — the hook already declined)
    }

    // Multi-import cases that create multiple nodes (can't be expressed with single-return hook)

    // Python import_statement: import os, sys (creates one import per module)
    if (this.language === 'python' && node.type === 'import_statement') {
      const importParentId = this.nodeStack[this.nodeStack.length - 1];
      // A bare `import a.b.c` of an internal module (the standard Django
      // `AppConfig.ready(): import myapp.signals` registration pattern, and any
      // `import pkg.mod` used for its side effects) had no edge to the module
      // file — only `from x import y` was linked. Push an `imports` ref (like
      // Go) so the resolver maps the dotted path to its file. Stdlib/external
      // modules naturally don't resolve (no `os.py` file node in the repo).
      const pushModuleRef = (dotted: SyntaxNode): void => {
        if (!importParentId) return;
        this.unresolvedReferences.push({
          fromNodeId: importParentId,
          referenceName: getNodeText(dotted, this.source),
          referenceKind: 'imports',
          line: dotted.startPosition.row + 1,
          column: dotted.startPosition.column,
        });
      };
      for (const child of node.namedChildren) {
        if (child?.type === 'dotted_name') {
          this.createNode('import', getNodeText(child, this.source), node, {
            signature: importText,
          });
          pushModuleRef(child);
        } else if (child?.type === 'aliased_import') {
          const dottedName = child.namedChildren.find(c => c.type === 'dotted_name');
          if (dottedName) {
            this.createNode('import', getNodeText(dottedName, this.source), node, {
              signature: importText,
            });
            pushModuleRef(dottedName);
          }
        }
      }
      return;
    }

    // Go imports: single or grouped (creates one import per spec)
    if (this.language === 'go') {
      const parentId = this.nodeStack.length > 0 ? this.nodeStack[this.nodeStack.length - 1] : null;
      const extractFromSpec = (spec: SyntaxNode): void => {
        const stringLiteral = spec.namedChildren.find(c => c.type === 'interpreted_string_literal');
        if (stringLiteral) {
          const importPath = getNodeText(stringLiteral, this.source).replace(/['"]/g, '');
          if (importPath) {
            this.createNode('import', importPath, spec, {
              signature: getNodeText(spec, this.source).trim(),
            });
            // Create unresolved reference so the resolver can create imports edges
            if (parentId) {
              this.unresolvedReferences.push({
                fromNodeId: parentId,
                referenceName: importPath,
                referenceKind: 'imports',
                line: spec.startPosition.row + 1,
                column: spec.startPosition.column,
              });
            }
          }
        }
      };

      const importSpecList = node.namedChildren.find(c => c.type === 'import_spec_list');
      if (importSpecList) {
        for (const spec of importSpecList.namedChildren.filter(c => c.type === 'import_spec')) {
          extractFromSpec(spec);
        }
      } else {
        const importSpec = node.namedChildren.find(c => c.type === 'import_spec');
        if (importSpec) {
          extractFromSpec(importSpec);
        }
      }
      return;
    }

    // PHP grouped imports: use X\{A, B} (creates one import per item)
    if (this.language === 'php') {
      const namespacePrefix = node.namedChildren.find(c => c.type === 'namespace_name');
      const useGroup = node.namedChildren.find(c => c.type === 'namespace_use_group');
      if (namespacePrefix && useGroup) {
        const prefix = getNodeText(namespacePrefix, this.source);
        const useClauses = useGroup.namedChildren.filter((c: SyntaxNode) =>
          c.type === 'namespace_use_group_clause' || c.type === 'namespace_use_clause'
        );
        for (const clause of useClauses) {
          const nsName = clause.namedChildren.find((c: SyntaxNode) => c.type === 'namespace_name');
          const name = nsName
            ? nsName.namedChildren.find((c: SyntaxNode) => c.type === 'name')
            : clause.namedChildren.find((c: SyntaxNode) => c.type === 'name');
          if (name) {
            const fullPath = `${prefix}\\${getNodeText(name, this.source)}`;
            this.createNode('import', fullPath, node, {
              signature: importText,
            });
            const parentId = this.nodeStack[this.nodeStack.length - 1];
            if (parentId) this.pushPhpUseRef(fullPath, parentId, node);
          }
        }
        return;
      }
    }

    // If a hook exists but returned null, it intentionally declined this node — don't create fallback
    if (this.extractor.extractImport) return;

    // Generic fallback for languages without hooks
    this.createNode('import', importText, node, {
      signature: importText,
    });
  }

  /**
   * Emit one `imports` reference per named/default import binding (TS/JS family),
   * attributed to the file node — so the resolver links each imported symbol to
   * the file that DEFINES it.
   *
   * Importing a symbol IS a dependency, but extraction only emits references for
   * calls, instantiations, type annotations, and inheritance. A symbol that's
   * imported and then only re-exported (`export { X } from './x'`), placed in a
   * registry array (`[expressResolver, …]`), passed as an argument, or used in
   * JSX produced NO cross-file edge at all — so the providing file showed a
   * false "0 dependents" and was invisible to blast-radius / `affected`. The
   * resolver maps the local name (alias-aware) to the provider's definition and
   * creates a cross-file `imports` edge; `getFileDependents` picks it up, while
   * `getImpactRadius` keeps it as a bounded leaf (the importing file node).
   *
   * Namespace imports (`import * as NS`) bind a whole module: `NS.member` calls
   * resolve on their own, but a namespace used ONLY via a value-member read
   * (`NS.SOME_CONST`) would leave no edge — so we also emit the namespace local
   * name, which the resolver links to the module FILE as a dependency backstop.
   */
  private emitImportBindingRefs(node: SyntaxNode, fromNodeId: string): void {
    const clause = node.namedChildren.find((c) => c.type === 'import_clause');
    if (!clause) return; // side-effect import (`import './x'`) — no bindings

    const pushRef = (nameNode: SyntaxNode | null | undefined): void => {
      if (!nameNode) return;
      const name = getNodeText(nameNode, this.source);
      if (!name) return;
      this.unresolvedReferences.push({
        fromNodeId,
        referenceName: name,
        referenceKind: 'imports',
        line: nameNode.startPosition.row + 1,
        column: nameNode.startPosition.column,
      });
    };

    for (const child of clause.namedChildren) {
      if (child.type === 'identifier') {
        // default import: `import Foo from './x'`
        pushRef(child);
      } else if (child.type === 'named_imports') {
        // `import { A, B as C } from './x'` — link the LOCAL name (alias if any)
        for (const spec of child.namedChildren) {
          if (spec.type !== 'import_specifier') continue;
          pushRef(getChildByField(spec, 'alias') ?? getChildByField(spec, 'name') ?? spec.namedChild(0));
        }
      } else if (child.type === 'namespace_import') {
        // `import * as NS from './x'` — emit NS so the module-import backstop can
        // record the file dependency even if NS is only used by value-member read.
        pushRef(child.namedChildren.find((c) => c.type === 'identifier') ?? child.namedChild(0));
      }
    }
  }

  /**
   * Emit one `imports` reference per re-exported binding of a
   * `export { A, B as C } from './y'` statement, attributed to the file node —
   * so a barrel that re-exports from another module records a dependency on it.
   *
   * Links the SOURCE-side name (`A`, the `name` field — not the local alias
   * `C`), since that is what the source module defines. `export * from './y'`
   * has no named bindings to attribute and `export { default as X }` can't be
   * name-matched, so both are skipped.
   */
  private emitReExportRefs(node: SyntaxNode, fromNodeId: string): void {
    const clause = node.namedChildren.find((c) => c.type === 'export_clause');
    if (!clause) return; // `export * from './y'` — no named bindings
    for (const spec of clause.namedChildren) {
      if (spec.type !== 'export_specifier') continue;
      const nameNode = getChildByField(spec, 'name') ?? spec.namedChild(0);
      if (!nameNode) continue;
      const name = getNodeText(nameNode, this.source);
      if (!name || name === 'default') continue;
      this.unresolvedReferences.push({
        fromNodeId,
        referenceName: name,
        referenceKind: 'imports',
        line: nameNode.startPosition.row + 1,
        column: nameNode.startPosition.column,
      });
    }
  }

  /**
   * Emit one `imports` reference per binding of a Rust `use` declaration —
   * `use crate::m::Item`, `use crate::m::{A, B as C}`, `pub use self::sub::Item`.
   * Emits the FULL path (e.g. `self::sub::Item`, not just `Item`) so the resolver
   * can resolve the module prefix to a file and find the leaf symbol there —
   * disambiguating common-name re-exports (`pub use self::read::read`, where the
   * leaf `read` collides with many same-named symbols). Falls back to name-match
   * on the leaf when the path can't be resolved. `use ...::*` has no leaf binding.
   */
  private emitRustUseBindingRefs(node: SyntaxNode, fromNodeId: string): void {
    const paths: { text: string; node: SyntaxNode }[] = [];
    const join = (prefix: string, seg: string): string => (prefix ? `${prefix}::${seg}` : seg);
    const collect = (n: SyntaxNode, prefix: string): void => {
      switch (n.type) {
        case 'identifier':
          paths.push({ text: join(prefix, getNodeText(n, this.source)), node: n });
          break;
        case 'scoped_identifier': {
          // Full scoped path (`a::b::C`); combine with any outer group prefix.
          const full = getNodeText(n, this.source).trim();
          paths.push({ text: prefix ? `${prefix}::${full}` : full, node: n });
          break;
        }
        case 'scoped_use_list': {
          // `path::{ ... }` — the group's path becomes the prefix for each item.
          const pathNode = getChildByField(n, 'path');
          const seg = pathNode ? getNodeText(pathNode, this.source).trim() : '';
          const newPrefix = seg ? join(prefix, seg) : prefix;
          const list = getChildByField(n, 'list') ?? n.namedChildren.find((c) => c.type === 'use_list');
          if (list) collect(list, newPrefix);
          break;
        }
        case 'use_list':
          for (const c of n.namedChildren) {
            if (c) collect(c, prefix);
          }
          break;
        case 'use_as_clause': {
          // `Path as Alias` → link the source path (the definition), not the alias.
          const p = getChildByField(n, 'path') ?? n.namedChild(0);
          if (p) collect(p, prefix);
          break;
        }
        // use_wildcard → no specific binding to link.
      }
    };
    for (const c of node.namedChildren) {
      if (c) collect(c, '');
    }
    for (const p of paths) {
      // The leaf must be a real name (skip a path that is only `self`/`super`/`crate`).
      const leaf = p.text.split('::').pop();
      if (!leaf || leaf === 'self' || leaf === 'super' || leaf === 'crate' || leaf === '*') continue;
      this.unresolvedReferences.push({
        fromNodeId,
        referenceName: p.text,
        referenceKind: 'imports',
        line: p.node.startPosition.row + 1,
        column: p.node.startPosition.column,
      });
    }
  }

  /**
   * Emit an `imports` reference for a single PHP `use Foo\Bar\Baz;` (grouped
   * imports `use Foo\{A, B}` are handled where their per-item nodes are created).
   * The reference targets the namespace-qualified `Foo\Bar::Baz` form classes are
   * stored under (see the PHP `namespace` capture), so it resolves to the RIGHT
   * definition — Laravel has many same-named contracts (`Factory`, `Dispatcher`,
   * `Guard`) across namespaces that a bare-name match can't disambiguate.
   */
  private emitPhpUseRefs(node: SyntaxNode, fromNodeId: string): void {
    const clause = node.namedChildren.find((c: SyntaxNode) => c.type === 'namespace_use_clause');
    if (!clause) return;
    const qn = clause.namedChildren.find((c: SyntaxNode) => c.type === 'qualified_name')
      ?? clause.namedChildren.find((c: SyntaxNode) => c.type === 'name');
    if (qn) this.pushPhpUseRef(getNodeText(qn, this.source), fromNodeId, node);
  }

  /**
   * Ruby `require`/`require_relative` → an `imports` ref to the required FILE.
   * `require "sidekiq/fetch"` is load-path-relative (matched by file-path suffix
   * via {@link matchByFilePath}); `require_relative "../foo"` is resolved against
   * this file's directory. Bare gem/stdlib requires (`require "json"`, no slash)
   * are skipped — they're external. The path form (a `/` + `.rb`) makes the ref
   * resolve to the file node, so a file pulled in only by `require` — not by a
   * resolved constant/call — still records a cross-file dependency.
   */
  private emitRubyRequireRefs(node: SyntaxNode, fromNodeId: string): void {
    const method = node.namedChildren.find((c: SyntaxNode) => c.type === 'identifier');
    const mname = method ? getNodeText(method, this.source) : '';
    if (mname !== 'require' && mname !== 'require_relative') return;
    const argList = node.namedChildren.find((c: SyntaxNode) => c.type === 'argument_list');
    const str = argList?.namedChildren.find((c: SyntaxNode) => c.type === 'string');
    const content = str?.namedChildren.find((c: SyntaxNode) => c.type === 'string_content');
    if (!content) return;
    const req = getNodeText(content, this.source).trim();
    if (!req) return;

    let refPath: string;
    if (mname === 'require_relative') {
      const slash = this.filePath.lastIndexOf('/');
      const dir = slash >= 0 ? this.filePath.slice(0, slash) : '';
      refPath = path.posix.normalize(dir ? `${dir}/${req}` : req);
    } else {
      refPath = req; // load-path require — suffix-matched against the file path
    }
    if (!refPath.includes('/')) return; // bare gem/stdlib require — external
    if (!refPath.endsWith('.rb')) refPath += '.rb';
    this.unresolvedReferences.push({
      fromNodeId,
      referenceName: refPath,
      referenceKind: 'imports',
      line: node.startPosition.row + 1,
      column: node.startPosition.column,
    });
  }

  /** Convert a PHP FQN `Foo\Bar\Baz` to the stored `Foo\Bar::Baz` and emit an `imports` ref. */
  private pushPhpUseRef(fqn: string, fromNodeId: string, node: SyntaxNode): void {
    const clean = fqn.replace(/^\\/, '');
    const lastSep = clean.lastIndexOf('\\');
    if (lastSep < 0) return; // global-namespace class — already matches by simple name
    this.unresolvedReferences.push({
      fromNodeId,
      referenceName: `${clean.slice(0, lastSep)}::${clean.slice(lastSep + 1)}`,
      referenceKind: 'imports',
      line: node.startPosition.row + 1,
      column: node.startPosition.column,
    });
  }

  /**
   * Emit one `imports` reference per name imported in a Python
   * `from module import A, B as C` statement, attributed to the file node — so
   * the resolver links each imported name to the module that DEFINES it.
   *
   * Same recall gap as TS: extraction only emitted references for calls,
   * instantiations, and inheritance, so a name imported and then used in a
   * non-call position (a list/dict literal, a default argument, a decorator
   * target, or simply re-exported through an `__init__.py` barrel) produced no
   * cross-file edge — the providing module showed a false "0 dependents". Links
   * the LOCAL name (alias when present, since that's what the resolver's import
   * mapping keys on); `from module import *` has no names to attribute.
   */
  private emitPyFromImportRefs(node: SyntaxNode, fromNodeId: string): void {
    const moduleNameNode = getChildByField(node, 'module_name');
    for (const child of node.namedChildren) {
      // Skip the `from <module>` part itself and `import *`.
      if (moduleNameNode &&
          child.startIndex === moduleNameNode.startIndex &&
          child.endIndex === moduleNameNode.endIndex) continue;
      if (child.type === 'wildcard_import') continue;

      let nameNode: SyntaxNode | null | undefined = null;
      if (child.type === 'aliased_import') {
        nameNode = getChildByField(child, 'alias') ?? getChildByField(child, 'name') ?? child.namedChild(0);
      } else if (child.type === 'dotted_name') {
        nameNode = child;
      }
      if (!nameNode) continue;

      const raw = getNodeText(nameNode, this.source);
      // Imported names are simple identifiers; defensively take the last segment.
      const local = raw.includes('.') ? raw.split('.').pop()! : raw;
      if (!local) continue;
      this.unresolvedReferences.push({
        fromNodeId,
        referenceName: local,
        referenceKind: 'imports',
        line: nameNode.startPosition.row + 1,
        column: nameNode.startPosition.column,
      });
    }
  }

  /**
   * Extract a function call
   */
  /**
   * The module an Erlang gen_server target expression statically names, or
   * null when it's dynamic (pid/var/tuple form). Static shapes:
   *   - a bare atom — either this module or another one; OTP's dominant
   *     registration convention (`{local, ?MODULE}`) names a server process
   *     after its module, so `gen_server:call(other_mod, …)` reaches
   *     `other_mod`'s handlers. A registered name that matches no module
   *     resolves to nothing downstream (the qualified ref just drops).
   *   - `?MODULE`, or a macro the file defines as `?MODULE`
   *     (`-define(SERVER, ?MODULE)` — the standard self idiom)
   *   - a macro the file defines as a bare atom
   *     (`-define(STORE, kv_store)` — the cross-module variant)
   * The macro tables are memoized per file (single entry — extraction is
   * file-sequential).
   */
  private erlangServerMacroFile = '';
  private erlangSelfMacros = new Set<string>();
  private erlangAtomMacros = new Map<string, string>();

  private resolveErlangGenServerTarget(target: SyntaxNode): string | null {
    const ownModule = (this.filePath.split('/').pop() ?? '').replace(/\.erl$/, '');
    if (target.type === 'atom') {
      const name = getNodeText(target, this.source).replace(/^'([\s\S]*)'$/, '$1');
      return name || null;
    }
    if (target.type !== 'macro_call_expr') return null;
    const nameNode = getChildByField(target, 'name');
    if (!nameNode) return null;
    const macroName = getNodeText(nameNode, this.source);
    if (macroName === 'MODULE') return ownModule || null;
    if (this.erlangServerMacroFile !== this.filePath) {
      this.erlangServerMacroFile = this.filePath;
      this.erlangSelfMacros = new Set<string>();
      this.erlangAtomMacros = new Map<string, string>();
      let root: SyntaxNode = target;
      while (root.parent) root = root.parent;
      for (const form of root.namedChildren) {
        if (form?.type !== 'pp_define') continue;
        const lhs = getChildByField(form, 'lhs');
        const defName = lhs ? getChildByField(lhs, 'name') : null;
        const replacement = getChildByField(form, 'replacement');
        if (!defName || !replacement) continue;
        if (
          replacement.type === 'macro_call_expr' &&
          getChildByField(replacement, 'name') &&
          getNodeText(getChildByField(replacement, 'name')!, this.source) === 'MODULE'
        ) {
          this.erlangSelfMacros.add(getNodeText(defName, this.source));
        } else if (replacement.type === 'atom') {
          this.erlangAtomMacros.set(
            getNodeText(defName, this.source),
            getNodeText(replacement, this.source).replace(/^'([\s\S]*)'$/, '$1'),
          );
        }
      }
    }
    if (this.erlangSelfMacros.has(macroName)) return ownModule || null;
    return this.erlangAtomMacros.get(macroName) ?? null;
  }

  /**
   * A Kotlin infix call — `Users.id eq id1`, `a to b`, `x shouldBe y` — is a
   * call of the infix function in the middle: `receiver.fn` when the left
   * operand is a plain name (as `receiver.fn(arg)` would be), else the bare
   * name. Nothing records it otherwise, so a project's infix DSL had no
   * callers. Mirrored in the kernel's extract_infix_call (kotlin.rs).
   */
  private extractKotlinInfixCall(node: SyntaxNode): void {
    if (this.nodeStack.length === 0 || node.namedChildCount !== 3) return;
    const lhs = node.namedChild(0);
    const fn = node.namedChild(1);
    if (!lhs || !fn || fn.type !== 'simple_identifier' || LITERAL_RECEIVER_TYPES.has(lhs.type)) return;
    const callerId = this.nodeStack[this.nodeStack.length - 1];
    if (!callerId) return;
    const name = getNodeText(fn, this.source);
    const receiver = lhs.type === 'simple_identifier' ? getNodeText(lhs, this.source) : '';
    this.unresolvedReferences.push({
      fromNodeId: callerId,
      referenceName: receiver && receiver !== 'this' && receiver !== 'super' ? `${receiver}.${name}` : name,
      referenceKind: 'calls',
      line: node.startPosition.row + 1,
      column: node.startPosition.column,
    });
  }

  private collectCfmlQueryExpressions(node: SyntaxNode): void {
    if (this.cfmlQueryBounds) {
      // Only the outer batch may collect nested query text. A rejected join
      // gets its own retry, so don't parse its speculative children too.
      const span = this.cfmlQueryBounds[node.startPosition.row];
      if (!span || span.nested || (span.joined && span.rejected) || !this.withinCfmlQueryExpression(node)) return;
    }
    const owner = this.nodeStack[this.nodeStack.length - 1];
    if (!owner) return;
    const text = this.source.slice(node.startIndex, node.endIndex);
    if (!text.includes('#')) return;
    const { row, column } = node.startPosition;
    for (const span of cfmlQueryExpressions(text, false, this.source[node.startIndex - 1])) {
      this.cfmlQueryExpressions.push({
        text: span.text,
        joined: span.joined,
        offset: node.startIndex + span.start,
        refs: [],
        line: row + span.row + 1,
        column: span.column + (span.row === 0 ? column : 0),
        owner,
      });
    }
  }

  /** Parse live expressions together. Only failed joins get a second batch,
   * under the same deadline. Keep each site's calls in original source order. */
  private extractCfmlQueryCalls(budgetMs: number, startTime: number): void {
    const sites = this.cfmlQueryExpressions;
    let batch = sites;
    for (let pass = 0; pass < 2 && batch.length; pass++) {
      const parts: string[] = [];
      const positions: { line: number; column: number; site: CfmlQuerySite; span: CfmlQuerySpan }[] = [];
      let start = 1; // after the synthetic opening parenthesis
      for (const site of batch) {
        const span = {
          start, end: start + site.text.length, rejected: false,
          joined: site.joined, nested: !!this.cfmlQueryBounds,
        };
        parts.push('(', site.text, ');\n');
        let line = site.line;
        positions.push({ line, column: site.column - 1, site, span });
        for (let i = 0; i < site.text.length; i++) {
          if (site.text[i] === '\n') positions.push({ line: ++line, column: 0, site, span });
        }
        start = span.end + 4; // );\n(
      }

      const remaining = budgetMs - (Date.now() - startTime);
      if (remaining <= 0) throw new ParseTimeoutError(budgetMs);
      const extractor = new TreeSitterExtractor(this.filePath, parts.join(''), 'cfscript');
      extractor.cfmlQueryBounds = positions.map(({ span }) => span);
      const result = extractor.extract(remaining);
      for (const error of result.errors) {
        if (error.message === parseTimeoutMessage(remaining)) throw new ParseTimeoutError(budgetMs);
        if (error.severity === 'error') {
          this.errors.push({ message: error.message, severity: error.severity, code: error.code, filePath: this.filePath });
        }
      }
      for (const ref of result.unresolvedReferences) {
        const position = positions[ref.line - 1];
        if (!position || (position.site.joined && position.span.rejected)) continue;
        if (ref.referenceKind === 'calls' || ref.referenceKind === 'instantiates') {
          position.site.refs.push({
            ...ref,
            fromNodeId: position.site.owner,
            line: position.line,
            column: ref.column + position.column,
          });
        }
      }
      if (pass) break;
      batch = [];
      for (const { site, span, line } of positions) {
        if (line !== site.line || !site.joined || !span.rejected) continue;
        // Include both original hashes. The scanner's columns include the first.
        const original = this.source.slice(site.offset - 1, site.offset + site.text.length + 1);
        for (const part of cfmlQueryExpressions(original, true)) {
          batch.push({
            ...site, text: part.text, joined: part.joined, line: line + part.row,
            offset: site.offset - 1 + part.start,
            column: part.column + (part.row === 0 ? site.column - 1 : 0),
          });
        }
      }
    }
    for (const site of sites) pushAll(this.unresolvedReferences, site.refs);
  }

  /** Recovery can read a wrapper or even several expressions as a single callee. */
  private withinCfmlQueryExpression(node: SyntaxNode): boolean {
    const span = this.cfmlQueryBounds?.[node.startPosition.row];
    return !!span && node.startIndex >= span.start && node.endIndex <= span.end;
  }

  /**
   * A chain like `x + Box.make().read()` shares the inner call's left edge.
   * Start both references at the operand. Strip prefix wrappers only when
   * spelling a receiver name, keeping the usual source position for `-f()`.
   * In a group, only operators change the value. try/await/unsafe keep it.
   */
  private swiftCallStart(
    node: SyntaxNode, mode: 'position' | 'receiver' | 'group' = 'position',
    firstTarget?: SyntaxNode,
  ): { start: SyntaxNode; comment?: SwiftCallComment } {
    // Only nested calls can be reached again from each enclosing call.
    // Keep the incoming start so a miss can preserve the next caller's own start.
    const path: ({ key: number; incoming: SyntaxNode } | { link: SyntaxNode })[] = [];
    let comment: SwiftCallComment | undefined;
    let start = node;
    let cur: SyntaxNode | null = node;
    while (cur) {
      const kind = cur.type;
      if (isSwiftArithmetic(kind)) {
        cur = getChildByField(cur, 'rhs');
        if (cur) start = cur;
      } else if (isSwiftCallWrapper(cur, this.source, kind)) {
        const strip = mode === 'receiver' || (mode === 'group' && kind === 'prefix_expression');
        cur = swiftWrappedOperand(cur);
        if (cur && strip) start = cur;
      } else if (kind === 'postfix_expression') {
        // Keep prefixes inside a postfix receiver (`-Crate.vend!`). Descend
        // only to locate an arithmetic operand, as in `x + -Crate.vend!()`.
        if (mode === 'receiver') mode = 'position';
        cur = getChildByField(cur, 'target');
      } else if (kind === 'navigation_expression' || kind === 'call_expression') {
        if (kind === 'call_expression') {
          const key = cur.id * 3 + (mode === 'group' ? 2 : mode === 'receiver' ? 1 : 0);
          const cached = this.swiftCallStarts?.get(key);
          if (cached !== undefined) {
            start = cached.start ?? start;
            comment = cached.comment;
            break;
          }
          if (cur !== node) path.push({ key, incoming: start });
        }
        if (mode === 'receiver') {
          // Only direct comments on a navigation or call and its navigation
          // suffix belong to the name. Never descend into arguments.
          const suffix = getChildByField(cur, 'suffix');
          if (suffix?.type === 'navigation_suffix') path.push({ link: suffix });
          path.push({ link: cur });
        }
        // The initializer walk has already read this call’s first child.
        cur = cur === node && firstTarget ? firstTarget : cur.namedChild(0);
      } else {
        break;
      }
    }
    for (const part of path.reverse()) {
      if ('link' in part) {
        for (const child of part.link.namedChildren) {
          if (child.type === 'comment' || child.type === 'multiline_comment') {
            comment = { node: child, previous: comment };
          }
        }
      } else {
        (this.swiftCallStarts ??= new Map()).set(part.key, {
          start: start === part.incoming ? null : start, comment,
        });
      }
    }
    return { start, comment };
  }

  private swiftUnwrappedText(node: SyntaxNode): string {
    const { start, comment } = this.swiftCallStart(node, 'receiver');
    // Only capitalized names can qualify a receiver. Avoid rebuilding every
    // prefix of a long instance chain.
    if (/^[a-z_]$/.test(this.source.charAt(start.startIndex))) return '';
    let end = node.endIndex;
    let text = '';
    for (let cur = comment; cur && cur.node.startIndex >= start.startIndex; cur = cur.previous) {
      text = this.source.substring(cur.node.endIndex, end) + text;
      end = cur.node.startIndex;
    }
    return this.source.substring(start.startIndex, end) + text;
  }

  private extractCall(node: SyntaxNode): void {
    if (this.cfmlQueryBounds && !this.withinCfmlQueryExpression(node)) return;
    if (this.nodeStack.length === 0) return;

    const callerId = this.nodeStack[this.nodeStack.length - 1];
    if (!callerId) return;

    // CFML `cfinclude(template="x.cfm")` includes a template, as `include
    // "x.cfm";` does (#2651): an import of the file, never a call.
    if (this.language === 'cfscript' && isCfIncludeCall(node, this.source)) {
      this.extractImport(node);
      return;
    }

    // CFML `createObject("component", "a.b.Batch")` makes an instance of the
    // component, as `new a.b.Batch()` does (#2652): an instantiation of it,
    // under the path as written, which the resolver reads as `extends`'
    // component paths. Not a call: createObject is the engine's own function.
    if (this.language === 'cfscript') {
      const created = cfmlCreatedComponent(node, this.source);
      if (created) {
        this.unresolvedReferences.push({
          fromNodeId: callerId,
          referenceName: created,
          referenceKind: 'instantiates',
          line: node.startPosition.row + 1,
          column: node.startPosition.column,
        });
        return;
      }
    }

    // VB.NET: `foo(args)` is syntactically ambiguous between a call and an
    // index read, so the grammar parses non-empty parens as
    // array_access_expression (field `array`, not `function`) — even Roslyn
    // parses both as InvocationExpression and resolves during binding. Treat
    // all three shapes as call sites: the callee is the member/identifier
    // under the array/function field, qualified with a simple-identifier
    // receiver for resolution. Index reads on collections simply never
    // resolve to a callable, so they cost nothing.
    if (
      this.language === 'vbnet' &&
      (node.type === 'array_access_expression' ||
        node.type === 'invocation_expression' ||
        node.type === 'generic_invocation_expression')
    ) {
      const fn = getChildByField(node, 'function') || getChildByField(node, 'array');
      if (!fn) return;
      let calleeName = '';
      if (fn.type === 'member_access_expression') {
        const member = getChildByField(fn, 'member');
        const memberName = member ? getNodeText(member, this.source) : '';
        if (!memberName) return;
        const receiver = getChildByField(fn, 'object');
        const SKIP = new Set(['me', 'mybase', 'myclass']);
        if (receiver && receiver.type === 'identifier' && !SKIP.has(getNodeText(receiver, this.source).toLowerCase())) {
          calleeName = `${getNodeText(receiver, this.source)}.${memberName}`;
        } else {
          calleeName = memberName;
        }
      } else if (fn.type === 'identifier') {
        calleeName = getNodeText(fn, this.source);
      } else if (fn.type === 'with_member_access_expression') {
        // `.Run()` in a `With x` block is `x.Run()`; through a longer path
        // (`Me._h`, `{T}` for `With DirectCast(o, T)`) the resolver types each link.
        const member = fn.namedChild(0);
        const target = this.vbWithTarget(fn);
        const receiver = target ? this.vbReceiverPath(target) : null;
        if (member?.type !== 'identifier' || !receiver || VB_NON_TYPE_RECEIVERS.test(receiver.split('.')[0]!)) return;
        const memberName = getNodeText(member, this.source);
        calleeName = /^(?:me|mybase|myclass)$/i.test(receiver) ? memberName : `${receiver}.${memberName}`;
      } else {
        return; // parenthesized/chained receivers: no static name to link
      }
      if (calleeName) {
        this.unresolvedReferences.push({
          fromNodeId: callerId,
          referenceName: calleeName,
          referenceKind: 'calls',
          line: node.startPosition.row + 1,
          column: node.startPosition.column,
        });
      }
      return;
    }

    // Erlang: a local call is `call(expr: atom, args)`; a remote call nests it
    // under `remote(module: remote_module, fun: call)` — the module qualifier
    // lives on the PARENT. Arity is part of a function's identity (#1610), so
    // refs carry the call-site arity: remote calls are emitted as `mod::fn/2`,
    // byte-identical to the qualifiedName the module namespace + arity suffix
    // gives every function (see languages/erlang.ts), so they resolve via
    // matchByQualifiedName; local calls are emitted `fn/2` and resolved by the
    // erlang arity step in matchReference (same-file first). A var/macro callee
    // or module (`F(X)`, `?M(X)`, `Mod:handle(X)`) has no static target —
    // except `?MODULE:fn(X)`, which the bare-name-with-arity + same-file
    // preference resolves correctly. `fun name/1` / `fun mod:name/1` values
    // are function REFERENCES (callback registration) carrying their own
    // written arity, and record construction/update/index/field-access are
    // `references` to the record's struct node.
    if (this.language === 'erlang') {
      const line = node.startPosition.row + 1;
      const column = node.startPosition.column;
      const erlAtom = (n: SyntaxNode): string => getNodeText(n, this.source).replace(/^'([\s\S]*)'$/, '$1');
      if (node.type === 'call') {
        let callee = getChildByField(node, 'expr');
        let moduleNode: SyntaxNode | null = null;
        // remote(module, fun: call) — the shape the grammar produces today; the
        // node-types also permit call(expr: remote), so handle both nestings.
        if (node.parent?.type === 'remote') {
          moduleNode = getChildByField(node.parent, 'module');
        } else if (callee?.type === 'remote') {
          moduleNode = getChildByField(callee, 'module');
          callee = getChildByField(callee, 'fun');
        }
        if (callee?.type === 'atom') {
          const fnBare = erlAtom(callee);
          let calleeName = fnBare;
          const moduleExpr = moduleNode ? getChildByField(moduleNode, 'module') : null;
          if (moduleExpr?.type === 'atom') {
            calleeName = `${erlAtom(moduleExpr)}::${calleeName}`;
          } else if (moduleExpr) {
            // Non-atom module qualifier. `?MODULE:f(X)` targets THIS module —
            // keep the bare name so same-file preference resolves it. Anything
            // else (`Mod:f(X)`) is behaviour-style dynamic dispatch with no
            // static target: emitting the bare name would link an arbitrary
            // same-named function, so stay silent instead.
            const macroName =
              moduleExpr.type === 'macro_call_expr' ? getChildByField(moduleExpr, 'name') : null;
            if (!macroName || getNodeText(macroName, this.source) !== 'MODULE') return;
          }
          // Arity from the call site's own argument list — part of the callee's
          // identity, and what disambiguates `f/1` from `f/2` (#1610).
          const callArity = namedArgCount(getChildByField(node, 'args'));
          this.unresolvedReferences.push({
            fromNodeId: callerId,
            referenceName: `${calleeName}/${callArity}`,
            referenceKind: 'calls',
            line,
            column,
          });
          // gen_server dispatch: `gen_server:call(?SERVER, Msg)` /
          // `gen_server:cast(other_mod, Msg)` — a request routes to the TARGET
          // module's handle_call/handle_cast. The target is static when the
          // first argument names a module: ?MODULE or a ?MODULE-defined macro
          // (the self API-wrapper idiom), a bare atom (OTP's `{local, ?MODULE}`
          // convention names a server after its module, so a cross-module
          // registered name reaches that module's handlers — and a registered
          // name matching no module resolves to nothing), or a macro defined
          // as a bare atom. Pid/var/tuple targets stay silent.
          if (
            moduleExpr?.type === 'atom' &&
            erlAtom(moduleExpr) === 'gen_server' &&
            (fnBare === 'call' || fnBare === 'cast' || fnBare === 'send_request')
          ) {
            const argsNode = getChildByField(node, 'args');
            const target = argsNode?.namedChild(0) ?? null;
            const targetModule = target ? this.resolveErlangGenServerTarget(target) : null;
            if (targetModule) {
              // OTP fixes the handler arities: handle_call/3, handle_cast/2.
              this.unresolvedReferences.push({
                fromNodeId: callerId,
                referenceName: `${targetModule}::${fnBare === 'cast' ? 'handle_cast/2' : 'handle_call/3'}`,
                referenceKind: 'calls',
                line,
                column,
              });
            }
          }
          // MFA-in-argument dispatch: the spawn/apply family names its real
          // callee in ARGUMENT position — `proc_lib:spawn_link(?MODULE,
          // request_process, [Req, Env, Middlewares])` — so the walker above
          // sees only the spawn itself and the spawned function ends up with
          // zero callers (measured on cowboy: request_process had no incoming
          // edges and the agent Read the file to find it). When the (Module,
          // Function) pair is static, lift it as a call edge. The pair is
          // found positionally-agnostically (first adjacent module-atom/
          // ?MODULE + atom pair) so every arity variant works: spawn/3,
          // spawn(Node,M,F,A)/4, timer:apply_after(Time,M,F,A),
          // rpc:call(Node,M,F,A). A var module or fun stays silent.
          const familyKey = moduleExpr?.type === 'atom' ? `${erlAtom(moduleExpr)}:${fnBare}` : fnBare;
          if (ERLANG_MFA_CALLS.has(familyKey)) {
            const argsNode = getChildByField(node, 'args');
            const argExprs = argsNode ? argsNode.namedChildren : [];
            for (let i = 0; i + 1 < argExprs.length; i++) {
              const m = argExprs[i]!;
              const f = argExprs[i + 1]!;
              if (f.type !== 'atom') continue;
              const isLocalModule =
                m.type === 'macro_call_expr' &&
                getChildByField(m, 'name') !== null &&
                getNodeText(getChildByField(m, 'name')!, this.source) === 'MODULE';
              if (m.type !== 'atom' && !isLocalModule) continue;
              // Arity of the spawned/applied function = the length of the
              // static args-list literal directly after the (M, F) pair, when
              // present (`spawn_link(?MODULE, request_process, [Req, Env])` →
              // /2). A var/absent list leaves the ref arity-less; the
              // qualified matcher then resolves it only when the module
              // defines exactly one arity of that name.
              const mfaList = argExprs[i + 2];
              const arityTail = mfaList?.type === 'list' ? `/${namedArgCount(mfaList)}` : '';
              this.unresolvedReferences.push({
                fromNodeId: callerId,
                referenceName: (isLocalModule ? erlAtom(f) : `${erlAtom(m)}::${erlAtom(f)}`) + arityTail,
                referenceKind: 'calls',
                line: f.startPosition.row + 1,
                column: f.startPosition.column,
              });
              break;
            }
          }
        }
        return;
      }
      if (node.type === 'internal_fun' || node.type === 'external_fun') {
        const funNode = getChildByField(node, 'fun');
        if (funNode?.type !== 'atom') return; // fun Mod:F/A with var parts — dynamic
        let refName = erlAtom(funNode);
        if (node.type === 'external_fun') {
          const moduleWrapper = getChildByField(node, 'module');
          const moduleAtom = moduleWrapper ? getChildByField(moduleWrapper, 'name') : null;
          if (moduleAtom?.type !== 'atom') return;
          refName = `${erlAtom(moduleAtom)}::${refName}`;
        }
        // `fun f/1` writes its arity — carry it so the ref lands on the
        // matching arity's node (#1610).
        const funArityNode = getChildByField(node, 'arity');
        const funArityValue = funArityNode ? getChildByField(funArityNode, 'value') : null;
        if (funArityValue) refName = `${refName}/${getNodeText(funArityValue, this.source)}`;
        this.unresolvedReferences.push({
          fromNodeId: callerId,
          referenceName: refName,
          referenceKind: 'references',
          line,
          column,
        });
        return;
      }
      if (node.type === 'macro_call_expr') {
        // Macro use site → the `-define` constant node. Function-like uses
        // (`?LOG_AUDIT(X)` — args present) are inlined code, so they join the
        // call chain and connect through the macro node to the body's calls
        // (attributed there by handlePpDefine); bare reads (`?TIMEOUT`) are
        // `references`, answering "where is this macro used" without
        // polluting call paths. Compiler-predefined macros carry no
        // definition to link. The use site's ARGUMENTS are children and keep
        // walking, so a call nested in `?assertEqual(ok, do_thing())` still
        // attributes to the enclosing function.
        const macroName = getChildByField(node, 'name');
        if (!macroName) return;
        const name = getNodeText(macroName, this.source);
        if (ERLANG_PREDEFINED_MACROS.has(name)) return;
        this.unresolvedReferences.push({
          fromNodeId: callerId,
          referenceName: name,
          referenceKind: getChildByField(node, 'args') ? 'calls' : 'references',
          line,
          column,
        });
        return;
      }
      // record_expr / record_update_expr / record_index_expr / record_field_expr
      const recordName = getChildByField(node, 'name');
      const recordAtom = recordName?.type === 'record_name' ? getChildByField(recordName, 'name') : null;
      if (recordAtom?.type === 'atom') {
        this.unresolvedReferences.push({
          fromNodeId: callerId,
          referenceName: erlAtom(recordAtom),
          referenceKind: 'references',
          line,
          column,
        });
      }
      return;
    }

    // Ruby `call` nodes use `receiver` + `method` fields (tree-sitter-ruby), not
    // the `object`/`name`/`function` fields the branches below expect — so
    // without this they fell through to the generic path, which took the
    // receiver as the callee and DROPPED the method name: `lg.log()` produced a
    // `calls` ref to `lg` (unresolvable) and no method edge was ever recorded,
    // so a Ruby method's callers/impact were invisible (#1108 follow-up). Build
    // `receiver.method` so the resolver — and local-variable type inference —
    // can link it; `Foo.new` stays an instantiation.
    if (this.language === 'ruby' && (node.type === 'call' || node.type === 'method_call')) {
      const methodNode = getChildByField(node, 'method');
      const methodName = methodNode ? getNodeText(methodNode, this.source) : '';
      if (!methodName) return; // operator/element-reference call with no method name
      const receiverNode = getChildByField(node, 'receiver');
      const line = node.startPosition.row + 1;
      const column = node.startPosition.column;
      if (!receiverNode) {
        // Bare `foo(...)` — just the method name (unchanged behavior).
        this.unresolvedReferences.push({ fromNodeId: callerId, referenceName: methodName, referenceKind: 'calls', line, column });
        return;
      }
      const receiverName = getNodeText(receiverNode, this.source);
      // `Foo.new` / `Foo::Bar.new` is construction — emit an `instantiates` ref to
      // the class (last `::` segment), preserving the "what creates X" edge.
      if (methodName === 'new') {
        const className = receiverName.includes('::')
          ? receiverName.slice(receiverName.lastIndexOf('::') + 2)
          : receiverName;
        if (/^[A-Z]/.test(className)) {
          this.unresolvedReferences.push({ fromNodeId: callerId, referenceName: className, referenceKind: 'instantiates', line, column });
          return;
        }
      }
      const SKIP_RECEIVERS = new Set(['self', 'super']);
      const skip = SKIP_RECEIVERS.has(receiverName);
      // A call on what `Foo.new(…)` / `Billing::Card.new` made is a call on an
      // instance of that class: recorded as `new Foo().bar`, the shape a
      // constructed receiver has in every language, rather than the receiver's
      // text with its arguments in it (#684).
      const constructed = rubyConstructedClass(receiverNode, this.source);
      this.unresolvedReferences.push({
        fromNodeId: callerId,
        referenceName: skip ? methodName : constructed ? `new ${constructed}().${methodName}` : `${receiverName}.${methodName}`,
        referenceKind: 'calls',
        line,
        column,
      });
      // A capitalized (constant) receiver — `Foo.bar`, a class/module method call
      // — is itself a dependency on that constant; emit a `references` ref so a
      // class used only via its class methods still records a dependent (the edge
      // the old receiver-only callee happened to provide, now made explicit).
      // So is one written with its namespace, `Billing::ChargeCard.call` or
      // `::Foo.call` (#2503), under the receiver as written; a path through a
      // value (`obj::Thing`, `self.class::LIMIT`) names no constant.
      if (!skip && isRubyConstantPath(receiverNode)) {
        this.unresolvedReferences.push({
          fromNodeId: callerId,
          referenceName: receiverName,
          referenceKind: 'references',
          line: receiverNode.startPosition.row + 1,
          column: receiverNode.startPosition.column,
        });
      }
      return;
    }

    // ArkTS build()-DSL handling. Three shapes carry UI-attribute chains, and
    // all of their attribute names are emitted with a LEADING DOT
    // (`.titleStyle`, `.width`) — an impossible identifier that routes them to
    // a dedicated matcher strategy resolving ONLY to decorator-marked
    // attribute helpers (`@Extend`/`@Styles`/`@AnimatableExtend`/`@Builder`
    // functions). Bare names would go through global name matching, where
    // framework attributes (`.width`, `.fontSize`, appearing on nearly every
    // UI line) hit arbitrary same-named symbols — measured on the OpenHarmony
    // samples monorepo, that produced 36k wrong edges (17% of all calls),
    // including single properties with 3,400+ false callers.
    //
    //   1. `Column({space:8}) { … }.height('100%')` — ONE
    //      arkui_component_expression: `function:` = the component, chained
    //      attributes as repeated `property:`/`arguments:` field pairs.
    //      The component ref (`Column`, `TodoRow`) stays a PLAIN name — it
    //      resolves to the child `@Component struct`, giving the parent→child
    //      component-tree edge the way JSX children do for React.
    //   2. `Image(x).width(10).onClick(this.f)` — ordinary nested
    //      call_expressions whose `function:` is a member_expression chained
    //      on a CALL RESULT (never a named receiver, so `svc.save()` /
    //      `this.vm.load()` are untouched and fall through to the generic
    //      paths below).
    //   3. A nested component whose chain starts on the line AFTER its
    //      closing `}` inside arkui_children — the grammar detaches the chain
    //      into sibling `leading_dot_expression(identifier)` +
    //      `parenthesized_expression(args)` statement pairs; reassemble from
    //      the siblings.
    //
    // `.onXxx(this.handler)` METHOD-REFERENCE bindings (no call parens, so
    // nothing else records them) additionally emit a call ref to the bare
    // handler name — same-class resolution links the tap→handler hop.
    // Arrow-function handlers need nothing: their bodies' calls already
    // attribute to the enclosing build(). Children/argument subtrees are
    // still walked by the caller, so nested components extract normally.
    if (this.language === 'arkts') {
      const emitAttr = (nameNode: SyntaxNode): void => {
        const attrName = getNodeText(nameNode, this.source);
        if (!attrName) return;
        this.unresolvedReferences.push({
          fromNodeId: callerId,
          referenceName: '.' + attrName,
          referenceKind: 'calls',
          line: nameNode.startPosition.row + 1,
          column: nameNode.startPosition.column,
        });
      };
      // Emit `handler` for each bare `this.handler` among an on-attribute's
      // arguments.
      const emitThisHandlers = (args: SyntaxNode | null): void => {
        if (!args) return;
        for (const arg of args.namedChildren) {
          if (arg?.type !== 'member_expression') continue;
          const obj = getChildByField(arg, 'object');
          const prop = getChildByField(arg, 'property');
          if (obj?.type === 'this' && prop) {
            this.unresolvedReferences.push({
              fromNodeId: callerId,
              referenceName: getNodeText(prop, this.source),
              referenceKind: 'calls',
              line: arg.startPosition.row + 1,
              column: arg.startPosition.column,
            });
          }
        }
      };

      // Shape 1: arkui_component_expression with property/arguments pairs.
      if (node.type === 'arkui_component_expression') {
        const componentField = getChildByField(node, 'function');
        if (componentField && componentField.type === 'identifier') {
          this.unresolvedReferences.push({
            fromNodeId: callerId,
            referenceName: getNodeText(componentField, this.source),
            referenceKind: 'calls',
            line: node.startPosition.row + 1,
            column: node.startPosition.column,
          });
        }
        let i = -1;
        for (const child of childrenOf(node)) {
          i++;
          if (!child || child.type !== 'property_identifier') continue;
          emitAttr(child);
          if (/^on[A-Z]/.test(getNodeText(child, this.source))) {
            // The attribute's arguments node is the next `arguments`-typed
            // child before the following attribute name.
            let args: SyntaxNode | null = null;
            for (let k = i + 1; k < node.childCount; k++) {
              const next = node.child(k);
              if (!next) continue;
              if (next.type === 'property_identifier') break;
              if (next.type === 'arguments') {
                args = next;
                break;
              }
            }
            emitThisHandlers(args);
          }
        }
        return;
      }

      // Shape 2: fluent chain on a call result —
      // call_expression(function: member_expression(object: <call>)), or the
      // grammar's DSL-specific arkui_dsl_decorator_member_expression (same
      // object/property fields; produced e.g. by `Column() { … }.alignItems(x)`
      // in some chain positions — it ONLY occurs in attribute chains).
      if (node.type === 'call_expression') {
        const fn = getChildByField(node, 'function');
        if (fn?.type === 'member_expression' || fn?.type === 'arkui_dsl_decorator_member_expression') {
          const obj = getChildByField(fn, 'object');
          const prop = getChildByField(fn, 'property');
          if (
            prop &&
            (fn.type === 'arkui_dsl_decorator_member_expression' ||
              obj?.type === 'call_expression' ||
              obj?.type === 'arkui_component_expression')
          ) {
            emitAttr(prop);
            if (/^on[A-Z]/.test(getNodeText(prop, this.source))) {
              emitThisHandlers(getChildByField(node, 'arguments'));
            }
            return;
          }
        }
        // The INNERMOST call of a proper-form detached chain
        // (`.alignItems(x).layoutWeight(1)…` under a leading_dot_expression)
        // has a BARE IDENTIFIER function — the leading dot was consumed by
        // the wrapper, so it masquerades as a plain `alignItems(...)` call.
        // Walk up the member/call alternation; topping out at
        // leading_dot_expression means the dot belongs to this chain.
        if (fn?.type === 'identifier') {
          let p: SyntaxNode | null = node.parent;
          while (p && (p.type === 'member_expression' || p.type === 'call_expression')) {
            p = p.parent;
          }
          if (p?.type === 'leading_dot_expression') {
            emitAttr(fn);
            if (/^on[A-Z]/.test(getNodeText(fn, this.source))) {
              emitThisHandlers(getChildByField(node, 'arguments'));
            }
            return;
          }
        }
        // Not a chained attribute — fall through to the generic call paths.
      }

      // Shape 3: detached chain segment — leading_dot_expression whose only
      // named child is a bare identifier; its arguments sit in the NEXT
      // sibling statement as a parenthesized_expression.
      if (node.type === 'leading_dot_expression') {
        const only = node.namedChildCount === 1 ? node.namedChild(0) : null;
        if (only && only.type === 'identifier') {
          emitAttr(only);
          if (/^on[A-Z]/.test(getNodeText(only, this.source))) {
            const stmt = node.parent; // expression_statement
            const nextStmt = stmt?.nextNamedSibling;
            const paren = nextStmt?.namedChild(0);
            if (paren?.type === 'parenthesized_expression') {
              emitThisHandlers(paren);
            }
          }
        }
        // The proper form (child is a call_expression chain, as inside
        // `@Extend` bodies) needs nothing here — the walker descends into it
        // and the inner call_expressions take the paths above.
        return;
      }
    }

    // Get the function/method being called
    let calleeName = '';
    // Where the call's reference sits: the call itself, or the callee an
    // `await` was peeled off (`await f<T>(x)` starts at `await`; the call to
    // `f` starts where `f` does, as in `await f(x)`).
    let refStart = node.startPosition;

    // Java/Kotlin method_invocation has 'object' + 'name' fields instead of 'function'
    // PHP member_call_expression has 'object' + 'name', scoped_call_expression has 'scope' + 'name'
    const nameField = getChildByField(node, 'name');
    const objectField = getChildByField(node, 'object') || getChildByField(node, 'scope');

    if (nameField && objectField && (node.type === 'method_invocation' || node.type === 'member_call_expression' || node.type === 'scoped_call_expression')) {
      // Method call with explicit receiver: receiver.method() / $receiver->method() / ClassName::method()
      const methodName = getNodeText(nameField, this.source);
      // Java `this.userbo.toLogin2()` parses as method_invocation(object=field_access(this, userbo)).
      // Without unwrapping, receiverName is `this.userbo` and the name-matcher's
      // single-dot receiver regex fails. Pull out the immediate field after `this.`
      // so the receiver is the field name (`userbo`), which the resolver can then
      // look up in the enclosing class's field declarations.
      // PHP static-factory fluent chain: `Cls::for($x)->method()` — the receiver
      // is itself a static call, so resolution must infer the method's class
      // from what `Cls::for` RETURNS (its `: self` / `: static` / `: Type`),
      // #608 (mirrors the C++ chain fix in #645). Encode `<Cls::factory>().<method>`;
      // the `().` marker lets the PHP resolver split it. The receiver text
      // (`Cls::for('x')`) carries the args, so without this it degrades to an
      // unresolvable string and the call edge is dropped.
      if (methodName && this.language === 'php' && objectField.type === 'scoped_call_expression') {
        const innerScope = getChildByField(objectField, 'scope');
        const innerName = getChildByField(objectField, 'name');
        if (innerScope && innerName) {
          calleeName = `${getNodeText(innerScope, this.source)}::${getNodeText(innerName, this.source)}().${methodName}`;
        } else {
          calleeName = methodName;
        }
        if (calleeName) {
          this.unresolvedReferences.push({
            fromNodeId: callerId,
            referenceName: calleeName,
            referenceKind: 'calls',
            line: node.startPosition.row + 1,
            column: node.startPosition.column,
          });
        }
        return;
      }

      // Java static-factory / fluent chain: `Foo.getInstance().bar()` — the
      // receiver is itself a method call, so resolution must infer bar's class
      // from what `Foo.getInstance` RETURNS (its declared return type), the
      // #645/#608 mechanism. Encode `<inner-receiver>.<inner-method>().<method>`;
      // the `().` marker lets the Java chain resolver split it, and normalizing to
      // empty parens drops any factory args (`Foo.create(cfg).bar()`) that would
      // otherwise leave a `(cfg)` in the receiver text and break the split.
      if (
        methodName &&
        this.language === 'java' &&
        objectField.type === 'method_invocation'
      ) {
        const innerObj = getChildByField(objectField, 'object');
        const innerName = getChildByField(objectField, 'name');
        if (innerObj && innerName) {
          calleeName = `${getNodeText(innerObj, this.source)}.${getNodeText(innerName, this.source)}().${methodName}`;
          this.unresolvedReferences.push({
            fromNodeId: callerId,
            referenceName: calleeName,
            referenceKind: 'calls',
            line: node.startPosition.row + 1,
            column: node.startPosition.column,
          });
          return;
        }
      }

      let receiverName: string;
      if (objectField.type === 'field_access') {
        const inner = getChildByField(objectField, 'object');
        const fld = getChildByField(objectField, 'field');
        if (inner && fld && (inner.type === 'this' || inner.type === 'this_expression')) {
          receiverName = getNodeText(fld, this.source);
        } else {
          receiverName = getNodeText(objectField, this.source);
        }
      } else {
        receiverName = getNodeText(objectField, this.source);
      }
      // Strip PHP $ prefix from variable names
      receiverName = receiverName.replace(/^\$/, '');

      if (methodName) {
        // Skip self/this/parent/static receivers — they don't aid resolution
        const SKIP_RECEIVERS = new Set(['self', 'this', 'cls', 'super', 'parent', 'static']);
        if (SKIP_RECEIVERS.has(receiverName)) {
          calleeName = methodName;
        } else {
          calleeName = `${receiverName}.${methodName}`;
        }
      }
    } else if (node.type === 'message_expression') {
      // ObjC message expressions emit one `method` field child per selector
      // keyword: `[obj a:1 b:2 c:3]` has three `method=identifier` siblings.
      // Joining them with `:` reconstructs the full selector and matches the
      // multi-part selector names produced by the ObjC method_definition
      // extractor (`extractObjcMethodName` in languages/objc.ts). Without this
      // join, multi-keyword call sites only emitted the first keyword and never
      // resolved to their target methods (e.g. `GET:parameters:headers:...` had
      // zero callers despite obviously being called).
      const methodKeywords: string[] = [];
      for (let i = 0; i < node.namedChildCount; i++) {
        if (node.fieldNameForNamedChild(i) === 'method') {
          const kw = node.namedChild(i);
          if (kw) methodKeywords.push(getNodeText(kw, this.source));
        }
      }
      if (methodKeywords.length > 0) {
        // A selector keyword takes a `:` when it has an argument. A SINGLE
        // keyword can be unary (`[c reset]` → `reset`) OR take one argument
        // (`[c storeImage:k]` → `storeImage:`) — distinguished by whether the
        // message has a `:` token. Without this, every single-argument message
        // (the most common form: `addObject:`, `storeImage:`, …) was named
        // without the colon and never matched its `storeImage:` method.
        let hasColon = false;
        for (const child of childrenOf(node)) {
          if (child.type === ':') { hasColon = true; break; }
        }
        const methodName: string = hasColon
          ? methodKeywords.map((k) => `${k}:`).join('')
          : (methodKeywords[0] as string);
        const receiverField = getChildByField(node, 'receiver');
        const SKIP_RECEIVERS = new Set(['self', 'super']);
        if (receiverField && receiverField.type !== 'message_expression') {
          const receiverName = getNodeText(receiverField, this.source);
          if (receiverName && !SKIP_RECEIVERS.has(receiverName)) {
            calleeName = `${receiverName}.${methodName}`;
            // A CLASS-message receiver (`[SDImageCache alloc]`,
            // `[SDImageCache sharedCache]`) is a capitalized class name. The
            // call resolves the method (`alloc`/`sharedCache`), but the CLASS
            // itself — whose @interface lives in the header — would otherwise
            // never be referenced. Emit a `references` edge to it so a class
            // used only via class messages (alloc/init, singletons, factories)
            // and its header record a dependent.
            if (/^[A-Z][A-Za-z0-9_]*$/.test(receiverName)) {
              this.unresolvedReferences.push({
                fromNodeId: callerId,
                referenceName: receiverName,
                referenceKind: 'references',
                line: receiverField.startPosition.row + 1,
                column: receiverField.startPosition.column,
              });
            }
          } else {
            calleeName = methodName;
          }
        } else if (receiverField && receiverField.type === 'message_expression' && /^\w+$/.test(methodName)) {
          // Chained message send `[[Foo create] doIt]` — the receiver is itself a
          // class message. Recover the inner `Class.selector` and encode
          // `Class.selector().doIt` so resolution infers doIt's class from what
          // `Class.selector` RETURNS (#645/#608). Only a CLASS-factory chain
          // (capitalized inner receiver); a unary outer selector is required
          // because the chain resolver's method part is `\w+` (no `:`). An
          // instance chain (`[[obj foo] bar]`, lowercase inner) stays bare.
          const innerRecv = getChildByField(receiverField, 'receiver');
          const innerRecvName = innerRecv ? getNodeText(innerRecv, this.source) : '';
          if (innerRecv?.type === 'identifier' && /^[A-Z]/.test(innerRecvName)) {
            const innerKw: string[] = [];
            for (let i = 0; i < receiverField.namedChildCount; i++) {
              if (receiverField.fieldNameForNamedChild(i) === 'method') {
                const kw = receiverField.namedChild(i);
                if (kw) innerKw.push(getNodeText(kw, this.source));
              }
            }
            let innerColon = false;
            for (const child of childrenOf(receiverField)) {
              if (child.type === ':') { innerColon = true; break; }
            }
            const innerSelector = innerColon ? innerKw.map((k) => `${k}:`).join('') : innerKw[0];
            calleeName = innerSelector ? `${innerRecvName}.${innerSelector}().${methodName}` : methodName;
          } else {
            calleeName = methodName;
          }
        } else {
          calleeName = methodName;
        }
      }
    } else {
      let func = getChildByField(node, 'function') || node.namedChild(0);
      if (func && (this.language === 'typescript' || this.language === 'tsx' || this.language === 'arkts')) {
        const peeled = peelTsPrefixedCallee(func);
        if (peeled !== func) refStart = peeled.startPosition;
        func = peeled;
      }

      let swiftStart: SyntaxNode | undefined;
      let swiftProperty: SyntaxNode | null = null;
      if (func && this.language === 'swift') {
        // `-(a + b)`: an operator token applied to a parenthesized value
        // leaves the call with no callee node, only its arguments — which
        // must not be read as a callee name. (`!(x)` keeps its `bang` callee:
        // a project may declare a `prefix func !` for its own types.)
        // Mirrored in the kernel's extract_call (swift.rs).
        if (func.type === 'call_suffix') return;
        swiftStart = this.swiftCallStart(node).start;
        refStart = swiftStart.startPosition;
        func = swiftCallTarget(func, this.source);
        if (!func) return;
        // A tuple position names no function, even in (pair().0)(seed()).
        // Look through grouped operators for the numeric suffix in (-pair().0)().
        // The walker visits the receiver and arguments separately.
        const target = func.type === 'tuple_expression' ? swiftGroupedTarget(func, this.source) : func;
        if (target.type === 'navigation_expression') {
          const suffix = getChildByField(target, 'suffix');
          const member = suffix && getChildByField(suffix, 'suffix');
          if (member?.type === 'integer_literal') return;
          swiftProperty = member?.type === 'simple_identifier' ? member : suffix;
        }
      }

      // A Rust turbofish — `s.get::<u32>()`, `helper::<u8>()`,
      // `Store::with_capacity::<u8>(1)` — calls the function it wraps: its type
      // arguments are no part of the callee's name, which stayed in the ref
      // (`s.get::<u32>`) and resolved through no strategy. Mirrored in the
      // kernel's extract_call (rustlang.rs).
      if (func && this.language === 'rust' && func.type === 'generic_function') {
        func = getChildByField(func, 'function') ?? func;
      }

      // C++ explicit operator call `a.operator+(b)` / `p->operator+(b)` (#1247):
      // tree-sitter-cpp can't parse an operator_name in field position, so the
      // callee is NOT a field_expression — the call_expression carries
      // `function: <receiver>` plus an ERROR child wrapping the operator_name.
      // Reading the function field alone yields just the receiver (`a`), an
      // unresolvable ref. Recover `<receiver>.operator+` so it resolves like any
      // other member call (matchMethodCall admits the operator method part).
      // The infix forms `a + b` / `a[i]` need receiver type inference and are
      // tracked separately (#1258).
      if (this.language === 'cpp' && func) {
        let operatorName = '';
        for (const child of namedChildrenOf(node)) {
          if (child?.type !== 'ERROR') continue;
          const op = child.namedChildren.find((c: SyntaxNode) => c.type === 'operator_name');
          if (op) { operatorName = getNodeText(op, this.source); break; }
        }
        if (operatorName) {
          // Call sites may space the symbolic name (nlohmann/json's
          // `it.operator * ()`, `other.operator < (*this)`) while definitions
          // index compact (`operator*`) — normalize so they match. The word
          // forms (`operator new`) keep their space.
          const sym = operatorName.slice('operator'.length).trim();
          if (/^[^\w\s]/.test(sym)) operatorName = `operator${sym.replace(/\s+/g, '')}`;
          // `->` receivers resolve identically to `.` ones. A receiver that
          // isn't a simple identifier/member chain (`(*it)`, a call result, …)
          // can't aid type inference, and a bare operator name would fall
          // through to exact-name matching — which GUESSES among the many
          // same-named operators (on nlohmann/json it linked a std::map
          // `object->operator[]` call to an unrelated in-repo operator[]).
          // Drop the ref: a silent miss, never a wrong edge. `this->` keeps
          // the bare name, matching how `this.method()` calls are emitted —
          // the target is on the enclosing class, where exact-name's same-file
          // preference is reliable.
          const receiver = getNodeText(func, this.source).replace(/->/g, '.').replace(/\s+/g, '');
          if (receiver !== 'this' && !/^[A-Za-z_][\w.]*$/.test(receiver)) return;
          const calleeName = receiver === 'this' ? operatorName : `${receiver}.${operatorName}`;
          this.unresolvedReferences.push({
            fromNodeId: callerId,
            referenceName: calleeName,
            referenceKind: 'calls',
            line: node.startPosition.row + 1,
            column: node.startPosition.column,
          });
          return;
        }
      }

      if (func) {
        if (func.type === 'member_expression' || func.type === 'attribute' || func.type === 'selector_expression' || func.type === 'navigation_expression' || func.type === 'field_expression') {
          // Method call: obj.method() or obj.field.method()
          // Go uses selector_expression with 'field', JS/TS uses member_expression with 'property'
          // Kotlin uses navigation_expression with navigation_suffix > simple_identifier
          // C/C++ use field_expression for both `obj.method()` and `ptr->method()`
          // In Swift a comment before the dot can occupy namedChild(1).
          const swiftNav = this.language === 'swift' && func.type === 'navigation_expression';
          let property = swiftNav ? swiftProperty
            : getChildByField(func, 'property') || getChildByField(func, 'field');
          if (!swiftNav && !property) {
            const child1 = func.namedChild(1);
            // Kotlin: navigation_suffix wraps the method name — extract simple_identifier from it
            if (child1?.type === 'navigation_suffix') {
              property = child1.namedChildren.find((c: SyntaxNode) => c.type === 'simple_identifier') ?? child1;
            } else {
              property = child1;
            }
          }
          if (property) {
            const methodName = getNodeText(property, this.source);
            if (swiftNav && !methodName) return; // Missing identifier on an incomplete call.
            // Include receiver name for qualified resolution (e.g., console.print → "console.print")
            // This helps the resolver distinguish method calls from bare function calls
            // (e.g., Python's console.print() vs builtin print())
            // Skip self/this/cls as they don't aid resolution
            const rawReceiver = swiftNav ? getChildByField(func, 'target')
              : getChildByField(func, 'object') ||
              getChildByField(func, 'operand') ||
              getChildByField(func, 'argument') ||
              func.namedChild(0);
            // TS/JS: look through wrappers that keep the receiver the same
            // object (`(x).m()`, `x!.m()`, `(x as T).m()`, `(await f()).m()`),
            // so the branches below see the identifier / call / chain the
            // call is really made on. Swift: through a prefix operator, `try`
            // and `await` (`(!store).contains(x)`, `(try! A()).b()`).
            const receiver = rawReceiver && TS_JS_CHAIN_LANGUAGES.has(this.language)
              ? peelTsJsReceiver(rawReceiver)
              : rawReceiver && this.language === 'swift'
                ? swiftCallTarget(rawReceiver, this.source)
                : rawReceiver;
            // `this.<field>[]` / `this.<name>` of a subscript receiver, set by its branch below.
            let thisSubscript: string | null = null;
            // A LITERAL receiver — `", ".join(...)`, `"x".toUpperCase()`,
            // `5.times`, `[].concat(...)` — calls a builtin of the literal's
            // type, never a project symbol. The bare-name fallback below let
            // these exact-match an unrelated same-named project function
            // (`", ".join` bound to a local `join` defined inside a DIFFERENT
            // function, #1230). Emit nothing: a silent miss, never a wrong
            // edge. Nested calls in the arguments are visited independently.
            if (receiver && LITERAL_RECEIVER_TYPES.has(receiver.type)) {
              return;
            }
            const SKIP_RECEIVERS = new Set(['self', 'this', 'cls', 'super']);
            let constructed: string | null = null;
            let rustChain: string | null = null;
            if (receiver && (receiver.type === 'identifier' || receiver.type === 'simple_identifier' || receiver.type === 'field_identifier')) {
              const receiverName = getNodeText(receiver, this.source);
              if (!SKIP_RECEIVERS.has(receiverName)) {
                calleeName = `${receiverName}.${methodName}`;
              } else {
                calleeName = methodName;
              }
            } else if (this.language === 'rust' && receiver && receiver.type === 'self') {
              // Rust `self.method()`. Keep the `self.` prefix, exactly as the
              // field shape below does (#1585): the resolver reads the owner
              // off the CALLING method's qualified name and resolves the
              // method on that type. Collapsing to the bare method name handed
              // the resolver a name with no owner, which it then matched among
              // all same-named methods by file proximity — so `self.reset()`
              // inside `impl Target` landed on a `Decoy::reset` that happened
              // to sit nearer, with nothing in the edge to show it was a guess
              // (#1861). Mirrored in the kernel's extract_call (rustlang.rs).
              calleeName = `self.${methodName}`;
            } else if (
              this.language === 'rust' &&
              receiver &&
              receiver.type === 'field_expression' &&
              getChildByField(receiver, 'value')?.type === 'self' &&
              getChildByField(receiver, 'field')?.type === 'field_identifier'
            ) {
              // Rust `self.<field>.<method>()` — a call through a field of the
              // enclosing type (#1585). Keep the `self.` prefix: the resolver
              // recognizes the shape, reads the field's declared type off the
              // owner struct's declaration, and resolves the method on THAT
              // type — or leaves the ref unresolved when the type is external
              // or unknown. Previously this collapsed to the bare method name,
              // which exact-matched whichever same-named method was nearest —
              // often the calling method itself, a self-edge not in the source.
              // Mirrored in the kernel's extract_call (rustlang.rs).
              const fieldName = getNodeText(getChildByField(receiver, 'field')!, this.source);
              calleeName = `self.${fieldName}.${methodName}`;
            } else if (this.language === 'rust' && receiver && (rustChain = rustReceiverChain(receiver, this.source)) !== null) {
              // Rust call on a longer chain of fields and method calls —
              // `self.services.store.put()`, `self.store().put()`,
              // `vis.map.get()`, split over lines by rustfmt or not (#2836).
              // Keep the chain, calls written `name()`: the bare method name
              // this used to emit said nothing of which value the call is
              // made on. The resolver reads the receiver where the call is
              // written. Parenthesized receivers, `?`, `.await` and a path's
              // call (`Foo::new().a().b()`) keep the bare name. Mirrored in
              // the kernel's extract_call (rustlang.rs).
              calleeName = `${rustChain}.${methodName}`;
            } else if (
              this.language === 'go' &&
              receiver &&
              receiver.type === 'call_expression' &&
              getChildByField(receiver, 'function')?.type === 'identifier' &&
              GO_TYPED_BUILTINS.has(getNodeText(getChildByField(receiver, 'function')!, this.source))
            ) {
              // Go call on what a builtin hands back — `new(Route).Host("x")`,
              // `make(Set).Add(k)`, `append(list, x).Len()`. These are no
              // package factories: the `new().Host` the factory branch below
              // encoded dropped the type, and the method went to whichever
              // `Host` sat nearest (#3237). `new` and `make` keep the named type
              // they write (`new(Route).Host`, `make(pkg.Set).Add`); any other
              // builtin call keeps the bare name, whose receiver the resolver
              // reads where the call is written, as it reads `(&Route{}).Host()`.
              // Mirrored in the kernel's extract_call (go.rs).
              const builtin = getNodeText(getChildByField(receiver, 'function')!, this.source);
              const written = builtin === 'append' ? null : goBuiltinNamedType(receiver, this.source);
              calleeName = written ? `${builtin}(${written}).${methodName}` : methodName;
            } else if (
              (this.language === 'cpp' ||
                this.language === 'c' ||
                this.language === 'kotlin' ||
                this.language === 'swift' ||
                this.language === 'rust' ||
                this.language === 'go' ||
                this.language === 'scala') &&
              receiver &&
              receiver.type === 'call_expression'
            ) {
              // Receiver that is itself a call — `Foo::instance().bar()`,
              // `openSession()->run()`, `mgr.view().render()` (C/C++),
              // `Foo.getInstance().bar()` (Kotlin) / `Foo.make().draw()` (Swift),
              // `Foo::new().bar()` (Rust), or `New().Method()` (Go). Keep the inner
              // call so resolution can infer bar()'s class from what the inner call
              // RETURNS (#645/#608). Encode as `<innerCallee>().<method>`; the `().`
              // marker never appears in an ordinary ref, so the resolver can detect
              // and split it. Other languages keep the bare-name behavior below.
              let innerCallee: string;
              let reencode: boolean;
              if (this.language === 'kotlin' || this.language === 'swift') {
                // tree-sitter-kotlin/swift expose the inner callee as the
                // call_expression's first named child (a navigation_expression
                // `Foo.getInstance`, or a bare identifier for a free/constructor call).
                const innerNav = receiver.namedChild(0);
                // Swift: without a `try`/`await`/prefix operator on its left
                // edge (`try! Foo.make().bar().baz()`).
                const innerText = !innerNav ? ''
                  : this.language === 'swift' ? this.swiftUnwrappedText(innerNav)
                  : getNodeText(innerNav, this.source);
                innerCallee = innerText.replace(/\s+/g, '');
                // Only re-encode a CLASS / companion-factory / constructor chain,
                // whose receiver chain starts with a capitalized type
                // (`Foo.getInstance().bar()`, `Foo().bar()`). An instance chain
                // (`list.filter{}.map{}`) has a lowercase receiver whose type we
                // can't recover here — re-encoding it would only drop the edge (no
                // chain resolution, no bare-name fallback), regressing recall in
                // fluent codebases. Leave those to the bare-name path.
                reencode = /^[A-Z]/.test(innerCallee);
              } else {
                let innerFn = getChildByField(receiver, 'function');
                // Rust: the inner call's turbofish is no part of its name either
                // (`Foo::create::<T>().run()`, `Vec::<u8>::new().len()`).
                if (this.language === 'rust' && innerFn?.type === 'generic_function') {
                  innerFn = getChildByField(innerFn, 'function') ?? innerFn;
                }
                innerCallee = innerFn
                  ? getNodeText(innerFn, this.source).replace(/->/g, '.').replace(/\s+/g, '')
                  : '';
                if (this.language === 'rust') innerCallee = stripRustTurbofish(innerCallee);
                // Rust: only re-encode an associated-function chain
                // (`Foo::new().bar()`), whose inner callee is a path/`scoped_identifier`.
                // Go: only a bare package-level factory chain (`New().Method()`),
                // whose inner callee is an `identifier`. An instance chain
                // (`x.foo().bar()` Rust, `obj.Method().Other()` Go) keeps bare-name —
                // the resolver can't recover a variable's type, so re-encoding would
                // only drop the edge. C/C++ re-encode any inner.
                if (this.language === 'rust') reencode = innerFn?.type === 'scoped_identifier';
                else if (this.language === 'go') reencode = innerFn?.type === 'identifier';
                // Scala: only a companion-factory / case-class-apply chain whose
                // receiver chain starts with a capitalized type (`Foo.create().bar()`,
                // `Foo(args).bar()`). An instance chain (`list.map().filter()`) has a
                // lowercase receiver whose type we can't recover — leave it bare.
                else if (this.language === 'scala') reencode = /^[A-Z]/.test(innerCallee);
                else reencode = !!innerCallee;
              }
              calleeName = reencode ? `${innerCallee}().${methodName}` : methodName;
            } else if (
              this.language === 'swift' &&
              receiver &&
              receiver.type === 'navigation_expression' &&
              SWIFT_TYPE_PATH_RECEIVER.test(this.swiftUnwrappedText(receiver).replace(/\s+/g, ''))
            ) {
              // Swift call through a type path — `API.PackageController.GetRoute.query(on:)`,
              // on one line or split before the `.query`. Keep the path: the
              // bare method name this used to emit exact-matched whichever
              // type's `query` came first (every route in a Vapor app has one).
              // The resolver finds the member on the type the path names, or
              // leaves the call unresolved. An instance chain (`self.store.load()`,
              // `viewModel.state.reset()`) is not a type path and stays bare. A
              // prefix operator on the path's head is not part of it
              // (`!Settings.Defaults.isOn()`). Mirrored in the kernel's
              // extract_call (swift.rs).
              calleeName = `${this.swiftUnwrappedText(receiver).replace(/\s+/g, '')}.${methodName}`;
            } else if (this.language === 'cfscript' && receiver && (constructed = cfmlConstructedComponent(receiver, this.source))) {
              // CFML call on the component the receiver constructs —
              // `createObject("component", "a.b.Batch").init()`, `new
              // a.b.Batch().init()` (#2652). Encode `<component>().<method>`:
              // the resolver finds the component as `new`/`extends` do and the
              // method on it, or nothing. The bare `init` this used to emit
              // matched whichever component's `init` came first.
              calleeName = `${constructed}().${methodName}`;
            } else if (
              this.language === 'cfscript' &&
              receiver &&
              receiver.type === 'member_expression' &&
              /^(variables|this|local|arguments)\.[A-Za-z_][\w]*$/i.test(getNodeText(receiver, this.source))
            ) {
              // CFML scope-prefixed member call — `variables.svc.save()` /
              // `arguments.svc.save()`: the receiver is a component field,
              // injected property, or typed argument reached through one of
              // CFML's file-local scopes. Keep the full receiver chain so
              // resolution can strip the scope prefix and infer the field's
              // component type from its declaration (#1108). Gated to these
              // scope keywords: such calls previously emitted a bare method
              // name, which either failed to resolve or resolved ambiguously.
              calleeName = `${getNodeText(receiver, this.source)}.${methodName}`;
            } else if (
              (this.language === 'typescript' ||
                this.language === 'javascript' ||
                this.language === 'tsx' ||
                this.language === 'jsx') &&
              receiver &&
              receiver.type === 'member_expression' &&
              getChildByField(receiver, 'object')?.type === 'this' &&
              THIS_FIELD_PROPERTY_TYPES.has(getChildByField(receiver, 'property')?.type ?? '')
            ) {
              // TS/JS call through a field of the enclosing class —
              // `this.mailer.send()` (#1496). Keep the `this.<field>` prefix:
              // the resolver reads the field's declared type off the class's
              // own declaration (`private mailer: Mailer`, `mailer = new
              // Mailer()`) and resolves the method on THAT type — or leaves the
              // ref unresolved when the type is external or unknown. Previously
              // this collapsed to the bare method name, which exact-matched
              // whichever same-named method was nearest — the calling method
              // itself when the two share a name, a self-edge not in the
              // source. Same discipline as Rust's `self.<field>` (#1585).
              // Mirrored in the kernel's extract_call (tsjs/extractors.rs).
              // An ES private field (`this.#items.add()`) is the same shape;
              // its name keeps the `#` (#1987).
              const fieldName = getNodeText(getChildByField(receiver, 'property')!, this.source);
              calleeName = `this.${fieldName}.${methodName}`;
            } else if (
              TS_JS_CHAIN_LANGUAGES.has(this.language) &&
              receiver &&
              (thisSubscript = tsThisSubscriptReceiver(receiver, this.source)) !== null
            ) {
              // An element of a field of the enclosing class —
              // `this.listeners[type].push()`, `this.items[0].save()` — kept
              // as `this.<field>[].<method>`: the resolver reads the element
              // type off the field's declaration (`Item[]`, `Record<K, V>`)
              // or leaves it unresolved. `this['svc'].start()` is the field
              // itself. Mirrored in the kernel's extract_call.
              calleeName = `${thisSubscript}.${methodName}`;
            } else if (
              (this.language === 'typescript' ||
                this.language === 'javascript' ||
                this.language === 'tsx' ||
                this.language === 'jsx' ||
                this.language === 'python') &&
              receiver &&
              (receiver.type === 'call_expression' || receiver.type === 'call')
            ) {
              // Receiver that is itself a call — `d.setdefault(k, []).append(v)`,
              // `make().run()`, `res.json().data` (#1683). The bare method name
              // this used to emit exact-matched any top-level project symbol of
              // that name and fabricated a call edge from an unrelated function
              // (`append`, `get`, `run`…). Keep the inner callee, encoded as
              // `<inner>().<method>` like the Java/Kotlin/C++ chains: the
              // marker never appears in an ordinary ref, so nothing name-matches
              // it, and a chain resolver can later infer the receiver's type
              // from what the inner call returns. An inner callee that is not a
              // plain name or member chain (`(await x)()`, `arr[0]()`) has no
              // static receiver at all — emit nothing: a silent miss, never a
              // wrong edge. The inner call is visited on its own either way.
              // Mirrored in the kernel (tsjs/extractors.rs, python.rs).
              let innerFn = getChildByField(receiver, 'function');
              if (innerFn && (this.language === 'typescript' || this.language === 'tsx')) innerFn = peelTsPrefixedCallee(innerFn);
              const innerCallee = innerFn ? getNodeText(innerFn, this.source).replace(/\s+/g, '') : '';
              if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(innerCallee)) return;
              calleeName = `${innerCallee}().${methodName}`;
            } else if (
              this.language === 'go' &&
              receiver &&
              receiver.type === 'selector_expression' &&
              /^[A-Za-z_]\w*\.[A-Za-z_]\w*$/.test(getNodeText(receiver, this.source).replace(/\s+/g, ''))
            ) {
              // Go 2-hop field chain `target.conn.Exec(...)`: keep the
              // receiver chain so resolution can infer `conn`'s declared type
              // from the Target struct. Previously this emitted the bare
              // method name, and when the field's type is EXTERNAL (sql.DB)
              // the bare name exact-matched an unrelated same-named local
              // method — a fabricated internal dependency (#1276). Chained
              // Go receivers resolve strictly via validated field-hop
              // inference (see matchGoFieldChainCall) or stay unresolved.
              calleeName = `${getNodeText(receiver, this.source).replace(/\s+/g, '')}.${methodName}`;
            } else if (
              this.language === 'kotlin' &&
              receiver &&
              receiver.type === 'navigation_expression' &&
              KOTLIN_RECEIVER_CHAIN.test(getNodeText(receiver, this.source).replace(/\s+/g, '').replace(/\?\./g, '.'))
            ) {
              // Kotlin call through a receiver chain — `engine.pump.drain()`,
              // `this.engine.drain()`, `a?.b?.c()`. Keep the chain: the
              // resolver types it segment by segment through the properties'
              // declared types and resolves the method on that type, leaves a
              // library type unresolved, and resolves an untyped chain as the
              // bare method name this used to emit. Mirrored in the kernel's
              // extract_call (kotlin.rs).
              const chain = getNodeText(receiver, this.source).replace(/\s+/g, '').replace(/\?\./g, '.');
              calleeName = `${chain}.${methodName}`;
            } else if (
              TS_JS_CHAIN_LANGUAGES.has(this.language) &&
              receiver &&
              TS_JS_CHAIN_RECEIVER_TYPES.has(receiver.type) &&
              isUnresolvedTsJsChain(receiver, this.source)
            ) {
              // Keep the source call for effect reporting, but never collapse
              // it to a guessed method. The resolver only lets frameworks
              // with receiver evidence handle these qualified chains.
              const chain = getNodeText(func, this.source).replace(/\s+/g, '').replace(/\?\./g, '.');
              if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){2,}$/.test(chain)) return;
              calleeName = chain;
            } else if (TS_JS_CHAIN_LANGUAGES.has(this.language) && receiver?.type === 'new_expression') {
              // Constructor receiver — `new Runner().run()`, `new RegExp(p).exec(s)`.
              // The class is written at the call, so keep it: `new Runner().run`
              // tells the resolver the receiver is an INSTANCE of `Runner`, and
              // the method resolves on that class (or a supertype) or nowhere —
              // a built-in or external class has no project method to bind to.
              // The bare method name this used to emit exact-matched any
              // same-named project method (`new RegExp(p).exec()` onto a
              // database wrapper's `exec`). A constructor that is not a plain
              // name or member chain (`new (f())().m()`) emits nothing.
              // Mirrored in the kernel's extract_call (tsjs/extractors.rs).
              const ctor = getChildByField(receiver, 'constructor');
              const ctorName = ctor ? getNodeText(ctor, this.source).replace(/\s+/g, '') : '';
              if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(ctorName)) return;
              // `new this.constructor().copy(this)`, a static `new this().init()`:
              // an instance of the enclosing class, which no name is written for,
              // keeps the bare method name, as a call on `this` does.
              calleeName = ctorName === 'this' || ctorName === 'this.constructor' ? methodName : `new ${ctorName}().${methodName}`;
            } else if (
              TS_JS_CHAIN_LANGUAGES.has(this.language) &&
              receiver &&
              !keepsBareTsJsReceiver(receiver, this.source)
            ) {
              // Any other TS/JS receiver is an expression with no static
              // type here — `(a ?? b).map()`, `f().list.map()`,
              // `arr[0].run()`, `this.a.b[k].run()`, `(() => {}).call()`. The bare method name this
              // used to emit exact-matched whichever project method shared the
              // name (`(await list()).map()` onto an adapter class's `map`).
              // Emit nothing: a silent miss, never a wrong edge. Mirrored in
              // the kernel's extract_call (tsjs/extractors.rs).
              return;
            } else if (this.language === 'python' && receiver) {
              // Any receiver shape the branches above do not claim — attribute
              // chain (`self.data.append`) and subscript (`d[k].append`). The
              // call-chain shape (`rows.setdefault(k, []).append(x)`) is taken
              // by the `<inner>().<method>` branch above (#1748), which runs
              // first. These previously fell through to a bare methodName. A
              // bare name matching a common
              // list/dict/str method (`append`, `get`, `update`, ...) can exact-match
              // an unrelated top-level project function sharing that name, fabricating
              // a call edge (#66, same class as #1230/#1276). Keep the receiver's
              // source text as a qualifier so the ref can only resolve through
              // import/module-member resolution, never the bare-name fallback; an
              // unresolvable qualifier is a silent miss, never a wrong edge.
              const receiverText = getNodeText(receiver, this.source).replace(/\s+/g, ' ').trim();
              calleeName = receiverText ? `${receiverText}.${methodName}` : methodName;
            } else {
              calleeName = methodName;
            }
          }
        } else if (
          this.language === 'swift' && func.type === 'prefix_expression' &&
          getChildByField(func, 'operation')?.type === '.' && !func.hasError
        ) {
          // An implicit member keeps its dot, even in `. /* note */ make()`.
          const target = getChildByField(func, 'target');
          calleeName = target?.type === 'simple_identifier'
            ? `.${getNodeText(target, this.source)}`
            : getNodeText(func, this.source);
        } else if (func.type === 'scoped_identifier' || func.type === 'scoped_call_expression') {
          // Scoped call: Module::function(); a Rust path's turbofish is no
          // part of the name (`Vec::<u8>::with_capacity` → `Vec::with_capacity`).
          calleeName = this.language === 'rust' ? stripRustTurbofish(getNodeText(func, this.source)) : getNodeText(func, this.source);
        } else if (this.language === 'csharp' && func.type === 'member_access_expression') {
          // C# member call `recv.Method(...)`. When the receiver is itself a call
          // — a chained factory `Foo.Create(args).Bar()` — encode `inner().Bar`
          // with normalized empty parens so resolution can infer Bar's class from
          // what `Foo.Create` RETURNS (#645/#608). A non-call receiver keeps the
          // full member-access text (the existing `recv.Method` behavior).
          const recv = getChildByField(func, 'expression');
          const nameNode = getChildByField(func, 'name');
          const methodName = nameNode ? getNodeText(nameNode, this.source) : '';
          if (recv && recv.type === 'invocation_expression' && methodName) {
            const innerFunc = getChildByField(recv, 'function');
            const innerCallee = innerFunc ? getNodeText(innerFunc, this.source).replace(/\s+/g, '') : '';
            calleeName = innerCallee ? `${innerCallee}().${methodName}` : methodName;
          } else {
            calleeName = getNodeText(func, this.source);
          }
        } else if (TS_JS_CHAIN_LANGUAGES.has(this.language)) {
          // A callee that names nothing — a call, a function, a subscript —
          // is no reference: a silent miss, never a name no symbol has. A
          // curried call's inner call is visited on its own. Mirrored in the
          // kernel's extract_call (tsjs/extractors.rs callee_name_of).
          const named = tsJsCalleeName(func, this.source);
          if (named === null) return;
          calleeName = named.name;
          refStart = named.at.startPosition;
        } else if (swiftStart && swiftStart.startIndex > func.startIndex) {
          // The raw callee of `x + supplier()()` is just `supplier()`.
          calleeName = this.source.substring(swiftStart.startIndex, func.endIndex);
        } else {
          calleeName = getNodeText(func, this.source);
        }
      }
    }

    // C# null-conditional and null-forgiving receivers — `_maybe?.Send()`,
    // `_maybe!.Send()`, `a?.B()?.Send()` — call the member a plain `.` does.
    // The raw text kept the `?`/`!`, which no receiver rule reads, so every
    // such call went unlinked (#2906). Spell the chain with plain dots.
    // Mirrored in the kernel's extract_call (csharp.rs).
    // So are the type arguments it ends in no part of its name (#4089).
    if (calleeName && this.language === 'csharp') calleeName = stripCsharpTypeArgs(calleeName.replace(/[?!]\./g, '.'));

    // Parenthesized type conversions — Go `(*T)(x)` / `(T)(x)` (and a
    // parenthesized callee generally) parse as a call whose "function" is a
    // parenthesized type/expression, so the callee text is the un-resolvable
    // literal `(*T)`. Normalize to the inner name so it resolves to `T` (a real
    // dependency on the converted-to type) instead of dropping on the floor.
    if (calleeName) {
      const conv = calleeName.match(PAREN_CALLEE);
      if (conv && conv[1]) calleeName = conv[1];
    }

    // C/C++ templated callees — a direct templated call (`fn<T, 256>(args)`,
    // the shape every CUDA kernel-launch site takes once its `<<<…>>>` config
    // is blanked) or a qualified one (`ns::fn<T>(args)`) — carry template
    // arguments in the callee text, which can never match the bare name the
    // function was DEFINED as, so the call edge silently never resolves. Strip
    // them: the same normalization base-class `extends` refs already get
    // (#1043). `operator<`/`operator<<` callees are excluded — their `<` is the
    // operator itself, not a template-argument list.
    if (
      calleeName &&
      calleeName.includes('<') &&
      (this.language === 'cpp' || this.language === 'c') &&
      !calleeName.includes('operator')
    ) {
      calleeName = stripCppTemplateArgs(calleeName);
    }

    // C++ call/launch through a local function pointer: `auto kernel =
    // &flash_fwd_kernel<…>; … kernel<<<grid, block>>>(params);` — the callee
    // is an unresolvable local name. When the same enclosing symbol bound the
    // local from `&fn` (each branch assignment counts), emit the call against
    // every recorded target instead of the local.
    if (calleeName && this.language === 'cpp' && /^[A-Za-z_]\w*$/.test(calleeName)) {
      const targets = this.cppLocalFnPtrs.get(callerId)?.get(calleeName);
      if (targets && targets.size > 0) {
        for (const target of targets) {
          this.unresolvedReferences.push({
            fromNodeId: callerId,
            referenceName: target,
            referenceKind: 'calls',
            line: node.startPosition.row + 1,
            column: node.startPosition.column,
          });
        }
        return;
      }
    }

    if (calleeName) {
      this.unresolvedReferences.push({
        fromNodeId: callerId,
        referenceName: calleeName,
        referenceKind: 'calls',
        line: refStart.row + 1,
        column: refStart.column,
      });
    }
  }

  /**
   * `new Foo(...)` / `Foo::new(...)` / object_creation_expression —
   * emit an `instantiates` reference to the class name. The resolver
   * then links it to the class node, producing the `instantiates`
   * edge that powers "what creates instances of X" queries.
   *
   * Children are still walked so nested calls inside the constructor
   * arguments (`new Foo(bar())`) get their own `calls` references.
   */
  /**
   * VB.NET `New Invoice(1)` is syntactically ambiguous between constructing
   * Invoice with an argument and allocating an Invoice array of bound 1; the
   * grammar parses the parenthesized form as array_creation_expression. A
   * user-defined type with no `{...}` array initializer is overwhelmingly a
   * constructor call, so treat it as an instantiation. Predefined element
   * types (`New Byte(1023)`) and brace-initialized forms stay arrays.
   */
  private isVbnetConstructorShapedArrayCreation(node: SyntaxNode): boolean {
    if (this.language !== 'vbnet' || node.type !== 'array_creation_expression') return false;
    const typeNode = getChildByField(node, 'type');
    if (!typeNode || typeNode.type === 'predefined_type' || typeNode.type === 'array_type') return false;
    for (const child of node.namedChildren) {
      if (child?.type === 'array_initializer') return false;
    }
    return true;
  }

  private extractInstantiation(node: SyntaxNode): void {
    if (this.cfmlQueryBounds && !this.withinCfmlQueryExpression(node)) return;
    if (this.nodeStack.length === 0) return;
    const fromId = this.nodeStack[this.nodeStack.length - 1];
    if (!fromId) return;

    // The class name is in the `constructor`/`type`/first-named-child
    // depending on grammar.
    const ctor =
      getChildByField(node, 'constructor') ||
      getChildByField(node, 'type') ||
      getChildByField(node, 'name') ||
      node.namedChild(0);
    if (!ctor) return;

    // Go composite literals: `Widget{...}` (same package) and `pkga.Widget{...}`
    // (cross-package). Only a directly-named struct type is a meaningful
    // instantiation target — skip slice/map/array literals (`[]T{}`,
    // `map[K]V{}`) whose `type` field is a composite type, not a named type.
    // Unlike `new ns.Foo()`, KEEP the package qualifier (`pkga.Widget`) so the
    // Go cross-package resolver can disambiguate it to the right package's type.
    if (node.type === 'composite_literal') {
      if (ctor.type !== 'type_identifier' && ctor.type !== 'qualified_type') return;
      let goType = getNodeText(ctor, this.source).trim();
      const brIdx = goType.indexOf('['); // strip Go generic args: `Box[T]{}` -> `Box`
      if (brIdx > 0) goType = goType.slice(0, brIdx).trim();
      if (goType) {
        this.unresolvedReferences.push({
          fromNodeId: fromId,
          referenceName: goType,
          referenceKind: 'instantiates',
          line: node.startPosition.row + 1,
          column: node.startPosition.column,
        });
      }
      return;
    }

    // Scala: `new Monoid[Int] { ... }` — the constructor is a `generic_type`
    // (or qualified `stable_type_identifier`) using `[...]` type args, which the
    // generic `<...>` strip below misses. Unwrap to the base type name.
    if (node.type === 'instance_expression') {
      const name = scalaBaseTypeName(ctor, this.source);
      if (name) {
        this.unresolvedReferences.push({
          fromNodeId: fromId,
          referenceName: name,
          referenceKind: 'instantiates',
          line: node.startPosition.row + 1,
          column: node.startPosition.column,
        });
      }
      return;
    }

    let className = getNodeText(ctor, this.source);
    // Strip type-argument suffix first: `new Map<K, V>()` would
    // otherwise produce className 'Map<K, V>' (the constructor
    // field is a `generic_type` node) and resolution would fail
    // because no class is named with the angle-bracket suffix.
    const ltIdx = className.indexOf('<');
    if (ltIdx > 0) className = className.slice(0, ltIdx);
    // VB.NET spells generics with parentheses: `New List(Of String)` /
    // `New Dictionary(Of K, V)(cap)` — strip from the `(` so the bare
    // type name is what resolution matches.
    if (this.language === 'vbnet') {
      const parenIdx = className.indexOf('(');
      if (parenIdx > 0) className = className.slice(0, parenIdx);
    }
    // For namespaced/qualified constructors (`new ns.Foo()`,
    // `new ns::Foo()`) keep the trailing identifier — that's what
    // matches a class node in the index.
    const lastDot = Math.max(
      className.lastIndexOf('.'),
      className.lastIndexOf('::')
    );
    if (lastDot >= 0) className = className.slice(lastDot + 1).replace(/^[:.]/, '');
    className = className.trim();

    if (className) {
      this.unresolvedReferences.push({
        fromNodeId: fromId,
        referenceName: className,
        referenceKind: 'instantiates',
        line: node.startPosition.row + 1,
        column: node.startPosition.column,
      });
    }
  }

  /**
   * C++ stack construction — `Calculator calc(0)` / `Widget w{1, 2}` — is
   * call-less construction syntax (#1035); heap `new T(...)` is handled
   * separately by INSTANTIATION_KINDS.
   *
   * The `type` field must be a class-like NAMED type (`type_identifier`,
   * `template_type`, or `qualified_identifier`). Primitives (`int x(0)`),
   * `auto` (`placeholder_type_specifier` — that form always carries a real
   * `call_expression`, already handled), and sized specifiers are excluded —
   * they construct no class. `extern T x;` declares, it constructs nothing.
   *
   * Per declarator:
   *  - a bare `identifier` is default construction (`T item;`) — arity 0;
   *  - an `init_declarator` whose `value` is an `argument_list` (`(args)`) or
   *    `initializer_list` (`{args}`) carries constructor arguments — arity is
   *    the argument count. An array declarator's braces hold ELEMENTS, not
   *    constructor arguments, so each braced element has its own arity;
   *  - pointer / reference / function declarators construct nothing:
   *    `T* p{}` is a null pointer, `T& r{x}` binds a reference, and the
   *    most-vexing-parse `T c();` is a function declaration.
   *
   * `instantiates` (the type) is retained for initialized declarations,
   * preserving the #1035 dependency edges. `calls` (`T::T/arity`, resolved to
   * the constructor by src/resolution/cpp-constructor.ts, #1839) is emitted
   * for every declarator with an arity, default construction included.
   * Mirrored in the kernel (ccpp/mod.rs cpp_stack_constructions).
   */
  private cppStackConstructions(node: SyntaxNode): { instantiates: boolean; arities: number[] } {
    const none = { instantiates: false, arities: [] };
    const typeNode = getChildByField(node, 'type');
    if (
      !typeNode ||
      (typeNode.type !== 'type_identifier' &&
        typeNode.type !== 'template_type' &&
        typeNode.type !== 'qualified_identifier')
    ) {
      return none;
    }
    let instantiates = false;
    const arities: number[] = [];
    for (const child of namedChildrenOf(node)) {
      if (!child) continue;
      if (child.type === 'storage_class_specifier' && getNodeText(child, this.source) === 'extern') return none;
      if (child.type === 'identifier' || child.type === 'array_declarator') {
        if (child.type === 'array_declarator' && !this.cppObjectArray(child)) continue;
        arities.push(0);
        continue;
      }
      if (child.type !== 'init_declarator') continue;
      const declarator = getChildByField(child, 'declarator');
      if (declarator?.type !== 'identifier' && declarator?.type !== 'array_declarator') continue;
      const value = getChildByField(child, 'value');
      if (!value || (value.type !== 'argument_list' && value.type !== 'initializer_list')) continue;
      instantiates = true;
      if (declarator.type === 'identifier') {
        arities.push(value.namedChildren.filter((c) => c.type !== 'comment').length);
      } else if (this.cppObjectArray(declarator)) {
        const dimensions: number[] = [];
        let array: SyntaxNode | null = declarator;
        while (array?.type === 'array_declarator') {
          const size = getChildByField(array, 'size')?.text ?? '';
          dimensions.unshift(/^\d+$/.test(size) && Number.isSafeInteger(Number(size)) ? Number(size) : NaN);
          array = getChildByField(array, 'declarator');
        }
        const elements = (list: SyntaxNode, depth: number): void => {
          const entries = list.namedChildren.filter((c) => c.type !== 'comment');
          let elided = false;
          for (const entry of entries) {
            if (depth + 1 < dimensions.length) {
              if (entry.type === 'initializer_list') elements(entry, depth + 1);
              else elided = true; // Unbraced multidimensional layout needs type information.
            } else {
              arities.push(entry.type === 'initializer_list'
                ? entry.namedChildren.filter((c) => c.type !== 'comment').length : 1);
            }
          }
          if (!elided && (entries.length === 0 || dimensions[depth]! > entries.length)) arities.push(0);
        };
        elements(value, 0);
      }
    }
    return { instantiates, arities };
  }

  private cppObjectArray(node: SyntaxNode): boolean {
    let element = getChildByField(node, 'declarator');
    while (element?.type === 'array_declarator') element = getChildByField(element, 'declarator');
    return element?.type === 'identifier';
  }

  /**
   * Static-member / value-read pass. A type/enum/class used only via a member
   * VALUE — `Enum.value`, `Type.CONST`, `Colors.red`, `Foo::BAR` — recorded no
   * edge, because the body walker only handled CALLS (`Type.method()`). So a
   * type referenced only by an enum value or a static field looked like nothing
   * depended on it (the residual frontier across Dart/Java/C#/Swift/Kotlin/PHP).
   * Emit a `references` edge to the capitalized receiver. Gated to languages
   * where types are Capitalized by convention, and skipped when the access is a
   * call's callee (the call extractor already links the method).
   */
  private extractStaticMemberRef(node: SyntaxNode, knownParent?: SyntaxNode): void {
    if (!STATIC_MEMBER_LANGS.has(this.language)) return;
    if (this.nodeStack.length === 0) return;
    const ownerId = this.nodeStack[this.nodeStack.length - 1];
    if (!ownerId) return;

    // Dart structures member access as an `identifier` + a sibling `selector`,
    // not a single node. A value-read selector (no `argument_part`) whose
    // previous sibling is a capitalized identifier is `Enum.value`.
    if (this.language === 'dart') {
      if (node.type !== 'selector') return;
      if (node.namedChildren.some((c: SyntaxNode) => c.type === 'argument_part')) return;
      // So is `Map` in `List<Map<K, V>>.from(m)` when the grammar split the
      // call into comparisons: the body walker references the call's types.
      if (knownParent?.type === 'relational_expression' && dartMisparsedCtorIn(knownParent, node)) return;
      const prev = dartReceiverOf(node);
      if (prev?.type === 'identifier' && /^[A-Z][A-Za-z0-9_]*$/.test(prev.text)) {
        // `Map` in `x.read<Map<K, V>>(y)` parsed as comparisons is a type
        // argument, which the body walker references as a type.
        const before = knownParent?.type === 'relational_expression' ? prev.previousNamedSibling : null;
        if (before?.type === 'relational_operator' && dartMisparsedGenericCall(before)) return;
        this.pushStaticMemberRef(prev.text, ownerId, prev);
        return;
      }
      // The type a `<…>` follows is referenced as a type, `_Box` and `$Box`
      // in `_Box<T>.named(…)` too, and `Box` after an import prefix in
      // `p.Box<T>.named(…)`.
      const type = dartTypeArgumentsType(node);
      if (type && isDartTypeName(type)) this.pushStaticMemberRef(type.text, ownerId, type);
      return;
    }

    // Rust writes an enum variant as a path: read (`Mode::A`, `mode::Mode::B`,
    // `xs.map(Mode::C)`), matched (`Mode::C(x) =>`, `Mode::D { .. } =>`), or
    // `Self::A` in an impl (#2328). The receiver — the segment before the
    // member — is referenced where it is written, so a `mode::` / `other::`
    // prefix scopes it as it scopes a type annotation, and the resolver keeps it
    // only on an enum that declares the member (an associated const read the
    // same way, `Limits::MAX`, links nothing). A lowercase receiver is a module
    // and a lowercase member a function (`util::take`, `Foo::new`); a call's
    // callee (`Mode::C(1)`) and a struct literal's name are already linked to
    // their member; the prefix of a longer path and a `use` tree name no member.
    // Mirrored by the native kernel's `extract_static_member_ref` — change both.
    if (this.language === 'rust') {
      if (node.type !== 'scoped_identifier' && node.type !== 'scoped_type_identifier') return;
      // Looked up only at a body's root (a `const X: M = M::A;` value).
      const parent = knownParent ?? node.parent;
      if (!parent) return;
      if (node.type === 'scoped_type_identifier' ? parent.type !== 'struct_pattern'
        : RUST_NON_MEMBER_PATH_PARENTS.has(parent.type)) return;
      if (parent.type === 'call_expression' && getChildByField(parent, 'function')?.startIndex === node.startIndex) return;
      const member = getChildByField(node, 'name');
      let recv = getChildByField(node, 'path');
      if (recv?.type === 'scoped_identifier') recv = getChildByField(recv, 'name');
      if (!member || recv?.type !== 'identifier' || !/^[A-Z]/.test(getNodeText(member, this.source))) return;
      let text = getNodeText(recv, this.source);
      if (text === 'Self') text = this.extractor!.getReceiverType?.(node, this.source) ?? '';
      if (/^[A-Z][A-Za-z0-9_]*$/.test(text)) this.pushStaticMemberRef(text, ownerId, recv);
      return;
    }

    if (this.language === 'vbnet') {
      this.extractVbMemberRead(node, knownParent, ownerId);
      return;
    }

    if (!MEMBER_ACCESS_TYPES.has(node.type)) return;

    // Skip `Type.method()` — the access is the callee of a call, already linked.
    const parent = node.parent;
    if (parent && this.extractor!.callTypes.includes(parent.type)) {
      const callee =
        getChildByField(parent, 'function') ??
        getChildByField(parent, 'method') ??
        parent.namedChild(0);
      if (callee && callee.startIndex === node.startIndex) return;
    }

    // The receiver must be a SIMPLE capitalized identifier — `Type.X`, not the
    // nested `a.B.c` (whose own head member-access is visited separately) nor a
    // lowercase `obj.field` / `pkg.func`.
    const rawRecv =
      getChildByField(node, 'object') ??
      getChildByField(node, 'expression') ??
      getChildByField(node, 'scope') ??
      node.namedChild(0);
    if (!rawRecv) return;
    // Swift binds a prefix operator to the head: `!Config.shared.isOn` is
    // `(!Config).shared.isOn`. Mirrored in the kernel (swift.rs).
    const recv = this.language === 'swift' ? peelSwiftCallWrappers(rawRecv, this.source) : rawRecv;
    const t = recv.type;
    if (
      t === 'identifier' || t === 'type_identifier' || t === 'simple_identifier' ||
      t === 'name' || t === 'scoped_type_identifier'
    ) {
      const text = getNodeText(recv, this.source);
      if (/^[A-Z][A-Za-z0-9_]*$/.test(text)) this.pushStaticMemberRef(text, ownerId, recv);
    }
  }

  private pushStaticMemberRef(name: string, ownerId: string, node: SyntaxNode): void {
    this.unresolvedReferences.push({
      fromNodeId: ownerId,
      referenceName: name,
      referenceKind: 'references',
      line: node.startPosition.row + 1,
      column: node.startPosition.column,
    });
  }

  /**
   * VB.NET: a value read or write through a receiver — `AppSession.SessionId`,
   * `AppSession.CurrentUser = "demo"`, `x.Normal = 3`, `Me._h.Title`, `.Value`
   * in a `With` block, `.Switch` in `New BoolParam With {.Switch = "--x"}` —
   * is a use of the member, and through a type name of the type (#2305). One
   * `references` ref carries the member with its receiver as a path:
   * `x.Normal`, `Me._h.Title`, or `{T}.Switch` for a value whose type the code
   * writes (a cast's, a `New`'s). The resolver decides what the receiver is —
   * a project type, or a value of the type it is declared as — which only it
   * can tell in case-insensitive VB.NET (see vbnet-receivers'
   * matchVbMemberRead). A call through the access is the call extractor's.
   */
  private extractVbMemberRead(node: SyntaxNode, knownParent: SyntaxNode | undefined, ownerId: string): void {
    let receiver: string | null;
    let member: SyntaxNode | null;
    if (node.type === 'member_access_expression') {
      member = getChildByField(node, 'member');
      const object = getChildByField(node, 'object');
      receiver = object && !this.isVbSplitNew(object) ? this.vbReceiverPath(object) : null;
    } else if (node.type === 'with_member_access_expression') {
      member = node.namedChild(0);
      const target = this.vbWithTarget(node);
      receiver = target ? this.vbReceiverPath(target) : null;
    } else if (node.type === 'member_initializer') {
      member = getChildByField(node, 'name');
      const creation = (knownParent ?? node.parent)?.parent;
      receiver = creation?.type === 'object_creation_expression' ? this.vbReceiverPath(creation) : null;
    } else return;
    if (!receiver || member?.type !== 'identifier' || VB_NON_TYPE_RECEIVERS.test(receiver.split('.')[0]!)) return;
    // `x.Method()`: the access is the callee of a call, which the call extractor links.
    const parent = node.type === 'member_initializer' ? null : knownParent ?? node.parent;
    if (parent && this.extractor!.callTypes.includes(parent.type)) {
      const callee = getChildByField(parent, 'function') ?? getChildByField(parent, 'method') ?? parent.namedChild(0);
      if (callee && callee.startIndex === node.startIndex) return;
    }
    this.unresolvedReferences.push({
      fromNodeId: ownerId,
      referenceName: `${receiver}.${getNodeText(member, this.source)}`,
      referenceKind: 'references',
      line: node.startPosition.row + 1,
      column: node.startPosition.column,
    });
  }

  /**
   * A VB.NET receiver as the resolver reads it: a name, `Me` / `MyClass` /
   * `MyBase`, a member of one (`Me._h`, `user.Settings`), a `With` block's
   * `.Inner`, or `{T}` for a value whose type the code writes there
   * (`DirectCast(o, T)`, `New T(…)`). Null for anything else — an index, a
   * call's result, a built-in type — which no declaration here types.
   */
  private vbReceiverPath(node: SyntaxNode, depth = 0): string | null {
    if (depth > 6) return null;
    switch (node.type) {
      case 'identifier':
        return getNodeText(node, this.source);
      case 'me_expression':
        return 'Me';
      case 'myclass_expression':
        return 'MyClass';
      case 'mybase_expression':
        return 'MyBase';
      case 'parenthesized_expression': {
        const inner = node.namedChild(0);
        return inner ? this.vbReceiverPath(inner, depth + 1) : null;
      }
      case 'member_access_expression':
      case 'with_member_access_expression': {
        const through = node.type === 'member_access_expression';
        const member = through ? getChildByField(node, 'member') : node.namedChild(0);
        if (member?.type !== 'identifier') return null;
        const object = through ? getChildByField(node, 'object') : this.vbWithTarget(node);
        if (through && object && this.isVbSplitNew(object)) return null;
        const head = object ? this.vbReceiverPath(object, depth + 1) : null;
        return head ? `${head}.${getNodeText(member, this.source)}` : null;
      }
      case 'cast_expression':
      case 'object_creation_expression': {
        let type = getChildByField(node, 'type');
        // `New T()` parses as an array type whose rank is the constructor's empty parentheses.
        if (node.type === 'object_creation_expression' && type?.type === 'array_type') {
          const rank = type.namedChildren.find((c: SyntaxNode) => c.type === 'array_rank_specifier');
          type = rank && /^\(\s*\)$/.test(getNodeText(rank, this.source)) ? getChildByField(type, 'element_type') : null;
        }
        if (!type || type.type === 'predefined_type' || type.type === 'array_type') return null;
        const written = getNodeText(type, this.source).replace(/\s+/g, ' ');
        // .NET's own types (`System.Drawing.Point`) are never the project's.
        return /^(?:System|Microsoft|My)\./i.test(written) ? null : `{${written}}`;
      }
      default:
        return null;
    }
  }

  /**
   * Whether `node`, a member access's object, is `New System` of `New
   * System.Drawing.Size(…)` or `New Ns` of `New Ns.Holder`: the grammar reads
   * a qualified type after `New` as members read through a `New` of its first
   * name. A value's `New` has its parentheses (`New Holder().Normal`).
   */
  private isVbSplitNew(node: SyntaxNode): boolean {
    return node.type === 'object_creation_expression' && !getChildByField(node, 'arguments') &&
      !getChildByField(node, 'initializer') && getChildByField(node, 'type')?.type !== 'array_type';
  }

  /**
   * What a VB.NET `.Member` is read through: the expression of the `With`
   * block it is in (a nested block's own `With .Inner` is read through the
   * block around it), or the object an initializer sets up (`New T With {.X =
   * 1}`). Null in an anonymous type's `New With {.X = 1}`, which declares X.
   */
  private vbWithTarget(node: SyntaxNode): SyntaxNode | null {
    let child = node;
    for (let p = node.parent; p; child = p, p = p.parent) {
      if (p.type === 'with_statement') {
        const expression = getChildByField(p, 'expression');
        if (expression && expression.startIndex === child.startIndex && expression.endIndex === child.endIndex) continue;
        return expression;
      }
      if (p.type === 'object_initializer') return p.parent?.type === 'object_creation_expression' ? p.parent : null;
      if (p.type === 'anonymous_object_creation_expression') return null;
    }
    return null;
  }

  /**
   * Find a `class_body` child of an `object_creation_expression` — the
   * marker for an anonymous class (`new T() { ... }`). Returns the body
   * node so the caller can walk it as the anon class's members.
   */
  private findAnonymousClassBody(node: SyntaxNode): SyntaxNode | null {
    for (const child of namedChildrenOf(node)) {
      // Java: `class_body`. C# uses the same node kind.
      if (child && (child.type === 'class_body' || child.type === 'declaration_list')) {
        return child;
      }
    }
    return null;
  }

  /**
   * Extract a Java/C# anonymous class — `new T() { ...members }`. Emits a
   * `class` node named `<T$anon@line>`, an `extends` reference to T (so
   * Phase 5.5 interface-impl can bridge), and walks the body so its
   * `method_declaration` members become method nodes under the anon class.
   *
   * Why this matters: without anon-class extraction, the overrides inside
   * a lambda-returned `new T() { @Override int foo(){...} }` are not nodes,
   * so a call through T.foo (the abstract parent method) has no static
   * target — the agent has to Read the file to find the implementation.
   */
  private extractAnonymousClass(node: SyntaxNode, body: SyntaxNode): void {
    if (!this.extractor) return;

    // The instantiated type sits in the same field/position that
    // extractInstantiation reads from. Use the same lookup so the anon
    // class's `extends` target matches the `instantiates` edge.
    const typeNode =
      getChildByField(node, 'constructor') ||
      getChildByField(node, 'type') ||
      getChildByField(node, 'name') ||
      node.namedChild(0);
    let typeName = typeNode ? getNodeText(typeNode, this.source) : 'Object';
    const ltIdx = typeName.indexOf('<');
    if (ltIdx > 0) typeName = typeName.slice(0, ltIdx);
    // The supertype as written, `Api.Listener` for `new Api.Listener() {…}`:
    // the last segment alone is a nested type nothing can find.
    const writtenType = typeName.trim() || 'Object';
    const lastDot = Math.max(typeName.lastIndexOf('.'), typeName.lastIndexOf('::'));
    if (lastDot >= 0) typeName = typeName.slice(lastDot + 1).replace(/^[:.]/, '');
    typeName = typeName.trim() || 'Object';

    const anonName = `<${typeName}$anon@${node.startPosition.row + 1}>`;
    const classNode = this.createNode('class', anonName, node, {});
    if (!classNode) return;

    // The anonymous class implicitly extends/implements the named type.
    // We can't tell at extraction time whether T is a class or an interface,
    // so emit `extends`. Resolution will still bind T to whatever it is, and
    // Phase 5.5 (which already handles both `extends` and `implements`) will
    // bridge T's methods to the override names found in the anon body.
    this.unresolvedReferences.push({
      fromNodeId: classNode.id,
      referenceName: writtenType,
      referenceKind: 'extends',
      line: typeNode?.startPosition.row ?? node.startPosition.row,
      column: typeNode?.startPosition.column ?? node.startPosition.column,
    });

    // Walk the body's children so method_declaration nodes inside become
    // method nodes scoped to the anon class.
    this.nodeStack.push(classNode.id);
    for (const child of body.namedChildren) {
      if (child) this.visitNode(child);
    }
    this.nodeStack.pop();
  }

  /**
   * A Kotlin object expression, `object : Api.Listener { … }` or `object :
   * Base(x), Runnable { … }`: an anonymous class, as Java's `new T() { … }`
   * is. The class, `<Listener$anon@line>`, extends each supertype as written
   * (the dotted path, type arguments left out), the code around it
   * instantiates the first, and its body's declarations are its members — an
   * override inside is then reached through the interface it implements,
   * instead of standing as a local function of the code around it. The
   * header (a constructor's arguments, a `by` delegate) runs in the
   * enclosing scope. False for an object expression without a body.
   */
  private extractKotlinObjectLiteral(node: SyntaxNode, pending?: PendingVisit[]): boolean {
    const children = node.namedChildren;
    const body = children.find((c) => c.type === 'class_body');
    if (!body) return false;
    const specs = children.filter((c) => c.type === 'delegation_specifier');

    // Finish the object after its header. A constructor argument may itself
    // be an object, so queue it on the same walk instead of recursing. Outside
    // a function body the header needs the ordinary declaration visitor.
    const work = pending ?? [];
    work.push({ node, body, specs });
    pushChildren(work, node, specs);
    if (!pending) this.walkPending(work, (child) => this.dispatchNode(child, work));
    return true;
  }

  private finishKotlinObjectLiteral(node: SyntaxNode, body: SyntaxNode, specs: SyntaxNode[]): SyntaxNode[] | undefined {
    const supertypes: Array<{ name: string; at: SyntaxNode; built: boolean }> = [];
    for (const spec of specs) {
      const holder = spec.namedChildren.find((c: SyntaxNode) => c.type === 'constructor_invocation' || c.type === 'explicit_delegation');
      const userType = (holder ?? spec).namedChildren.find((c: SyntaxNode) => c.type === 'user_type');
      const ids = userType?.namedChildren.filter((c: SyntaxNode) => c.type === 'type_identifier') ?? [];
      if (ids.length > 0) {
        supertypes.push({
          name: ids.map((c: SyntaxNode) => getNodeText(c, this.source)).join('.'),
          at: ids[0]!,
          built: holder?.type === 'constructor_invocation',
        });
      }
    }
    // The class it builds (`object : Base(), Runnable`), else its first
    // supertype, names the object and is what the code around instantiates —
    // as written (`mockwebserver3.Dispatcher`, `Detector.Listener`), which
    // its last name alone would leave to a namesake.
    const primary = supertypes.find((s) => s.built) ?? supertypes[0];
    const shortName = primary ? primary.name.slice(primary.name.lastIndexOf('.') + 1) : 'Object';
    const ownerId = this.nodeStack[this.nodeStack.length - 1];
    if (primary && ownerId) {
      this.unresolvedReferences.push({
        fromNodeId: ownerId,
        referenceName: primary.name,
        referenceKind: 'instantiates',
        line: primary.at.startPosition.row + 1,
        column: primary.at.startPosition.column,
      });
    }
    const classNode = this.createNode('class', `<${shortName}$anon@${node.startPosition.row + 1}>`, node, {});
    if (!classNode) return body.namedChildren;
    for (const supertype of supertypes) {
      this.unresolvedReferences.push({
        fromNodeId: classNode.id,
        referenceName: supertype.name,
        referenceKind: 'extends',
        line: supertype.at.startPosition.row + 1,
        column: supertype.at.startPosition.column,
      });
    }
    this.nodeStack.push(classNode.id);
    for (const child of body.namedChildren) this.visitNode(child);
    this.nodeStack.pop();
    return undefined;
  }

  /**
   * Scan `declNode` and its preceding siblings (within the parent's
   * named children) for decorator nodes, emitting a `decorates`
   * reference from `decoratedId` to each decorator's function name.
   *
   * Why preceding siblings: in TypeScript, `@Foo class Bar {}` parses
   * as an `export_statement` (or top-level wrapper) with the
   * `decorator` as a child *before* the `class_declaration` — so the
   * decorator isn't a child of the class itself. For methods/
   * properties, the decorator IS a direct child of the declaration,
   * so we also scan declNode.namedChildren.
   *
   * Idempotent across grammars: if neither location yields decorators
   * (most non-decorator-using languages), the function is a no-op.
   */
  private extractDecoratorsFor(declNode: SyntaxNode, decoratedId: string): void {
    // Rust outer attributes are siblings, not children of the function.
    // Preserve Tauri's runtime registration for the dead-code decorator rule.
    if (this.language === 'rust' && declNode.type === 'function_item') {
      for (let sibling = declNode.previousNamedSibling; sibling; sibling = sibling.previousNamedSibling) {
        if (sibling.type === 'line_comment' || sibling.type === 'block_comment') continue;
        if (sibling.type !== 'attribute_item') break;
        const attribute = sibling.namedChild(0);
        const name = attribute?.namedChild(0)?.text.replace(/\s/g, '');
        if (name === 'tauri::command') {
          const decorated = this.nodesById.get(decoratedId);
          if (decorated) decorated.decorators = ['tauri::command'];
          break;
        }
      }
    }
    const consider = (n: SyntaxNode | null): void => {
      if (!n) return;
      // Solidity `modifier_invocation` (unique to that grammar) sits
      // decorator-position in the function header — OUTSIDE the `body:` field
      // the call walker descends — but its body executes around the function
      // via `_;`, so it is a real call-flow hop (`withdraw → onlyOwner →
      // _checkRole` is the canonical audit trace). The same node type carries
      // base-constructor invocations (`constructor() ERC20("T","TOK")`), the
      // constructor-chain hop. Emit `calls`, not `decorates`, so flow
      // traversal rides it.
      if (n.type === 'modifier_invocation') {
        const target = n.namedChild(0);
        const name = target?.type === 'identifier' ? getNodeText(target, this.source) : undefined;
        if (name) {
          this.unresolvedReferences.push({
            fromNodeId: decoratedId,
            referenceName: name,
            referenceKind: 'calls',
            line: n.startPosition.row + 1,
            column: n.startPosition.column,
          });
        }
        return;
      }
      // `marker_annotation` is Java's grammar for arg-less annotations
      // (`@Override`, `@Deprecated`); `attribute` is Swift's grammar for
      // attributes and PROPERTY WRAPPERS (`@objc`, `@Argument`, `@Published`,
      // `@State`). Without these, those usages would be silently skipped.
      if (
        n.type !== 'decorator' &&
        n.type !== 'annotation' &&
        n.type !== 'marker_annotation' &&
        n.type !== 'attribute'
      ) {
        return;
      }
      // Find the leading identifier: skip the `@` punct, unwrap
      // a call_expression if the decorator is invoked with args.
      let target: SyntaxNode | null = null;
      for (const child of namedChildrenOf(n)) {
        if (!child) continue;
        if (child.type === 'call_expression') {
          const fn = getChildByField(child, 'function') ?? child.namedChild(0);
          if (fn) target = fn;
          if (target) break;
        }
        if (
          child.type === 'identifier' ||
          child.type === 'member_expression' ||
          child.type === 'scoped_identifier' ||
          child.type === 'navigation_expression' ||
          child.type === 'user_type' ||      // swift attribute → user_type (`@Argument`)
          child.type === 'type_identifier'
        ) {
          target = child;
          break;
        }
      }
      if (!target) return;
      let name = getNodeText(target, this.source);
      const lt = name.indexOf('<'); // strip generic args: `@Argument<T>` → `Argument`
      if (lt > 0) name = name.slice(0, lt);
      const lastDot = Math.max(name.lastIndexOf('.'), name.lastIndexOf('::'));
      if (lastDot >= 0) name = name.slice(lastDot + 1).replace(/^[:.]/, '');
      name = name.trim();
      if (!name) return;
      this.unresolvedReferences.push({
        fromNodeId: decoratedId,
        referenceName: name,
        referenceKind: 'decorates',
        line: n.startPosition.row + 1,
        column: n.startPosition.column,
      });
    };

    // 1. Decorators that are direct children of the declaration
    //    (method/property style, also some grammars for class).
    for (const child of declNode.namedChildren) {
      consider(child);
      // Java/Kotlin/C# put annotations INSIDE a `modifiers` node
      // (`@MyAnno public class X` → class_declaration → modifiers → annotation),
      // so descend into it — otherwise every annotation usage is silently
      // dropped and annotation types show zero dependents.
      if (child && child.type === 'modifiers') {
        for (let j = 0; j < child.namedChildCount; j++) {
          consider(child.namedChild(j));
        }
      }
    }

    // 2. Decorators that are PRECEDING siblings of the declaration
    //    inside the parent's children (TypeScript class style).
    //    Walk BACKWARDS from the declaration and stop at the first
    //    non-decorator sibling — without that stop, decorators
    //    belonging to an EARLIER unrelated declaration leak in
    //    (e.g. `@A class Foo {} @B class Bar {}` would otherwise
    //    attribute @A to Bar).
    //
    //    The walk starts from the declaration itself. Finding its place
    //    first, by counting the parent's children from the start, cost
    //    each declaration as much as it has siblings before it: a file of
    //    twenty thousand took minutes.
    //
    //    A grammar that wraps the declaration (Dart's `declaration`
    //    around a member with no body) puts the annotations before the
    //    wrapper, so the scan starts there. One that lets comments sit
    //    between the annotations and the declaration (Dart) steps over them.
    const anchor = this.extractor?.getDeclarationWrapper?.(declNode) ?? declNode;
    const stepOver = this.extractor?.decoratorStepOverTypes;
    for (let sibling = anchor.previousNamedSibling; sibling; sibling = sibling.previousNamedSibling) {
      if (stepOver?.includes(sibling.type)) continue;
      if (sibling.type !== 'decorator' && sibling.type !== 'annotation' && sibling.type !== 'marker_annotation') {
        break; // non-decorator separator → stop consuming
      }
      consider(sibling);
    }
  }

  /**
   * Visit function body and extract calls (and structural nodes).
   *
   * In addition to call expressions, this also detects class/struct/enum
   * definitions inside function bodies. This handles two cases:
   *   1. Local class/struct/enum definitions (valid in C++, Java, etc.)
   *   2. C++ macro misparsing — macros like NLOHMANN_JSON_NAMESPACE_BEGIN cause
   *      tree-sitter to interpret the namespace block as a function_definition,
   *      hiding real class/struct/enum nodes inside the "function body".
   */
  /**
   * Rocket route-registration macros — `routes![a::b::handler, c::d::other]`
   * and `catchers![not_found]`. Tree-sitter leaves a macro body as a flat
   * `token_tree` of raw tokens (`identifier`, `::`, `,`), so the handler paths
   * are never seen as references and each handler fn looks like it has no caller
   * — it's mounted by Rocket at runtime, not called by in-repo code, so its file
   * shows 0 dependents. Walk the token tree, reconstruct each comma-separated
   * path, and emit a `references` edge; the Rust path resolver
   * (`resolveRustPathReference`) then links it to the handler fn. The handler
   * names are explicit in source, so this is precise static extraction, not a
   * heuristic — no false edges (resolution still validates each path).
   */
  private extractRustRouteMacro(node: SyntaxNode): void {
    if (this.language !== 'rust') return;
    const macroName = node.namedChild(0);
    if (!macroName) return;
    const name = getNodeText(macroName, this.source);
    if (name !== 'routes' && name !== 'catchers') return;
    const tokenTree = node.namedChildren.find((c: SyntaxNode) => c.type === 'token_tree');
    if (!tokenTree) return;
    const fromId = this.nodeStack[this.nodeStack.length - 1];
    if (!fromId) return;

    // The token tree is a flat stream: `[ id :: id :: id , id … ]`. Group runs
    // of `identifier` tokens (the `::` joiners are anonymous) into one path; a
    // `,` (or the closing `]`) ends a path.
    let parts: string[] = [];
    let line = 0;
    let column = 0;
    const flush = (): void => {
      if (parts.length > 0) {
        this.unresolvedReferences.push({
          fromNodeId: fromId,
          referenceName: parts.join('::'),
          referenceKind: 'references',
          line,
          column,
        });
        parts = [];
      }
    };
    for (const t of tokenTree.children) {
      if (!t) continue;
      if (t.type === 'identifier') {
        if (parts.length === 0) {
          line = t.startPosition.row + 1;
          column = t.startPosition.column;
        }
        parts.push(getNodeText(t, this.source));
      } else if (t.type === ',') {
        flush();
      }
    }
    flush();
  }

  /**
   * The calls and variant paths in the arguments of a Rust expression macro —
   * `format!("{}", label())`, `assert_eq!(count(), 3)`, `vec![x; size()]`,
   * `write!(f, "{}", self.code.as_str())`, `matches!(c, Code::A | Code::B)`
   * (#3251) — read from its token tree as the call extractor names them
   * (rustMacroArgRefs), and the functions those arguments pass as values
   * (#3484), which join the file's other candidates, behind them, for the
   * gate at its end (flushFnRefCandidates). A macro the file declares to
   * take Rust code is read like the listed ones. Mirrored by the kernel's
   * extract_rust_macro_refs.
   */
  private extractRustMacroCalls(node: SyntaxNode): void {
    if (this.language !== 'rust') return;
    const fromId = this.nodeStack[this.nodeStack.length - 1];
    if (!fromId) return;
    if (this.rustDeclaredMacros === null) {
      this.rustDeclaredMacros = this.tree && this.source.includes('macro_rules!')
        ? rustDeclaredExpressionMacros(this.tree.rootNode, this.source)
        : new Set();
    }
    for (const r of rustMacroArgRefs(node, this.source, this.rustDeclaredMacros)) {
      if (r.kind === 'function_ref') {
        this.rustMacroFnRefCandidates.push({
          name: r.name,
          line: r.at.startPosition.row + 1,
          column: r.at.startPosition.column,
          mode: r.mode ?? 'args',
          explicitRef: r.name.includes('::'),
          fromNodeId: fromId,
        });
        continue;
      }
      this.unresolvedReferences.push({
        fromNodeId: fromId,
        referenceName: r.name,
        referenceKind: r.kind,
        line: r.at.startPosition.row + 1,
        column: r.at.startPosition.column,
      });
    }
  }

  /**
   * Record a C++ local function-pointer binding (`local = &fn` / `&fn<…>` /
   * `&ns::fn<…>`) for the CURRENT enclosing symbol, so calls through the local
   * resolve to the real target (see cppLocalFnPtrs). Only the address-of shape
   * is accepted — a bare-identifier RHS (`auto x = y;`) is any value copy, and
   * linking through it would guess.
   */
  private recordCppFnPtrBinding(localName: string, value: SyntaxNode | null): void {
    if (!value || value.type !== 'pointer_expression') return;
    if (value.child(0)?.type !== '&') return; // `*p` dereference, not address-of
    const arg = getChildByField(value, 'argument') ?? value.namedChild(0);
    if (
      !arg ||
      (arg.type !== 'identifier' &&
        arg.type !== 'template_function' &&
        arg.type !== 'qualified_identifier')
    ) {
      return;
    }
    const callerId = this.nodeStack[this.nodeStack.length - 1];
    if (!callerId) return;
    const target = stripCppTemplateArgs(getNodeText(arg, this.source));
    if (!target || target === localName) return;
    let locals = this.cppLocalFnPtrs.get(callerId);
    if (!locals) {
      locals = new Map();
      this.cppLocalFnPtrs.set(callerId, locals);
    }
    let targets = locals.get(localName);
    if (!targets) {
      targets = new Set();
      locals.set(localName, targets);
    }
    targets.add(target);
  }

  /**
   * Whether an anonymous function is the whole value of a `variable_declarator`
   * with a plain identifier name — `const NAME = () => {…}` / `= function () {…}`.
   * JS-family only.
   */
  private declaratorBoundFunction(node: SyntaxNode): boolean {
    if (
      this.language !== 'typescript' &&
      this.language !== 'javascript' &&
      this.language !== 'tsx' &&
      this.language !== 'jsx'
    ) {
      return false;
    }
    if (node.type !== 'arrow_function' && node.type !== 'function_expression') return false;
    const declarator = node.parent;
    if (!declarator || declarator.type !== 'variable_declarator') return false;
    const value = getChildByField(declarator, 'value');
    if (!value || value.startIndex !== node.startIndex || value.endIndex !== node.endIndex) return false;
    return getChildByField(declarator, 'name')?.type === 'identifier';
  }

  /**
   * The property a CommonJS export assignment binds a function to —
   * `exports.NAME = <node>` or `module.exports.NAME = <node>`, or the same
   * with the name in quotes, `exports["NAME"] = <node>` — or null for any
   * other assignment. JS-family only; the node must be the assignment's whole
   * right-hand side.
   */
  private commonJsExportName(assignment: SyntaxNode, value: SyntaxNode): string | null {
    if (
      this.language !== 'typescript' &&
      this.language !== 'javascript' &&
      this.language !== 'tsx' &&
      this.language !== 'jsx'
    ) {
      return null;
    }
    const right = getChildByField(assignment, 'right');
    if (!right || right.startIndex !== value.startIndex || right.endIndex !== value.endIndex) return null;
    const left = getChildByField(assignment, 'left');
    if (!left || (left.type !== 'member_expression' && left.type !== 'subscript_expression')) return null;
    const object = getChildByField(left, 'object');
    if (!object) return null;
    const objectText = getNodeText(object, this.source);
    if (objectText !== 'exports' && objectText !== 'module.exports') return null;
    if (left.type === 'subscript_expression') return quotedIdentifier(getChildByField(left, 'index'), this.source);
    const property = getChildByField(left, 'property');
    if (!property || property.type !== 'property_identifier') return null;
    return getNodeText(property, this.source);
  }

  /**
   * The declarator name a React handler hook binds an anonymous function to —
   * `const NAME = useCallback(<node>, [...])` — or null for any other shape.
   * JS-family only; the node must be the hook call's FIRST argument, and the
   * call's value must be bound directly by a `variable_declarator`.
   */
  private reactHookBoundName(node: SyntaxNode): string | null {
    if (
      this.language !== 'typescript' &&
      this.language !== 'javascript' &&
      this.language !== 'tsx' &&
      this.language !== 'jsx'
    ) {
      return null;
    }
    if (node.type !== 'arrow_function' && node.type !== 'function_expression') return null;
    const args = node.parent;
    if (!args || args.type !== 'arguments') return null;
    const first = args.namedChild(0);
    if (!first || first.startIndex !== node.startIndex || first.endIndex !== node.endIndex) return null;
    const call = args.parent;
    if (!call || call.type !== 'call_expression') return null;
    const callee = getChildByField(call, 'function');
    if (!callee || !REACT_HANDLER_HOOKS.test(getNodeText(callee, this.source))) return null;
    const declarator = call.parent;
    if (!declarator || declarator.type !== 'variable_declarator') return null;
    const nameNode = getChildByField(declarator, 'name');
    return nameNode?.type === 'identifier' ? getNodeText(nameNode, this.source) : null;
  }

  /**
   * The declarator name for an anonymous function passed to a CURRIED wrapper
   * call — `const NAME = factory(...)(function () {…})` — or the property key
   * when the call is an object member, `{ NAME: factory(...)(fn) }`; else null.
   *
   * `reactHookBoundName` above already names a function through the declarator
   * that binds it; the shape is general, but that method is deliberately
   * bounded to the three React handler hooks. This is the same shape with a
   * different, equally decidable bound: the callee is itself a call, i.e. a
   * factory that returns the wrapper (#1747).
   *
   * Requiring the callee to be a call is what keeps this narrow. It admits
   * `Effect.fn("Session.run")(function* () {…})`, `connect(mapState)(fn)` and
   * a project's own `wrap("name")(fn)`, and it does not admit the one-call
   * forms where the argument is a computation rather than a body worth a node
   * of its own — `useMemo(() => 1 + 1, [])`, `arr.map(() => …)` — which stay
   * anonymous exactly as before.
   *
   * Generators are included here and not in `reactHookBoundName`: a React
   * handler is never a generator, while `function*` is the common form in the
   * ecosystem this shape comes from.
   */
  private curriedWrapperBoundName(node: SyntaxNode): string | null {
    if (
      this.language !== 'typescript' &&
      this.language !== 'javascript' &&
      this.language !== 'tsx' &&
      this.language !== 'jsx'
    ) {
      return null;
    }
    if (
      node.type !== 'arrow_function' &&
      node.type !== 'function_expression' &&
      node.type !== 'generator_function'
    ) {
      return null;
    }
    const args = node.parent;
    if (!args || args.type !== 'arguments') return null;
    const first = args.namedChild(0);
    if (!first || first.startIndex !== node.startIndex || first.endIndex !== node.endIndex) return null;
    const call = args.parent;
    if (!call || call.type !== 'call_expression') return null;
    // The bound that replaces the hook allowlist: the thing being called is
    // itself a call, so this is the second application of a curried wrapper.
    const callee = getChildByField(call, 'function');
    if (!callee || callee.type !== 'call_expression') return null;
    const binder = call.parent;
    if (!binder) return null;
    // `{ getMode: Effect.fn("…")(function* () {…}) }` — a service is often an
    // object a factory returns, so the wrapper's result lands in a `pair`. The
    // property key names it, as extractObjectLiteralFunctions names
    // `key: () => {}`.
    if (binder.type === 'pair') {
      const key = getChildByField(binder, 'key');
      const value = getChildByField(binder, 'value');
      if (!key || !value || value.startIndex !== call.startIndex || value.endIndex !== call.endIndex) return null;
      return this.objectKeyName(key);
    }
    if (binder.type !== 'variable_declarator') return null;
    const nameNode = getChildByField(binder, 'name');
    return nameNode?.type === 'identifier' ? getNodeText(nameNode, this.source) : null;
  }

  private getRubyHeredocs(): RubyHeredocs {
    return this.rubyHeredocs ??= this.cachedRubyHeredocs();
  }

  private cachedRubyHeredocs(): RubyHeredocs {
    return this.rubyHeredocCache ??= this.source.includes('<<')
      ? rubyHeredocs(this.tree!.rootNode, this.source)
      : {
          openers: new Map(), receiverBodies: new Map(), relocatedDefaults: new Map(),
          bodiesByOpener: new Map(), relocatedBodies: new Set(), singletonValueChildren: new Map(),
        };
  }

  private skipRubyHeredocBody(node: SyntaxNode): boolean {
    if (this.rubyHeredocs) return this.rubyHeredocs.relocatedBodies.has(node.id);
    const activate = this.rubyHeredocCache?.scopedBodies?.get(node.id);
    if (activate) this.rubyHeredocs = this.rubyHeredocCache;
    return activate !== undefined;
  }

  private visitRelocatedRubyDefaults(node: SyntaxNode, emptyClassMethod = false): void {
    if (this.language !== 'ruby' || !getChildByField(node, 'parameters')) return;
    // Empty class methods never started the file-wide heredoc walk. Claim
    // only their own bodies, leaving unrelated hidden openers untouched.
    const heredocs = emptyClassMethod ? this.cachedRubyHeredocs() : this.getRubyHeredocs();
    const scoped = !this.rubyHeredocs;
    for (const { body, walkCalls } of heredocs.relocatedDefaults.get(node.id) ?? []) {
      if (walkCalls) {
        for (const child of namedChildrenOf(body)) this.visitFunctionBody(child, '');
      }
      if (scoped) {
        // A nested consumer can activate the walk. Defer that effect until
        // we reach this body, so earlier siblings keep their original calls.
        (heredocs.scopedBodies ??= new Map()).set(body.id, !!this.rubyHeredocs);
        this.rubyHeredocs = undefined;
      }
    }
  }

  private visitFunctionBody(body: SyntaxNode, _functionId: string): void {
    if (!this.extractor) return;

    const pending: PendingVisit[] = [{ node: body }];
    let rubyBlockParameters = this.language === 'ruby' && !this.rubyBoundReads
      ? new RubyBlockParameters() : undefined;
    const queueNamedBodies = this.language === 'typescript' || this.language === 'tsx';
    const queueBody: QueueFunctionBody = (nestedBody, defaults) => {
      // Only the receiver sees enclosing Ruby block parameters.
      if (rubyBlockParameters) {
        const outer = rubyBlockParameters;
        rubyBlockParameters = new RubyBlockParameters();
        pending.push({ leaveScope: () => { rubyBlockParameters = outer; } });
      }
      // Visit defaults and body in the new scope, then restore the enclosing scope.
      pending.push(null);
      if (nestedBody) pending.push({ node: nestedBody });
      for (let i = defaults.length - 1; i >= 0; i--) {
        pending.push({ node: defaults[i]! });
      }
    };
    // Return children for the walk to visit when no structural handler owns them.
    const visitForCallsAndStructure = (node: SyntaxNode, parent?: SyntaxNode): SyntaxNode[] | undefined => {
      const nodeType = node.type;
      if (nodeType === 'heredoc_body' &&
          (this.rubyMovedHeredocs.has(node.id) || this.skipRubyHeredocBody(node))) return;
      if (nodeType === 'heredoc_beginning' && this.language === 'ruby') {
        return this.getRubyHeredocs().bodiesByOpener.get(node.id)?.namedChildren;
      }
      const leaveScope = rubyBlockParameters?.enter(node, nodeType, parent);
      if (leaveScope) pending.push({ leaveScope });

      // A function-like macro defined inside a body is still a macro (#1838).
      if ((this.language === 'c' || this.language === 'cpp') && nodeType === 'preproc_function_def') {
        this.visitNode(node);
        return;
      }

      // Function-as-value capture (#756) — function bodies are walked here,
      // not in visitNode, so the capture hook must fire in both walkers.
      this.maybeCaptureFnRefs(node, nodeType);

      // A named object literal in a body — an IIFE's `const App = {…}`, a
      // handler map in a function — owns its function members as one at
      // module scope does, and so does `window.App = {…}` written in here
      // (#2300). Each handles its whole subtree.
      if (nodeType === 'variable_declarator' && this.extractLocalObjectOwner(node)) return;
      if (nodeType === 'assignment_expression' && this.extractAssignedObjectOwner(node, false)) return;

      // Rocket route-registration macros (`routes![…]` / `catchers![…]`): the
      // handler paths live in a raw token tree the call walker can't see. So
      // do the calls in an expression macro's arguments (`format!`, #3251).
      if (nodeType === 'macro_invocation') {
        this.extractRustRouteMacro(node);
        this.extractRustMacroCalls(node);
      }

      // A CFML `include "x.cfm";` in a function body includes the template
      // there, as it does at component scope (#2651).
      if (nodeType === 'include_statement' && this.language === 'cfscript') this.extractImport(node);
      // So does a PHP `require`/`include` (#3296): the function depends on
      // the file, as a call it makes is its own. (A namespace `use` can't
      // sit in a body.)
      if (this.language === 'php' && nodeType !== 'namespace_use_declaration' && this.extractor!.importTypes.includes(nodeType)) {
        this.extractImport(node);
      }

      if (this.language === 'cfscript' && nodeType === 'query_text') {
        this.collectCfmlQueryExpressions(node);
      } else if (this.extractor!.callTypes.includes(nodeType)) {
        this.extractCall(node);
      } else if (INSTANTIATION_KINDS.has(nodeType) || this.isVbnetConstructorShapedArrayCreation(node)) {
        // `new Foo()` inside a function body — emit an `instantiates`
        // reference. Without this branch the body walker only knew
        // about `call_expression`, so constructor invocations
        // produced no graph edges at all.
        this.extractInstantiation(node);
        // Anonymous class with body: `new T() { ... }` (Java/C#). Extract as
        // a class so interface-impl synthesis (Phase 5.5) can bridge T's
        // methods to the overrides — same rationale as in visitNode.
        const anonBody = this.findAnonymousClassBody(node);
        if (anonBody) {
          this.extractAnonymousClass(node, anonBody);
          return;
        }
      } else if (this.language === 'kotlin' && nodeType === 'infix_expression') {
        this.extractKotlinInfixCall(node);
      } else if (this.extractor!.extractBareCall) {
        const calleeName = this.extractor!.extractBareCall(node, this.source, parent);
        if (calleeName &&
          !(this.rubyBoundReads?.has(node.id) ?? rubyBlockParameters?.has(calleeName)) &&
          this.nodeStack.length > 0) {
          const callerId = this.nodeStack[this.nodeStack.length - 1];
          if (callerId) {
            this.unresolvedReferences.push({
              fromNodeId: callerId,
              referenceName: calleeName,
              referenceKind: 'calls',
              line: node.startPosition.row + 1,
              column: node.startPosition.column,
            });
          }
        }
      }

      // C++ stack / direct-initialization construction — `Calculator calc(0)`
      // and `Widget w{1, 2}`. Unlike heap `new Calculator(0)` (a new_expression
      // handled above), these carry the constructor arguments directly on the
      // declarator with NO call/new node, so the body walker saw no constructor
      // invocation and recorded no `instantiates` edge (#1035). A declaration's
      // `type` field IS the constructed class name, so reuse extractInstantiation
      // (which strips template args / namespace and emits the `instantiates`
      // ref). Children still recurse below, so a nested ctor-arg call
      // (`Calculator calc(make())`) keeps its own `calls` ref.
      if (nodeType === 'declaration' && this.language === 'cpp') {
        const { instantiates, arities } = this.cppStackConstructions(node);
        if (instantiates) this.extractInstantiation(node);
        // One `calls` ref per constructed object, naming the constructor and
        // its argument count (`ns::T::T/1`) so the resolver can pick the
        // overload — a type is not a callee (#1839).
        const callerId = this.nodeStack[this.nodeStack.length - 1];
        const typeNode = getChildByField(node, 'type');
        if (callerId && typeNode && arities.length) {
          const className = stripCppTemplateArgs(getNodeText(typeNode, this.source));
          const name = className.split('::').filter(Boolean).pop();
          if (name) {
            for (const arity of arities) {
              this.unresolvedReferences.push({
                fromNodeId: callerId,
                referenceName: `${className}::${name}/${arity}`,
                referenceKind: 'calls',
                line: node.startPosition.row + 1,
                column: node.startPosition.column,
              });
            }
          }
        }
      }

      // C++ local function-pointer bindings (see cppLocalFnPtrs): record
      // `auto kernel = &fn<…>;` declarations and `kernel = &other_fn<…>;`
      // branch reassignments so a call/launch through the local links to the
      // real target(s). The body walker sees these in source order, and C++
      // requires declaration-before-use, so the map is always populated before
      // the call that consumes it.
      if (this.language === 'cpp' && this.nodeStack.length > 0) {
        if (nodeType === 'declaration') {
          for (const child of node.namedChildren) {
            if (child?.type !== 'init_declarator') continue;
            const decl = getChildByField(child, 'declarator');
            if (decl?.type !== 'identifier') continue;
            this.recordCppFnPtrBinding(
              getNodeText(decl, this.source),
              getChildByField(child, 'value')
            );
          }
        } else if (nodeType === 'assignment_expression') {
          const left = getChildByField(node, 'left');
          if (left?.type === 'identifier') {
            this.recordCppFnPtrBinding(
              getNodeText(left, this.source),
              getChildByField(node, 'right')
            );
          }
        }
      }

      // Static-member / value-read: `Enum.value`, `Type.CONST`, `Foo::BAR`.
      this.extractStaticMemberRef(node, parent);

      // A member read that may run code — Dart's `x.area` calls the getter
      // `area` (#2338). The resolver links it to a getter, as a call, or to
      // nothing: a plain field read stays a reference that names no symbol.
      const read = this.extractor!.extractMemberRead?.(node, parent);
      if (read) {
        const readerId = this.nodeStack[this.nodeStack.length - 1];
        if (readerId) {
          this.unresolvedReferences.push({
            fromNodeId: readerId,
            referenceName: read.name,
            referenceKind: 'references',
            line: read.node.startPosition.row + 1,
            column: read.node.startPosition.column,
          });
        }
      }

      // A type a Dart body names — a local's declared type, a generic argument
      // (`Future<Report?>.value(null)`, `context.read<Report>()`, and
      // `ref.read<Report>(p)` when the grammar read that call as comparisons),
      // a cast, a type test — is the function's dependency, as a TS local's
      // annotation is just below (#2327).
      if (this.language === 'dart') {
        const typeNode = nodeType === 'type_identifier' ? node
          : nodeType === 'relational_operator' ? dartMisparsedGenericCall(node)?.typeName
          : undefined;
        const ownerId = this.nodeStack[this.nodeStack.length - 1];
        if (typeNode && ownerId && isDartTypeName(typeNode)) {
          this.unresolvedReferences.push({
            fromNodeId: ownerId,
            referenceName: getNodeText(typeNode, this.source),
            referenceKind: 'references',
            line: typeNode.startPosition.row + 1,
            column: typeNode.startPosition.column,
          });
        }
        // A generic constructor call the grammar read as comparisons and a dot
        // shorthand, `(Future < void) > .delayed(d)`: the call, from where a
        // parsed one starts, and the types it names (dartMisparsedCtor).
        const ctor = nodeType === 'relational_expression' && ownerId ? dartMisparsedCtor(node) : undefined;
        if (ctor && ownerId) {
          this.unresolvedReferences.push({
            fromNodeId: ownerId,
            referenceName: `${ctor.type.text}.${ctor.name.text}`,
            referenceKind: 'calls',
            line: ctor.head.startPosition.row + 1,
            column: ctor.head.startPosition.column,
          });
          for (const type of [ctor.type, ...ctor.typeArgs]) {
            if (!isDartTypeName(type)) continue;
            this.unresolvedReferences.push({
              fromNodeId: ownerId,
              referenceName: type.text,
              referenceKind: 'references',
              line: type.startPosition.row + 1,
              column: type.startPosition.column,
            });
          }
        }
      }

      // Local variable type annotations inside a body — `const items: Foo[] = []`,
      // `const x: SomeType = svc.load()`. We deliberately do NOT create nodes for
      // locals (that would explode the graph — the data-flow frontier we leave
      // uncovered), but the TYPE a local is annotated with is a real dependency of
      // the enclosing function, so attribute a `references` edge to it. Without
      // this, a function that uses a type ONLY in its body (very common — e.g. a
      // resolver building `const nodes: Node[] = []`) produced no edge to that
      // type, so impact / `affected` missed the dependency entirely. We fall
      // through to the default recursion below so the initializer's calls (and any
      // nested declarators) are still walked.
      if (
        nodeType === 'variable_declarator' &&
        this.TYPE_ANNOTATION_LANGUAGES.has(this.language)
      ) {
        const ownerId = this.nodeStack[this.nodeStack.length - 1];
        if (ownerId) this.extractVariableTypeAnnotation(node, ownerId);
      }

      // A Kotlin object expression in a body or an initializer, `object :
      // Listener { … }`: an anonymous class with its own members, as Java's
      // `new Listener() { … }` (extractKotlinObjectLiteral). Its header
      // (constructor arguments, a delegate) is still this body's code.
      if (this.language === 'kotlin' && nodeType === 'object_literal' &&
        this.extractKotlinObjectLiteral(node, pending)) {
        return;
      }

      // Nested NAMED functions inside a body — function declarations and named
      // function expressions like `.on('mount', function onmount(){})` — become
      // their own nodes so the graph can link to them (callback handlers, local
      // helpers). Anonymous arrows/expressions fall through to the default
      // recursion below, keeping their inner calls attributed to the enclosing
      // function: this bounds the new nodes to NAMED functions only (no explosion,
      // no lost edges). extractFunction handles the nested body, so we return.
      const rubySingleton = this.language === 'ruby' && nodeType === 'singleton_method';
      if (rubySingleton || this.extractor!.functionTypes.includes(nodeType)) {
        const nestedName = extractName(node, this.source, this.extractor!);
        if (nestedName && nestedName !== '<anonymous>') {
          if (rubySingleton) {
            const receiver = getChildByField(node, 'object');
            const parameters = getChildByField(node, 'parameters');
            const heredocs = this.getRubyHeredocs();
            const movedHeredocs = heredocs.receiverBodies.get(node.id) ?? [];
            const enclosing = receiver ? [receiver] : [];
            pushAll(enclosing, movedHeredocs);
            const defaults = parameters ? [parameters] : [];
            for (const child of namedChildrenOf(node)) {
              if (child.type !== 'heredoc_body' || this.rubyMovedHeredocs.has(child.id) ||
                  heredocs.relocatedBodies.has(child.id)) continue;
              const opener = heredocs.openers.get(child.id);
              if (parameters && opener !== undefined &&
                  opener >= parameters.startIndex && opener < parameters.endIndex) {
                defaults.push(child);
              } else {
                enclosing.push(child);
              }
            }
            // Evaluate the receiver before entering the nested function scope.
            const firstNamedChild = parent?.firstNamedChild?.id === node.id;
            pending.push({ node, rubySingleton: { firstNamedChild, enclosing, defaults, movedHeredocs }, queueBody });
            // These roots keep the current bindings without probing the method's body field.
            for (let i = enclosing.length - 1; i >= 0; i--) {
              pending.push({ node: enclosing[i]! });
            }
            return;
          }
          this.extractFunction(node, undefined, queueNamedBodies ? queueBody : undefined);
          return;
        }
        // `const handleSubmit = useCallback(() => {…}, [deps])` — React's
        // memoised handler. The function is anonymous only syntactically: the
        // arrow is the first argument of a call whose result the declarator
        // binds, and that binding is the name every `onPress={handleSubmit}`
        // and `addListener('x', handleSubmit)` uses. Without a node of its own
        // the handler's calls attribute to the component and the JSX prop or
        // event registration has nothing to resolve to — the trigger of a flow
        // is invisible. Bounded to the hooks React documents for handlers
        // (`useCallback`, `useEffectEvent`, the experimental `useEvent`):
        // `useMemo` / `useEffect` callbacks are computations, not handlers.
        const hookBound = this.reactHookBoundName(node);
        if (hookBound) {
          this.extractFunction(node, hookBound);
          return;
        }
        // `const run = Effect.fn("Session.run")(function* () {…})` (#1747) —
        // the same declarator binding through a curried wrapper. Without a node
        // the body's calls attribute to the enclosing container, so the file or
        // the outer function picks up an outgoing edge that belongs to this
        // function and the callee's caller list names the wrong thing.
        const wrapperBound = this.curriedWrapperBoundName(node);
        if (wrapperBound) {
          this.extractFunction(node, wrapperBound);
          return;
        }
        // `const handleClear = () => {…}` inside a body (#1669) — the same
        // binding that names a function at module scope names one here, and in
        // a React component it is how every handler that skips `useCallback`
        // is written. Without a node the handler is absent from callers /
        // impact ("Symbol not found" reads like "no callers") and its calls
        // attribute to the component. extractFunction resolves the name from
        // the declarator; a destructuring or otherwise unnamed binding stays
        // anonymous and falls through.
        if (this.declaratorBoundFunction(node)) {
          this.extractFunction(node, undefined, queueNamedBodies && nodeType === 'arrow_function' ? queueBody : undefined);
          return;
        }
        // `Ctor.prototype.m = function () {…}` in a body — a module wrapper,
        // a factory — is a method of the constructor declared beside it (#2966).
        if (parent?.type === 'assignment_expression' && this.constructorMember(parent, node)) {
          this.extractFunction(node);
          return;
        }
      }

      // Extract structural nodes found inside function bodies.
      // Each extract method visits its own children, so we return after extracting.
      if (this.isClassTypeNode(node, nodeType)) {
        const classification = this.extractor!.classifyClassNode?.(node) ?? 'class';
        if (classification === 'struct') this.extractStruct(node);
        else if (classification === 'enum') this.extractEnum(node);
        else if (classification === 'interface') this.extractInterface(node);
        else if (classification === 'trait') this.extractClass(node, 'trait');
        else if (classification === 'module') this.extractClass(node, 'module');
        else this.extractClass(node);
        return;
      }
      if (this.extractor!.structTypes.includes(nodeType)) {
        this.extractStruct(node);
        return;
      }
      if (this.extractor!.unionTypes?.includes(nodeType)) {
        this.extractUnion(node);
        return;
      }
      if (this.extractor!.enumTypes.includes(nodeType)) {
        this.extractEnum(node);
        return;
      }
      if (this.extractor!.interfaceTypes.includes(nodeType)) {
        this.extractInterface(node);
        return;
      }

      return node.namedChildren;
    };

    this.walkPending(pending, visitForCallsAndStructure);
  }

  private walkPending(
    pending: PendingVisit[],
    visit: (node: SyntaxNode, parent?: SyntaxNode) => SyntaxNode[] | undefined,
  ): void {
    while (pending.length > 0) {
      const step = pending.pop();
      if (!step) {
        this.nodeStack.pop();
        continue;
      }
      if ('leaveScope' in step) {
        step.leaveScope();
        continue;
      }
      if ('rubySingleton' in step) {
        // The enclosing walk already visited these. The tree still places
        // them inside the nested function's parameters or body.
        for (const heredoc of step.rubySingleton.movedHeredocs) this.rubyMovedHeredocs.add(heredoc.id);
        this.rubySingletons.set(step.node.id, step.rubySingleton);
        this.extractFunction(step.node, undefined, step.queueBody, step.rubySingleton);
        continue;
      }
      const children = 'body' in step
        ? this.finishKotlinObjectLiteral(step.node, step.body, step.specs)
        : visit(step.node, step.parent);
      if (children) pushChildren(pending, step.node, children);
    }
  }

  /**
   * Extract inheritance relationships
   */
  private extractInheritance(node: SyntaxNode, classId: string): void {
    // Objective-C @interface MyClass : NSObject <ProtoA, ProtoB>
    if (node.type === 'class_interface') {
      const superclass = getChildByField(node, 'superclass');
      if (superclass) {
        const name = getNodeText(superclass, this.source);
        this.unresolvedReferences.push({
          fromNodeId: classId,
          referenceName: name,
          referenceKind: 'extends',
          line: superclass.startPosition.row + 1,
          column: superclass.startPosition.column,
        });
      }
      for (const argList of node.namedChildren) {
        if (argList?.type !== 'parameterized_arguments') continue;
        for (const typeName of argList.namedChildren) {
          if (!typeName) continue;
          const typeId = typeName.namedChildren.find(
            (c: SyntaxNode) => c.type === 'type_identifier' || c.type === 'identifier'
          );
          if (!typeId) continue;
          const protocolName = getNodeText(typeId, this.source);
          this.unresolvedReferences.push({
            fromNodeId: classId,
            referenceName: protocolName,
            referenceKind: 'implements',
            line: typeId.startPosition.row + 1,
            column: typeId.startPosition.column,
          });
        }
      }
      return;
    }

    // Dart: the type an extension is `on` is one it depends on — `extension
    // ReportX on Report`, `on List<Report>` (#2327). Not a supertype: a
    // `references` edge, as a C# extension method's `this Report r` gets.
    if (this.language === 'dart' && node.type === 'extension_declaration') {
      for (const onType of node.childrenForFieldName('class')) {
        if (onType) pushDartTypeRefs(onType, classId, (ref) => this.unresolvedReferences.push(ref));
      }
    }

    // Look for extends/implements clauses
    for (const child of node.namedChildren) {
      if (!child) continue;

      // Dart: `class A = B with M implements I;` keeps its supertypes in a
      // `mixin_application` — the same shapes as a class body's clauses.
      if (this.language === 'dart' && child.type === 'mixin_application_class') {
        const application = child.namedChildren.find((c: SyntaxNode) => c.type === 'mixin_application');
        for (const t of application?.namedChildren ?? []) {
          const targets = t.type === 'type_identifier' ? [t] : t.type === 'mixins' ? t.namedChildren.filter((m: SyntaxNode) => m.type === 'type_identifier') : t.type === 'interfaces' ? t.namedChildren : [];
          for (const target of targets) {
            this.unresolvedReferences.push({
              fromNodeId: classId,
              referenceName: getNodeText(target, this.source),
              referenceKind: t.type === 'type_identifier' ? 'extends' : 'implements',
              line: target.startPosition.row + 1,
              column: target.startPosition.column,
            });
          }
        }
        continue;
      }

      if (
        child.type === 'extends_clause' ||
        child.type === 'superclass' ||
        child.type === 'base_clause' || // PHP class extends
        child.type === 'extends_interfaces' // Java interface extends
      ) {
        // Scala: `extends A[X] with B with C` packs EVERY supertype into the
        // one extends_clause (separated by `with`), each a `generic_type` /
        // `type_identifier` / `stable_type_identifier`. The generic path below
        // takes only namedChild(0) and keeps the full text (`A[X]`), so a
        // parameterized supertype — every typeclass in cats/algebra — never
        // matched and `with`-mixed traits past the first were dropped. Iterate
        // all supertypes and unwrap each to its base type name.
        if (this.language === 'scala') {
          for (const target of child.namedChildren) {
            const name = scalaBaseTypeName(target, this.source);
            if (name) {
              this.unresolvedReferences.push({
                fromNodeId: classId,
                referenceName: name,
                referenceKind: 'extends',
                line: target.startPosition.row + 1,
                column: target.startPosition.column,
              });
            }
          }
          continue;
        }
        // Dart: `class C extends Base with M1, M2` — the `superclass` node holds
        // the extends type as a direct `type_identifier` AND a `mixins` child
        // listing the `with` mixins (and `class C with M` has ONLY mixins, no
        // extends type). The generic `namedChild(0)` path would read the
        // `mixins` node itself as the superclass and drop every mixin — yet
        // mixins are Dart's core composition mechanism (Flutter is built on
        // them). Emit `extends` for the base and `implements` for each mixin.
        if (this.language === 'dart' && child.type === 'superclass') {
          for (const t of child.namedChildren) {
            if (t.type === 'mixins') {
              for (const m of t.namedChildren) {
                if (m.type === 'type_identifier') {
                  this.unresolvedReferences.push({
                    fromNodeId: classId,
                    referenceName: getNodeText(m, this.source),
                    referenceKind: 'implements',
                    line: m.startPosition.row + 1,
                    column: m.startPosition.column,
                  });
                }
              }
            } else if (t.type === 'type_identifier') {
              this.unresolvedReferences.push({
                fromNodeId: classId,
                referenceName: getNodeText(t, this.source),
                referenceKind: 'extends',
                line: t.startPosition.row + 1,
                column: t.startPosition.column,
              });
            }
          }
          continue;
        }
        // Extract parent class/interface names
        // Java uses type_list wrapper: superclass -> type_identifier, extends_interfaces -> type_list -> type_identifier
        const typeList = child.namedChildren.find((c: SyntaxNode) => c.type === 'type_list');
        const targets = typeList ? typeList.namedChildren : [child.namedChild(0)];
        for (const target of targets) {
          if (target) {
            const name = supertypeName(target, this.source);
            this.unresolvedReferences.push({
              fromNodeId: classId,
              referenceName: name,
              referenceKind: 'extends',
              line: target.startPosition.row + 1,
              column: target.startPosition.column,
            });
          }
        }
      }

      // TypeScript: `interface Repo<T> extends Base, ns.Shape, Store<T>` — each
      // supertype is a `type` of the extends_type_clause. A parameterized one
      // (`generic_type`) is named by its `name` field: the index holds `Store`,
      // never `Store<T>`.
      if (child.type === 'extends_type_clause') {
        for (const target of child.childrenForFieldName('type')) {
          if (!target) continue;
          const named = target.type === 'generic_type' ? getChildByField(target, 'name') ?? target : target;
          this.unresolvedReferences.push({
            fromNodeId: classId,
            referenceName: getNodeText(named, this.source),
            referenceKind: 'extends',
            line: target.startPosition.row + 1,
            column: target.startPosition.column,
          });
        }
      }

      // C++ base classes: `class Derived : public Base, private Other` →
      // base_class_clause holds access specifiers + base type(s). Emit an extends
      // ref per base type (skip the public/private/protected keywords). A
      // templated base (`Base<int>`, `ns::Tpl<int>`) arrives as a `template_type`
      // or a `qualified_identifier` wrapping one; strip the `<…>` args so the ref
      // matches the bare class the template was defined as — `Base`, `ns::Tpl` —
      // instead of never resolving (#1043).
      if (child.type === 'base_class_clause') {
        for (const t of child.namedChildren) {
          if (
            t.type === 'type_identifier' ||
            t.type === 'qualified_identifier' ||
            t.type === 'template_type'
          ) {
            this.unresolvedReferences.push({
              fromNodeId: classId,
              referenceName: stripCppTemplateArgs(getNodeText(t, this.source)),
              referenceKind: 'extends',
              line: t.startPosition.row + 1,
              column: t.startPosition.column,
            });
          }
        }
      }

      if (
        child.type === 'implements_clause' ||
        child.type === 'class_interface_clause' ||
        child.type === 'super_interfaces' || // Java class implements
        child.type === 'interfaces' // Dart
      ) {
        // Extract implemented interfaces
        // Java uses type_list wrapper: super_interfaces -> type_list -> type_identifier
        const typeList = child.namedChildren.find((c: SyntaxNode) => c.type === 'type_list');
        const targets = typeList ? typeList.namedChildren : child.namedChildren;
        for (const iface of targets) {
          if (iface) {
            const name = supertypeName(iface, this.source);
            this.unresolvedReferences.push({
              fromNodeId: classId,
              referenceName: name,
              referenceKind: 'implements',
              line: iface.startPosition.row + 1,
              column: iface.startPosition.column,
            });
          }
        }
      }

      // Python superclass list: `class Flask(Scaffold, Mixin):`
      // argument_list contains identifier children for each parent class.
      // A parameterized base, `class Leaf(Base[str])`, is a `subscript` whose
      // value names the class; its full text (`Base[str]`) matched nothing.
      if (child.type === 'argument_list' && node.type === 'class_definition') {
        for (const base of child.namedChildren) {
          const arg = base.type === 'subscript' ? base.childForFieldName('value') : base;
          if (arg && (arg.type === 'identifier' || arg.type === 'attribute')) {
            const name = getNodeText(arg, this.source);
            this.unresolvedReferences.push({
              fromNodeId: classId,
              referenceName: name,
              referenceKind: 'extends',
              line: arg.startPosition.row + 1,
              column: arg.startPosition.column,
            });
          }
        }
      }

      // Go interface embedding: `type IRouter interface { IRoutes; Group(…) }`.
      // tree-sitter-go parses every element of an interface that is not a
      // method as a `type_elem`; one holding a single named type embeds that
      // interface. A union (`float32 | float64`), an underlying type (`~int`)
      // or a lone basic type (`int64`) is a type-set constraint instead.
      if (this.language === 'go' && child.type === 'type_elem') {
        const terms = child.namedChildren.filter((c: SyntaxNode) => c.type !== 'comment');
        const typeId = terms.length === 1 ? goEmbeddedTypeName(terms[0], this.source) : undefined;
        if (typeId) {
          this.unresolvedReferences.push({
            fromNodeId: classId,
            referenceName: getNodeText(typeId, this.source),
            referenceKind: 'extends',
            line: typeId.startPosition.row + 1,
            column: typeId.startPosition.column,
          });
        }
      }

      // Go struct embedding: field_declaration without field_identifier
      // e.g. `type DB struct { *Head; Queryable; sync.Mutex }` — no field name
      // means an embedded type, read the way an interface's is.
      // Go only: C, C++ and Objective-C members are field_declarations too, but
      // nest their name inside the declarator (`Cache* cache_;`, `jv elems[];`,
      // `Status Get(int);`), so this test read every such member's type as a
      // supertype. Their supertypes come from base_class_clause / superclass.
      if (this.language === 'go' && child.type === 'field_declaration') {
        const hasFieldIdentifier = child.namedChildren.some((c: SyntaxNode) => c.type === 'field_identifier');
        const typeId = hasFieldIdentifier ? undefined : goEmbeddedTypeName(getChildByField(child, 'type'), this.source);
        if (typeId) {
          this.unresolvedReferences.push({
            fromNodeId: classId,
            referenceName: getNodeText(typeId, this.source),
            referenceKind: 'extends',
            line: typeId.startPosition.row + 1,
            column: typeId.startPosition.column,
          });
        }
      }

      // Rust trait supertraits: `trait SubTrait: SuperTrait + Display { ... }`
      // trait_bounds contains type_identifier, generic_type, or higher_ranked_trait_bound children
      if (child.type === 'trait_bounds') {
        for (const bound of child.namedChildren) {
          let typeName: string | undefined;
          let posNode: SyntaxNode | undefined;

          if (bound.type === 'type_identifier') {
            typeName = getNodeText(bound, this.source);
            posNode = bound;
          } else if (bound.type === 'generic_type') {
            // e.g. `Deserialize<'de>`
            const inner = bound.namedChildren.find((c: SyntaxNode) => c.type === 'type_identifier');
            if (inner) { typeName = getNodeText(inner, this.source); posNode = inner; }
          } else if (bound.type === 'higher_ranked_trait_bound') {
            // e.g. `for<'de> Deserialize<'de>`
            const generic = bound.namedChildren.find((c: SyntaxNode) => c.type === 'generic_type');
            const typeId = generic?.namedChildren.find((c: SyntaxNode) => c.type === 'type_identifier')
              ?? bound.namedChildren.find((c: SyntaxNode) => c.type === 'type_identifier');
            if (typeId) { typeName = getNodeText(typeId, this.source); posNode = typeId; }
          }

          if (typeName && posNode) {
            this.unresolvedReferences.push({
              fromNodeId: classId,
              referenceName: typeName,
              referenceKind: 'extends',
              line: posNode.startPosition.row + 1,
              column: posNode.startPosition.column,
            });
          }
        }
      }

      // VB.NET: `Inherits Base` / `Implements IFoo, IBar(Of T)` are STATEMENTS
      // inside the class body (children of the class node), not header clauses.
      // Each name is a simple/qualified/generic reference; generics unwrap to
      // the base identifier and dotted paths keep the trailing segment.
      if (
        this.language === 'vbnet' &&
        (child.type === 'inherits_statement' || child.type === 'implements_statement')
      ) {
        const kind = child.type === 'inherits_statement' ? 'extends' : 'implements';
        for (const ref of child.namedChildren) {
          if (!ref || (ref.type !== 'simple_name' && ref.type !== 'qualified_name' && ref.type !== 'generic_name' && ref.type !== 'global_qualified_name')) continue;
          let name = getNodeText(ref, this.source);
          name = name.replace(/\(\s*Of\b[^)]*\)/gi, '');
          const lastDot = name.lastIndexOf('.');
          if (lastDot >= 0) name = name.slice(lastDot + 1);
          name = name.trim();
          if (!name) continue;
          this.unresolvedReferences.push({
            fromNodeId: classId,
            referenceName: name,
            referenceKind: kind,
            line: ref.startPosition.row + 1,
            column: ref.startPosition.column,
          });
        }
      }

      // C#: `class Movie : BaseItem, IPlugin` → base_list with identifier children
      // base_list combines both base class and interfaces in a single colon-separated list.
      // We emit all as 'extends' since the syntax doesn't distinguish them.
      if (child.type === 'base_list') {
        for (const baseType of child.namedChildren) {
          if (baseType) {
            // For generic base types like `ClientBase<T>`, extract just the type name
            const name = baseType.type === 'generic_name'
              ? getNodeText(baseType.namedChildren.find((c: SyntaxNode) => c.type === 'identifier') ?? baseType, this.source)
              : getNodeText(baseType, this.source);
            this.unresolvedReferences.push({
              fromNodeId: classId,
              referenceName: name,
              referenceKind: 'extends',
              line: baseType.startPosition.row + 1,
              column: baseType.startPosition.column,
            });
          }
        }
      }

      // Kotlin: `class Foo : Bar, Baz` → delegation_specifier > user_type > type_identifier
      // Also handles `class Foo : Bar()` → delegation_specifier > constructor_invocation > user_type
      // and `class Foo : Baz by impl` → delegation_specifier > explicit_delegation > user_type:
      // the class implements the interface it delegates (a function type names no class).
      if (child.type === 'delegation_specifier') {
        const userType = child.namedChildren.find((c: SyntaxNode) => c.type === 'user_type');
        const constructorInvocation = child.namedChildren.find((c: SyntaxNode) => c.type === 'constructor_invocation');
        const delegated = child.namedChildren
          .find((c: SyntaxNode) => c.type === 'explicit_delegation')
          ?.namedChildren.find((c: SyntaxNode) => c.type === 'user_type');
        const target = userType ?? constructorInvocation ?? delegated;
        if (target) {
          // `class K : Outer.Inner()` names the nested type by its whole
          // path (`Outer.Inner`), type arguments left out — not `Outer`.
          const typeNode = target.type === 'user_type'
            ? target
            : target.namedChildren.find((c: SyntaxNode) => c.type === 'user_type');
          const ids = typeNode?.namedChildren.filter((c: SyntaxNode) => c.type === 'type_identifier') ?? [];
          const typeId = ids[0] ?? typeNode ?? target;
          const name = ids.length > 0 ? ids.map((c: SyntaxNode) => getNodeText(c, this.source)).join('.') : getNodeText(typeId, this.source);
          this.unresolvedReferences.push({
            fromNodeId: classId,
            referenceName: name,
            referenceKind: 'extends',
            line: typeId.startPosition.row + 1,
            column: typeId.startPosition.column,
          });
        }
      }

      // Swift: inheritance_specifier > user_type > type_identifier
      // Used for class inheritance, protocol conformance, and protocol inheritance
      if (child.type === 'inheritance_specifier') {
        const userType = child.namedChildren.find((c: SyntaxNode) => c.type === 'user_type');
        const typeId = userType?.namedChildren.find((c: SyntaxNode) => c.type === 'type_identifier');
        if (typeId) {
          const name = getNodeText(typeId, this.source);
          this.unresolvedReferences.push({
            fromNodeId: classId,
            referenceName: name,
            referenceKind: 'extends',
            line: typeId.startPosition.row + 1,
            column: typeId.startPosition.column,
          });
        }
      }

      // JavaScript class_heritage has bare identifier without extends_clause wrapper
      // e.g. `class Foo extends Bar {}` → class_heritage → identifier("Bar")
      if (
        (child.type === 'identifier' || child.type === 'type_identifier') &&
        node.type === 'class_heritage'
      ) {
        const name = getNodeText(child, this.source);
        this.unresolvedReferences.push({
          fromNodeId: classId,
          referenceName: name,
          referenceKind: 'extends',
          line: child.startPosition.row + 1,
          column: child.startPosition.column,
        });
      }

      // Recurse into container nodes (e.g. field_declaration_list in Go structs,
      // class_heritage in TypeScript which wraps extends_clause/implements_clause)
      if (child.type === 'field_declaration_list' || child.type === 'class_heritage') {
        this.extractInheritance(child, classId);
      }

      // CFML cfscript `component extends="Base" implements="IFoo,IBar" { ... }`
      // (also covers `interface extends="IBase" { ... }`, which reuses the same
      // component_attribute shape). Attributes are generic name=value pairs —
      // (identifier label, expression value) — not a dedicated extends_clause,
      // so filter by the label text. `implements` is a comma-separated list.
      if (child.type === 'component_attribute' && node.type === 'component') {
        const label = child.namedChildren.find((c: SyntaxNode) => c.type === 'identifier');
        const value = child.namedChildren.find((c: SyntaxNode) => c.type !== 'identifier');
        if (label && value) {
          const labelText = getNodeText(label, this.source).toLowerCase();
          if (labelText === 'extends' || labelText === 'implements') {
            const valueText = getNodeText(value, this.source).replace(/^["']|["']$/g, '');
            const names = labelText === 'implements'
              ? valueText.split(',').map((s) => s.trim()).filter(Boolean)
              : [valueText.trim()].filter(Boolean);
            for (const name of names) {
              this.unresolvedReferences.push({
                fromNodeId: classId,
                referenceName: name,
                referenceKind: labelText === 'implements' ? 'implements' : 'extends',
                line: value.startPosition.row + 1,
                column: value.startPosition.column,
              });
            }
          }
        }
      }
    }
  }

  /**
   * Rust `impl Trait for Type` — creates an implements edge from Type to Trait.
   * For plain `impl Type { ... }` (no trait), no inheritance edge is needed.
   */
  private extractRustImplItem(node: SyntaxNode): void {
    // `impl Trait for Type` carries the trait in the grammar's `trait` field;
    // an inherent `impl Type { … }` has none and needs no inheritance edge.
    const traitNode = getChildByField(node, 'trait');
    if (!traitNode) return;

    // Full text, so a scoped path (`std::fmt::Display`) and a generic trait
    // (`From<u32>`) keep their spelling.
    const traitName = getNodeText(traitNode, this.source);

    // The implementing type from the `type` field (#1588). The old positional
    // scan took the LAST type-shaped child, which for a parameterized
    // implementing type (`BufSource<T>`, `Parents<'a>`, `&Foo`) was the trait.
    const typeName = rustImplTypeName(getChildByField(node, 'type'), this.source);
    if (!typeName) return;

    // Find the struct/type node for the implementing type
    const typeNodeId = this.findNodeByName(typeName);
    if (typeNodeId) {
      this.unresolvedReferences.push({
        fromNodeId: typeNodeId,
        referenceName: traitName,
        referenceKind: 'implements',
        line: traitNode.startPosition.row + 1,
        column: traitNode.startPosition.column,
      });
    }
  }

  /**
   * Find a previously-extracted node by name (used for back-references like impl blocks)
   */
  private findNodeByName(name: string): string | undefined {
    for (const node of this.nodes) {
      if (node.name === name && (node.kind === 'struct' || node.kind === 'union' || node.kind === 'enum' || node.kind === 'class')) {
        return node.id;
      }
    }
    return undefined;
  }

  /**
   * Languages that support type annotations (TypeScript, etc.)
   */
  private readonly TYPE_ANNOTATION_LANGUAGES = new Set([
    'typescript', 'tsx', 'arkts', 'dart', 'kotlin', 'swift', 'rust', 'go', 'java', 'csharp', 'scala', 'php',
  ]);

  /**
   * PHP pseudo-types and `self`/`static`/`parent` that aren't project symbols.
   * (Scalar primitives parse as `primitive_type` and are skipped structurally.)
   */
  private readonly PHP_PSEUDO_TYPES = new Set([
    'self', 'static', 'parent', 'mixed', 'object', 'iterable', 'callable', 'void',
    'null', 'false', 'true', 'never', 'array', 'int', 'float', 'string', 'bool',
  ]);

  /**
   * Built-in/primitive type names that shouldn't create references
   */
  private readonly BUILTIN_TYPES = BUILTIN_TYPE_NAMES;

  /**
   * Extract type references from type annotations on a function/method/field node.
   * Creates 'references' edges for parameter types, return types, and field types.
   */
  private extractTypeAnnotations(node: SyntaxNode, nodeId: string): void {
    if (!this.extractor) return;
    if (!this.TYPE_ANNOTATION_LANGUAGES.has(this.language)) return;

    // C# tree-sitter doesn't produce `type_identifier` leaves — it uses
    // `identifier`, `predefined_type`, `qualified_name`, `generic_name`,
    // etc. — so the generic walker below emits zero references for it.
    // Dispatch to a C#-aware path that only walks type-position subtrees
    // (the `type` field of a parameter/method/property/field), so
    // parameter NAMES never accidentally surface as type refs (#381).
    if (this.language === 'csharp') {
      this.extractCsharpTypeRefs(node, nodeId);
      return;
    }

    // PHP type-hints are `named_type`/`optional_type`/`union_type` wrapping a
    // `name`/`qualified_name` — never `type_identifier` — so the generic walker
    // below emits nothing for them. Dispatch to a PHP-aware path that walks only
    // type positions (parameter / return / property types), so type-hinted
    // dependencies (the constructor-injected contracts that dominate Laravel) are
    // recorded and a `variable_name` like `$events` never mis-emits as a ref.
    if (this.language === 'php') {
      this.extractPhpTypeRefs(node, nodeId);
      return;
    }

    // Dart: a `method_signature` wraps the real `function_signature` (where the
    // params and return type live), and the return type is a bare
    // `type_identifier` child, not a `type` field — so getChildByField below
    // finds neither. Walk the inner signature: param names / the method name are
    // `identifier` (not `type_identifier`), so only types surface.
    if (this.language === 'dart') {
      let sig: SyntaxNode | undefined = node;
      if (node.type === 'method_signature') {
        sig = node.namedChildren.find(
          (c: SyntaxNode) =>
            c.type === 'function_signature' ||
            c.type === 'getter_signature' ||
            c.type === 'setter_signature' ||
            c.type === 'constructor_signature' ||
            c.type === 'factory_constructor_signature'
        ) ?? node;
      }
      // A redirecting factory names the class it constructs after `=`, then
      // perhaps that class's constructor (`= _$QuestionImpl.fromJson`, which
      // parses as two type_identifiers). Neither the constructor nor an import
      // prefix is a type, and Dart writes types UpperCamel.
      if (sig.type === 'redirecting_factory_constructor_signature') {
        for (const child of sig.namedChildren) {
          if (child.type !== 'type_identifier' || /^[_$]*[A-Z]/.test(child.text)) {
            this.extractTypeRefsFromSubtree(child, nodeId);
          }
        }
        return;
      }
      this.extractTypeRefsFromSubtree(sig, nodeId);
      return;
    }

    // Extract parameter type annotations. Scala curries — `def f(a)(implicit
    // M: TC)` has MULTIPLE `parameters` siblings, and the typeclass is almost
    // always in the trailing implicit list — so walk every parameter list, not
    // just getChildByField's first match.
    if (this.language === 'scala') {
      for (const pc of node.namedChildren) {
        if (pc.type === 'parameters') this.extractTypeRefsFromSubtree(pc, nodeId);
      }
    } else {
      const params = getChildByField(node, this.extractor.paramsField || 'parameters');
      if (params) {
        const cacheNestedParameters = this.language === 'typescript' || this.language === 'tsx';
        this.extractTypeRefsFromSubtree(params, nodeId, cacheNestedParameters);
      }
    }

    // Extract return type annotation
    const returnType = getChildByField(node, this.extractor.returnField || 'return_type');
    if (returnType) {
      this.extractTypeRefsFromSubtree(returnType, nodeId);
    }

    // Scala context bounds / type-parameter bounds: `def f[A: Monoid]`,
    // `[F[_]: Monad]`, `[A <: Foo]` carry the bound type inside `type_parameters`.
    // This is THE pervasive way a typeclass is required in Scala, yet the bound
    // never appears in the value parameters. Param NAMES are `identifier` (not
    // `type_identifier`), so only the bound types surface. Scala-only: in other
    // languages a `type_parameters` child holds declaration names as
    // `type_identifier` (TS `<T>`), which would wrongly surface as refs.
    if (this.language === 'scala') {
      const typeParams = node.namedChildren.find(
        (c: SyntaxNode) => c.type === 'type_parameters'
      );
      if (typeParams) {
        this.extractTypeRefsFromSubtree(typeParams, nodeId);
      }
    }

    // Extract direct type annotation (for class fields like `model: ITextModel`)
    const typeAnnotation = node.namedChildren.find(
      (c: SyntaxNode) => c.type === 'type_annotation'
    );
    if (typeAnnotation) {
      this.extractTypeRefsFromSubtree(typeAnnotation, nodeId);
    }
  }

  /**
   * Extract C# type references from a node that owns a type position —
   * a method/constructor declaration, a property declaration, or a
   * field declaration (which wraps `variable_declaration → type`).
   *
   * Walks ONLY into known type fields, so parameter names like
   * `request` in `Build(UserDto request)` are never mis-emitted as
   * type references. Once inside a type subtree, `walkCsharpTypePosition`
   * recognizes C#'s actual type-leaf node kinds (`identifier`,
   * `qualified_name`, `generic_name`, `array_type`, `nullable_type`,
   * `tuple_type`, …) — none of which are `type_identifier`. Closes #381.
   */
  private extractCsharpTypeRefs(node: SyntaxNode, nodeId: string): void {
    // A property's type is under the `type` field; a method/constructor's RETURN
    // type is under `returns` (tree-sitter-c-sharp 0.23.x — older builds used
    // `type` for both). A node carries only one of the two, so checking both
    // covers return types and property types without conflating them.
    const directType = getChildByField(node, 'type') ?? getChildByField(node, 'returns');
    if (directType) this.walkCsharpTypePosition(directType, nodeId);

    // Field declarations wrap declarators in a `variable_declaration`
    // whose `type` field carries the type. The outer `field_declaration`
    // has no `type` field of its own, so the call above is a no-op here
    // and we descend one level.
    const varDecl = node.namedChildren.find((c: SyntaxNode) => c.type === 'variable_declaration');
    if (varDecl) {
      const vdType = getChildByField(varDecl, 'type');
      if (vdType) this.walkCsharpTypePosition(vdType, nodeId);
    }

    // Method / constructor parameters. The field name on
    // `method_declaration` is `parameters`; it points at a
    // `parameter_list` whose `parameter` children each have their own
    // `type` field. Walking ONLY the type field skips parameter NAMES,
    // which would otherwise mis-emit as type references.
    const params = getChildByField(node, 'parameters');
    if (params) {
      for (const child of params.namedChildren) {
        if (!child || child.type !== 'parameter') continue;
        const paramType = getChildByField(child, 'type');
        if (paramType) this.walkCsharpTypePosition(paramType, nodeId);
      }
    }
  }

  /**
   * A Dart 3.13 primary constructor in a class or enum header, `class
   * Point(final Offset origin, {Size? size})`: the types its parameters name
   * are the type's, as a field's declared type is, since a `final` or `var`
   * parameter declares one (#3270). The native kernel's
   * `primary_ctor_type_refs` mirrors it.
   */
  private extractDartPrimaryCtorRefs(node: SyntaxNode, ownerId: string): void {
    if (this.language !== 'dart') return;
    const ctor = getChildByField(node, 'primary_constructor');
    const parameters = ctor ? getChildByField(ctor, 'parameters') : null;
    if (parameters) pushDartTypeRefs(parameters, ownerId, (ref) => this.unresolvedReferences.push(ref));
  }

  /**
   * A named Dart 3.13 primary constructor, `class Point.origin(final int x)`,
   * is the type's named constructor as `Point.origin(…)` in its body would
   * be: a method named `origin` that returns the type, which a call
   * `Point.origin(…)` links. An unnamed one, like `Point()`, mints no node
   * (#3270). The native kernel's `named_primary_ctor` mirrors it.
   */
  private extractDartNamedPrimaryCtor(node: SyntaxNode, typeName: string): void {
    if (this.language !== 'dart') return;
    const ctor = getChildByField(node, 'primary_constructor');
    const name = ctor ? getChildByField(ctor, 'name') : null;
    if (!ctor || name?.type !== 'identifier') return;
    const parameters = getChildByField(ctor, 'parameters');
    const signature = parameters ? getNodeText(parameters, this.source).trim() : '';
    this.createNode('method', getNodeText(name, this.source), ctor, {
      signature: signature || undefined,
      visibility: 'public',
      isAsync: false,
      isStatic: false,
      returnType: typeName,
    });
  }

  /**
   * Record the dependencies declared by a C# PRIMARY CONSTRUCTOR
   * (`class Svc(IRepo repo, [FromKeyedServices("k")] ICache cache) { … }`,
   * C# 12+). The parameter list hangs off the class/struct/record declaration
   * as an unnamed-field `parameter_list` child (not the `parameters` field a
   * method uses), so it's found by node type. Each parameter's declared type
   * becomes a `references` edge from the owning type — these are exactly the
   * services a DI-registered type depends on, so impact/blast-radius and
   * "who depends on this contract" now see them. No-op when there's no primary
   * constructor. (#237)
   */
  private extractCsharpPrimaryCtorParamRefs(node: SyntaxNode, ownerId: string): void {
    if (this.language !== 'csharp') return;
    const paramList = node.namedChildren.find((c: SyntaxNode) => c.type === 'parameter_list');
    if (!paramList) return;
    for (const param of paramList.namedChildren) {
      if (!param || param.type !== 'parameter') continue;
      const paramType = getChildByField(param, 'type');
      if (paramType) this.walkCsharpTypePosition(paramType, ownerId);
    }
  }

  /**
   * Walk a C# subtree that is KNOWN to be in a type position
   * (return type, parameter type, property type, field type, generic
   * argument). Identifiers here are type names, not parameter names.
   */
  private walkCsharpTypePosition(node: SyntaxNode, fromNodeId: string): void {
    // `predefined_type` is int/string/bool/etc. — never a project ref.
    if (node.type === 'predefined_type') return;

    // Bare type name: `Foo` in `Foo bar`, or the `Foo` inside `List<Foo>`.
    if (node.type === 'identifier') {
      const name = getNodeText(node, this.source);
      if (name && !this.BUILTIN_TYPES.has(name)) {
        this.unresolvedReferences.push({
          fromNodeId,
          referenceName: name,
          referenceKind: 'references',
          line: node.startPosition.row + 1,
          column: node.startPosition.column,
        });
      }
      return;
    }

    // `Namespace.Foo` → the rightmost identifier is the type. Emit the
    // full qualified name as the reference; the resolver can still match
    // on the trailing simple name when needed.
    if (node.type === 'qualified_name') {
      const text = getNodeText(node, this.source);
      const last = text.split('.').pop() ?? text;
      if (last && !this.BUILTIN_TYPES.has(last)) {
        this.unresolvedReferences.push({
          fromNodeId,
          referenceName: last,
          referenceKind: 'references',
          line: node.startPosition.row + 1,
          column: node.startPosition.column,
        });
      }
      return;
    }

    // `(int Code, Foo Payload)` — tuple element has BOTH a `type` and a
    // `name` field; descending into all named children would mis-emit
    // the element name (`Code`, `Payload`) as a type ref. Walk only the
    // type field.
    if (node.type === 'tuple_element') {
      const t = getChildByField(node, 'type');
      if (t) this.walkCsharpTypePosition(t, fromNodeId);
      return;
    }

    // Composite type nodes — recurse into named children. Covers
    // `generic_name` (head identifier + `type_argument_list`),
    // `nullable_type`, `array_type`, `pointer_type`, `tuple_type`,
    // `ref_type`, and any newer wrapping shapes the grammar adds.
    // Identifiers reached here are all type-positional (parameter/field
    // names are gated out before we descend).
    for (const child of node.namedChildren) {
      if (child) this.walkCsharpTypePosition(child, fromNodeId);
    }
  }

  /**
   * Extract PHP type references from a method/function/property declaration.
   * Walks ONLY type positions: each parameter's type child (inside
   * `formal_parameters`), the return type, and a property's type — all
   * `named_type` / `optional_type` / `union_type` / … direct children. Parameter
   * and property NAMES are `variable_name` (`$x`), never type nodes, so they
   * can't be mis-emitted.
   */
  private extractPhpTypeRefs(node: SyntaxNode, nodeId: string): void {
    const params = node.namedChildren.find((c: SyntaxNode) => c.type === 'formal_parameters');
    if (params) {
      for (const p of params.namedChildren) {
        // simple_parameter / property_promotion_parameter / variadic_parameter
        for (const c of p.namedChildren) {
          if (PHP_TYPE_NODES.has(c.type)) this.walkPhpTypePosition(c, nodeId);
        }
      }
    }
    // Return type (method/function) and property type are TYPE nodes that are
    // DIRECT children of the declaration.
    for (const c of node.namedChildren) {
      if (PHP_TYPE_NODES.has(c.type)) this.walkPhpTypePosition(c, nodeId);
    }
  }

  /** Walk a PHP subtree KNOWN to be in a type position; emit class/interface refs. */
  private walkPhpTypePosition(node: SyntaxNode, fromNodeId: string): void {
    if (node.type === 'primitive_type') return; // int/string/void/…
    if (node.type === 'name') {
      const name = getNodeText(node, this.source);
      if (name && !this.PHP_PSEUDO_TYPES.has(name)) {
        this.unresolvedReferences.push({
          fromNodeId, referenceName: name, referenceKind: 'references',
          line: node.startPosition.row + 1, column: node.startPosition.column,
        });
      }
      return;
    }
    if (node.type === 'qualified_name') {
      // `App\Contracts\Logger` → match on the trailing simple name (what the
      // class node is stored as, and what a `use` import brings into scope).
      const last = getNodeText(node, this.source).split('\\').pop() ?? '';
      if (last && !this.PHP_PSEUDO_TYPES.has(last)) {
        this.unresolvedReferences.push({
          fromNodeId, referenceName: last, referenceKind: 'references',
          line: node.startPosition.row + 1, column: node.startPosition.column,
        });
      }
      return;
    }
    // optional_type / nullable_type / union_type / intersection_type / named_type → recurse
    for (const child of node.namedChildren) {
      if (child) this.walkPhpTypePosition(child, fromNodeId);
    }
  }

  /**
   * Extract type references from a variable's type annotation.
   */
  private extractVariableTypeAnnotation(node: SyntaxNode, nodeId: string): void {
    if (!this.TYPE_ANNOTATION_LANGUAGES.has(this.language)) return;

    // Find type_annotation child (covers TS `: Type`, Rust `: Type`, etc.)
    const typeAnnotation = node.namedChildren.find(
      (c: SyntaxNode) => c.type === 'type_annotation'
    );
    if (typeAnnotation) {
      this.extractTypeRefsFromSubtree(typeAnnotation, nodeId);
    }
  }

  /**
   * Walk a subtree in source order and extract all type_identifier references.
   * Handles unions, intersections, generics, arrays, etc.
   */
  private extractTypeRefsFromSubtree(root: SyntaxNode, fromNodeId: string, cacheNestedParameters = false): void {
    const pending: Array<SyntaxNode | { parameterId: number; start: number }> = [root];
    while (pending.length > 0) {
      const next = pending.pop()!;
      if ('parameterId' in next) {
        this.nestedParameterTypeRefs ??= new Map();
        this.nestedParameterTypeRefs.set(next.parameterId, { start: next.start, end: this.unresolvedReferences.length });
        continue;
      }

      const nodeType = next.type;
      if (nodeType === 'type_identifier') {
        const typeName = getNodeText(next, this.source);
        if (typeName && !this.BUILTIN_TYPES.has(typeName)) {
          this.unresolvedReferences.push({
            fromNodeId,
            referenceName: typeName,
            referenceKind: 'references',
            line: next.startPosition.row + 1,
            column: next.startPosition.column,
          });
        }
        continue;
      }

      if (cacheNestedParameters && nodeType === 'formal_parameters') {
        // A named function in a default contributes its parameter types to
        // the enclosing scan, then gets those same references as its own.
        const cached = this.nestedParameterTypeRefs?.get(next.id);
        if (cached) {
          for (let i = cached.start; i < cached.end; i++) {
            this.unresolvedReferences.push({ ...this.unresolvedReferences[i]!, fromNodeId });
          }
          continue;
        }
        if (next !== root) {
          pending.push({ parameterId: next.id, start: this.unresolvedReferences.length });
        }
      }

      const children = next.namedChildren;
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child) pending.push(child);
      }
    }
  }

  /**
   * Handle Pascal-specific AST structures.
   * Returns true if the node was fully handled and children should be skipped.
   */
  private visitPascalNode(node: SyntaxNode): boolean {
    const nodeType = node.type;

    // Unit/Program/Library → module node
    if (nodeType === 'unit' || nodeType === 'program' || nodeType === 'library') {
      const moduleNameNode = node.namedChildren.find(
        (c: SyntaxNode) => c.type === 'moduleName'
      );
      const name = moduleNameNode ? getNodeText(moduleNameNode, this.source) : '';
      // Fallback to filename without extension if module name is empty
      const moduleName = name || path.basename(this.filePath).replace(/\.[^.]+$/, '');
      this.createNode('module', moduleName, node);
      // Continue visiting children (interface/implementation sections)
      for (const child of node.namedChildren) {
        if (child) this.visitNode(child);
      }
      return true;
    }

    // declType wraps declClass/declIntf/declEnum/type-alias
    // The name lives on declType, the inner node determines the kind
    if (nodeType === 'declType') {
      this.extractPascalDeclType(node);
      return true;
    }

    // declUses → import nodes for each unit name
    if (nodeType === 'declUses') {
      this.extractPascalUses(node);
      return true;
    }

    // declConsts → container; visit children for individual declConst
    if (nodeType === 'declConsts') {
      for (const child of node.namedChildren) {
        if (child?.type === 'declConst') {
          this.extractPascalConst(child);
        }
      }
      return true;
    }

    // declConst at top level (outside declConsts)
    if (nodeType === 'declConst') {
      this.extractPascalConst(node);
      return true;
    }

    // declTypes → container for type declarations
    if (nodeType === 'declTypes') {
      for (const child of node.namedChildren) {
        if (child) this.visitNode(child);
      }
      return true;
    }

    // declVars → container for variable declarations
    if (nodeType === 'declVars') {
      for (const child of node.namedChildren) {
        if (child?.type === 'declVar') {
          const nameNode = getChildByField(child, 'name');
          if (nameNode) {
            const name = getNodeText(nameNode, this.source);
            this.createNode('variable', name, child);
          }
        }
      }
      return true;
    }

    // defProc → attach the implementation to its declaration and extract calls.
    if (nodeType === 'defProc') {
      this.extractPascalDefProc(node);
      return true;
    }

    // declProp → property node
    if (nodeType === 'declProp') {
      const nameNode = getChildByField(node, 'name');
      if (nameNode) {
        const name = getNodeText(nameNode, this.source);
        const visibility = this.extractor!.getVisibility?.(node);
        this.createNode('property', name, node, { visibility });
      }
      return true;
    }

    // declField → field node
    if (nodeType === 'declField') {
      const nameNode = getChildByField(node, 'name');
      if (nameNode) {
        const name = getNodeText(nameNode, this.source);
        const visibility = this.extractor!.getVisibility?.(node);
        this.createNode('field', name, node, { visibility });
      }
      return true;
    }

    // declSection → visit children (propagates visibility via getVisibility)
    if (nodeType === 'declSection') {
      for (const child of node.namedChildren) {
        if (child) this.visitNode(child);
      }
      return true;
    }

    // exprCall → extract function call reference
    if (nodeType === 'exprCall') {
      this.extractPascalCall(node);
      return true;
    }

    // interface/implementation sections → visit children
    if (nodeType === 'interface' || nodeType === 'implementation') {
      for (const child of node.namedChildren) {
        if (child) this.visitNode(child);
      }
      return true;
    }

    // block (begin..end) → visit for calls. Outside a routine — a program's
    // main block, `initialization` and `finalization` — the names in it are
    // the unit's (#2514). Where the tree has errors, a block outside a routine
    // (a `blockTr` there) may be the body of one whose header didn't parse;
    // the source text says whose it is.
    if (nodeType === 'block' || nodeType === 'blockTr' || nodeType === 'initialization' || nodeType === 'finalization') {
      const outside = this.pascalScopes.length === 0;
      if (outside) {
        this.pascalScopes.push({ locals: new Map([['result', null]]), classQn: null, routine: null, startLine: 0 });
      }
      // A `blockTr` may also hold declarations, which are walked as they always were.
      this.visitPascalBlock(node, nodeType === 'blockTr');
      if (outside) this.pascalScopes.pop();
      return true;
    }

    return false;
  }

  /**
   * Extract a Pascal declType node (class, interface, enum, or type alias)
   */
  private extractPascalDeclType(node: SyntaxNode): void {
    const declared = getChildByField(node, 'name');
    const swallowed = this.pascalSwallowedTypeName(node);
    const nameNode = swallowed ?? declared;
    if (!nameNode) return;
    const name = getNodeText(nameNode, this.source);
    // The type the grammar could not read keeps its name, as an alias, and
    // the class it ran into starts at its own name.
    if (swallowed && declared) this.createNode('type_alias', getNodeText(declared, this.source), declared);
    const startAtName = (created: Node | null): void => {
      if (!created || !swallowed) return;
      created.startLine = swallowed.startPosition.row + 1;
      created.startColumn = swallowed.startPosition.column;
    };

    // Find the inner type declaration
    const declClass = node.namedChildren.find(
      (c: SyntaxNode) => c.type === 'declClass'
    );
    // A class or record helper (`TFooHelper = class helper for TFoo`) is a
    // type of its own, whose methods are written like a class's.
    const declHelper = node.namedChildren.find(
      (c: SyntaxNode) => c.type === 'declHelper'
    );
    const declIntf = node.namedChildren.find(
      (c: SyntaxNode) => c.type === 'declIntf'
    );
    const typeChild = node.namedChildren.find(
      (c: SyntaxNode) => c.type === 'type'
    );

    if (declClass || declHelper) {
      const body = (declClass ?? declHelper)!;
      const classNode = this.createNode('class', name, node,
        declHelper ? { signature: this.pascalHelperSignature(declHelper) } : undefined);
      startAtName(classNode);
      if (classNode) {
        // Extract inheritance from typeref children of declClass
        if (declClass) this.extractPascalInheritance(declClass, classNode.id);
        else this.extractPascalHelperTypes(declHelper!, classNode.id);
        // Visit class body
        this.nodeStack.push(classNode.id);
        for (const child of body.namedChildren) {
          if (child) this.visitNode(child);
        }
        this.nodeStack.pop();
      }
    } else if (declIntf) {
      const ifaceNode = this.createNode('interface', name, node);
      startAtName(ifaceNode);
      if (ifaceNode) {
        // Visit interface members
        this.nodeStack.push(ifaceNode.id);
        for (const child of declIntf.namedChildren) {
          if (child) this.visitNode(child);
        }
        this.nodeStack.pop();
      }
    } else if (typeChild) {
      // Check if it contains a declEnum
      const declEnum = typeChild.namedChildren.find(
        (c: SyntaxNode) => c.type === 'declEnum'
      );
      if (declEnum) {
        const enumNode = this.createNode('enum', name, node);
        if (enumNode) {
          // Extract enum members
          this.nodeStack.push(enumNode.id);
          for (const child of declEnum.namedChildren) {
            if (child?.type === 'declEnumValue') {
              const memberName = getChildByField(child, 'name');
              if (memberName) {
                this.createNode('enum_member', getNodeText(memberName, this.source), child);
              }
            }
          }
          this.nodeStack.pop();
        }
      } else {
        // Simple type alias: type TFoo = string / type TFoo = Integer
        this.createNode('type_alias', name, node);
      }
    } else {
      // Fallback: could be a forward declaration or simple alias
      this.createNode('type_alias', name, node);
    }
  }

  /**
   * Extract Pascal uses clause into individual import nodes
   */
  private extractPascalUses(node: SyntaxNode): void {
    const importText = getNodeText(node, this.source).trim();
    for (const child of node.namedChildren) {
      if (child?.type === 'moduleName') {
        const unitName = getNodeText(child, this.source);
        this.createNode('import', unitName, child, {
          signature: importText,
        });
        // Create unresolved reference for resolution
        if (this.nodeStack.length > 0) {
          const parentId = this.nodeStack[this.nodeStack.length - 1];
          if (parentId) {
            this.unresolvedReferences.push({
              fromNodeId: parentId,
              referenceName: unitName,
              referenceKind: 'imports',
              line: child.startPosition.row + 1,
              column: child.startPosition.column,
            });
          }
        }
      }
    }
  }

  /**
   * Extract a Pascal constant declaration
   */
  private extractPascalConst(node: SyntaxNode): void {
    const nameNode = getChildByField(node, 'name');
    if (!nameNode) return;
    const name = getNodeText(nameNode, this.source);
    const defaultValue = node.namedChildren.find(
      (c: SyntaxNode) => c.type === 'defaultValue'
    );
    const sig = defaultValue ? getNodeText(defaultValue, this.source) : undefined;
    this.createNode('constant', name, node, { signature: sig });
  }

  /**
   * Extract Pascal inheritance (extends/implements) from declClass typeref children
   */
  private extractPascalInheritance(declClass: SyntaxNode, classId: string): void {
    const typerefs = declClass.namedChildren.filter(
      (c: SyntaxNode) => c.type === 'typeref'
    );
    for (let i = 0; i < typerefs.length; i++) {
      const ref = typerefs[i]!;
      const name = getNodeText(ref, this.source);
      this.unresolvedReferences.push({
        fromNodeId: classId,
        referenceName: name,
        referenceKind: i === 0 ? 'extends' : 'implements',
        line: ref.startPosition.row + 1,
        column: ref.startPosition.column,
      });
    }
  }

  /**
   * The types a helper names: the helper it descends from
   * (`class helper(TBaseHelper) for TFoo`), which it extends, and the type it
   * helps, after `for`, which it references (a helper is no subclass of it).
   */
  private extractPascalHelperTypes(declHelper: SyntaxNode, classId: string): void {
    let afterFor = false;
    for (const child of declHelper.children) {
      if (child.type === 'kFor') {
        afterFor = true;
      } else if (child.type === 'typeref') {
        this.unresolvedReferences.push({
          fromNodeId: classId,
          referenceName: getNodeText(child, this.source),
          referenceKind: afterFor ? 'references' : 'extends',
          line: child.startPosition.row + 1,
          column: child.startPosition.column,
        });
        if (afterFor) return;
      }
    }
  }

  /** A helper's head as written, spaces collapsed: `class helper for TFoo`, `record helper(TBase) for TFoo`. */
  private pascalHelperSignature(declHelper: SyntaxNode): string {
    let end = declHelper.startIndex;
    let afterFor = false;
    for (const child of declHelper.children) {
      if (child.type === 'kFor') afterFor = true;
      else if (afterFor && child.type === 'typeref') {
        end = child.endIndex;
        break;
      }
    }
    return this.source.substring(declHelper.startIndex, end).replace(/\s+/g, ' ').trim();
  }

  /** Parameter types and modifiers identify overloads; names, grouping and defaults do not. */
  private pascalRoutineParams(header: SyntaxNode): string[] {
    return (getChildByField(header, 'args')?.namedChildren ?? [])
      .filter((arg) => arg.type === 'declArg')
      .flatMap((arg) => {
        const modifier = arg.namedChildren.find((c) => c.type === 'kConst' || c.type === 'kVar' || c.type === 'kOut')?.type ?? '';
        const type = this.pascalTypeTokens(getChildByField(arg, 'type'));
        return arg.namedChildren.filter((c) => c.type === 'identifier').map(() => `${modifier}:${type}`);
      });
  }

  /**
   * The result type a function or an operator declares: `class operator
   * Implicit(const A: TDocValue): RawUtf8` and its `: Boolean` overload
   * differ by it alone. '' for a procedure.
   */
  private pascalRoutineResult(header: SyntaxNode): string {
    // A header the parse broke can hold its result as a bare `typeref`.
    return this.pascalTypeTokens(header.namedChildren.find((c) => c.type === 'type' || c.type === 'typeref') ?? null);
  }

  private pascalDeclaresOverload(header: SyntaxNode): boolean {
    return header.namedChildren.some((c) => c.type === 'procAttribute' && c.namedChildren.some((a) => a.type === 'kOverload'));
  }

  private pascalTypeTokens(node: SyntaxNode | null): string {
    if (!node || node.type === 'comment' || node.type === 'pp') return '';
    return node.childCount ? node.children.map((c) => this.pascalTypeTokens(c)).join('') : getNodeText(node, this.source).toLowerCase();
  }

  /** Generic parameters can carry constraints only in the declaration. */
  private pascalRoutineName(node: SyntaxNode | null): string {
    if (!node) return '';
    if (node.type === 'genericTpl') {
      const arity = (getChildByField(node, 'args')?.namedChildren ?? [])
        .filter((arg) => arg.type === 'genericArg')
        .reduce((count, arg) => count + arg.namedChildren.filter((c) => c.type === 'identifier').length, 0);
      return `${this.pascalRoutineName(getChildByField(node, 'entity'))}<${arity}>`;
    }
    if (node.type === 'genericDot') {
      return `${this.pascalRoutineName(getChildByField(node, 'lhs'))}.${this.pascalRoutineName(getChildByField(node, 'rhs'))}`;
    }
    return getNodeText(node, this.source).trim().toLowerCase();
  }

  /**
   * The class a `declType` declares when a type before it that the grammar
   * cannot read ran into it: `TPercent = 0 .. 100;` (HeidiSQL's
   * VirtualTrees) or `TBits = set of 0..255;` (mORMot) parses as one type
   * declaration holding the next class, whose own `TArea =` is left as an
   * error right before the class body. Null for any other declaration.
   */
  private pascalSwallowedTypeName(declType: SyntaxNode): SyntaxNode | null {
    const parts = declType.namedChildren;
    const at = parts.findIndex((c) => c.type === 'declClass' || c.type === 'declHelper' || c.type === 'declIntf');
    const error = at > 0 ? parts[at - 1]! : null;
    if (error?.type !== 'ERROR') return null;
    const eq = error.namedChildren[error.namedChildCount - 1];
    if (eq?.type !== 'kEq') return null;
    // The last name before the `=`, wherever the broken type put it.
    let name: SyntaxNode | null = null;
    const walk = (n: SyntaxNode): void => {
      if (n.startIndex >= eq.startIndex) return;
      if (n.type === 'identifier') name = n;
      else for (const c of n.namedChildren) walk(c);
    };
    walk(error);
    const found = name as SyntaxNode | null;
    return found && this.source.substring(found.endIndex, eq.startIndex).trim() === '' ? found : null;
  }

  private indexPascalRoutine(node: Node, header: SyntaxNode): void {
    const parts = [this.pascalRoutineName(getChildByField(header, 'name'))];
    for (let parent = header.parent; parent; parent = parent.parent) {
      if (parent.type === 'declType') parts.unshift(this.pascalRoutineName(this.pascalSwallowedTypeName(parent) ?? getChildByField(parent, 'name')));
    }
    const params = this.pascalRoutineParams(header);
    const implementation = header.parent?.type === 'defProc' ? header.parent : undefined;
    const candidate: PascalRoutineCandidate = {
      node,
      params,
      signature: params.join(';'),
      result: this.pascalRoutineResult(header),
      implemented: implementation !== undefined,
      overloaded: this.pascalDeclaresOverload(header),
      body: implementation,
    };
    // Bare names belong to free routines, never to a namesake class method.
    for (let i = 0; i < (node.kind === 'method' ? parts.length - 1 : 1); i++) {
      const key = parts.slice(i).join('.');
      const candidates = this.pascalRoutineIndex.get(key);
      if (candidates) candidates.push(candidate);
      else this.pascalRoutineIndex.set(key, [candidate]);
    }
  }

  /**
   * Where an implementation's source runs, header to body end. Null when the
   * parse joined no body to the header. A parse error the routine above ran
   * into (DelphiMVCFramework's `const [ref] Src` parameter) starts it at
   * its own header, not the routine above's.
   */
  private pascalImplementationRange(node: SyntaxNode, header: SyntaxNode): { start: { row: number; column: number }; end: { row: number; column: number } } | null {
    if (!node.hasError) return { start: node.startPosition, end: node.endPosition };
    let body: SyntaxNode | null = null;
    for (const child of node.namedChildren) {
      if (child.type === 'defProc' && (body || child.startPosition.column <= node.startPosition.column)) {
        if (!body) return null;
        break;
      }
      if (!body && (child.type === 'block' || child.type === 'asm')) body = child;
    }
    if (!body) return null;
    const terminator = body.nextSibling;
    // The header's own keyword, before its name: what comes before it there
    // is the routine above, which the error ran into.
    const parts = header.children;
    const name = getChildByField(header, 'name');
    let at = name ? parts.findIndex((p) => p.startIndex === name.startIndex) - 1 : -1;
    if (at >= 0 && PASCAL_ROUTINE_KEYWORDS.has(parts[at]!.type)) {
      if (at > 0 && parts[at - 1]!.type === 'kClass') at--;
    } else {
      at = 0;
    }
    return { start: parts[at]?.startPosition ?? header.startPosition, end: (terminator?.type === ';' ? terminator : body).endPosition };
  }

  /**
   * Keep the declaration's identity and metadata, but return its
   * implementation as source. A second implementation of the routine, under
   * `{$IFDEF}`, joins the first one's range when only directives and
   * comments stand between them (mORMot's `{$ifdef CPUX64}` assembler beside
   * its Pascal version); else the first stays the routine's source.
   */
  private locatePascalRoutine(routine: Node, candidate: PascalRoutineCandidate | undefined, node: SyntaxNode, header: SyntaxNode): void {
    const range = this.pascalImplementationRange(node, header);
    if (!range) return;
    const first = candidate?.body;
    if (first && first.startIndex !== node.startIndex) {
      if (!this.pascalTwinImplementations(first, node)) return;
    } else {
      routine.startLine = range.start.row + 1;
      routine.startColumn = range.start.column;
    }
    routine.endLine = range.end.row + 1;
    routine.endColumn = range.end.column;
    if (candidate) candidate.body = node;
  }

  /** Whether only directives and comments stand between two implementations. */
  private pascalTwinImplementations(first: SyntaxNode, second: SyntaxNode): boolean {
    for (let sibling = second.previousSibling; sibling; sibling = sibling.previousSibling) {
      if (sibling.startIndex === first.startIndex) return true;
      if (sibling.type !== 'pp' && sibling.type !== 'comment') return false;
    }
    return false;
  }

  /**
   * The declaration an implementation header implements, of the routines of
   * its name:
   *  - the one with its parameter and result types. When `{$IFDEF}` branches
   *    declare it twice alike (SynEdit's `AddKey`), the first not yet
   *    implemented; an implemented one for a second body.
   *  - for a header that leaves out its parameters, the routine that is not
   *    overloaded.
   *  - else the one not yet implemented that its parameters fit best, with at
   *    least half their types alike: gnugettext implements an overload
   *    declared with `Number: Longint` as `Number: Integer`.
   */
  private pascalDeclarationOf(candidates: PascalRoutineCandidate[], header: SyntaxNode): PascalRoutineCandidate | undefined {
    if (candidates.length === 0) return undefined;
    const params = this.pascalRoutineParams(header);
    const signature = params.join(';');
    const result = this.pascalRoutineResult(header);
    const exact = candidates.filter((c) => c.signature === signature && c.result === result);
    if (exact.length > 0) return exact.find((c) => !c.implemented) ?? exact[0];
    if (!getChildByField(header, 'args')) {
      // `procedure Run; overload;` is an overload of its own, with no parameters.
      if (this.pascalDeclaresOverload(header)) return undefined;
      const plain = candidates.length === 1 ? candidates : candidates.filter((c) => !c.overloaded);
      return plain.find((c) => !c.implemented) ?? (plain.length === 1 && !plain[0]!.overloaded ? plain[0] : undefined);
    }
    const open = candidates.filter((c) => !c.implemented);
    // An unmatched, non-overloaded declaration is unique even when the body
    // qualifies a type differently.
    if (candidates.length === 1 && open.length === 1 && !open[0]!.overloaded) return open[0];
    const typeOf = (param: string): string => {
      const type = param.slice(param.indexOf(':') + 1);
      return PASCAL_TYPE_SYNONYMS.get(type) ?? type;
    };
    const modifierOf = (param: string): string => param.slice(0, param.indexOf(':'));
    let best: PascalRoutineCandidate | undefined;
    let bestScore = -1;
    let tied = false;
    for (const c of open) {
      if (c.params.length !== params.length) continue;
      let types = 0;
      let modifiers = 0;
      for (let i = 0; i < params.length; i++) {
        if (typeOf(params[i]!) === typeOf(c.params[i]!)) types++;
        if (modifierOf(params[i]!) === modifierOf(c.params[i]!)) modifiers++;
      }
      if (types * 2 < params.length) continue;
      const score = types * 4 + modifiers * 2 + (c.result === result ? 1 : 0);
      if (score > bestScore) {
        best = c;
        bestScore = score;
        tied = false;
      } else if (score === bestScore) {
        tied = true;
      }
    }
    return tied ? undefined : best;
  }

  /** Match a Pascal implementation to its declaration without merging overloads. */
  private extractPascalDefProc(node: SyntaxNode): void {
    const declProc = node.namedChildren.find(
      (c: SyntaxNode) => c.type === 'declProc'
    );
    if (!declProc) return;

    const nameNode = getChildByField(declProc, 'name');
    if (!nameNode) return;
    const fullName = getNodeText(nameNode, this.source).trim();
    const fullNameKey = this.pascalRoutineName(nameNode);
    const shortNameKey = fullNameKey.split('.').pop()!.replace(/<\d+>$/, '');
    const candidates = this.pascalRoutineIndex.get(fullNameKey) ?? [];
    let candidate = this.pascalDeclarationOf(candidates, declProc);
    let routine = candidate?.node;

    // No existing node? This is an implementation-only **free** procedure/function
    // (`procedure Helper; begin … end;` with no interface declaration and not a
    // class method). An ambiguous declaration stays unmatched.
    if (
      !routine && !fullNameKey.includes('.') &&
      (candidates.length === 0 || getChildByField(declProc, 'args') || candidates.every((c) => c.implemented))
    ) {
      const fnNode = this.createNode('function', fullName, declProc, {
        signature: this.extractor?.getSignature?.(declProc, this.signatureSource),
        visibility: this.extractor?.getVisibility?.(declProc),
      });
      if (fnNode) {
        routine = fnNode;
        candidate = this.pascalRoutineIndex.get(fullNameKey)?.find((c) => c.node === fnNode);
      }
    }

    if (routine) this.locatePascalRoutine(routine, candidate, node, declProc);
    if (candidate) candidate.implemented = true;
    const parentId = routine?.id ?? this.nodeStack[this.nodeStack.length - 1];
    if (!parentId) return;

    // `TList<T>.Add` belongs to `TList`, whose node may spell its parameters
    // with their constraints (`TList<T: class>`).
    const owner = fullName.includes('.') ? fullName.replace(/<[^>]*>/g, '').split('.').slice(0, -1).join('::') : null;
    const routineId = parentId;
    // What a routine nested in this one is qualified under: the routine's
    // node, or its name as written when the implementation matched none.
    const qualifiedName = (): string => routine?.qualifiedName ?? fullName.replace(/<[^>]*>/g, '').split('.').join('::');
    this.walkPascalRoutine(node, routineId, owner, shortNameKey, qualifiedName);
  }

  /**
   * A routine's declarations and body, walked for its calls with the routine
   * as their caller. A routine nested in it (`procedure Inner;` between its
   * header and `begin`) is a function of its own, qualified under it
   * (`TFoo::Bar::Inner`), whose calls are its own; it sees the names the
   * routine declares above it, as the routine's body sees them all.
   */
  private walkPascalRoutine(node: SyntaxNode, routineId: string, classQn: string | null, routine: string, qualifiedName: () => string): void {
    const locals = this.pascalRoutineLocals(node, true);
    this.pascalScopes.push({ locals, classQn, routine, startLine: node.startPosition.row + 1 });
    this.nodeStack.push(routineId);
    let block: SyntaxNode | null = null;
    const misplaced: SyntaxNode[] = [];
    const broken = node.hasError;
    for (const c of node.namedChildren) {
      if (c.type === 'declVars' || c.type === 'declConsts') {
        for (const decl of c.namedChildren) this.declarePascalLocal(locals, decl);
      } else if (c.type === 'defProc') {
        // A nested routine comes before the body. Where the routine's tree
        // has errors, its parse can swallow the unit's routines after it,
        // which start their lines where it does: those are the unit's.
        if (block || (broken && c.startPosition.column <= node.startPosition.column)) misplaced.push(c);
        else this.extractPascalNestedRoutine(c, classQn, qualifiedName());
      } else if (c.type === 'block' && !block) {
        // The first: `{$IFDEF}`s around two bodies leave a second.
        block = c;
      }
    }
    if (block) this.visitPascalBlock(block);
    this.nodeStack.pop();
    this.pascalScopes.pop();
    for (const c of misplaced) this.extractPascalDefProc(c);
  }

  /** A routine nested in another (see walkPascalRoutine), under the qualified name of the one it is nested in. */
  private extractPascalNestedRoutine(node: SyntaxNode, classQn: string | null, outerQualifiedName: string): void {
    const declProc = node.namedChildren.find((c: SyntaxNode) => c.type === 'declProc');
    const nameNode = declProc ? getChildByField(declProc, 'name') : null;
    if (!declProc || nameNode?.type !== 'identifier') return;
    const name = getNodeText(nameNode, this.source);
    const qualifiedName = `${outerQualifiedName}::${name}`;
    const fn = this.createNode('function', name, node, {
      qualifiedName,
      signature: this.extractor?.getSignature?.(declProc, this.signatureSource),
    });
    if (!fn) return;
    this.walkPascalRoutine(node, fn.id, classQn, name.toLowerCase(), () => qualifiedName);
  }

  /**
   * The names a routine (a `defProc`) or an anonymous method (a `lambda`)
   * declares before its body, lowercased, with the class or record type each
   * is declared with (null when it has none, or none a name can stand for):
   * parameters, `var`/`const` sections and `Result` (with `headerOnly`, the
   * parameters and `Result`; walkPascalRoutine adds the sections in order).
   * The body's inline declarations join as the walk reaches them
   * (`declarePascalInline`). A bare name among them is the routine's own,
   * never a call. A nested routine's name is not: it is a routine to call.
   */
  private pascalRoutineLocals(routine: SyntaxNode, headerOnly = false): Map<string, string | null> {
    const names = new Map<string, string | null>();
    const header = routine.type === 'lambda' ? routine : routine.namedChildren.find((c: SyntaxNode) => c.type === 'declProc');
    names.set('result', this.pascalTypeName(header?.namedChildren.find((c: SyntaxNode) => c.type === 'typeref')));
    const args = header?.namedChildren.find((c: SyntaxNode) => c.type === 'declArgs');
    for (const arg of args?.namedChildren ?? []) {
      if (arg.type === 'declArg') this.declarePascalLocal(names, arg);
    }
    if (headerOnly) return names;
    for (const c of routine.namedChildren) {
      if (c.type === 'declVars' || c.type === 'declConsts') {
        for (const decl of c.namedChildren) this.declarePascalLocal(names, decl);
      }
    }
    return names;
  }

  /** The names a parameter, `var` or `const` declaration declares, with the type it gives them (see pascalRoutineLocals). */
  private declarePascalLocal(names: Map<string, string | null>, decl: SyntaxNode): void {
    const type = this.pascalLocalTypeName(decl.namedChildren.find((c: SyntaxNode) => c.type === 'type' || c.type === 'typeref'));
    for (const c of decl.namedChildren) {
      if (c.type === 'identifier') names.set(getNodeText(c, this.source).toLowerCase(), type);
    }
  }

  /** A local's declared type as pascalTypeName names it, or PASCAL_ROUTINE_TYPE for a routine type written out. */
  private pascalLocalTypeName(type: SyntaxNode | null | undefined): string | null {
    if (type?.type === 'type' && type.namedChild(0)?.type === 'declProcRef') return PASCAL_ROUTINE_TYPE;
    return this.pascalTypeName(type);
  }

  /**
   * A name a routine's body declares where it stands — an inline `var`, a
   * `for` or `for … in` loop's variable, an `on E: EFoo do` handler's — joins
   * the routine's locals before the code that uses it is walked.
   */
  private declarePascalInline(node: SyntaxNode): void {
    const locals = this.pascalScopes[this.pascalScopes.length - 1]?.locals;
    if (!locals) return;
    const declare = (id: SyntaxNode | null | undefined, type: string | null): void => {
      if (id?.type !== 'identifier') return;
      const name = getNodeText(id, this.source).toLowerCase();
      // A loop over a variable the `var` section declares keeps its type.
      if (type !== null || !locals.has(name)) locals.set(name, type);
    };
    switch (node.type) {
      case 'varAssignDef':
      case 'varDef': {
        let type = this.pascalLocalTypeName(node.namedChildren.find((c: SyntaxNode) => c.type === 'typeref' || c.type === 'type'));
        const value = node.parent?.type === 'assignment' ? node.parent.namedChild(node.parent.namedChildCount - 1) : null;
        if (!type && value?.type === 'exprDot') {
          // `var List := TStringList.Create;`
          const [cls, ctor] = [value.namedChild(0), value.namedChild(value.namedChildCount - 1)];
          if (cls?.type === 'identifier' && ctor?.type === 'identifier' && /^create$/i.test(getNodeText(ctor, this.source))) {
            type = getNodeText(cls, this.source);
          }
        }
        declare(node.namedChildren.find((c: SyntaxNode) => c.type === 'identifier'), type);
        return;
      }
      case 'foreach':
        declare(getChildByField(node, 'iterator'), null);
        return;
      case 'for':
        declare(node.namedChildren.find((c: SyntaxNode) => c.type === 'assignment')?.namedChild(0), null);
        return;
      case 'exceptionHandler':
        declare(getChildByField(node, 'variable'), this.pascalTypeName(node.namedChildren.find((c: SyntaxNode) => c.type === 'typeref')));
        return;
    }
  }

  /** The class or record name a declared type (`type`/`typeref`) stands for: `TFoo`, `Sys.TFoo` → `TFoo`, `TList<T>` → `TList`. */
  private pascalTypeName(type: SyntaxNode | null | undefined): string | null {
    let ref = type?.type === 'type' ? type.namedChild(0) : type;
    if (ref?.type !== 'typeref') return null;
    ref = ref.namedChild(0);
    if (ref?.type === 'typerefDot') ref = ref.namedChild(ref.namedChildCount - 1);
    else if (ref?.type === 'typerefTpl') ref = ref.namedChild(0);
    return ref?.type === 'identifier' ? getNodeText(ref, this.source) : null;
  }

  /**
   * Extract function calls from a Pascal expression. A `receiverLink` call is
   * a link inside another call's receiver chain (#2547): it is recorded only
   * when it can be named precisely — `Obj.Method`, a bare routine, or a
   * `TFoo.Factory().Method` chain — never as the bare method name a longer
   * chain like `Client.New.BaseURL(…)` would leave, which matches namesakes.
   */
  private extractPascalCall(node: SyntaxNode, receiverLink = false): void {
    if (this.nodeStack.length === 0) return;
    const callerId = this.nodeStack[this.nodeStack.length - 1];
    if (!callerId) return;

    // Get the callee name — first child is typically the identifier or exprDot
    const firstChild = node.namedChild(0);
    if (!firstChild) return;

    let calleeName = '';
    if (firstChild.type === 'exprDot') {
      // Chained static-factory call: `TFoo.GetInstance().DoIt()` — the exprDot's
      // receiver is itself an `exprCall`, so the bare identifier list would
      // collapse to just `DoIt` and mis-resolve to a same-named method on an
      // unrelated class. Encode `TFoo.GetInstance().DoIt` so resolution infers
      // DoIt's class from what `TFoo.GetInstance` RETURNS (#645/#608). Only a
      // capitalized class-factory chain; a unary outer method.
      const innerCall = firstChild.namedChildren.find((c: SyntaxNode) => c.type === 'exprCall');
      const outerId = firstChild.namedChildren.filter((c: SyntaxNode) => c.type === 'identifier').pop();
      const method = outerId ? getNodeText(outerId, this.source) : '';
      if (innerCall && method && /^\w+$/.test(method)) {
        const innerFirst = innerCall.namedChild(0);
        let innerCallee = '';
        if (innerFirst?.type === 'exprDot') {
          innerCallee = innerFirst.namedChildren
            .filter((c: SyntaxNode) => c.type === 'identifier')
            .map((id: SyntaxNode) => getNodeText(id, this.source))
            .join('.');
        } else if (innerFirst?.type === 'identifier') {
          innerCallee = getNodeText(innerFirst, this.source);
        }
        // Gate on the Delphi type-naming convention — `TFoo` classes / `IFoo`
        // interfaces — so a class-factory chain re-encodes. Any other chain
        // (`FPanel.Series().Clear(1)`, `Self.X().Y()`) is typed link by link
        // (#2550), never left to the outer method's bare name.
        if (innerCallee && /^[TI][A-Z]/.test(innerCallee)) calleeName = `${innerCallee}().${method}`;
        else this.pushPascalChainCall(firstChild, 'args', node);
      } else if (firstChild.namedChild(0)?.type === 'exprDot') {
        // `FPanel.Series.Clear(1)`, `TLog.Create.Write('x')` (#2550).
        this.pushPascalChainCall(firstChild, 'args', node);
      } else {
        // Qualified call: Obj.Method(...)
        const identifiers = firstChild.namedChildren.filter(
          (c: SyntaxNode) => c.type === 'identifier'
        );
        if (identifiers.length > 0) {
          calleeName = identifiers.map((id: SyntaxNode) => getNodeText(id, this.source)).join('.');
        }
      }
    } else if (firstChild.type === 'identifier') {
      calleeName = getNodeText(firstChild, this.source);
    } else if (firstChild.type === 'inherited') {
      // `inherited Run(N)`: the ancestor's `Run` (see pushPascalInheritedCall).
      this.pushPascalInheritedCall(firstChild);
    }

    const vagueLink = receiverLink && firstChild.type === 'exprDot' && !calleeName.includes('.');
    // In a `with` body a bare `Delete(I)` or `Assign(X)` may be the `with`
    // object's member rather than the System unit's or the class's: which one
    // the object's type would have to say (see resolution/pascal-scope).
    const withMember = this.pascalWithDepth > 0 && firstChild.type === 'identifier' && PASCAL_SYSTEM_NAMES.has(calleeName.toLowerCase());
    if (calleeName && !vagueLink && !withMember) {
      this.unresolvedReferences.push({
        fromNodeId: callerId,
        referenceName: calleeName,
        referenceKind: 'calls',
        line: node.startPosition.row + 1,
        column: node.startPosition.column,
      });
    }

    // The calls in the callee itself: a chained call's receiver, like
    // `MD5FileSized(…)` in `MD5FileSized(…).IsSame(AKey)` (#2547), or the call
    // whose result is called in `GetHandler()(X)`.
    if (firstChild.type === 'exprDot') this.extractPascalReceiverCalls(firstChild.namedChild(0));
    else if (firstChild.type !== 'identifier' && firstChild.type !== 'inherited') this.extractPascalReceiverCalls(firstChild);

    // Also visit arguments for nested calls
    const args = node.namedChildren.find(
      (c: SyntaxNode) => c.type === 'exprArgs'
    );
    if (args) {
      this.visitPascalBlock(args);
    }
  }

  /**
   * The calls inside the receiver of a Pascal call or member access, which
   * the outer reference doesn't cover (#2547): `MD5FileSized(…)` and the
   * `TMeta.ExtendedPath(APath)` in its arguments for
   * `MD5FileSized(TMeta.ExtendedPath(APath)).IsSame(AKey)`, `A(1)` in
   * `A(1).B.C`, `GetIndex(x)` in `List[GetIndex(x)].Free`. A paren'd call
   * there is a call like any other. A paren-less link (`B` in `A.B.C`, `GetList`
   * in `GetList.Count`) is read for its value, which a function gives
   * (#2514): it is recorded as a paren-less name. A typecast
   * (`TButton(Sender)`) is written like a call; resolution tells it apart by
   * what the name resolves to.
   */
  private extractPascalReceiverCalls(node: SyntaxNode | null, names = true): void {
    if (!node) return;
    switch (node.type) {
      case 'identifier':
        if (names) this.extractPascalParenlessName(node, null);
        return;
      case 'exprCall':
        this.extractPascalReceiverCall(node, true);
        return;
      case 'exprDot':
        if (names) this.extractPascalParenlessName(node, null);
        this.extractPascalReceiverCalls(node.namedChild(0), names);
        return;
      case 'exprTpl':
        // `TList<Integer>.Create`: a generic type's name, not a value's.
        this.extractPascalReceiverCalls(node.namedChild(0), false);
        return;
      case 'inherited':
        // `inherited GetList.Count`, `inherited Items[I]`: the ancestor's.
        this.pushPascalInheritedCall(node);
        return;
      case 'exprSubscript': {
        this.extractPascalReceiverCalls(node.namedChild(0), names);
        const index = node.namedChildren.find((c: SyntaxNode) => c.type === 'exprArgs');
        if (index) this.visitPascalBlock(index);
        return;
      }
      default:
        this.visitPascalBlock(node);
    }
  }

  /** A receiver call, read as any call is, its arguments' routine values included (#756). */
  private extractPascalReceiverCall(call: SyntaxNode, receiverLink: boolean): void {
    this.extractPascalCall(call, receiverLink);
    const args = call.namedChildren.find((c: SyntaxNode) => c.type === 'exprArgs');
    if (args) this.maybeCaptureFnRefs(args, 'exprArgs');
  }

  /**
   * Extract a PAREN-LESS Pascal method/procedure call (`Obj.Method;`,
   * `TFoo.GetInstance.DoIt;`). Pascal lets a no-arg method drop its parens, so it
   * parses as a bare `exprDot` (not an `exprCall`). A bare `exprDot` is
   * syntactically identical to a field/property access, so this is only ever
   * called for a STATEMENT-level exprDot (caller-gated): a bare `Obj.Field;`
   * statement is a no-op, so a statement-level dot expression is a call. (An
   * exprDot in assignment LHS/RHS or a condition is left alone — there it really
   * can be a field/property read.)
   */
  private extractPascalParenlessCall(node: SyntaxNode): void {
    if (this.nodeStack.length === 0) return;
    const callerId = this.nodeStack[this.nodeStack.length - 1];
    if (!callerId) return;

    const receiver = node.namedChild(0);
    const outerId = node.namedChildren.filter((c: SyntaxNode) => c.type === 'identifier').pop();
    const method = outerId ? getNodeText(outerId, this.source) : '';
    if (!method) return;

    let calleeName = '';
    // Chained: the receiver is itself a call — a paren-less `TFoo.GetInstance` (an
    // inner exprDot) or a paren'd `TFoo.GetInstance()` (an exprCall). Encode the
    // chain `TFoo.GetInstance().DoIt` so resolution infers DoIt's class from what
    // the factory RETURNS (#645/#608), gated on the Delphi `TFoo`/`IFoo` type
    // convention; a capitalized VARIABLE chain stays a bare method name.
    if ((receiver?.type === 'exprDot' || receiver?.type === 'exprCall') && /^\w+$/.test(method)) {
      const innerCalleeNode = receiver.type === 'exprCall' ? receiver.namedChild(0) : receiver;
      const innerCallee = !innerCalleeNode
        ? ''
        : innerCalleeNode.type === 'identifier'
          ? getNodeText(innerCalleeNode, this.source)
          : innerCalleeNode.namedChildren
              .filter((c: SyntaxNode) => c.type === 'identifier')
              .map((id: SyntaxNode) => getNodeText(id, this.source))
              .join('.');
      if (innerCallee && /^[TI][A-Z]/.test(innerCallee)) {
        calleeName = `${innerCallee}().${method}`;
        // The T/I-prefixed inner is itself a real call — record it too.
        if (receiver.type === 'exprCall') this.extractPascalReceiverCall(receiver, false);
        else this.extractPascalParenlessCall(receiver);
      } else {
        // A chain through members and functions (`FPanel.Series.BeginUpdate;`)
        // runs a method of what its links are declared to be, never a
        // namesake of its last name (#2550).
        this.pushPascalChainCall(node, 'call', node);
        this.extractPascalReceiverCalls(receiver); // `MD5FileSized(…).Reset;` (#2547)
      }
    } else {
      // Simple: `Obj.Method` → the dotted name (resolves via the receiver / bare name).
      calleeName = node.namedChildren
        .filter((c: SyntaxNode) => c.type === 'identifier')
        .map((id: SyntaxNode) => getNodeText(id, this.source))
        .join('.');
      this.extractPascalReceiverCalls(receiver); // `List[GetIndex(x)].Free;`
    }

    if (calleeName) {
      this.unresolvedReferences.push({
        fromNodeId: callerId,
        referenceName: calleeName,
        referenceKind: 'calls',
        line: node.startPosition.row + 1,
        column: node.startPosition.column,
      });
    }
  }

  /**
   * The outer method of a Pascal call through a chain of members and
   * functions (#2550): `FPanel.Series.BeginUpdate;` (`call`, a statement) or
   * `FPanel.Series().Clear(1)`, `TLog.Create.Write('x')` (`args`, written with
   * its arguments). Recorded as `{mode@Class}.Head.Link.Method` (see
   * resolution/pascal-scope), which links the method of what each link is
   * declared to be or nothing, never a namesake of the last name; a head the
   * routine declares is written as its declared type (`:TPanel`). In a
   * `with` body, where a name may be the `with` object's member, only a chain
   * from `Self` or from a name the routine declares with its type is
   * recorded (`with PEMRPolyLine(R)^ do E.Canvas.MoveToI(…)`). Nothing is
   * recorded for a chain with a link that is no name (`Items[0].Series.Clear`).
   */
  private pushPascalChainCall(callee: SyntaxNode, mode: 'call' | 'args', at: SyntaxNode): void {
    if (this.isPascalHeaderName(callee)) return;
    const callerId = this.nodeStack[this.nodeStack.length - 1];
    const scope = this.pascalScopeAt(at.startPosition.row + 1);
    const links = this.pascalChainLinks(callee);
    if (!callerId || !scope || !links) return;
    const local = this.pascalLocalType(links[0]!.toLowerCase(), scope.locals);
    if (this.pascalWithDepth > 0 && !local && links[0]!.toLowerCase() !== 'self') return;
    if (local !== undefined) {
      if (local === null || local === PASCAL_ROUTINE_TYPE) return;
      links[0] = `:${local}`;
    }
    this.unresolvedReferences.push({
      fromNodeId: callerId,
      referenceName: `{${mode}${scope.classQn ? `@${scope.classQn}` : ''}}.${links.join('.')}`,
      referenceKind: 'references',
      line: at.startPosition.row + 1,
      column: at.startPosition.column,
    });
  }

  /**
   * The links of a Pascal chain of names and calls, head first, the calls'
   * arguments and dereferences left out (`Logger.TLog.Create().Write` →
   * Logger, TLog, Create, Write; `GetPanel(1).Series` → GetPanel, Series;
   * `a^.Copy` → a, Copy, as Delphi dereferences a pointer for a member
   * anyway), or null when a link is anything else (an index, a cast in
   * parentheses, a generic type).
   */
  private pascalChainLinks(node: SyntaxNode): string[] | null {
    const links: string[] = [];
    let n: SyntaxNode | null = node;
    while (n?.type === 'exprDot' || n?.type === 'exprCall' ||
        (n?.type === 'exprUnary' && n.namedChild(n.namedChildCount - 1)?.type === 'kHat')) {
      if (n.type === 'exprDot') {
        const last = n.namedChild(n.namedChildCount - 1);
        if (last?.type !== 'identifier') return null;
        links.unshift(getNodeText(last, this.source));
      }
      n = n.namedChild(0);
    }
    if (n?.type !== 'identifier') return null;
    links.unshift(getNodeText(n, this.source));
    return links;
  }

  /**
   * A Pascal `inherited` call, which runs a method of an ancestor of the
   * routine's class: `inherited Run(N)`, `inherited Run`, `Result :=
   * inherited Value`, or a bare `inherited;`, which runs the routine's own
   * name with the parameters it was given. Recorded as
   * `{inherited@Class}.Name`, a bare one as `{inherited/N@Class}.Name` with
   * the routine's parameter count (see resolution/pascal-scope), which links
   * the method of the nearest ancestor that declares the name, never the
   * class's own. Nothing is recorded outside a method, nor for a name the
   * statement assigns to (`inherited Items[I] := X`, a property's).
   */
  private pushPascalInheritedCall(inherited: SyntaxNode): void {
    const callerId = this.nodeStack[this.nodeStack.length - 1];
    const scope = this.pascalScopeAt(inherited.startPosition.row + 1);
    if (!callerId || !scope?.classQn) return;
    const target = inherited.parent?.type === 'exprSubscript' ? inherited.parent : inherited;
    if (target.parent?.type === 'assignment' && target.parent.namedChild(0)?.id === target.id) return;
    const id = inherited.namedChildren.find((c: SyntaxNode) => c.type === 'identifier');
    let name: string;
    let arity = '';
    if (id) {
      name = getNodeText(id, this.source);
    } else {
      const own = this.pascalRoutineAround(inherited, scope.routine);
      if (!own) return;
      name = own.name;
      if (own.arity !== null) arity = `/${own.arity}`;
    }
    this.unresolvedReferences.push({
      fromNodeId: callerId,
      referenceName: `{inherited${arity}@${scope.classQn}}.${name}`,
      referenceKind: 'calls',
      line: inherited.startPosition.row + 1,
      column: inherited.startPosition.column,
    });
  }

  /**
   * The routine a node is written in, for a bare `inherited`: its name as its
   * header writes it (`TFoo.Bar<T>` → `Bar`) and its parameter count. Where
   * the tree's routine isn't the one the scope names (`routine`, lowercased;
   * a broken tree's text decides), that name and no count. Null in an
   * anonymous method, or outside a routine.
   */
  private pascalRoutineAround(node: SyntaxNode, routine: string | null): { name: string; arity: number | null } | null {
    if (!routine) return null;
    for (let p = node.parent; p; p = p.parent) {
      if (p.type === 'lambda') return null;
      if (p.type !== 'defProc') continue;
      const header = p.namedChildren.find((c: SyntaxNode) => c.type === 'declProc');
      let name: SyntaxNode | null = header ? getChildByField(header, 'name') : null;
      while (name?.type === 'genericDot' || name?.type === 'genericTpl') {
        name = getChildByField(name, name.type === 'genericDot' ? 'rhs' : 'entity');
      }
      const written = name?.type === 'identifier' ? getNodeText(name, this.source) : '';
      if (written.toLowerCase() !== routine) break;
      return { name: written, arity: this.pascalRoutineParams(header!).length };
    }
    return { name: routine, arity: null };
  }

  /**
   * Recursively visit a Pascal block/statement tree for call expressions.
   * With `declarations`, a declaration in it is visited as a declaration.
   */
  private visitPascalBlock(node: SyntaxNode, declarations = false): void {
    for (const child of node.namedChildren) {
      if (!child) continue;
      if (declarations && /^(?:decl|defProc$|interface$|implementation$)/.test(child.type)) {
        this.visitNode(child);
        continue;
      }
      // Function-as-value capture (#756): Pascal bodies are walked here, not
      // in visitNode/visitForCallsAndStructure, so the capture hook fires here
      // — assignment RHS is the Delphi event-wiring idiom (`OnFire := Handler`).
      this.maybeCaptureFnRefs(child, child.type);
      this.declarePascalInline(child);
      this.learnPascalVariable(child);
      if (child.type === 'exprCall') {
        this.extractPascalCall(child);
        // The walker doesn't descend into a call's arguments — dispatch the
        // argument container directly (`RegisterHandler(TargetCb)` / `(@Cb)`).
        const args = child.namedChildren.find((c: SyntaxNode) => c.type === 'exprArgs');
        if (args) this.maybeCaptureFnRefs(args, 'exprArgs');
      } else if (child.type === 'exprDot') {
        // A STATEMENT-level bare exprDot is a paren-less call (`Obj.Free;`,
        // `TFoo.GetInstance.DoIt;`). Anywhere else (assignment side, condition,
        // expression) a bare exprDot is ambiguous with a field/property access,
        // so there we only read the paren'd calls in its receiver chain
        // (`X := A(1).B.C` reads `A(1)`); a call right before the read is
        // named as any call is.
        if (node.type === 'statement') {
          // Where the tree has errors, `procedure TFoo.Bar;` may parse as
          // one: a routine's header calls nothing (#2514).
          if (!this.isPascalHeaderName(child)) {
            this.extractPascalParenlessCall(child);
          }
        } else {
          const receiver = child.namedChild(0);
          if (receiver?.type === 'exprCall') this.extractPascalReceiverCall(receiver, false);
          else this.extractPascalReceiverCalls(receiver);
          this.extractPascalParenlessName(child, node);
        }
      } else if (child.type === 'identifier') {
        this.extractPascalParenlessName(child, node);
      } else if (child.type === 'inherited') {
        // `inherited;`, `inherited Run;`, `Result := inherited Value`.
        this.pushPascalInheritedCall(child);
      } else if (child.type === 'with') {
        this.pascalWithDepth++;
        this.visitPascalBlock(child, declarations);
        this.pascalWithDepth--;
      } else if (child.type === 'lambda') {
        const outer = this.pascalScopes[this.pascalScopes.length - 1];
        this.pascalScopes.push({
          locals: this.pascalRoutineLocals(child),
          classQn: outer?.classQn ?? null,
          routine: null,
          startLine: outer?.startLine ?? 0,
        });
        this.visitPascalBlock(child, declarations);
        this.pascalScopes.pop();
      } else {
        // A `begin … end` block in it holds statements only, as it always has.
        this.visitPascalBlock(child, declarations && child.type !== 'block');
      }
    }
  }

  /**
   * A name written without parentheses where a parameterless routine may be
   * called (#2514): `Before;`, `Result := FProvider.Value + 1`, `if Ready
   * then`, `OnGet := Handler`, `GetList.Count`. Recorded as a `references`
   * ref named `{mode}.Name` or `{mode}.Receiver.Name`, with the routine's
   * class after an `@` (see resolution/pascal-scope), which links only a
   * routine the name reaches, or nothing. A null `parent` marks a receiver's
   * link. Names the routine declares itself and names the class's or unit's
   * own data takes are left out here; a receiver the routine declares is
   * written as its declared type (`{read}.:TProvider.Value`), or left out
   * when it has none.
   */
  private extractPascalParenlessName(name: SyntaxNode, parent: SyntaxNode | null): void {
    const scope = this.pascalScopeAt(name.startPosition.row + 1);
    if (!scope) return;
    // Where the tree has errors, a routine's header may parse as statements
    // (`procedure Foo;`): the name it declares is no call.
    if (this.isPascalHeaderName(name)) return;
    const callerId = this.nodeStack[this.nodeStack.length - 1];
    if (!callerId) return;
    // Most bare names are the routine's own or the class's data: settled
    // before what the name's place in the tree says.
    if (name.type === 'identifier') {
      const lower = getNodeText(name, this.source).toLowerCase();
      if (PASCAL_NOT_ROUTINES.has(lower) || this.pascalLocalType(lower, scope.locals) !== undefined) return;
      if (this.pascalDataNames(scope.classQn).has(lower)) return;
    }
    let mode: PascalNameMode | null = parent ? this.pascalNameMode(name, parent) : 'recv';
    if (!mode) return;
    // In a `with` body a name may be the `with` object's member, which the
    // object's type would have to say. Only the method an event is given is
    // linked there (`OnClick := ButtonClick`), the form's, as it is written.
    if (this.pascalWithDepth > 0 && (mode !== 'ref' || name.type !== 'identifier')) return;
    // A value given to an assignment's target carries the target, whose
    // declared type says whether a method given to it is a method pointer;
    // the mode its name gives stands where its declaration doesn't (#2550).
    let target = '';
    if (parent?.type === 'assignment' && this.pascalWithDepth === 0) {
      const assigned = this.pascalAssignmentTarget(parent.namedChild(0), scope.locals);
      if (assigned && 'mode' in assigned) mode = assigned.mode;
      else if (assigned) target = `=${assigned.target}`;
    }
    let path: string[];
    if (name.type === 'identifier') {
      path = [getNodeText(name, this.source)];
    } else {
      const links = this.pascalIdentifierPath(name);
      if (!links) return;
      path = links;
    }
    const head = path[0]!;
    const lower = head.toLowerCase();
    const local = this.pascalLocalType(lower, scope.locals);
    // Read for its value, a name Delphi's conventions give to data is never a
    // routine's: lowercase words are locals, fields and enum values (`clRed`),
    // where a C library's functions aren't (`mach_absolute_time`), and see
    // PASCAL_DATA_NAME. A statement on its own runs a routine, and an event is
    // given one, whatever its name (`btnOKClick`).
    const read = mode !== 'call' && mode !== 'ref';
    if (read && PASCAL_DATA_NAME.test(path[path.length - 1]!)) return;
    if (path.length === 1) {
      if (PASCAL_NOT_ROUTINES.has(lower) || local !== undefined) return;
      if (read && /^[a-z][A-Za-z]*$/.test(head)) return;
      if (this.pascalDataNames(scope.classQn).has(lower)) return;
    } else if (local !== undefined) {
      // A local's declared class stands for it; a pointer type (`PNode`),
      // which no class node declares, can't. A local's member as a receiver
      // is left out: what it reaches is almost always data.
      if (local === null || local === PASCAL_ROUTINE_TYPE || mode === 'recv' || /^P[A-Z]/.test(local)) return;
      path[0] = `:${local}`;
    } else if (lower !== 'self' && PASCAL_NOT_ROUTINES.has(lower)) {
      return;
    }
    // The routine's class rides along: the reference's own node may be the
    // file when the implementation matched no declaration.
    const ref: UnresolvedReference = {
      fromNodeId: callerId,
      referenceName: `{${mode}${target}${scope.classQn ? `@${scope.classQn}` : ''}}.${path.join('.')}`,
      referenceKind: 'references',
      line: name.startPosition.row + 1,
      column: name.startPosition.column,
    };
    if (path.length === 1 && mode !== 'call') this.pascalReads.push({ ref, scope: scope.classQn ?? '', name: lower });
    else this.unresolvedReferences.push(ref);
  }

  /**
   * A bare name the code assigns to (`Run := 0`) or passes to `Inc`/`Dec` is
   * a variable, a field or a property wherever the same class's code reads it
   * (#2514), unless the routine declares it, or it is the function's own name
   * (its result, in the old style), or a `with` object may hold it.
   */
  private learnPascalVariable(node: SyntaxNode): void {
    if (this.pascalWithDepth > 0) return;
    let target: SyntaxNode | null = null;
    if (node.type === 'assignment') {
      target = node.namedChild(0);
    } else if (node.type === 'exprCall') {
      const callee = node.namedChild(0);
      if (callee?.type === 'identifier' && /^(?:inc|dec)$/i.test(getNodeText(callee, this.source))) {
        target = node.namedChildren.find((c: SyntaxNode) => c.type === 'exprArgs')?.namedChild(0) ?? null;
      }
    }
    if (target?.type !== 'identifier') return;
    const scope = this.pascalScopeAt(target.startPosition.row + 1);
    if (!scope) return;
    const name = getNodeText(target, this.source).toLowerCase();
    if (name === scope.routine || this.pascalLocalType(name, scope.locals) !== undefined) return;
    const key = scope.classQn ?? '';
    let names = this.pascalAssigned.get(key);
    if (!names) this.pascalAssigned.set(key, (names = new Set()));
    names.add(name);
  }

  /** The bare names read in an expression, less those the file shows are variables of their class. */
  private flushPascalReads(): void {
    for (const { ref, scope, name } of this.pascalReads) {
      if (!this.pascalAssigned.get(scope)?.has(name)) this.unresolvedReferences.push(ref);
    }
    this.pascalReads = [];
  }

  /**
   * Whether a node is the name a routine's header declares (`TFoo.Bar` in
   * `procedure TFoo.Bar;`), which a tree with errors may parse as a statement.
   */
  private isPascalHeaderName(node: SyntaxNode): boolean {
    if (!this.tree?.rootNode.hasError) return false;
    const line = (this.pascalSourceLines ??= this.source.split(/\r?\n/))[node.startPosition.row] ?? '';
    return /^\s*(?:class\s+)?(?:procedure|function|constructor|destructor|operator)\s+$/i.test(line.slice(0, node.startPosition.column));
  }

  /**
   * The declared type of a name the enclosing routines declare (null: none it
   * can be named by), or undefined when none does. `textLocals` are the
   * declarations the source text gives a broken tree's routine.
   */
  private pascalLocalType(lower: string, textLocals?: Map<string, string | null> | null): string | null | undefined {
    for (let i = this.pascalScopes.length - 1; i >= 0; i--) {
      const locals = this.pascalScopes[i]!.locals;
      if (locals.has(lower)) return locals.get(lower);
    }
    return textLocals?.has(lower) ? textLocals.get(lower) : undefined;
  }

  /**
   * The class and routine a name at `line` belongs to; null outside any code.
   * Where the tree has errors, a routine whose header didn't parse is a block
   * outside any routine, or part of the routine above it, so the source text
   * says: a header between the tree's routine and the name is the name's,
   * with the declarations the text gives it.
   */
  private pascalScopeAt(line: number): { classQn: string | null; routine: string | null; locals: Map<string, string | null> | null } | null {
    const scope = this.pascalScopes[this.pascalScopes.length - 1];
    if (!scope) return null;
    const own = { classQn: scope.classQn, routine: scope.routine, locals: null };
    if (!this.tree?.rootNode.hasError) return own;
    const routines = (this.pascalTextRoutines ??= this.readPascalTextRoutines());
    let lo = 0;
    let hi = routines.length - 1;
    let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (routines[mid]!.line <= line) {
        hit = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const text = hit >= 0 ? routines[hit]! : null;
    // Inside a routine the tree parsed, only a later header overrides it.
    if (!text || text.line <= scope.startLine || (scope.startLine > 0 && text.routine === null)) return own;
    return text;
  }

  /**
   * Each routine header of the source text (`procedure TFoo.Bar(…)`), with
   * its class, its name and what it declares before its body — parameters,
   * `Result`'s type, `var` and `const` sections — and where the unit's own
   * code resumes: after an `end;` that starts its line, which closes a
   * routine, and at `initialization` and `finalization`. An indented header
   * is a routine nested in the one above, whose class it shares, and whose
   * names it sees. Where the routine it is nested in goes on — a declaration
   * section or a body indented less than its header — that routine's names
   * are back, its own section's with them, and the nested routine's are gone
   * (#2550).
   */
  private readPascalTextRoutines(): PascalTextRoutine[] {
    const lines = (this.pascalSourceLines ??= this.source.split(/\r?\n/));
    const routines: PascalTextRoutine[] = [];
    let outer: PascalTextRoutine | null = null;
    // The outer routine and the routines nested in it the text is in, with
    // how far their headers are indented and the names each sees, innermost last.
    let open: Array<{ indent: number; locals: Map<string, string | null> }> = [];
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]!;
      if (/^(?:end;|\s*(?:initialization|finalization)\b)/i.test(text)) {
        routines.push({ line: i + 1, classQn: null, routine: null, locals: new Map() });
        outer = null;
        open = [];
        continue;
      }
      const m = PASCAL_TEXT_HEADER.exec(text);
      if (!m) {
        const section = open.length > 1 ? /^(\s*)(var|const|type|label|resourcestring|threadvar|begin|asm)\b/i.exec(text) : null;
        if (section && section[1]!.length < open[open.length - 1]!.indent) {
          while (open.length > 1 && open[open.length - 1]!.indent > section[1]!.length) open.pop();
          const resumed = open[open.length - 1]!;
          if (/^(?:var|const)$/i.test(section[2]!)) {
            resumed.locals = new Map(resumed.locals);
            this.readPascalTextDeclarations(lines, i, text.slice(section[0].length), resumed.locals);
          }
          routines.push({ line: i + 1, classQn: outer!.classQn, routine: outer!.routine, locals: resumed.locals });
        }
        continue;
      }
      const indent = m[1]!.length;
      const nested: boolean = indent > 0 && outer !== null;
      const parts = m[2]!.replace(/<[^>]*>/g, '').split('.');
      const routine = parts.pop()!.toLowerCase();
      // A sibling's names, or a deeper routine's, are no longer seen.
      while (nested && open.length > 1 && open[open.length - 1]!.indent >= indent) open.pop();
      const locals: Map<string, string | null> = new Map(nested ? open[open.length - 1]!.locals : []);
      const result = /^\s*(?:\([^)]*\))?\s*:\s*([A-Za-z_][\w.]*)/.exec(
        this.readPascalTextDeclarations(lines, i, text.slice(m.index + m[0].length), locals));
      locals.set('result', result ? result[1]!.split('.').pop()! : null);
      if (nested) {
        // The outer routine's body follows its nested ones: it keeps the
        // outer routine's class and name.
        routines.push({ line: i + 1, classQn: outer!.classQn, routine: outer!.routine, locals });
        open.push({ indent, locals });
      } else {
        outer = { line: i + 1, classQn: parts.length > 0 ? parts.join('::') : null, routine, locals };
        routines.push(outer);
        open = [{ indent, locals }];
      }
    }
    return routines;
  }

  /**
   * The declarations the source text makes from line `from` on, `text` its
   * part not yet read, up to a body or the next routine header, added to
   * `locals` (see readPascalTextRoutines). Returns the text read, its
   * comments blanked.
   */
  private readPascalTextDeclarations(lines: string[], from: number, text: string, locals: Map<string, string | null>): string {
    let decl = text;
    for (let j = from + 1; j < lines.length && j <= from + 200 && !/^\s*(?:begin|asm)\b/i.test(lines[j]!) && !PASCAL_TEXT_HEADER.test(lines[j]!); j++) {
      decl += '\n' + lines[j];
    }
    decl = decl.replace(/\{[^}]*\}|\(\*[\s\S]*?\*\)|\/\/[^\n]*/g, ' ');
    for (const d of decl.matchAll(/([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*:(?!=)\s*([A-Za-z_][\w.]*)?/g)) {
      // A routine type written out (`procedure of object`, `reference to …`).
      const type = !d[2] ? null : /^(?:procedure|function|reference)$/i.test(d[2]) ? PASCAL_ROUTINE_TYPE : d[2].split('.').pop()!;
      for (const name of d[1]!.split(',')) locals.set(name.trim().toLowerCase(), type);
    }
    return decl;
  }

  /**
   * How a name in `parent` may run a parameterless routine: `call` as a
   * statement of its own, `read` for its value in an expression or an
   * argument, `ref` as the method an event is given, `recv` as what is
   * indexed; null where it can't (an assignment's target, a case label, a
   * set literal, a type).
   */
  private pascalNameMode(name: SyntaxNode, parent: SyntaxNode): PascalNameMode | null {
    const is = (field: string): boolean => parent.childForFieldName(field)?.id === name.id;
    switch (parent.type) {
      case 'statement':
        return parent.namedChildCount === 1 && name.type === 'identifier' ? 'call' : null;
      case 'exprSubscript':
        return parent.namedChild(0)?.id === name.id ? 'recv' : null;
      case 'assignment': {
        const target = parent.namedChild(0);
        if (!target || target.id === name.id) return null;
        const last = target.type === 'exprDot'
          ? target.namedChildren.filter((c: SyntaxNode) => c.type === 'identifier').pop()
          : target;
        return last && /^F?On[A-Z]/.test(getNodeText(last, this.source)) ? 'ref' : 'read';
      }
      case 'exprArgs':
        return parent.parent?.type === 'exprCall' || parent.parent?.type === 'exprSubscript' || parent.parent?.type === 'inherited' ? 'read' : null;
      case 'exprBinary': {
        const op = parent.namedChildren.find((c: SyntaxNode) => c.id !== name.id && /^k[A-Z]/.test(c.type));
        return op && (op.type === 'kIs' || op.type === 'kAs') && parent.namedChild(0)?.id !== name.id ? null : 'read';
      }
      case 'exprUnary':
        // `@Obj.Method` takes a method's address, a method pointer whatever it
        // is given to (#2550); `@Handler` is a function value (#756).
        if (parent.child(0)?.type === 'kAt') return name.type === 'exprDot' ? 'ref' : null;
        return 'read';
      case 'if':
      case 'ifElse':
      case 'while':
      case 'repeat':
        return is('condition') ? 'read' : null;
      case 'case':
        return 'read';
      case 'foreach':
        return is('iterable') ? 'read' : null;
      case 'for':
        return is('end') ? 'read' : null;
      case 'exprParens':
        return 'read';
      default:
        return null;
    }
  }

  /**
   * An assignment's target, for what a method given to it is (#2550): its
   * name or dotted name (`Callback`, `FEvents.OnGet`, `Self.OnGet`), which
   * resolution looks up, a local written as its declared type (`:TGet`); the
   * mode itself for a local declared with a routine type written out (`ref`)
   * or with a type no name stands for (`read`, an array or a set); null when
   * the target is no name (`Items[0]`, `TFoo(X).OnGet`).
   */
  private pascalAssignmentTarget(
    target: SyntaxNode | null,
    textLocals: Map<string, string | null> | null,
  ): { target: string } | { mode: PascalNameMode } | null {
    const links = target?.type === 'identifier'
      ? [getNodeText(target, this.source)]
      : target?.type === 'exprDot' ? this.pascalIdentifierPath(target) : null;
    if (!links) return null;
    const local = this.pascalLocalType(links[0]!.toLowerCase(), textLocals);
    if (local !== undefined) {
      if (links.length === 1 && (local === null || local === PASCAL_ROUTINE_TYPE)) return { mode: local ? 'ref' : 'read' };
      if (local === null || local === PASCAL_ROUTINE_TYPE) return null;
      links[0] = `:${local}`;
    }
    return { target: links.join('.') };
  }

  /** The identifiers of a plain dotted name (`FProvider.Value`, `Self.A.B`), or null. */
  private pascalIdentifierPath(dot: SyntaxNode): string[] | null {
    const links: string[] = [];
    let n: SyntaxNode | null = dot;
    while (n?.type === 'exprDot') {
      const last = n.namedChild(n.namedChildCount - 1);
      if (last?.type !== 'identifier') return null;
      links.unshift(getNodeText(last, this.source));
      n = n.namedChild(0);
    }
    if (n?.type !== 'identifier') return null;
    links.unshift(getNodeText(n, this.source));
    return links;
  }

  /**
   * The names data takes for a routine of class `classQn`, lowercased: the
   * class's fields, properties and constants, and the unit's variables and
   * constants. A bare name among them reads that data.
   */
  private pascalDataNames(classQn: string | null): Set<string> {
    const key = classQn ?? '';
    let names = this.pascalDataNameSets.get(key);
    if (names) return names;
    names = new Set();
    const prefix = classQn ? `${classQn.toLowerCase()}::` : null;
    for (const n of this.nodes) {
      if (n.kind === 'enum_member') {
        names.add(n.name.toLowerCase()); // enum values are visible unqualified
        continue;
      }
      if (n.kind !== 'field' && n.kind !== 'property' && n.kind !== 'constant' && n.kind !== 'variable') continue;
      const qn = n.qualifiedName.replace(/<[^>]*>/g, '').toLowerCase();
      const own = prefix !== null && qn.startsWith(prefix) && qn.indexOf('::', prefix.length) < 0;
      if (own || !qn.includes('::')) names.add(n.name.toLowerCase());
    }
    this.pascalDataNameSets.set(key, names);
    return names;
  }
}


interface CfmlQueryBoundaryWitness {
  siblingQuery?: boolean;
  damagedExpression?: string;
  literals?: string;
  binding?: string;
}

/** Match both literals using the parser's own ranges. A clean binding can
 * still establish the earlier quote when recovery leaves no later literal owner. */
function cfmlEarlierQueryBoundaries(
  root: SyntaxNode, source: string, disputes: readonly CfmlQueryDispute[], allowRecoveredBindings = false,
): Map<CfmlQueryDispute, CfmlQueryBoundaryWitness> {
  const result = new Map<CfmlQueryDispute, CfmlQueryBoundaryWitness>();
  const cursor = root.walk();
  const parents: SyntaxNode[] = [];
  let index = 0;
  let method: SyntaxNode | undefined;
  let first: { boundary: string; owner: SyntaxNode } | undefined;
  try {
    for (;;) {
      const node = cursor.currentNode;
      const start = node.startIndex;
      const end = node.endIndex;
      while (disputes[index] && disputes[index]!.end <= start) {
        index++;
        first = undefined;
      }
      const dispute = disputes[index];
      if (!dispute) return result;
      if (end >= dispute.start && (allowRecoveredBindings || !node.isError)) {
        const parent = parents[parents.length - 1];
        if (node.type === 'function_declaration' && parent?.type === 'component_body') method = node;
        if (allowRecoveredBindings && !dispute.requiresOriginalBoundary && first &&
            parent?.id === first.owner.id && !parent.hasError &&
            (parent.type === 'query_expression' || parent.type === 'arguments') &&
            parent.endIndex < dispute.end && start > dispute.earlyClose && end > start &&
            node.isNamed && !node.isExtra && !node.hasError && !result.has(dispute)) {
          result.set(dispute, { binding: `${first.boundary}/${node.type}:${start}:${end}` });
        }
        // Even when neither call survives recovery, the parser can retain both
        // SQL tokens under ERROR. Require exact first quotes and a distinct later token.
        const recoveredSql = allowRecoveredBindings && node.type === 'query_text' && parent?.isError &&
          ((start === dispute.start + 1 && end === dispute.earlyClose) ||
            (first?.owner.hasError && (first.owner.isError || first.owner.endIndex < start)));
        const sql = recoveredSql || (node.type === 'query_text' && parent?.type === 'query_expression');
        // An unfinished argument can leave damage across the early quote.
        // If recovery accepts that quote inside a string, the damage can
        // instead reach the proposed closing quote from a later expression.
        // Protect either boundary before masking the whole range as SQL.
        if (allowRecoveredBindings && node.hasError && start > dispute.start && end > dispute.earlyClose &&
            (start <= dispute.earlyClose ||
              (start < dispute.end - 1 && end >= dispute.end - 1 && !result.has(dispute)))) {
          result.set(dispute, { damagedExpression: `${node.type}:${start}:${end}` });
        }
        if ((sql || node.type === 'string') && parent && !node.hasError) {
          // The grammar owns both the query_text and its surrounding quotes.
          const open = sql ? start - 1 : start;
          // A query_text under ERROR can extend to EOF. Check the disputed closing
          // quote inside that token, not the parser's recovery endpoint.
          const close = recoveredSql ? Math.min(end, dispute.end - 1) : sql ? end : end - 1;
          const quote = source[open];
          if ((quote === '"' || quote === "'") && source[close] === quote) {
            const boundary = `${open}:${close}:${parent.type}:${parent.startIndex}:${parent.endIndex}`;
            if (open === dispute.start && close === dispute.earlyClose &&
                (!parent.hasError || (sql && allowRecoveredBindings))) {
              first = { boundary, owner: parent };
            }
            if (first && (recoveredSql || !parent.hasError) && open > dispute.earlyClose && close >= dispute.end - 1) {
              // A recovered query can still own its intact first literal.
              // Require a separate, intact later literal to corroborate that reading.
              const needsSeparateOwner = dispute.requiresOriginalBoundary || first.owner.hasError;
              if (!needsSeparateOwner || first.owner.endIndex <= open || (first.owner.isError && recoveredSql)) {
                const siblingQuery = sql && method && method.startIndex > dispute.earlyClose && method.endIndex >= end;
                result.set(dispute, { ...result.get(dispute), literals: `${first.boundary}/${boundary}`, siblingQuery });
                index++;
                first = undefined;
              }
            }
          }
        }
        if (cursor.gotoFirstChild()) {
          parents.push(node);
          continue;
        }
      }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return result;
        parents.pop();
      }
    }
  } finally {
    cursor.delete();
  }
}

function parseCfmlQueryMasks(
  parser: Parser, source: string, deadline: number, bounds?: readonly CfmlQuerySpan[],
): Tree | null {
  const parse = (masked: string, opaque: readonly CfmlOpaqueQuery[]) => {
    if (!opaque.length) return parseBeforeDeadline(parser, masked, deadline);
    const tree = parseBeforeDeadline(parser, opaqueCfmlQuerySource(masked, opaque), deadline);
    if (!tree || matchesCfmlQueryText(tree.rootNode, opaque)) return tree;
    tree.delete();
    return Date.now() < deadline ? parseBeforeDeadline(parser, masked, deadline) : null;
  };
  let plan = planCfmlQueryMasks(source, bounds);
  if (!plan.disputes.length) return parse(applyCfmlQueryMasks(source, plan.marks), plan.opaque);

  const baseline = planCfmlQueryMasks(source, bounds, !bounds, false);
  const original = applyCfmlQueryMasks(source, baseline.marks);
  const earlier = parse(original, baseline.opaque);
  if (!earlier) return null;
  let trial: Tree | null = null;
  let keepEarlier = false;
  try {
    const allowRecoveredBindings = earlier.rootNode.hasError;
    const witnesses = cfmlEarlierQueryBoundaries(earlier.rootNode, source, plan.disputes, allowRecoveredBindings);
    // An unfinished #call() + " & ... can put the next method inside an
    // erroneous hash expression. Try closing it at the dangling plus, at
    // the same width. Accept only a clean tree with both literal boundaries
    // and a separate component method owning the later SQL.
    if (allowRecoveredBindings && !bounds) {
      const parts: string[] = [];
      let cursor = 0;
      for (const dispute of plan.disputes) {
        const witness = witnesses.get(dispute);
        if (witness?.literals || !witness?.damagedExpression?.startsWith('hash_expression:')) continue;
        const { start, earlyClose, end } = dispute;
        const body = source.slice(start + 1, earlyClose).trimEnd();
        if (!body.endsWith('+') || !body.slice(0, -1).trimEnd().endsWith(')') ||
            !source.slice(earlyClose + 1, end).trimStart().startsWith('&')) continue;
        const plus = start + body.length;
        parts.push(source.slice(cursor, plus), '#');
        cursor = plus + 1;
      }
      if (cursor && Date.now() < deadline) {
        const repaired = parts.join('') + source.slice(cursor);
        const retry = planCfmlQueryMasks(repaired);
        if (!retry.disputes.length) {
          trial = parse(applyCfmlQueryMasks(repaired, retry.marks), retry.opaque);
          if (trial && !trial.rootNode.hasError) {
            const split = cfmlEarlierQueryBoundaries(trial.rootNode, source, plan.disputes);
            if (plan.disputes.every(dispute => split.get(dispute)?.siblingQuery)) {
              const accepted = trial;
              trial = null;
              return accepted;
            }
          }
          trial?.delete();
          trial = null;
        }
      }
    }
    const unresolved = plan.disputes.filter(dispute =>
      !dispute.unproved && !dispute.requiresOriginalBoundary && !witnesses.has(dispute));
    // The grammar can prefer a valid-looking long ordinary string over the
    // early query token. Neutralize only the early bodies in one trial to
    // see whether their unchanged surroundings also support a clean split.
    const projection: CfmlOpaqueQuery[] = [];
    for (const { start, earlyClose } of unresolved) {
      const hash = source.slice(start + 1, earlyClose).indexOf('#');
      if (hash !== -1) projection.push({
        start: start + 1, end: earlyClose, interpolations: [{ start: start + 1 + hash, end: earlyClose }],
      });
    }
    let alternate: Map<CfmlQueryDispute, CfmlQueryBoundaryWitness> | undefined;
    if (projection.length) {
      const projected = Date.now() < deadline
        ? parseBeforeDeadline(parser, opaqueCfmlQuerySource(original, projection), deadline)
        : null;
      if (!projected) {
        keepEarlier = true;
        return earlier;
      }
      try {
        alternate = cfmlEarlierQueryBoundaries(projected.rootNode, source, unresolved);
      } finally {
        projected.delete();
      }
    }
    const preserve = plan.disputes.filter(dispute =>
      dispute.unproved || witnesses.has(dispute) || alternate?.has(dispute));
    if (preserve.length) plan = mergeCfmlQueryMasks(plan, baseline, preserve);
    const masked = applyCfmlQueryMasks(source, plan.marks);
    if (masked === original && plan.opaque.length === baseline.opaque.length && plan.opaque.every((query, i) => {
      const prior = baseline.opaque[i]!;
      return query.start === prior.start && query.end === prior.end &&
        query.interpolations.length === prior.interpolations.length &&
        query.interpolations.every(({ start, end }, j) =>
          start === prior.interpolations[j]!.start && end === prior.interpolations[j]!.end);
    })) {
      keepEarlier = true;
      return earlier;
    }

    trial = parse(masked, plan.opaque);
    if (trial) {
      const confirmed = witnesses.size
        ? cfmlEarlierQueryBoundaries(trial.rootNode, source, preserve, allowRecoveredBindings)
        : undefined;
      const addedError = preserve.length && !allowRecoveredBindings && trial.rootNode.hasError;
      if (!addedError && [...witnesses].every(([dispute, boundary]) => {
        const actual = confirmed?.get(dispute);
        return boundary.literals ? actual?.literals === boundary.literals :
          actual?.binding === boundary.binding && actual?.damagedExpression === boundary.damagedExpression;
      })) {
        const accepted = trial;
        trial = null;
        return accepted;
      }
    }
    keepEarlier = true;
    return earlier;
  } finally {
    trial?.delete();
    if (!keepEarlier) earlier.delete();
  }
}

/** A successful trial must still read every changed literal as SQL. Check
 * all exact ranges in one source-order tree walk. */
function matchesCfmlQueryText(root: SyntaxNode, queries: readonly CfmlOpaqueQuery[]): boolean {
  if (root.hasError) return false;
  const cursor = root.walk();
  let index = 0;
  try {
    for (;;) {
      const node = cursor.currentNode;
      const query = queries[index]!;
      if (node.startIndex > query.start) return false;
      if (node.startIndex === query.start && node.type === 'query_text') {
        if (node.endIndex !== query.end) return false;
        if (++index === queries.length) return true;
      } else if (node.endIndex > query.start && cursor.gotoFirstChild()) continue;
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return false;
      }
    }
  } finally {
    cursor.delete();
  }
}

/** A parse that ran past its budget (parseWithinBudget), recorded as the file's parse timing out. */
class ParseTimeoutError extends Error {
  constructor(budgetMs: number) {
    super(parseTimeoutMessage(budgetMs));
  }
}

/**
 * Extract a source with one language's grammar: by the native kernel where it
 * takes the language (docs/design/rust-kernel-migration-plan.md), gated per
 * language and null when not routed or available or on a kernel error, and
 * by the wasm TreeSitterExtractor otherwise, the fallback either way.
 */
function extractWithGrammar(
  filePath: string,
  source: string,
  language: Language,
  // A whole C++ file (extractFromSource): the kernel is asked for the methods
  // its own macros define, never for an Objective-C++ file's C++ part.
  mintCppMacroMethods = false
): ExtractionResult {
  const kernelResult = tryKernelExtract(filePath, source, language, undefined, mintCppMacroMethods);
  if (kernelResult) return kernelResult;
  // A kernel-deferred file already paid the (offset-preserving) preParse
  // at the route point — reuse those bytes instead of blanking again.
  const deferredPre = takeDeferredPreParse(filePath, source, language);
  const extractor = new TreeSitterExtractor(
    filePath,
    deferredPre ?? source,
    language,
    deferredPre != null ? { sourceIsPreParsed: true, sourceAsWritten: source } : undefined
  );
  return extractor.extract();
}

/**
 * Extract nodes and edges from source code.
 *
 * If `frameworkNames` is provided, framework-specific extractors matching
 * those names and the file's language are run after the tree-sitter pass.
 * Their nodes/references/errors are merged into the returned result.
 */
export function extractFromSource(
  filePath: string,
  source: string,
  language?: Language,
  frameworkNames?: string[]
): ExtractionResult {
  const detectedLanguage = language || detectLanguage(filePath, source);
  const fileExtension = path.extname(filePath).toLowerCase();

  let result: ExtractionResult;

  // A Svelte component: read whole by the native kernel where it routes (a
  // document, kernel/index.ts), and by the SvelteExtractor otherwise, the
  // reference and the fallback when the kernel defers.
  if (detectedLanguage === 'svelte') {
    result = tryKernelExtract(filePath, source, 'svelte') ?? new SvelteExtractor(filePath, source).extract();
  } else if (detectedLanguage === 'vue') {
    // A Vue component: read whole by the native kernel where it routes, and
    // by the VueExtractor otherwise, the reference and the fallback.
    result = tryKernelExtract(filePath, source, 'vue') ?? new VueExtractor(filePath, source).extract();
  } else if (detectedLanguage === 'astro') {
    // An Astro component: read whole by the native kernel where it routes,
    // and by the AstroExtractor (frontmatter + template delegation) otherwise,
    // the reference and the fallback when the kernel defers.
    result = tryKernelExtract(filePath, source, 'astro') ?? new AstroExtractor(filePath, source).extract();
  } else if (detectedLanguage === 'liquid') {
    // A Liquid template or a Shopify theme's JSON file: read whole by the
    // native kernel where it routes (a document, kernel/index.ts), and by the
    // LiquidExtractor otherwise, the reference and the fallback when the
    // kernel defers.
    result = tryKernelExtract(filePath, source, 'liquid') ?? new LiquidExtractor(filePath, source).extract();
  } else if (detectedLanguage === 'razor') {
    // ASP.NET Razor (.cshtml) / Blazor (.razor) markup: read whole by the
    // native kernel where it routes (a document, kernel/index.ts), and by the
    // RazorExtractor otherwise, the reference and the fallback when it defers.
    result = tryKernelExtract(filePath, source, 'razor') ?? new RazorExtractor(filePath, source).extract();
  } else if (detectedLanguage === 'xml') {
    // Custom extractor for MyBatis mapper XML. Non-mapper XML returns just a
    // file node so the watcher tracks it without emitting symbols. Read whole
    // by the native kernel where it routes (a document of kind `mybatis`,
    // kernel/index.ts), and by the MyBatisExtractor otherwise, the reference
    // and the fallback when the kernel defers.
    result = tryKernelExtract(filePath, source, 'xml') ?? new MyBatisExtractor(filePath, source).extract();
  } else if (detectedLanguage === 'cfml' || detectedLanguage === 'cfscript') {
    // Custom extractor for CFML (.cfc/.cfm) — dialect-switches between the
    // tag-based cfml grammar and the bare-script cfscript grammar. Standalone
    // `.cfs` files (language 'cfscript') are always pure script (never `<`-led),
    // so routing them through here too gets them the same anonymous-component
    // filename fallback as a bare-script `.cfc` — without it a `.cfs` whose
    // `component { ... }` declares no name (the grammar has no `name` field;
    // CFML never spells one in source) stays `<anonymous>`.
    // Each part a grammar reads goes through the kernel where its language
    // routes, as an Objective-C++ file's parts do (extractObjcpp, below).
    // The whole file is read by the native kernel first where it routes (a
    // document of kind `cfml`, named here since a `.cfs` file's language is
    // its part's: kernel/index.ts), and by the CFML extractor otherwise, the
    // reference and the fallback when the kernel defers.
    result =
      tryKernelExtract(filePath, source, detectedLanguage, 'cfml') ??
      new CfmlExtractor(filePath, source, detectedLanguage,
        (text, language) => extractWithGrammar(filePath, text, language)).extract();
  } else if (isFileLevelOnlyLanguage(detectedLanguage)) {
    // No symbol extraction at this stage — files are tracked at the file-record
    // level only. Framework extractors (Drupal routing yml, Spring `@Value`
    // resolution against application.yml/application.properties) run later and
    // add per-file nodes/references when they apply.
    result = { nodes: [], edges: [], unresolvedReferences: [], errors: [], durationMs: 0 };
  } else if (
    detectedLanguage === 'pascal' &&
    (fileExtension === '.dfm' || fileExtension === '.fmx')
  ) {
    // A DFM/FMX form file: read whole by the native kernel where it routes (a
    // document of kind `dfm` in a `pascal` file, kernel/index.ts), and by the
    // DfmExtractor otherwise, the reference and the fallback when the kernel
    // defers. It never reaches the Pascal walker.
    result = tryKernelExtract(filePath, source, 'pascal') ?? new DfmExtractor(filePath, source).extract();
  } else {
    // An Objective-C++ file's C++ is read with the C++ grammar and the rest
    // with the Objective-C one (objcpp-extractor.ts); null when it has no C++
    // in it, and it is read as Objective-C alone, like a `.m` file.
    // Read whole by the native kernel first where it routes (a document of
    // kind `objcpp` in an `objc` file, named here: kernel/index.ts), which
    // gives the Objective-C reading itself where the reference gives null;
    // by extractObjcpp otherwise, the reference and the fallback when the
    // kernel defers, its parts through the kernel one by one.
    const objcpp =
      detectedLanguage === 'objc' && fileExtension === '.mm' && isGrammarLoaded('cpp')
        ? tryKernelExtract(filePath, source, 'objc', 'objcpp') ??
          extractObjcpp(filePath, source, (text, language) => extractWithGrammar(filePath, text, language))
        : null;
    result = objcpp ?? extractWithGrammar(filePath, source, detectedLanguage, detectedLanguage === 'cpp');
    // C++ methods the file's own macros define, read from the original source
    // after either extractor so both mint them (cpp-macro-methods.ts): by the
    // kernel itself where it says so (kernelMintedCppMacroMethods).
    if (detectedLanguage === 'cpp' && !kernelMintedCppMacroMethods(result)) {
      const preParse = EXTRACTORS.cpp?.preParse;
      appendCppMacroMethods(result, filePath, source, (text) => (preParse ? preParse(text, filePath) : text));
    }
  }

  // Framework-specific extraction (routes, middleware, etc.)
  if (frameworkNames && frameworkNames.length > 0) {
    const { getAllFrameworkResolvers, getApplicableFrameworks } = frameworks();
    const allResolvers = getAllFrameworkResolvers();
    const applicable = getApplicableFrameworks(
      allResolvers.filter((r) => frameworkNames.includes(r.name)),
      detectedLanguage
    );
    for (const fw of applicable) {
      if (!fw.extract) continue;
      try {
        const fwResult = fw.extract(filePath, source);
        pushAll(result.nodes, fwResult.nodes);
        pushAll(result.unresolvedReferences, fwResult.references);
      } catch (err) {
        result.errors.push({
          message: `Framework extractor '${fw.name}' failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
          filePath,
          severity: 'warning',
        });
      }
    }
  }

  return result;
}
