/**
 * Per-language comment stripper for framework route extractors.
 *
 * Replaces comment characters and string-literal contents that hide
 * routing-shaped text with spaces (NOT removal) so that source offsets
 * are preserved. This means `match.index` from a regex run on the
 * stripped output still maps to the same line in the original source.
 *
 * Example:
 *   Input:  "x = 1  # path('/fake/', V)\n real = 2"
 *   Output: "x = 1                       \n real = 2"
 *
 * Why strip strings/docstrings as well as comments? Python module/class
 * docstrings are a common source of false positives — they often contain
 * `path('/example/', View)` examples in usage docs. We treat triple-quoted
 * strings the same as comments. Single-line strings stay intact (a `#`
 * inside a Python string is NOT a comment).
 *
 * Scope: this is a pragmatic, regex-supporting helper, not a full parser.
 * It does NOT try to detect JS regex literals, Python f-string expressions,
 * or shell-style heredocs. Those edge cases are not load-bearing for the
 * `path(...)`, `Route::get(...)`, `app.get(...)` style patterns that
 * framework extractors scan for.
 */

/**
 * Text before a `/` (up to ~32 chars) after which that `/` can open a regex
 * literal rather than divide: expression-start punctuation or a keyword.
 * A heuristic — callers that act on a guess must tolerate it being wrong.
 */
export const REGEX_START_BEFORE = /(?:^|[=(:,)!&|?;{}\[\]+*%~^<>-]|\b(?:return|throw|case|yield|await|else|do|typeof|void|delete|new|in|of|instanceof))\s*$/;

/**
 * Both callers try opening slashes in order and skip a whole regex on
 * success. So any state reached twice must have failed the first time.
 * Only keep states once failed searches have read a file's worth of text.
 */
function makeRegexCloser(src: string): (start: number) => number {
  let missed = 0;
  let seen: Uint8Array | undefined;
  return start => {
    let state = 1; // bit 1 outside a character class, bit 2 inside
    let i = start + 1;
    for (; i < src.length; i++) {
      const c = src[i];
      if (c === '\n') break;
      if (seen) {
        if (seen[i]! & state) return -1;
        seen[i] = seen[i]! | state;
      }
      // Skip the escaped character (even a newline) without marking it.
      if (c === '\\') i++;
      else if (c === '[') state = 2;
      else if (c === ']') state = 1;
      else if (c === '/' && state === 1) return i;
    }
    missed += i - start;
    if (!seen && missed > src.length) seen = new Uint8Array(src.length);
    return -1;
  };
}

/**
 * Blank string contents while preserving quotes and offsets. Template
 * interpolations are blanked too; callers checking executable expressions
 * must conservatively inspect those expressions in the original source.
 * `regexLiterals`, when given, receives the offsets of the opening and
 * closing `/` of every span read as a regex literal (left as is).
 */
