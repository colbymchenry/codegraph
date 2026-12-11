/**
 * Whether every call written against one signature still fits another.
 * `codegraph diff` reads it before calling a changed signature a break: adding
 * an optional parameter at the end leaves existing calls valid.
 *
 * A signature is the parameter list and return type as the extractor kept it,
 * `(items: string[], prefix: string): string[]`, in whatever the language
 * writes. Anything this can't read with confidence counts as incompatible, so
 * the worst it does is report a change that was harmless.
 */

interface ParsedSignature {
  /** Text before and after the parameter list, whitespace collapsed. */
  before: string;
  after: string;
  params: string[];
}

const OPEN = '([{<';
const CLOSE = ')]}>';

/** True when `after` is `before` plus, at most, optional parameters at the end. */
export function acceptsSameCalls(before: string | undefined, after: string | undefined): boolean {
  if (before === after) return true;
  if (!before || !after) return false;
  const a = parseSignature(before);
  const b = parseSignature(after);
  if (!a || !b) return false;
  if (a.before !== b.before || a.after !== b.after) return false;
  if (b.params.length < a.params.length) return false;
  return a.params.every((p, i) => p === b.params[i]) && b.params.slice(a.params.length).every(isOptionalParam);
}

function parseSignature(text: string): ParsedSignature | null {
  const open = text.indexOf('(');
  if (open < 0) return null;
  const params: string[] = [];
  const stack: string[] = [];
  let from = open + 1;
  let quote = '';
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (OPEN.includes(ch)) {
      stack.push(ch);
    } else if (CLOSE.includes(ch)) {
      // The `>` of an arrow (`=>`, `->`) closes nothing.
      if (ch === '>' && (text[i - 1] === '=' || text[i - 1] === '-')) continue;
      if (stack.pop() !== OPEN[CLOSE.indexOf(ch)]) return null;
      if (stack.length > 0) continue;
      params.push(text.slice(from, i));
      // A trailing comma, or no parameters at all, leaves an empty last one.
      if (params[params.length - 1]!.trim() === '') params.pop();
      return { before: squash(text.slice(0, open)), after: squash(text.slice(i + 1)), params: params.map(squash) };
    } else if (ch === ',' && stack.length === 1) {
      params.push(text.slice(from, i));
      from = i + 1;
    }
  }
  return null;
}

function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** A parameter a call may leave out: `x?: T`, `x = 1`, `...xs`, `*args`, `vararg xs`. */
function isOptionalParam(param: string): boolean {
  const top = topLevel(param);
  if (/(^|[^=!<>])=(?![=>])/.test(top)) return true;
  if (/^\*/.test(top) || top.includes('...') || /^vararg\s/.test(top)) return true;
  // The `?` follows the name: `x?: T`. After the type (`x: Int?`, `int? x`) it
  // means nullable, and the argument is still required.
  return /^(?:[\w$]+\s+)*[\w$]+\?\s*(?::|$)/.test(top);
}

/** The parameter without what its quotes and brackets hold, where an `=` is not a default. */
function topLevel(text: string): string {
  const param = text.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
  let depth = 0;
  let out = '';
  for (let i = 0; i < param.length; i += 1) {
    const ch = param[i]!;
    if (OPEN.includes(ch)) depth += 1;
    else if (CLOSE.includes(ch) && !(ch === '>' && (param[i - 1] === '=' || param[i - 1] === '-'))) depth -= 1;
    else if (depth === 0) out += ch;
  }
  return squash(out);
}
