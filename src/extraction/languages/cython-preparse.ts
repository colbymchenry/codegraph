/**
 * Offset-preserving source fixes the Python grammar needs before it parses a
 * Cython file (`.pyx`, `.pxd`, `.pxi`): the Python extractor's `preParse`,
 * keyed on those extensions (python.ts). Cython is a superset of Python, so
 * the grammar reads the Python half as it is, and each Cython-only construct
 * is rewritten into the Python statement closest to it, at its own place.
 * Every rewrite keeps the text's length in UTF-16 units and every line feed
 * and carriage return, and writes a statement's first word at the column the
 * statement starts at, so the indentation the grammar reads blocks by is the
 * file's own. Each rewritten text is plain Python with no syntax error, so
 * the native kernel and the TypeScript extractor read the same tree.
 *
 * - `cimport x` and `from x cimport a, b`: the word `cimport` becomes
 *   `import ` (both seven units), so the import node and its module name are
 *   the ones a Python import gets. `include "x.pxi"` becomes `pass`.
 * - `cdef class Name(Base):` becomes `class Name(Base):` (with `class` at the
 *   statement's column and the rest blanked); a `[object …, type …]` clause
 *   is blanked. In a `.pxd`, the class is declared again by the `.pyx` that
 *   implements it, so the header becomes `if 1:` (on its first line, however
 *   many it spans) and the class is the `.pyx`'s alone, its methods too: one
 *   with a body (`cdef inline int get(self): ...`) becomes `pass`, its body
 *   blanked.
 * - A `cdef` or `cpdef` function with a body becomes a `def`: the keyword,
 *   its modifiers and the C return type become `def` and spaces, and the
 *   clause between `)` and `:` (`noexcept`, `nogil`, `except -1`, `except?
 *   -1`, `except *`, `with gil`) is blanked. One with no body (a prototype,
 *   as a `.pxd` holds) becomes `pass`: the `.pyx` holds its definition.
 * - The parameters of any function header (`def` too): a C type before a
 *   parameter's name is blanked (`int64_t x`, `npy_datetimestruct* dts`,
 *   `const int64_t[:, ::1] values`, `ndarray[int64_t, ndim=1] arr`), as are
 *   `not None` and `or None` after it. `*args`, `**kwargs`, a bare `*` or
 *   `/`, and a Python annotation (`x: int`) are kept.
 * - A C declaration, after `cdef` (with `public` or `readonly`) or inside a
 *   `cdef:` block or a struct body: the declared name is written at the
 *   statement's column over the type, and each further declarator follows a
 *   `;` (`cdef Py_ssize_t i, n = len(values)` reads `i; n = len(values)`). An
 *   initializer is kept, so a call in it is still a call. `cdef:` itself
 *   becomes `if 1:`, so the block keeps its indentation.
 * - `cdef struct Name:`, `ctypedef struct Name:`, `cpdef enum Name:` (and
 *   union, packed) become `class Name:`; a struct's fields are declarations as
 *   above, an enum's members are Python but for the commas between them
 *   (`A = 1, B = 2`), which become `;`. An anonymous `cdef enum:`
 *   becomes `if 1:`, its members the file's. A forward declaration (`cdef
 *   struct Name`) becomes `pass`. The extractor reads the kind back from the
 *   text as written at the statement's offset (`cythonDeclarationAt`): a
 *   struct, union or enum node, and an enum's members.
 * - `ctypedef <type> name` (`ctypedef struct tm tm_t` too) and `ctypedef fused name:` become `name = ...` (a
 *   function-pointer typedef names the alias inside its parentheses, a C name
 *   string or an array's dimensions may follow the name); a fused type's list
 *   of types is blanked. The extractor makes each a type alias whose
 *   signature is its declaration as written (to the end of its line, or of
 *   the line that closes a bracket it opens).
 * - `cdef extern from "header.h":` (with `nogil`, `namespace "n"`, or `from
 *   *`) becomes `if 1:`, and its block is read as C declarations: a struct,
 *   union, enum or `ctypedef` as outside it; a function prototype becomes
 *   `name = ...`, which the extractor makes a function signed with its
 *   declaration as written, so a call to it reaches the declaration the
 *   caller cimports; a variable is a declaration without a value (no node,
 *   as anywhere); a C++ class is blanked; a string (the verbatim C of `from
 *   *`) is kept. A rewrite never writes over a line break: where `name =
 *   ...` does not fit before the line ends, `name=...` does, else `pass`.
 * - Casts (`<int64_t>x`, `<int64_t*>ptr`, `<object>`, `<_Timestamp?>`) and
 *   address-of (`&dts`) are blanked where an operand starts, which is where
 *   neither can be Python (`a < b > c` stays a comparison). A pointer's `*`
 *   (`int*)`) and a C type's words in `sizeof(...)` are blanked; a Python
 *   keyword is never a C type's (`lambda *, k: k`, `sizeof(x for x in xs)`).
 *
 * A blank keeps a backslash that ends a line, so a header a backslash joins
 * across lines is still one, and a leading byte order mark is no token's.
 * - `DEF NAME = value` becomes `NAME = value`; `IF` / `ELIF` / `ELSE` become
 *   `if` / `elif` / `else`; `for i from 0 <= i < n:` becomes `while 0 <= i <
 *   n:` (a `by` step blanked); a `c` before a character literal is blanked.
 *
 * Nothing inside a string or a comment is read as code: the scan reads the
 * file as Python's tokenizer does (strings with prefixes, triple-quoted
 * strings across lines, brackets and backslashes joining lines into one
 * logical line). One forward pass: every logical line is read once, and each
 * rewrite reads only its own statement's tokens.
 *
 * Tempita templates (`.pyx.in`, `.pxi.in`) are not Cython until a build
 * renders them, and are not read as Cython.
 */

/** Whether a file is a Cython source, by its extension (the hook's gate). */
export const CYTHON_FILE = /\.(?:pyx|pxd|pxi)$/i;

/**
 * How the lines of a block are read, while their first token is deeper than
 * the block's header: 'blank' (a fused type's list, a C++ class in an extern
 * block, a `.pxd` class's method's body), 'declare' (a `cdef:` block, a
 * struct's fields), 'extern' (a `cdef extern from` block's declarations),
 * 'enum' (an enum's members, whose commas become `;`), 'pxdclass' (a `.pxd`
 * class's body, whose methods with a body become `pass`).
 */
type BlockMode = 'blank' | 'declare' | 'extern' | 'enum' | 'pxdclass';

/** What a Cython declaration is, read from the text as written: see {@link cythonDeclarationAt}. */
export interface CythonDeclaration {
  kind: 'struct' | 'union' | 'enum' | 'type_alias' | 'function';
  /** A `ctypedef`'s or an extern prototype's declaration as written, without its comment. */
  signature?: string;
}