export function blankStringContents(text: string, regexLiterals?: number[]): string {
  const regexClose = makeRegexCloser(text);
  // Blanked runs are spaces, and the text between them is copied by the
  // slice, as BlankedText does for the strippers.
  const parts: string[] = [];
  let copied = 0;
  const blank = (start: number, end: number): void => {
    if (end <= start) return;
    parts.push(text.slice(copied, start), ' '.repeat(end - start));
    copied = end;
  };
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    // A quote inside a JS regex is data, not the beginning of a string.
    // Expression-start punctuation and keywords distinguish these from division.
    if (c === '/' && REGEX_START_BEFORE.test(text.slice(Math.max(0, i - 32), i))) {
      const end = regexClose(i);
      if (end >= 0) {
        regexLiterals?.push(i, end);
        i = end + 1;
        continue;
      }
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      i++;
      // An escape blanks both its characters, an escaped newline too; a
      // template's own newlines stay.
      let run = i;
      while (i < n && text[i] !== quote) {
        if (text[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (quote !== '`' && text[i] === '\n') break;
        if (text[i] === '\n') {
          blank(run, i);
          run = i + 1;
        }
        i++;
      }
      blank(run, i);
      if (i < n && text[i] === quote) i++;
      continue;
    }
    i++;
  }
  if (copied === 0) return text;
  parts.push(text.slice(copied));
  return parts.join('');
}

/** A keyword after which a `/` opens a regex literal, at the end of the text before it. */
const REGEX_AFTER_KEYWORD = /(?:^|[^\w$])(?:return|throw|case|yield|await|else|do|typeof|void|delete|new|in|of|instanceof)$/;

/**
 * Whether the `/` at `at` opens a regex literal: it does where an expression
 * starts, and divides after a value — a `)`, `]`, string, name or number.
 */
function slashOpensRegex(src: string, at: number): boolean {
  let j = at - 1;
  while (j >= 0 && (src[j] === ' ' || src[j] === '\t' || src[j] === '\n' || src[j] === '\r')) j--;
  if (j < 0) return true;
  const before = src[j]!;
  if (before === ')' || before === ']' || before === '"' || before === "'" || before === '`') return false;
  if (/[\w$]/.test(before)) return REGEX_AFTER_KEYWORD.test(src.slice(Math.max(0, j - 10), j + 1));
  return true;
}

/**
 * Where JS/TS template-literal text lies in `src`: a test of whether offset
 * `at` falls in a template's literal text — not its `${…}` code — or null when
 * a template never closes, so the scan vouches for nothing. Offsets match
 * {@link stripCommentsForRegex}'s output, which keeps them.
 *
 * Unlike {@link blankStringContents} it follows `${…}` nesting (a template in
 * an interpolation, a brace in a regex there) and skips comments, strings and
 * regex literals, which may hold a backtick (`/[`]/`).
 */
export function templateLiteralTextAt(src: string): ((at: number) => boolean) | null {
  const regexClose = makeRegexCloser(src);
  /** Template text spans, `[start, end)` pairs in order. */
  const spans: number[] = [];
  /** Innermost last: an open template's current text start, or an open `${…}`'s unclosed braces. */
  const open: Array<{ text: number } | { braces: number }> = [];
  const n = src.length;
  for (let i = 0; i < n; i++) {
    const c = src[i];
    const top = open[open.length - 1];
    if (top && 'text' in top) {
      if (c === '\\') i++;
      else if (c === '`') {
        spans.push(top.text, i);
        open.pop();
      } else if (c === '$' && src[i + 1] === '{') {
        spans.push(top.text, i);
        open.push({ braces: 0 });
        i++;
      }
      continue;
    }
    if (c === '`') open.push({ text: i + 1 });
    else if (c === '"' || c === "'") {
      for (i++; i < n && src[i] !== c && src[i] !== '\n'; i++) if (src[i] === '\\') i++;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      i = close < 0 ? n : close + 1;
    } else if (c === '/' && slashOpensRegex(src, i)) {
      const end = regexClose(i);
      if (end >= 0) i = end;
    } else if (top && c === '{') top.braces++;
    else if (top && c === '}' && top.braces-- === 0) {
      open.pop();
      (open[open.length - 1] as { text: number }).text = i + 1;
    }
  }
  if (open.length > 0) return null;
  return (at) => {
    // The first span ending after `at`, then whether it starts at or before it.
    let lo = 0;
    let hi = spans.length / 2;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans[2 * mid + 1]! <= at) lo = mid + 1;
      else hi = mid;
    }
    return lo < spans.length / 2 && spans[2 * lo]! <= at;
  };
}

export type CommentLang =
  | 'python'
  | 'javascript'
  | 'typescript'
  | 'php'
  | 'ruby'
  | 'java'
  | 'csharp'
  | 'swift'
  | 'go'
  | 'rust'
  | 'c'
  | 'cpp'
  | 'erlang'
  | 'zig';

