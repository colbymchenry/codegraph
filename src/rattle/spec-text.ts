/**
 * Rattle's spec text: the AnTT in a `.antt` file and between the braces of a
 * contract (`ensures { result ≡ specs.larger x y }`).
 *
 * AnTT's words are any run of characters but white space and the delimiters
 * below, so `get_elem?`, `max-proof` and `≤-refl` are each one name. This is
 * the one reader of it: the extractor of `.antt` files, the names a contract
 * uses and the text Rust's rules must not see all start here. Every scan is
 * one pass over the text.
 */

/** White space, a comment's start, a string, a byte literal, an escaped name, a delimiter, or a word. */
const TOKEN = /\s+|--[^\n]*|\{-|"[^"\\\n]*(?:\\[^\n][^"\\\n]*)*"?|b'(?:[ -&(-[\]-~]|\\[\\"'nrt0])'(?=[\s(){}.;,@"«»⦃⦄]|$)|«[^»\n]*»?|[(){}.;,@»⦃⦄]|[^\s(){}.;,@"«»⦃⦄]+/uy;

export interface SpecToken {
  kind: 'word' | 'string' | 'mark';
  /** A name without the quotes of `«data»`. */
  text: string;
  start: number;
  end: number;
}

/** The index after the `{- … -}` comment that opens at `at`; comments nest. */
function commentEnd(text: string, at: number, end: number): number {
  const edge = /\{-|-\}/g;
  edge.lastIndex = at + 2;
  let depth = 1;
  for (let m = edge.exec(text); m && m.index < end; m = edge.exec(text)) {
    depth += m[0] === '{-' ? 1 : -1;
    if (depth === 0) return m.index + 2;
  }
  return end;
}

/** The tokens of `text` from `start` to `end`, without comments and white space. */
export function* specTokens(text: string, start = 0, end = text.length): Generator<SpecToken> {
  const token = new RegExp(TOKEN);
  let at = start;
  while (at < end) {
    token.lastIndex = at;
    const found = token.exec(text)?.[0];
    if (found === undefined) { at++; continue; }
    if (found === '{-') { at = commentEnd(text, at, end); continue; }
    const from = at;
    at += found.length;
    if (found.startsWith('--') || /^\s/u.test(found)) continue;
    const escaped = found[0] === '«' && found.length > 1;
    yield {
      kind: escaped ? 'word' : /^(?:"|b'.+'$)/u.test(found) ? 'string' : /^[(){}.;,@»⦃⦄«]$/u.test(found) ? 'mark' : 'word',
      text: escaped ? found.slice(1).replace(/»$/u, '') : found,
      start: from,
      end: at,
    };
  }
}

/** The index after the `}` that closes the block opening at `open`, or -1. */
export function specBlockEnd(text: string, open: number): number {
  let depth = 0;
  for (const token of specTokens(text, open)) {
    if (token.kind !== 'mark') continue;
    if (token.text === '{') depth++;
    else if (token.text === '}' && --depth === 0) return token.end;
  }
  return -1;
}

/** What a contract's first word can be (`for "x86-64" {` is an `asm fn`'s body for one processor); the ones that could be a name are clauses only behind what can end a signature. */
const CONTRACT = /\/\/[^\n]*|\/\*|\bb?c?r(#*)"|"|'(?:\\[^\n]|[^\\'\n])'|\b(?:(requires|ensures)|(always|canceled|panics_only_if|total_if|spec)|(ghost)|(prove)\s*!|for\s*"[^"\n]*"\s*(\{))(?![\w!])/g;
/** What stands between a clause's first word and its text: `ensures* name for "x86_64" {`. */
const CLAUSE_HEAD = /\s*\*?\s*(?:[A-Za-z_]\w*\s*)?(?:for\s*"[^"\n]*"\s*)?(?=\{)/y;
const GHOST_HEAD = /\s*(?:[A-Za-z_]\w*\s*[:=]?\s*)?(?=\{)/y;
const GHOST_VALUE = /\s*=\s*(?=\{)/y;
const PROVE_HEAD = /\s*(?=\{)/y;
const NOT_A_SIGNATURE = /(?:^|[^\w])(?:match|if|while|in|for|else|return|impl|struct|enum|union|trait|mod|let|move|loop|unsafe|as|dyn|ref|mut|break|yield|await)$/;

/** The index after the block comment that opens at `at`; Rust's nest. */
function rustCommentEnd(text: string, at: number): number {
  const edge = /\/\*|\*\//g;
  edge.lastIndex = at + 2;
  let depth = 1;
  for (let m = edge.exec(text); m; m = edge.exec(text)) {
    depth += m[0] === '/*' ? 1 : -1;
    if (depth === 0) return edge.lastIndex;
  }
  return text.length;
}

function matchAt(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : -1;
}

/**
 * `source` as the Rust it is without its proofs: every contract clause, ghost
 * item and `prove!` block of a Rattle file turned to spaces, line by line, so
 * that each position still means the same. Rules that read Rust's source read
 * this.
 */
export function withoutContracts(source: string): string {
  if (!/\b(?:requires|ensures|always|canceled|panics_only_if|total_if|spec|ghost|prove|for\s*")/.test(source)) return source;
  const parts: string[] = [];
  let kept = 0;
  const blank = (from: number, to: number): void => {
    parts.push(source.slice(kept, from), source.slice(from, to).replace(/[^\r\n]/g, ' '));
    kept = to;
  };
  const next = new RegExp(CONTRACT);
  for (let m = next.exec(source); m; m = next.exec(source)) {
    const at = m.index;
    if (m[0] === '/*') { next.lastIndex = rustCommentEnd(source, at); continue; }
    if (m[1] !== undefined) {
      const close = source.indexOf(`"${m[1]}`, next.lastIndex);
      next.lastIndex = close < 0 ? source.length : close + 1 + m[1].length;
      continue;
    }
    if (m[0] === '"') {
      const close = matchAt(/[^"\\]*(?:\\[\s\S][^"\\]*)*"/y, source, at + 1);
      next.lastIndex = close < 0 ? source.length : close;
      continue;
    }
    if (!m[2] && !m[3] && !m[4] && !m[5] && !m[6]) continue;
    if (m[3]) {
      // `match spec {` and `self.always {` are Rust: a clause follows a
      // signature's `)`, its return type or the clause before it.
      const before = source.slice(Math.max(0, at - 64), at).trimEnd();
      if (!/[\w)}\]>"]$/.test(before) || NOT_A_SIGNATURE.test(before)) continue;
    }
    const open = m[6] ? next.lastIndex - 1 : matchAt(m[5] ? PROVE_HEAD : m[4] ? GHOST_HEAD : CLAUSE_HEAD, source, next.lastIndex);
    if (open < 0) continue;
    let end = specBlockEnd(source, open);
    const value = m[4] && end > 0 ? matchAt(GHOST_VALUE, source, end) : -1;
    if (value > 0) end = specBlockEnd(source, value);
    if (end < 0) break;
    blank(at, end);
    next.lastIndex = end;
  }
  if (kept === 0) return source;
  parts.push(source.slice(kept));
  return parts.join('');
}
