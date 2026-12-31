/**
 * C++ scopes read from the source's braces, for a file whose parse tree has
 * errors.
 *
 * tree-sitter recovers from a construct it can't parse by inserting the token
 * it expected, and inside a class body that token is often a `}`: an unknown
 * macro in front of a member (`PROTOBUF_FUTURE_ADD_EARLY_NODISCARD
 * absl::string_view name() const`, `struct ALIGN_AS(64U) HandleImpl`) closes
 * the class there. Every `}` after it then closes the scope one level out, so
 * the rest of the class, and of each namespace around it, parses as
 * declarations of an outer scope: protobuf's `FieldDescriptor` indexed as
 * `FieldDescriptor` instead of `google::protobuf::FieldDescriptor`, rocksdb's
 * `struct Opts` outside the class it is declared in. Recovery also runs the
 * other way and keeps a scope open past its own `}`.
 *
 * The braces are rarely what the parser misread, so the walker takes each
 * declaration's namespaces and enclosing classes from them instead
 * (TreeSitterExtractor.enterCppBraceScope; mirrored in the kernel,
 * ccpp/mod.rs). The scan skips comments, string and character literals (raw
 * strings and digit separators too) and preprocessor lines. Each branch of an
 * `#if` is read from the braces open at the `#if`, and the scan continues
 * after `#endif` with the first branch's — so `#if A` `struct X : B {`
 * `#else` `struct X {` `#endif` opens one scope, not two. A file whose braces
 * don't balance gets no scopes and keeps the tree's.
 */

import type { Node, Tree } from 'web-tree-sitter';
import { isClassLikeDefinition, isCppConstructorDeclaration, isCppPureVirtualMethodDecl } from './c-cpp';

/** Intervals that nest properly, added in order of their opening offset. */
export class NestedIntervals<T> {
  private readonly opens: number[] = [];
  private readonly closes: number[] = [];
  private readonly parents: number[] = [];
  private readonly values: T[] = [];

  /**
   * Adds the interval `(open, close)`. One that opens before the last one
   * added, or crosses one that holds it, is refused (false).
   */
  add(open: number, close: number, value: T): boolean {
    const count = this.opens.length;
    if (close <= open || (count > 0 && open <= this.opens[count - 1]!)) return false;
    const parent = this.innermost(open);
    if (parent >= 0 && close >= this.closes[parent]!) return false;
    this.opens.push(open);
    this.closes.push(close);
    this.parents.push(parent);
    this.values.push(value);
    return true;
  }

  /** The values of the intervals holding `offset` (open < offset < close), outermost first. */
  at(offset: number): T[] {
    const out: T[] = [];
    for (let k = this.innermost(offset); k >= 0; k = this.parents[k]!) out.push(this.values[k]!);
    return out.reverse();
  }

  /**
   * The innermost interval holding `offset`, or -1. It is the last interval
   * opening before `offset` or one of the intervals around that one.
   */
  private innermost(offset: number): number {
    let lo = 0;
    let hi = this.opens.length - 1;
    let k = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.opens[mid]! < offset) {
        k = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    while (k >= 0 && this.closes[k]! <= offset) k = this.parents[k]!;
    return k;
  }
}

interface CastComparison {
  operator: number;
  conditionOpen: number;
  conditionEnd: number;
  classOpen: number;
  namespaceOpen: number;
}

export interface CppBraceScopes {
  readonly castComparisons: readonly CastComparison[];
  /** Ranges skipped by the recovery scan, including directive continuations. */
  readonly directives: readonly [number, number][];
  /** Innermost namespace opening brace, or 0 at file scope. Undefined inside a non-namespace body. */
  namespaceScopeAt(offset: number): number | undefined;
  /** The offset of the `}` that closes the `{` at `open`. */
  closeOf(open: number): number | undefined;
  /** The named namespaces whose braces hold `offset`, outermost first, as written (`a::b`). */
  namespacesAt(offset: number): string[];
  /**
   * Whether `offset` is at namespace scope: every brace around it opens a
   * namespace, named or not, and none a class, a function or a linkage block.
   */
  atNamespaceScope(offset: number): boolean;
  /** The 1-based line and the column of `offset`. */
  positionOf(offset: number): { line: number; column: number };
}