export function stripCommentsForRegex(content: string, lang: CommentLang): string {
  switch (lang) {
    case 'python':
      return stripPython(content);
    case 'ruby':
      return stripRuby(content);
    case 'rust':
      return stripRust(content);
    case 'erlang':
      return stripErlang(content);
    case 'zig':
      return stripZig(content);
    case 'php':
      return stripPhp(content);
    case 'go':
      return stripGo(content);
    case 'javascript':
    case 'typescript':
    case 'java':
    case 'csharp':
    case 'swift':
    case 'c':
    case 'cpp':
      return stripCStyle(content, /* allowSingleQuoteStrings */ lang === 'javascript' || lang === 'typescript');
    default:
      return content;
  }
}

/**
 * A source with ranges blanked, keeping newlines so line numbers computed
 * downstream remain valid. The strippers scan forward, so ranges arrive in
 * order and the text between them is copied by the slice: a file used to be
 * split into an array of characters and joined back, which made stripping one
 * of the larger costs of resolving a big repo.
 */
class BlankedText {
  private readonly parts: string[] = [];
  /** Where the text not yet in `parts` starts. */
  private copied = 0;

  constructor(private readonly src: string) {}

  blank(start: number, end: number): void {
    if (end <= start) return;
    const { src, parts } = this;
    parts.push(src.slice(this.copied, start));
    let at = start;
    for (let nl = start; nl < end; nl++) {
      if (src[nl] !== '\n') continue;
      parts.push(' '.repeat(nl - at), '\n');
      at = nl + 1;
    }
    parts.push(' '.repeat(end - at));
    this.copied = end;
  }

  text(): string {
    this.parts.push(this.src.slice(this.copied));
    return this.parts.join('');
  }
}

// ---------- Python ----------

function stripPython(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i]!;
    const c2 = src[i + 1] ?? '';
    const c3 = src[i + 2] ?? '';

    // Triple-quoted string: """...""" or '''...'''
    if ((c === '"' || c === "'") && c2 === c && c3 === c) {
      const quote = c;
      const start = i;
      i += 3;
      while (i < n) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === quote && src[i + 1] === quote && src[i + 2] === quote) {
          i += 3;
          break;
        }
        i++;
      }
      out.blank(start, i);
      continue;
    }

    // Single-line string: '...' or "..."
    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break; // unterminated
        i++;
      }
      if (i < n && src[i] === quote) i++;
      continue;
    }

    // Line comment
    if (c === '#') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    i++;
  }

  return out.text();
}

// ---------- Ruby ----------

function stripRuby(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;
  let atLineStart = true;

  while (i < n) {
    const c = src[i]!;

    // =begin / =end block comments must be at start of line (after optional whitespace)
    if (atLineStart && c === '=' && src.startsWith('=begin', i)) {
      const start = i;
      // consume to matching =end at line start
      i += '=begin'.length;
      while (i < n) {
        if (src[i] === '\n') {
          // check next line for =end
          let j = i + 1;
          while (j < n && (src[j] === ' ' || src[j] === '\t')) j++;
          if (src.startsWith('=end', j)) {
            i = j + '=end'.length;
            // consume rest of that line
            while (i < n && src[i] !== '\n') i++;
            break;
          }
        }
        i++;
      }
      out.blank(start, i);
      atLineStart = i > 0 && src[i - 1] === '\n';
      continue;
    }

    // String literals
    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === quote) i++;
      atLineStart = false;
      continue;
    }

    // Line comment
    if (c === '#') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      atLineStart = false;
      continue;
    }

    if (c === '\n') {
      atLineStart = true;
      i++;
      continue;
    }
    if (c === ' ' || c === '\t') {
      // whitespace doesn't change atLineStart
      i++;
      continue;
    }
    atLineStart = false;
    i++;
  }

  return out.text();
}

// ---------- C-style (JS/TS/Java/C#/Swift) ----------

