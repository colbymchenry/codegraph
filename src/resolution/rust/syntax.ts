/**
 * A small reader of Rust source for resolution: a lexer, and a parser of items
 * (what a file declares, with its types) and of function bodies (expressions,
 * statements and patterns), enough to follow the types of values through a
 * function (./infer.ts).
 *
 * It reads programs that compile. What it can't read becomes a `bad` node or
 * an item left out, never an error: the calls in it stay with the name
 * strategies. Every node that a call can be written as keeps the offset its
 * text starts at, which is where the extractors place the reference.
 *
 * Both passes read each token a bounded number of times, so a file costs in
 * proportion to its size (docs/design/large-file-performance.md).
 */

// ───────────────────────────── tokens ─────────────────────────────

export const enum T { Eof, Ident, Life, Int, Float, Str, ByteStr, Char, Byte, Punct, Doc }

export interface Tokens {
  src: string;
  n: number;
  kind: Uint8Array;
  start: Int32Array;
  end: Int32Array;
  /** For an opening bracket, the token closing it; else 0. */
  match: Int32Array;
}

const IDENT = /[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*/y;
const NUMBER = /0[xob][\w]+|\d[\d_]*(?:\.(?![.A-Za-z_])[\d_]*)?(?:[eE][+-]?[\d_]+)?\w*/y;
const SPACE = /[ \t\r\n\f\v]+/y;
const LIFETIME = /'[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*/y;
const ESCAPED_CHAR = /'\\(?:x[0-9a-fA-F]{2}|u\{[^}']*\}|[^])'/y;
const PLAIN_CHAR = /'(?:[^\\'\n\ud800-\udbff]|[\ud800-\udbff][\udc00-\udfff])'/y;
const STRING_END = /["\\]/g;
const RAW_STRING = /b?c?r(#*)"/y;

/** Read `src` from `from` to `to` into tokens, without comments; with `docs`, one that documents an item is a token, as it is to a macro. */
export function lexRust(src: string, from = 0, to = src.length, docs = false): Tokens {
  let cap = Math.max(64, ((to - from) >> 2) + 16);
  let kind = new Uint8Array(cap);
  let start = new Int32Array(cap);
  let end = new Int32Array(cap);
  let n = 0;
  const push = (k: T, s: number, e: number): void => {
    if (n + 1 >= cap) {
      cap *= 2;
      const k2 = new Uint8Array(cap); k2.set(kind); kind = k2;
      const s2 = new Int32Array(cap); s2.set(start); start = s2;
      const e2 = new Int32Array(cap); e2.set(end); end = e2;
    }
    kind[n] = k; start[n] = s; end[n] = e; n++;
  };
  const at = (re: RegExp, i: number): number => {
    re.lastIndex = i;
    return re.test(src) ? re.lastIndex : -1;
  };
  const stringEnd = (i: number): number => {
    for (STRING_END.lastIndex = i; ;) {
      const m = STRING_END.exec(src);
      if (!m) return to;
      if (src.charCodeAt(m.index) === 34) return m.index + 1;
      STRING_END.lastIndex = m.index + 2;
    }
  };
  let i = from;
  while (i < to) {
    const c = src.charCodeAt(i);
    if (c === 32 || (c >= 9 && c <= 13)) { i = at(SPACE, i); continue; }
    if (c === 47) {
      const d = src.charCodeAt(i + 1);
      if (d === 47) {
        const nl = src.indexOf('\n', i);
        const end = nl < 0 ? to : Math.min(nl, to);
        if (docs && (src.charCodeAt(i + 2) === 33 || (src.charCodeAt(i + 2) === 47 && src.charCodeAt(i + 3) !== 47))) push(T.Doc, i, end);
        i = end;
        continue;
      }
      if (d === 42) {
        let depth = 1;
        let j = i + 2;
        while (j < to && depth > 0) {
          const a = src.charCodeAt(j);
          if (a === 47 && src.charCodeAt(j + 1) === 42) { depth++; j += 2; } else if (a === 42 && src.charCodeAt(j + 1) === 47) { depth--; j += 2; } else j++;
        }
        i = j;
        continue;
      }
    }
    if (c === 34) { const e = stringEnd(i + 1); push(T.Str, i, e); i = e; continue; }
    if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c > 127) {
      if (c === 114 || c === 98 || c === 99) {
        const d = src.charCodeAt(i + 1);
        if (d === 34 && c !== 114) { const e = stringEnd(i + 2); push(c === 98 ? T.ByteStr : T.Str, i, e); i = e; continue; }
        if (c === 98 && d === 39) {
          const e = Math.max(at(ESCAPED_CHAR, i + 1), at(PLAIN_CHAR, i + 1));
          if (e > 0) { push(T.Byte, i, e); i = e; continue; }
        }
        const open = at(RAW_STRING, i);
        if (open > 0) {
          const hashes = '#'.repeat(open - 1 - src.indexOf('r', i) - 1);
          const close = src.indexOf(`"${hashes}`, open);
          const e = close < 0 ? to : close + 1 + hashes.length;
          push(c === 98 ? T.ByteStr : T.Str, i, e);
          i = e;
          continue;
        }
        if (c === 114 && d === 35) {
          const e = at(IDENT, i + 2);
          if (e > 0) { push(T.Ident, i + 2, e); i = e; continue; }
        }
      }
      const e = at(IDENT, i);
      push(T.Ident, i, e);
      i = e;
      continue;
    }
    if (c >= 48 && c <= 57) {
      // `t.0.1`: a tuple's fields, not the number `0.1`.
      if (n > 0 && kind[n - 1] === T.Punct && src.charCodeAt(start[n - 1]!) === 46 && !(n > 1 && end[n - 2] === start[n - 1] && src.charCodeAt(start[n - 2]!) === 46)) {
        let e = i + 1;
        while (src.charCodeAt(e) >= 48 && src.charCodeAt(e) <= 57) e++;
        push(T.Int, i, e);
        i = e;
        continue;
      }
      const e = at(NUMBER, i);
      push(/^0[xob]/.test(src.slice(i, i + 2)) || !/[.]|\d[eE]|f(?:32|64)$/.test(src.slice(i, e)) ? T.Int : T.Float, i, e);
      i = e;
      continue;
    }
    if (c === 39) {
      const e = Math.max(at(ESCAPED_CHAR, i), at(PLAIN_CHAR, i));
      if (e > 0) { push(T.Char, i, e); i = e; continue; }
      const l = at(LIFETIME, i);
      if (l > 0) { push(T.Life, i, l); i = l; continue; }
    }
    push(T.Punct, i, i + 1);
    i++;
  }
  kind[n] = T.Eof; start[n] = to; end[n] = to;
  const match = new Int32Array(n + 1);
  const stack: number[] = [];
  for (let k = 0; k < n; k++) {
    if (kind[k] !== T.Punct) continue;
    const c = src.charCodeAt(start[k]!);
    if (c === 40 || c === 91 || c === 123) stack.push(k);
    else if (c === 41 || c === 93 || c === 125) {
      const want = c === 41 ? 40 : c === 93 ? 91 : 123;
      if (stack.length > 0 && src.charCodeAt(start[stack[stack.length - 1]!]!) === want) match[stack.pop()!] = k;
    }
  }
  return { src, n, kind, start, end, match };
}

// ───────────────────────────── syntax ─────────────────────────────

export interface Seg {
  name: string;
  args?: TyN[];
  /** `Item = T` among the arguments. */
  assoc?: Array<[string, TyN]>;
  /** `Item: Bound` among the arguments. */
  assocBounds?: Array<[string, TyN[]]>;
  /** `Fn(A, B) -> C`. */
  fn?: { params: TyN[]; ret: TyN | null };
}

export interface PathN {
  /** `<T as Trait>::name`: what stands in the angle brackets; `segs` are then the ones after it. */
  self?: TyN;
  trait?: PathN | null;
  global?: boolean;
  segs: Seg[];
}

export type TyN =
  | { k: 'path'; path: PathN }
  | { k: 'ref'; mut: boolean; ty: TyN }
  | { k: 'ptr'; ty: TyN }
  | { k: 'tuple'; tys: TyN[] }
  | { k: 'slice'; ty: TyN }
  | { k: 'array'; ty: TyN }
  | { k: 'fn'; params: TyN[]; ret: TyN | null }
  | { k: 'never' }
  | { k: 'infer' }
  | { k: 'dyn'; bounds: TyN[] }
  | { k: 'impl'; bounds: TyN[] }
  | { k: 'bad' };

export interface GenericParam { name: string; bounds: TyN[]; isConst: boolean; def?: TyN }
export interface Generics { params: GenericParam[]; where: Array<{ ty: TyN; bounds: TyN[] }> }

export type Pat =
  | { k: 'bind'; name: string; byRef: boolean; sub?: Pat; at: number }
  | { k: 'wild' }
  | { k: 'rest' }
  | { k: 'path'; path: PathN }
  | { k: 'ts'; path: PathN; pats: Pat[] }
  | { k: 'struct'; path: PathN; fields: Array<{ name: string; pat: Pat }> }
  | { k: 'tuple'; pats: Pat[] }
  | { k: 'slice'; pats: Pat[] }
  | { k: 'ref'; pat: Pat }
  | { k: 'lit'; e?: Expr }
  | { k: 'or'; pats: Pat[] };

export interface Block { k: 'block'; s: number; flavor: '' | 'async' | 'try' | 'const'; stmts: Stmt[]; tail?: Expr; label?: string }

export interface ClosureN { k: 'closure'; s: number; params: Array<{ pat: Pat; ty?: TyN }>; ret?: TyN; body: Expr; isAsync: boolean }

export type Expr =
  /** `last`: where its last name is. */
  | { k: 'path'; s: number; path: PathN; last?: number }
  | { k: 'lit'; s: number; t: 'int' | 'float' | 'str' | 'bstr' | 'char' | 'byte' | 'bool'; suffix?: string }
  | { k: 'call'; s: number; f: Expr; args: Expr[] }
  | { k: 'mcall'; s: number; recv: Expr; name: string; targs?: TyN[]; args: Expr[] }
  | { k: 'await'; s: number; e: Expr }
  | { k: 'try'; s: number; e: Expr }
  | { k: 'field'; s: number; e: Expr; name: string }
  | { k: 'index'; s: number; e: Expr; i: Expr }
  | { k: 'un'; s: number; op: string; e: Expr }
  | { k: 'ref'; s: number; mut: boolean; e: Expr }
  | { k: 'bin'; s: number; op: string; l: Expr; r: Expr }
  | { k: 'assign'; s: number; op: string; l: Expr; r: Expr }
  | { k: 'range'; s: number; l?: Expr; r?: Expr; inclusive: boolean }
  | { k: 'cast'; s: number; e: Expr; ty: TyN }
  | { k: 'if'; s: number; cond: Expr; then: Block; els?: Expr }
  | { k: 'let'; s: number; pat: Pat; e: Expr }
  | { k: 'while'; s: number; cond: Expr; body: Block }
  | { k: 'loop'; s: number; body: Block; label?: string }
  | { k: 'for'; s: number; pat: Pat; iter: Expr; body: Block }
  | { k: 'match'; s: number; e: Expr; arms: Array<{ pat: Pat; guard?: Expr; body: Expr }> }
  | ClosureN
  | Block
  | { k: 'struct'; s: number; path: PathN; fields: Array<{ name: string; e: Expr }>; base?: Expr }
  | { k: 'tuple'; s: number; es: Expr[] }
  | { k: 'array'; s: number; es: Expr[] }
  | { k: 'repeat'; s: number; e: Expr; n: Expr }
  | { k: 'ret'; s: number; e?: Expr }
  | { k: 'break'; s: number; e?: Expr; label?: string }
  | { k: 'continue'; s: number }
  /** `args`: what it is handed, read as expressions, or as statements (`stmts`); `range`: where that stands. */
  | { k: 'macro'; s: number; name: string; path: string[]; braces: boolean; range: [number, number]; args: Expr[]; stmts?: Block }
  | { k: 'bad'; s: number };

export type Stmt =
  | { k: 'let'; pat: Pat; ty?: TyN; init?: Expr; els?: Block }
  | { k: 'expr'; e: Expr; semi: boolean };

/** `pin`: marked `#[pin]` for pin-project. */
export interface FieldN { name: string; ty: TyN; pin?: boolean }
export interface VariantN { name: string; shape: 'unit' | 'tuple' | 'struct'; fields: FieldN[] }

/** `cfgOff`: under a `cfg` that holds on no Unix host, or never. Such an item is kept, behind its alternatives. */
interface ItemBase { name: string; at: number; cfgOff?: boolean; pub: boolean }

export interface FnN extends ItemBase {
  k: 'fn';
  generics: Generics;
  /** The type of `self`, as written or implied (`&self` is `&Self`); none for an associated function. */
  self?: TyN;
  params: Array<{ pat: Pat; ty: TyN }>;
  ret: TyN | null;
  isAsync: boolean;
  /** The body, from its `{` to past its `}`. */
  body?: [number, number];
}
export interface AdtN extends ItemBase { k: 'adt'; kind: 'struct' | 'enum' | 'union'; generics: Generics; shape: 'unit' | 'tuple' | 'struct'; fields: FieldN[]; variants: VariantN[];
  /** Each path `#[derive(…)]` names. */
  derives: string[][];
}
export interface TraitN extends ItemBase { k: 'trait'; generics: Generics; supers: TyN[]; items: Item[] }
export interface ImplN extends ItemBase { k: 'impl'; generics: Generics; trait: PathN | null; negative: boolean; self: TyN; items: Item[] }
export interface AliasN extends ItemBase { k: 'alias'; generics: Generics; bounds: TyN[]; ty: TyN | null }
export interface ConstN extends ItemBase { k: 'const'; ty: TyN; init?: [number, number] }
export interface ModN extends ItemBase { k: 'mod'; items: Item[] | null; paths: string[] }
export interface UseN extends ItemBase { k: 'use'; leaves: Array<{ segs: string[]; global: boolean; local: string; glob: boolean }> }
export interface ExternCrateN extends ItemBase { k: 'extern'; local: string }
/** `rules`: what stands between its brackets. */
export interface MacroN extends ItemBase { k: 'macro'; rules: [number, number] }
/** A macro called where items go: what it is handed, and the items that holds, read as they stand. */
export interface InvokeN extends ItemBase { k: 'invoke'; args: [number, number]; items: Item[] }
export type Item = FnN | AdtN | TraitN | ImplN | AliasN | ConstN | ModN | UseN | ExternCrateN | MacroN | InvokeN;

/** The items a `{…}` inside a function declares, in the block around it. */
export interface BlockItems { open: number; close: number; parent: BlockItems | null; items: Item[] }

export interface FileSyntax {
  items: Item[];
  /** Each function body's blocks that declare items, by the offset of their `{`. */
  blocks: Map<number, BlockItems>;
  lineStarts: Int32Array;
}

const NO_GENERICS: Generics = { params: [], where: [] };
const BAD_TY: TyN = { k: 'bad' };
const SELF_TY: TyN = { k: 'path', path: { segs: [{ name: 'Self' }] } };
const ITEM_WORDS: ReadonlySet<string> = new Set([
  'use', 'fn', 'struct', 'enum', 'trait', 'impl', 'mod', 'const', 'static', 'type', 'pub', 'unsafe', 'async', 'extern', 'macro_rules', 'union', 'auto',
]);
const KEYWORDS: ReadonlySet<string> = new Set([
  'as', 'break', 'const', 'continue', 'else', 'enum', 'extern', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut',
  'pub', 'ref', 'return', 'static', 'struct', 'trait', 'type', 'unsafe', 'use', 'where', 'while', 'dyn', 'async', 'await',
]);

/** A list as long as what is in it: one grown by `push` keeps room for more, and these are kept by the hundred thousand. */
const tight = <X>(list: X[]): X[] => (list.length === 0 ? [] : list.slice());

/** Past this nesting a body is given up on, rather than the stack. */
const MAX_DEPTH = 220;

class Bail extends Error {}

/** The names and the types of one name that the files of a project share. */
export interface RustNames { words: Map<string, string>; types: Map<string, TyN> }

export class RustParser {
  private p = 0;
  private depth = 0;
  private blocks = new Map<number, BlockItems>();

  /** `names`: for syntax that is kept, the names and plain types met before, to have each of them once. */
  constructor(private readonly t: Tokens, private readonly names: RustNames | null = null) {}

  // ── reading tokens ──

  private is(c: number, p = this.p): boolean {
    return this.t.kind[p] === T.Punct && this.t.src.charCodeAt(this.t.start[p]!) === c;
  }

  /** Two punctuation characters with nothing between them: `::`, `->`. */
  private is2(a: number, b: number, p = this.p): boolean {
    return this.is(a, p) && this.is(b, p + 1) && this.t.end[p] === this.t.start[p + 1];
  }

  private word(p = this.p): string {
    if (this.t.kind[p] !== T.Ident) return '';
    const word = this.t.src.slice(this.t.start[p]!, this.t.end[p]!);
    return this.names && word.length > 12 ? this.kept(word) : word;
  }

  /** A copy of a word: a longer slice of a file's text holds on to all of it. */
  private kept(word: string, words = this.names?.words): string {
    if (!words) return word;
    let own = words.get(word);
    if (own === undefined) words.set(own = Buffer.from(word).toString(), own);
    return own;
  }

  /** Whether the token is the word `w`, and no raw identifier spelled like it. */
  private isWord(w: string, p = this.p): boolean {
    return this.t.kind[p] === T.Ident && this.t.end[p]! - this.t.start[p]! === w.length && this.t.src.startsWith(w, this.t.start[p]!) &&
      this.t.src.charCodeAt(this.t.start[p]! - 1) !== 35;
  }

  private eat(c: number): boolean {
    if (!this.is(c)) return false;
    this.p++;
    return true;
  }

  private eat2(a: number, b: number): boolean {
    if (!this.is2(a, b)) return false;
    this.p += 2;
    return true;
  }

  private eatWord(w: string): boolean {
    if (!this.isWord(w)) return false;
    this.p++;
    return true;
  }

  private at(p = this.p): number {
    return this.t.start[p]!;
  }

  private done(end: number): boolean {
    return this.p >= end || this.p >= this.t.n;
  }

  /** The token after the bracket group opening at `p`. */
  private past(p: number): number {
    const m = this.t.match[p]!;
    return m > 0 ? m + 1 : this.t.n;
  }

  /** The token past a macro's fragment of kind `frag` that starts at `p`, or -1 when none does. */
  fragment(frag: string, p: number, end: number): number {
    if (frag === 'vis') {
      if (!this.isWord('pub', p) || p >= end) return p;
      return this.is(40, p + 1) && /^(?:crate|super|self|in)$/.test(this.word(p + 2)) ? this.past(p + 1) : p + 1;
    }
    if (p >= end) return -1;
    const past = (f: () => unknown): number => {
      this.p = p;
      this.depth = 0;
      try {
        f();
        return this.p > p && this.p <= end ? this.p : -1;
      } catch (e) {
        if (!(e instanceof Bail)) throw e;
        return -1;
      }
    };
    switch (frag) {
      case 'tt': return this.t.match[p]! > 0 ? this.past(p) : p + 1;
      case 'ident': return this.t.kind[p] === T.Ident ? p + 1 : -1;
      case 'lifetime': return this.t.kind[p] === T.Life ? p + 1 : -1;
      case 'literal': {
        const at = this.is(45, p) ? p + 1 : p;
        const k = this.t.kind[at]!;
        return (k >= T.Int && k <= T.Byte) || this.isWord('true', at) || this.isWord('false', at) ? at + 1 : -1;
      }
      case 'block': return this.is(123, p) ? this.past(p) : -1;
      case 'ty': return past(() => this.parseType());
      case 'path': return past(() => this.parsePath(true));
      case 'pat': return past(() => this.parsePattern());
      case 'pat_param': return past(() => this.parsePattern(true));
      case 'expr': case 'expr_2021': return past(() => this.parseExpr());
      // A `;` alone is a statement too.
      case 'stmt': return this.is(59, p) ? p + 1 : past(() => { if (!this.isWord('let')) { this.parseExpr(); return; } while (this.p < end && !this.is(59)) this.p = this.t.match[this.p]! > 0 ? this.past(this.p) : this.p + 1; });
      case 'item': return past(() => { const items: Item[] = []; this.parseItem(items, null); if (items.length === 0) throw new Bail(); });
      case 'meta': return past(() => {
        this.parsePath(true);
        if (this.t.match[this.p]! > 0) this.p = this.past(this.p); else if (this.eat(61)) this.parseExpr();
      });
      default: return -1;
    }
  }

  // ── items ──

  parseFile(): FileSyntax {
    const items = this.parseItems(this.t.n, null);
    const starts = [0];
    const src = this.t.src;
    for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) starts.push(i + 1);
    return { items, blocks: this.blocks, lineStarts: Int32Array.from(starts) };
  }

  private parseItems(end: number, block: BlockItems | null): Item[] {
    const items: Item[] = [];
    while (!this.done(end)) {
      const before = this.p;
      try {
        this.parseItem(items, block);
      } catch (e) {
        if (!(e instanceof Bail)) throw e;
        this.p = Math.max(this.p, before);
      }
      if (this.p === before) this.p = this.t.match[this.p]! > 0 ? this.past(this.p) : this.p + 1;
    }
    return tight(items);
  }

  /** Outer attributes: what resolution needs of them. */
  private attributes(): { derives: string[][]; cfgOff: boolean; paths: string[]; pin: boolean; projects: boolean; projection?: string } {
    let derives: string[][] = [];
    let cfgOff = false;
    const paths: string[] = [];
    let pin = false;
    let projects = false;
    let projection: string | undefined;
    while (this.is(35) || this.t.kind[this.p] === T.Doc) {
      if (this.t.kind[this.p] === T.Doc) { this.p++; continue; }
      const open = this.is(33, this.p + 1) ? this.p + 2 : this.p + 1;
      if (!this.is(91, open)) throw new Bail();
      const end = this.past(open);
      let at = open + 1;
      while (this.is2(58, 58, at + 1)) at += 3;
      const name = this.word(at);
      if (name === 'pin') pin = true;
      if (name === 'pin_project' || name === 'project') {
        projects = true;
        const m = /\bproject\s*=\s*(\w+)/.exec(this.t.src.slice(this.at(open), this.at(end - 1)));
        if (m) projection = this.kept(m[1]!);
      }
      if (name === 'derive' || (name === 'cfg_attr' && this.hasWord('derive', open, end))) {
        const text = this.t.src.slice(this.at(open), this.at(end - 1));
        derives = derives.concat([...text.slice(text.indexOf('derive') + 6).matchAll(/((?:\w+\s*::\s*)*\w+)\s*(?=[,)])/g)].map((m) => this.kept(m[1]!).split(/\s*::\s*/)));
      } else if (name === 'cfg') {
        if (this.cfgHolds(open + 2, end - 1) === false) cfgOff = true;
      }
      if (name === 'path' || name === 'cfg_attr') {
        const m = /\bpath\s*=\s*"([^"]+)"/.exec(this.t.src.slice(this.at(open), this.at(end - 1)));
        if (m) paths.push(this.kept(m[1]!));
      }
      this.p = end;
    }
    return { derives, cfgOff, paths, pin, projects, projection };
  }

  private hasWord(w: string, from: number, to: number): boolean {
    for (let p = from; p < to; p++) if (this.isWord(w, p)) return true;
    return false;
  }

  /** Whether a `cfg(…)` holds on a Unix host: null where that depends on more than the host. */
  private cfgHolds(open: number, end: number): boolean | null {
    let p = open;
    const read = (): boolean | null => {
      const w = this.word(p);
      p++;
      if (this.is(40, p)) {
        const close = this.t.match[p]!;
        p++;
        const parts: Array<boolean | null> = [];
        while (p < close) {
          parts.push(read());
          while (p < close && !this.is(44, p)) p++;
          p++;
        }
        p = close + 1;
        if (w === 'not') return parts[0] === undefined || parts[0] === null ? null : !parts[0];
        if (w === 'all') return parts.includes(false) ? false : parts.includes(null) ? null : true;
        if (w === 'any') return parts.includes(true) ? true : parts.includes(null) ? null : parts.length > 0 ? false : false;
        return null;
      }
      if (this.is(61, p)) {
        const value = this.t.src.slice(this.at(p + 1) + 1, this.t.end[p + 1]! - 1);
        p += 2;
        if (w === 'target_os' || w === 'target_family') return value === 'unix' || value === 'linux' ? true : value === 'windows' || value === 'wasm' || value === 'wasi' ? false : w === 'target_os' ? false : null;
        if (w === 'target_arch') return value.startsWith('wasm') ? false : null;
        return null;
      }
      if (w === 'unix' || w === 'test') return true;
      if (w === 'windows' || w === 'miri' || w === 'loom' || w === 'fuzzing' || w === 'doc' || w === 'docsrs' || w === 'kani') return false;
      return null;
    };
    return this.is(40, open) && p++ < end ? read() : null;
  }

  private parseItem(out: Item[], block: BlockItems | null): void {
    const attrs = this.attributes();
    const at = this.at();
    let pub = false;
    if (this.eatWord('pub')) {
      pub = true;
      if (this.is(40)) {
        // `pub(crate)`, not a tuple struct's `pub (A, B)`.
        if (/^(?:crate|super|self|in)$/.test(this.word(this.p + 1))) this.p = this.past(this.p);
      }
    }
    const base = { at, pub, cfgOff: attrs.cfgOff || undefined };
    // Qualifiers before `fn`, `impl`, `trait`.
    let isAsync = false;
    for (;;) {
      const w = this.word();
      if (w === 'const' && !/^(?:fn|unsafe|async|extern)$/.test(this.word(this.p + 1))) break;
      if (w === 'async') isAsync = true;
      if (w === 'extern') {
        if (this.isWord('crate', this.p + 1)) {
          const name = this.word(this.p + 2);
          const local = this.isWord('as', this.p + 3) ? this.word(this.p + 4) : name;
          while (!this.done(this.t.n) && !this.eat(59)) this.p++;
          out.push({ k: 'extern', ...base, name, local });
          return;
        }
        this.p++;
        if (this.t.kind[this.p] === T.Str) this.p++;
        if (this.is(123)) {
          const end = this.t.match[this.p]!;
          this.p++;
          const inner = this.parseItems(end, block);
          out.push(...inner);
          this.p = end + 1;
          return;
        }
        continue;
      }
      if (w === 'unsafe' || w === 'default' || w === 'async' || w === 'const' || w === 'auto' || w === 'safe') {
        if (w !== 'const' && w !== 'async' && !/^(?:fn|impl|trait|unsafe|async|extern|const|auto|type|mod)$/.test(this.word(this.p + 1))) break;
        this.p++;
        continue;
      }
      break;
    }
    const w = this.word();
    switch (w) {
      case 'use': this.p++; out.push(this.parseUse(base)); return;
      case 'fn': this.p++; out.push(this.parseFn(base, isAsync, block)); return;
      case 'mod': {
        const name = this.word(this.p + 1);
        this.p += 2;
        if (this.is(123)) {
          const end = this.t.match[this.p]!;
          if (end <= 0) throw new Bail();
          this.p++;
          const items = this.parseItems(end, null);
          this.p = end + 1;
          out.push({ k: 'mod', ...base, name, items, paths: attrs.paths });
        } else {
          this.eat(59);
          out.push({ k: 'mod', ...base, name, items: null, paths: attrs.paths });
        }
        return;
      }
      case 'struct': case 'union': case 'enum': {
        if (this.t.kind[this.p + 1] !== T.Ident) break;
        const name = this.word(this.p + 1);
        this.p += 2;
        let generics = this.parseGenerics();
        if (w === 'enum') {
          generics = this.parseWhere(generics);
          const variants = this.parseVariants();
          out.push(...withProjection({ k: 'adt', ...base, name, kind: 'enum', generics, shape: 'unit', fields: [], variants, derives: attrs.derives }, attrs));
          return;
        }
        let shape: AdtN['shape'] = 'unit';
        let fields: FieldN[] = [];
        if (this.is(40)) {
          shape = 'tuple';
          fields = this.parseTupleFields();
        }
        generics = this.parseWhere(generics);
        if (this.is(123)) {
          shape = 'struct';
          fields = this.parseNamedFields();
        } else this.eat(59);
        out.push(...withProjection({ k: 'adt', ...base, name, kind: w, generics, shape, fields, variants: [], derives: attrs.derives }, attrs));
        return;
      }
      case 'trait': {
        const name = this.word(this.p + 1);
        this.p += 2;
        let generics = this.parseGenerics();
        const supers = this.eat(58) ? this.parseBounds() : [];
        generics = this.parseWhere(generics);
        for (const c of generics.where) if (c.ty.k === 'path' && c.ty.path.segs.length === 1 && !c.ty.path.self && c.ty.path.segs[0]!.name === 'Self') supers.push(...c.bounds);
        if (!this.is(123)) { this.skipToSemi(); return; }
        const end = this.t.match[this.p]!;
        if (end <= 0) throw new Bail();
        this.p++;
        const items = this.parseItems(end, block);
        this.p = end + 1;
        out.push({ k: 'trait', ...base, name, generics, supers, items });
        return;
      }
      case 'impl': {
        this.p++;
        let generics = this.is(60) && !this.is(60, this.p + 1) ? this.parseGenerics() : NO_GENERICS;
        this.eatWord('const');
        const negative = this.eat(33);
        let self = this.parseType();
        let trait: PathN | null = null;
        if (this.eatWord('for')) {
          trait = self.k === 'path' ? self.path : null;
          if (!trait) throw new Bail();
          self = this.parseType();
        }
        generics = this.parseWhere(generics);
        if (!this.is(123)) return;
        const end = this.t.match[this.p]!;
        if (end <= 0) throw new Bail();
        this.p++;
        const items = this.parseItems(end, block);
        this.p = end + 1;
        out.push({ k: 'impl', ...base, name: '', generics, trait, negative, self, items });
        return;
      }
      case 'type': {
        const name = this.word(this.p + 1);
        this.p += 2;
        let generics = this.parseGenerics();
        const bounds = this.eat(58) ? this.parseBounds() : [];
        generics = this.parseWhere(generics);
        const ty = this.eat(61) ? this.parseType() : null;
        generics = this.parseWhere(generics);
        this.skipToSemi();
        out.push({ k: 'alias', ...base, name, generics, bounds, ty });
        return;
      }
      case 'const': case 'static': {
        this.p++;
        this.eatWord('mut');
        this.eatWord('ref');
        const name = this.word() || '_';
        this.p++;
        if (!this.eat(58)) { this.skipToSemi(); return; }
        const ty = this.parseType();
        let init: [number, number] | undefined;
        if (this.eat(61)) {
          const from = this.p;
          this.skipToSemi(false);
          init = [this.at(from), this.at()];
          this.scanBody(from, this.p, block);
        }
        this.skipToSemi();
        out.push({ k: 'const', ...base, name, ty, init });
        return;
      }
      case 'macro_rules': {
        this.p++;
        this.eat(33);
        const name = this.word();
        this.p++;
        const open = this.p;
        if (this.t.match[open]! <= 0) return;
        this.p = this.past(open);
        this.eat(59);
        out.push({ k: 'macro', ...base, name, rules: [this.t.end[open]!, this.at(this.t.match[open])] });
        return;
      }
      default:
    }
    // A macro call in item position: its arguments may be items (`cfg_rt! { mod a; }`).
    if (w !== '') {
      let q = this.p + 1;
      while (this.is2(58, 58, q) && this.t.kind[q + 2] === T.Ident) q += 3;
      if (this.is(33, q) && this.t.match[q + 1]! > 0) {
        const open = q + 1;
        const end = this.t.match[open]!;
        if (w === 'cfg_if' || this.word(q - 1) === 'cfg_if') {
          // `cfg_if! { if #[cfg(…)] { items } else { items } }`
          for (let g = open + 1; g < end; g++) {
            if (!this.is(123, g) || this.t.match[g]! <= 0) continue;
            const close = this.t.match[g]!;
            this.p = g + 1;
            out.push(...this.parseItems(close, block));
            g = close;
          }
        } else {
          const invoke: InvokeN = { k: 'invoke', ...base, name: this.word(q - 1), args: [this.t.end[open]!, this.at(end)], items: [] };
          if (this.is(123, open) && this.itemsInMacro(open + 1, end)) {
            this.p = open + 1;
            invoke.items = this.parseItems(end, block);
          } else this.scanBody(open + 1, end, block);
          out.push(invoke);
        }
        this.p = end + 1;
        this.eat(59);
        return;
      }
    }
    throw new Bail();
  }

  /** Whether a macro's braces hold items written plainly, no `$` and no `=>` of a rule at their top. */
  private itemsInMacro(from: number, end: number): boolean {
    let p = from;
    while (p < end && this.is(35, p)) {
      const open = this.is(33, p + 1) ? p + 2 : p + 1;
      if (!this.is(91, open)) return false;
      p = this.past(open);
    }
    return ITEM_WORDS.has(this.word(p));
  }

  private skipToSemi(eat = true): void {
    while (this.p < this.t.n && !this.is(59)) {
      if (this.is(125)) return;
      this.p = this.t.match[this.p]! > 0 ? this.past(this.p) : this.p + 1;
    }
    if (eat) this.eat(59);
  }

  private parseUse(base: { at: number; pub: boolean; cfgOff?: boolean }): UseN {
    const leaves: UseN['leaves'] = [];
    const tree = (prefix: string[], global: boolean): void => {
      if (++this.depth > MAX_DEPTH) throw new Bail();
      let segs = prefix;
      for (;;) {
        if (this.is(123)) {
          const end = this.t.match[this.p]!;
          if (end <= 0) throw new Bail();
          this.p++;
          while (this.p < end) {
            const g = this.eat2(58, 58) || global;
            tree(segs, g);
            if (!this.eat(44)) break;
          }
          this.p = end + 1;
          break;
        }
        if (this.eat(42)) {
          leaves.push({ segs, global, local: '*', glob: true });
          break;
        }
        const name = this.word();
        if (name === '') throw new Bail();
        this.p++;
        segs = [...segs, name];
        if (this.eat2(58, 58)) continue;
        // `use a::b::{self}` names `b`.
        const real = name === 'self' && segs.length > 1 ? segs.slice(0, -1) : segs;
        let local = real[real.length - 1]!;
        if (this.eatWord('as')) { local = this.word(); this.p++; }
        leaves.push({ segs: real, global, local, glob: false });
        break;
      }
      this.depth--;
    };
    tree([], this.eat2(58, 58));
    this.eat(59);
    return { k: 'use', ...base, name: '', leaves: tight(leaves) };
  }

  private parseFn(base: { at: number; pub: boolean; cfgOff?: boolean }, isAsync: boolean, block: BlockItems | null): FnN {
    const name = this.word();
    if (name === '') throw new Bail();
    this.p++;
    let generics = this.parseGenerics();
    if (!this.is(40)) throw new Bail();
    const end = this.t.match[this.p]!;
    if (end <= 0) throw new Bail();
    this.p++;
    const params: FnN['params'] = [];
    let self: TyN | undefined;
    while (this.p < end) {
      this.attributes();
      const from = this.p;
      // `self`, `mut self`, `&self`, `&'a mut self`, `self: Box<Self>`.
      let q = from;
      let ref: { mut: boolean } | null = null;
      if (this.is(38, q)) {
        q++;
        if (this.t.kind[q] === T.Life) q++;
        ref = { mut: this.isWord('mut', q) };
        if (ref.mut) q++;
      } else if (this.isWord('mut', q)) q++;
      if (this.isWord('self', q) && params.length === 0 && self === undefined) {
        this.p = q + 1;
        self = ref ? { k: 'ref', mut: ref.mut, ty: SELF_TY } : SELF_TY;
        if (this.eat(58)) self = this.parseType();
      } else if (this.is(46, q)) {
        this.p = end; // variadic
      } else {
        const pat = this.parsePattern(true);
        const ty = this.eat(58) ? this.parseType() : BAD_TY;
        params.push({ pat, ty });
      }
      if (!this.eat(44)) break;
    }
    this.p = end + 1;
    const ret = this.eat2(45, 62) ? this.parseType() : null;
    generics = this.parseWhere(generics);
    let body: [number, number] | undefined;
    if (this.is(123)) {
      const close = this.t.match[this.p]!;
      if (close <= 0) throw new Bail();
      body = [this.at(), this.t.end[close]!];
      const open = this.p;
      this.scanBlock(open, close, block, 0);
      this.p = close + 1;
    } else this.skipToSemi();
    return { k: 'fn', ...base, name, generics, self, params: tight(params), ret, isAsync, body };
  }

  /** Find the items declared inside a function's blocks. */
  private scanBlock(open: number, close: number, parent: BlockItems | null, depth: number): void {
    const own: BlockItems = { open: this.at(open), close: this.at(close), parent, items: [] };
    this.scanStatements(open + 1, close, own, () => { this.blocks.set(own.open, own); }, depth);
  }

  private scanBody(from: number, to: number, block: BlockItems | null): void {
    const keep = this.p;
    for (let p = from; p < to; p++) {
      if (this.is(123, p) && this.t.match[p]! > 0) {
        this.scanBlock(p, this.t.match[p]!, block, 0);
        p = this.t.match[p]!;
      }
    }
    this.p = keep;
  }

  private scanStatements(from: number, to: number, own: BlockItems, used: () => void, depth: number): void {
    let fresh = true;
    for (let p = from; p < to;) {
      if (fresh) {
        let q = p;
        while (this.is(35, q) && this.is(91, q + 1)) q = this.past(q + 1);
        const w = this.word(q);
        if (w !== '' && ITEM_WORDS.has(w) && this.startsItem(q)) {
          this.p = p;
          const before = own.items.length;
          used();
          try {
            this.parseItem(own.items, own);
          } catch (e) {
            if (!(e instanceof Bail)) throw e;
          }
          if (own.items.length > before && this.p > q) { p = this.p; continue; }
          p = Math.max(q + 1, this.p);
          fresh = false;
          continue;
        }
        fresh = false;
      }
      if (this.is(123, p)) {
        const close = this.t.match[p]!;
        if (close <= 0 || close > to) return;
        if (depth < MAX_DEPTH) {
          const inner: BlockItems = { open: this.at(p), close: this.at(close), parent: own, items: [] };
          this.scanStatements(p + 1, close, inner, () => {
            this.blocks.set(inner.open, inner);
          }, depth + 1);
        }
        p = close + 1;
        fresh = true;
        continue;
      }
      if (this.is(59, p)) fresh = true;
      p++;
    }
  }

  /** Whether the item word at `q` starts an item, and is no `unsafe { … }` block, `const { … }` or `async move`. */
  private startsItem(q: number): boolean {
    const w = this.word(q);
    const next = this.word(q + 1);
    switch (w) {
      case 'unsafe': return /^(?:fn|impl|trait|extern)$/.test(next);
      case 'async': return next === 'fn' || next === 'unsafe';
      case 'static': return next !== '' && next !== 'move' && next !== 'async';
      case 'const': return next !== '' || this.is(95, q + 1);
      case 'extern': return true;
      case 'union': case 'auto': return next !== '' && !KEYWORDS.has(next) ? w === 'union' : next === 'trait';
      case 'macro_rules': return this.is(33, q + 1);
      case 'impl': return true;
      default: return next !== '' || w === 'use' || w === 'pub';
    }
  }

  private parseVariants(): VariantN[] {
    const out: VariantN[] = [];
    if (!this.is(123)) { this.skipToSemi(); return out; }
    const end = this.t.match[this.p]!;
    if (end <= 0) throw new Bail();
    this.p++;
    while (this.p < end) {
      this.attributes();
      if (this.eatWord('pub') && this.is(40)) this.p = this.past(this.p);
      const name = this.word();
      if (name === '') break;
      this.p++;
      if (this.is(40)) out.push({ name, shape: 'tuple', fields: this.parseTupleFields() });
      else if (this.is(123)) out.push({ name, shape: 'struct', fields: this.parseNamedFields() });
      else out.push({ name, shape: 'unit', fields: [] });
      while (this.p < end && !this.is(44)) this.p = this.t.match[this.p]! > 0 ? this.past(this.p) : this.p + 1;
      this.eat(44);
    }
    this.p = end + 1;
    return tight(out);
  }

  private parseTupleFields(): FieldN[] {
    const end = this.t.match[this.p]!;
    if (end <= 0) throw new Bail();
    this.p++;
    const fields: FieldN[] = [];
    while (this.p < end) {
      const { pin } = this.attributes();
      if (this.eatWord('pub') && this.is(40) && /^(?:crate|super|self|in)$/.test(this.word(this.p + 1))) this.p = this.past(this.p);
      fields.push({ name: String(fields.length), ty: this.parseType(), pin });
      if (!this.eat(44)) break;
    }
    this.p = end + 1;
    return tight(fields);
  }

  private parseNamedFields(): FieldN[] {
    const end = this.t.match[this.p]!;
    if (end <= 0) throw new Bail();
    this.p++;
    const fields: FieldN[] = [];
    while (this.p < end) {
      const { pin } = this.attributes();
      if (this.eatWord('pub') && this.is(40)) this.p = this.past(this.p);
      const name = this.word();
      if (name === '') break;
      this.p++;
      if (!this.eat(58)) break;
      fields.push({ name, ty: this.parseType(), pin });
      if (!this.eat(44)) break;
    }
    this.p = end + 1;
    return tight(fields);
  }

  private parseGenerics(): Generics {
    if (!this.eat(60)) return NO_GENERICS;
    const g: Generics = { params: [], where: [] };
    while (this.p < this.t.n && !this.is(62)) {
      this.attributes();
      if (this.t.kind[this.p] === T.Life) {
        this.p++;
        if (this.eat(58)) while (this.t.kind[this.p] === T.Life || this.is(43)) this.p++;
      } else {
        const isConst = this.eatWord('const');
        const name = this.word();
        if (name === '') throw new Bail();
        this.p++;
        const param: GenericParam = { name, bounds: [], isConst };
        if (this.eat(58)) {
          if (isConst) this.parseType();
          else param.bounds = this.parseBounds();
        }
        if (this.eat(61)) {
          if (isConst) { if (this.t.match[this.p]! > 0) this.p = this.past(this.p); else { this.eat(45); this.p++; } } else param.def = this.parseType();
        }
        g.params.push(param);
      }
      if (!this.eat(44)) break;
    }
    if (!this.eat(62)) throw new Bail();
    g.params = tight(g.params);
    return g;
  }

  /** `g` with the bounds of a `where` clause, where there is one. */
  private parseWhere(g: Generics): Generics {
    if (!this.eatWord('where')) return g;
    const where = [...g.where];
    while (this.p < this.t.n && !this.is(123) && !this.is(59) && !this.is(61)) {
      this.forLifetimes();
      if (this.t.kind[this.p] === T.Life) {
        this.p++;
        if (this.eat(58)) while (this.t.kind[this.p] === T.Life || this.is(43)) this.p++;
      } else {
        const ty = this.parseType();
        if (!this.eat(58)) break;
        where.push({ ty, bounds: this.parseBounds() });
      }
      if (!this.eat(44)) break;
    }
    return { params: g.params, where: tight(where) };
  }

  private forLifetimes(): void {
    if (this.isWord('for') && this.is(60, this.p + 1)) {
      this.p += 2;
      while (this.p < this.t.n && !this.eat(62)) this.p++;
    }
  }

  /** `A + 'b + ?Sized + for<'c> Fn(&'c T)`: the traits among them. */
  private parseBounds(): TyN[] {
    const out: TyN[] = [];
    for (;;) {
      if (this.t.kind[this.p] === T.Life) this.p++;
      else if (this.is(40)) {
        const end = this.t.match[this.p]!;
        if (end <= 0) throw new Bail();
        this.p++;
        out.push(...this.parseBounds());
        this.p = end + 1;
      } else if (this.is(63) || this.is(126) || this.t.kind[this.p] === T.Ident || this.is2(58, 58) || this.is(60)) {
        const maybe = this.eat(63);
        if (this.eat(126)) this.eatWord('const');
        this.forLifetimes();
        if (this.eatWord('use')) { // `use<'a, T>`, what an `impl Trait` captures
          if (this.is(60)) this.skipAngles();
        } else {
          const path = this.parsePath(true);
          if (!maybe) out.push({ k: 'path', path });
        }
      } else break;
      if (!this.eat(43)) break;
    }
    return tight(out);
  }

  private skipAngles(): void {
    let depth = 0;
    while (this.p < this.t.n) {
      if (this.is(60)) depth++;
      else if (this.is(62) && !(this.is(45, this.p - 1) && this.t.end[this.p - 1] === this.at()) && --depth === 0) { this.p++; return; }
      this.p++;
    }
  }

  // ── types and paths ──

  parseType(): TyN {
    if (++this.depth > MAX_DEPTH) throw new Bail();
    const ty = this.parseTypeInner();
    this.depth--;
    return ty;
  }

  private parseTypeInner(): TyN {
    if (this.is(38)) {
      // `&&T` is a reference to a reference.
      this.p++;
      if (this.t.kind[this.p] === T.Life) this.p++;
      const mut = this.eatWord('mut');
      return { k: 'ref', mut, ty: this.parseType() };
    }
    if (this.is(42)) {
      this.p++;
      if (!this.eatWord('const')) this.eatWord('mut');
      return { k: 'ptr', ty: this.parseType() };
    }
    if (this.is(40)) {
      const end = this.t.match[this.p]!;
      if (end <= 0) throw new Bail();
      this.p++;
      const tys: TyN[] = [];
      let comma = false;
      while (this.p < end) {
        tys.push(this.parseType());
        comma = this.eat(44);
        if (!comma) break;
      }
      this.p = end + 1;
      return tys.length === 1 && !comma ? tys[0]! : { k: 'tuple', tys: tight(tys) };
    }
    if (this.is(91)) {
      const end = this.t.match[this.p]!;
      if (end <= 0) throw new Bail();
      this.p++;
      const ty = this.parseType();
      const array = this.is(59);
      this.p = end + 1;
      return array ? { k: 'array', ty } : { k: 'slice', ty };
    }
    if (this.is(33)) { this.p++; return { k: 'never' }; }
    this.forLifetimes();
    if (this.isWord('dyn') || this.isWord('impl')) {
      const k = this.word() as 'dyn' | 'impl';
      this.p++;
      return { k, bounds: this.parseBounds() };
    }
    if (this.isWord('unsafe') || this.isWord('extern') || this.isWord('fn')) {
      this.eatWord('unsafe');
      if (this.eatWord('extern') && this.t.kind[this.p] === T.Str) this.p++;
      if (!this.eatWord('fn') || !this.is(40)) throw new Bail();
      const end = this.t.match[this.p]!;
      if (end <= 0) throw new Bail();
      this.p++;
      const params: TyN[] = [];
      while (this.p < end) {
        this.attributes();
        if (this.t.kind[this.p] === T.Ident && this.is(58, this.p + 1) && !this.is2(58, 58, this.p + 1)) this.p += 2;
        if (this.is(46)) break;
        params.push(this.parseType());
        if (!this.eat(44)) break;
      }
      this.p = end + 1;
      return { k: 'fn', params, ret: this.eat2(45, 62) ? this.parseType() : null };
    }
    if (this.isWord('_')) { this.p++; return { k: 'infer' }; }
    if (this.t.kind[this.p] === T.Ident || this.is2(58, 58) || this.is(60)) {
      const plain = this.names && this.plainType(this.names);
      if (plain) return plain;
      const path = this.parsePath(true);
      // A macro in type position.
      if (this.is(33) && this.t.match[this.p + 1]! > 0) { this.p = this.past(this.p + 1); return BAD_TY; }
      return { k: 'path', path };
    }
    throw new Bail();
  }

  /** A type of one name, with nothing after it. */
  private plainType({ types }: RustNames): TyN | null {
    const q = this.p + 1;
    if (this.t.kind[this.p] !== T.Ident || this.is(58, q) || this.is(60, q) || this.is(40, q) || this.is(33, q)) return null;
    const name = this.word();
    this.p = q;
    let ty = types.get(name);
    if (!ty) types.set(name, ty = { k: 'path', path: { segs: [{ name }] } });
    return ty;
  }

  /** The last name of the path read last. */
  private lastName = 0;

  /** A path. In a type `Vec<T>` needs no `::` before its arguments; in an expression it does. */
  private parsePath(inType: boolean): PathN {
    const path: PathN = { segs: [] };
    if (this.is(60)) {
      this.p++;
      path.self = this.parseType();
      path.trait = this.eatWord('as') ? this.parsePath(true) : null;
      if (!this.eat(62)) throw new Bail();
      if (!this.eat2(58, 58)) throw new Bail();
    } else if (this.eat2(58, 58)) path.global = true;
    for (;;) {
      const name = this.word();
      if (name === '') {
        if (this.is(36) && this.isWord('crate', this.p + 1)) { this.p += 2; path.segs.push({ name: 'crate' }); if (this.eat2(58, 58)) continue; break; }
        throw new Bail();
      }
      this.p++;
      const seg: Seg = { name };
      path.segs.push(seg);
      const from = this.p - 1;
      if (inType && this.is(40) && /^(?:Async)?Fn(?:Once|Mut)?$/.test(name)) {
        const end = this.t.match[this.p]!;
        if (end <= 0) throw new Bail();
        this.p++;
        const params: TyN[] = [];
        while (this.p < end) {
          params.push(this.parseType());
          if (!this.eat(44)) break;
        }
        this.p = end + 1;
        seg.fn = { params, ret: this.eat2(45, 62) ? this.parseType() : null };
      } else if (inType && this.is(60)) this.parseAngles(seg);
      else if (this.is2(58, 58) && this.is(60, this.p + 2)) {
        this.p += 2;
        this.parseAngles(seg);
      }
      this.lastName = from;
      if (!this.is2(58, 58)) break;
      if (this.t.kind[this.p + 2] !== T.Ident) break;
      this.p += 2;
    }
    path.segs = tight(path.segs);
    return path;
  }

  private parseAngles(seg: Seg): void {
    if (!this.eat(60)) return;
    seg.args = [];
    while (this.p < this.t.n && !this.is(62)) {
      const k = this.t.kind[this.p]!;
      if (k === T.Life) this.p++;
      else if (k === T.Ident && this.is(61, this.p + 1) && !this.is2(61, 61, this.p + 1)) {
        const name = this.word();
        this.p += 2;
        if (this.constArg()) { if (!this.eat(44)) break; continue; }
        (seg.assoc ??= []).push([name, this.parseType()]);
      } else if (k === T.Ident && this.is(58, this.p + 1) && !this.is2(58, 58, this.p + 1)) {
        const name = this.word();
        this.p += 2;
        (seg.assocBounds ??= []).push([name, this.parseBounds()]);
      } else if (!this.constArg()) seg.args.push(this.parseType());
      else seg.args.push(BAD_TY);
      if (!this.eat(44)) break;
    }
    if (!this.eat(62)) throw new Bail();
    seg.args = tight(seg.args);
  }

  /** A const generic's argument: a literal, or a block. */
  private constArg(): boolean {
    const k = this.t.kind[this.p]!;
    if (this.is(123)) { this.p = this.past(this.p); return true; }
    if (this.is(45)) { this.p += 2; return true; }
    if ((k >= T.Int && k <= T.Byte) || this.isWord('true') || this.isWord('false')) { this.p++; return true; }
    return false;
  }

  // ── patterns ──

  parsePattern(noOr = false): Pat {
    if (++this.depth > MAX_DEPTH) throw new Bail();
    if (!noOr && this.is(124) && !this.is2(124, 124)) this.p++;
    const first = this.parsePatternOne();
    let pat = first;
    if (!noOr && this.is(124) && !this.is2(124, 124)) {
      const pats = [first];
      while (this.is(124) && !this.is2(124, 124)) { this.p++; pats.push(this.parsePatternOne()); }
      pat = { k: 'or', pats };
    }
    this.depth--;
    return pat;
  }

  private patternList(end: number): Pat[] {
    const pats: Pat[] = [];
    while (this.p < end) {
      this.attributes();
      pats.push(this.parsePattern());
      if (!this.eat(44)) break;
    }
    this.p = end + 1;
    return pats;
  }

  private parsePatternOne(): Pat {
    const t = this.t;
    if (this.is(38)) {
      this.p++;
      this.eatWord('mut');
      return { k: 'ref', pat: this.parsePattern(true) };
    }
    if (this.is(40)) {
      const end = t.match[this.p]!;
      if (end <= 0) throw new Bail();
      this.p++;
      const pats = this.patternList(end);
      return pats.length === 1 && !this.is(44, end - 1) && pats[0]!.k !== 'rest' ? pats[0]! : { k: 'tuple', pats };
    }
    if (this.is(91)) {
      const end = t.match[this.p]!;
      if (end <= 0) throw new Bail();
      this.p++;
      return { k: 'slice', pats: this.patternList(end) };
    }
    if (this.is2(46, 46)) {
      this.p += 2;
      if (this.is(61) && t.end[this.p - 1] === this.at()) { this.p++; this.rangeBound(); return { k: 'lit' }; }
      if (t.kind[this.p]! >= T.Int && t.kind[this.p]! <= T.Byte) { this.rangeBound(); return { k: 'lit' }; }
      return { k: 'rest' };
    }
    const k = t.kind[this.p]!;
    if ((k >= T.Int && k <= T.Byte) || this.is(45) || this.isWord('true') || this.isWord('false')) {
      const s = this.at();
      this.eat(45);
      const lit = t.kind[this.p] === T.Ident ? { k: 'lit' as const, s, t: 'bool' as const } : this.literal(s);
      if (t.kind[this.p] === T.Ident) this.p++;
      this.rangeTail();
      return { k: 'lit', e: lit };
    }
    if (this.isWord('_')) { this.p++; return { k: 'wild' }; }
    if (this.isWord('const') && this.is(123, this.p + 1)) { this.p = this.past(this.p + 1); return { k: 'lit' }; }
    if (this.isWord('box')) this.p++;
    const byRef = this.eatWord('ref');
    const mut = this.eatWord('mut');
    if (t.kind[this.p] === T.Ident || this.is2(58, 58) || this.is(60)) {
      const at = this.at();
      const simple = t.kind[this.p] === T.Ident && !this.is2(58, 58, this.p + 1);
      if (simple) {
        const name = this.word();
        const q = this.p + 1;
        if (byRef || mut || !(this.is(40, q) || this.is(123, q) || this.is(33, q))) {
          this.p++;
          if (this.is(64)) { this.p++; return { k: 'bind', name, byRef, at, sub: this.parsePattern(true) }; }
          if (this.is2(46, 46)) { this.rangeTail(); return { k: 'lit' }; }
          return { k: 'bind', name, byRef, at };
        }
        if (this.is(33, q) && t.match[q + 1]! > 0) { this.p = this.past(q + 1); return { k: 'wild' }; }
      }
      const path = this.parsePath(false);
      if (this.is(40)) {
        const end = t.match[this.p]!;
        if (end <= 0) throw new Bail();
        this.p++;
        return { k: 'ts', path, pats: this.patternList(end) };
      }
      if (this.is(123)) {
        const end = t.match[this.p]!;
        if (end <= 0) throw new Bail();
        this.p++;
        const fields: Array<{ name: string; pat: Pat }> = [];
        while (this.p < end) {
          this.attributes();
          if (this.is2(46, 46)) break;
          const name = t.kind[this.p] === T.Int ? t.src.slice(this.at(), t.end[this.p]!) : this.word();
          if (name !== '' && this.is(58, this.p + 1) && !this.is2(58, 58, this.p + 1)) {
            this.p += 2;
            fields.push({ name, pat: this.parsePattern() });
          } else {
            const pat = this.parsePattern(true);
            if (pat.k === 'bind') fields.push({ name: pat.name, pat });
          }
          if (!this.eat(44)) break;
        }
        this.p = end + 1;
        return { k: 'struct', path, fields };
      }
      if (this.is2(46, 46)) { this.rangeTail(); return { k: 'lit' }; }
      return { k: 'path', path };
    }
    throw new Bail();
  }

  private rangeTail(): void {
    if (!this.is2(46, 46)) return;
    this.p += 2;
    this.eat(61);
    this.rangeBound();
  }

  private rangeBound(): void {
    this.eat(45);
    const k = this.t.kind[this.p]!;
    if (k >= T.Int && k <= T.Byte) this.p++;
    else if (k === T.Ident && !this.isWord('if')) this.parsePath(false);
  }

  // ── expressions ──

  /** A function's body, whose `{` is the first token. */
  parseBody(): Block | null {
    try {
      return this.is(123) ? this.parseBlock('') : null;
    } catch (e) {
      if (e instanceof Bail) return null;
      throw e;
    }
  }

  /** A constant's value. */
  parseWhole(): Expr | null {
    try {
      return this.parseExpr();
    } catch (e) {
      if (e instanceof Bail) return null;
      throw e;
    }
  }

  parseStatements(): Block | null {
    const block: Block = { k: 'block', s: -1, flavor: '', stmts: [] };
    try {
      this.statements(block, this.t.n);
      return block;
    } catch (e) {
      if (!(e instanceof Bail)) throw e;
      return null;
    }
  }

  private parseBlock(flavor: Block['flavor'], label?: string): Block {
    const s = this.at();
    const end = this.t.match[this.p]!;
    if (!this.is(123) || end <= 0) throw new Bail();
    this.p++;
    const block: Block = { k: 'block', s, flavor, stmts: [], label };
    this.statements(block, end);
    this.p = end + 1;
    return block;
  }

  private statements(block: Block, end: number): void {
    if (++this.depth > MAX_DEPTH) throw new Bail();
    const depth = this.depth;
    while (this.p < end) {
      if (this.eat(59)) continue;
      const before = this.p;
      try {
        this.statement(block, end);
      } catch (e) {
        if (!(e instanceof Bail)) throw e;
        // What can't be read ends at the statement's `;`, and the block goes on.
        this.depth = depth;
        this.p = Math.max(before, Math.min(this.p, end));
        block.tail = undefined;
        while (this.p < end && !this.is(59)) this.p = this.t.match[this.p]! > 0 ? this.past(this.p) : this.p + 1;
        if (this.p === before) this.p++;
      }
    }
    this.depth--;
  }

  private statement(block: Block, end: number): void {
    const start = this.p;
    while (this.is(35) && (this.is(91, this.p + 1) || (this.is(33, this.p + 1) && this.is(91, this.p + 2)))) this.p = this.past(this.is(91, this.p + 1) ? this.p + 1 : this.p + 2);
    if (this.p >= end) return;
    if (this.isWord('let')) {
      this.p++;
      const pat = this.parsePattern();
      const ty = this.eat(58) ? this.parseType() : undefined;
      let init: Expr | undefined;
      let els: Block | undefined;
      if (this.eat(61)) {
        init = this.parseExpr();
        if (this.eatWord('else')) els = this.parseBlock('');
      }
      this.eat(59);
      block.stmts.push({ k: 'let', pat, ty, init, els });
      return;
    }
    const w = this.word();
    if (ITEM_WORDS.has(w) && this.startsItem(this.p)) {
      // Items were read with the file (BlockItems); here they are passed over.
      this.p = start;
      this.parseItem([], null);
      return;
    }
    const e = this.parseExpr(false, true);
    const semi = this.eat(59);
    if (!semi && this.p >= end) block.tail = e;
    else block.stmts.push({ k: 'expr', e, semi });
  }

  /** `noStruct`: where `x {` opens a block and no struct literal (`if x { … }`). `stmt`: where a block-like expression ends a statement. */
  parseExpr(noStruct = false, stmt = false): Expr {
    if (++this.depth > MAX_DEPTH) throw new Bail();
    const e = this.assignment(noStruct, stmt);
    this.depth--;
    return e;
  }

  private assignment(noStruct: boolean, stmt: boolean): Expr {
    const s = this.at();
    const l = this.range(noStruct, stmt);
    if (stmt && blockLike(l) && !this.is(61)) return l;
    if (this.is(61) && !this.is2(61, 61) && !this.is2(61, 62)) {
      this.p++;
      return { k: 'assign', s, op: '=', l, r: this.parseExpr(noStruct) };
    }
    // `+=`, `<<=`: an operator with an `=` joined to it.
    for (const width of [1, 2]) {
      const at = this.p;
      if (this.t.kind[at] !== T.Punct || !this.is(61, at + width) || this.is2(61, 61, at + width) || this.is2(61, 62, at + width)) continue;
      const op = this.t.src.slice(this.at(at), this.at(at + width));
      if (!/^(?:[-+*/%^&|]|<<|>>)$/.test(op) || this.at(at + width) - this.at(at) !== width) continue;
      this.p = at + width + 1;
      return { k: 'assign', s, op, l, r: this.parseExpr(noStruct) };
    }
    return l;
  }

  private range(noStruct: boolean, stmt: boolean): Expr {
    const s = this.at();
    if (this.is2(46, 46)) {
      this.p += 2;
      const inclusive = this.is(61) && this.t.end[this.p - 1] === this.at() && this.eat(61);
      return { k: 'range', s, r: this.startsExpr(noStruct) ? this.binary(0, noStruct, false) : undefined, inclusive };
    }
    const l = this.binary(0, noStruct, stmt);
    if (stmt && blockLike(l)) return l;
    if (this.is2(46, 46)) {
      this.p += 2;
      const inclusive = this.is(61) && this.t.end[this.p - 1] === this.at() && this.eat(61);
      return { k: 'range', s, l, r: this.startsExpr(noStruct) ? this.binary(0, noStruct, false) : undefined, inclusive };
    }
    return l;
  }

  private startsExpr(noStruct: boolean): boolean {
    const k = this.t.kind[this.p]!;
    if (k === T.Eof) return false;
    if (k === T.Punct) return this.is(40) || this.is(91) || this.is(38) || this.is(42) || this.is(33) || this.is(45) || this.is(124) || this.is2(58, 58) || this.is(60) || (this.is(123) && !noStruct);
    return !(k === T.Ident && /^(?:else|as|in)$/.test(this.word()));
  }

  /** The binary operator at the cursor: its text, binding power and width in tokens. */
  private operator(): [string, number, number] | null {
    if (this.t.kind[this.p] !== T.Punct) return null;
    const c = this.t.src.charCodeAt(this.at());
    const d = this.t.kind[this.p + 1] === T.Punct && this.t.end[this.p] === this.t.start[this.p + 1] ? this.t.src.charCodeAt(this.at(this.p + 1)) : 0;
    switch (c) {
      case 124: return d === 124 ? ['||', 1, 2] : d === 61 ? null : ['|', 4, 1];
      case 38: return d === 38 ? ['&&', 2, 2] : d === 61 ? null : ['&', 6, 1];
      case 61: return d === 61 ? ['==', 3, 2] : null;
      case 33: return d === 61 ? ['!=', 3, 2] : null;
      case 60:
        if (d === 61) return ['<=', 3, 2];
        if (d === 60) return this.is2(60, 61, this.p + 1) ? null : ['<<', 7, 2];
        return ['<', 3, 1];
      case 62:
        if (d === 61) return ['>=', 3, 2];
        if (d === 62) return this.is2(62, 61, this.p + 1) ? null : ['>>', 7, 2];
        return ['>', 3, 1];
      case 94: return d === 61 ? null : ['^', 5, 1];
      case 43: return d === 61 ? null : ['+', 8, 1];
      case 45: return d === 61 || d === 62 ? null : ['-', 8, 1];
      case 42: return d === 61 ? null : ['*', 9, 1];
      case 47: return d === 61 ? null : ['/', 9, 1];
      case 37: return d === 61 ? null : ['%', 9, 1];
      default: return null;
    }
  }

  private binary(min: number, noStruct: boolean, stmt: boolean): Expr {
    const s = this.at();
    let l = this.unary(noStruct, stmt);
    if (stmt && blockLike(l)) return l;
    for (;;) {
      if (this.isWord('as')) {
        this.p++;
        l = { k: 'cast', s, e: l, ty: this.parseType() };
        continue;
      }
      const op = this.operator();
      if (!op || op[1] <= min) return l;
      this.p += op[2];
      l = { k: 'bin', s, op: op[0], l, r: this.binary(op[1], noStruct, false) };
    }
  }

  private unary(noStruct: boolean, stmt: boolean): Expr {
    const s = this.at();
    if (this.is(38)) {
      if (++this.depth > MAX_DEPTH) throw new Bail();
      // `&&x` is two references.
      const twice = this.is2(38, 38);
      this.p += twice ? 2 : 1;
      if (this.isWord('raw') && /^(?:const|mut)$/.test(this.word(this.p + 1))) this.p++;
      const mut = this.eatWord('mut') || this.eatWord('const');
      const e = this.unary(noStruct, false);
      this.depth--;
      const one: Expr = { k: 'ref', s, mut, e };
      return twice ? { k: 'ref', s, mut: false, e: one } : one;
    }
    if (this.is(42) || this.is(33) || this.is(45)) {
      if (++this.depth > MAX_DEPTH) throw new Bail();
      const op = this.t.src[this.at()]!;
      this.p++;
      const e = this.unary(noStruct, false);
      this.depth--;
      return { k: 'un', s, op, e };
    }
    const first = this.primary(noStruct);
    if (stmt && blockLike(first) && !this.is(46) && !this.is(63)) return first;
    return this.postfix(first, s);
  }

  private postfix(e: Expr, s: number): Expr {
    for (;;) {
      if (this.is(63)) { this.p++; e = { k: 'try', s, e }; continue; }
      if (this.is(40)) { e = { k: 'call', s, f: e, args: this.args() }; continue; }
      if (this.is(91)) {
        const end = this.t.match[this.p]!;
        if (end <= 0) throw new Bail();
        this.p++;
        const i = this.parseExpr();
        this.p = end + 1;
        e = { k: 'index', s, e, i };
        continue;
      }
      if (this.is(46) && !this.is2(46, 46)) {
        this.p++;
        if (this.isWord('await')) { this.p++; e = { k: 'await', s, e }; continue; }
        if (this.t.kind[this.p] === T.Int) {
          e = { k: 'field', s, e, name: this.t.src.slice(this.at(), this.t.end[this.p]!) };
          this.p++;
          continue;
        }
        const name = this.word();
        if (name === '') throw new Bail();
        this.p++;
        const seg: Seg = { name };
        if (this.is2(58, 58) && this.is(60, this.p + 2)) { this.p += 2; this.parseAngles(seg); }
        if (this.is(40)) e = { k: 'mcall', s, recv: e, name, targs: seg.args, args: this.args() };
        else e = { k: 'field', s, e, name };
        continue;
      }
      return e;
    }
  }

  private args(): Expr[] {
    const end = this.t.match[this.p]!;
    if (end <= 0) throw new Bail();
    this.p++;
    const out: Expr[] = [];
    while (this.p < end) {
      this.attributes();
      out.push(this.parseExpr());
      if (!this.eat(44)) break;
    }
    this.p = end + 1;
    return out;
  }

  private literal(s: number): Extract<Expr, { k: 'lit' }> {
    const k = this.t.kind[this.p]!;
    const text = k === T.Int || k === T.Float ? this.t.src.slice(this.at(), this.t.end[this.p]!) : '';
    this.p++;
    switch (k) {
      case T.Int: case T.Float: {
        const suffix = /(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))$/.exec(text)?.[0];
        return { k: 'lit', s, t: k === T.Float || suffix?.startsWith('f') ? 'float' : 'int', suffix };
      }
      case T.Str: return { k: 'lit', s, t: 'str' };
      case T.ByteStr: return { k: 'lit', s, t: 'bstr' };
      case T.Char: return { k: 'lit', s, t: 'char' };
      case T.Byte: return { k: 'lit', s, t: 'byte' };
      default: throw new Bail();
    }
  }

  private primary(noStruct: boolean): Expr {
    const t = this.t;
    const s = this.at();
    const k = t.kind[this.p]!;
    if (k >= T.Int && k <= T.Byte) return this.literal(s);
    if (k === T.Life) {
      // `'a: loop { … }`
      const label = t.src.slice(s, t.end[this.p]!);
      if (!this.is(58, this.p + 1)) throw new Bail();
      this.p += 2;
      if (this.is(123)) return this.parseBlock('', label);
      const e = this.primary(noStruct);
      if (e.k === 'loop') e.label = label;
      return e;
    }
    if (k === T.Punct) {
      if (this.is(40)) {
        const end = t.match[this.p]!;
        if (end <= 0) throw new Bail();
        this.p++;
        const es: Expr[] = [];
        let comma = false;
        while (this.p < end) {
          this.attributes();
          es.push(this.parseExpr());
          comma = this.eat(44);
          if (!comma) break;
        }
        this.p = end + 1;
        // Parentheses leave what they hold, at the place of the parenthesis.
        return es.length === 1 && !comma ? ({ k: 'un', s, op: '(', e: es[0]! }) : { k: 'tuple', s, es };
      }
      if (this.is(91)) {
        const end = t.match[this.p]!;
        if (end <= 0) throw new Bail();
        this.p++;
        const es: Expr[] = [];
        while (this.p < end) {
          this.attributes();
          es.push(this.parseExpr());
          if (es.length === 1 && this.eat(59)) {
            const n = this.parseExpr();
            this.p = end + 1;
            return { k: 'repeat', s, e: es[0]!, n };
          }
          if (!this.eat(44)) break;
        }
        this.p = end + 1;
        return { k: 'array', s, es };
      }
      if (this.is(123)) return this.parseBlock('');
      if (this.is(124)) return this.closure(s, false);
      if (this.is2(58, 58) || this.is(60) || (this.is(36) && this.isWord('crate', this.p + 1))) return this.pathExpr(s, noStruct);
      if (this.is(35)) { this.attributes(); return this.primary(noStruct); }
      throw new Bail();
    }
    const raw = t.src.charCodeAt(s - 1) === 35;
    const w = raw ? '' : this.word();
    switch (w) {
      case 'true': case 'false': this.p++; return { k: 'lit', s, t: 'bool' };
      case 'if': {
        this.p++;
        const cond = this.parseExpr(true);
        const then = this.parseBlock('');
        let els: Expr | undefined;
        if (this.eatWord('else')) els = this.isWord('if') ? this.parseElseIf() : this.parseBlock('');
        return { k: 'if', s, cond, then, els };
      }
      case 'let': {
        this.p++;
        const pat = this.parsePattern();
        if (!this.eat(61)) throw new Bail();
        // The value ends before `&&` or `||`.
        const e = this.binary(2, true, false);
        return { k: 'let', s, pat, e };
      }
      case 'while': {
        this.p++;
        const cond = this.parseExpr(true);
        return { k: 'while', s, cond, body: this.parseBlock('') };
      }
      case 'loop': this.p++; return { k: 'loop', s, body: this.parseBlock('') };
      case 'for': {
        if (this.is(60, this.p + 1)) { this.forLifetimes(); return this.closure(s, false); }
        this.p++;
        const pat = this.parsePattern();
        if (!this.eatWord('in')) throw new Bail();
        const iter = this.parseExpr(true);
        return { k: 'for', s, pat, iter, body: this.parseBlock('') };
      }
      case 'match': {
        this.p++;
        const e = this.parseExpr(true);
        const end = t.match[this.p]!;
        if (!this.is(123) || end <= 0) throw new Bail();
        this.p++;
        const arms: Array<{ pat: Pat; guard?: Expr; body: Expr }> = [];
        while (this.p < end) {
          this.attributes();
          if (this.p >= end) break;
          const depth = this.depth;
          const from = this.p;
          try {
            const pat = this.parsePattern();
            const guard = this.eatWord('if') ? this.parseExpr() : undefined;
            if (!this.eat2(61, 62)) throw new Bail();
            const body = this.parseExpr(false, true);
            this.eat(44);
            arms.push({ pat, guard, body });
          } catch (err) {
            if (!(err instanceof Bail)) throw err;
            // An arm that can't be read ends at its comma.
            this.depth = depth;
            while (this.p < end && !this.is(44)) this.p = t.match[this.p]! > 0 ? this.past(this.p) : this.p + 1;
            this.p = Math.max(this.p, from) + 1;
          }
        }
        this.p = end + 1;
        return { k: 'match', s, e, arms };
      }
      case 'unsafe': if (this.is(123, this.p + 1)) { this.p++; return this.parseBlock(''); } break;
      case 'const': if (this.is(123, this.p + 1)) { this.p++; return this.parseBlock('const'); } break;
      case 'async': case 'move': case 'static': {
        const isAsync = this.eatWord('async');
        this.eatWord('static');
        this.eatWord('move');
        if (this.is(123)) return this.parseBlock(isAsync ? 'async' : '');
        if (this.is(124)) return this.closure(s, isAsync);
        throw new Bail();
      }
      case 'try': if (this.is(123, this.p + 1)) { this.p++; return this.parseBlock('try'); } break;
      case 'return': this.p++; return { k: 'ret', s, e: this.startsExpr(noStruct) ? this.parseExpr(noStruct) : undefined };
      case 'break': {
        this.p++;
        const label = t.kind[this.p] === T.Life ? t.src.slice(this.at(), t.end[this.p]!) : undefined;
        if (label) this.p++;
        return { k: 'break', s, label, e: this.startsExpr(noStruct) ? this.parseExpr(noStruct) : undefined };
      }
      case 'continue': this.p++; if (t.kind[this.p] === T.Life) this.p++; return { k: 'continue', s };
      case 'else': case 'in': case 'as': case 'where': case 'fn': case 'struct': case 'impl': case 'mut': case 'ref': case 'pub': throw new Bail();
      default:
    }
    return this.pathExpr(s, noStruct);
  }

  private parseElseIf(): Expr {
    if (++this.depth > MAX_DEPTH) throw new Bail();
    const e = this.primary(false);
    this.depth--;
    return e;
  }

  private closure(s: number, isAsync: boolean): Expr {
    const params: ClosureN['params'] = [];
    if (this.is2(124, 124)) this.p += 2;
    else {
      this.p++;
      while (this.p < this.t.n && !this.is(124)) {
        this.attributes();
        const pat = this.parsePattern(true);
        const ty = this.eat(58) ? this.parseType() : undefined;
        params.push({ pat, ty });
        if (!this.eat(44)) break;
      }
      if (!this.eat(124)) throw new Bail();
    }
    const ret = this.eat2(45, 62) ? this.parseType() : undefined;
    return { k: 'closure', s, params, ret, body: ret ? this.parseBlock('') : this.parseExpr(), isAsync };
  }

  private pathExpr(s: number, noStruct: boolean): Expr {
    const path = this.parsePath(false);
    const last = this.at(this.lastName);
    if (this.is(33) && !this.is2(33, 61) && this.t.match[this.p + 1]! > 0 && !path.self) return this.macro(s, path);
    if (this.is(123) && !noStruct && this.structLiteral()) {
      const end = this.t.match[this.p]!;
      this.p++;
      const fields: Array<{ name: string; e: Expr }> = [];
      let base: Expr | undefined;
      while (this.p < end) {
        this.attributes();
        if (this.eat2(46, 46)) { if (this.p < end) base = this.parseExpr(); break; }
        const at = this.at();
        const name = this.t.kind[this.p] === T.Int ? this.t.src.slice(at, this.t.end[this.p]!) : this.word();
        if (name === '') throw new Bail();
        this.p++;
        fields.push({ name, e: this.eat(58) ? this.parseExpr() : { k: 'path', s: at, path: { segs: [{ name }] } } });
        if (!this.eat(44)) break;
      }
      this.p = end + 1;
      return { k: 'struct', s, path, fields, base };
    }
    return { k: 'path', s, path, last };
  }

  /** Whether the `{` at the cursor, after a path, opens a struct literal: `{}`, `{ name: …`, `{ name, …`, `{ ..base`. */
  private structLiteral(): boolean {
    const end = this.t.match[this.p]!;
    if (end <= 0) return false;
    let q = this.p + 1;
    while (this.is(35, q) && this.is(91, q + 1)) q = this.past(q + 1);
    if (q >= end || this.is2(46, 46, q)) return true;
    const k = this.t.kind[q]!;
    if (k !== T.Ident && k !== T.Int) return false;
    return q + 1 === end || this.is(44, q + 1) || (this.is(58, q + 1) && !this.is2(58, 58, q + 1));
  }

  /** The values of `json!`'s objects and arrays, each with its key. */
  private json(end: number, out: Expr[]): void {
    while (this.p < end) {
      const from = this.p;
      const close = this.t.match[this.p]!;
      if (close > 0 && (this.is(123) || this.is(91)) && (close + 1 >= end || this.is(44, close + 1) || this.is(58, close + 1))) {
        this.p++;
        if (++this.depth > MAX_DEPTH) throw new Bail();
        this.json(close, out);
        this.depth--;
        this.p = close + 1;
      } else {
        try {
          out.push(this.parseExpr());
        } catch (e) {
          if (!(e instanceof Bail)) throw e;
          this.p = Math.max(from, this.p);
        }
      }
      while (this.p < end && !this.is(44) && !this.is(58)) this.p = this.t.match[this.p]! > 0 ? this.past(this.p) : this.p + 1;
      this.p++;
    }
  }

  /**
   * A macro call: its arguments, read as far as they are expressions parted by
   * `,`, `;` or `=>`, or, in braces, as statements.
   */
  private macro(s: number, path: PathN): Expr {
    const open = this.p + 1;
    const end = this.t.match[open]!;
    const names = path.segs.map((g) => g.name);
    const out: Extract<Expr, { k: 'macro' }> = { k: 'macro', s, name: names[names.length - 1]!, path: names, braces: this.is(123, open), range: [this.t.end[open]!, this.at(end)], args: [] };
    const depth = this.depth;
    this.p = open + 1;
    while (this.p < end) {
      const from = this.p;
      try {
        // `matches!(x, A | B if g)`: what follows is a pattern. `name = value` in `format!`.
        if (out.name === 'matches' && out.args.length === 1) {
          const pat = this.parsePattern();
          const guard = this.eatWord('if') ? this.parseExpr() : undefined;
          out.args = [{ k: 'match', s, e: out.args[0]!, arms: [{ pat, guard, body: { k: 'lit', s, t: 'bool' } }] }];
          this.p = end;
          break;
        }
        if (out.name !== 'select' && this.t.kind[this.p] === T.Ident && this.is(61, this.p + 1) && !this.is2(61, 61, this.p + 1) && !this.is2(61, 62, this.p + 1)) this.p += 2;
        if (this.isWord('mut') && this.t.kind[this.p + 1] === T.Ident) this.p++;
        // `%value` and `?value` of a log line's fields.
        if (this.is(37) || this.is(63)) this.p++;
        if (out.name === 'json') { this.json(end, out.args); this.p = end; break; }
        // `select! { pattern = future, if guard => arm, … }`
        if (out.name === 'select') {
          if (this.eatWord('biased')) { this.eat(59); continue; }
          if (this.eatWord('else')) { this.eat2(61, 62); out.args.push(this.parseExpr()); this.eat(44); continue; }
          const pat = this.parsePattern(true);
          if (!this.eat(61)) throw new Bail();
          const e = this.parseExpr();
          const guard = this.is(44) && this.isWord('if', this.p + 1) ? (this.p += 2, this.parseExpr()) : undefined;
          if (!this.eat2(61, 62)) throw new Bail();
          out.args.push({ k: 'match', s: this.at(from), e: { k: 'await', s: this.at(from), e }, arms: [{ pat, guard, body: this.parseExpr() }] });
          this.eat(44);
          continue;
        }
        if (this.isWord('let')) {
          const stmts: Block = { k: 'block', s: this.at(open), flavor: '', stmts: [] };
          this.statements(stmts, end);
          out.stmts = stmts;
          this.p = end;
          break;
        }
        out.args.push(this.parseExpr());
      } catch (e) {
        if (!(e instanceof Bail)) throw e;
        this.depth = depth;
        this.p = Math.max(from, Math.min(this.p, end));
      }
      while (this.p < end && !this.is(44) && !this.is(59) && !this.is2(61, 62)) this.p = this.t.match[this.p]! > 0 ? this.past(this.p) : this.p + 1;
      if (this.p < end) this.p += this.is(61) ? 2 : 1;
    }
    this.p = end + 1;
    return out;
  }
}