const DECLARATION_MODIFIERS = new Set(['public', 'api', 'packed', 'readonly']);
const CY_WORD = /[A-Za-z_][A-Za-z0-9_]*/y;
const CY_BLANKS = /[ \t\f]*/y;

/**
 * The C declaration that stands at `offset` of the text as written, where the
 * preParse wrote a `class` or an assignment the grammar reads (the rewrite
 * keeps every offset): a struct, union or enum (`cdef struct S:`, `cpdef
 * enum E:`, `ctypedef struct S:`, `packed struct S:` in a `cdef:` block), or
 * a `ctypedef` alias or fused type, whose signature is its line as written
 * (`ctypedef unsigned long long u64`). Anything else (a `cdef class`, a
 * Python class or assignment, a `DEF`) is undefined: it keeps the kind the
 * tree gives it. Mirrored in the kernel (python.rs `cython_declaration`).
 */
export function cythonDeclarationAt(written: string, offset: number): CythonDeclaration | undefined {
  let i = offset;
  const word = (): string => {
    CY_WORD.lastIndex = i;
    const m = CY_WORD.exec(written);
    if (!m) return '';
    i = CY_WORD.lastIndex;
    CY_BLANKS.lastIndex = i;
    CY_BLANKS.exec(written);
    i = CY_BLANKS.lastIndex;
    return m[0];
  };
  let w = word();
  const lead = w;
  if (w === 'cdef' || w === 'cpdef' || w === 'ctypedef') w = word();
  while (DECLARATION_MODIFIERS.has(w)) w = word();
  if (w === 'struct' || w === 'union' || w === 'enum') {
    // A definition: a name (none for an anonymous enum), a C name string,
    // then its body's `:`. Anything else (`ctypedef struct tm tm_t`) is not.
    let name = word();
    if (w === 'enum' && name === 'class') name = word();
    const q = written.charCodeAt(i);
    if (q === CH_DQUOTE || q === CH_SQUOTE) {
      const close = written.indexOf(written[i]!, i + 1);
      if (close > 0) {
        i = close + 1;
        CY_BLANKS.lastIndex = i;
        CY_BLANKS.exec(written);
        i = CY_BLANKS.lastIndex;
      }
    }
    if (written.charCodeAt(i) === CH_COLON) return { kind: w };
  }
  if (lead === 'ctypedef') return { kind: 'type_alias', signature: lineWithoutComment(written, offset) };
  // A C function a `cdef extern` block declares: words (its return type,
  // then its name) and stars, then the name's `(`.
  i = offset;
  let words = 0;
  let lastWasWord = false;
  for (;;) {
    CY_BLANKS.lastIndex = i;
    CY_BLANKS.exec(written);
    i = CY_BLANKS.lastIndex;
    const c = written.charCodeAt(i);
    if (c === CH_STAR || c === CH_AMP) {
      i++;
      lastWasWord = false;
    } else if (c === CH_LBRACKET) {
      // A C++ template's arguments in the return type: `vector[int] f(`.
      let depth = 0;
      for (; i < written.length; i++) {
        const d = written.charCodeAt(i);
        if (d === CH_LBRACKET) depth++;
        else if (d === CH_RBRACKET && --depth === 0) break;
      }
      i++;
      lastWasWord = false;
    } else if (c === CH_LPAREN) {
      return words >= 2 && lastWasWord ? { kind: 'function', signature: lineWithoutComment(written, offset) } : undefined;
    } else if (word() !== '') {
      words++;
      lastWasWord = true;
    } else {
      return undefined;
    }
  }
}

/**
 * The declaration from `offset` as written: to the end of its line, or of
 * the line that closes a bracket it opens (a parameter list over several
 * lines), cut at a `#` outside quotes and brackets, trailing blanks trimmed.
 */
function lineWithoutComment(s: string, offset: number): string {
  let quote = 0;
  let depth = 0;
  let end = offset;
  for (; end < s.length; end++) {
    const c = s.charCodeAt(end);
    if (quote !== 0) {
      if (c === quote) {
        quote = 0;
        continue;
      }
      if (c !== CH_LF && c !== CH_CR) continue;
      quote = 0; // an unclosed quote ends with its line
    }
    if (c === CH_LF || c === CH_CR) {
      if (depth <= 0) break;
    } else if (c === CH_SQUOTE || c === CH_DQUOTE) {
      quote = c;
    } else if (c === CH_LPAREN || c === CH_LBRACKET || c === CH_LBRACE) {
      depth++;
    } else if (c === CH_RPAREN || c === CH_RBRACKET || c === CH_RBRACE) {
      depth--;
    } else if (c === CH_HASH && depth <= 0) {
      break;
    }
  }
  return s.slice(offset, end).replace(/[ \t\f]+$/, '');
}

const CH_TAB = 9, CH_LF = 10, CH_FF = 12, CH_CR = 13, CH_SPACE = 32;
const CH_DQUOTE = 34, CH_HASH = 35, CH_AMP = 38, CH_SQUOTE = 39, CH_STAR = 42, CH_COLON = 58;
const CH_LPAREN = 40, CH_RPAREN = 41, CH_LBRACKET = 91, CH_BACKSLASH = 92, CH_RBRACKET = 93;
const CH_LBRACE = 123, CH_RBRACE = 125;

const enum Kind { Name, Op, Str, Num }

/** One token of a logical line. `ch` is an operator's character code. */
interface Token {
  kind: Kind;
  start: number;
  end: number;
  ch: number;
  /** The name's text (names only), read once when the token is made. */
  text: string;
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 128;
}
function isIdentPart(c: number): boolean {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}
function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}
function isBlank(c: number): boolean {
  return c === CH_SPACE || c === CH_TAB || c === CH_FF || c === CH_CR;
}

/** A string prefix: one to three of the letters Python (and Cython's `c`) allow before a quote. */
const STRING_PREFIX = /^(?:[rRbBuUfFtTcC]{1,3})$/;

/** Words after which an operand starts, so a `<` or `&` there cannot be Python's. */
const OPERAND_KEYWORDS: ReadonlySet<string> = new Set([
  'return', 'yield', 'in', 'not', 'and', 'or', 'if', 'elif', 'else', 'while', 'is', 'lambda',
  'assert', 'del', 'await', 'from', 'with', 'print', 'raise',
]);

/** Python's keywords: never a C type's word, so no star or word beside one is a C type's. */
const PYTHON_KEYWORDS: ReadonlySet<string> = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
  'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);

/** Whether `t` is a name and no Python keyword. */
function isPlainName(t: Token | undefined): boolean {
  return t !== undefined && t.kind === Kind.Name && !PYTHON_KEYWORDS.has(t.text);
}

/** Words that cannot start the operand a cast is applied to. */
const NO_OPERAND_WORDS: ReadonlySet<string> = new Set(['in', 'and', 'or', 'if', 'else', 'is', 'for', 'as', 'from']);