const NEWLINE = 10;
export const isBlank = (c: number): boolean => c === 32 || c === 9 || c === 13 || c === 12 || c === 11;
export const isWordStart = (c: number): boolean =>
  (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36 || c >= 128;
export const isDigit = (c: number): boolean => c >= 48 && c <= 57;
export const isWordChar = (c: number): boolean => isWordStart(c) || isDigit(c);
const RAW_STRING_PREFIX = /^(?:u8|[uUL])?R$/;
// A raw string's delimiter: up to 16 printable ASCII characters but `"`, `(`, `)` and `\`.
const RAW_STRING_DELIMITER = /^[!#-'*-[\]-~]{0,16}$/;

/** The end of a `//` comment starting at `i`: its newline (a `\` before it continues the comment). */
export function lineCommentEnd(source: string, i: number): number {
  for (;;) {
    const nl = source.indexOf('\n', i);
    if (nl < 0) return source.length;
    let k = nl - 1;
    if (source.charCodeAt(k) === 13) k--;
    if (source.charCodeAt(k) !== 92) return nl;
    i = nl + 1;
  }
}

/** Past whitespace and comments from `i`. */
export function skipBlank(source: string, i: number): number {
  const n = source.length;
  while (i < n) {
    const c = source.charCodeAt(i);
    if (isBlank(c) || c === NEWLINE) i++;
    else if (c === 47 && source.charCodeAt(i + 1) === 47) i = lineCommentEnd(source, i + 2);
    else if (c === 47 && source.charCodeAt(i + 1) === 42) {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else break;
  }
  return i;
}

/** The end of the identifier at `i`, or -1 when none starts there. */
export function wordEnd(source: string, i: number): number {
  if (!isWordStart(source.charCodeAt(i))) return -1;
  let j = i + 1;
  while (j < source.length && isWordChar(source.charCodeAt(j))) j++;
  return j;
}

/** Past the `(…)` group at `i` (strings inside skipped), or -1. */
function parenGroupEnd(source: string, i: number): number {
  let depth = 0;
  for (let j = i; j < source.length; j++) {
    const c = source.charCodeAt(j);
    if (c === 34 || c === 39) j = quotedEnd(source, j) - 1;
    else if (c === 40) depth++;
    else if (c === 41 && --depth === 0) return j + 1;
  }
  return -1;
}

/** Past the string or character literal whose quote is at `i` (it stops at a newline). */
export function quotedEnd(source: string, i: number): number {
  const quote = source.charCodeAt(i);
  let j = i + 1;
  while (j < source.length) {
    const c = source.charCodeAt(j);
    if (c === 92) j += source.charCodeAt(j + 1) === 13 && source.charCodeAt(j + 2) === NEWLINE ? 3 : 2;
    else if (c === quote) return j + 1;
    else if (c === NEWLINE) return j;
    else j++;
  }
  return source.length;
}

/**
 * After the `namespace` keyword ending at `from`: the name as written and the
 * offset of the `{` that opens the body. Null for anything else, such as
 * `using namespace std;` or `namespace fs = std::filesystem;`. Takes C++17
 * attributes (`namespace [[deprecated]] old {`), nested and inline names
 * (`namespace a::inline b {`), and an attribute macro after the name
 * (`namespace std _GLIBCXX_VISIBILITY(default) {`).
 */
function namespaceHead(source: string, from: number): { name: string; brace: number } | null {
  let i = skipBlank(source, from);
  while (source.startsWith('[[', i)) {
    const end = source.indexOf(']]', i + 2);
    if (end < 0) return null;
    i = skipBlank(source, end + 2);
  }
  let nameStart = -1;
  let nameEnd = -1;
  for (let end = wordEnd(source, i); end >= 0; end = wordEnd(source, i)) {
    if (nameStart < 0) nameStart = i;
    nameEnd = end;
    i = skipBlank(source, end);
    if (!source.startsWith('::', i)) break;
    i = skipBlank(source, i + 2);
    const inline = wordEnd(source, i);
    if (inline >= 0 && source.slice(i, inline) === 'inline') i = skipBlank(source, inline);
  }
  for (let end = wordEnd(source, i); end >= 0 && nameStart >= 0; end = wordEnd(source, i)) {
    const paren = skipBlank(source, end);
    const after = source.charCodeAt(paren) === 40 ? parenGroupEnd(source, paren) : -1;
    if (after < 0) return null;
    i = skipBlank(source, after);
  }
  if (source.charCodeAt(i) !== 123) return null;
  return { name: nameStart < 0 ? '' : source.slice(nameStart, nameEnd), brace: i };
}

const BUILTIN_CAST_TYPES = new Set(['bool', 'char', 'double', 'float',
  'int', 'long', 'short', 'signed', 'unsigned', 'wchar_t']);
const MAX_CAST_COMPARISONS = 8;
// Each lexical scope lookup can walk the full nesting depth.
const MAX_SCOPE_CHECKS = 256;

// This deliberately accepts only a complete condition consisting of two
// builtin functional casts. Those type keywords cannot introduce a template.
function castComparisonAt(source: string, from: number):
  Pick<CastComparison, 'operator' | 'conditionOpen' | 'conditionEnd'> | undefined {
  const limit = Math.min(source.length, from + 2048);
  const blanks = (i: number): number => {
    while (i < limit && (isBlank(source.charCodeAt(i)) || source.charCodeAt(i) === NEWLINE)) i++;
    return i;
  };
  const castEnd = (from: number): number | undefined => {
    const start = blanks(from);
    const end = wordEnd(source, start);
    if (end < 0 || end - start > 8 || !BUILTIN_CAST_TYPES.has(source.slice(start, end))) return undefined;
    const open = blanks(end);
    if (source[open] !== '(') return undefined;
    let depth = 1;
    for (let i = open + 1; i < limit; i++) {
      const c = source[i];
      if (c === '"' || c === "'" || c === '#' || c === '\\' ||
          (c === '/' && (source[i + 1] === '/' || source[i + 1] === '*'))) return undefined;
      if (c === '(') depth++;
      if (c === ')' && --depth === 0) return i + 1;
    }
    return undefined;
  };
  let condition = blanks(from);
  if (source.startsWith('constexpr', condition) && wordEnd(source, condition) === condition + 9) {
    condition = blanks(condition + 9);
  }
  if (source[condition] !== '(') return undefined;
  const left = castEnd(condition + 1);
  if (left === undefined) return undefined;
  const operator = blanks(left);
  if (source[operator] !== '<') return undefined;
  const right = castEnd(operator + 1);
  if (right === undefined) return undefined;
  const close = blanks(right);
  return close < limit && source[close] === ')'
    ? { operator, conditionOpen: condition, conditionEnd: close + 1 }
    : undefined;
}

/**
 * Scan `source` (a C++ file as the parser saw it, after preParse) for its
 * braces and namespaces. Null when the braces don't balance.
 */
export function scanCppBraceScopes(source: string, findCastComparisons = false): CppBraceScopes | null {
  const n = source.length;
  const closes = new Map<number, number>();
  const castComparisons: CastComparison[] = [];
  const directives: [number, number][] = [];
  let castComparisonAttempts = 0;
  let open: number[] = [];
  // Per `#if` group: the braces open at the `#if`, and those open after its
  // first branch (null until a second branch starts).
  const branches: Array<{ atIf: number[]; afterFirst: number[] | null }> = [];
  const namespaceAt = new Map<number, string>(); // `{` offset → name, for named namespaces
  const namespaceBraces = new Set<number>(); // `{` offsets of every namespace, named or not
  let pendingNamespace: { name: string; brace: number } | null = null;
  let balanced = true;
  let lineStart = true;
  let wordStart = -1; // the last identifier or number read
  let wordEndAt = -1;
  let i = source.charCodeAt(0) === 0xfeff ? 1 : 0; // past a byte-order mark, so line 1 can be a directive
  while (i < n) {
    const c = source.charCodeAt(i);
    if (c === NEWLINE) {
      lineStart = true;
      i++;
      continue;
    }
    if (isBlank(c)) {
      i++;
      continue;
    }
    if (c === 47 && source.charCodeAt(i + 1) === 47) {
      i = lineCommentEnd(source, i + 2);
      continue;
    }
    if (c === 47 && source.charCodeAt(i + 1) === 42) {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === 35 && lineStart) {
      // A directive runs to the end of its line, through `\` continuations
      // and comments. Only `"` strings are skipped in it: an apostrophe in
      // `#error Don't …` is no character literal.
      let j = i + 1;
      while (j < n && isBlank(source.charCodeAt(j))) j++;
      const nameEnd = wordEnd(source, j);
      const directive = nameEnd < 0 ? '' : source.slice(j, nameEnd);
      while (j < n) {
        const d = source.charCodeAt(j);
        if (d === NEWLINE) {
          let k = j - 1;
          if (source.charCodeAt(k) === 13) k--;
          if (source.charCodeAt(k) !== 92) break;
          j++;
        } else if (d === 47 && source.charCodeAt(j + 1) === 47) {
          j = lineCommentEnd(source, j + 2);
        } else if (d === 47 && source.charCodeAt(j + 1) === 42) {
          const end = source.indexOf('*/', j + 2);
          j = end < 0 ? n : end + 2;
        } else if (d === 34) {
          j = quotedEnd(source, j);
        } else {
          j++;
        }
      }
      if (findCastComparisons) directives.push([i, j]);
      if (directive === 'if' || directive === 'ifdef' || directive === 'ifndef') {
        branches.push({ atIf: open.slice(), afterFirst: null });
      } else if (
        (directive === 'else' || directive === 'elif' || directive === 'elifdef' || directive === 'elifndef') &&
        branches.length > 0
      ) {
        const group = branches[branches.length - 1]!;
        if (group.afterFirst === null) group.afterFirst = open;
        open = group.atIf.slice();
      } else if (directive === 'endif' && branches.length > 0) {
        const group = branches.pop()!;
        if (group.afterFirst !== null) open = group.afterFirst;
      }
      i = j;
      continue;
    }
    lineStart = false;
    if (c === 34) {
      // A raw string (`R"x(…)x"`) can hold any brace and quote; its prefix is
      // the word that ends right at the quote.
      if (wordEndAt === i && i - wordStart <= 3 && RAW_STRING_PREFIX.test(source.slice(wordStart, i))) {
        const paren = source.indexOf('(', i + 1);
        const delimiter = paren < 0 ? '' : source.slice(i + 1, paren);
        if (paren >= 0 && RAW_STRING_DELIMITER.test(delimiter)) {
          const end = source.indexOf(`)${delimiter}"`, paren + 1);
          i = end < 0 ? n : end + delimiter.length + 2;
          continue;
        }
      }
      i = quotedEnd(source, i);
      continue;
    }
    if (c === 39) {
      i = quotedEnd(source, i);
      continue;
    }
    if (isDigit(c) || (c === 46 && isDigit(source.charCodeAt(i + 1)))) {
      // A number, digit separators (`1'000'000`) and exponent signs included.
      let j = i + 1;
      while (j < n) {
        const d = source.charCodeAt(j);
        if (isWordChar(d) || d === 46) j++;
        else if (d === 39 && isWordChar(source.charCodeAt(j + 1))) j += 2;
        else if ((d === 43 || d === 45) && /[eEpP]/.test(source[j - 1]!)) j++;
        else break;
      }
      wordStart = i;
      wordEndAt = j;
      i = j;
      continue;
    }
    if (isWordStart(c)) {
      const end = wordEnd(source, i);
      wordStart = i;
      wordEndAt = end;
      if (findCastComparisons && end - i === 2 && source.startsWith('if', i) &&
          castComparisonAttempts <= MAX_CAST_COMPARISONS && open.length >= 2) {
        const comparison = castComparisonAt(source, end);
        if (comparison && ++castComparisonAttempts <= MAX_CAST_COMPARISONS) {
          const level = open.findIndex((brace) => !namespaceBraces.has(brace));
          if (level >= 0 && level + 1 < open.length) {
            castComparisons.push({ ...comparison, classOpen: open[level]!, namespaceOpen: open[level - 1] ?? 0 });
          }
        }
      }
      if (end - i === 9 && source.startsWith('namespace', i)) {
        const head = namespaceHead(source, end);
        if (head) pendingNamespace = head;
      }
      i = end;
      continue;
    }
    if (c === 123) {
      open.push(i);
      if (pendingNamespace && pendingNamespace.brace === i) {
        if (pendingNamespace.name) namespaceAt.set(i, pendingNamespace.name);
        namespaceBraces.add(i);
        pendingNamespace = null;
      }
    } else if (c === 125) {
      const from = open.pop();
      if (from === undefined) balanced = false;
      else if (!closes.has(from)) closes.set(from, i);
    }
    i++;
  }
  if (!balanced || open.length > 0) return null;

  const namespaces = new NestedIntervals<string>();
  for (const [brace, name] of [...namespaceAt].sort((a, b) => a[0] - b[0])) {
    const close = closes.get(brace);
    if (close !== undefined) namespaces.add(brace, close, name);
  }
  let lineStarts: number[] | null = null;
  let scopes: NestedIntervals<number> | null = null;
  const namespaceScopeAt = (offset: number): number | undefined => {
    if (!scopes) {
      scopes = new NestedIntervals<number>();
      for (const [brace, close] of [...closes].sort((a, b) => a[0] - b[0])) {
        scopes.add(brace, close, namespaceBraces.has(brace) ? brace : -1);
      }
    }
    const enclosing = scopes.at(offset);
    return enclosing.includes(-1) ? undefined : (enclosing.at(-1) ?? 0);
  };
  return {
    castComparisons: castComparisonAttempts <= MAX_CAST_COMPARISONS ? castComparisons : [],
    directives,
    namespaceScopeAt,
    closeOf: (at) => closes.get(at),
    namespacesAt: (offset) => namespaces.at(offset),
    atNamespaceScope: (offset) => namespaceScopeAt(offset) !== undefined,
    positionOf: (offset) => {
      if (!lineStarts) {
        lineStarts = [0];
        for (let k = source.indexOf('\n'); k >= 0; k = source.indexOf('\n', k + 1)) lineStarts.push(k + 1);
      }
      let lo = 0;
      let hi = lineStarts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (lineStarts[mid]! <= offset) lo = mid;
        else hi = mid - 1;
      }
      return { line: lo + 1, column: offset - lineStarts[lo]! };
    },
  };
}

interface RecoveredDefinition {
  key: string;
  start: number;
  bodyOpen: number;
  classLike: boolean;
  clean: boolean;
  atDeclarationLevel: boolean;
}

interface RecoveryVariable {
  declarationStart: number;
  end: number;
  initialized: boolean;
  clean: boolean;
}

// The extraction walker descends through these without introducing a graph owner.
// Reaching a declaration through a function body, class, or initializer is insufficient.
const declarationContainers = new Set([
  'translation_unit', 'ERROR', 'namespace_definition', 'declaration_list', 'template_declaration',
  'linkage_specification', 'export_declaration', 'preproc_if', 'preproc_ifdef', 'preproc_elif',
  'preproc_elifdef', 'preproc_else',
]);

// The graph walker visits function bodies differently from declarations.
// A skipped subtree cannot prove that an original call survives the retry.
type Visit = 'file' | 'member' | 'function' | 'skip';

function recoverySyntax(
  root: Node, scopes: CppBraceScopes, operators: ReadonlySet<number>,
  conditionEnds: ReadonlyMap<number, number>, deadline: number, target?: { classOpen: number; classClose: number }
) {
  const definitions: RecoveredDefinition[] = [];
  const variables = new Map<number, RecoveryVariable>();
  const references = new Map<string, { start: number; owner: number; damagedCall: boolean }>();
  const nonCallStarts = new Set<number>();
  const headers = new Set<string>();
  const typedefDeclarators = new Set<string>();
  const otherNames = new Map<number, number>();
  const comparisons = new Set<number>();
  const conditions = new Set<number>();
  const pending = [{ node: root, owner: -1, insideBody: false, declarationPath: true, visit: 'file' as Visit }];
  let visits = 0;
  while (pending.length > 0) {
    if ((visits++ & 255) === 0 && Date.now() >= deadline) return;
    const entry = pending.pop()!;
    const { node } = entry;
    let { owner } = entry;
    const kind = node.type;
    const fn = kind === 'function_definition';
    const classLike = kind === 'class_specifier' || kind === 'struct_specifier' || kind === 'union_specifier';
    const definition = fn || classLike || kind === 'enum_specifier';
    const body = definition ? node.childForFieldName('body') : null;
    if (definition) {
      owner = -1;
      const start = node.startIndex;
      const matched = body && scopes.closeOf(body.startIndex) === body.endIndex - 1;
      // A clean sibling must not vouch for a damaged definition elsewhere.
      // In particular, an initializer can be parsed as a function whose body
      // belongs to a lambda or to a method of the next class.
      if (target && (fn || body) && (node.hasError || (body && !matched)) &&
          !(classLike && body?.startIndex === target.classOpen && matched) &&
          // A damaged method still needs a parameter list and a matched body.
          // A bare field identifier here can be the keyword of a nested type.
          !(start > target.classOpen && node.endIndex <= target.classClose &&
            (!fn || (matched && node.childForFieldName('declarator')?.type === 'function_declarator')))) return;
      if (matched && entry.visit !== 'skip') {
        definitions.push({
          key: `${kind}:${start}:${body.endIndex}`,
          start,
          bodyOpen: body.startIndex,
          classLike,
          clean: !node.hasError,
          atDeclarationLevel: !entry.insideBody,
        });
        if (fn) {
          owner = start;
          if (target && !node.hasError) {
            const decl = node.childForFieldName('declarator');
            // In `API struct Child final {}`, the error can land on `API struct`.
            // The bare name left as a "function" is a field inside the class
            // or an identifier after it. Neither has a parameter list.
            if (start > target.classOpen && (decl?.type === 'field_identifier' || decl?.type === 'identifier')) return;
            // A damaged tree can mistake a real function header for a call.
            if (decl?.type === 'function_declarator') headers.add(`call_expression:${decl.startIndex}:${decl.endIndex}`);
          }
        }
      }
    } else if ((kind === 'call_expression' || kind === 'new_expression') && entry.visit !== 'skip') {
      // The walker still emits references with errors in operator names or
      // macro arguments. A call and an instantiation are distinct sites.
      references.set(`${kind}:${node.startIndex}:${node.endIndex}`, {
        start: node.startIndex, owner, damagedCall: kind === 'call_expression' && node.hasError,
      });
    } else if (target && (kind === 'return_statement' || kind === 'template_declaration' ||
        kind === 'gnu_asm_expression' || kind === 'noexcept') && !node.hasError) {
      // These constructs start with a keyword that cannot be a callee.
      // A damaged tree can, for example, parse `return f()` as `return::f()`.
      nonCallStarts.add(node.startIndex);
    } else if (target && entry.declarationPath &&
        (kind === 'namespace_definition' || kind === 'concept_definition' || kind === 'alias_declaration') &&
        !node.hasError) {
      const name = node.childForFieldName('name');
      if (name) otherNames.set(name.startIndex, name.endIndex);
    } else if (kind === 'binary_expression' && !node.hasError) {
      const operator = node.childForFieldName('operator');
      if (operator && operators.has(operator.startIndex)) comparisons.add(operator.startIndex);
    }
    if (kind === 'condition_clause' && conditionEnds.get(node.startIndex) === node.endIndex &&
        node.parent?.type === 'if_statement') conditions.add(node.startIndex);
    const insideBody = entry.insideBody || fn || kind === 'compound_statement' ||
      kind === 'condition_clause' || kind === 'initializer_list';
    // Method dispatch consumes these prototypes without walking default arguments.
    // Ordinary fields still expose their initializer calls.
    const visitDeclaration = entry.visit === 'member' || entry.visit === 'file';
    const methodDeclaration = visitDeclaration &&
      ((kind === 'field_declaration' && isCppPureVirtualMethodDecl(node)) ||
       (kind === 'declaration' && isCppConstructorDeclaration(node)));
    const fileDeclaration = entry.visit === 'file' && kind === 'declaration';
    const alias = visitDeclaration && kind === 'type_definition' ? node.childForFieldName('declarator') : null;
    const declaredType = fileDeclaration || alias ? node.childForFieldName('type') : null;
    const definedType = declaredType && isClassLikeDefinition(declaredType) ? declaredType : null;
    // A damaged typedef can promote a call in an array bound to an alias,
    // renaming a struct, union or enum, or adding a bogus alias for a class.
    // Require the original tree to confirm each damaged retry declarator.
    if (alias && definedType && (!target || node.hasError)) {
      typedefDeclarators.add(`${definedType.startIndex}:${alias.type}:${alias.startIndex}:${alias.endIndex}`);
    }
    // extractTypeAlias visits only the body of a struct, union or enum
    // defined in a typedef. Calls in sibling declarators are skipped.
    const typeOnly = fileDeclaration || (alias !== null && definedType !== null && definedType.type !== 'class_specifier');
    const declaration = fileDeclaration && entry.declarationPath;
    const declarationClean = declaration && !node.hasError;
    const declarationPath = entry.declarationPath && declarationContainers.has(kind);
    for (const child of node.namedChildren) {
      if (!child) continue;
      if (declaration) {
        const initialized = !!target && child.type === 'init_declarator';
        // The identifier can survive errors in the initializer or declaration.
        const identifier = initialized ? child.childForFieldName('declarator') : child;
        if (identifier?.type === 'identifier' && !identifier.isMissing && !identifier.hasError) {
          variables.set(identifier.startIndex, {
            declarationStart: node.startIndex,
            end: identifier.endIndex,
            initialized,
            clean: declarationClean,
          });
        }
      }
      let visit = entry.visit;
      if (visit !== 'skip') {
        if (definition) visit = child.id !== body?.id ? 'skip' : fn ? 'function' : 'member';
        else if (methodDeclaration || kind === 'enumerator' || kind === 'preproc_function_def' ||
            (typeOnly && child.id !== definedType?.id)) visit = 'skip';
      }
      pending.push({ node: child, owner, insideBody, declarationPath, visit });
    }
  }
  return { definitions, variables, references, nonCallStarts, headers, typedefDeclarators, otherNames, comparisons, conditions };
}

/** Try once without the token that can make an if condition consume later
 * declarations as template arguments. The walker still reads the original
 * source. Only adopt a parse that proves recovery after the damaged class. */
export function recoverCppCastComparison(
  root: Node,
  source: string,
  scopes: CppBraceScopes,
  deadline: number,
  parse: (source: string) => Tree | null
): { tree: Tree; preservedVariables: Set<number> } | null {
  const { castComparisons } = scopes;
  if (castComparisons.length === 0 || Date.now() >= deadline) return null;
  const operators = new Set(castComparisons.map(({ operator }) => operator));
  const conditionEnds = new Map(castComparisons.map(({ conditionOpen, conditionEnd }) => [conditionOpen, conditionEnd]));
  const original = recoverySyntax(root, scopes, operators, conditionEnds, deadline);
  if (!original) return null;
  const candidates = castComparisons.filter(({ operator }) => !original.comparisons.has(operator));
  if (candidates.length !== 1) return null;
  const { operator, conditionOpen, classOpen, namespaceOpen } = candidates[0]!;
  const classClose = scopes.closeOf(classOpen);
  if (classClose === undefined) return null;

  // The condition has precisely two operands, so a different binary
  // precedence cannot change its grouping. The one-byte stand-in eliminates
  // the grammar ambiguity without moving any node or changing extraction text.
  const retry = parse(source.slice(0, operator) + '+' + source.slice(operator + 1));
  if (!retry) return null;
  const recovered = recoverySyntax(retry.rootNode, scopes, operators, conditionEnds, deadline, { classOpen, classClose });
  // The condition may still contain an error. Its closing parenthesis must
  // be exactly the one from the original source.
  if (recovered?.conditions.has(conditionOpen) &&
      recovered.definitions.some((d) => d.classLike && d.bodyOpen === classOpen)) {
    // A declaration parsed inside a previous function was not recovered
    // at namespace scope even if the original tree knew its extent.
    const known = new Set(original.definitions.filter((definition) => definition.atDeclarationLevel)
      .map((definition) => definition.key));
    const clean = new Set(recovered.definitions.filter((definition) => definition.clean).map((definition) => definition.key));
    const keepsDefinitions = original.definitions.every((definition) => !definition.clean || clean.has(definition.key)) &&
      [...recovered.typedefDeclarators].every((alias) => original.typedefDeclarators.has(alias));
    // References may acquire a recovered function owner, but a call in a
    // skipped initializer cannot count as retained. A directive's replacement
    // list may have been parsed as code in the damaged tree.
    let scopeChecks = 0;
    let keepsReferences = true;
    let referenceCount = 0;
    for (const [key, { start, owner, damagedCall }] of original.references) {
      if ((referenceCount++ & 255) === 0 && Date.now() >= deadline) {
        keepsReferences = false;
        break;
      }
      const next = recovered.references.get(key);
      if (next?.owner === owner) continue;
      if (owner >= 0 || ++scopeChecks > MAX_SCOPE_CHECKS) {
        keepsReferences = false;
        break;
      }
      // A damaged callee alone is insufficient: conversion operators can
      // have one too. Require positive evidence at the original site.
      if (!next && damagedCall && (recovered.nonCallStarts.has(start) || recovered.headers.has(key))) continue;
      if (scopes.directives.some(([from, to]) => from <= start && start < to)) continue;
      if (scopes.atNamespaceScope(start) || (!next && !recovered.headers.has(key))) {
        keepsReferences = false;
        break;
      }
    }
    if (keepsDefinitions && keepsReferences && recovered.definitions.some((definition) =>
      definition.clean && definition.atDeclarationLevel && definition.start > classClose && !known.has(definition.key) &&
      ++scopeChecks <= MAX_SCOPE_CHECKS && scopes.namespaceScopeAt(definition.start) === namespaceOpen
    )) {
      // The original walker emits direct identifiers even in declarations
      // with errors. Confirm each name in the retry using its original span.
      // A missing identifier in a damaged declaration is safe only when
      // a clean retry confirms the exact name of a non-variable construct.
      const preservedVariables = new Set<number>();
      let keepsVariables = true;
      let visits = 0;
      for (const [start, originalVariable] of original.variables) {
        if ((visits++ & 255) === 0 && Date.now() >= deadline) {
          keepsVariables = false;
          break;
        }
        const variable = recovered.variables.get(start);
        if (variable?.end !== originalVariable.end) {
          if (originalVariable.clean || recovered.otherNames.get(start) !== originalVariable.end) {
            keepsVariables = false;
            break;
          }
          continue;
        }
        // Splitting off a preceding typedef moves the declaration start,
        // but a clean retry still confirms the exact identifier.
        if (variable.declarationStart !== originalVariable.declarationStart && !variable.clean) {
          keepsVariables = false;
          break;
        }
        if (variable.initialized) {
          if (++scopeChecks > MAX_SCOPE_CHECKS || !scopes.atNamespaceScope(start)) {
            keepsVariables = false;
            break;
          }
          preservedVariables.add(start);
        }
      }
      if (keepsVariables && Date.now() < deadline) return { tree: retry, preservedVariables };
    }
  }
  retry.delete();
  return null;
}
