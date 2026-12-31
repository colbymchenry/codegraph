// The text leaves of resolution held to their references
// (docs/design/kernel-resolution.md, "The text leaves"): strip-comments.ts,
// jsx-code.ts and cpp-raw-strings.ts against their ports in the native kernel
// (codegraph-kernel/src/resolve/strip.rs, jsx_code.rs, cpp_raw_strings.rs),
// through `debugResolveStep('json:<step>', …)`, unit for unit.
//
// Shared by scripts/resolve-leaves-parity.mjs (real projects, every short
// text, random texts, growth) and __tests__/kernel-resolve-leaves.test.ts,
// which hand in the reference modules (the build's or the sources') and the
// loaded kernel: `makeLeaves({ strip, jsx, cpp, stripSource, kernel })`.
//
// Each function is a list of steps; a step is { step, arg, ref(input) ->
// JSON text, changed(input, json) -> bool }. Inputs cross as JSON
// (`JSON.stringify` escapes a lone surrogate), answers come back as JSON and
// are compared as text with JSON.stringify of the reference's answer.

/** The languages `stripCommentsForRegex` knows, and one it does not. */
export const COMMENT_LANGS = ['python', 'javascript', 'typescript', 'php', 'ruby', 'java', 'csharp', 'swift', 'go', 'rust', 'c', 'cpp', 'erlang', 'kotlin'];

/** Each stripper alone, as the language that reaches it. */
export const STRIPPERS = {
  stripPython: 'python',
  stripRuby: 'ruby',
  stripRust: 'rust',
  stripErlang: 'erlang',
  stripPhp: 'php',
  stripGo: 'go',
  stripCStyle: 'java',
  stripCStyleSingleQuotes: 'javascript',
};

/**
 * Each function's own alphabet: its quotes, escapes, comment openers and
 * closers, a line break, `\r`, a letter, and what its syntax turns on.
 */
export const ALPHABETS = {
  stripPython: ['"', "'", '"""', "'''", '\\', '#', '\n', '\r', 'a', ' '],
  stripRuby: ['"', "'", '\\', '#', '\n', '\r', ' ', '\t', '=begin', '=end', '=', 'a'],
  stripRust: ['/*', '*/', '//', '/', '*', '"', "'", '\\', '\n', '\r', 'a', 'r#"'],
  stripErlang: ['"', "'", '\\', '$', '%', '\n', '\r', 'a'],
  stripPhp: ['/*', '*/', '//', '#', '/', '*', '"', "'", '`', '\\', '\n', '\r', '<<<A'],
  stripGo: ['/*', '*/', '//', '/', '*', '`', '"', "'", '\\', '\n', '\r', 'a'],
  stripCStyle: ['/*', '*/', '//', '/', '*', '"', "'", '`', '\\', '\n', '\r', 'a'],
  stripCStyleSingleQuotes: ['/*', '*/', '//', '/', '*', '"', "'", '`', '\\', '\n', '\r', 'a'],
  blankStringContents: ['/', '[', ']', '\\', '"', "'", '`', '\n', '\r', '=', '(', 'x', 'return', ' ', '${', '}'],
  templateLiteralTextAt: ['`', '${', '}', '{', '\\', '/', '*', '"', "'", '[', ']', '\n', '\r', ')', 'x', 'in', ' '],
  regexStartBefore: [' ', ' ', '﻿', '=', ')', 'x', '$', '_', 'return', 'in', '\n', 'é', '\ud800'],
  regexAfterKeyword: ['return', 'in', 'do', 'of', 'x', '$', '_', ' ', 'é', '\n', '1', 'new'],
  jsxCode: ['<', '>', '/', '{', '}', 'a', '"', "'", '`', '${', '\\', '\n', '\r', '=', ' ', 'return', '.', ')', '*'],
  cppNonCodeLines: ['R"', 'u8R"', 'L', '(', ')', '"', "'", '\\', '/*', '*/', '//', '/', '\n', '\r', 'x', '1'],
  cppLiteralsBlanked: ['"', "'", '\\', '/', '*', '/*', '*/', '//', '\r', 'x', '1', 'R"(', ')"'],
};
ALPHABETS.blankStringContentsRegexLiterals = ALPHABETS.blankStringContents;

/** Units a random text also draws from: what a scanner might mistake. */
export const EXTRA = [' ', ' ', '\0', '\ud800', '\udc00', '😀', '\r\n', '\t', ' ', '﻿', '\u000b', 'é', 'Z', '9', '_', '$', ' ', ';', ','];

/** Every function's tokens together: what the scrambled copies of a real file insert. */
export const VOCABULARY = [...new Set(Object.values(ALPHABETS).flat())];

/** `REGEX_AFTER_KEYWORD`, not exported: the literal read out of strip-comments.ts itself. */
export function regexAfterKeywordFrom(stripSource) {
  const m = /const REGEX_AFTER_KEYWORD = \/(.+)\/([a-z]*);/.exec(stripSource);
  if (!m) throw new Error('REGEX_AFTER_KEYWORD not found in strip-comments.ts');
  return new RegExp(m[1], m[2]);
}