/** Words between `cdef` and what it declares that say nothing of what it is. */
const CDEF_MODIFIERS: ReadonlySet<string> = new Set(['public', 'readonly', 'api', 'inline', 'packed', 'noinline']);

/** Words that can follow a C function's `)` before its `:` (or end its prototype). */
const FUNCTION_CLAUSE_WORDS: ReadonlySet<string> = new Set(['except', 'noexcept', 'nogil', 'with', 'gil', 'const']);

/** One logical line: its tokens (no comments) and where it ends (its terminating line feed, or the text's end). */
interface LogicalLine {
  tokens: Token[];
  /** For each bracket token, the index of the token that closes or opens it, or -1 if unpaired. */
  pair: number[];
  end: number;
}

/** What the tokenizer reports beside its tokens. */
interface Hooks {
  /** The offset of a character literal's `c` prefix. */
  prefixC(at: number): void;
  /** An f-string: its first quote and its end. */
  fString(quote: number, end: number): void;
}

/**
 * Read the logical line starting at `i` (the start of a physical line), as
 * Python's tokenizer joins lines: inside brackets, after a backslash, and
 * across a triple-quoted string. With `stop`, read the tokens of `[i, stop)`
 * as one line whatever its line feeds (an f-string's interpolation).
 */
function readLogicalLine(s: string, i: number, hooks: Hooks, stop = -1): LogicalLine {
  const n = stop < 0 ? s.length : stop;
  const tokens: Token[] = [];
  const pair: number[] = [];
  const open: number[] = [];
  while (i < n) {
    const c = s.charCodeAt(i);
    if (isBlank(c)) { i++; continue; }
    if (c === CH_LF) {
      if (open.length === 0 && stop < 0) return { tokens, pair, end: i };
      i++;
      continue;
    }
    if (c === CH_HASH) {
      while (i < n && s.charCodeAt(i) !== CH_LF) i++;
      continue;
    }
    if (c === CH_BACKSLASH) {
      // A backslash at a line's end joins the next line; any other is a stray unit.
      let j = i + 1;
      if (j < n && s.charCodeAt(j) === CH_CR) j++;
      i = j < n && s.charCodeAt(j) === CH_LF ? j + 1 : i + 1;
      continue;
    }
    if (c === CH_SQUOTE || c === CH_DQUOTE) {
      const end = Math.min(stringEnd(s, i), n);
      tokens.push({ kind: Kind.Str, start: i, end, ch: c, text: '' });
      pair.push(-1);
      i = end;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < n && isIdentPart(s.charCodeAt(j))) j++;
      const text = s.slice(i, j);
      const q = j < n ? s.charCodeAt(j) : 0;
      if ((q === CH_SQUOTE || q === CH_DQUOTE) && STRING_PREFIX.test(text)) {
        // A prefixed string. Cython's `c'x'` is a char literal: the `c` goes.
        let fString = false;
        for (let k = 0; k < text.length; k++) {
          const p = text.charCodeAt(k) | 32;
          if (p === 99) hooks.prefixC(i + k);
          if (p === 102) fString = true;
        }
        const end = Math.min(stringEnd(s, j), n);
        if (fString) hooks.fString(j, end);
        tokens.push({ kind: Kind.Str, start: i, end, ch: q, text: '' });
        pair.push(-1);
        i = end;
        continue;
      }
      tokens.push({ kind: Kind.Name, start: i, end: j, ch: 0, text });
      pair.push(-1);
      i = j;
      continue;
    }
    if (isDigit(c) || (c === 46 && i + 1 < n && isDigit(s.charCodeAt(i + 1)))) {
      let j = i + 1;
      while (j < n) {
        const d = s.charCodeAt(j);
        if (isIdentPart(d) || d === 46) { j++; continue; }
        // An exponent's sign: `1e-5`, `2E+3`.
        if ((d === 43 || d === 45) && (s.charCodeAt(j - 1) | 32) === 101 && !/^0[xX]/.test(s.slice(i, i + 2))) { j++; continue; }
        break;
      }
      tokens.push({ kind: Kind.Num, start: i, end: j, ch: 0, text: '' });
      pair.push(-1);
      i = j;
      continue;
    }
    // Every other unit is a one-unit operator; brackets are paired.
    const index = tokens.length;
    tokens.push({ kind: Kind.Op, start: i, end: i + 1, ch: c, text: '' });
    pair.push(-1);
    if (c === CH_LPAREN || c === CH_LBRACKET || c === CH_LBRACE) {
      open.push(index);
    } else if (c === CH_RPAREN || c === CH_RBRACKET || c === CH_RBRACE) {
      const want = c === CH_RPAREN ? CH_LPAREN : c === CH_RBRACKET ? CH_LBRACKET : CH_LBRACE;
      // An unmatched closer pairs with nothing; a closer of another kind
      // closes the brackets opened after its own opener.
      for (let k = open.length - 1; k >= 0; k--) {
        if (tokens[open[k]!]!.ch === want) {
          pair[index] = open[k]!;
          pair[open[k]!] = index;
          open.length = k;
          break;
        }
      }
    }
    i++;
  }
  return { tokens, pair, end: n };
}

/**
 * Each interpolation of the f-string whose first quote is at `q` and which
 * ends at `end`: `visit(from, to)` gets its expression, without the `=`,
 * conversion or format spec after it (whose own `{…}` are visited too).
 */
function fStringInterpolations(s: string, q: number, end: number, visit: (from: number, to: number) => void): void {
  const quote = s.charCodeAt(q);
  const triple = q + 2 < end && s.charCodeAt(q + 1) === quote && s.charCodeAt(q + 2) === quote;
  const bodyEnd = Math.max(q + (triple ? 3 : 1), end - (triple ? 3 : 1));
  let p = q + (triple ? 3 : 1);
  while (p < bodyEnd) {
    const c = s.charCodeAt(p);
    if (c === CH_BACKSLASH) { p += 2; continue; }
    if (c !== CH_LBRACE) { p++; continue; }
    if (s.charCodeAt(p + 1) === CH_LBRACE) { p += 2; continue; }
    p = interpolation(s, p + 1, bodyEnd, visit);
  }
}

/** Visit the interpolation whose expression starts at `from`; returns the index past its `}`. */
function interpolation(s: string, from: number, end: number, visit: (from: number, to: number) => void): number {
  let depth = 0;
  let p = from;
  while (p < end) {
    const c = s.charCodeAt(p);
    if (c === CH_SQUOTE || c === CH_DQUOTE) { p = Math.min(stringEnd(s, p), end); continue; }
    if (c === CH_LPAREN || c === CH_LBRACKET || c === CH_LBRACE) { depth++; p++; continue; }
    if (c === CH_RPAREN || c === CH_RBRACKET) { depth--; p++; continue; }
    if (depth <= 0 && (c === CH_RBRACE || c === 58 || (c === 33 && s.charCodeAt(p + 1) !== 61))) break;
    if (c === CH_RBRACE) depth--;
    p++;
  }
  visit(from, p);
  // A conversion or a format spec runs to the `}` that closes the interpolation; a spec's own `{…}` are interpolations.
  while (p < end) {
    const c = s.charCodeAt(p);
    if (c === CH_RBRACE) return p + 1;
    if (c === CH_LBRACE) { p = interpolation(s, p + 1, end, visit); continue; }
    p++;
  }
  return end;
}

