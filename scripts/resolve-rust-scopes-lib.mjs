// rust-scopes.ts (src/resolution/rust-scopes.ts) held to its port in the native kernel
// (codegraph-kernel/src/resolve/rust_scopes.rs), function against function
// (docs/design/kernel-resolution.md, "Rust scopes").
//
// Shared by scripts/resolve-rust-scopes-proof.mjs (real projects, every short text, the scope
// grammar, random texts, growth, speed) and __tests__/kernel-resolve-rust-scopes.test.ts.
//
// A text crosses to the kernel as UTF-16 units (`debugResolveLookup('rustScopes', …)`, a lone
// surrogate kept) with its queries as JSON; the kernel answers, per text, the scopes and the
// bindings as the reference's `JSON.stringify` writes them (`close` and the bindings `Map` as
// their entries) and each query's answer: a block `[open, close]` or null, an `impl` or `fn` as
// its place in the scopes' list (-1: undefined), a binding as `[place in the name's list,
// ambiguous]` or null, `rustBindsNameAt` as 1 or 0. `refAnswer` writes the reference's the same
// way, so the two compare as text. A reference that throws (V8's stack, on a pattern nested past
// it) is answered `null` for the bindings and the lookups; the port answers `null` there too
// ("not exact"), and wherever it holds a pattern too deep to read.

/** A number of the queries as JSON: NaN and the infinities as strings. */
export function qnum(x) {
  if (Number.isNaN(x)) return 'NaN';
  if (x === Infinity) return 'Infinity';
  if (x === -Infinity) return '-Infinity';
  if (Object.is(x, -0)) return '-0';
  return x;
}

function unq(x) {
  if (typeof x === 'number') return x;
  return x === 'NaN' ? NaN : x === 'Infinity' ? Infinity : x === '-Infinity' ? -Infinity : x === '-0' ? -0 : Number(x);
}

/** The reference's answer to one text and its queries, as the kernel writes its own. */
export function refAnswer(mod, text, q = {}) {
  const s = mod.readRustScopes(text);
  let out = '{"scopes":';
  out += q.lite ? 'null' : JSON.stringify(s, (k, v) => (v instanceof Map ? [...v] : v));
  out += ',"block":' + JSON.stringify((q.block ?? []).map((x) => mod.rustInnerBlockAt(s, unq(x))));
  out += ',"impl":' + JSON.stringify((q.impl ?? []).map((x) => s.impls.indexOf(mod.rustImplAt(s, unq(x)))));
  out += ',"fn":' + JSON.stringify((q.fn ?? []).map((x) => s.fns.indexOf(mod.rustFnAt(s, unq(x)))));
  const at = q.at ?? [];
  const binds = q.binds ?? [];
  const read = at.length > 0 || binds.length > 0 || q.bindings === true;
  let threw = false;
  if (read) {
    try {
      mod.rustBindsNameAt(s, '', 0);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      threw = true;
    }
  }
  out += ',"bindings":' + (!read ? '0' : threw ? 'null' : q.lite ? '0' : JSON.stringify([...s.bindings]));
  if (threw) return out + ',"at":null,"binds":null}';
  out += ',"at":' + JSON.stringify(at.map(([name, x]) => {
    const r = mod.rustBindingAt(s, name, unq(x));
    return r ? [s.bindings.get(name).indexOf(r.binding), r.ambiguous ? 1 : 0] : null;
  }));
  out += ',"binds":' + JSON.stringify(binds.map(([name, x]) => (mod.rustBindsNameAt(s, name, unq(x)) ? 1 : 0)));
  return out + '}';
}

/** Texts framed for the kernel's step: per text its length in units (u32 LE), then its units (UTF-16LE). */
export function frame(texts) {
  let size = 0;
  for (const t of texts) size += 4 + 2 * t.length;
  const buf = Buffer.allocUnsafe(size);
  let k = 0;
  for (const t of texts) {
    buf.writeUInt32LE(t.length, k);
    k += 4;
    for (let i = 0; i < t.length; i++, k += 2) buf.writeUInt16LE(t.charCodeAt(i), k);
  }
  return buf;
}

/**
 * The kernel's answers to `texts` with their queries (one object per text), as JSON texts.
 * `mode`: '' (the port's own choice), 'always' or 'never' (the walks' tables always or never).
 */
export function kernelAnswers(kernel, texts, queries, mode = '') {
  const name = (mode ? `tables:${mode}:` : '') + 'rustScopes';
  const out = JSON.parse(kernel.debugResolveLookup(name, frame(texts), JSON.stringify(queries)));
  return out.map((x) => JSON.stringify(x));
}

