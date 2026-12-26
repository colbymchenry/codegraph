/**
 * The folders a Python file puts on `sys.path` itself (#3855).
 *
 * `sys.path.insert(0, str(Path(__file__).parent / "scripts"))` says where the
 * file's own imports come from, and nothing else in the tree does: a
 * `scripts/` folder with no `__init__.py` is no root ({@link
 * resolvePythonModule}). Only a folder that follows from where the file is
 * counts, so the expression is evaluated from `__file__`, through the calls of
 * `pathlib` and `os.path` that people write there and the names the file binds
 * once at module level (`HERE`, `ROOT`). A path that rests on the working
 * directory, an argument, a loop or an absolute literal names no folder.
 */
import type { ResolutionContext } from './types';
import { stripCommentsForRegex } from './strip-comments';
import { pythonBlankStrings } from './name-matcher';

/**
 * A value of such an expression: a literal, or a path in the repo by its
 * segments. A path stays as written, `..` and all, until something collapses
 * it, as `dirname(join(HERE, '..'))` is `HERE`, not the folder two above. A
 * `Path` has `/` and `.parent` and drops `.` segments; a string doesn't.
 */
type PathValue = { literal: string } | { segments: string[]; isPath: boolean };

/** How deep an expression, with the names it reads, is followed. */
const MAX_DEPTH = 24;