/** The end of the string whose quote is at `q`: past its closing quote, or the line's end when it has none. */
function stringEnd(s: string, q: number): number {
  const n = s.length;
  const quote = s.charCodeAt(q);
  if (q + 2 < n && s.charCodeAt(q + 1) === quote && s.charCodeAt(q + 2) === quote) {
    for (let j = q + 3; j < n; j++) {
      const d = s.charCodeAt(j);
      if (d === CH_BACKSLASH) { j++; continue; }
      if (d === quote && j + 2 < n && s.charCodeAt(j + 1) === quote && s.charCodeAt(j + 2) === quote) return j + 3;
    }
    return n;
  }
  for (let j = q + 1; j < n; j++) {
    const d = s.charCodeAt(j);
    if (d === CH_BACKSLASH) { j++; continue; }
    if (d === quote) return j + 1;
    if (d === CH_LF) return j;
  }
  return n;
}

/** The pending rewrites: `[from, to)` blanked, with `word` written at `from` (empty: blank only). */
class Edits {
  readonly list: Array<[number, number, string]> = [];
  constructor(readonly source: string) {}
  blank(from: number, to: number): void {
    if (to > from) this.list.push([from, to, '']);
  }
  /**
   * Write `word` at `from` and blank the rest of `[from, to)`; nothing when
   * it does not fit, in the range or before the line ends (a line break is
   * never written over).
   */
  write(from: number, to: number, word: string): boolean {
    if (word.length > to - from) return false;
    for (let i = from; i < from + word.length; i++) {
      const c = this.source.charCodeAt(i);
      if (c === CH_LF || c === CH_CR) return false;
    }
    this.list.push([from, to, word]);
    return true;
  }

  /** Write `name = ...` (or `name=...`, where that is all that fits) over `[from, to)`. */
  writeAssignment(from: number, to: number, name: string): boolean {
    return this.write(from, to, `${name} = ...`) || this.write(from, to, `${name}=...`);
  }
}

/** `s` with each edit applied: a later edit inside an earlier one's range is part of it. */
function applyEdits(s: string, list: Array<[number, number, string]>): string {
  list.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const parts: string[] = [];
  let last = 0;
  for (const [start, to, word] of list) {
    const from = Math.max(start, last);
    if (to <= from) continue;
    const written = from === start ? word : '';
    // A backslash before a line break stays: the line it joins is still joined.
    parts.push(s.slice(last, from), written, s.slice(from + written.length, to).replace(/(\\(?=\r?\n))|[^\r\n]/g, (_, kept: string | undefined) => kept ?? ' '));
    last = to;
  }
  parts.push(s.slice(last));
  return parts.join('');
}

/**
 * Rewrite the Cython constructs the Python grammar can't read (see the file
 * comment). `isDeclarationFile` is a `.pxd`. Returns the source unchanged
 * when nothing needs rewriting.
 */
export function preParseCython(source: string, isDeclarationFile: boolean): string {
  const edits = new Edits(source);
  const hooks: Hooks = {
    prefixC: (at) => edits.blank(at, at + 1),
    // A cast or an address-of inside an f-string's `{…}` is code too.
    fString: (q, end) => fStringInterpolations(source, q, end, (from, to) => {
      if (to > from) blankCastsAndAddresses(readLogicalLine(source, from, hooks, to), edits);
    }),
  };
  const n = source.length;
  // The blocks whose lines are read another way, innermost last, each while a
  // logical line's first token is deeper than its header's: 'blank' (an
  // extern block, a fused type's list) or 'declare' (a `cdef:` block, a
  // struct's fields, which can hold an enum or a struct of their own).
  const blocks: Array<{ mode: BlockMode; indent: number }> = [];
  // A byte order mark is no part of line 1's first token, nor of its indent.
  let i = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < n) {
    const lineStart = i;
    const line = readLogicalLine(source, i, hooks);
    i = line.end + 1;
    const { tokens } = line;
    if (tokens.length === 0) continue;
    const first = tokens[0]!;
    const indent = first.start - lineStart;
    while (blocks.length > 0 && indent <= blocks[blocks.length - 1]!.indent) blocks.pop();
    const block = blocks[blocks.length - 1];
    if (block?.mode === 'blank') {
      edits.blank(first.start, tokens[tokens.length - 1]!.end);
      continue;
    }
    blankCastsAndAddresses(line, edits);
    blankIntegerSuffixes(line, source, edits);
    if (block?.mode === 'extern') {
      let from = 0;
      for (let k = 0; k <= tokens.length; k++) {
        if (k < tokens.length && !(tokens[k]!.kind === Kind.Op && tokens[k]!.ch === 59)) continue;
        if (k > from) {
          const opened = externStatement(line, from, k, edits);
          if (opened && k === tokens.length) blocks.push({ mode: opened, indent });
        }
        from = k + 1;
      }
      continue;
    }
    if (block?.mode === 'enum') {
      enumMembers(line, 0, tokens.length, edits);
      continue;
    }
    if (block?.mode === 'pxdclass' && opensFunctionBody(line)) {
      // A method with a body in a `.pxd` class is the `.pyx` class's, as a
      // prototype is: `pass`, its body blanked.
      const last = tokens[tokens.length - 1]!;
      edits.write(first.start, last.end, 'pass');
      if (isOp(last, CH_COLON)) blocks.push({ mode: 'blank', indent });
      continue;
    }
    if (block?.mode === 'declare') {
      let k = 0;
      while (isWord(tokens[k], 'packed')) k++;
      const word = tokens[k];
      const opened = word?.kind === Kind.Name && (word.text === 'struct' || word.text === 'union' || word.text === 'enum')
        ? aggregate(line, 0, k, tokens.length, edits)
        : (declare(line, 0, tokens.length, first.start, edits), null);
      if (opened) blocks.push({ mode: opened, indent });
      continue;
    }
    // Simple statements of the line, split at `;`.
    let from = 0;
    for (let k = 0; k <= tokens.length; k++) {
      if (k < tokens.length && !(tokens[k]!.kind === Kind.Op && tokens[k]!.ch === 59)) continue;
      if (k > from) {
        const opened = statement(line, from, k, isDeclarationFile, edits);
        if (opened && k === tokens.length) blocks.push({ mode: opened, indent });
      }
      from = k + 1;
    }
  }
  if (edits.list.length === 0) return source;
  const out = applyEdits(source, edits.list);
  return out === source ? source : out;
}