/** The milliseconds the port takes over `texts` and their queries, inside the kernel. */
export function kernelTime(kernel, texts, queries) {
  return Number(kernel.debugResolveLookup('time:rustScopes', frame(texts), JSON.stringify(queries)));
}

/** `blankRustCode`, `splitRustTopLevel` and `rustBoundsOf` through the kernel, as JSON texts. */
export function kernelBlank(kernel, texts) {
  return JSON.parse(kernel.debugResolveLookup('blankRustCode', frame(texts), '')).map((x) => JSON.stringify(x));
}
export function kernelSplit(kernel, pairs) {
  return JSON.parse(kernel.debugResolveLookup('splitRustTopLevel', frame(pairs.flat()), '')).map((x) => JSON.stringify(x));
}
export function kernelBounds(kernel, calls) {
  const texts = [];
  for (const [name, items] of calls) {
    texts.push(name);
    for (const it of items) texts.push(it.generics, it.where);
  }
  return JSON.parse(kernel.debugResolveLookup('rustBoundsOf', frame(texts), JSON.stringify(calls.map(([, items]) => items.length)))).map((x) => JSON.stringify(x));
}

/** The reference's `rustBoundsOf` as JSON (`undefined` written `null`). */
export function refBounds(mod, name, items) {
  const r = mod.rustBoundsOf(name, items);
  return r === undefined ? 'null' : JSON.stringify(r);
}

/** Whether a unit could be in an identifier as rust-scopes reads one. */
function identUnit(c) {
  return /[A-Za-z0-9_]/.test(c) || c.charCodeAt(0) > 127;
}

/** The offsets that start a token of `text` (a run of identifier units, or any other unit that is no white space). */
export function tokenStarts(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (/\s/.test(c)) continue;
    if (identUnit(c) && i > 0 && identUnit(text[i - 1]) && !/\s/.test(text[i - 1])) continue;
    out.push(i);
  }
  return out;
}

/**
 * The queries asked of a text: `rustInnerBlockAt`, `rustImplAt`, `rustFnAt` at every token start,
 * at a sample of the other offsets (every `stride`-th), at -1, the end, past it, a fraction past
 * a sample of them and NaN; `rustBindingAt` and `rustBindsNameAt` for every name the reference's
 * bindings hold at each binding's edges (`from - 1`, `from`, `to - 1`, `to`, `at - 1`, `at`,
 * `at + 1`, a fraction inside), for the name a token start writes when it is a bound name, and for
 * `extra` names and offsets drawn at random; with `every`, every name at every offset; with
 * `everyName`, every name at every token start as well (at most `cap` pairs: past it, the token
 * starts are taken evenly spread).
 */
export function queriesFor(mod, text, rnd, { stride = 7, extra = 64, every = false, everyName = false, cap = 2_000_000 } = {}) {
  const starts = tokenStarts(text);
  const offsets = new Set(starts);
  for (let i = 0; i <= text.length + 1; i += stride) offsets.add(i);
  offsets.add(-1);
  offsets.add(text.length);
  offsets.add(text.length + 1);
  const at = [...offsets].sort((a, b) => a - b);
  for (let k = 0; k < at.length; k += 5) at.push(at[k] + 0.5);
  at.push(qnum(NaN));
  const s = mod.readRustScopes(text);
  let bindings;
  try {
    mod.rustBindsNameAt(s, '', 0);
    bindings = s.bindings;
  } catch {
    bindings = new Map();
  }
  const names = [...bindings.keys()];
  const pairs = [];
  if (every) {
    for (const name of names) for (let x = -1; x <= text.length + 1; x++) pairs.push([name, x]);
  } else {
    for (const [name, list] of bindings) {
      for (const b of list) for (const x of [b.from - 1, b.from, b.to - 1, b.to, b.at - 1, b.at, b.at + 1, b.from + 0.5]) pairs.push([name, x]);
    }
    const bound = new Set(names);
    for (const i of starts) {
      const m = /^[A-Za-z_]\w*/.exec(text.slice(i, i + 64));
      if (m && bound.has(m[0])) pairs.push([m[0], i]);
    }
    for (let k = 0; k < extra; k++) {
      const name = names.length > 0 && rnd() < 0.9 ? names[Math.floor(rnd() * names.length)] : ['x', 'self', 'nope', 'é', ''][Math.floor(rnd() * 5)];
      pairs.push([name, Math.floor(rnd() * (text.length + 3)) - 1]);
    }
    if (everyName && names.length > 0) {
      const take = Math.min(starts.length, Math.max(1, Math.floor(cap / names.length)));
      for (let k = 0; k < take; k++) {
        const i = starts[Math.floor((k * starts.length) / take)];
        for (const name of names) pairs.push([name, i]);
      }
    }
  }
  return { block: at.map(qnum), impl: at.map(qnum), fn: at.map(qnum), at: pairs, binds: pairs };
}

