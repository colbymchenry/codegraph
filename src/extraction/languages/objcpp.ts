/**
 * Objective-C++: the parts of a `.mm` file that are C++.
 *
 * A `.mm` file is read with the Objective-C grammar, which is C and
 * Objective-C and has no C++ in it. A C++ definition there is whatever error
 * recovery makes of it: `int Counter::increment() { … }` a function named
 * `increment` with no owner, a `namespace` or a `template` a function named
 * after its keyword, and a brace initializer in a body (`Block<int, 2> b{1,
 * 2};`) a block that takes the function's own `}`, so that every definition
 * after it is read as nested in that function (#3505).
 *
 * The C++ grammar reads those, and can't read an `@implementation`, a method
 * or a message send. So the file is split by its text into the declarations
 * and definitions written outside every `@interface` / `@implementation` /
 * `@protocol` block: a function, a class, a namespace, a variable, each up to
 * its `;` or to the `}` of its body. One written in C++ goes to the C++
 * grammar; everything else stays with the Objective-C grammar, as before.
 * Each grammar is given the file with the other's parts blanked
 * ({@link ObjcppParts.cpp}, {@link withoutObjcppItems}), so offsets, lines
 * and columns are the file's own, and neither can run one part's mistake
 * into the next.
 *
 * A C++ item is one that shows it: a `::`, a C++ keyword where the keyword
 * can stand (`[Foo new]`, `[self class]` and `x.class` are not), a brace
 * initializer, a lambda. A function of plain C and message sends shows none
 * and stays where it was. The `{` and the `}` of a namespace are items of
 * their own, and so is each declaration between them, all of them C++.
 *
 * In a C++ item, what only Objective-C has is rewritten for the C++ grammar,
 * in place and to the same length: a message send, a literal (`@[…]`,
 * `@{…}`) and `@selector(…)` become `(0 …)`, a block becomes a lambda, `@"…"`
 * loses its `@`, `@autoreleasepool {` its keyword. What the message sends
 * call is read by the Objective-C grammar from those expressions alone
 * ({@link ObjcppParts.sends}) and kept by where it is.
 *
 * The scan follows the braces as cpp-brace-scopes.ts does: comments, string
 * and character literals and preprocessor lines are skipped, and each branch
 * of an `#if` is read from the brackets open at the `#if`. Anything it can't
 * place stays with the Objective-C grammar: an item with an `#else` or an
 * `#endif` of a group it doesn't hold, one whose brackets don't pair, a file
 * where a block keyword turns up inside a body.
 */

import { isBlank, isDigit, isWordChar, isWordStart, lineCommentEnd, quotedEnd, skipBlank, wordEnd } from './cpp-brace-scopes';

export interface ObjcppItem {
  /** Where the item's text starts, its leading comments included, and where it ends. */
  start: number;
  end: number;
  /** Past the `}` of the function body the item ends with, or -1 when it ends another way. */
  bodyEnd: number;
  /**
   * The item names nothing of its own: the `{` or the `}` of a namespace, a
   * `using` declaration, a class's forward declaration. The C++ grammar is
   * not expected to find a symbol in it.
   */
  bare: boolean;
  /** A reference-returning prototype like `T& get();` looks like a call to the Objective-C grammar. */
  referencePrototype: boolean;
}

export interface ObjcppParts {
  /** For the C++ grammar: the C++ items, Objective-C expressions rewritten, and everything else blanked. */
  cpp: string;
  /**
   * The Objective-C expressions of the C++ items, each as written and ended
   * with a `;`, and everything else blanked: what the Objective-C grammar
   * reads their message sends from. Null when there are none.
   */
  sends: string | null;
  /** The C++ items, in order. */
  items: ObjcppItem[];
  /** The Objective-C expressions rewritten whole in `cpp`, outermost only, in order: `[start, end)`. */
  spans: Array<[number, number]>;
}

const NEWLINE = 10;
const QUOTE = 34;
const HASH = 35;
const AMP = 38;
const APOSTROPHE = 39;
const LPAREN = 40;
const RPAREN = 41;
const STAR = 42;
const COMMA = 44;
const MINUS = 45;
const DOT = 46;
const SLASH = 47;
const COLON = 58;
const SEMICOLON = 59;
const LT = 60;
const EQUALS = 61;
const GT = 62;
const AT = 64;
const LBRACKET = 91;
const RBRACKET = 93;
const CARET = 94;
const LBRACE = 123;
const RBRACE = 125;
const TILDE = 126;

/** What the last token at a bracket level was, when it ended a value. */
const enum Value {
  None,
  Word,
  Literal,
  Paren,
  Bracket,
  Brace,
}

/** What a `{` opened outside every other bracket holds. */
const enum Body {
  None,
  /** A function's body: the item ends at its `}`. */
  Function,
  /** A namespace's or a linkage block's: the item ends at its `}`. */
  Wrapper,
  /** A class's members, an initializer: the item runs on to its `;`. */
  Data,
}