export function makeLeaves({ strip, jsx, cpp, stripSource, kernel }) {
  const REGEX_AFTER_KEYWORD = regexAfterKeywordFrom(stripSource);
  const S = (x) => JSON.stringify(x);
  const textChanged = (t, json) => json !== S(t);
  const nonCode = (t) => cpp.cppNonCodeLines('f.cc', { readFile: () => t });
  /** templateLiteralTextAt's answers at every offset from -1 to the length + 1, as a string of 1 and 0. */
  const templateAnswers = (t) => {
    const at = strip.templateLiteralTextAt(t);
    if (at === null) return 'null';
    let s = '';
    for (let k = -1; k <= t.length + 1; k++) s += at(k) ? '1' : '0';
    return S(s);
  };

  /** name → steps. */
  const FUNCTIONS = {};
  for (const [name, lang] of Object.entries(STRIPPERS)) {
    FUNCTIONS[name] = [{ step: name, arg: '', ref: (t) => S(strip.stripCommentsForRegex(t, lang)), changed: textChanged }];
  }
  FUNCTIONS.stripCommentsForRegex = COMMENT_LANGS.map((lang) => ({
    step: 'stripCommentsForRegex', arg: lang, ref: (t) => S(strip.stripCommentsForRegex(t, lang)), changed: textChanged,
  }));
  FUNCTIONS.blankStringContents = [{ step: 'blankStringContents', arg: '', ref: (t) => S(strip.blankStringContents(t)), changed: textChanged }];
  FUNCTIONS.blankStringContentsRegexLiterals = [{
    step: 'blankStringContentsRegexLiterals', arg: '',
    ref: (t) => { const regexLiterals = []; const text = strip.blankStringContents(t, regexLiterals); return S({ text, regexLiterals }); },
    changed: (_t, json) => !json.endsWith('"regexLiterals":[]}'),
  }];
  FUNCTIONS.templateLiteralTextAt = [{ step: 'templateLiteralTextAt', arg: '', ref: templateAnswers, changed: (_t, json) => json !== 'null' && json.includes('1') }];
  FUNCTIONS.regexStartBefore = [{ step: 'regexStartBefore', arg: '', ref: (t) => S(strip.REGEX_START_BEFORE.test(t)), changed: (_t, json) => json === 'true' }];
  FUNCTIONS.regexAfterKeyword = [{ step: 'regexAfterKeyword', arg: '', ref: (t) => S(REGEX_AFTER_KEYWORD.test(t)), changed: (_t, json) => json === 'true' }];
  FUNCTIONS.jsxCode = [{ step: 'jsxCode', arg: '', ref: (t) => S(jsx.jsxCode(t)), changed: textChanged }];
  FUNCTIONS.cppNonCodeLines = [{ step: 'cppNonCodeLines', arg: '', ref: (t) => S([...nonCode(t)]), changed: (_t, json) => json !== '[]' }];
  // Input: [line, lineNumber, entries] (only the line's own entry: `get(line)` is all it reads).
  FUNCTIONS.cppLiteralsBlanked = [{
    step: 'cppLiteralsBlanked', arg: '',
    ref: ([line, l, entries]) => S(cpp.cppLiteralsBlanked(line, l, new Map(entries))),
    changed: ([line], json) => json !== S(line),
  }];

  /** The inputs cppLiteralsBlanked is given for a text: each line with the text's own raw ranges, as the callers do. */
  function cppLineInputs(t) {
    const map = nonCode(t);
    return t.split(/\r?\n/).map((line, k) => [line, k + 1, map.has(k + 1) ? [[k + 1, map.get(k + 1)]] : []]);
  }

  /** The windows REGEX_START_BEFORE and REGEX_AFTER_KEYWORD are asked about in a text: before each `/`. */
  function slashWindows(t) {
    const starts = [];
    const afters = [];
    for (let i = t.indexOf('/'); i >= 0; i = t.indexOf('/', i + 1)) {
      starts.push(t.slice(Math.max(0, i - 32), i));
      let j = i - 1;
      while (j >= 0 && (t[j] === ' ' || t[j] === '\t' || t[j] === '\n' || t[j] === '\r')) j--;
      if (j >= 0) afters.push(t.slice(Math.max(0, j - 10), j + 1));
    }
    return { starts, afters };
  }

  /** The inputs a function takes for a text (most take the text itself). */
  function inputsFor(name, t) {
    if (name === 'cppLiteralsBlanked') return cppLineInputs(t);
    if (name === 'regexStartBefore') return slashWindows(t).starts;
    if (name === 'regexAfterKeyword') return slashWindows(t).afters;
    return [t];
  }

  /**
   * Compare one step over inputs: { texts, changed, differences: [{ input, want, got }] }.
   * Batches by size so a megabyte file crosses once.
   */
  function compare(step, inputs, maxDiffs = 5) {
    const result = { texts: 0, changed: 0, differences: [], differenceCount: 0 };
    let batch = [];
    let refs = [];
    let size = 0;
    const flush = () => {
      if (batch.length === 0) return;
      const got = kernel.debugResolveStep(`json:${step.step}`, S(batch), step.arg);
      const want = `[${refs.join(',')}]`;
      if (got !== want) {
        const items = JSON.parse(got);
        for (let k = 0; k < batch.length; k++) {
          const g = S(items[k]);
          if (g !== refs[k]) {
            result.differenceCount++;
            if (result.differences.length < maxDiffs) result.differences.push({ input: batch[k], want: refs[k], got: g });
          }
        }
      }
      for (let k = 0; k < batch.length; k++) if (step.changed(batch[k], refs[k])) result.changed++;
      result.texts += batch.length;
      batch = [];
      refs = [];
      size = 0;
    };
    for (const input of inputs) {
      batch.push(input);
      refs.push(step.ref(input));
      size += (typeof input === 'string' ? input.length : input[0].length) + 16;
      if (size > 1 << 20 || batch.length >= 4096) flush();
    }
    flush();
    return result;
  }

  return { FUNCTIONS, compare, inputsFor, cppLineInputs, slashWindows, templateAnswers, REGEX_AFTER_KEYWORD };
}

