// extractImportMappings and extractReExports (src/resolution/import-resolver.ts) held to their
// port in the native kernel (codegraph-kernel/src/resolve/import_mappings.rs), list for list
// (docs/design/kernel-resolution.md, "Import mappings and re-exports").
//
// Shared by scripts/resolve-imports-proof.mjs (real projects, every short text, the import
// grammar, random texts, growth, speed) and __tests__/kernel-resolve-import-mappings.test.ts.
//
// A text crosses to the kernel as UTF-16 units (`debugResolveLookup`, a lone surrogate kept);
// the kernel answers each text's list as JSON in the reference's key order, or `null` when it
// cannot answer exactly. The reference's answer is `JSON.stringify` of its list.

/** Every language the dispatcher serves, and one it does not. */
export const LANGUAGES = ['typescript', 'javascript', 'tsx', 'jsx', 'arkts', 'svelte', 'vue', 'astro', 'python', 'go', 'java', 'kotlin', 'php', 'c', 'cpp', 'ruby'];
export const FUNCTIONS = ['extractImportMappings', 'extractReExports'];

/** The language a file is read as, by its extension (null: none of these). */
export function languageOf(file) {
  const m = /\.([A-Za-z0-9]+)$/.exec(file);
  if (!m) return null;
  return {
    ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
    ets: 'arkts', svelte: 'svelte', vue: 'vue', astro: 'astro', py: 'python', pyi: 'python', go: 'go', java: 'java', kt: 'kotlin', kts: 'kotlin',
    php: 'php', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp', rb: 'ruby',
  }[m[1]] ?? null;
}

