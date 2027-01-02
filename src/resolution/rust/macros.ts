/**
 * What a call of a `macro_rules!` macro of the project writes: the rule its
 * arguments match, with the arguments put in place. Impls, functions and types
 * are often declared this way (`impl_from!(A, B)`, `cfg_net! { … }`), and what
 * is said of them decides what the calls around them reach.
 *
 * Written text keeps where each part of it came from, so a function handed to
 * a macro whole is still the one in the file.
 */
import { lexRust, RustParser, T, type Tokens } from './syntax';

type Node =
  | { k: 'tok'; at: number }
  | { k: 'group'; at: number; inner: Node[] }
  | { k: 'var'; name: string; frag: string }
  | { k: 'rep'; inner: Node[]; sep: number; op: string; names: string[] };

type Bound = { from: number; to: number } | { each: Bound[] };
type Bindings = Map<string, Bound>;

interface Rules { t: Tokens; rules: Array<{ pattern: Node[]; body: Node[] }> }

/** Text a macro wrote, with the place in the caller's text each part was taken from. */
export interface Written {
  text: string;
  /** The offset in the text of the call that an offset in `text` was copied from; -1 for the macro's own words. */
  origin(at: number): number;
}

const MAX_STEPS = 200_000;
const MAX_TEXT = 400_000;

class Stop extends Error {}

const textOf = (t: Tokens, i: number): string => t.src.slice(t.start[i]!, t.end[i]!);
const isPunct = (t: Tokens, i: number, c: string): boolean => t.kind[i] === T.Punct && t.src.charCodeAt(t.start[i]!) === c.charCodeAt(0);

/** A pattern's tokens, or a body's, as a tree. */
function readNodes(t: Tokens, from: number, to: number, pattern: boolean): Node[] {
  const out: Node[] = [];
  for (let p = from; p < to;) {
    if (isPunct(t, p, '$')) {
      const close = t.match[p + 1]!;
      if (isPunct(t, p + 1, '(') && close > 0) {
        const inner = readNodes(t, p + 2, close, pattern);
        let q = close + 1;
        let sep = -1;
        if (!/^[*+?]$/.test(textOf(t, q)) || (!isPunct(t, q, '?') && /^[*+]$/.test(textOf(t, q + 1)))) sep = q++;
        const op = textOf(t, q);
        if (!/^[*+?]$/.test(op)) throw new Stop();
        out.push({ k: 'rep', inner, sep, op, names: namesIn(inner) });
        p = q + 1;
        continue;
      }
      if (t.kind[p + 1] !== T.Ident) throw new Stop();
      const name = textOf(t, p + 1);
      if (pattern && isPunct(t, p + 2, ':')) {
        out.push({ k: 'var', name, frag: textOf(t, p + 3) });
        p += 4;
      } else {
        out.push({ k: 'var', name, frag: '' });
        p += 2;
      }
      continue;
    }
    const close = t.match[p]!;
    if (close > 0) {
      out.push({ k: 'group', at: p, inner: readNodes(t, p + 1, close, pattern) });
      p = close + 1;
      continue;
    }
    out.push({ k: 'tok', at: p++ });
  }
  return out;
}

function namesIn(nodes: readonly Node[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    if (n.k === 'var') out.push(n.name);
    else if (n.k === 'rep') out.push(...n.names);
    else if (n.k === 'group') out.push(...namesIn(n.inner));
  }
  return out;
}