// ---------------------------------------------------------------------------
// Texts

/** A seeded generator (xorshift-multiply), so a run is repeatable. */
export function rng(seed) {
  let s = BigInt.asUintN(64, BigInt(seed) * 0x9e3779b97f4a7c15n + 1n);
  return () => {
    s ^= s << 13n; s = BigInt.asUintN(64, s);
    s ^= s >> 7n;
    s ^= s << 17n; s = BigInt.asUintN(64, s);
    return Number(s >> 11n) / 2 ** 53;
  };
}

/** Every text of 0..maxLen tokens over `alphabet`, in batches of `batch` (callback per batch). */
export function enumerate(alphabet, maxLen, batch, each) {
  let out = [];
  let count = 0;
  const walk = (prefix, depth) => {
    out.push(prefix);
    count++;
    if (out.length >= batch) { each(out); out = []; }
    if (depth === maxLen) return;
    for (const t of alphabet) walk(prefix + t, depth + 1);
  };
  walk('', 0);
  if (out.length) each(out);
  return count;
}

/** How many texts `enumerate` gives. */
export function enumerationSize(k, maxLen) {
  let total = 0;
  for (let l = 0, p = 1; l <= maxLen; l++, p *= k) total += p;
  return total;
}

/** A random text of up to `maxTokens` tokens: the alphabet, and now and then a unit of EXTRA. */
export function randomText(rand, alphabet, maxTokens) {
  const len = Math.floor(rand() * (maxTokens + 1));
  let s = '';
  for (let k = 0; k < len; k++) {
    s += rand() < 0.8 ? alphabet[Math.floor(rand() * alphabet.length)] : EXTRA[Math.floor(rand() * EXTRA.length)];
  }
  return s;
}

/** Three damaged copies of a text: cut, spliced, a quote or comment opener dropped or added. */
export function damaged(rand, t) {
  const at = () => Math.floor(rand() * (t.length + 1));
  const a = at();
  const b = at();
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const marks = ['"', "'", '`', '/*', '//', '#', '%', '<', '{', 'R"(', '"""', '=begin', '\\'];
  let dropped = t;
  const found = [];
  for (const m of marks) for (let k = t.indexOf(m); k >= 0 && found.length < 64; k = t.indexOf(m, k + 1)) found.push([k, m.length]);
  if (found.length > 0 && rand() < 0.5) {
    const [k, len] = found[Math.floor(rand() * found.length)];
    dropped = t.slice(0, k) + t.slice(k + len);
  } else {
    const k = at();
    dropped = t.slice(0, k) + marks[Math.floor(rand() * marks.length)] + t.slice(k);
  }
  return [t.slice(0, a), t.slice(0, lo) + t.slice(hi), dropped];
}

/** Four scrambled copies: lines shuffled, vocabulary inserted, both, and vocabulary at line starts of shuffled lines. */
export function scrambled(rand, t, vocabulary = VOCABULARY) {
  const shuffle = (lines) => {
    const out = lines.slice();
    for (let k = out.length - 1; k > 0; k--) {
      const j = Math.floor(rand() * (k + 1));
      [out[k], out[j]] = [out[j], out[k]];
    }
    return out;
  };
  const insert = (s, count) => {
    const cuts = [];
    for (let k = 0; k < count; k++) cuts.push(Math.floor(rand() * (s.length + 1)));
    cuts.sort((x, y) => x - y);
    let out = '';
    let from = 0;
    for (const c of cuts) {
      out += s.slice(from, c) + vocabulary[Math.floor(rand() * vocabulary.length)];
      from = c;
    }
    return out + s.slice(from);
  };
  const lines = t.split('\n');
  const shuffled = shuffle(lines).join('\n');
  const n = Math.max(1, Math.floor(t.length / 200));
  return [
    shuffled,
    insert(t, n),
    insert(shuffled, n),
    shuffle(lines).map((l) => (rand() < 0.3 ? vocabulary[Math.floor(rand() * vocabulary.length)] + l : l)).join('\n'),
  ];
}