/** Whether token `t` is the operator `ch`. */
function isOp(t: Token | undefined, ch: number): boolean {
  return t !== undefined && t.kind === Kind.Op && t.ch === ch;
}

/** Whether token `t` is the name `word`. */
function isWord(t: Token | undefined, word: string): boolean {
  return t !== undefined && t.kind === Kind.Name && t.text === word;
}

/** The index of the first `:` in `[from, to)` outside brackets, or -1. */
function topLevelColon(line: LogicalLine, from: number, to: number): number {
  for (let k = from; k < to; k++) {
    const t = line.tokens[k]!;
    if (t.kind !== Kind.Op) continue;
    if ((t.ch === CH_LPAREN || t.ch === CH_LBRACKET || t.ch === CH_LBRACE) && line.pair[k]! > k) {
      k = line.pair[k]!;
      continue;
    }
    if (t.ch === 58) return k;
  }
  return -1;
}

/**
 * Rewrite one simple statement, tokens `[from, to)` of `line`. Returns the
 * mode of the block its header opens, when it opens one whose lines are read
 * another way.
 */
function statement(
  line: LogicalLine,
  from: number,
  to: number,
  isDeclarationFile: boolean,
  edits: Edits,
): BlockMode | null {
  const tokens = line.tokens;
  const head = tokens[from]!;
  if (head.kind !== Kind.Name) return null;
  const start = head.start;
  const end = tokens[to - 1]!.end;
  const second = tokens[from + 1];
  switch (head.text) {
    case 'cimport':
      edits.write(head.start, head.end, 'import ');
      return null;
    case 'from': {
      for (let k = from + 1; k < to; k++) {
        if (isWord(tokens[k], 'cimport')) {
          edits.write(tokens[k]!.start, tokens[k]!.end, 'import ');
          break;
        }
        if (isWord(tokens[k], 'import')) break;
      }
      return null;
    }
    case 'include':
      if (second?.kind === Kind.Str) edits.write(start, end, 'pass');
      return null;
    case 'DEF':
      if (second?.kind === Kind.Name && isOp(tokens[from + 2], 61)) edits.write(start, second.end, second.text);
      return null;
    case 'IF':
    case 'ELIF':
      if (topLevelColon(line, from + 1, to) > from + 1) edits.write(head.start, head.end, head.text.toLowerCase());
      return null;
    case 'ELSE':
      if (isOp(second, 58)) edits.write(head.start, head.end, 'else');
      return null;
    case 'for': {
      // `for i from 0 <= i < n [by step]:` — Cython's old counted loop.
      const fromWord = tokens[from + 2];
      if (second?.kind === Kind.Name && isWord(fromWord, 'from')) {
        edits.write(start, fromWord!.end, 'while');
        const colon = topLevelColon(line, from + 3, to);
        for (let k = from + 3; k < (colon < 0 ? to : colon); k++) {
          if (isWord(tokens[k], 'by')) {
            edits.blank(tokens[k]!.start, colon < 0 ? end : tokens[colon]!.start);
            break;
          }
        }
      }
      return null;
    }
    case 'def':
      if (second?.kind === Kind.Name && isOp(tokens[from + 2], CH_LPAREN)) rewriteParameters(line, from + 2, edits);
      return null;
    case 'async':
      if (isWord(second, 'def') && tokens[from + 2]?.kind === Kind.Name && isOp(tokens[from + 3], CH_LPAREN)) {
        rewriteParameters(line, from + 3, edits);
      }
      return null;
    case 'cdef':
    case 'cpdef':
      return cdefStatement(line, from, to, isDeclarationFile, edits);
    case 'ctypedef':
      return ctypedefStatement(line, from, to, edits);
    default:
      return null;
  }
}

/** A `cdef` / `cpdef` statement, tokens `[from, to)`; see `statement`. */
function cdefStatement(
  line: LogicalLine,
  from: number,
  to: number,
  isDeclarationFile: boolean,
  edits: Edits,
): BlockMode | null {
  const tokens = line.tokens;
  const start = tokens[from]!.start;
  const end = tokens[to - 1]!.end;
  let k = from + 1;
  while (k < to && tokens[k]!.kind === Kind.Name && CDEF_MODIFIERS.has(tokens[k]!.text)) k++;
  const word = tokens[k];
  if (word === undefined || k >= to) {
    edits.write(start, end, 'pass');
    return null;
  }
  // `cdef:` / `cdef readonly:` — a block of declarations.
  if (isOp(word, 58) && k === to - 1) {
    edits.write(start, word.start, 'if 1'); // `cdef:` is five units, as `if 1:` is
    return 'declare';
  }
  if (word.text === 'extern') {
    // `cdef extern from "h.h" [nogil] [namespace "n"]:` (or `from *`) opens a
    // block of C declarations, read by `externStatement`.
    const colon = topLevelColon(line, k + 1, to);
    if (colon !== to - 1) {
      edits.write(start, end, 'pass');
      return null;
    }
    edits.write(start, tokens[colon]!.start, 'if 1');
    return 'extern';
  }
  if (word.text === 'class') return classHeader(line, from, k, to, isDeclarationFile, edits);
  if (word.text === 'struct' || word.text === 'union' || word.text === 'enum') return aggregate(line, from, k, to, edits);
  const fn = functionHeader(line, k, to);
  if (fn !== null) {
    if (fn.colon < 0) {
      // A prototype: its definition is elsewhere (the `.pyx`, or C).
      edits.write(start, end, 'pass');
      return null;
    }
    edits.write(start, tokens[fn.name]!.start, 'def');
    edits.blank(tokens[line.pair[fn.open]!]!.end, tokens[fn.colon]!.start);
    rewriteParameters(line, fn.open, edits);
    return null;
  }
  declare(line, k, to, start, edits);
  return null;
}

/**
 * The function a `cdef` header declares, tokens `[k, to)` after its
 * modifiers: the index of its name, its parameter list's `(`, and the `:`
 * that opens its body (-1 for a prototype); null when it declares no
 * function (a variable, a function pointer).
 */
function functionHeader(line: LogicalLine, k: number, to: number): { name: number; open: number; colon: number } | null {
  const tokens = line.tokens;
  for (let j = k; j < to; j++) {
    const t = tokens[j]!;
    if (t.kind !== Kind.Op) continue;
    if (t.ch === 61 || t.ch === 58 || t.ch === 44) return null; // `=`, `:`, `,` first: a declaration
    if (t.ch !== CH_LPAREN && t.ch !== CH_LBRACKET && t.ch !== CH_LBRACE) continue;
    const close = line.pair[j]!;
    if (close < j) return null;
    if (t.ch === CH_LPAREN && j > k && tokens[j - 1]!.kind === Kind.Name) {
      const after = tokens[close + 1];
      if (after === undefined || close + 1 >= to) return { name: j - 1, open: j, colon: -1 };
      if (isOp(after, 58)) return { name: j - 1, open: j, colon: close + 1 };
      if (after.kind === Kind.Name && FUNCTION_CLAUSE_WORDS.has(after.text)) {
        return { name: j - 1, open: j, colon: topLevelColon(line, close + 1, to) };
      }
      return null; // `int (*f)(int)`, or anything else that is no header
    }
    j = close; // a C tuple, a memoryview or a buffer type before the name
  }
  return null;
}

