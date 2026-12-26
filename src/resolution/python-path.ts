/**
 * The folders a Python file puts on `sys.path` itself (#3855).
 *
 * `sys.path.insert(0, str(Path(__file__).parent / "scripts"))` says where the
 * file's own imports come from, and nothing else in the tree does: a
 * `scripts/` folder with no `__init__.py` is no root ({@link
 * resolvePythonModule}). Only a folder that follows from where the file is
 * counts, so the expression is evaluated from `__file__`, through the calls of
 * `pathlib` and `os.path` that people write there and the names the file binds
 * once, at module level (`HERE`, `ROOT`). A path that rests on the working
 * directory, an argument, a loop or an absolute literal names no folder.
 *
 * The file is read as tokens, once: which text is a string, where a statement
 * ends and what it binds don't follow lines (a string continued by a
 * backslash, a tuple target over three lines, `if x: LIB, y = two()`).
 */
import type { ResolutionContext } from './types';

/**
 * A value of such an expression: a literal, or a path in the repo by its
 * segments. A path stays as written, `..` and all, until something collapses
 * it, as `dirname(join(HERE, '..'))` is `HERE`, not the folder two above. A
 * `Path` has `/` and `.parent` and drops `.` segments; a string doesn't.
 */
type PathValue = { literal: string } | { segments: string[]; isPath: boolean };

/** How deep an expression, with the names it reads, is followed. */
const MAX_DEPTH = 24;

const SYS_PATH_CALL = /\.\s*path\s*\.\s*(?:insert|append)\b/;

/** What a file adds to `sys.path`, each folder once ('' is the top of the repo), and what it imports. */
interface OwnPath {
  folders: readonly string[];
  /** Every absolute import, in any scope: `a.b` for `import a.b`, `m` and `m.n` for `from m import n`. */
  imports: readonly string[];
}

const NO_PATH: OwnPath = { folders: [], imports: [] };
const pathsByFile = new WeakMap<ResolutionContext, Map<string, OwnPath>>();
/** The imports only the importer's own path answers: `file\0module`. */
const ownAnswers = new WeakMap<ResolutionContext, Set<string>>();

/** Drop the memo of a context (see `clearImportResolverMemos`). */
export function clearPythonPathMemos(context: ResolutionContext): void {
  pathsByFile.delete(context);
  ownAnswers.delete(context);
}

/** Say that no root answered `module` in `filePath`, and the file's own path did. */
export function noteOwnPathAnswer(module: string, filePath: string, context: ResolutionContext): void {
  let noted = ownAnswers.get(context);
  if (!noted) ownAnswers.set(context, (noted = new Set()));
  noted.add(`${filePath}\0${module}`);
}

/** Whether `import module` in `filePath` finds the module on the file's own path, and at no root. */
export function onlyOwnPathAnswers(module: string, filePath: string, context: ResolutionContext): boolean {
  return !!context.resolveModuleFile?.(module, filePath, 'python') && !!ownAnswers.get(context)?.has(`${filePath}\0${module}`);
}

/** What `filePath` adds to its own `sys.path`, and what it imports where it adds anything. */
export function pythonOwnPath(filePath: string, context: ResolutionContext): OwnPath {
  let memo = pathsByFile.get(context);
  if (!memo) pathsByFile.set(context, (memo = new Map()));
  let own = memo.get(filePath);
  if (!own) {
    const text = context.readFile(filePath);
    own = text?.includes('sys') ? ownPathOf(text, filePath.replace(/\\/g, '/')) : NO_PATH;
    memo.set(filePath, own);
  }
  return own;
}

/** Whether `import module` in `filePath` finds the module in a folder the file puts on `sys.path` itself. */
export function isModuleOnOwnPath(module: string, filePath: string, context: ResolutionContext): boolean {
  const { folders } = pythonOwnPath(filePath, context);
  if (folders.length === 0) return false;
  const file = context.resolveModuleFile?.(module, filePath, 'python');
  if (!file) return false;
  const below = module.replace(/\./g, '/');
  return folders.some((folder) => {
    const base = folder ? `${folder}/${below}` : below;
    return file === `${base}.py` || file === `${base}/__init__.py`;
  });
}