interface Frame {
  ch: number;
  at: number;
  /** An Objective-C expression (`@[`, `@{`, `@selector(`) runs from here to this bracket's close; else -1. */
  spanStart: number;
  /** The last token at this level ended a value, and which kind. */
  last: Value;
  /** `[`: two values in a row, so a message send. */
  send: boolean;
  /** `[`: a parenthesis and then a word, a send only where no value comes before the `[` (`a[(int)i]`). */
  weakSend: boolean;
  /** `[`: a value came right before it. */
  subscript: boolean;
  /** `(`: of a `for`. */
  forParen: boolean;
  body: Body;
}

/** Words that are no value: no `[` after them is a subscript, no word after them a selector. */
const NOT_A_VALUE = new Set([
  'return', 'sizeof', 'alignof', 'case', 'else', 'do', 'typedef', 'static', 'const', 'unsigned', 'signed', 'struct',
  'union', 'enum', 'class', 'new', 'delete', 'throw', 'goto', 'in', 'typename', 'extern', 'inline', 'volatile',
  'register', 'co_return', 'co_await', 'co_yield',
]);

/** C++ keywords no Objective-C or C code spells as a name. */
const CPP_ONLY_WORDS = new Set([
  'nullptr', 'constexpr', 'consteval', 'constinit', 'noexcept', 'decltype', 'static_cast', 'dynamic_cast',
  'reinterpret_cast', 'const_cast', 'static_assert', 'alignas', 'thread_local', 'typename', 'co_await', 'co_return',
  'co_yield', 'this',
]);

/** Words before a `{` that open a statement's block, not a brace initializer. */
const BLOCK_WORDS = new Set(['else', 'do', 'try', '__try', '__finally', 'finally', 'autoreleasepool', 'const', 'noexcept', 'override', 'final', 'mutable']);

/** Ownership and nullability qualifiers the C++ grammar has no place for; blanked in a C++ item. */
const OBJC_QUALIFIERS = new Set([
  '__bridge', '__bridge_transfer', '__bridge_retained', '__weak', '__strong', '__block', '__unsafe_unretained',
  '__autoreleasing', '__kindof', '_Nullable', '_Nonnull', '_Null_unspecified', '__nullable', '__nonnull',
  '__null_unspecified',
]);

