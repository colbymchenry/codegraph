/**
 * A minimal F# lexer: what of a text is code, as F#'s own lexer reads it.
 * Comments are `// …` and `(* … *)`, which nest; `(*)` is the multiplication
 * operator, not a comment. Strings (`"…"`, `@"…"`, `"""…"""`, `$"…"`) and
 * character literals hold no code.
 *
 * The names it yields are identifiers (``` ``a b`` ``` without its backticks),
 * operators written in parentheses (`(+++)`) and active patterns
 * (`(|Even|Odd|)`), each spelled without spaces, as a declaration names it.
 */

const NAME_START = /[\p{L}_]/u;
const NAME_PART = /[\p{L}\p{N}_']/u;
const OPERATOR_CHARS = /[!%&*+\-./<=>?@^|~:$]/;

/** The names an F# text's code holds, in order. */
export function fsharpNames(text: string): string[] {
  const names: string[] = [];
  lex(text, (name) => names.push(name));
  return names;
}

/**
 * The assemblies an F# text's `InternalsVisibleTo` attributes name; null for
 * one named by something else than a string, which can be any.
 */
export function friendAssemblies(text: string): Array<string | null> {
  const friends: Array<string | null> = [];
  if (!text.includes('InternalsVisibleTo')) return friends;
  // What an attribute's name is followed by: `(`, then the assembly.
  let awaited: 'parenthesis' | 'assembly' | null = null;
  const other = (code: string): void => {
    if (awaited === 'parenthesis') awaited = code === '(' ? 'assembly' : null;
    else if (awaited === 'assembly') {
      friends.push(code.includes('"') ? code.slice(code.indexOf('"'), code.lastIndexOf('"')).replace(/^"+/, '').split(',')[0]!.trim() : null);
      awaited = null;
    }
  };
  lex(text, (name) => {
    if (name === 'InternalsVisibleTo' || name === 'InternalsVisibleToAttribute') awaited = 'parenthesis';
    else other(name);
  }, other);
  return friends;
}

/** Whether an F# text has anything but comments and blank space. */
export function hasFsharpCode(text: string): boolean {
  let found = false;
  lex(text, () => { found = true; }, () => { found = true; });
  return found;
}

/**
 * Whether what F# reads as code of a text closes a line with `;` or opens one
 * with `/*`, as the languages that take their syntax from C do.
 */
export function hasSemicolonsOrBlockComments(text: string): boolean {
  let found = false;
  lex(text, () => {}, (code, at) => {
    if (code === ';') found ||= /^[ \t]*(?:\/\/.*)?(?:[\r\n]|$)/.test(text.slice(at + 1, text.indexOf('\n', at) + 1 || undefined));
    else if (code === '/') found ||= text[at + 1] === '*' && isFirstOnLine(text, at);
  });
  return found;
}

/** A line that chooses what a build reads: `#if`, `#else` or `#endif`, and where its `#` is in the text. */
export interface FsharpDirective {
  kind: 'if' | 'else' | 'endif';
  at: number;
}

/**
 * The `#if`, `#else` and `#endif` lines of an F# text, in order. One is
 * a directive where F#'s lexer takes it for one: first on its line, in code.
 */
export function fsharpDirectives(text: string): FsharpDirective[] {
  const found: FsharpDirective[] = [];
  if (!text.includes('#if')) return found;
  lexDirectives(text, (name, at) => {
    if (name === 'if' || name === 'else' || name === 'endif') found.push({ kind: name, at });
  });
  return found;
}

/** Whether a line of an F# text's code is a directive of one of `names`: `#version 330`. */
export function hasDirective(text: string, names: ReadonlySet<string>): boolean {
  let found = false;
  lexDirectives(text, (name) => { found ||= names.has(name); });
  return found;
}

/** Walk `text`, calling `onDirective` for each `#name` that is first on its line, in code, with where its `#` is. */
function lexDirectives(text: string, onDirective: (name: string, at: number) => void): void {
  let hash = -1;
  lex(text, (name, at) => {
    if (at === hash + 1 && isFirstOnLine(text, hash)) onDirective(name, hash);
    hash = -1;
  }, (code, at) => {
    hash = code === '#' ? at : -1;
  });
}

/** Whether only blank space stands between the start of its line and `at`; the byte order mark of a file is blank. */
function isFirstOnLine(text: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t' || text[i] === '\uFEFF')) i--;
  return i < 0 || text[i] === '\n' || text[i] === '\r';
}

/** Walk `text`, calling `onName` for each name and `onOther` for any other code, a literal whole, each with where it starts. */
function lex(text: string, onName: (name: string, at: number) => void, onOther: (code: string, at: number) => void = () => {}): void {
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '(' && text[i + 1] === '*' && text[i + 2] !== ')') {
      i = skipBlockComment(text, i);
      continue;
    }
    if (ch === '"' || ((ch === '@' || ch === '$') && text[i + 1] === '"') || (ch === '$' && text[i + 1] === '@' && text[i + 2] === '"') || (ch === '@' && text[i + 1] === '$' && text[i + 2] === '"')) {
      const end = skipString(text, i);
      onOther(text.slice(i, end), i);
      i = end;
      continue;
    }
    if (ch === "'" && isCharLiteral(text, i)) {
      const end = skipCharLiteral(text, i);
      onOther(text.slice(i, end), i);
      i = end;
      continue;
    }
    if (ch === '`' && text[i + 1] === '`') {
      const end = text.indexOf('``', i + 2);
      if (end < 0) { i = n; continue; }
      onName(text.slice(i + 2, end), i);
      i = end + 2;
      continue;
    }
    if (NAME_START.test(ch)) {
      let j = i + 1;
      while (j < n && NAME_PART.test(text[j]!)) j++;
      onName(text.slice(i, j), i);
      i = j;
      continue;
    }
    if (ch === '(') {
      // `(+++)`, `( * )`, `(|Even|Odd|)`: an operator or an active pattern named in parentheses.
      const named = parenthesisedName(text, i);
      if (named) {
        onName(named.name, i);
        i = named.end;
        continue;
      }
    }
    onOther(ch, i);
    i++;
  }
}

/** The end of the `(* … *)` comment that starts at `start`; comments nest, and literals inside them hold no `*)` and open no string. */
function skipBlockComment(text: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    // `(*)` is the operator's name in a comment too.
    if (text.startsWith('(*)', i)) { i += 3; continue; }
    if (text[i] === '(' && text[i + 1] === '*') { depth++; i += 2; continue; }
    if (text[i] === '*' && text[i + 1] === ')') {
      depth--;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    if (text[i] === '"') { i = skipString(text, i); continue; }
    if (text[i] === "'" && isCharLiteral(text, i)) { i = skipCharLiteral(text, i); continue; }
    i++;
  }
  return text.length;
}

/** The end of the string literal that starts at `start` (`"…"`, `@"…"`, `"""…"""`, `$"…"`, `$@"…"`). */
function skipString(text: string, start: number): number {
  let i = start;
  let verbatim = false;
  while (text[i] === '@' || text[i] === '$') { if (text[i] === '@') verbatim = true; i++; }
  if (text.startsWith('"""', i)) {
    const end = text.indexOf('"""', i + 3);
    return end < 0 ? text.length : end + 3;
  }
  i++;
  while (i < text.length) {
    if (!verbatim && text[i] === '\\') { i += 2; continue; }
    if (text[i] === '"') {
      if (verbatim && text[i + 1] === '"') { i += 2; continue; }
      return i + 1;
    }
    i++;
  }
  return text.length;
}

/** Whether the `'` at `i` opens a character literal (`'a'`, `'\n'`), not a type parameter (`'T`) or a name's prime. */
function isCharLiteral(text: string, i: number): boolean {
  if (i > 0 && NAME_PART.test(text[i - 1]!)) return false;
  return text[i + 1] === '\\' ? /^'\\(?:[ntbrafv\\"'0]|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-9]{3})'/.test(text.slice(i, i + 12)) : text[i + 2] === "'";
}

function skipCharLiteral(text: string, i: number): number {
  const end = text.indexOf("'", i + 2);
  return end < 0 ? text.length : end + 1;
}

/** The operator or active pattern named in the parentheses at `start`, spelled without spaces, and where it ends. */
function parenthesisedName(text: string, start: number): { name: string; end: number } | null {
  let j = start + 1;
  while (text[j] === ' ') j++;
  if (text[j] === '|') {
    // `(|Even|Odd|)`, `(|Int|_|)`.
    const close = text.indexOf('|)', j + 1);
    if (close < 0) return null;
    const inner = text.slice(j, close + 1).replace(/\s+/g, '');
    return /^\|(?:[\p{L}_][\p{L}\p{N}_']*\|)+(?:_\|)?$/u.test(inner) ? { name: `(${inner})`, end: close + 2 } : null;
  }
  let k = j;
  while (k < text.length && OPERATOR_CHARS.test(text[k]!)) k++;
  if (k === j) return null;
  let close = k;
  while (text[close] === ' ') close++;
  if (text[close] !== ')') return null;
  return { name: `(${text.slice(j, k)})`, end: close + 1 };
}