/** The folders the text of the file at `filePath` adds to `sys.path`. Exported for the tests. */
export function sysPathFolders(text: string, filePath: string): string[] {
  return [...ownPathOf(text, filePath).folders];
}

function ownPathOf(text: string, filePath: string): OwnPath {
  if (!SYS_PATH_CALL.test(text)) return NO_PATH;
  const tokens = pythonTokens(text);
  const names = boundNames(tokens);
  const folders = [...new Set(new PathReader(tokens, names, filePath).folders())];
  return folders.length > 0 ? { folders, imports: [...names.imports] } : NO_PATH;
}

const enum Kind { Name, Number, Text, Op, End }

/** A file's tokens. An `End` is the end of a line that ends a statement; comments and blanks are none. */
interface Tokens {
  kinds: Kind[];
  texts: string[];
  /** Whether the token is the first of its line, at the margin. */
  atMargin: boolean[];
}

const BLANK = /(?:[^\S\n]+|\\\r?\n|#[^\n]*)+/y;
// Outside a string and a comment, what is not ASCII is part of a name.
const NAME = /[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*/y;
const NUMBER = /\d\w*/y;
const QUOTE = /"""|'''|"|'/y;
const OP = /\*\*=|\/\/=|>>=|<<=|:=|==|!=|<=|>=|->|[-+*/%@&|^]=|\*\*|\/\/|[^]/y;
const TEXT_PREFIX = /^(?:[rbuft]|[rbft][rbft])$/i;

function matchAt(pattern: RegExp, text: string, at: number): string | null {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? null;
}

/**
 * Past the string whose quotes start at `at`. One quote ends at its line's
 * end, if nothing closed it. An f-string's `{…}` is code: a quote in it opens
 * a string of its own, also the quote around it (Python 3.12), up to the `:`
 * of its format (`{x:'>8}`), which is text with fields of its own.
 */
function endOfText(text: string, at: number, quote: string, formatted: boolean): number {
  interface Open { quote: string; formatted: boolean; fields: Array<{ brackets: number; format: boolean }> }
  // Innermost last, and so are the fields of each.
  const open: Open[] = [{ quote, formatted, fields: [] }];
  let i = at + quote.length;
  while (i < text.length) {
    const top = open[open.length - 1]!;
    const field = top.fields[top.fields.length - 1];
    const c = text[i]!;
    if (c === '\\') {
      // Before a `{` it is only a backslash: `f"\{x}"` reads `x`.
      i += text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : top.formatted && text[i + 1] === '{' ? 1 : 2;
    } else if (field && !field.format) {
      if (c === '"' || c === "'") {
        const inner = matchAt(QUOTE, text, i)!;
        const prefix = /(?:^|\W)([A-Za-z]{1,2})$/.exec(text.slice(Math.max(0, i - 3), i))?.[1] ?? '';
        open.push({ quote: inner, formatted: TEXT_PREFIX.test(prefix) && /[ft]/i.test(prefix), fields: [] });
        i += inner.length;
        continue;
      }
      if (c === '#') {
        while (i < text.length && text[i] !== '\n') i++;
        continue;
      }
      if (OPENS.has(c)) field.brackets++;
      else if (c === '}' && field.brackets === 0) top.fields.pop();
      else if (CLOSES.has(c)) field.brackets--;
      else if (c === ':' && field.brackets === 0) field.format = true;
      i++;
    } else if (!field && text.startsWith(top.quote, i)) {
      i += top.quote.length;
      open.pop();
      if (open.length === 0) return i;
    } else if (c === '\n' && top.quote.length === 1) {
      open.pop();
      if (open.length === 0) return i;
    } else {
      if (top.formatted && c === '{') {
        if (!field && text[i + 1] === '{') i++;
        else top.fields.push({ brackets: 0, format: false });
      } else if (field && c === '}') top.fields.pop();
      i++;
    }
  }
  return text.length;
}

function pythonTokens(text: string): Tokens {
  const out: Tokens = { kinds: [], texts: [], atMargin: [] };
  let margin = true;
  const add = (kind: Kind, token: string): void => {
    out.kinds.push(kind);
    out.texts.push(token);
    out.atMargin.push(margin);
    margin = false;
  };
  let depth = 0;
  for (let at = 0; at < text.length;) {
    const blank = matchAt(BLANK, text, at);
    if (blank !== null) {
      at += blank.length;
      margin = false;
      continue;
    }
    if (text[at] === '\n') {
      if (depth === 0) add(Kind.End, '\n');
      at++;
      margin = depth === 0;
      continue;
    }
    const name = matchAt(NAME, text, at);
    const prefix = name !== null && TEXT_PREFIX.test(name) ? name : '';
    const quote = name === null || prefix ? matchAt(QUOTE, text, at + prefix.length) : null;
    if (quote !== null) {
      const end = endOfText(text, at + prefix.length, quote, /[ft]/i.test(prefix));
      add(Kind.Text, text.slice(at, end));
      at = end;
      continue;
    }
    const number = name === null ? matchAt(NUMBER, text, at) : null;
    const token = name ?? number ?? matchAt(OP, text, at)!;
    if (name === null && number === null) {
      if (OPENS.has(token)) depth++;
      else if (CLOSES.has(token)) depth = Math.max(0, depth - 1);
    }
    add(name !== null ? Kind.Name : number !== null ? Kind.Number : Kind.Op, token);
    at += token.length;
  }
  add(Kind.End, '\n');
  return out;
}

const OPENS = new Set(['(', '[', '{']);
const CLOSES = new Set([')', ']', '}']);

/** `segments` with `.`, `..` and empty ones collapsed; null for a path that climbs out of the repo. */
function collapse(segments: string[]): string[] | null {
  const out: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') out.push(segment);
    else if (out.pop() === undefined) return null;
  }
  return out;
}

/** The folder of a path: its last segment dropped, unread (`a/..` is in `a`). Null above the repo. */
function parentOf(value: PathValue | null, isPath: boolean): PathValue | null {
  if (!value || 'literal' in value || value.segments.length === 0) return null;
  const segments = value.segments.slice(0, -1);
  if (!isPath) while (segments.length > 0 && segments[segments.length - 1] === '') segments.pop();
  return { segments, isPath };
}

/** `value` with literals joined on; null where one is no literal, is absolute, or is written for Windows. */
function joined(value: PathValue | null, parts: Array<PathValue | null>, isPath: boolean): PathValue | null {
  if (!value || 'literal' in value) return null;
  const segments = [...value.segments];
  for (const part of parts) {
    if (!part || !('literal' in part) || /^[/~]|[\\:$]/.test(part.literal)) return null;
    const written = part.literal.split('/');
    segments.push(...(isPath ? written.filter((s) => s !== '' && s !== '.') : written));
  }
  return { segments, isPath };
}

class PathReader {
  private at = 0;
  private depth = 0;
  /** The last `import *` that has run where the call being read stands; -1 for none. */
  private star = -1;
  private readonly values = new Map<string, PathValue | null>();

  constructor(
    private readonly tokens: Tokens,
    private readonly names: Names,
    private readonly filePath: string
  ) {}

  /** The folder of each `sys.path.insert(0, …)` and `sys.path.append(…)` that names one. */
  folders(): string[] {
    const { kinds, texts } = this.tokens;
    const out: string[] = [];
    const { stars } = this.names;
    let passed = 0;
    let inFunction = false;
    for (let i = 0; i < texts.length - 1; i++) {
      if (this.tokens.atMargin[i] && kinds[i] !== Kind.End) inFunction = false;
      if (kinds[i] === Kind.Name && (texts[i] === 'def' || texts[i] === 'lambda')) inFunction = true;
      const insert = texts[i] === 'insert';
      if ((!insert && texts[i] !== 'append') || texts[i + 1] !== '(' || kinds[i] !== Kind.Name) continue;
      let from = i;
      while (from >= 2 && texts[from - 1] === '.' && kinds[from - 2] === Kind.Name) from -= 2;
      if (texts[from - 1] === '.') continue;
      if (this.meaning(texts.slice(from, i).join('')) !== 'sys.path.') continue;
      while (passed < stars.length && stars[passed]! < i) passed++;
      // A function may run after all of them.
      this.star = (inFunction ? stars[stars.length - 1] : stars[passed - 1]) ?? -1;
      const folder = this.folderOf(i + 2, insert);
      if (folder !== null) out.push(folder);
    }
    return out;
  }

  /**
   * The folder a `sys.path` call names, its arguments starting at token `at`;
   * null where it can't be told. Python skips an entry that is no string, so
   * a bare `Path(__file__).parent` adds nothing.
   */
  private folderOf(at: number, insert: boolean): string | null {
    this.at = at;
    if (insert && (this.number() === null || !this.take(','))) return null;
    const value = this.expression();
    if (!value || 'literal' in value || value.isPath) return null;
    this.take(',');
    if (!this.take(')')) return null;
    return collapse(value.segments)?.join('/') ?? null;
  }

  /**
   * What a dotted name is, by the import its first part comes from: `osp.join`
   * is `os.path.join` under `import os.path as osp`. A name the file binds
   * otherwise (`def join(…)`, `from conf import Path`) is none; one it never
   * binds is itself.
   */
  private meaning(dotted: string): string | null {
    const dot = dotted.indexOf('.');
    const first = dot < 0 ? dotted : dotted.slice(0, dot);
    const bound = this.names.bound.get(first);
    if (bound === undefined) return dotted;
    return bound.origin ? bound.origin + dotted.slice(first.length) : null;
  }

  private take(op: string): boolean {
    if (this.tokens.kinds[this.at] !== Kind.Op || this.tokens.texts[this.at] !== op) return false;
    this.at++;
    return true;
  }

  private word(): string | null {
    return this.tokens.kinds[this.at] === Kind.Name ? this.tokens.texts[this.at++]! : null;
  }

  private number(): number | null {
    const text = this.tokens.kinds[this.at] === Kind.Number ? this.tokens.texts[this.at]! : '';
    if (!/^\d+$/.test(text)) return null;
    this.at++;
    return Number(text);
  }

  /** `operand ( "/" operand )*`: what `/` joins is a `Path` and literals. */
  private expression(): PathValue | null {
    if (this.depth >= MAX_DEPTH) return null;
    this.depth++;
    let value = this.operand();
    while (value && this.take('/')) {
      const isPath = 'segments' in value && value.isPath;
      const part = this.operand();
      value = isPath ? joined(value, [part], true) : null;
    }
    this.depth--;
    return value;
  }

  /** A value and what follows it: `.parent`, `.parents[1]`, `.resolve()`, `.joinpath("x")`. */
  private operand(): PathValue | null {
    let value = this.primary();
    while (value && this.take('.')) {
      const member = this.word();
      if ('literal' in value || !value.isPath) return null;
      if (member === 'parent') {
        value = parentOf(value, true);
      } else if (member === 'parents') {
        const up = this.take('[') ? this.number() : null;
        if (up === null || !this.take(']') || up >= value.segments.length) return null;
        value = { segments: value.segments.slice(0, value.segments.length - up - 1), isPath: true };
      } else {
        const args = this.args();
        if (member === 'joinpath') value = args && joined(value, args, true);
        else if (args?.length !== 0) return null;
        else if (member === 'resolve') value = this.collapsed(value, true);
        else if (member === 'as_posix') value = { segments: value.segments, isPath: false };
        else if (member !== 'absolute') return null;
      }
    }
    return value;
  }

  private collapsed(value: PathValue | null, isPath: boolean): PathValue | null {
    const segments = value && 'segments' in value ? collapse(value.segments) : null;
    return segments && { segments, isPath };
  }

  /** The arguments of a call, each evaluated; null where the call isn't read whole. */
  private args(): Array<PathValue | null> | null {
    if (!this.take('(')) return null;
    const out: Array<PathValue | null> = [];
    while (!this.take(')')) {
      const value = this.expression();
      if (!value) return null;
      out.push(value);
      if (!this.take(',')) return this.take(')') ? out : null;
    }
    return out;
  }

  private primary(): PathValue | null {
    if (this.take('(')) {
      const value = this.expression();
      return value && this.take(')') ? value : null;
    }
    if (this.tokens.kinds[this.at] === Kind.Text) {
      const literal = /^[rRuU]?(["'])((?:(?!\1)[^\\\n])*)\1$/.exec(this.tokens.texts[this.at++]!);
      return literal && { literal: literal[2]! };
    }
    const name = this.word();
    if (name === null) return null;
    if (name === '__file__') {
      return this.names.bound.has(name) ? null : { segments: this.filePath.split('/'), isPath: false };
    }
    const start = this.at;
    let callee = this.meaning(name);
    while (callee !== null && !CALLEES.has(callee) && this.take('.')) {
      const member = this.word();
      callee = member && `${callee}.${member}`;
    }
    if (callee === 'os.pardir' || callee === 'os.path.pardir') return { literal: '..' };
    if (callee === null || !CALLEES.has(callee)) {
      this.at = start;
      return this.named(name);
    }
    const args = this.args();
    if (!args || args.length === 0) return null;
    const [first, ...more] = args as [PathValue | null, ...Array<PathValue | null>];
    if (callee === 'Path' || callee === 'pathlib.Path') {
      const path = joined(first, more, true);
      return path && 'segments' in path ? { segments: path.segments.filter((s) => s !== '' && s !== '.'), isPath: true } : null;
    }
    if (callee === 'os.path.join') return joined(first, more, false);
    if (more.length > 0 || !first || 'literal' in first) return null;
    if (callee === 'str' || callee === 'os.fspath') return { segments: first.segments, isPath: false };
    return callee === 'os.path.dirname' ? parentOf(first, false) : this.collapsed(first, false);
  }

  /** The value of a name the file binds once, in a statement at module level. */
  private named(name: string): PathValue | null {
    const from = this.names.assigned.get(name);
    if (from === undefined || this.names.bound.get(name)?.times !== 1 || from < this.star) return null;
    const held = this.values.get(name);
    if (held !== undefined) return held;
    // A name that reads itself has no value.
    this.values.set(name, null);
    const back = this.at;
    this.at = from;
    const value = this.expression();
    // The statement ends where the value does.
    const answer = value && (this.tokens.kinds[this.at] === Kind.End || this.tokens.texts[this.at] === ';') ? value : null;
    this.at = back;
    this.values.set(name, answer);
    return answer;
  }
}

/** The calls {@link PathReader} evaluates. `Path` unbound is a file that lacks its import. */
const CALLEES = new Set([
  'Path', 'pathlib.Path', 'str', 'os.fspath',
  'os.path.join', 'os.path.dirname', 'os.path.abspath', 'os.path.realpath', 'os.path.normpath',
]);

interface Names {
  /**
   * How often each name is bound, by any statement in any scope, and what it
   * is where every one is an import of the same thing (`''` where not).
   */
  bound: Map<string, { times: number; origin: string }>;
  /** The token each name's value starts at, for `name = …` at the margin. */
  assigned: Map<string, number>;
  /** Each `from m import *`, by token: it may bind any name again. */
  stars: number[];
  /** See {@link OwnPath.imports}. */
  imports: Set<string>;
}

/** Statements with a body, which can follow the `:` on the same line. */
const HEADERS = new Set(['if', 'elif', 'else', 'while', 'for', 'try', 'except', 'finally', 'with', 'def', 'class', 'async', 'match', 'case']);
const ASSIGNS = /^(?:=|\*\*=|\/\/=|>>=|<<=|[-+*/%@&|^]=)$/;

/**
 * What the file binds, in one read of its tokens. A name counted once too
 * often costs an answer, and one missed would give a wrong one (`def
 * add(ROOT)` doesn't mean the module's `ROOT`), so every scope counts, and
 * whatever stands where a target does.
 */
function boundNames({ kinds, texts, atMargin }: Tokens): Names {
  const names: Names = { bound: new Map(), assigned: new Map(), stars: [], imports: new Set() };
  const bind = (name: string, origin = ''): void => {
    const held = names.bound.get(name);
    if (!held) names.bound.set(name, { times: 1, origin });
    else {
      held.times++;
      if (held.origin !== origin) held.origin = '';
    }
  };
  const isName = (i: number): boolean => kinds[i] === Kind.Name;
  const isOp = (i: number, op: string): boolean => kinds[i] === Kind.Op && texts[i] === op;

  /** The names of a target or a pattern: not `a.b`, `a[i]`, nor what stands in the brackets of one. */
  const bindTargets = (from: number, to: number): void => {
    let inside = 0;
    for (let i = from; i < to; i++) {
      if (kinds[i] === Kind.Op) {
        if (OPENS.has(texts[i]!) && (inside > 0 || (i > from && (isName(i - 1) || CLOSES.has(texts[i - 1]!))))) inside++;
        else if (inside > 0 && CLOSES.has(texts[i]!)) inside--;
      } else if (inside === 0 && isName(i) && !isOp(i - 1, '.') && !['.', '[', '('].includes(texts[i + 1]!)) bind(texts[i]!);
    }
  };
  /** Every name in a stretch, whatever it is there. */
  const bindAll = (from: number, to: number): void => {
    for (let i = from; i < to; i++) if (isName(i)) bind(texts[i]!);
  };

  /** `import a.b as c, d` and `from m import (a as b, c)`. */
  const bindImport = (from: number, to: number): void => {
    let i = from + 1;
    let module = '';
    const dotted = (): string => {
      let name = '';
      while (i < to && (isOp(i, '.') || (isName(i) && texts[i] !== 'import' && texts[i] !== 'as'))) name += texts[i++];
      return name;
    };
    if (texts[from] === 'from') {
      module = dotted();
      i++;
      if (!module.startsWith('.')) names.imports.add(module);
    }
    for (; i < to; i++) {
      if (isOp(i, '*')) names.stars.push(i);
      if (!isName(i)) continue;
      const what = dotted();
      const alias = texts[i] === 'as' ? texts[++i] : undefined;
      if (!what) continue;
      if (!module.startsWith('.')) names.imports.add(module ? `${module}.${what}` : what);
      if (module) bind(alias ?? what, module.endsWith('.') ? module + what : `${module}.${what}`);
      else if (alias) bind(alias, what);
      else bind(what.split('.')[0]!, what.split('.')[0]!);
      if (alias === undefined) i--;
    }
  };

  /** One statement, or the header of one, its tokens `from` to `to`. */
  const statement = (from: number, to: number, isHeader: boolean): void => {
    const first = isName(from) ? texts[from]! : '';
    if (first === 'import' || first === 'from') return bindImport(from, to);
    if (first === 'global' || first === 'nonlocal') return bindAll(from + 1, to);
    if (first === 'del') return bindTargets(from + 1, to);
    if (first === 'case' && isHeader) return bindAll(from + 1, to);
    const def = first === 'async' ? from + 1 : from;
    const isDef = isName(def) && (texts[def] === 'def' || texts[def] === 'class') && isName(def + 1);
    if (isDef) bind(texts[def + 1]!);
    if (first === 'type' && isName(from + 1)) bind(texts[from + 1]!);
    // Up to the `)` that closes them: `-> tuple[str, int]` binds nothing.
    let params = isDef && texts[def] === 'def';
    let depth = 0;
    // The lambdas and `for`s whose `:` or `in` is still to come, by depth.
    const lambdas: number[] = [];
    const loops: Array<{ depth: number; at: number }> = [];
    let lastAssign = -1;
    let annotation = -1;
    // Where the last group of `as` targets ends: one inside it is read with it.
    let grouped = from;
    for (let i = from; i < to; i++) {
      const text = texts[i]!;
      if (kinds[i] === Kind.Op) {
        const lambda = lambdas[lambdas.length - 1] === depth;
        if (OPENS.has(text)) depth++;
        else if (CLOSES.has(text)) {
          depth--;
          if (depth === 0 && text === ')') params = false;
          while (lambdas.length > 0 && lambdas[lambdas.length - 1]! > depth) lambdas.pop();
          while (loops.length > 0 && loops[loops.length - 1]!.depth > depth) loops.pop();
        } else if (text === ':=' && isName(i - 1)) bind(texts[i - 1]!);
        else if (text === ':' && lambda) lambdas.pop();
        else if (depth === 0 && !lambda && !isHeader) {
          if (text === ':' && lastAssign < 0 && annotation < 0) annotation = i;
          else if (ASSIGNS.test(text)) {
            if (lastAssign < 0 && atMargin[from] && text === '=' && (annotation < 0 ? i : annotation) === from + 1 && first && !names.assigned.has(first)) {
              names.assigned.set(first, i + 1);
            }
            lastAssign = i;
          }
        }
      } else if (kinds[i] === Kind.Name && !isOp(i - 1, '.')) {
        const loop = loops[loops.length - 1];
        if (text === 'lambda') lambdas.push(depth);
        else if (text === 'for') {
          // One still open at this depth is no loop.
          if (loop?.depth === depth) loops.pop();
          loops.push({ depth, at: i + 1 });
        }
        else if (text === 'in' && loop?.depth === depth) {
          loops.pop();
          bindTargets(loop.at, i);
        } else if (text === 'as') {
          let end = i + 2;
          if (i >= grouped && kinds[i + 1] === Kind.Op && OPENS.has(texts[i + 1]!)) {
            let open = 1;
            for (; end < to && open > 0; end++) {
              if (kinds[end] !== Kind.Op) continue;
              if (OPENS.has(texts[end]!)) open++;
              else if (CLOSES.has(texts[end]!)) open--;
            }
            grouped = end;
          }
          bindTargets(i + 1, end);
        } else {
          const opens = kinds[i - 1] === Kind.Op && ['(', '[', ',', '*', '**'].includes(texts[i - 1]!);
          if (params && depth === 1 && opens) bind(text);
          if (lambdas[lambdas.length - 1] === depth && (texts[i - 1] === 'lambda' || (opens && texts[i - 1] !== '('))) bind(text);
        }
      }
    }
    if (lastAssign >= 0) bindTargets(from, annotation >= 0 ? annotation : lastAssign);
  };

  let from = 0;
  let depth = 0;
  let lambdas = 0;
  for (let i = 0; i < texts.length; i++) {
    let ends = kinds[i] === Kind.End;
    let isHeader = false;
    if (kinds[i] === Kind.Op) {
      if (OPENS.has(texts[i]!)) depth++;
      else if (CLOSES.has(texts[i]!)) depth = Math.max(0, depth - 1);
      else if (depth === 0 && texts[i] === ';') ends = true;
      else if (depth === 0 && texts[i] === ':' && isName(from) && HEADERS.has(texts[from]!) && i > from + (BARE.has(texts[from]!) ? 0 : 1)) {
        if (lambdas > 0) lambdas--;
        else ends = isHeader = true;
      }
    } else if (depth === 0 && isName(i) && texts[i] === 'lambda') lambdas++;
    if (!ends) continue;
    if (i > from) statement(from, i, isHeader);
    from = i + 1;
    depth = lambdas = 0;
  }
  return names;
}

/** The headers whose `:` follows at once. `match: str = …` is an annotation. */
const BARE = new Set(['else', 'try', 'finally', 'except']);