/** The reference's answer as JSON text. */
export function refAnswer(mod, fn, lang, text) {
  return JSON.stringify(fn === 'extractImportMappings' ? mod.extractImportMappings('f', text, lang) : mod.extractReExports(text, lang));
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

/** The kernel's answers, one JSON text per text (`null`: not exact). `version` names the Unicode tables. */
export function kernelAnswers(kernel, fn, lang, texts, version) {
  const out = kernel.debugResolveLookup(fn, frame(texts), version ? `${lang}@${version}` : lang);
  return JSON.parse(out).map((x) => JSON.stringify(x));
}

/** The milliseconds the port takes over `texts`, inside the kernel. */
export function kernelTime(kernel, fn, lang, texts) {
  return Number(kernel.debugResolveLookup(`time:${fn}`, frame(texts), lang));
}

/** Whether a reference answer holds a string with a lone surrogate (which the kernel cannot hold). */
export function holdsLoneSurrogate(json) {
  return /\\ud[89a-f][0-9a-f]{2}/.test(json);
}

/**
 * One text's verdict: 'same', 'notExact' (the kernel deferred where the reference's answer holds
 * a lone surrogate: expected), or a difference ('diff', 'unexpectedNotExact', 'missedNotExact').
 */
export function verdict(ref, port) {
  if (port === 'null') return holdsLoneSurrogate(ref) ? 'notExact' : 'unexpectedNotExact';
  if (holdsLoneSurrogate(ref)) return 'missedNotExact';
  return port === ref ? 'same' : 'diff';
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

/** The import vocabulary of each family: the enumeration's alphabets (several per family keep N up). */
export const ALPHABETS = {
  // ES import statements: the structure.
  jsImport: ['import', 'type', 'typeof', 'defer', '{', '}', '*', 'as', 'from', 'a', ',', "'m'", ' ', '\n', 'é', '.'],
  // ES import statements: the lexical units a scan might mistake.
  jsLexical: ['import ', 'from', '{', '}', 'a', ',', "'", '"', '\\', '//', '/*', '*/', '`', '${', '\n', '\r\n', ' ', '\u00a0', '@', '*', '$'],
  // Re-exports.
  jsExport: ['export', 'type', '*', 'as', '{', '}', 'a', 'from', "'m'", '"n"', ',', ' ', '\n', '.', 'é', '//'],
  // The inside of a `{ … }` list (run between `import {`/`export {` and `} from 'm'`).
  jsList: ['a', 'as', 'type', 'typeof', 'default', ',', '"a,b"', "'c'", '\\', '"', '/*', '*/', '//', '\n', '\r', '\u{2028}', ' ', 'é', '$', '\u{10400}', '\\u{41}', '*'],
  // require.
  jsRequire: ['const ', 'var ', ',', 'a', '{a', '}', ':b', '=', 'require(', ')', '(', "'m'", "'./m'", '.c', ' ', '\n', '$'],
  python: ['from', 'import', '.', 'a', 'as', '(', ')', ',', '*', '\\', '\n', '\r\n', ' ', '\t', ';', '#', '"""'],
  go: ['import', '(', ')', '"a/b"', '"go-x/v2"', "'c'", '.', '_', 'x', ' ', '\n', '//', '/*', '*/', 'func', '`'],
  java: ['import', 'static', 'a', '.', '*', 'as', 'B', ';', ' ', '\n', '\r', '//', '/*', '*/'],
  php: ['use', 'A', '\\', 'as', 'B', ';', ' ', '\n', 'x'],
  c: ['#', 'include', '<', '>', '"', 'a/b.h', 'x.hpp', ' ', '\n', '\r\n', '/'],
};

/** Which alphabet runs under which languages and functions, and how a text is wrapped. */
// The JavaScript vocabulary whole: the keywords, the punctuation, names (`from`, `type` and `as`
// among them), `$`, a non-ASCII name, a string name holding a comma and a brace, both quotes,
// white space of every kind JavaScript's `\s` holds (one of each class) and every line end,
// both comment openers, a backtick and `${`, a `.` and an `@` before a keyword.
ALPHABETS.jsVocab = ['import', 'export', 'type', 'typeof', 'defer', '{', '}', '*', 'as', 'from', 'a', '$', 'é', '"a,}b"', ',', "'", '"',
  ' ', '\t', '\v', '\u{a0}', '\u{3000}', '\u{feff}', '\n', '\r', '\r\n', '\u{2028}', '//', '/*', '`', '${', '.', '@'];

/**
 * Which alphabet runs under which languages and functions, how a text is wrapped, and the
 * largest number of tokens for each way of joining them (`''`: tokens side by side; `' '`: one
 * space between tokens, so a statement needs fewer of them).
 */
export const ENUMERATIONS = [
  { alphabet: 'jsVocab', langs: ['typescript'], fns: ['extractImportMappings', 'extractReExports'], n: { '': 5, ' ': 5 } },
  { alphabet: 'jsImport', langs: ['typescript'], fns: ['extractImportMappings'], n: { '': 6, ' ': 7 } },
  { alphabet: 'jsLexical', langs: ['typescript'], fns: ['extractImportMappings', 'extractReExports'], n: { '': 5, ' ': 5 } },
  { alphabet: 'jsExport', langs: ['typescript'], fns: ['extractReExports'], n: { '': 6, ' ': 7 } },
  { alphabet: 'jsList', langs: ['typescript'], fns: ['extractImportMappings'], wrap: (t) => `import {${t}} from 'm'`, n: { '': 5, ' ': 5 } },
  { alphabet: 'jsList', langs: ['typescript'], fns: ['extractReExports'], wrap: (t) => `export {${t}} from 'm'`, n: { '': 5, ' ': 5 } },
  { alphabet: 'jsList', langs: ['typescript'], fns: ['extractImportMappings'], wrap: (t) => `/** @import {${t}} from 'm' */`, n: { '': 5, ' ': 4 } },
  { alphabet: 'jsRequire', langs: ['javascript'], fns: ['extractImportMappings'], n: { '': 6, ' ': 6 } },
  { alphabet: 'python', langs: ['python'], fns: ['extractImportMappings', 'extractReExports'], n: { '': 5, ' ': 6 } },
  { alphabet: 'go', langs: ['go'], fns: ['extractImportMappings'], n: { '': 6, ' ': 6 } },
  { alphabet: 'java', langs: ['java'], fns: ['extractImportMappings'], n: { '': 6, ' ': 7 } },
  { alphabet: 'php', langs: ['php'], fns: ['extractImportMappings'], n: { '': 7, ' ': 7 } },
  { alphabet: 'c', langs: ['c'], fns: ['extractImportMappings'], n: { '': 7, ' ': 7 } },
];

/** How many texts of 0..maxLen tokens an alphabet of `k` makes. */
export function enumerationSize(k, maxLen) {
  let s = 0;
  for (let n = 0, p = 1; n <= maxLen; n++, p *= k) s += p;
  return s;
}

/** Every text of 0..maxLen tokens over `alphabet`, joined by `join`, in batches. */
export function* enumerate(alphabet, maxLen, batch = 20000, join = '') {
  let out = [''];
  for (let n = 1; n <= maxLen; n++) {
    const idx = new Array(n).fill(0);
    for (;;) {
      let s = alphabet[idx[0]];
      for (let i = 1; i < n; i++) s += join + alphabet[idx[i]];
      out.push(s);
      if (out.length >= batch) {
        yield out;
        out = [];
      }
      let i = n - 1;
      while (i >= 0 && ++idx[i] === alphabet.length) idx[i--] = 0;
      if (i < 0) break;
    }
  }
  if (out.length) yield out;
}

/** The gaps of the grammar: nothing, a space, two, a line end. */
export const GAPS = ['', ' ', '  ', '\n'];

/**
 * The import grammar: each statement with each gap (`_`) as nothing, a space, two, a line end,
 * and each slot (`D` a default binding, `N` a namespace, `L` a list's inside, `S` a source,
 * `M` a modifier) from its values. Per family: the statements and the language.
 */
export const GRAMMAR = {
  js: {
    langs: ['typescript'],
    fns: ['extractImportMappings', 'extractReExports'],
    slots: {
      D: ['a', 'from', 'type', 'as', 'é', '$a'],
      N: ['ns', 'nsfrom', 'from', 'é'],
      L: ['a', 'a as b', 'type a', 'typeof a as b', '"a,b" as c', 'default as d', 'a, b', 'type'],
      S: ["'m'", '"./m"'],
      M: ['type', 'typeof', 'defer'],
    },
    statements: [
      'import_D_from_S', 'import_{_L_}_from_S', 'import_*_as_N_from_S', 'import_D_,_{_L_}_from_S', 'import_D_,_*_as_N_from_S',
      'import_M_D_from_S', 'import_M_{_L_}_from_S', 'import_M_*_as_N_from_S', 'import_S', 'x._import_D_from_S',
      'export_*_from_S', 'export_*_as_N_from_S', 'export_type_*_from_S', 'export_{_L_}_from_S', 'export_type_{_L_}_from_S',
      'export_*_as_"n"_from_S', '@import_{_L_}_from_S',
      // Two statements: the named pass and the wildcard pass each in the reference's order.
      'export{_L_}from_S;export_*_as_N_from_S', 'import_D_from_S;const_D_=_require(S)',
      'const_D_=_require(_S_)', 'var_{_L_}_=_require(_S_)_._D', 'let_D_=_require(_S_)_(_)',
    ],
  },
  python: {
    langs: ['python'],
    fns: ['extractImportMappings', 'extractReExports'],
    slots: { M: ['a', '.', '.a.b', ''], L: ['b', 'b as c', '*', '(b,\n c)', 'b, \\\n c'] },
    statements: ['from_M_import_L', 'import_M', 'import_M_as_x', '_from_M_import_L_;'],
  },
  go: {
    langs: ['go'],
    fns: ['extractImportMappings'],
    slots: { P: ['"fmt"', '"a/b/v2"', '"gopkg.in/yaml.v3"', '"x/go-y"'], A: ['x', '.', '_', ''] },
    statements: ['import_A_P', 'import_(_A_P_\n_P_)', 'import(_P_)_func'],
  },
  java: {
    langs: ['java', 'kotlin'],
    fns: ['extractImportMappings'],
    slots: { F: ['a.B', 'a.b.*', 'static', 'a.'], E: [';', '', 'as C'] },
    statements: ['import_F_E', 'import_static_F_E', '_import_F_E_;'],
  },
  php: {
    langs: ['php'],
    fns: ['extractImportMappings'],
    slots: { F: ['A\\B', 'C', 'A\\'], E: [';', 'as D;', 'as;'] },
    statements: ['use_F_E', 'xuse_F_E'],
  },
  c: {
    langs: ['c', 'cpp'],
    fns: ['extractImportMappings'],
    slots: { P: ['<a/b.h>', '"c.hpp"', '<d>', '"e.inl"'] },
    statements: ['_#_include_P', '#include_P'],
  },
};

/** Every statement of a family's grammar, in batches. */
export function* grammarTexts(family, batch = 20000) {
  const g = GRAMMAR[family];
  let out = [];
  for (const st of g.statements) {
    // Split into literal pieces, gaps and slots.
    const parts = [];
    for (const piece of st.split(/(_|[A-Z](?![a-z]))/)) {
      if (piece === '') continue;
      if (piece === '_') parts.push({ gap: true });
      else if (g.slots[piece] && piece.length === 1) parts.push({ slot: g.slots[piece] });
      else parts.push({ lit: piece });
    }
    const choices = parts.map((p) => (p.gap ? GAPS : p.slot ? p.slot : [p.lit]));
    const idx = choices.map(() => 0);
    for (;;) {
      let s = '';
      for (let i = 0; i < choices.length; i++) s += choices[i][idx[i]];
      out.push(s);
      if (out.length >= batch) {
        yield out;
        out = [];
      }
      let i = choices.length - 1;
      while (i >= 0 && ++idx[i] === choices[i].length) idx[i--] = 0;
      if (i < 0) break;
    }
  }
  if (out.length) yield out;
}

/** Units a random text also draws from: what a scanner might mistake. */
export const EXTRA = ['\u2028', '\u2029', '\0', '\ud800', '\udc00', '😀', '\u{10400}', '\r\n', '\r', '\t', '\u00a0', '\ufeff', '\u000b', 'é', 'Z', '9', '_', '$', ';', ',', '@', '\u200c', '\u3000', 'ゝ', '\u{10940}'];

/** The vocabulary of a family (random texts and scrambled copies). */
export const FAMILY_VOCAB = {
  js: [...new Set([...ALPHABETS.jsVocab, ...ALPHABETS.jsImport, ...ALPHABETS.jsLexical, ...ALPHABETS.jsExport, ...ALPHABETS.jsList, ...ALPHABETS.jsRequire, 'export', 'import'])],
  python: ALPHABETS.python,
  go: ALPHABETS.go,
  java: ALPHABETS.java,
  php: ALPHABETS.php,
  c: ALPHABETS.c,
};

export const FAMILY_OF = {
  typescript: 'js', javascript: 'js', tsx: 'js', jsx: 'js', arkts: 'js', svelte: 'js', vue: 'js', astro: 'js', ruby: 'js',
  python: 'python', go: 'go', java: 'java', kotlin: 'java', php: 'php', c: 'c', cpp: 'c',
};

/** A random text of up to `max` tokens of `vocab` and EXTRA. */
export function randomText(r, vocab, max = 60) {
  const n = Math.floor(r() * (max + 1));
  let s = '';
  for (let i = 0; i < n; i++) s += r() < 0.8 ? vocab[Math.floor(r() * vocab.length)] : EXTRA[Math.floor(r() * EXTRA.length)];
  return s;
}

/** A file's text with CRLF line ends. */
export function crlf(text) {
  return text.replace(/\r?\n/g, '\r\n');
}

/** Damaged copies: cut at a random unit, one quote dropped, one brace dropped, a comment opener inserted, the halves swapped. */
export function damaged(r, text) {
  const at = (re) => {
    const idx = [];
    for (let i = 0; i < text.length; i++) if (re.test(text[i])) idx.push(i);
    return idx.length ? idx[Math.floor(r() * idx.length)] : -1;
  };
  const drop = (i) => (i < 0 ? text : text.slice(0, i) + text.slice(i + 1));
  const cut = Math.floor(r() * (text.length + 1));
  const ins = Math.floor(r() * (text.length + 1));
  const half = Math.floor(text.length / 2);
  return [
    text.slice(0, cut),
    drop(at(/['"`]/)),
    drop(at(/[{}()]/)),
    text.slice(0, ins) + (r() < 0.5 ? '/*' : '//') + text.slice(ins),
    text.slice(half) + text.slice(0, half),
  ];
}

/** The V8 engines the reference is computed in. */
export const V8_ENGINES = { interp: '--regexp-interpret-all', native: '--regexp-tier-up-ticks=0' };