/** `cdef class Name …:` at tokens `[from, to)`, `class` at `k`. */
function classHeader(
  line: LogicalLine,
  from: number,
  k: number,
  to: number,
  isDeclarationFile: boolean,
  edits: Edits,
): BlockMode | null {
  const tokens = line.tokens;
  const start = tokens[from]!.start;
  const name = tokens[k + 1];
  const colon = topLevelColon(line, k + 1, to);
  if (name?.kind !== Kind.Name || colon < 0) {
    edits.write(start, tokens[to - 1]!.end, 'pass');
    return null;
  }
  if (isDeclarationFile) {
    // The `.pyx` declares the class again and implements it: one node, its.
    // `if 1:` on the header's first line, whatever lines the header spans;
    // its body's methods with a body are the `.pyx`'s too ('pxdclass').
    const colonTok = tokens[colon]!;
    if (colon !== to - 1) {
      edits.write(start, colonTok.start, 'if 1');
      return null;
    }
    edits.write(start, colonTok.end, 'if 1:');
    return 'pxdclass';
  }
  edits.write(start, name.start, 'class');
  // `cdef public class Name [object NameObject, type NameType]:`
  const bracket = tokens[k + 2];
  if (isOp(bracket, CH_LBRACKET) && line.pair[k + 2]! > k + 2) edits.blank(bracket!.start, tokens[line.pair[k + 2]!]!.end);
  return null;
}

/** A C struct, union or enum, `[from, to)`, its keyword at `k` (`packed` already skipped). */
function aggregate(line: LogicalLine, from: number, k: number, to: number, edits: Edits): BlockMode | null {
  const tokens = line.tokens;
  const start = tokens[from]!.start;
  const end = tokens[to - 1]!.end;
  const keyword = tokens[k]!.text;
  let at = k + 1;
  if (keyword === 'enum' && isWord(tokens[at], 'class')) at++; // C++'s scoped `enum class`
  const name = tokens[at];
  const colon = topLevelColon(line, at, to);
  if (name?.kind !== Kind.Name || at >= to) {
    // Anonymous: `cdef enum:` opens a block of members (`if 1:`, members as
    // they are, or a struct's fields as declarations); inline or bodiless,
    // nothing of it is Python.
    if (colon !== to - 1) {
      // `enum: A, B` keeps its members, as an enum block does.
      if (keyword !== 'enum' || colon < 0) {
        edits.write(start, end, 'pass');
      } else {
        edits.write(start, tokens[colon]!.start, 'if 1');
        enumMembers(line, colon + 1, to, edits);
      }
      return null;
    }
    edits.write(start, tokens[colon]!.start, 'if 1');
    return keyword === 'enum' ? 'enum' : 'declare';
  }
  if (colon < 0) {
    edits.write(start, end, 'pass'); // a forward declaration
    return null;
  }
  edits.write(start, name.start, 'class');
  edits.blank(name.end, tokens[colon]!.start);
  if (colon !== to - 1) {
    // An inline body: `cdef enum Color: RED, GREEN`.
    if (keyword === 'enum') enumMembers(line, colon + 1, to, edits);
    return null;
  }
  return keyword === 'enum' ? 'enum' : 'declare';
}

/**
 * An enum's members in tokens `[from, to)`: each top-level comma becomes a
 * `;`, so `A = 1, B = 2` is two statements, not the chained `A = (1, B) = 2`.
 */
function enumMembers(line: LogicalLine, from: number, to: number, edits: Edits): void {
  const tokens = line.tokens;
  for (let j = from; j < to; j++) {
    const t = tokens[j]!;
    if (t.kind !== Kind.Op) continue;
    if ((t.ch === CH_LPAREN || t.ch === CH_LBRACKET || t.ch === CH_LBRACE) && line.pair[j]! > j) {
      j = line.pair[j]!;
      continue;
    }
    if (t.ch === 44) edits.write(t.start, t.end, ';');
  }
}

/** Whether `line` is a function's header with a body (`def`, `async def`, a `cdef` / `cpdef` function). */
function opensFunctionBody(line: LogicalLine): boolean {
  const tokens = line.tokens;
  let k = 0;
  if (isWord(tokens[k], 'async')) k++;
  if (isWord(tokens[k], 'def')) return topLevelColon(line, k + 1, tokens.length) >= 0;
  if (!isWord(tokens[k], 'cdef') && !isWord(tokens[k], 'cpdef')) return false;
  k++;
  while (k < tokens.length && tokens[k]!.kind === Kind.Name && CDEF_MODIFIERS.has(tokens[k]!.text)) k++;
  return (functionHeader(line, k, tokens.length)?.colon ?? -1) >= 0;
}

/**
 * A declaration of a `cdef extern` block, tokens `[from, to)`: C, written
 * without the `cdef` it may also have. A struct, union, enum or `ctypedef`
 * is read as it is outside the block; a C++ class is blanked; a string (the
 * verbatim C of `cdef extern from *`) stays a string; a function prototype
 * becomes `name = ...` (or `pass`, where that does not fit); a variable is a
 * declaration.
 */
function externStatement(line: LogicalLine, from: number, to: number, edits: Edits): BlockMode | null {
  const tokens = line.tokens;
  const head = tokens[from]!;
  if (head.kind !== Kind.Name) return null;
  const start = head.start;
  const end = tokens[to - 1]!.end;
  if (head.text === 'ctypedef') return ctypedefStatement(line, from, to, edits);
  if (head.text === 'pass') return null;
  let k = from;
  if (head.text === 'cdef' || head.text === 'cpdef') k++;
  while (k < to && (isWord(tokens[k], 'packed') || isWord(tokens[k], 'public'))) k++;
  const word = tokens[k];
  if (word === undefined || k >= to) {
    edits.write(start, end, 'pass');
    return null;
  }
  // A struct, union or enum with a body; without one (`struct tm* f(int)`,
  // `struct tm t`) it names the type of a function or a variable.
  if (word.kind === Kind.Name && (word.text === 'struct' || word.text === 'union' || word.text === 'enum') && topLevelColon(line, k + 1, to) >= 0) {
    return aggregate(line, from, k, to, edits);
  }
  if (isWord(word, 'cppclass')) {
    const colon = topLevelColon(line, k + 1, to);
    edits.write(start, end, 'pass');
    return colon === to - 1 ? 'blank' : null;
  }
  const fn = functionHeader(line, k, to);
  if (fn !== null) {
    // A C function: `name = ...`, a function node signed with its
    // declaration as written (`cythonDeclarationAt`).
    if (fn.colon >= 0 || !edits.writeAssignment(start, end, tokens[fn.name]!.text)) edits.write(start, end, 'pass');
    return null;
  }
  declare(line, k, to, start, edits);
  return null;
}