const AT_BLOCKS = new Set(['interface', 'implementation', 'protocol']);
/** `@word(…)` expressions, rewritten whole. */
const AT_CALLS = new Set(['selector', 'encode', 'protocol', 'available']);
const TYPEOF = new Set(['typeof', '__typeof', '__typeof__']);
const CONDITIONAL_OPEN = new Set(['if', 'ifdef', 'ifndef']);
const CONDITIONAL_NEXT = new Set(['else', 'elif', 'elifdef', 'elifndef']);
const RAW_STRING_PREFIX = /^(?:u8|[uUL])?R$/;
/** What follows `operator` in a declaration: its symbol, `()`, `[]`, a literal suffix or a type, then `(`. */
const OPERATOR_NAME = /^\s*(?:(?:[-+*/%^&|~!<>=,]|->)+|\(\s*\)|\[\s*\]|""\s*\w+|[\w:\s*&<>]+?)\s*\(/;

const spaces = (text: string): string => text.replace(/[^\n\r]/g, ' ');

/** `(0 … )` of the length of `text`, a bracketed expression, its line breaks kept. */
function placeholder(text: string): string {
  const inner = spaces(text.slice(1, -1));
  const at = inner.search(/ /);
  return at < 0 ? `(${inner})` : `(${inner.slice(0, at)}0${inner.slice(at + 1)})`;
}

/** The end of the preprocessor line that starts at `i`, through `\` continuations and comments. */
function directiveEnd(source: string, i: number): number {
  const n = source.length;
  let j = i + 1;
  while (j < n) {
    const d = source.charCodeAt(j);
    if (d === NEWLINE) {
      let k = j - 1;
      if (source.charCodeAt(k) === 13) k--;
      if (source.charCodeAt(k) !== 92) break;
      j++;
    } else if (d === SLASH && source.charCodeAt(j + 1) === SLASH) {
      j = lineCommentEnd(source, j + 2);
    } else if (d === SLASH && source.charCodeAt(j + 1) === STAR) {
      const end = source.indexOf('*/', j + 2);
      j = end < 0 ? n : end + 2;
    } else if (d === QUOTE) {
      j = quotedEnd(source, j);
    } else {
      j++;
    }
  }
  return j;
}

/** The name of the directive whose `#` is at `i` (`if`, `import`, `endif`). */
function directiveName(source: string, i: number): string {
  let j = i + 1;
  while (j < source.length && isBlank(source.charCodeAt(j))) j++;
  const end = wordEnd(source, j);
  return end < 0 ? '' : source.slice(j, end);
}

/** Past the bracket group opening at `i`, strings and comments inside skipped; -1 when it doesn't close. */
function groupEnd(source: string, i: number, open: number, close: number): number {
  let depth = 0;
  for (let j = i; j < source.length; j++) {
    const c = source.charCodeAt(j);
    if (c === QUOTE || c === APOSTROPHE) j = quotedEnd(source, j) - 1;
    else if (c === SLASH && source.charCodeAt(j + 1) === SLASH) j = lineCommentEnd(source, j + 2) - 1;
    else if (c === SLASH && source.charCodeAt(j + 1) === STAR) {
      const end = source.indexOf('*/', j + 2);
      if (end < 0) return -1;
      j = end + 1;
    } else if (c === open) depth++;
    else if (c === close && --depth === 0) return j + 1;
    else if (c === SEMICOLON || c === LBRACE) return -1;
  }
  return -1;
}

function splitHint(source: string): 'general' | 'references' | 'none' {
  // An ampersand alone can indicate a reference prototype. It should not
  // change which grammar reads other items, even if a prototype is present.
  const cppFile = /::|[\w>]\{|\b(?:namespace|template|class|nullptr|constexpr|noexcept|decltype|operator|virtual|explicit|auto|using|new|delete|try|catch|throw|this|\w+_cast)\b/.test(source);
  if (cppFile) return 'general';
  return source.includes('&') ? 'references' : 'none';
}

/**
 * Split an Objective-C++ file into what the Objective-C grammar reads and what
 * the C++ grammar reads. Null when no part of it is C++, or when the file's
 * blocks can't be told apart by its text. An item that starts at an offset in
 * `exclude` stays with the Objective-C grammar whatever it holds.
 */
export function splitObjcpp(source: string, exclude?: ReadonlySet<number>): ObjcppParts | null {
  const hint = splitHint(source);
  if (hint === 'none') return null;
  const cppFile = hint === 'general';
  const n = source.length;
  const items: ObjcppItem[] = [];
  let edits: Array<[number, string]> = [];
  let spans: Array<[number, number]> = [];
  // Each open `#if` group: the brackets open at the `#if`, those open after
  // its first branch, and the item that holds the `#if` (-1: none does).
  const groups: Array<{ atIf: Frame[]; afterFirst: Frame[] | null; item: number }> = [];
  // The namespaces and linkage blocks open around the next item: whether each
  // one's own braces went to the C++ grammar. What a namespace holds is C++.
  const wrappers: boolean[] = [];
  let itemCount = 0;
  // The C++ items that can name something.
  let named = 0;
  let failed = false;

  const frame = (ch: number, at: number): Frame => ({
    ch, at, spanStart: -1, last: Value.None, send: false, weakSend: false, subscript: false, forParen: false, body: Body.None,
  });

  /** The Objective-C block from the `@` at `at` through its `@end`; `#if` groups inside are counted. */
  const atBlockEnd = (at: number): number => {
    let lineStart = false;
    for (let j = at + 1; j < n; ) {
      const c = source.charCodeAt(j);
      if (c === NEWLINE) {
        lineStart = true;
        j++;
      } else if (isBlank(c)) j++;
      else if (c === SLASH && source.charCodeAt(j + 1) === SLASH) j = lineCommentEnd(source, j + 2);
      else if (c === SLASH && source.charCodeAt(j + 1) === STAR) {
        const end = source.indexOf('*/', j + 2);
        j = end < 0 ? n : end + 2;
      } else if (c === HASH && lineStart) {
        const name = directiveName(source, j);
        if (CONDITIONAL_OPEN.has(name)) groups.push({ atIf: [], afterFirst: null, item: -2 });
        else if (name === 'endif') groups.pop();
        j = directiveEnd(source, j);
      } else {
        lineStart = false;
        if (c === QUOTE || c === APOSTROPHE) j = quotedEnd(source, j);
        else if (c === AT && source.startsWith('end', j + 1) && !isWordChar(source.charCodeAt(j + 4))) return j + 4;
        else j++;
      }
    }
    return n;
  };

  /**
   * Read one item from `start`, its first comment or token; `lineStart` says
   * nothing but blanks comes before it on its line. Returns its end. A C++ one
   * is added to `items`, with its edits and spans.
   */
  const scanItem = (start: number, lineStart: boolean): number => {
    const index = itemCount++;
    const editsAt = edits.length;
    const spansAt = spans.length;
    let stack: Frame[] = [];
    const root = frame(0, start);
    let tokens = 0;
    let onlyWords = true;
    let cpp = wrappers.includes(true);
    let eligible = !exclude?.has(start);
    let sawParen = false;
    let referenceHead = false;
    let sawDeclaratorComma = false;
    let pendingAngleComma = false;
    let angleDepth = 0;
    let sawTypedef = false;
    let sawAssign = false;
    let aggregate = false;
    let parenAfterAggregate = false;
    let namespaceHead = false;
    let usingHead = false;
    let bare = false;
    let wordsAfterAggregate = -1;
    let sawBrace = false;
    let afterOperator = false;
    let pendingFor = false;
    let bodyEnd = -1;
    // The last two tokens: 0 none, 1 word, 2 literal, 3 anything else.
    let prevKind = 0;
    let prevStart = 0;
    let prevEnd = 0;
    let prev2Kind = 0;
    let prev2Start = 0;
    let prev2End = 0;
    let lastEnd = start;

    const top = (): Frame => (stack.length > 0 ? stack[stack.length - 1]! : root);
    const token = (kind: number, s: number, e: number): void => {
      prev2Kind = prevKind;
      prev2Start = prevStart;
      prev2End = prevEnd;
      prevKind = kind;
      prevStart = s;
      prevEnd = e;
      tokens++;
      if (kind !== 1) onlyWords = false;
      lastEnd = e;
    };
    const value = (kind: Value): void => {
      const f = top();
      if (kind === Value.Word && f.ch === LBRACKET && f.last !== Value.None) {
        if (f.last === Value.Paren) f.weakSend = true;
        else f.send = true;
      }
      f.last = kind;
    };
    const prevWord = (): string => (prevKind === 1 ? source.slice(prevStart, prevEnd) : '');
    const prevChar = (): number => (prevKind === 0 ? 0 : source.charCodeAt(prevEnd - 1));
    const finish = (end: number): number => {
      if (stack.length > 0) eligible = false;
      for (const group of groups) if (group.item === index) eligible = false;
      // `typedef T &Fn();` declares a type. Only independent C++ markers should route it to C++.
      const referencePrototype = referenceHead && !sawTypedef && !sawBrace && !sawAssign && prevChar() === SEMICOLON;
      if (((cppFile && cpp) || referencePrototype) && eligible && tokens > 0) {
        // `using namespace std;`, `using std::string;`, `class Foo;`.
        if (!sawBrace && !sawParen && !sawAssign && (usingHead || wordsAfterAggregate === 1)) bare = true;
        items.push({ start, end, bodyEnd, bare, referencePrototype });
        if (!bare) named++;
      } else {
        edits.length = editsAt;
        spans.length = spansAt;
      }
      return end;
    };

    let j = start;
    while (j < n) {
      const c = source.charCodeAt(j);
      if (c === NEWLINE) {
        lineStart = true;
        j++;
        continue;
      }
      if (isBlank(c)) {
        j++;
        continue;
      }
      if (c === SLASH && source.charCodeAt(j + 1) === SLASH) {
        j = lineCommentEnd(source, j + 2);
        continue;
      }
      if (c === SLASH && source.charCodeAt(j + 1) === STAR) {
        const end = source.indexOf('*/', j + 2);
        j = end < 0 ? n : end + 2;
        continue;
      }
      if (c === HASH && lineStart) {
        // A macro alone on its lines (`NS_ASSUME_NONNULL_BEGIN`) is an item of
        // its own: the directive under it is not part of a declaration.
        if (tokens > 0 && stack.length === 0 && onlyWords) return finish(lastEnd);
        const name = directiveName(source, j);
        const end = directiveEnd(source, j);
        const inItem = tokens > 0;
        if (CONDITIONAL_OPEN.has(name)) {
          groups.push({ atIf: stack.slice(), afterFirst: null, item: inItem ? index : -1 });
        } else if (CONDITIONAL_NEXT.has(name) && groups.length > 0) {
          const group = groups[groups.length - 1]!;
          if (inItem && group.item !== index) eligible = false;
          if (group.item !== -2) {
            if (group.afterFirst === null) group.afterFirst = stack;
            stack = group.atIf.slice();
          }
        } else if (name === 'endif' && groups.length > 0) {
          const group = groups.pop()!;
          if (inItem && group.item !== index) eligible = false;
          if (group.item !== -2 && group.afterFirst !== null) stack = group.afterFirst;
        } else if (CONDITIONAL_NEXT.has(name) || name === 'endif') {
          eligible = false;
        } else if (name === 'import' && inItem) {
          // `#import "x.h"` is an include the C++ grammar doesn't know by that name.
          const at = source.indexOf('import', j);
          if (isBlank(source.charCodeAt(at + 6))) edits.push([at, 'include']);
        }
        if (!inItem) {
          cpp = false;
          return finish(end);
        }
        j = end;
        continue;
      }
      lineStart = false;

      if (c === QUOTE) {
        // A raw string (`R"x(…)x"`) holds any bracket; its prefix ends at the quote.
        if (prevKind === 1 && prevEnd === j && j - prevStart <= 3 && RAW_STRING_PREFIX.test(source.slice(prevStart, j))) {
          const paren = source.indexOf('(', j + 1);
          const delimiter = paren < 0 ? '' : source.slice(j + 1, paren);
          const end = paren < 0 || delimiter.length > 16 ? -1 : source.indexOf(`)${delimiter}"`, paren + 1);
          if (end >= 0) {
            cpp = true;
            token(2, j, end + delimiter.length + 2);
            j = end + delimiter.length + 2;
            continue;
          }
        }
        const end = quotedEnd(source, j);
        value(Value.Literal);
        token(2, j, end);
        j = end;
        continue;
      }
      if (c === APOSTROPHE) {
        const end = quotedEnd(source, j);
        value(Value.Literal);
        token(2, j, end);
        j = end;
        continue;
      }
      if (isDigit(c) || (c === DOT && isDigit(source.charCodeAt(j + 1)))) {
        let end = j + 1;
        while (end < n) {
          const d = source.charCodeAt(end);
          if (isWordChar(d) || d === DOT) end++;
          else if (d === APOSTROPHE && isWordChar(source.charCodeAt(end + 1))) end += 2;
          else if ((d === 43 || d === MINUS) && /[eEpP]/.test(source[end - 1]!)) end++;
          else break;
        }
        value(Value.Literal);
        token(2, j, end);
        j = end;
        continue;
      }

      if (isWordStart(c)) {
        const end = wordEnd(source, j);
        const word = source.slice(j, end);
        const after = skipBlank(source, end);
        const next = source.charCodeAt(after);
        const f = top();
        // `[x class]`, `[db delete:row]`: a selector, whatever it spells.
        const selector = f.ch === LBRACKET && f.last !== Value.None && (next === RBRACKET || (next === COLON && source.charCodeAt(after + 1) !== COLON));
        const before = prevChar();
        const member = prevKind === 3 && (before === DOT || (before === GT && source.charCodeAt(prevEnd - 2) === MINUS));
        const atWord = prevKind === 3 && before === AT && prevEnd === j;

        if (OBJC_QUALIFIERS.has(word)) {
          edits.push([j, ' '.repeat(end - j)]);
          j = end;
          continue;
        }
        if (TYPEOF.has(word) && next === LPAREN && !member) {
          // `typeof(self) weakSelf = self;`: `auto` is the C++ for it.
          const close = groupEnd(source, after, LPAREN, RPAREN);
          if (close > 0) {
            edits.push([j, 'auto' + spaces(source.slice(j + 4, close))]);
            value(Value.Word);
            token(1, j, close);
            j = close;
            continue;
          }
        }
        if (word === 'in' && f.forParen && f.last !== Value.None) {
          // `for (id x in list)` is C++'s `for (id x : list)`.
          edits.push([j, ': ']);
          f.last = Value.None;
          token(3, j, end);
          j = end;
          continue;
        }

        if (!selector && !member && !atWord) {
          const nextIsWord = isWordStart(next);
          if (CPP_ONLY_WORDS.has(word)) cpp = true;
          else if (word === 'namespace') {
            if (nextIsWord || next === LBRACE) cpp = true;
            if (stack.length === 0 && !usingHead) namespaceHead = true;
          } else if (word === 'template') {
            if (next === LT) {
              cpp = true;
              // Its parameters may hold a `=` or a `(` that is no part of the declaration's shape.
              let depth = 0;
              let k = after;
              for (; k < n; k++) {
                const d = source.charCodeAt(k);
                if (d === LT) depth++;
                else if (d === GT && --depth === 0) break;
                else if (d === QUOTE || d === APOSTROPHE) k = quotedEnd(source, k) - 1;
                else if (d === SEMICOLON || d === LBRACE) break;
              }
              if (k < n && source.charCodeAt(k) === GT) {
                token(1, j, end);
                token(3, k, k + 1);
                j = k + 1;
                continue;
              }
            }
          } else if (word === 'class') {
            if (nextIsWord) cpp = true;
          } else if (word === 'using') {
            if (nextIsWord) cpp = true;
            if (stack.length === 0) usingHead = true;
          } else if (word === 'typedef') {
            if (stack.length === 0) sawTypedef = true;
          } else if (word === 'new') {
            if (nextIsWord || next === LPAREN) cpp = true;
          } else if (word === 'delete') {
            if (nextIsWord || next === LBRACKET) cpp = true;
          } else if (word === 'auto') {
            if (nextIsWord || next === AMP || next === STAR || next === LBRACKET) cpp = true;
          } else if (word === 'try') {
            if (next === LBRACE) cpp = true;
          } else if (word === 'catch') {
            if (next === LPAREN) cpp = true;
          } else if (word === 'throw' || word === 'mutable') {
            if (word === 'throw' || nextIsWord || next === LBRACE) cpp = true;
          } else if (word === 'explicit' || word === 'friend' || word === 'virtual') {
            if (nextIsWord || next === TILDE) cpp = true;
          } else if (word === 'public' || word === 'private' || word === 'protected') {
            if (next === COLON || nextIsWord) cpp = true;
          } else if (word === 'override') {
            if (before === RPAREN) cpp = true;
          } else if (word === 'operator') {
            if (OPERATOR_NAME.test(source.slice(end, end + 64))) {
              cpp = true;
              afterOperator = true;
            }
          }
        }
        if (stack.length === 0 && wordsAfterAggregate >= 0) wordsAfterAggregate++;
        if (stack.length === 0 && (word === 'struct' || word === 'union' || word === 'enum' || word === 'class')) {
          aggregate = true;
          parenAfterAggregate = false;
          wordsAfterAggregate = 0;
        }
        if (word === 'for' && next === LPAREN) pendingFor = true;
        if (NOT_A_VALUE.has(word) && !selector && !member) f.last = Value.None;
        else value(Value.Word);
        token(1, j, end);
        j = end;
        continue;
      }

      if (c === AT) {
        const next = source.charCodeAt(j + 1);
        if (isWordStart(next)) {
          const end = wordEnd(source, j + 1);
          const word = source.slice(j + 1, end);
          const after = skipBlank(source, end);
          if (word === 'end' || (AT_BLOCKS.has(word) && !(word === 'protocol' && source.charCodeAt(after) === LPAREN))) {
            let block = word !== 'end';
            if (word === 'protocol') {
              // `@protocol A, B;` declares names; a definition runs to its `@end`.
              let k = after;
              for (let e = wordEnd(source, k); e >= 0; e = wordEnd(source, k)) {
                k = skipBlank(source, e);
                if (source.charCodeAt(k) !== COMMA) break;
                k = skipBlank(source, k + 1);
              }
              block = source.charCodeAt(k) !== SEMICOLON;
            }
            if (block) {
              // A block keyword inside a body: the braces before it were misread.
              if (stack.length > 0) {
                failed = true;
                return n;
              }
              cpp = false;
              eligible = false;
              return finish(atBlockEnd(j));
            }
            eligible = false;
          }
          if (tokens === 0) eligible = false; // `@class Foo;`, `@import UIKit;`
          if (AT_CALLS.has(word) && source.charCodeAt(after) === LPAREN) {
            // `@selector(a:b:)`: an expression of its own, rewritten whole.
            const open = frame(LPAREN, after);
            open.spanStart = j;
            stack.push(open);
            token(3, j, after + 1);
            j = after + 1;
            continue;
          }
          if (word === 'autoreleasepool' || word === 'finally') {
            edits.push([j, ' '.repeat(end - j)]);
            top().last = Value.None;
            token(3, j, j + 1);
            token(1, j + 1, end);
            j = end;
            continue;
          }
          if (word === 'synchronized') {
            edits.push([j, 'if' + ' '.repeat(end - j - 2)]);
            top().last = Value.None;
            token(3, j, j + 1);
            token(1, j + 1, end);
            j = end;
            continue;
          }
          // `@try`, `@catch`, `@throw`, `@YES`, and a macro written with an `@` (`@weakify(self)`).
          edits.push([j, ' ']);
          top().last = Value.None;
          token(3, j, j + 1);
          j++;
          continue;
        }
        if (next === LBRACKET || next === LBRACE) {
          // An array or a dictionary literal.
          const open = frame(next, j + 1);
          open.spanStart = j;
          stack.push(open);
          token(3, j, j + 2);
          j += 2;
          continue;
        }
        // `@"…"`, `@(…)`, `@42`, `@'c'`.
        edits.push([j, ' ']);
        token(3, j, j + 1);
        j++;
        continue;
      }

      // Punctuation.
      if (c === LPAREN || c === LBRACKET || c === LBRACE) {
        const parent = top();
        const open = frame(c, j);
        if (c === LPAREN) {
          open.forParen = pendingFor;
          pendingFor = false;
          if (stack.length === 0) {
            // The first top-level `(` follows `& name` or `&& name`. Ignore operators inside arguments and bodies.
            if (!sawParen && tokens >= 3 && prevKind === 1 && prev2Kind === 3 && source.charCodeAt(prev2Start) === AMP) {
              referenceHead = !sawDeclaratorComma && !pendingAngleComma;
            }
            sawParen = true;
            if (aggregate) parenAfterAggregate = true;
          } else {
            // A nested call can initialize a reference directly, as in `T& value(make(1));`.
            referenceHead = false;
          }
          afterOperator = false;
        } else if (c === LBRACKET) {
          open.subscript = parent.last !== Value.None;
        } else {
          sawBrace = true;
          const before = prevChar();
          const word = prevWord();
          if (word !== '') {
            // `Pair p{1, 2}`, `return {1, 2}`, `Block<int> b{}`: a name and a brace with nothing between them.
            const beforeWord = prev2Kind === 0 ? 0 : source.charCodeAt(prev2End - 1);
            const head = prev2Kind === 1 ? source.slice(prev2Start, prev2End) : '';
            const macro = /^[A-Z][A-Z0-9_]+$/.test(word);
            const typed = head === 'struct' || head === 'union' || head === 'enum' || head === 'class' || head === 'namespace';
            if (word === 'return' || (!BLOCK_WORDS.has(word) && !NOT_A_VALUE.has(word) && !macro && !typed && beforeWord !== CARET && beforeWord !== AT && beforeWord !== COLON && (stack.length > 0 || !aggregate))) {
              cpp = true;
            }
          } else if (before === GT && source.charCodeAt(prevEnd - 2) !== MINUS && source.charCodeAt(prevEnd - 2) !== EQUALS) {
            cpp = true; // `std::vector<int>{1, 2}`
          }
          if (stack.length === 0) {
            if (namespaceHead || (prevKind === 2 && prev2Kind === 1 && source.slice(prev2Start, prev2End) === 'extern')) open.body = Body.Wrapper;
            else if (sawAssign) open.body = Body.Data;
            else if (aggregate && !parenAfterAggregate) open.body = Body.Data;
            else if (sawParen) open.body = Body.Function;
            else open.body = Body.Data;
          }
        }
        if (open.body === Body.Wrapper) {
          // What it holds are items of their own, and so is its `}`.
          token(3, j, j + 1);
          bare = true;
          const end = finish(j + 1);
          wrappers.push(items.length > 0 && items[items.length - 1]!.end === end);
          return end;
        }
        stack.push(open);
        token(3, j, j + 1);
        j++;
        continue;
      }
      if (c === RPAREN || c === RBRACKET || c === RBRACE) {
        const want = c === RPAREN ? LPAREN : c === RBRACKET ? LBRACKET : LBRACE;
        const open = stack.length > 0 ? stack[stack.length - 1]! : null;
        if (!open || open.ch !== want) {
          if (c === RBRACE && stack.length === 0 && tokens === 0 && wrappers.length > 0) {
            // The `}` of a namespace or a linkage block goes where its `{` went.
            cpp = wrappers.pop()!;
            bare = true;
            token(3, j, j + 1);
            return finish(j + 1);
          }
          // Brackets that don't pair: nothing here can be placed.
          eligible = false;
          token(3, j, j + 1);
          j++;
          if (stack.length === 0 && tokens === 1) return finish(j);
          continue;
        }
        stack.pop();
        const after = skipBlank(source, j + 1);
        const next = source.charCodeAt(after);
        // Check this argument list's close, not a later one in `T<Mask & bits()> make();`.
        if (referenceHead && c === RPAREN && stack.length === 0 && next !== SEMICOLON) {
          const tail = source.startsWith('noexcept', after) ? source.charCodeAt(skipBlank(source, after + 8)) : 0;
          referenceHead = tail === SEMICOLON || tail === LPAREN;
        }
        if (open.spanStart >= 0) {
          spans.push([open.spanStart, j + 1]);
        } else if (c === RBRACKET) {
          if (open.send || (open.weakSend && !open.subscript)) spans.push([open.at, j + 1]);
          // `[&](int x) { … }`, `[] { … }`: a lambda where an expression starts.
          else if (!open.subscript && !open.weakSend && (next === LPAREN || next === LBRACE) && source.charCodeAt(open.at + 1) !== LBRACKET) cpp = true;
        }
        const parent = top();
        // A value closed: `[(Foo *)x bar]` keeps `x` a word after a parenthesis.
        parent.last = c === RPAREN ? Value.Paren : c === RBRACKET ? Value.Bracket : Value.Brace;
        token(3, j, j + 1);
        j++;
        if (c === RBRACE && stack.length === 0 && open.body === Body.Function) {
          if (next === SEMICOLON) return finish(after + 1);
          // A constructor's initializers (`: a_{1}, b_(2) {`) and a function `try` block's handlers.
          if (next === COMMA || next === LBRACE) continue;
          if (source.startsWith('catch', after) && !isWordChar(source.charCodeAt(after + 5))) continue;
          bodyEnd = j;
          return finish(j);
        }
        continue;
      }
      if (c === SEMICOLON) {
        token(3, j, j + 1);
        j++;
        if (stack.length === 0) return finish(j);
        top().last = Value.None;
        continue;
      }
      if (c === COLON && source.charCodeAt(j + 1) === COLON) {
        cpp = true;
        top().last = Value.None;
        token(3, j, j + 2);
        j += 2;
        continue;
      }
      if (c === CARET && source.charCodeAt(j + 1) !== EQUALS && top().last === Value.None) {
        // A block where an expression starts, or a block pointer's declarator.
        const after = skipBlank(source, j + 1);
        const next = source.charCodeAt(after);
        const blankBefore = j > start && (source.charCodeAt(j - 1) === 32 || source.charCodeAt(j - 1) === 9);
        if (next === RPAREN) {
          edits.push([j, '*']); // `void (^)(void)`
        } else if (next === LBRACE || next === LPAREN) {
          if (blankBefore) edits.push([j - 1, '[]']);
          else if (next === LBRACE && after === j + 1 && (source.charCodeAt(after + 1) === 32 || source.charCodeAt(after + 1) === 9)) edits.push([j, '[]{']);
        } else if (isWordStart(next)) {
          // `(^name)(int)` is a declarator; `^BOOL(id x) { … }` a block with its return type.
          let k = after;
          for (;;) {
            const e = wordEnd(source, k);
            if (e >= 0) k = skipBlank(source, e);
            else if (source.charCodeAt(k) === STAR) k = skipBlank(source, k + 1);
            else break;
          }
          const stop = source.charCodeAt(k);
          if (stop !== LPAREN && stop !== LBRACE) edits.push([j, '*']);
          else if (after === j + 1) edits.push([j, '[]' + spaces(source.slice(j + 2, k))]);
        }
        token(3, j, j + 1);
        j++;
        continue;
      }
      if (c === EQUALS && source.charCodeAt(j + 1) === EQUALS) {
        top().last = Value.None;
        token(3, j, j + 2);
        j += 2;
        continue;
      }
      // A comma before the first argument list can separate declarators (`T a, &f();`)
      // or template arguments in the return type (`Pair<T, U> &f();`).
      // `<` and `<<` in expressions can inflate the depth. A template comma
      // still needs a later `>` before the first `(`, unlike `Slot<1 << 2> a, &f();`.
      if (!sawParen && stack.length === 0) {
        if (c === LT) angleDepth++;
        else if (c === GT && angleDepth > 0) {
          angleDepth--;
          pendingAngleComma = false;
        } else if (c === COMMA) {
          if (angleDepth === 0) sawDeclaratorComma = true;
          else pendingAngleComma = true;
        }
      }
      if (c === EQUALS && stack.length === 0 && !afterOperator) {
        const before = source.charCodeAt(j - 1);
        // `<=`, `>=`, `!=` and the compound assignments are no initializer's `=`.
        if (before !== LT && before !== GT && before !== 33) sawAssign = true;
      }
      top().last = Value.None;
      token(3, j, j + 1);
      j++;
    }
    eligible = eligible && stack.length === 0;
    return finish(n);
  };

  let i = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (let first = true; ; first = false) {
    // A comment that ends the line of the item before it is that item's, not
    // the next one's to carry.
    let sameLine = !first;
    for (;;) {
      const c = source.charCodeAt(i);
      if (c === NEWLINE) sameLine = false;
      else if (sameLine && c === SLASH && source.charCodeAt(i + 1) === SLASH) {
        i = lineCommentEnd(source, i + 2);
        continue;
      } else if (!isBlank(c)) break;
      i++;
    }
    if (i >= n) break;
    const end = scanItem(i, !sameLine);
    if (failed) return null;
    i = end > i ? end : i + 1;
  }
  if (named === 0) return null;

  // Only the outermost of nested expressions is rewritten; they nest or lie apart.
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const outer: Array<[number, number]> = [];
  for (const span of spans) {
    if (outer.length === 0 || span[0] >= outer[outer.length - 1]![1]) outer.push(span);
  }
  spans = outer;
  edits.sort((a, b) => a[0] - b[0]);

  const cpp: string[] = [];
  const sends: string[] = [];
  let at = 0;
  let edit = 0;
  let span = 0;
  for (const item of items) {
    cpp.push(spaces(source.slice(at, item.start)));
    // The item's text for the C++ grammar: spans whole, edits in place.
    let from = item.start;
    while (edit < edits.length && edits[edit]![0] < item.start) edit++;
    while (span < spans.length && spans[span]![0] < item.start) span++;
    for (;;) {
      const nextEdit = edit < edits.length && edits[edit]![0] < item.end ? edits[edit]! : null;
      const nextSpan = span < spans.length && spans[span]![0] < item.end ? spans[span]! : null;
      if (nextSpan && (!nextEdit || nextSpan[0] <= nextEdit[0])) {
        if (nextSpan[0] >= from) {
          cpp.push(source.slice(from, nextSpan[0]), placeholder(source.slice(nextSpan[0], nextSpan[1])));
          from = nextSpan[1];
        }
        span++;
      } else if (nextEdit) {
        if (nextEdit[0] >= from) {
          cpp.push(source.slice(from, nextEdit[0]), nextEdit[1]);
          from = nextEdit[0] + nextEdit[1].length;
        }
        edit++;
      } else break;
    }
    cpp.push(source.slice(from, item.end));
    at = item.end;
  }
  cpp.push(spaces(source.slice(at)));
  // Each expression is a statement of its own for the Objective-C grammar: a
  // `;` goes in the first blanked place after it.
  at = 0;
  for (let k = 0; k < spans.length; k++) {
    const [from, to] = spans[k]!;
    sends.push(spaces(source.slice(at, from)), source.slice(from, to));
    at = to;
    const limit = k + 1 < spans.length ? spans[k + 1]![0] : n;
    let semi = to;
    while (semi < limit && (source.charCodeAt(semi) === NEWLINE || source.charCodeAt(semi) === 13)) semi++;
    if (semi < limit) {
      sends.push(source.slice(to, semi), ';');
      at = semi + 1;
    }
  }
  sends.push(spaces(source.slice(at)));
  return { cpp: cpp.join(''), sends: spans.length > 0 ? sends.join('') : null, items, spans };
}

/**
 * The file for the Objective-C grammar: `source` with `items`, in order,
 * blanked. Each leaves a `;` where it started, an empty declaration. Without
 * one, what the parser was still trying to finish before the item (an
 * `RCT_EXPORT_METHOD(…) {}` and its `@end`, say) ran on over the gap and took
 * the `@interface` after it; the item's own text used to stop it there.
 */
export function withoutObjcppItems(source: string, items: readonly ObjcppItem[]): string {
  const out: string[] = [];
  let at = 0;
  for (const item of items) {
    out.push(source.slice(at, item.start), ';', spaces(source.slice(item.start + 1, item.end)));
    at = item.end;
  }
  out.push(source.slice(at));
  return out.join('');
}