const SYS_PATH_CALL = /(?<![\w.])sys\s*\.\s*path\s*\.\s*(insert|append)\s*\(/g;

const foldersByFile = new WeakMap<ResolutionContext, Map<string, readonly string[]>>();

/** Drop the memo of a context (see `clearImportResolverMemos`). */
export function clearPythonPathMemos(context: ResolutionContext): void {
  foldersByFile.delete(context);
}

/** The repo folders `filePath` adds to its own `sys.path`, each once ('' is the top of the repo). */
export function pythonPathFolders(filePath: string, context: ResolutionContext): readonly string[] {
  let memo = foldersByFile.get(context);
  if (!memo) foldersByFile.set(context, (memo = new Map()));
  let folders = memo.get(filePath);
  if (!folders) {
    const text = context.readFile(filePath);
    folders = text?.includes('sys') ? sysPathFolders(text, filePath.replace(/\\/g, '/')) : [];
    memo.set(filePath, folders);
  }
  return folders;
}

/** Whether `import module` in `filePath` finds the module in a folder the file puts on `sys.path` itself. */
export function isModuleOnOwnPath(module: string, filePath: string, context: ResolutionContext): boolean {
  const folders = pythonPathFolders(filePath, context);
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
  const code = stripCommentsForRegex(text, 'python');
  // Strings are read from `code`; what is a call is decided where they are blank.
  const blanked = code.split('\n').map(pythonBlankStrings).join('\n');
  const calls = [...blanked.matchAll(SYS_PATH_CALL)];
  if (calls.length === 0) return [];
  const reader = new PathReader(code, blanked, filePath);
  const out = new Set<string>();
  for (const call of calls) {
    const folder = reader.folderOf(call.index! + call[0].length, call[1] === 'insert');
    if (folder !== null) out.add(folder);
  }
  return [...out];
}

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
  private names: { bound: Map<string, number>; assigned: Map<string, number> } | null = null;
  private readonly values = new Map<string, PathValue | null>();
  /** What the file calls `os.path`, and the functions of it that it imports bare. */
  private readonly osPath = new Set(['os.path']);
  private readonly bare = new Set<string>();

  constructor(
    private readonly code: string,
    private readonly blanked: string,
    private readonly filePath: string
  ) {
    for (const m of blanked.matchAll(/\bimport[ \t]+os\.path[ \t]+as[ \t]+(\w+)/g)) this.osPath.add(m[1]!);
    for (const m of blanked.matchAll(/\bfrom[ \t]+os[ \t]+import[ \t]+path\b(?:[ \t]+as[ \t]+(\w+))?/g)) this.osPath.add(m[1] ?? 'path');
    for (const m of blanked.matchAll(/\bfrom[ \t]+os\.path[ \t]+import[ \t]+(?:\(([^)]*)\)|([^\n;]*))/g)) {
      for (const name of (m[1] ?? m[2]!).split(',')) if (/^\w+$/.test(name.trim())) this.bare.add(name.trim());
    }
  }

  /** The folder a `sys.path` call names, its arguments starting at `at`; null where it can't be told. */
  folderOf(at: number, insert: boolean): string | null {
    this.at = at;
    if (insert) {
      const index = /\s*\d+\s*,/y;
      index.lastIndex = at;
      const m = index.exec(this.code);
      if (!m) return null;
      this.at += m[0].length;
    }
    const value = this.expression();
    if (!value || 'literal' in value) return null;
    this.take(',');
    if (!this.take(')')) return null;
    return collapse(value.segments)?.join('/') ?? null;
  }

  private skipSpace(): void {
    while (this.at < this.code.length && /[\s\\]/.test(this.code[this.at]!)) this.at++;
  }

  /** Past `token`, where it is next; left where it was, before any space, where it isn't. */
  private take(token: string): boolean {
    const from = this.at;
    this.skipSpace();
    if (this.code.startsWith(token, this.at)) {
      this.at += token.length;
      return true;
    }
    this.at = from;
    return false;
  }

  private word(): string | null {
    this.skipSpace();
    const name = /[A-Za-z_]\w*/y;
    name.lastIndex = this.at;
    const m = name.exec(this.code);
    if (!m) return null;
    this.at += m[0].length;
    return m[0];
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
        const index = /\s*\[\s*(\d+)\s*\]/y;
        index.lastIndex = this.at;
        const m = index.exec(this.code);
        if (!m) return null;
        this.at += m[0].length;
        const up = Number(m[1]);
        if (up >= value.segments.length) return null;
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
    this.skipSpace();
    const literal = /[rR]?(?:"([^"\\\n]*)"|'([^'\\\n]*)')/y;
    literal.lastIndex = this.at;
    const text = literal.exec(this.code);
    if (text) {
      this.at += text[0].length;
      return { literal: text[1] ?? text[2]! };
    }
    const name = this.word();
    if (name === null) return null;
    if (name === '__file__') return { segments: this.filePath.split('/'), isPath: false };
    const dotted = /(?:\s*\.\s*(?:path|Path|fspath|pardir|abspath|realpath|normpath|dirname|join)\b)*/y;
    dotted.lastIndex = this.at;
    const rest = dotted.exec(this.code)![0];
    const callee = (name + rest).replace(/\s+/g, '');
    const start = this.at;
    this.at += rest.length;
    if (callee === 'os.pardir' || this.osPathName(callee) === 'pardir') return { literal: '..' };
    this.skipSpace();
    if (this.code[this.at] !== '(') {
      this.at = start;
      return rest ? null : this.named(name);
    }
    const args = this.args();
    if (!args || args.length === 0) return null;
    const [first, ...more] = args as [PathValue | null, ...Array<PathValue | null>];
    if (callee === 'Path' || callee === 'pathlib.Path') {
      const path = joined(first, more, true);
      return path && 'segments' in path ? { segments: path.segments.filter((s) => s !== '' && s !== '.'), isPath: true } : null;
    }
    if (this.osPathName(callee) === 'join') return joined(first, more, false);
    if (more.length > 0 || !first || 'literal' in first) return null;
    if (callee === 'str' || callee === 'os.fspath') return { segments: first.segments, isPath: false };
    switch (this.osPathName(callee)) {
      case 'dirname':
        return parentOf(first, false);
      case 'abspath':
      case 'realpath':
      case 'normpath':
        return this.collapsed(first, false);
      default:
        return null;
    }
  }

  /** The function of `os.path` that `callee` names, or null. */
  private osPathName(callee: string): string | null {
    const dot = callee.lastIndexOf('.');
    if (dot < 0) return this.bare.has(callee) ? callee : null;
    return this.osPath.has(callee.slice(0, dot)) ? callee.slice(dot + 1) : null;
  }

  /** The value of a name the file binds once, in a statement at module level. */
  private named(name: string): PathValue | null {
    const held = this.values.get(name);
    if (held !== undefined) return held;
    // A name that reads itself has no value.
    this.values.set(name, null);
    this.names ??= boundNames(this.blanked);
    const from = this.names.assigned.get(name);
    if (from === undefined || this.names.bound.get(name) !== 1) return null;
    const back = this.at;
    this.at = from;
    const value = this.expression();
    // The statement ends where the value does.
    const whole = /[ \t]*(?:[;\r\n]|$)/y;
    whole.lastIndex = this.at;
    const answer = value && whole.test(this.code) ? value : null;
    this.at = back;
    this.values.set(name, answer);
    return answer;
  }
}