/**
 * A type, and for one of pin-project's what that writes beside it: the type
 * of its borrowed fields, and the `project` that gives it.
 */
function withProjection(adt: AdtN, attrs: { projects: boolean; projection?: string }): Item[] {
  const all = [...adt.fields, ...adt.variants.flatMap((v) => v.fields)];
  if (!attrs.projects && !all.some((f) => f.pin)) return [adt];
  const named = (name: string): TyN => ({
    k: 'path', path: { segs: [{ name, args: adt.generics.params.length === 0 ? undefined : adt.generics.params.map((g): TyN => ({ k: 'path', path: { segs: [{ name: g.name }] } })) }] },
  });
  const pinned = (ty: TyN): TyN => ({ k: 'path', path: { global: true, segs: [{ name: 'std' }, { name: 'pin' }, { name: 'Pin', args: [ty] }] } });
  const borrowed = (f: FieldN): FieldN => {
    const ty: TyN = { k: 'ref', mut: true, ty: f.ty };
    return { name: f.name, ty: f.pin ? pinned(ty) : ty };
  };
  const name = attrs.projection ?? `${adt.name} projection`;
  const base = { at: -1, pub: adt.pub, cfgOff: adt.cfgOff };
  const project = (fn: string): FnN => ({
    k: 'fn', ...base, name: fn, generics: NO_GENERICS, self: pinned({ k: 'ref', mut: true, ty: SELF_TY }), params: [], ret: named(name), isAsync: false,
  });
  return [
    adt,
    { ...adt, ...base, name, derives: [], fields: adt.fields.map(borrowed), variants: adt.variants.map((v) => ({ ...v, fields: v.fields.map(borrowed) })) },
    { k: 'impl', ...base, name: '', generics: adt.generics, trait: null, negative: false, self: named(adt.name), items: [project('project'), project('project_ref')] },
  ];
}

/** Expressions that end a statement without a `;`. */
function blockLike(e: Expr): boolean {
  return e.k === 'block' || e.k === 'if' || e.k === 'match' || e.k === 'while' || e.k === 'loop' || e.k === 'for';
}

/** `names`: what the files of one project share, and keep instead of their text. */
export function parseRustFile(src: string, names: RustNames = { words: new Map(), types: new Map() }): FileSyntax {
  return new RustParser(lexRust(src), names).parseFile();
}

/** A function's body, from the offsets its item keeps. */
export function parseRustBody(src: string, body: readonly [number, number]): Block | null {
  return new RustParser(lexRust(src, body[0], body[1])).parseBody();
}

/** What a macro writes in place of an expression: statements, and the value they end with. */
export function parseRustStatements(src: string): Block | null {
  return new RustParser(lexRust(src)).parseStatements();
}

/** A constant's value, from the offsets its item keeps. */
export function parseRustValue(src: string, value: readonly [number, number]): Expr | null {
  return new RustParser(lexRust(src, value[0], value[1])).parseWhole();
}

