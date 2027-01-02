/**
 * The declarations a Python file makes, read from its source: what each name
 * is bound to and where (imports, assignments, `with … as`, loops,
 * parameters), the classes with their bases and the attributes their methods
 * set, and the functions with their annotations, `return`s and `yield`s.
 *
 * It reads tokens, statements and blocks, never whole expressions: a name's
 * value is the token its expression starts at, which
 * python-receiver-types.ts follows when a call asks for it.
 */
import { Names, exactly, TokenBuffers } from './token-buffers';

export const PY_ID = 1;
export const PY_PUNCT = 2;
export const PY_NUMBER = 3;
/** A string without expressions in it. */
export const PY_STRING = 4;
/** The opening and the closing quote of a string with expressions in braces between them. */
export const PY_FSTRING = 5;
/** Where a statement's last line ends. */
export const PY_END = 6;

export const PY_KEYWORDS: ReadonlySet<string> = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from',
  'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);

/**
 * The rest of Python's builtins: functions, types, constants and the exception
 * and warning classes. Unlike PYTHON_BUILT_INS, a name here is the builtin only
 * where the file can't mean anything else by it (isUnboundPythonBuiltin):
 * projects define their own `TimeoutError`, `ConnectionError`, `format` or
 * `filter` all the time.
 */
export const PYTHON_BUILTIN_NAMES = new Set([
  'abs', 'aiter', 'all', 'anext', 'any', 'ascii', 'bin', 'bool', 'breakpoint', 'bytearray', 'bytes',
  'callable', 'chr', 'classmethod', 'compile', 'complex', 'delattr', 'dict', 'dir', 'divmod', 'enumerate',
  'eval', 'exec', 'filter', 'float', 'format', 'frozenset', 'getattr', 'globals', 'hasattr', 'hash', 'help',
  'hex', 'id', 'input', 'int', 'isinstance', 'issubclass', 'iter', 'len', 'list', 'locals', 'map', 'max',
  'memoryview', 'min', 'next', 'object', 'oct', 'open', 'ord', 'pow', 'print', 'property', 'range', 'repr',
  'reversed', 'round', 'set', 'setattr', 'slice', 'sorted', 'staticmethod', 'str', 'sum', 'super', 'tuple',
  'type', 'vars', 'zip', '__import__', 'Ellipsis', 'NotImplemented', 'exit', 'quit', 'copyright', 'credits',
  'license',
  'BaseException', 'BaseExceptionGroup', 'Exception', 'ExceptionGroup', 'GeneratorExit', 'KeyboardInterrupt',
  'SystemExit', 'ArithmeticError', 'FloatingPointError', 'OverflowError', 'ZeroDivisionError', 'AssertionError',
  'AttributeError', 'BufferError', 'EOFError', 'ImportError', 'ModuleNotFoundError', 'LookupError', 'IndexError',
  'KeyError', 'MemoryError', 'NameError', 'UnboundLocalError', 'OSError', 'EnvironmentError', 'IOError',
  'WindowsError', 'BlockingIOError', 'ChildProcessError', 'ConnectionError', 'BrokenPipeError',
  'ConnectionAbortedError', 'ConnectionRefusedError', 'ConnectionResetError', 'FileExistsError',
  'FileNotFoundError', 'InterruptedError', 'IsADirectoryError', 'NotADirectoryError', 'PermissionError',
  'ProcessLookupError', 'TimeoutError', 'ReferenceError', 'RuntimeError', 'NotImplementedError',
  'PythonFinalizationError', 'RecursionError', 'StopAsyncIteration', 'StopIteration', 'SyntaxError',
  'IndentationError', 'TabError', 'SystemError', 'TypeError', 'ValueError', 'UnicodeError',
  'UnicodeDecodeError', 'UnicodeEncodeError', 'UnicodeTranslateError',
  'Warning', 'BytesWarning', 'DeprecationWarning', 'EncodingWarning', 'FutureWarning', 'ImportWarning',
  'PendingDeprecationWarning', 'ResourceWarning', 'RuntimeWarning', 'SyntaxWarning', 'UnicodeWarning',
  'UserWarning',
]);

/** An annotation as written. Names are looked up where it stands. */
export type PyTypeNode =
  | { k: 'name'; name: string; args: PyTypeNode[] }
  | { k: 'union' | 'list'; of: PyTypeNode[] }
  | { k: 'none' }
  | { k: 'unread' };

export interface PyParameter { name: string; annotation: number; fallback: number; star: 0 | 1 | 2; keywordOnly: boolean }

export interface PyFunction {
  /** The name's token, or a lambda's `lambda`. */
  at: number;
  name: string;
  parameters: PyParameter[];
  returns: number;
  /** Where each decorator's expression starts, and the names in it: `app.route`. */
  decorators: { at: number; name: string }[];
  async: boolean;
  lambda: boolean;
  /** The class whose body holds it. */
  owner: PyClass | null;
  typeParameters: Map<string, number>;
  /** Where the value of each `return` starts, and of each `yield`; -1 for one of nothing. */
  returned: number[];
  yielded: number[];
  yieldsFrom: boolean;
  scope: number;
}

/** What `self.name = …` in a class's methods, or a class's body, gives an attribute. */
export interface PyAttribute { annotation: number; value: number; kind: 'assign' | 'with' | 'for'; path: number[]; async: boolean; at: number }

export interface PyClass {
  at: number;
  name: string;
  /** Where each base's expression starts. */
  bases: number[];
  decorators: { at: number; name: string }[];
  typeParameters: Map<string, number>;
  scope: number;
  /** What its methods set on their first parameter, by name. */
  attributes: Map<string, PyAttribute[]>;
}