/**
 * How often each name of a file is bound, by any statement in any scope, and
 * where the value of its assignment at module level starts. One read of the
 * file. A keyword argument counts as a binding too: a name counted once too
 * often costs an answer, one missed would give a wrong one (`def add(ROOT)`
 * doesn't mean the module's `ROOT`).
 */
function boundNames(blanked: string): { bound: Map<string, number>; assigned: Map<string, number> } {
  const bound = new Map<string, number>();
  const bind = (text: string): void => {
    for (const m of text.matchAll(/(?<![\w.])[A-Za-z_]\w*/g)) bound.set(m[0], (bound.get(m[0]) ?? 0) + 1);
  };
  const assigned = new Map<string, number>();
  for (const m of blanked.matchAll(/^([A-Za-z_]\w*)[ \t]*(?::[^=\n]*)?=(?!=)[ \t]*/gm)) assigned.set(m[1]!, m.index! + m[0].length);
  // `x = 1`, `x: T = 1`, `x += 1`, `x := 1`, `f(x=1)`.
  for (const m of blanked.matchAll(/(?<![\w.])([A-Za-z_]\w*)[ \t]*(?:(?:\*\*|\/\/|>>|<<|[-+*/%&|^@:])?=(?!=)|:[^=\n()]*=(?!=))/g)) bind(m[1]!);
  for (const line of blanked.split('\n')) {
    // `a, b = …` and `[a, b] = …`.
    const targets = /^[ \t]*([\w\s.,*()[\]]*,[\w\s.,*()[\]]*)=(?!=)/.exec(line);
    if (targets) bind(targets[1]!);
    const words = /^[ \t]*(?:(?:global|nonlocal|del|case)\b|(?:from\b[^\n]*?\b)?import\b|class\b|(?:async[ \t]+)?def[ \t]+\w+)/.exec(line);
    if (words) bind(line);
    for (const m of line.matchAll(/\b(?:for|as|lambda)\b/g)) {
      const end = m[0] === 'for' ? /\bin\b/g : m[0] === 'lambda' ? /:/g : /[:\n]|$/g;
      end.lastIndex = m.index! + m[0].length;
      const stop = end.exec(line);
      bind(line.slice(m.index! + m[0].length, stop ? stop.index : line.length));
      if (m[0] === 'as') break;
    }
  }
  // The parameters of a `def` and the names of an `import (…)` that run over lines.
  for (const m of blanked.matchAll(/\b(?:def[ \t]+\w+[ \t]*|import[ \t]*)\(/g)) {
    let depth = 1;
    let end = m.index! + m[0].length;
    for (; end < blanked.length && depth > 0; end++) {
      if (blanked[end] === '(') depth++;
      else if (blanked[end] === ')') depth--;
    }
    const newline = blanked.indexOf('\n', m.index!);
    if (newline >= 0 && newline < end) bind(blanked.slice(newline, end));
  }
  return { bound, assigned };
}