/** A `ctypedef` statement, tokens `[from, to)`; see `statement`. */
function ctypedefStatement(line: LogicalLine, from: number, to: number, edits: Edits): BlockMode | null {
  const tokens = line.tokens;
  const start = tokens[from]!.start;
  const end = tokens[to - 1]!.end;
  let k = from + 1;
  while (k < to && (isWord(tokens[k], 'public') || isWord(tokens[k], 'api') || isWord(tokens[k], 'packed'))) k++;
  const word = tokens[k];
  if (word === undefined || k >= to) return null;
  // A struct, union or enum with a body; without one (`ctypedef struct tm
  // tm_t`) it is the type an alias names, read below.
  if (word.kind === Kind.Name && (word.text === 'struct' || word.text === 'union' || word.text === 'enum') && topLevelColon(line, k + 1, to) >= 0) {
    return aggregate(line, from, k, to, edits);
  }
  if (isWord(word, 'fused')) {
    const name = tokens[k + 1];
    const colon = topLevelColon(line, k + 1, to);
    if (name?.kind === Kind.Name && colon >= 0) {
      if (!edits.writeAssignment(start, tokens[colon]!.end, name.text)) edits.write(start, end, 'pass');
      edits.blank(tokens[colon]!.end, end);
      return colon === to - 1 ? 'blank' : null;
    }
    edits.write(start, end, 'pass');
    return null;
  }
  if (isWord(word, 'class')) {
    // An extern extension type: C, defined elsewhere.
    const colon = topLevelColon(line, k + 1, to);
    edits.write(start, end, 'pass');
    return colon === to - 1 ? 'blank' : null;
  }
  // An alias: its name is the last word (before a C name string, `ctypedef
  // const char* name_t "const char *"`, and an array's dimensions, `ctypedef
  // double vec_t[4]`), or the one in `(*name)` of a function pointer.
  let alias: Token | undefined;
  for (let j = k; j + 3 < to; j++) {
    if (isOp(tokens[j], CH_LPAREN) && isOp(tokens[j + 1], 42) && tokens[j + 2]!.kind === Kind.Name && isOp(tokens[j + 3], CH_RPAREN)) {
      alias = tokens[j + 2];
      break;
    }
  }
  let last = to - 1;
  if (tokens[last]!.kind === Kind.Str) last--;
  while (last > k && isOp(tokens[last], CH_RBRACKET) && line.pair[last]! > k) last = line.pair[last]! - 1;
  if (alias === undefined && last > k && tokens[last]!.kind === Kind.Name) alias = tokens[last];
  if (alias === undefined || !edits.writeAssignment(start, end, alias.text)) edits.write(start, end, 'pass');
  return null;
}

/**
 * A C declaration in tokens `[k, to)` of `line` (after `cdef` and its
 * modifiers, or a whole line of a `cdef:` block or a struct body): the first
 * declarator's name is written at `at` over everything before it, and each
 * further declarator follows a `;` with its pointer stars blanked.
 */
function declare(line: LogicalLine, k: number, to: number, at: number, edits: Edits): void {
  const tokens = line.tokens;
  const end = tokens[to - 1]!.end;
  // The declarators, split at commas outside brackets.
  const commas: number[] = [];
  for (let j = k; j < to; j++) {
    const t = tokens[j]!;
    if (t.kind !== Kind.Op) continue;
    if ((t.ch === CH_LPAREN || t.ch === CH_LBRACKET || t.ch === CH_LBRACE) && line.pair[j]! > j) {
      j = line.pair[j]!;
      continue;
    }
    if (t.ch === 44) commas.push(j);
  }
  const firstEnd = commas.length > 0 ? commas[0]! : to;
  let headEnd = firstEnd;
  for (let j = k; j < firstEnd; j++) {
    const t = tokens[j]!;
    if (t.kind !== Kind.Op) continue;
    if ((t.ch === CH_LPAREN || t.ch === CH_LBRACKET || t.ch === CH_LBRACE) && line.pair[j]! > j) {
      j = line.pair[j]!;
      continue;
    }
    if (t.ch === 61) { headEnd = j; break; }
  }
  if (headEnd === k) {
    edits.write(at, end, 'pass');
    return;
  }
  // A C array's dimensions after the name: `char buf[64]`.
  let nameAt = headEnd - 1;
  while (isOp(tokens[nameAt], CH_RBRACKET) && line.pair[nameAt]! - 1 > k && tokens[line.pair[nameAt]! - 1]!.kind === Kind.Name) {
    nameAt = line.pair[nameAt]! - 1;
  }
  const name = tokens[nameAt]!;
  if (name.kind !== Kind.Name) {
    // No declared name where one goes (`int (*f)(int)`): nothing of it is Python.
    edits.write(at, end, 'pass');
    return;
  }
  // A bare name already at its place (a field with no type) stays. One that
  // a backslash put on a line of its own stays there, its type blanked: a
  // word written over the line break would leave the next line indented.
  if (/[\r\n]/.test(edits.source.slice(at, name.start))) {
    for (const t of tokens) if (t.start >= at && t.end <= name.start) edits.blank(t.start, t.end);
  } else if (name.start !== at) {
    edits.write(at, name.end, name.text);
  }
  for (const comma of commas) {
    edits.write(tokens[comma]!.start, tokens[comma]!.end, ';');
    for (let j = comma + 1; j < to && (isOp(tokens[j], 42) || isOp(tokens[j], 38)); j++) {
      edits.blank(tokens[j]!.start, tokens[j]!.end);
    }
  }
}

/**
 * The parameters of the header whose list opens at token `open`: each C type
 * before a name is blanked, and `not None` / `or None` after it.
 */
function rewriteParameters(line: LogicalLine, open: number, edits: Edits): void {
  const tokens = line.tokens;
  const close = line.pair[open]!;
  if (close <= open) return;
  let from = open + 1;
  for (let j = open + 1; j <= close; j++) {
    const t = tokens[j]!;
    if (j < close && t.kind === Kind.Op && (t.ch === CH_LPAREN || t.ch === CH_LBRACKET || t.ch === CH_LBRACE) && line.pair[j]! > j) {
      j = line.pair[j]!;
      continue;
    }
    if (j < close && !(t.kind === Kind.Op && t.ch === 44)) continue;
    if (j > from) parameter(line, from, j, open, close, edits);
    from = j + 1;
  }
}