export type PyBinding = { name: string; at: number; block: number; /** Made by a function that says `global`. */ elsewhere?: boolean } & (
  | { kind: 'parameter'; fn: PyFunction; index: number }
  | { kind: 'assign' | 'with' | 'for'; annotation: number; value: number; path: number[]; async: boolean }
  | { kind: 'except'; value: number }
  | { kind: 'import'; module: string; imported: string | null }
  | { kind: 'def'; fn: PyFunction }
  | { kind: 'class'; cls: PyClass }
  | { kind: 'other' }
);

export interface PyScope {
  kind: 'module' | 'class' | 'function' | 'inner';
  parent: number;
  from: number;
  to: number;
  names: Names<PyBinding>;
  fn: PyFunction | null;
  cls: PyClass | null;
  /** Names a `global` or `nonlocal` says are another scope's. */
  others: Set<string> | null;
}

/** A test that holds, or doesn't, from a token of its block on. */
export interface PyTest { from: number; to: number; holds: boolean; since: number }

export interface PyBlock {
  parent: number;
  /** Blocks of one `if … elif … else` or `match` exclude each other. */
  group: number;
  arm: number;
  /** The tests that hold, or don't, in the whole of it; of a `case`, what is matched. */
  tests: PyTest[];
  /** Tests that an `assert` or an `if …: return` settles for what follows it. */
  settled: PyTest[];
  /** Ends by leaving it: `return`, `raise`, `continue`, `break`. */
  leaves: boolean;
  /** Never run: it is under `if False:`. */
  dead: boolean;
}

interface Line { from: number; to: number; indent: number }
const TOKENS = new TokenBuffers();
const NO_TYPE_PARAMETERS: Map<string, number> = new Map();
const NO_PATH: number[] = [];
/** Of each statement, one after the other: its first token, its block and its scope. */
const STATEMENT = 3;