function stripCStyle(src: string, allowSingleQuoteStrings: boolean): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i]!;
    const c2 = src[i + 1] ?? '';

    // Block comment
    if (c === '/' && c2 === '*') {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      if (i < n) i += 2;
      out.blank(start, i);
      continue;
    }

    // Line comment
    if (c === '/' && c2 === '/') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    // String literals
    if (c === '"' || (allowSingleQuoteStrings && c === "'") || c === '`') {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        // Template literal can span lines; regular strings break on newline (treat as unterminated)
        if (quote !== '`' && src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === quote) i++;
      continue;
    }

    i++;
  }

  return out.text();
}

// ---------- PHP ----------

function stripPhp(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i]!;
    const c2 = src[i + 1] ?? '';

    // Block comment
    if (c === '/' && c2 === '*') {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      if (i < n) i += 2;
      out.blank(start, i);
      continue;
    }

    // // line comment
    if (c === '/' && c2 === '/') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    // # line comment (PHP supports both)
    if (c === '#') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    // String literals: ', ", ` (PHP doesn't really use backticks for strings,
    // but it does have shell-exec backticks; treating as a string is fine here)
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === quote) i++;
      continue;
    }

    i++;
  }

  return out.text();
}

// ---------- Go ----------

function stripGo(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i]!;
    const c2 = src[i + 1] ?? '';

    // Block comment
    if (c === '/' && c2 === '*') {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      if (i < n) i += 2;
      out.blank(start, i);
      continue;
    }

    // Line comment
    if (c === '/' && c2 === '/') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    // Raw string with backticks (no escapes, can span lines)
    if (c === '`') {
      i++;
      while (i < n && src[i] !== '`') i++;
      if (i < n) i++;
      continue;
    }

    // Interpreted string with double quotes
    if (c === '"') {
      i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === '"') i++;
      continue;
    }

    // Rune literal with single quotes (handle as a tiny string)
    if (c === "'") {
      i++;
      while (i < n && src[i] !== "'") {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === "'") i++;
      continue;
    }

    i++;
  }

  return out.text();
}

// ---------- Rust ----------

function stripRust(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i]!;
    const c2 = src[i + 1] ?? '';

    // Nested block comment /* ... /* ... */ ... */
    if (c === '/' && c2 === '*') {
      const start = i;
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (src[i] === '*' && src[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      out.blank(start, i);
      continue;
    }

    // Line comment
    if (c === '/' && c2 === '/') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    // String literals
    if (c === '"') {
      i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
      }
      if (i < n && src[i] === '"') i++;
      continue;
    }

    // Char literal — keep simple: skip 'x' or '\x'
    if (c === "'") {
      // Could be a lifetime, e.g. 'a, but those don't contain routing text
      i++;
      while (i < n && src[i] !== "'") {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === "'") i++;
      continue;
    }

    i++;
  }

  return out.text();
}

// ---------- Erlang ----------

/**
 * Erlang: `%` starts a line comment unless it sits inside a `"string"`, a
 * `'quoted atom'`, or is the character literal `$%`. Strings and quoted atoms
 * are left intact (a behaviour callback name can be a quoted atom); only the
 * comment text is blanked.
 */
function stripErlang(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i];

    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
      }
      if (i < n) i++;
      continue;
    }

    // Character literal: `$x`, `$\n`, `$%` — the next char (or escape) is data.
    if (c === '$') {
      i++;
      if (i < n && src[i] === '\\') i++;
      i++;
      continue;
    }

    if (c === '%') {
      let end = i;
      while (end < n && src[end] !== '\n') end++;
      out.blank(i, end);
      i = end;
      continue;
    }

    i++;
  }

  return out.text();
}

// ---------- Zig ----------

function stripZig(src: string): string {
  const out = new BlankedText(src);
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i]!;
    const c2 = src[i + 1] ?? '';

    if (c === '/' && c2 === '/') {
      const start = i;
      while (i < n && src[i] !== '\n') i++;
      out.blank(start, i);
      continue;
    }

    if (c === '\\' && c2 === '\\') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }

    if (c === '"' || c === "'") {
      const quote = c;
      i++;
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (i < n && src[i] === quote) i++;
      continue;
    }

    i++;
  }

  return out.text();
}