/** Each line end as CRLF. */
export function crlf(t) {
  return t.replace(/\r?\n/g, '\r\n');
}

/** A seeded generator (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Damaged copies of a text: cut at a random unit, one brace dropped, one quote dropped, a block comment opener inserted, a raw-string opener inserted, the halves swapped. */
export function damaged(t, rnd) {
  const pick = (re) => {
    const at = [];
    for (let i = 0; i < t.length; i++) if (re.test(t[i])) at.push(i);
    return at.length ? at[Math.floor(rnd() * at.length)] : -1;
  };
  const cut = Math.floor(rnd() * (t.length + 1));
  const brace = pick(/[{}]/);
  const quote = pick(/["']/);
  const at1 = Math.floor(rnd() * (t.length + 1));
  const at2 = Math.floor(rnd() * (t.length + 1));
  const half = Math.floor(t.length / 2);
  return [
    t.slice(0, cut),
    brace < 0 ? t + '{' : t.slice(0, brace) + t.slice(brace + 1),
    quote < 0 ? t + '"' : t.slice(0, quote) + t.slice(quote + 1),
    t.slice(0, at1) + '/*' + t.slice(at1),
    t.slice(0, at2) + 'r#"' + t.slice(at2),
    t.slice(half) + t.slice(0, half),
  ];
}

/** Rust's scope vocabulary: the enumeration's alphabet. */
export const VOCAB = [
  'fn', 'impl', 'let', 'mut', 'for', 'in', 'if', 'match', 'while', 'loop', 'move', 'async', 'unsafe', 'where', 'dyn', 'trait', 'else',
  '<', '>', '(', ')', '{', '}', '[', ']', '|', '||', '=>', '->', '::', ':', ';', ',', '=', '&', '.', '?', '@',
  "'a", 'r#"', '"#', '"', "'c'", '//', '/*', '*/', '\n', 'x', 'T', 'Some', 'é', 'r#type',
];

/** Smaller alphabets that let the enumeration reach more tokens on one structure each. */
export const ALPHABETS = {
  vocab: VOCAB,
  // The bindings: patterns, closures, `let`, `for`, `match`.
  binding: ['let', 'for', 'in', 'match', 'if', 'x', 'A', '(', ')', '{', '}', '|', '=', '=>', ',', ':', ';', '@'],
  // Items: functions, impls, generics, where.
  item: ['fn', 'impl', 'trait', 'where', 'f', 'T', '<', '>', '(', ')', '{', '}', ';', ':', ',', '->', 'unsafe'],
  // Closures and their callee.
  closure: ['|', 'x', '.', 'm', '(', ')', '::', '<', '>', ',', 'move', '=', '?', '{', '}', ' '],
  // The lexical units blankRustCode reads.
  lexical: ['"', "'", '\\', 'r', '#', 'b', '/', '*', 'x', '\n', '\u{1F600}', 'a', '\r'],
};

/** Every text of 1 to `n` tokens of `alphabet`, joined by `sep`, in order (a generator). */
export function* enumerate(alphabet, n, sep = '') {
  const k = alphabet.length;
  for (let len = 1; len <= n; len++) {
    const idx = new Array(len).fill(0);
    for (;;) {
      yield idx.map((i) => alphabet[i]).join(sep);
      let p = len - 1;
      while (p >= 0 && ++idx[p] === k) idx[p--] = 0;
      if (p < 0) break;
    }
  }
}

/** The number of texts `enumerate` yields. */
export function enumerationSize(k, n) {
  let total = 0;
  for (let len = 1, p = k; len <= n; len++, p *= k) total += p;
  return total;
}

/**
 * The scope grammar: functions, impl and trait blocks, closures and patterns, each a template
 * whose `~` is a gap (nothing, a space or a line end) and whose `{a|b}` slots take each value.
 */
export const GRAMMAR = [
  'fn~f~<T:~A~+~B>~(~x~:~T~,~mut~y~:~&~U~)~->~R~where~U:~C~{~x~}',
  'impl~<T>~S~<T>~where~T:~D~{~fn~g~(~&self~)~{~let~v~=~self~.~a~;~}~}',
  'unsafe~impl~X~for~Y~{~}',
  'trait~Q~<X>~:~R~{~fn~h~(~)~;~}',
  'let~{x|(a,~b)|A~(~c~)|S~{~d~,~e:~f~}|ref~mut~g}~{=|:~T~=}~v~;',
  'if~let~Some~(~x~)~=~o~{~x~}~else~{~}',
  'while~let~Some~(~x~)~=~it~.~next~(~)~&&~x~{~}',
  'let~Some~(~x~)~=~o~else~{~return~}~;',
  'for~(~i~,~x~)~in~xs~.~iter~(~)~{~}',
  'for~<\'a>~x~in~y~{~}',
  'match~e~{~A~(~x~)~|~B~(~x~)~=>~x~,~C~{~y~,~..~}~if~y~=>~{~y~}~_~=>~0~}',
  'xs~.~map~(~|~x~|~x~)',
  'a~.~b~(~)~?~.~c~::~<~T~>~(~0~,~|~y~:~u8~|~->~R~{~y~}~)',
  'let~f~=~move~|~a~,~b~|~a~+~b~;',
  'opt~.~map_or~(~0~,~|~x~|~x~)',
  'g~(~|~(~a~,~b~)~|~a~)',
];

/** Every text of a grammar template: each `~` as each of `gaps`, each slot as each value (capped at `limit` texts a template, evenly spread). */
export function grammarTexts(template, gaps = ['', ' ', '\n'], limit = 200000) {
  const parts = [];
  let i = 0;
  let lit = '';
  while (i < template.length) {
    const c = template[i];
    if (c === '~') {
      parts.push({ lit });
      lit = '';
      parts.push({ alt: gaps });
      i++;
    } else if (c === '{' && template.indexOf('}', i) > i && template.slice(i, template.indexOf('}', i)).includes('|')) {
      const end = template.indexOf('}', i);
      parts.push({ lit });
      lit = '';
      parts.push({ alt: template.slice(i + 1, end).split('|') });
      i = end + 1;
    } else {
      lit += c;
      i++;
    }
  }
  parts.push({ lit });
  const alts = parts.filter((p) => p.alt).map((p) => p.alt);
  let total = 1;
  for (const a of alts) total *= a.length;
  const count = Math.min(total, limit);
  const out = [];
  for (let j = 0; j < count; j++) {
    let r = total > limit ? Math.floor((j * total) / limit) : j;
    const choice = alts.map((a) => {
      const c = a[r % a.length];
      r = Math.floor(r / a.length);
      return c;
    });
    let n = 0;
    out.push(parts.map((p) => (p.alt ? choice[n++] : p.lit)).join(''));
  }
  return out;
}

/** Units a scanner might mistake, mixed into random texts. */
export const ODD = [' ', ' ', ' ', '﻿', '　', '\u0000', '\ud800', '\udc00', '\u{1F600}', '\r\n', '\r', '\t', 'é', '\u0085'];

/** Pieces of the forms that bind, so that random texts bind names often. */
export const FRAGMENTS = [
  'fn f(a: T, (b, mut c): (u8, u8)) ', 'fn g<T: A + B>(x: T) -> R where T: C ', 'impl<T> S<T> ', 'trait Q: R ', 'let x = ', 'let (k, v) = ', 'let mut y: Vec<u8> = ',
  'let Some(z) = o else ', 'if let Some(s) = ', 'while let Ok(n) = ', ' && let A { f, g: h } = ', 'for (i, e) in ', 'for p in ', 'match m ', 'A(q) | B(q) => ',
  'S { u, ref mut w, .. } if u => ', '_ => ', '.map(|a| ', '.fold(0, |acc, b| ', 'move |c| ', '|d: u8| -> u8 ', '::<T>(|e| ', 'xs.iter()', '?.', ' x @ Some(t) ',
];

/** A random text of up to `max` tokens of the vocabulary, the binding forms and the odd units. */
export function randomText(rnd, max = 60) {
  const len = Math.floor(rnd() * max);
  let s = '';
  for (let i = 0; i < len; i++) {
    const r = rnd();
    if (r < 0.1) s += ODD[Math.floor(rnd() * ODD.length)];
    else if (r < 0.3) s += ' ';
    else if (r < 0.5) s += FRAGMENTS[Math.floor(rnd() * FRAGMENTS.length)];
    else s += VOCAB[Math.floor(rnd() * VOCAB.length)];
  }
  return s;
}

/** Random inputs for `splitRustTopLevel` and `rustBoundsOf`. */
const BOUND_VOCAB = ['T', 'U', ':', '+', ',', '<', '>', '->', '=>', '=', '(', ')', '[', ']', '{', '}', '?Sized', "'a", 'for', '<\'b>', ' ', '\n', ' ', 'Into', '::', 'é', '\ud800'];
export function randomBoundText(rnd, max = 20) {
  const len = Math.floor(rnd() * max);
  let s = '';
  for (let i = 0; i < len; i++) s += BOUND_VOCAB[Math.floor(rnd() * BOUND_VOCAB.length)];
  return s;
}
export const SEPARATORS = [',', '+', ';', '>', '(', '', ',,', ' '];