const NAME = /[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*/y;
const NUMBER = /\d[\w.]*|\.\d\w*/y;
const STRING_HEAD = /([rRbBuUfFtT]{0,2})("""|'''|"|')/y;
const OPERATORS = ['**=', '//=', '>>=', '<<=', '...', '->', ':=', '==', '!=', '<=', '>=', '+=', '-=', '*=', '/=', '%=', '@=', '&=', '|=', '^=', '**', '//', '<<', '>>'];
const CLOSERS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const LEAVING = new Set(['return', 'raise', 'continue', 'break']);

export class PySource {
  // (The buffers all files are read into, until this one's tokens are read.)
  starts = TOKENS.starts;
  ends = TOKENS.ends;
  kinds = TOKENS.kinds;
  /** For a bracket, or the quote of a string with expressions: its other end. -1 for other tokens. */
  mate = TOKENS.mate;
  count = 0;
  lineStarts: number[] | Int32Array = [0];
  readonly scopes: PyScope[] = [];
  readonly blocks: PyBlock[] = [];
  readonly functions = new Map<number, PyFunction>();
  readonly classes = new Map<number, PyClass>();
  /** The modules a `from … import *` takes names from, and where. */
  readonly stars: { module: string; at: number }[] = [];
  /** Whether names may be written in several ways: `ｘ` is `x`. */
  private readonly spelled: boolean;
  private lines: Line[] = [];
  private statements: number[] | Int32Array = [];
  /** The scopes of comprehensions and lambdas, in order of their start. */
  private readonly inner: number[] = [];
  private readonly types = new Map<number, { node: PyTypeNode; end: number }>();
  private group = 0;

  /** The declarations in `text`, or null for one this can't follow: unclosed brackets, broken strings. */
  static read(text: string): PySource | null {
    const src = new PySource(text);
    if (!src.lex()) return null;
    src.starts = TOKENS.starts.slice(0, src.count);
    src.ends = TOKENS.ends.slice(0, src.count);
    src.kinds = TOKENS.kinds.slice(0, src.count);
    src.mate = TOKENS.mate.slice(0, src.count);
    src.scopes.push({ kind: 'module', parent: -1, from: 0, to: src.count, names: new Names(), fn: null, cls: null, others: null });
    src.block(-1, 0, 0);
    src.body(0, 0, 0, 0);
    src.statements = Int32Array.from(src.statements);
    src.lines = [];
    src.trim();
    return src;
  }

  /** Give up what the lists took to grow: most of them hold nothing, or one. */
  private trim(): void {
    this.lineStarts = Int32Array.from(this.lineStarts);
    for (const scope of this.scopes) {
      scope.names.trim();
    }
    for (const block of this.blocks) {
      block.tests = exactly(block.tests);
      block.settled = exactly(block.settled);
    }
    for (const fn of this.functions.values()) {
      fn.parameters = exactly(fn.parameters);
      fn.decorators = exactly(fn.decorators);
      fn.returned = exactly(fn.returned);
      fn.yielded = exactly(fn.yielded);
    }
    for (const cls of this.classes.values()) {
      cls.bases = exactly(cls.bases);
      cls.decorators = exactly(cls.decorators);
      for (const [name, set] of cls.attributes) if (set.length > 1) cls.attributes.set(name, exactly(set));
    }
  }

  private constructor(readonly text: string) {
    this.spelled = /[^\x00-\x7f]/.test(text);
  }

  // ---- Tokens -------------------------------------------------------------

  word(i: number): string {
    const word = i >= 0 && i < this.count ? this.text.slice(this.starts[i], this.ends[i]) : '';
    return this.spelled && this.kinds[i] === PY_ID ? word.normalize('NFKC') : word;
  }

  is(i: number, word: string): boolean {
    return i >= 0 && i < this.count && this.ends[i]! - this.starts[i]! === word.length && this.kinds[i]! <= PY_PUNCT && this.text.startsWith(word, this.starts[i]);
  }

  isId(i: number): boolean {
    return this.kinds[i] === PY_ID;
  }

  /** A name that is no keyword. */
  isName(i: number): boolean {
    return this.kinds[i] === PY_ID && !PY_KEYWORDS.has(this.word(i));
  }

  /** The token past the one at `i`, or past its closing bracket. */
  next(i: number): number {
    const mate = this.mate[i]!;
    return mate > i ? mate + 1 : i + 1;
  }

  line(i: number): number {
    const at = this.starts[i] ?? this.text.length;
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid]! <= at) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  /** The first token at or after an offset. */
  tokenAt(offset: number): number {
    let lo = 0;
    let hi = this.count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.starts[mid]! < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** What a plain string says, or null for another token. */
  stringAt(i: number): string | null {
    if (this.kinds[i] !== PY_STRING) return null;
    const word = this.word(i);
    STRING_HEAD.lastIndex = 0;
    const head = STRING_HEAD.exec(word)!;
    return word.slice(head[0].length, word.length - head[2]!.length);
  }

  private push(kind: number, start: number, end: number): number {
    const at = TOKENS.push(kind, start, end, -1);
    if (this.starts !== TOKENS.starts) ({ starts: this.starts, ends: this.ends, kinds: this.kinds, mate: this.mate } = TOKENS);
    this.count = TOKENS.count;
    return at;
  }

  private lex(): boolean {
    TOKENS.count = 0;
    const { text } = this;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) (this.lineStarts as number[]).push(i + 1);
    const open: number[] = [];
    let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    let first = 0;
    let indent = 0;
    let fresh = true;
    while (i < text.length) {
      if (fresh) {
        indent = 0;
        while (text[i] === ' ' || text[i] === '\t' || text[i] === '\f') {
          indent = text[i] === '\t' ? (indent | 7) + 1 : text[i] === ' ' ? indent + 1 : 0;
          i++;
        }
        first = this.count;
        fresh = false;
        continue;
      }
      const c = text[i]!;
      if (c === '\n') {
        if (open.length === 0) {
          if (this.count > first) {
            this.lines.push({ from: first, to: this.count, indent });
            // (What begins the next line goes on with nothing of this one: `@app.route` is no product.)
            this.push(PY_END, i, i);
          }
          fresh = true;
        }
        i++;
      } else if (c === ' ' || c === '\t' || c === '\r' || c === '\f') {
        i++;
      } else if (c === '#') {
        const end = text.indexOf('\n', i);
        i = end < 0 ? text.length : end;
      } else if (c === '\\') {
        i += text[i + 1] === '\r' ? 3 : 2;
      } else {
        i = this.token(i, open);
        if (i < 0) return false;
      }
    }
    if (open.length > 0) return false;
    if (this.count > first) this.lines.push({ from: first, to: this.count, indent });
    return true;
  }

  /** Read one token at `i`, a string with all in it; the offset past it, or -1. */
  private token(i: number, open: number[]): number {
    const { text } = this;
    STRING_HEAD.lastIndex = i;
    const head = STRING_HEAD.exec(text);
    if (head) return this.string(i, head[1]!, head[2]!, open);
    NAME.lastIndex = i;
    const name = NAME.exec(text);
    if (name) {
      this.push(PY_ID, i, i + name[0].length);
      return i + name[0].length;
    }
    NUMBER.lastIndex = i;
    const number = NUMBER.exec(text);
    if (number) {
      this.push(PY_NUMBER, i, i + number[0].length);
      return i + number[0].length;
    }
    const c = text[i]!;
    if (CLOSERS[c]) {
      open.push(this.push(PY_PUNCT, i, i + 1));
      return i + 1;
    }
    if (c === ')' || c === ']' || c === '}') {
      const from = open.pop();
      if (from === undefined || CLOSERS[this.word(from)] !== c) return -1;
      const at = this.push(PY_PUNCT, i, i + 1);
      this.mate[at] = from;
      this.mate[from] = at;
      return i + 1;
    }
    const operator = OPERATORS.find((o) => text.startsWith(o, i)) ?? c;
    this.push(PY_PUNCT, i, i + operator.length);
    return i + operator.length;
  }

  private string(i: number, prefix: string, quote: string, open: number[]): number {
    const { text } = this;
    const from = i + prefix.length + quote.length;
    if (!/[fFtT]/.test(prefix)) {
      const end = this.stringEnd(from, quote);
      if (end < 0) return -1;
      this.push(PY_STRING, i, end);
      return end;
    }
    const opening = this.push(PY_FSTRING, i, from);
    for (let at = from; at < text.length;) {
      if (text.startsWith(quote, at)) {
        const closing = this.push(PY_FSTRING, at, at + quote.length);
        this.mate[closing] = opening;
        this.mate[opening] = closing;
        return at + quote.length;
      }
      const c = text[at]!;
      if (c === '\\') {
        // `\N{DASH}` is a character; any other `\{` is a backslash, and a field.
        const named = text.startsWith('N{', at + 1) && !/[rR]/.test(prefix) ? text.indexOf('}', at) : -1;
        at = named > 0 ? named + 1 : at + (text[at + 1] === '{' ? 1 : 2);
      } else if (c === '\n' && quote.length === 1) {
        return -1;
      } else if (c === '{' && text[at + 1] === '{') {
        at += 2;
      } else if (c === '{') {
        at = this.field(at, open);
        if (at < 0) return -1;
      } else {
        at++;
      }
    }
    return -1;
  }

  /** An expression in the braces of a string, and its format: `{value!r:>{width}}`. */
  private field(i: number, open: number[]): number {
    const { text } = this;
    const depth = open.length;
    open.push(this.push(PY_PUNCT, i, i + 1));
    let at = i + 1;
    while (at < text.length) {
      const c = text[at]!;
      if (/\s/.test(c)) {
        at++;
      } else if (open.length === depth + 1 && (c === ':' || (c === '!' && text[at + 1] !== '=')) && !this.lambdaOpen(open[depth]!)) {
        // The format: text, and fields of its own.
        for (at++; at < text.length && text[at] !== '}';) {
          if (text[at] === '{') {
            at = this.field(at, open);
            if (at < 0) return -1;
          } else {
            at++;
          }
        }
      } else {
        at = this.token(at, open);
        if (at < 0) return -1;
        if (open.length === depth) return at;
      }
    }
    return -1;
  }

  private lambdaOpen(from: number): boolean {
    for (let i = from + 1; i < this.count; i++) if (this.is(i, 'lambda')) return !this.is(this.count - 1, ':');
    return false;
  }

  private stringEnd(from: number, quote: string): number {
    const { text } = this;
    for (let i = from; i < text.length; i++) {
      const c = text[i]!;
      if (c === '\\') i++;
      else if (c === '\n' && quote.length === 1) return -1;
      else if (c === quote[0] && text.startsWith(quote, i)) return i + quote.length;
    }
    return -1;
  }

  // ---- Statements ---------------------------------------------------------

  private block(parent: number, group: number, arm: number, tests: PyTest[] = []): number {
    this.blocks.push({ parent, group, arm, tests, settled: [], leaves: false, dead: parent >= 0 && this.blocks[parent]!.dead });
    return this.blocks.length - 1;
  }

  /** Read the lines from `at` on that stand at `indent` or deeper; the line past them. */
  private body(at: number, indent: number, scope: number, block: number): number {
    let chain: { group: number; arm: number; tests: PyTest[] } | null = null;
    let decorators: { at: number; name: string }[] = [];
    while (at < this.lines.length && this.lines[at]!.indent >= indent) {
      const line = this.lines[at]!;
      const word = this.word(line.from);
      if (word === '@') {
        let name = this.word(line.from + 1);
        for (let i = line.from + 2; this.is(i, '.'); i += 2) name += `.${this.word(i + 1)}`;
        decorators.push({ at: line.from + 1, name });
        this.statement(line.from, line.to, scope, block);
        at++;
        continue;
      }
      const colon = this.headEnd(line);
      if (colon < 0) {
        this.simple(line.from, line.to, scope, block);
        chain = null;
        at++;
        continue;
      }
      const from = word === 'async' ? line.from + 1 : line.from;
      const head = this.word(from);
      const test: PyTest = { from: from + 1, to: colon, holds: true, since: colon };
      let inScope = scope;
      let inBlock: number;
      (this.statements as number[]).push(line.from, block, scope);
      switch (head) {
        case 'def': {
          const fn = this.definition(from + 1, colon, scope, block, decorators, word === 'async');
          inScope = fn.scope;
          inBlock = this.block(block, 0, 0);
          break;
        }
        case 'class': {
          const cls = this.classFrom(from + 1, scope, block, decorators);
          inScope = cls.scope;
          inBlock = this.block(block, 0, 0);
          break;
        }
        case 'if':
          chain = { group: ++this.group, arm: 0, tests: [] };
          // `if True:` is no choice.
          inBlock = colon === from + 2 && this.is(from + 1, 'True') ? block : this.block(block, chain.group, 0, [test]);
          if (colon === from + 2 && this.is(from + 1, 'False')) this.blocks[inBlock]!.dead = true;
          break;
        case 'elif':
        case 'else': {
          const last = chain?.tests.at(-1);
          if (chain && last && this.blocks.at(-1)) chain.arm++;
          inBlock = this.block(block, chain?.group ?? 0, chain?.arm ?? 0, [...(chain?.tests.map((t) => ({ ...t, holds: false })) ?? []), ...(head === 'elif' ? [test] : [])]);
          break;
        }
        case 'case':
          inBlock = this.block(block, chain?.group ?? 0, chain ? ++chain.arm : 0);
          for (let i = from + 1; i < colon; i++) if (this.isName(i) && !this.is(i - 1, '.') && !this.is(i + 1, '.') && !this.is(i + 1, '(') && !this.is(i + 1, '=')) this.bind(scope, { kind: 'other', name: this.word(i), at: i, block: inBlock });
          break;
        case 'match':
          chain = null;
          inBlock = block;
          break;
        default:
          inBlock = this.block(block, 0, 0, head === 'while' ? [test] : []);
          this.header(head, from, colon, scope, inBlock, word === 'async');
      }
      if (head === 'if' || head === 'elif') chain?.tests.push(test);
      else if (head !== 'else' && head !== 'case') chain = null;
      decorators = [];
      this.expressions(from, colon, scope, block);
      if (colon + 1 < line.to) {
        this.simple(colon + 1, line.to, inScope, inBlock);
        at++;
      } else if (head === 'match') {
        // The `case`s are arms of one choice.
        chain = { group: ++this.group, arm: 0, tests: [] };
        const inside = at + 1;
        at = inside < this.lines.length && this.lines[inside]!.indent > line.indent ? this.cases(inside, this.lines[inside]!.indent, scope, block, test) : inside;
        chain = null;
      } else {
        const inside = at + 1;
        at = inside < this.lines.length && this.lines[inside]!.indent > line.indent ? this.body(inside, this.lines[inside]!.indent, inScope, inBlock) : inside;
      }
      const end = at < this.lines.length ? this.lines[at]!.from : this.count;
      if (inScope !== scope) this.scopes[inScope]!.to = end;
      if (head === 'if' && this.blocks[inBlock]!.leaves && !(at < this.lines.length && this.lines[at]!.indent === line.indent && (this.is(this.lines[at]!.from, 'elif') || this.is(this.lines[at]!.from, 'else')))) {
        this.blocks[block]!.settled.push({ ...test, holds: false, since: end });
      }
    }
    return at;
  }

  private cases(at: number, indent: number, scope: number, block: number, subject: PyTest): number {
    const group = ++this.group;
    let arm = 0;
    while (at < this.lines.length && this.lines[at]!.indent >= indent) {
      const before = this.blocks.length;
      const next = this.body(at, this.lines[at]!.indent, scope, block);
      for (let b = before; b < this.blocks.length; b++) if (this.blocks[b]!.parent === block) Object.assign(this.blocks[b]!, { group, arm: arm++, tests: [subject] });
      at = Math.max(next, at + 1);
    }
    return at;
  }

  /** The `:` that ends the head of a compound statement, or -1 for a simple one. */
  private headEnd(line: Line): number {
    const word = this.word(line.from);
    const compound = ['if', 'elif', 'else', 'for', 'while', 'with', 'try', 'except', 'finally', 'def', 'class', 'async'].includes(word);
    if (!compound && !((word === 'match' || word === 'case') && this.is(line.to - 1, ':') && !this.is(line.from + 1, '=') && !this.is(line.from + 1, '.'))) return -1;
    let lambdas = 0;
    for (let i = line.from; i < line.to; i = this.next(i)) {
      if (this.is(i, 'lambda')) lambdas++;
      else if (this.is(i, ':') && lambdas-- === 0) return i;
    }
    return -1;
  }

  private statement(from: number, to: number, scope: number, block: number): void {
    (this.statements as number[]).push(from, block, scope);
    this.expressions(from, to, scope, block);
  }

  /** The simple statements of a line, `a = 1; b = 2`. */
  private simple(from: number, to: number, scope: number, block: number): void {
    for (let at = from; at < to;) {
      let end = at;
      while (end < to && !this.is(end, ';')) end = this.next(end);
      this.one(at, end, scope, block);
      at = end + 1;
    }
  }

  private one(from: number, to: number, scope: number, block: number): void {
    if (from >= to) return;
    this.statement(from, to, scope, block);
    const word = this.word(from);
    if (LEAVING.has(word)) this.blocks[block]!.leaves = true;
    switch (word) {
      case 'import':
        for (let i = from + 1; i < to; i++) {
          const at = i;
          let module = this.word(i);
          for (i++; this.is(i, '.'); i += 2) module += `.${this.word(i + 1)}`;
          if (this.is(i, 'as')) {
            this.bind(scope, { kind: 'import', name: this.word(i + 1), at: i + 1, block, module, imported: null });
            i += 2;
          } else {
            this.bind(scope, { kind: 'import', name: module.split('.')[0]!, at, block, module: module.split('.')[0]!, imported: null });
          }
        }
        return;
      case 'from': {
        let module = '';
        let i = from + 1;
        for (; i < to && !this.is(i, 'import'); i++) module += this.word(i);
        i++;
        if (this.is(i, '(')) i++;
        if (this.is(i, '*')) {
          this.stars.push({ module, at: i });
          return;
        }
        for (; i < to && this.isId(i); i++) {
          const at = this.is(i + 1, 'as') ? i + 2 : i;
          this.bind(scope, { kind: 'import', name: this.word(at), at, block, module, imported: this.word(i) });
          i = at + 1;
        }
        return;
      }
      case 'return': {
        const fn = this.functionOf(scope);
        if (fn) fn.returned.push(from + 1 < to ? from + 1 : -1);
        return;
      }
      case 'global':
      case 'nonlocal':
        for (let i = from + 1; i < to; i++) if (this.isId(i)) (this.scopes[scope]!.others ??= new Set()).add(this.word(i));
        return;
      case 'assert':
        this.blocks[block]!.settled.push({ from: from + 1, to: this.topLevel(from + 1, to, ',') ?? to, holds: true, since: to });
        return;
      case 'type':
        // `type Name = …`
        if (this.isName(from + 1) && (this.is(from + 2, '=') || this.is(from + 2, '['))) {
          const equals = this.topLevel(from + 2, to, '=');
          if (equals !== undefined) this.bind(scope, { kind: 'assign', name: this.word(from + 1), at: from + 1, block, annotation: -1, value: equals + 1, path: NO_PATH, async: false });
          return;
        }
    }
    if (PY_KEYWORDS.has(word) && word !== 'await') return;
    const colon = this.topLevel(from, to, ':');
    const annotated = colon !== undefined && !this.startsLambda(from, colon);
    const targets: number[] = [from];
    let value = -1;
    for (let i = annotated ? colon : from; i < to; i = this.next(i)) {
      if (!this.is(i, '=')) continue;
      if (value >= 0) targets.push(value);
      value = i + 1;
    }
    if (value < 0 && !annotated) return;
    for (const target of targets) this.target(target, annotated ? colon : this.topLevel(target, to, '=') ?? to, scope, { kind: 'assign', block, annotation: annotated ? colon + 1 : -1, value, async: false }, NO_PATH);
  }

  private startsLambda(from: number, to: number): boolean {
    for (let i = from; i < to; i = this.next(i)) if (this.is(i, 'lambda')) return true;
    return false;
  }

  private topLevel(from: number, to: number, word: string): number | undefined {
    for (let i = from; i < to; i = this.next(i)) if (this.is(i, word)) return i;
    return undefined;
  }

  /** Bind what an assignment, a loop or a `with` writes to: names, `self.name`, and those in a tuple. */
  private target(
    from: number, to: number, scope: number, made: { kind: 'assign' | 'with' | 'for'; block: number; annotation: number; value: number; async: boolean }, path: number[],
  ): void {
    if (from >= to) return;
    if (this.topLevel(from, to, ',') !== undefined) {
      let index = 0;
      for (let at = from; at < to; index++) {
        const end = this.topLevel(at, to, ',') ?? to;
        // (`first, *rest = …`: what stands after the rest isn't followed.)
        if (this.is(at, '*')) return this.target(at + 1, end, scope, { ...made, value: -1 }, NO_PATH);
        this.target(at, end, scope, made, [...path, index]);
        at = end + 1;
      }
      return;
    }
    if ((this.is(from, '(') || this.is(from, '[')) && this.next(from) === to) return this.target(from + 1, to - 1, scope, made, this.is(to - 2, ',') ? path : path);
    if (this.isName(from) && from + 1 === to) {
      this.bind(scope, { ...made, name: this.word(from), at: from, path });
    } else if (this.isName(from) && this.is(from + 1, '.') && this.isId(from + 2) && from + 3 === to) {
      const fn = this.functionOf(scope);
      if (!fn?.owner || fn.parameters[0]?.name !== this.word(from)) return;
      const name = this.word(from + 2);
      const attribute: PyAttribute = { kind: made.kind, annotation: made.annotation, value: made.value, path, async: made.async, at: from + 2 };
      const known = fn.owner.attributes.get(name);
      if (known) known.push(attribute); else fn.owner.attributes.set(name, [attribute]);
    }
  }

  private functionOf(scope: number): PyFunction | null {
    let s = scope;
    while (s >= 0 && this.scopes[s]!.kind === 'inner') s = this.scopes[s]!.parent;
    return s >= 0 ? this.scopes[s]!.fn : null;
  }

  private bind(scope: number, binding: PyBinding): void {
    if (this.blocks[binding.block]!.dead) return;
    let s = scope;
    if (this.scopes[s]!.others?.has(binding.name)) {
      while (this.scopes[s]!.parent >= 0 && (s === scope || !this.scopes[s]!.names.has(binding.name))) s = this.scopes[s]!.parent;
      binding.elsewhere = true;
    }
    this.scopes[s]!.names.add(binding);
  }

  /** What the head of a `for`, a `with` or an `except` binds. */
  private header(head: string, from: number, colon: number, scope: number, block: number, isAsync: boolean): void {
    if (head === 'for') {
      const within = this.topLevel(from + 1, colon, 'in');
      if (within !== undefined) this.target(from + 1, within, scope, { kind: 'for', block, annotation: -1, value: within + 1, async: isAsync }, NO_PATH);
    } else if (head === 'with') {
      // (`with (open(a) as x, open(b) as y):`)
      const wrapped = this.is(from + 1, '(') && this.next(from + 1) === colon && this.topLevel(from + 2, colon - 1, 'as') !== undefined;
      const end = wrapped ? colon - 1 : colon;
      for (let at = wrapped ? from + 2 : from + 1; at < end;) {
        const past = this.topLevel(at, end, ',') ?? end;
        const as = this.topLevel(at, past, 'as');
        if (as !== undefined) this.target(as + 1, past, scope, { kind: 'with', block, annotation: -1, value: at, async: isAsync }, NO_PATH);
        at = past + 1;
      }
    } else if (head === 'except') {
      const as = this.topLevel(from + 1, colon, 'as');
      if (as !== undefined) this.bind(scope, { kind: 'except', name: this.word(as + 1), at: as + 1, block, value: this.is(from + 1, '*') ? -1 : from + 1 });
    }
  }

  private typeParameters(at: number): Map<string, number> {
    if (!this.is(at, '[')) return NO_TYPE_PARAMETERS;
    const out = new Map<string, number>();
    for (let i = at + 1; i < this.mate[at]!;) {
      while (this.is(i, '*') || this.is(i, '**')) i++;
      out.set(this.word(i), this.is(i + 1, ':') ? i + 2 : -1);
      i = (this.topLevel(i, this.mate[at]!, ',') ?? this.mate[at]!) + 1;
    }
    return out;
  }

  private definition(at: number, colon: number, scope: number, block: number, decorators: PyFunction['decorators'], isAsync: boolean): PyFunction {
    const typeParameters = this.typeParameters(at + 1);
    const list = this.is(at + 1, '[') ? this.next(at + 1) : at + 1;
    const close = this.is(list, '(') ? this.mate[list]! : list;
    const fn: PyFunction = {
      at, name: this.word(at), parameters: this.is(list, '(') ? this.parameters(list + 1, close) : [], returns: this.is(close + 1, '->') ? close + 2 : -1,
      decorators, async: isAsync, lambda: false, owner: this.scopes[scope]!.cls, typeParameters, returned: [], yielded: [], yieldsFrom: false, scope: this.scopes.length,
    };
    this.functions.set(at, fn);
    this.scopes.push({ kind: 'function', parent: scope, from: colon + 1, to: this.count, names: new Names(), fn, cls: null, others: null });
    this.bind(scope, { kind: 'def', name: fn.name, at, block, fn });
    fn.parameters.forEach((p, index) => this.bind(fn.scope, { kind: 'parameter', name: p.name, at, block, fn, index }));
    return fn;
  }

  private parameters(from: number, to: number): PyParameter[] {
    const out: PyParameter[] = [];
    let keywordOnly = false;
    for (let at = from; at < to;) {
      const end = this.topLevelPastLambda(at, to);
      const star = this.is(at, '**') ? 2 : this.is(at, '*') ? 1 : 0;
      const name = star > 0 ? at + 1 : at;
      if (this.isId(name) && name < end) {
        const annotation = name + 1 < end && this.is(name + 1, ':') ? name + 2 : -1;
        const equals = this.topLevel(name + 1, end, '=');
        out.push({ name: this.word(name), annotation, fallback: equals === undefined ? -1 : equals + 1, star, keywordOnly: keywordOnly && star !== 2 });
      }
      if (star === 1) keywordOnly = true;
      at = end + 1;
    }
    return out;
  }

  /** The `,` after a parameter, or the end of the list; not one of a `lambda a, b: …` it defaults to. */
  private topLevelPastLambda(from: number, to: number): number {
    let lambda = false;
    for (let i = from; i < to; i = this.next(i)) {
      if (this.is(i, 'lambda')) lambda = true;
      else if (lambda && this.is(i, ':')) lambda = false;
      else if (!lambda && (this.is(i, ',') || this.is(i, ')') || this.is(i, ']') || this.is(i, '}'))) return i;
    }
    return to;
  }

  /** The `:` between a `lambda`'s parameters and its body, past those of lambdas they default to; -1 for none. */
  private lambdaColon(from: number, to: number): number {
    let lambdas = 0;
    for (let i = from; i < to; i = this.next(i)) {
      if (this.is(i, 'lambda')) lambdas++;
      else if (this.is(i, ':') && --lambdas === 0) return i;
    }
    return -1;
  }

  private classFrom(at: number, scope: number, block: number, decorators: PyClass['decorators']): PyClass {
    const typeParameters = this.typeParameters(at + 1);
    const list = this.is(at + 1, '[') ? this.next(at + 1) : at + 1;
    const bases: number[] = [];
    if (this.is(list, '(')) {
      for (let i = list + 1; i < this.mate[list]!;) {
        const end = this.topLevel(i, this.mate[list]!, ',') ?? this.mate[list]!;
        if (!(this.isId(i) && this.is(i + 1, '=')) && !this.is(i, '*') && !this.is(i, '**')) bases.push(i);
        i = end + 1;
      }
    }
    const cls: PyClass = { at, name: this.word(at), bases, decorators, typeParameters, scope: this.scopes.length, attributes: new Map() };
    this.classes.set(at, cls);
    this.scopes.push({ kind: 'class', parent: scope, from: at + 1, to: this.count, names: new Names(), fn: null, cls, others: null });
    this.bind(scope, { kind: 'class', name: cls.name, at, block, cls });
    return cls;
  }

  // ---- What binds names inside an expression ------------------------------

  /** Find the comprehensions, lambdas, `:=` and `yield`s between two tokens. */
  private expressions(from: number, to: number, scope: number, block: number): void {
    for (let i = from; i < to; i++) {
      if (this.kinds[i] === PY_PUNCT) {
        if (this.mate[i]! > i) {
          const loop = this.topLevel(i + 1, this.mate[i]!, 'for');
          if (loop !== undefined) {
            const close = this.mate[i]!;
            const inner = this.innerScope(scope, i + 1, close, null);
            this.loops(loop, close, inner, block);
            this.expressions(i + 1, close, inner, block);
            i = close;
          }
        } else if (this.is(i, ':=') && this.isName(i - 1)) {
          let s = scope;
          while (this.scopes[s]!.kind === 'inner' && !this.scopes[s]!.fn) s = this.scopes[s]!.parent;
          this.bind(s, { kind: 'assign', name: this.word(i - 1), at: i - 1, block, annotation: -1, value: i + 1, path: NO_PATH, async: false });
        }
      } else if (this.kinds[i] === PY_ID) {
        if (this.is(i, 'lambda')) {
          const colon = this.lambdaColon(i, to);
          if (colon < 0) continue;
          const end = this.topLevelPastLambda(colon + 1, to);
          const fn: PyFunction = {
            at: i, name: '', parameters: this.parameters(i + 1, colon), returns: -1, decorators: [], async: false, lambda: true, owner: null,
            typeParameters: NO_TYPE_PARAMETERS, returned: [colon + 1], yielded: [], yieldsFrom: false, scope: this.scopes.length,
          };
          this.functions.set(i, fn);
          const inner = this.innerScope(scope, i + 1, end, fn);
          fn.parameters.forEach((p, index) => this.bind(inner, { kind: 'parameter', name: p.name, at: i, block, fn, index }));
          this.expressions(i + 1, end, inner, block);
          i = end - 1;
        } else if (this.is(i, 'yield')) {
          const fn = this.functionOf(scope);
          if (!fn) continue;
          if (this.is(i + 1, 'from')) fn.yieldsFrom = true;
          fn.yielded.push(this.is(i + 1, 'from') ? i + 2 : i + 1 < to && !this.is(i + 1, ')') ? i + 1 : -1);
        }
      }
    }
  }

  private innerScope(parent: number, from: number, to: number, fn: PyFunction | null): number {
    this.scopes.push({ kind: 'inner', parent, from, to, names: new Names(), fn, cls: null, others: null });
    this.inner.push(this.scopes.length - 1);
    return this.scopes.length - 1;
  }

  private loops(at: number, close: number, scope: number, block: number): void {
    for (let i: number | undefined = at; i !== undefined && i < close; i = this.topLevel(i + 1, close, 'for')) {
      const within = this.topLevel(i + 1, close, 'in');
      if (within === undefined) return;
      this.target(i + 1, within, scope, { kind: 'for', block, annotation: -1, value: within + 1, async: this.is(i - 1, 'async') }, NO_PATH);
    }
  }

  // ---- Where a token stands -----------------------------------------------

  /** Where what is kept of the statement around a token begins. */
  private statementAt(i: number): number {
    let lo = 0;
    let hi = this.statements.length / STATEMENT - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.statements[mid * STATEMENT]! <= i) lo = mid;
      else hi = mid - 1;
    }
    return lo * STATEMENT;
  }

  /** The first token of the statement around one. */
  statementStart(i: number): number {
    return this.statements[this.statementAt(i)] ?? 0;
  }

  blockAt(i: number): number {
    return this.statements[this.statementAt(i) + 1] ?? 0;
  }

  /** The innermost scope around a token: a comprehension's or a lambda's, or that of the body it stands in. */
  scopeAt(i: number): number {
    let lo = 0;
    let hi = this.inner.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.scopes[this.inner[mid]!]!.from <= i) lo = mid + 1;
      else hi = mid;
    }
    for (let s = this.inner[lo - 1] ?? -1; s >= 0 && this.scopes[s]!.kind === 'inner'; s = this.scopes[s]!.parent) if (this.scopes[s]!.to > i) return s;
    return this.statements[this.statementAt(i) + 2] ?? 0;
  }

  /** What `name` is bound to where a token stands, and in which scope; `above`: in the scopes around that one only. */
  lookup(name: string, at: number, above = -1): { scope: number; bindings: PyBinding[] } | null {
    let own = above < 0;
    for (let s = above < 0 ? this.scopeAt(at) : this.scopes[above]!.parent; s >= 0; s = this.scopes[s]!.parent) {
      const scope = this.scopes[s]!;
      const made = scope.fn ?? scope.cls;
      if (made?.typeParameters.has(name) && !scope.names.has(name)) return { scope: s, bindings: [{ kind: 'other', name, at: made.at, block: 0 }] };
      // A class's names aren't seen from its methods.
      if (scope.kind === 'class' && !own) continue;
      if (scope.kind !== 'inner') own = false;
      const bindings = scope.names.get(name);
      if (bindings && bindings.length > 0) return { scope: s, bindings };
    }
    return null;
  }

  /** The function or module around a token, past comprehensions and lambdas. */
  bodyAt(at: number): number {
    let s = this.scopeAt(at);
    while (this.scopes[s]!.kind === 'inner') s = this.scopes[s]!.parent;
    return s;
  }

  /** Whether `inner` is `outer` or inside it. */
  within(inner: number, outer: number): boolean {
    for (let b = inner; b >= 0; b = this.blocks[b]!.parent) if (b === outer) return true;
    return false;
  }

  /** Whether only one of two blocks runs: two arms of one `if`. */
  exclusive(a: number, b: number): boolean {
    const arms = new Map<number, number>();
    for (let x = a; x >= 0; x = this.blocks[x]!.parent) if (this.blocks[x]!.group > 0) arms.set(this.blocks[x]!.group, this.blocks[x]!.arm);
    for (let x = b; x >= 0; x = this.blocks[x]!.parent) {
      const arm = arms.get(this.blocks[x]!.group);
      if (arm !== undefined && arm !== this.blocks[x]!.arm) return true;
    }
    return false;
  }

  // ---- Annotations --------------------------------------------------------

  /** The annotation at `i`. */
  typeAt(i: number): PyTypeNode {
    return this.typeFrom(i).node;
  }

  private typeFrom(i: number): { node: PyTypeNode; end: number } {
    const known = this.types.get(i);
    if (known) return known;
    this.types.set(i, { node: { k: 'unread' }, end: i + 1 });
    const parts: PyTypeNode[] = [];
    let at = i;
    while (true) {
      const part = this.typePart(at);
      parts.push(part.node);
      at = part.end;
      if (!this.is(at, '|')) break;
      at++;
    }
    const read = { node: parts.length === 1 ? parts[0]! : { k: 'union' as const, of: parts }, end: at };
    this.types.set(i, read);
    return read;
  }

  private typePart(i: number): { node: PyTypeNode; end: number } {
    const text = this.stringAt(i);
    if (text !== null) {
      const inner = text.length < 400 ? PySource.read(text.trim()) : null;
      return { node: inner && inner.count > 0 ? inner.typeAt(0) : { k: 'unread' }, end: i + 1 };
    }
    if (this.is(i, 'None')) return { node: { k: 'none' }, end: i + 1 };
    if (this.is(i, '(')) return { node: this.typeAt(i + 1), end: this.next(i) };
    if (this.is(i, '[')) return { node: { k: 'list', of: this.typeList(i) }, end: this.next(i) };
    if (this.is(i, '*')) return this.typePart(i + 1);
    if (!this.isName(i)) return { node: { k: 'unread' }, end: this.next(i) };
    let name = this.word(i);
    let at = i + 1;
    for (; this.is(at, '.') && this.isId(at + 1); at += 2) name += `.${this.word(at + 1)}`;
    if (!this.is(at, '[')) return { node: { k: 'name', name, args: [] }, end: at };
    return { node: { k: 'name', name, args: this.typeList(at) }, end: this.next(at) };
  }

  private typeList(open: number): PyTypeNode[] {
    const out: PyTypeNode[] = [];
    for (let at = open + 1; at < this.mate[open]!;) {
      out.push(this.typeAt(at));
      at = (this.topLevel(at, this.mate[open]!, ',') ?? this.mate[open]!) + 1;
    }
    return out;
  }
}