/** The rules of a `macro_rules!`, from the text between its brackets; null when they can't be read. */
export function readMacroRules(src: string, range: readonly [number, number]): Rules | null {
  // A copy of the rules, not to keep all of the file for them.
  const t = lexRust(Buffer.from(src.slice(range[0], range[1])).toString(), undefined, undefined, true);
  const rules: Rules['rules'] = [];
  try {
    for (let p = 0; p < t.n;) {
      const close = t.match[p]!;
      if (close <= 0 || !isPunct(t, close + 1, '=') || !isPunct(t, close + 2, '>')) return null;
      const open = close + 3;
      const end = t.match[open]!;
      if (!(end > 0)) return null;
      rules.push({ pattern: readNodes(t, p + 1, close, true), body: readNodes(t, open + 1, end, false) });
      p = end + 1;
      if (isPunct(t, p, ';')) p++;
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    return null;
  }
  return { t, rules };
}

class Matcher {
  private steps = 0;
  private readonly parser: RustParser;
  constructor(private readonly t: Tokens, private readonly rules: Tokens) {
    this.parser = new RustParser(t);
  }

  /** The place past what `nodes` match from `p`, or -1. */
  match(nodes: readonly Node[], p: number, end: number, out: Bindings): number {
    const { t, rules } = this;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!;
      if (++this.steps > MAX_STEPS) throw new Stop();
      // `/// text` is `#[doc = "text"]`.
      if (t.kind[p] === T.Doc && p < end && n.k === 'tok' && isPunct(rules, n.at, '#')) {
        const next = nodes[++i];
        if (next?.k !== 'group') return -1;
        for (const name of namesIn(next.inner)) out.set(name, { from: p, to: p + 1 });
        p++;
        continue;
      }
      switch (n.k) {
        case 'tok':
          if (p >= end || textOf(t, p) !== textOf(rules, n.at)) return -1;
          p++;
          break;
        case 'group': {
          const close = p < end ? t.match[p]! : 0;
          if (close <= 0 || textOf(t, p) !== textOf(rules, n.at)) return -1;
          if (this.match(n.inner, p + 1, close, out) !== close) return -1;
          p = close + 1;
          break;
        }
        case 'var': {
          const to = this.parser.fragment(n.frag, p, end);
          if (to < 0) return -1;
          out.set(n.name, { from: p, to });
          p = to;
          break;
        }
        case 'rep': {
          const each: Bindings[] = [];
          let at = p;
          while (at < end || each.length === 0) {
            const one: Bindings = new Map();
            const next = at < end ? this.match(n.inner, at, end, one) : -1;
            if (next < 0 || next === at) break;
            each.push(one);
            p = next;
            at = next;
            if (n.op === '?') break;
            if (n.sep >= 0) {
              if (at >= end || textOf(t, at) !== textOf(rules, n.sep)) break;
              at++;
            }
          }
          if (n.op === '+' && each.length === 0) return -1;
          for (const name of n.names) out.set(name, { each: each.map((m) => m.get(name)!) });
          break;
        }
      }
    }
    return p;
  }
}

/** Write what a macro's rules make of the arguments in `src` from `args[0]` to `args[1]`. */
export function expandMacro(rules: Rules, src: string, args: readonly [number, number], crate: string): Written | null {
  const t = lexRust(src, args[0], args[1], true);
  try {
    const matcher = new Matcher(t, rules.t);
    for (const rule of rules.rules) {
      const found: Bindings = new Map();
      if (matcher.match(rule.pattern, 0, t.n, found) === t.n) return write(rule.body, rules.t, t, found, crate);
    }
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
  }
  return null;
}

function write(body: readonly Node[], rules: Tokens, t: Tokens, found: Bindings, crate: string): Written {
  const parts: string[] = [];
  const outs: number[] = [];
  const froms: number[] = [];
  let length = 0;
  let last = -2;
  const put = (text: string, from: number): void => {
    if (text === '') return;
    if (length + text.length > MAX_TEXT) throw new Stop();
    outs.push(length);
    froms.push(from);
    parts.push(text);
    length += text.length;
  };
  /** A token of the macro's own, against the one before it as it was written. */
  const own = (i: number): void => {
    if (last < 0 || last !== i - 1 || rules.end[last] !== rules.start[i]) put(' ', -1);
    put(rules.kind[i] === T.Doc ? '#[doc]' : textOf(rules, i), -1);
    last = i;
  };
  const go = (nodes: readonly Node[], env: Bindings): void => {
    for (const n of nodes) {
      switch (n.k) {
        case 'tok': own(n.at); break;
        case 'group': own(n.at); go(n.inner, env); last = -2; own(rules.match[n.at]!); break;
        case 'var': {
          last = -2;
          put(' ', -1);
          const bound = env.get(n.name);
          if (n.name === 'crate' && !bound) put(crate, -1);
          else if (bound && 'from' in bound) { if (t.kind[bound.from] === T.Doc && bound.to === bound.from + 1) put('doc', -1); else if (bound.to > bound.from) put(t.src.slice(t.start[bound.from]!, t.end[bound.to - 1]!), t.start[bound.from]!); } else throw new Stop();
          break;
        }
        case 'rep': {
          const used = n.names.filter((name) => { const b = env.get(name); return b !== undefined && 'each' in b; });
          if (used.length === 0) throw new Stop();
          const count = Math.max(...used.map((name) => (env.get(name) as { each: Bound[] }).each.length));
          for (let i = 0; i < count; i++) {
            const inner = new Map(env);
            for (const name of used) { const one = (env.get(name) as { each: Bound[] }).each[i]; if (one) inner.set(name, one); }
            if (i > 0 && n.sep >= 0) { last = -2; own(n.sep); }
            last = -2;
            go(n.inner, inner);
          }
          last = -2;
          break;
        }
      }
    }
  };
  go(body, found);
  return {
    text: parts.join(''),
    origin(at) {
      let lo = 0;
      let hi = outs.length - 1;
      if (hi < 0) return -1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (outs[mid]! <= at) lo = mid; else hi = mid - 1; }
      return froms[lo]! < 0 ? -1 : froms[lo]! + at - outs[lo]!;
    },
  };
}