/** One parameter, tokens `[from, to)` of the list `(open, close)`. */
function parameter(line: LogicalLine, from: number, to: number, open: number, close: number, edits: Edits): void {
  const tokens = line.tokens;
  let headEnd = to;
  for (let j = from; j < to; j++) {
    const t = tokens[j]!;
    if (t.kind !== Kind.Op) continue;
    if ((t.ch === CH_LPAREN || t.ch === CH_LBRACKET || t.ch === CH_LBRACE) && line.pair[j]! > j) {
      j = line.pair[j]!;
      continue;
    }
    if (t.ch === 58) return; // a Python annotation: Python already
    if (t.ch === 61) { headEnd = j; break; }
  }
  // A `.pxd`-style default, `x=*`: blank the `=*`.
  if (headEnd < to && to - headEnd === 2 && isOp(tokens[headEnd + 1], 42)) edits.blank(tokens[headEnd]!.start, tokens[headEnd + 1]!.end);
  // `values not None`, `x or None`.
  if (headEnd - from >= 3 && isWord(tokens[headEnd - 1], 'None') && (isWord(tokens[headEnd - 2], 'not') || isWord(tokens[headEnd - 2], 'or'))) {
    edits.blank(tokens[headEnd - 2]!.start, tokens[headEnd - 1]!.end);
    headEnd -= 2;
  }
  const name = tokens[headEnd - 1]!;
  const span = headEnd - from;
  if (span <= 1) return; // `x`, `*`, `/`, `self`
  if (name.kind === Kind.Name) {
    // `*args`, `**kwargs`: Python. Anything else before the name is its C type.
    const star = tokens[from]!;
    if (span === 2 && isOp(star, 42)) return;
    if (span === 3 && isOp(star, 42) && isOp(tokens[from + 1], 42) && tokens[from + 1]!.start === star.end) return;
    edits.blank(tokens[from]!.start, name.start);
    return;
  }
  // No name to keep (`double (*f)(double)`): the parameter and a comma beside it go.
  const before = tokens[from - 1]!;
  const after = tokens[to];
  if (from - 1 > open && isOp(before, 44)) edits.blank(before.start, tokens[to - 1]!.end);
  else if (to < close && isOp(after, 44)) edits.blank(tokens[from]!.start, after!.end);
  else edits.blank(tokens[from]!.start, tokens[to - 1]!.end);
}

/**
 * Blank each cast (`<T>`, `<T*>`, `<T?>`, `<T[:]>`) and each address-of `&`
 * of `line` that stands where an operand starts: after an operator, an
 * opening bracket, a keyword such as `return`, or at the statement's start,
 * where Python has no `<` or unary `&`.
 */
function blankCastsAndAddresses(line: LogicalLine, edits: Edits): void {
  const tokens = line.tokens;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.kind === Kind.Name && t.text === 'sizeof' && isOp(tokens[k + 1], CH_LPAREN)) {
      // A C type of several words: `sizeof(unsigned long long)` keeps the last.
      let j = k + 2;
      while (isPlainName(tokens[j]) && isPlainName(tokens[j + 1])) edits.blank(tokens[j]!.start, tokens[j++]!.end);
      continue;
    }
    if (t.kind !== Kind.Op) continue;
    if (t.ch === 42) {
      // A C type's pointer stars before `)`, `,` or `]`: `sizeof(char *)`.
      const after = tokens[k + 1];
      if (after?.kind === Kind.Op && (after.ch === CH_RPAREN || after.ch === 44 || after.ch === CH_RBRACKET)) {
        let j = k;
        while (j > 0 && isOp(tokens[j - 1], 42)) j--;
        if (j > 0 && isPlainName(tokens[j - 1])) edits.blank(tokens[j]!.start, t.end);
      }
      continue;
    }
    if (t.ch !== 60 && t.ch !== 38) continue;
    if (!operandStartsAt(tokens, k)) continue;
    const next = tokens[k + 1];
    if (next === undefined) continue;
    if (t.ch === 38) {
      if (next.kind === Kind.Name || isOp(next, CH_LPAREN)) edits.blank(t.start, t.end);
      continue;
    }
    // `<` not part of `<=` or `<<`.
    if ((isOp(next, 61) || isOp(next, 60)) && next.start === t.end) continue;
    const close = castEnd(line, k);
    if (close < 0) continue;
    edits.blank(t.start, tokens[close]!.end);
    k = close;
  }
}

/** Blank a C integer literal's suffix (`0x736f6d6570736575ULL`, `1L`), which Python has not. */
function blankIntegerSuffixes(line: LogicalLine, s: string, edits: Edits): void {
  for (const t of line.tokens) {
    if (t.kind !== Kind.Num) continue;
    let j = t.end;
    while (j > t.start + 1 && /[uUlL]/.test(s[j - 1]!)) j--;
    if (j < t.end && /^(?:0[xXoObB][0-9a-fA-F_]+|[0-9][0-9_]*)$/.test(s.slice(t.start, j))) edits.blank(j, t.end);
  }
}

/** Whether an operand starts at token `k`: what comes before it is no value. */
function operandStartsAt(tokens: Token[], k: number): boolean {
  if (k === 0) return true;
  const prev = tokens[k - 1]!;
  if (prev.kind === Kind.Op) return prev.ch !== CH_RPAREN && prev.ch !== CH_RBRACKET && prev.ch !== CH_RBRACE;
  if (prev.kind === Kind.Name) return OPERAND_KEYWORDS.has(prev.text);
  return false;
}

/**
 * The index of the `>` that closes the cast whose `<` is token `k`, or -1:
 * the type is names joined by `.`, then pointer stars, `?`, or a bracketed
 * memoryview suffix, and an operand must follow the `>`.
 */
function castEnd(line: LogicalLine, k: number): number {
  const tokens = line.tokens;
  let names = 0;
  let j = k + 1;
  for (; j < tokens.length; j++) {
    const t = tokens[j]!;
    if (t.kind === Kind.Name) { names++; continue; }
    if (t.kind !== Kind.Op) return -1;
    if (t.ch === 46 || t.ch === 42 || t.ch === 63) continue; // `.`, `*`, `?`
    if (t.ch === CH_LBRACKET && line.pair[j]! > j) { j = line.pair[j]!; continue; }
    if (t.ch === 62) break;
    return -1;
  }
  if (j >= tokens.length || names === 0) return -1;
  const after = tokens[j + 1];
  if (after === undefined) return -1;
  if (after.kind === Kind.Name) return NO_OPERAND_WORDS.has(after.text) ? -1 : j;
  if (after.kind === Kind.Num || after.kind === Kind.Str) return j;
  const c = after.ch;
  return c === CH_LPAREN || c === CH_LBRACKET || c === CH_LBRACE || c === 60 || c === 38 || c === 45 || c === 43 || c === 126 ? j : -1;
}
