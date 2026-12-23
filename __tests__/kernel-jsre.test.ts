/**
 * JavaScript's regular expressions and string operations in the native
 * kernel (docs/design/kernel-js-semantics.md), proven against V8.
 *
 * Sections:
 *   1. The facts the translator rests on, computed over every code unit in
 *      the running Node (never written from memory): JavaScript's `\s`, the
 *      four line terminators of `.`, the `i` flag without `u`, the units that
 *      canonicalize alone, and the V8 behaviours the interface encodes.
 *   2. The inventory of `src/resolution/`: every pattern has a tier.
 *   3. The generated proof: EVERY distinct pattern of the inventory, in the
 *      tier it lands in and in tier 2 beside it, against V8 on real source
 *      files (whole and line by line) and random texts, for the ten
 *      operations of `jsre::debug::run_one`.
 *   4. The differential fuzz of the translator: random patterns from a
 *      grammar of every construct it reads or refuses, against V8.
 *   5. The string operations, exhaustively or by a random sweep.
 *
 * Two sizes. The default keeps the file to about 25 seconds on a laptop:
 * every inventoried pattern and every trap template still runs against V8,
 * on fewer texts each, and the fuzz runs fewer patterns.
 * CODEGRAPH_JSRE_PROOF=full runs the earlier, larger size (texts a pattern,
 * fuzz patterns, trap variants, random strings of section 5).
 *
 * The longer sweep is `node scripts/jsre-sweep.mjs inventory|fuzz`.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
// @ts-expect-error: a JavaScript module without declarations.
import { inventory, leftOutLines, NOT_PORTED } from '../scripts/jsre-inventory.mjs';
import {
  REPO,
  loadKernel,
  kernelPath,
  proofRuns,
  proofSkippedLine,
  rngOf,
  randomTexts,
  realTexts,
  sourceFiles,
  languagesOf,
  provePattern,
  provePatterns,
  fuzzBatch,
  fuzzCompare,
  tiersOf,
  fuzzPattern,
  toBuf,
  ser,
  TRAPS,
  // @ts-expect-error: a JavaScript module without declarations.
} from '../scripts/jsre-proof.mjs';

const kernel = loadKernel();
const describeKernel = kernel ? describe : describe.skip;
/**
 * The proof runs under a V8 version the kernel lists (V8 12.4), or under any
 * other with CODEGRAPH_JSRE_PROVE_V8=1 (to prove it before adding it). Under
 * an unlisted V8 the kernel refuses every pattern, which the default run
 * asserts instead (section 0).
 */
const PROOF = proofRuns(kernel);
const describeProof = PROOF ? describe : describe.skip;
const itProof = PROOF ? it : it.skip;
/**
 * The test's size: the default, or the full size with CODEGRAPH_JSRE_PROOF=full.
 * Fewer texts a pattern and fewer random cases, never fewer patterns of the
 * inventory or fewer trap templates.
 */
const FULL = process.env.CODEGRAPH_JSRE_PROOF === 'full';
const SIZE = FULL
  ? { whole: 2, lines: 30, cap: 12_000, random: 30, batch: 100, fuzz: 700, trapVariants: 6, strings: 1 }
  : { whole: 1, lines: 4, cap: 1_500, random: 8, batch: 3_000, fuzz: 200, trapVariants: 2, strings: 0.25 };
/** A count of random cases in section 5 at this size (the full size's count, scaled). */
const cases = (full: number) => Math.max(1, Math.round(full * SIZE.strings));
/** The timeout of a test that runs longer than 2 s: well over 20 times its time on a laptop at either size. */
const LONG = 1_200_000;

const hex = (c: number) => c.toString(16).padStart(4, '0');
const unitsWhere = (f: (s: string) => boolean): number[] => {
  const out: number[] = [];
  for (let c = 0; c <= 0xffff; c++) if (f(String.fromCharCode(c))) out.push(c);
  return out;
};
const show = (s: string) => JSON.stringify(s.length > 400 ? s.slice(0, 400) + '…' : s);

(kernel && !PROOF ? describe : describe.skip)('0. a V8 version the proof has not run under', () => {
  it('refuses every pattern of the inventory (the proof did not run; say so)', () => {
    console.log(proofSkippedLine(kernel));
    const kept = inventory().patterns.filter((p: any) => JSON.parse(kernel.debugJsRegexInfo(p.source, p.flags)).tier !== 'none');
    expect(kept.map((p: any) => `${p.file}:${p.line}`)).toEqual([]);
  });
});

describe('1. the facts the translator rests on (computed in this Node)', () => {
  it('\\s is JavaScript\'s white space and line terminators: U+FEFF in, U+0085 out', () => {
    const space = unitsWhere((s) => /\s/.test(s));
    expect(space.map(hex)).toEqual(
      [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff].map(hex)
    );
    // The same with `u`, astral planes included: none above U+FFFF.
    for (let c = 0x10000; c <= 0x10ffff; c += 0x7f) expect(/\s/u.test(String.fromCodePoint(c))).toBe(false);
  });

  it('. stops at exactly four line terminators; \\w and \\b are ASCII without u+i', () => {
    expect(unitsWhere((s) => !/./.test(s)).map(hex)).toEqual([0x0a, 0x0d, 0x2028, 0x2029].map(hex));
    expect(unitsWhere((s) => /\w/.test(s)).length).toBe(63);
    expect(unitsWhere((s) => /\w/i.test(s)).length).toBe(63);
    // With `u` and `i`, \w grows: U+017F and U+212A (refused by the translator).
    expect(unitsWhere((s) => /\w/iu.test(s)).filter((c) => c > 0x7f).map(hex)).toEqual(['017f', '212a']);
  });

  it('i without u: an ASCII letter matches its two ASCII cases and no other unit; no unit from U+0080 matches an ASCII unit', () => {
    for (let c = 0x20; c < 0x7f; c++) {
      const re = new RegExp('[\\u' + hex(c) + ']', 'i');
      const want = /[A-Za-z]/.test(String.fromCharCode(c)) ? [c & ~0x20, c | 0x20].sort((a, b) => a - b) : [c];
      expect(unitsWhere((s) => re.test(s)), String.fromCharCode(c)).toEqual(want);
    }
    // With `u`, case folding: `k` matches U+212A and `s` U+017F.
    expect(/k/iu.test('\u212a') && /s/iu.test('ſ')).toBe(true);
    expect(/k/i.test('\u212a') || /s/i.test('ſ')).toBe(false);
  });

  it('i without u: each white-space and line-terminator unit canonicalizes alone (the translator keeps them in an i set)', () => {
    for (const c of unitsWhere((s) => /\s/.test(s))) {
      const re = new RegExp('[\\u' + hex(c) + ']', 'i');
      expect(unitsWhere((s) => re.test(s)), hex(c)).toEqual([c]);
    }
    // A unit that does not: the closure of a non-ASCII letter is a table, which the translator refuses.
    expect(unitsWhere((s) => /[é]/i.test(s)).map(hex)).toEqual(['00c9', '00e9']);
  });

  it('the specification\'s behaviours the interface encodes (any V8)', () => {
    // Under u, lastIndex inside a pair stands for the pair.
    const re = /./gu;
    re.lastIndex = 1;
    expect(re.exec('\u{1F600}x')?.index).toBe(0);
    // An iteration past the minimum that matches empty is rejected.
    expect(/(?:|a)*/.exec('aa')?.[0]).toBe('aa');
    expect(/(?:|a)?/.exec('a')?.[0]).toBe('a');
    // A quantified group's captures are reset at each iteration.
    expect(/(?:(a)|b)+/.exec('ab')?.[1]).toBe(undefined);
    expect(/(a|(b))+/.exec('ba')?.[2]).toBe(undefined);
    // ^ under m holds after \r, between \r and \n.
    expect('a\r\nb'.match(/^$/gm)?.length).toBe(1);
  });
});

describeProof('2. the inventory of src/resolution', () => {
  it('lists every pattern, and every pattern has an exact tier', () => {
    const inv = inventory();
    expect(inv.patterns.length).toBeGreaterThan(3000);
    // The files that hold no code to be ported are listed apart, each with
    // its reason; every one that exists is found and shown.
    console.log(leftOutLines(inv.leftOut).join('\n'));
    const present = [...NOT_PORTED.keys()].filter((f) => fs.existsSync(path.join(REPO, f)));
    expect(inv.leftOut.map((l: any) => l.file)).toEqual(present);
    for (const l of inv.leftOut) expect(l.reason.length).toBeGreaterThan(20);
    expect(inv.patterns.some((p: any) => NOT_PORTED.has(p.file))).toBe(false);
    const byTier: Record<string, number> = {};
    const noTier: string[] = [];
    for (const p of inv.patterns) {
      expect(p.v8Error, `${p.file}:${p.line}`).toBeUndefined();
      const info = JSON.parse(kernel.debugJsRegexInfo(p.source, p.flags));
      byTier[info.tier] = (byTier[info.tier] ?? 0) + 1;
      if (!['translated', 'fallback', 'hand'].includes(info.tier)) noTier.push(`${p.file}:${p.line} /${p.source}/${p.flags}: ${info.inexact ?? info.error}`);
    }
    expect(noTier).toEqual([]);
    expect(byTier.translated).toBeGreaterThan(byTier.fallback);
  });
});

describeKernel('2b. what depends on the Unicode version follows the running Node', () => {
  // The properties the kernel's tables hold (the layer's, and Final_Sigma's).
  const PROPS = ['L', 'Lu', 'Ll', 'Nd', 'ID_Start', 'ID_Continue', 'Cased', 'Case_Ignorable'];

  itProof(
    'every code point through each \\p{…} and \\P{…} the tables hold gives V8\'s answer (or, for a version not held, no exact tier)',
    () => {
      // Every code point but the surrogates, in texts of 8,192.
      const chunks: string[] = [];
      for (let base = 0; base <= 0x10ffff; base += 0x2000) {
        let t = '';
        for (let c = base; c < Math.min(base + 0x2000, 0x110000); c++) if (c < 0xd800 || c > 0xdfff) t += String.fromCodePoint(c);
        chunks.push(t);
      }
      const bufs = chunks.map(toBuf);
      for (const p of PROPS) {
        for (const source of [`\\p{${p}}`, `\\P{${p}}`]) {
          const info = JSON.parse(kernel.debugJsRegexInfo(source, 'gu'));
          if (!kernel.unicodeHeld) {
            expect(info.tier, `${source} on Unicode ${process.versions.unicode}, not held`).toBe('none');
            continue;
          }
          expect(info.tier, source).toBe('translated');
          // Every match's place, through the kernel's matchAll, against V8's.
          const re = new RegExp(source, 'gu');
          const got = kernel.debugJsRegexMatchStarts(source, 'gu', bufs) as number[][];
          chunks.forEach((t, i) => {
            const want = Array.from(t.matchAll(re), (m) => m.index);
            if (got[i].length !== want.length || got[i].some((x, j) => x !== want[j])) {
              const first = want.find((x, j) => got[i][j] !== x) ?? got[i].find((x, j) => want[j] !== x);
              expect(`${source} first difference near ${first?.toString(16)} in chunk ${i}`).toBe('no difference');
            }
          });
        }
      }
    },
    LONG
  );

  it('a Unicode version the kernel holds no table for is refused, not guessed', () => {
    // Entries that take the version explicitly: the process's version is never changed.
    // Under V8 12.4 (listed), so the Unicode gate is what is tested.
    const info = (s: string, f: string, v: string) => JSON.parse(kernel.debugJsRegexInfoUnder(s, f, v, '12.4.254.21')).tier;
    const str = (op: string, t: string, v: string) => kernel.debugJsStringUnder(op, [toBuf(t)], [], v);
    for (const [s, f] of [['^\\p{Lu}', 'u'], ['^[\\p{L}\\p{Nd}_]*', 'u'], ['\\P{L}', 'gu']]) {
      expect(info(s, f, '99.0'), `/${s}/${f} under 99.0`).toBe('none');
      expect(info(s, f, '16.0'), `/${s}/${f} under 16.0`).toBe('translated');
      expect(info(s, f, '17.0'), `/${s}/${f} under 17.0`).toBe('translated');
    }
    expect(str('lower', '\u03a3', '99.0')).toBe(ser('REFUSED'));
    expect(str('upper', '\u00df', '99.0')).toBe(ser('REFUSED'));
    expect(str('lower', '\ua7ce', '16.0')).toBe(ser('\ua7ce'));
    expect(str('lower', '\ua7ce', '17.0')).toBe(ser('\ua7cf'));
    // ASCII needs no table, and a pattern with no Unicode data in it is untouched.
    expect(str('lower', 'ABC', '99.0')).toBe(ser('abc'));
    expect(info('\\w+', 'gu', '99.0')).toBe('translated');
  });

  it('the loader hands the running Unicode and V8 versions over when it loads the kernel (no test calls a setter)', () => {
    // A child Node that loads the kernel through the built loader alone.
    const loader = path.join(REPO, 'dist', 'extraction', 'kernel', 'loader.js');
    const code = `const { getKernel } = require(${JSON.stringify(loader)}); const k = getKernel(); process.stdout.write(k ? JSON.stringify({ p: JSON.parse(k.debugJsRegexInfo('\\\\p{L}', 'u')).tier, w: JSON.parse(k.debugJsRegexInfo('\\\\w+', 'g')).tier }) : 'null');`;
    const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env: { ...process.env, CODEGRAPH_KERNEL_PATH: kernelPath() } });
    expect(r.status, r.stderr).toBe(0);
    const unicodeHeld = JSON.parse(kernel.debugJsUnicode(process.versions.unicode)).versions.includes(process.versions.unicode);
    const v8Listed = (kernel.debugJsV8Proven() as string[]).some((mm) => process.versions.v8.startsWith(mm + '.'));
    const got = JSON.parse(r.stdout);
    // The V8 version reached the kernel: a plain pattern is exact only under a listed V8.
    expect(got.w).toBe(v8Listed ? 'translated' : 'none');
    // And the Unicode version: \p{L} reads the tables only when that version is held too.
    expect(got.p).toBe(v8Listed && unicodeHeld ? 'translated' : 'none');
  });

  it('the V8 gate: under a V8 version the proof has not run under, no pattern has an exact tier', () => {
    // Entries that take the V8 version explicitly: the process's version is never changed.
    const tier = (s: string, f: string, v8: string) => JSON.parse(kernel.debugJsRegexInfo(s, f, v8)).tier;
    for (const [s, f, listed] of [
      ['\\w+', 'g', 'translated'],
      ['(?<=a)b', '', 'fallback'],
      ['(?<![\\w$.])return\\b', 'g', 'hand'],
    ]) {
      expect(tier(s, f, '12.4.254.21-node.33'), `/${s}/${f} under 12.4`).toBe(listed);
      expect(tier(s, f, '13.6.233.17-node.58'), `/${s}/${f} under 13.6`).toBe(listed);
      for (const v of ['13.5.1', '14.0.1', '12.5.1']) expect(tier(s, f, v), `/${s}/${f} under ${v}`).toBe('none');
    }
    expect(kernel.debugJsV8Proven()).toEqual(['12.4', '13.6']);
  });

  it('the V8 profiles: what differs between 12.4 and 13.6, through entries that take the version', () => {
    const tier = (s: string, f: string, v8: string) => JSON.parse(kernel.debugJsRegexInfo(s, f, v8));
    // Modifiers and a group name used twice: V8 12.4 throws, 13.6 reads them; the kernel says
    // error under 12.4 and has no exact tier under 13.6.
    for (const s of ['(?i:a)', '(?-i:a)', '(?<a>x)|(?<a>y)']) {
      expect(tier(s, '', '12.4.254.21').tier, `${s} under 12.4`).toBe('error');
      expect(tier(s, '', '13.6.233.17').tier, `${s} under 13.6`).toBe('none');
    }
    // A lone astral atom from inside a pair (lastIndex 1): 12.4 does not step back, 13.6 does.
    const starts = (v8: string) => kernel.debugJsRegexRun('\u{1F600}', 'gu', 'auto', [toBuf('\u{1F600}\u{1F600}\u{1F600}')], v8)[0];
    expect(JSON.parse(starts('12.4.254.21'))[0][1][0][0]).toBe(2);
    expect(JSON.parse(starts('13.6.233.17'))[0][1][0][0]).toBe(0);
  });

  it('i with u has no exact tier (regress folds by its own Unicode version)', () => {
    // V8 finds no match on any of these; regress, reading \W under iu with its own tables, did.
    for (const t of ['aK', 'ak', 'aS', 'as', 'a\u017f']) expect(/\p{L}[\W.]/iu.test(t), t).toBe(false);
    for (const [s, f] of [['\\p{L}[\\W.]', 'iu'], ['\\p{L}[c\\u0131\\W.]', 'gimu'], ['k', 'iu']]) {
      expect(JSON.parse(kernel.debugJsRegexInfo(s, f)).tier, `/${s}/${f}`).toBe('none');
    }
  });

  itProof('the layer\'s two \\p patterns are translated with the running version\'s tables', () => {
    for (const [s, f] of [['^\\p{Lu}', 'u'], ['^[\\p{L}\\p{Nd}_]*', 'u']]) {
      expect(JSON.parse(kernel.debugJsRegexInfo(s, f)).tier, `/${s}/${f}`).toBe(kernel.unicodeHeld ? 'translated' : 'none');
    }
  });
});

describeProof('3. the generated proof: every pattern of the inventory against V8', () => {
  let patterns: Array<{ file: string; line: number; source: string; flags: string }>;
  const dirs = [path.join(REPO, '__tests__', 'fixtures'), path.join(REPO, 'src')];
  const fileCache = new Map<string, string[]>();
  const filesFor = (exts: string[] | null) => {
    const k = String(exts);
    if (!fileCache.has(k)) fileCache.set(k, sourceFiles(dirs, exts, 60_000));
    return fileCache.get(k)!;
  };

  beforeAll(() => {
    const seen = new Map<string, any>();
    for (const p of inventory().patterns) {
      const key = `${p.source}\u0000${p.flags}`;
      if (!seen.has(key)) seen.set(key, p);
    }
    patterns = [...seen.values()];
  });

  it(
    'gives V8\'s answer for every pattern, operation and text: real files whole and by line, random texts',
    () => {
      const diffs: string[] = [];
      let runs = 0;
      let texts = 0;
      const twoWays: string[] = [];
      const items = patterns.map((p, k) => {
        const info = JSON.parse(kernel.debugJsRegexInfo(p.source, p.flags));
        const rng = rngOf(1_000_003 + k);
        let files = filesFor(languagesOf(p.file));
        if (!files.length) files = filesFor(null);
        const all = [...realTexts(files, rng, SIZE.whole, SIZE.lines, SIZE.cap), ...randomTexts(kernel, p.source, p.flags, rng, SIZE.random)];
        return { p, source: p.source, flags: p.flags, texts: all, tiers: tiersOf(info) };
      });
      // V8 in both engines (interpreter, compiled code), a pair of children per batch of patterns.
      for (let b = 0; b < items.length; b += SIZE.batch) {
        const chunk = items.slice(b, b + SIZE.batch);
        provePatterns(kernel, chunk, 1).forEach((r: any, i: number) => {
          const { p, texts: all } = chunk[i];
          runs += r.runs;
          texts += all.length;
          if (r.twoWays) twoWays.push(`${p.file}:${p.line} /${p.source}/${p.flags}`);
          for (const d of r.diffs) diffs.push(`${p.file}:${p.line} /${p.source}/${p.flags} [${d.tier}] on ${show(d.text)}\n  kernel ${show(d.kernel)}\n  v8     ${show(d.v8)}`);
        });
      }
      // A (pattern, text) the two engines answer differently is a difference above
      // unless the pattern is refused; the count is reported, not asserted.
      console.log(`V8 (${process.versions.v8}) answers two ways on ${twoWays.length} of the layer's patterns${twoWays.length ? ': ' + twoWays.join('; ') : ''}`);
      expect(diffs.slice(0, 10)).toEqual([]);
      expect(runs).toBeGreaterThan(patterns.length * 10);
      expect(texts).toBeGreaterThan(0);
    },
    LONG
  );

  it(
    'the hand-written matchers give V8\'s and tier 2\'s answers',
    () => {
      for (const [source, flags] of [
        ['(?<![\\w$.])return\\b', 'g'],
        ['(?<![\\w$.])function\\b', 'g'],
      ]) {
        expect(JSON.parse(kernel.debugJsRegexInfo(source, flags)).tier).toBe('hand');
        const rng = rngOf(77);
        const vocab = ['return', 'function', 'returns', 'functional', ' ', '.', '$', '_', 'x', 'é', '\n', '(', '\u{1F600}', '\ud800', 'Return'];
        const texts: string[] = [];
        for (let i = 0; i < 400; i++) {
          let t = '';
          for (let j = rng.below(10); j > 0; j--) t += rng.pick(vocab);
          texts.push(t);
        }
        const r = provePattern(kernel, source, flags, texts, ['hand', 'fallback']);
        expect(r.diffs).toEqual([]);
      }
    },
    LONG
  );
});

describeProof('3b. V8 held to itself', () => {
  it('a pattern V8 answers two ways (interpreter against compiled code) is refused, and the proof sees the two answers', () => {
    for (const [source, flags, text] of [
      ['(?:(?=a)ax)+\\t ', '', 'axax\t '],
      ['(?:(?=a)ax){0,5}\\t ', '', 'axax\t '],
      ['((?=a)ax){0,5}\\t ', 'y', 'axax\t '],
    ]) {
      const info = JSON.parse(kernel.debugJsRegexInfo(source, flags));
      expect(info.tier, `/${source}/${flags}`).toBe('none');
      const r = provePattern(kernel, source, flags, [text], tiersOf(info));
      // The kernel refuses the shape on any V8; whether this V8 answers it two
      // ways is reported, not asserted (a later V8 may have fixed it).
      expect(r.diffs).toEqual([]);
      console.log(`V8 ${process.versions.v8} answers /${source}/${flags} on ${JSON.stringify(text)} ${r.twoWays ? 'two ways' : 'one way'}`);
    }
  });
});

describeProof('3c. V8 reading half a pair', () => {
  it('a forward reference directly before a raw astral character (u): V8 reads it as its trail unit alone, and the kernel refuses it', () => {
    // What this V8 does with the shape is reported, not asserted (V8 12.4 matches
    // a lone trail surrogate with it and not the pair; a later V8 may not).
    // The source holds the astral character raw (a JS string's \u{…} is the character itself).
    const raw = new RegExp('\\1\u{1F600}()', 'u');
    console.log(`V8 ${process.versions.v8}: /\\1\u{1F600}()/u on "a\u{1F600}" ${raw.exec('a\u{1F600}') ? 'matches' : 'does not match'}; on a lone \\ude00 ${raw.exec('\ude00') ? 'matches' : 'does not match'}`);
    for (const [s, f] of [['\\1\u{1F600}()', 'u'], ['()\\2\u{1F600}()', 'u'], ['(?:\\1\u{1F600})()', 'gu']]) {
      expect(JSON.parse(kernel.debugJsRegexInfo(s, f)).tier, `/${s}/${f}`).toBe('none');
    }
    // Written any other way, read right: the kernel keeps its tier.
    for (const [s, f] of [['\\1a\u{1F600}()', 'u'], ['\\1\\u{1F600}()', 'u'], ['()\\1\u{1F600}', 'u'], ['\\1\u{1F600}()', '']]) {
      expect(JSON.parse(kernel.debugJsRegexInfo(s, f)).tier, `/${s}/${f}`).toBe('fallback');
    }
  });
});

describeProof('4. the differential fuzz of the translator', () => {
  it(
    'random patterns from the grammar give V8\'s answers (or V8\'s SyntaxError) in every tier',
    () => {
      const rng = rngOf(20261208);
      const diffs: string[] = [];
      const kinds: Record<string, number> = {};
      let twoWays = 0;
      for (let b = 0; b < SIZE.fuzz; b += 100) {
        const pats = [];
        for (let i = 0; i < Math.min(100, SIZE.fuzz - b); i++) pats.push({ ...fuzzPattern(rng), rng });
        for (const p of fuzzBatch(kernel, pats, 12)) {
          const r = fuzzCompare(kernel, p);
          kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
          if (r.twoWays) twoWays++;
          for (const d of r.diffs) diffs.push(`/${p.source}/${p.flags} (${r.info.tier}) [${d.tier}] on ${show(d.text)}\n  kernel ${show(d.kernel)}\n  v8     ${show(d.v8)}`);
        }
      }
      console.log(`fuzz: V8 ${process.versions.v8} answers two ways on ${twoWays} patterns, every one refused (a kept tier would be a difference above)`);
      expect(diffs.slice(0, 10)).toEqual([]);
      // The grammar reaches every tier and V8's SyntaxError.
      expect(kinds.translated).toBeGreaterThan(SIZE.fuzz / 7);
      expect(kinds.fallback).toBeGreaterThan(SIZE.fuzz / 14);
      expect(kinds.syntax).toBeGreaterThan(SIZE.fuzz / 70);
    },
    LONG
  );
});

describeProof('4b. the traps, every template with every kind of atom', () => {
  it(
    'captures in quantified groups, empty iterations, line anchors, word boundaries, negated sets, astral atoms',
    () => {
      const rng = rngOf(424242);
      const atoms = ['a', 'b', 'ab', '.', '\\w', '\\s', '[ab]', 'a?', '\u00e9', '\u{1F600}', 'k', 'S'];
      const diffs: string[] = [];
      let n = 0;
      const pats = [];
      for (const trap of TRAPS as string[]) {
        for (let v = 0; v < SIZE.trapVariants; v++) {
          const source = trap.replace(/[ABC]/g, () => rng.pick(atoms));
          for (const flags of ['', 'g', 'gm', 'gu', 'gi', 'giu', 'y']) pats.push({ source, flags, rng });
        }
      }
      let twoWays = 0;
      for (let b = 0; b < pats.length; b += 150) {
        for (const p of fuzzBatch(kernel, pats.slice(b, b + 150), 14)) {
          const r = fuzzCompare(kernel, p);
          n++;
          if (r.twoWays) twoWays++;
          for (const d of r.diffs) diffs.push(`/${p.source}/${p.flags} (${r.info.tier}) [${d.tier}] on ${show(d.text)}\n  kernel ${show(d.kernel)}\n  v8     ${show(d.v8)}`);
        }
      }
      // Patterns answered two ways are all refused (a kept tier would be a difference above); the count is reported.
      console.log(`traps: V8 ${process.versions.v8} answers two ways on ${twoWays} patterns, every one refused`);
      expect(diffs.slice(0, 10)).toEqual([]);
      expect(n).toBe((TRAPS as string[]).length * SIZE.trapVariants * 7);
    },
    LONG
  );
});

describeKernel('5. JavaScript\'s string operations', () => {
  const k = (op: string, args: string[], nums: number[] = []): string => kernel.debugJsString(op, args.map(toBuf), nums);
  /** A case mapping as the kernel must answer it: V8's when it holds this Node's Unicode version, REFUSED for a text outside ASCII when it does not. */
  const caseWant = (s: string, f: (s: string) => string) => (kernel.unicodeHeld || /^[\x00-\x7f]*$/.test(s) ? f(s) : 'REFUSED');
  const POS = [-Infinity, -3, -1, -0.5, 0, 0.7, 1, 2, 3, 5, 8, 100, Infinity, NaN];
  const rng = rngOf(5);
  const VOCAB = ['a', 'b', 'A', 'ab', ' ', '\t', '\u3000', '\ufeff', '\u0085', '\n', 'é', 'Σ', 'σ', 'ς', 'ß', 'İ', 'ı', '\u212a', '\u{1F600}', '\ud800', '\udc00', '\u{10400}', "'", '\u0301', '\u00ad', 'ʰ', '\u0345', 'ᴬ', '\u{1d7ca}', 'Σ\u0345', '.', 'x1', '0', '9', '-', '+', 'e', 'E', '0x', '1.5', '\u0000', '\u001f', '"', '\\', '｡', '\uffff'];
  const randomString = (max = 8) => {
    let s = '';
    for (let i = rng.below(max + 1); i > 0; i--) s += rng.pick(VOCAB);
    return s;
  };

  it('toLowerCase and toUpperCase of every code point alone, and of every lone surrogate', () => {
    // In blocks of 4,096 code points; a lone surrogate is a code point of
    // its own here (each is mapped alone, so two never join).
    const ops = [
      ['lowerEach', (s: string) => s.toLowerCase()],
      ['upperEach', (s: string) => s.toUpperCase()],
    ] as const;
    for (let base = 0; base <= 0x10ffff; base += 0x1000) {
      const cps: number[] = [];
      let all = '';
      for (let c = base; c < base + 0x1000; c++) {
        if (c >= 0xd800 && c <= 0xdfff) continue;
        cps.push(c);
        all += String.fromCodePoint(c);
      }
      for (const [op, f] of ops) {
        const got = k(op, [all]);
        const want = ser(cps.map((c) => caseWant(String.fromCodePoint(c), f)));
        if (got !== want) {
          const g = JSON.parse(got);
          const w = JSON.parse(want);
          expect(cps.filter((c, i) => g[i] !== w[i]).slice(0, 10).map((c) => c.toString(16)), op).toEqual([]);
        }
        expect(got === want, op).toBe(true);
      }
    }
    // Each lone surrogate alone (side by side they would join into a pair).
    for (let c = 0xd800; c <= 0xdfff; c++) {
      const s = String.fromCharCode(c);
      for (const [op, f] of ops) expect(k(op, [s]), c.toString(16)).toBe(ser([caseWant(s, f)]));
    }
  });

  /** The kernel's answer for strings already in its form (one buffer each, made once). */
  const kb = (op: string, bufs: Buffer[], nums: number[] = []): string => kernel.debugJsString(op, bufs, nums);
  /** The first differences of a sweep, named: one `expect` for the sweep, not one a case. */
  const firsts = () => {
    const out: string[] = [];
    return { out, add: (m: string) => void (out.length < 5 && out.push(m)) };
  };

  it('toLowerCase and toUpperCase in context: final sigma, case-ignorable runs, lone surrogates', () => {
    const bad = firsts();
    for (let i = 0; i < cases(20_000); i++) {
      const s = randomString(10);
      const b = [toBuf(s)];
      if (kb('lower', b) !== ser(caseWant(s, (x) => x.toLowerCase()))) bad.add(`lower ${show(s)}: ${kb('lower', b)}`);
      if (kb('upper', b) !== ser(caseWant(s, (x) => x.toUpperCase()))) bad.add(`upper ${show(s)}: ${kb('upper', b)}`);
    }
    expect(bad.out).toEqual([]);
  });

  it('sort() and < by code unit (not by code point)', () => {
    const bad = firsts();
    for (let i = 0; i < cases(2000); i++) {
      const a = Array.from({ length: rng.below(8) }, () => randomString(4));
      const idx = a.map((_, j) => j).sort((x, y) => (a[x] < a[y] ? -1 : a[x] > a[y] ? 1 : 0));
      // Stable: equal strings keep their order, so the indexes are the reference's.
      const got = k('sort', a);
      if (got !== ser(idx)) bad.add(`sort ${show(JSON.stringify(a))}: ${got}, V8 ${ser(idx)}`);
    }
    expect(bad.out).toEqual([]);
  });

  it('indexOf, lastIndexOf, includes, startsWith, endsWith at every kind of position', () => {
    const bad = firsts();
    for (let i = 0; i < cases(4000); i++) {
      const s = randomString(8);
      const t = rng.next() < 0.5 ? s.slice(rng.below(s.length + 1), rng.below(s.length + 1) + 2) : randomString(2);
      const b = [toBuf(s), toBuf(t)];
      for (const p of POS) {
        for (const [op, want] of [
          ['indexOf', s.indexOf(t, p)],
          ['lastIndexOf', s.lastIndexOf(t, p)],
          ['includes', s.includes(t, p)],
          ['startsWith', s.startsWith(t, p)],
          ['endsWith', s.endsWith(t, p)],
        ] as const) {
          const got = kb(op, b, [p]);
          if (got !== ser(want)) bad.add(`${op}(${show(t)}, ${p}) of ${show(s)}: kernel ${got}, V8 ${ser(want)}`);
        }
      }
    }
    expect(bad.out).toEqual([]);
  });

  it('slice, substring, substr with negative, swapped, NaN and infinite arguments; charCodeAt, codePointAt', () => {
    // Every pair of the fourteen argument classes of POS, on each random string.
    const bad = firsts();
    for (let i = 0; i < cases(3000); i++) {
      const s = randomString(8);
      const b = [toBuf(s)];
      for (const a of POS) {
        for (const c of POS) {
          for (const [op, want] of [
            ['slice', s.slice(a, c)],
            ['substring', s.substring(a, c)],
            ['substr', s.substr(a, c)],
          ] as const) {
            const got = JSON.parse(kb(op, b, [a, c])) as [number, number];
            if (s.slice(got[0], got[1]) !== want) bad.add(`${op}(${a}, ${c}) of ${show(s)}: kernel [${got}], V8 ${show(want)}`);
          }
        }
        const cc = s.charCodeAt(a);
        if (kb('charCodeAt', b, [a]) !== ser(Number.isNaN(cc) ? null : cc)) bad.add(`charCodeAt(${a}) of ${show(s)}`);
        if (kb('codePointAt', b, [a]) !== ser(s.codePointAt(a) ?? null)) bad.add(`codePointAt(${a}) of ${show(s)}`);
      }
    }
    expect(bad.out).toEqual([]);
  });

  it('split by a string, with limits', () => {
    const bad = firsts();
    for (let i = 0; i < cases(4000); i++) {
      const s = randomString(10);
      const sep = rng.next() < 0.2 ? '' : randomString(2);
      const b = [toBuf(s), toBuf(sep)];
      for (const lim of [undefined, 0, 1, 2, 3, 4294967295]) {
        const ranges = JSON.parse(lim === undefined ? kb('split', b) : kb('split', b, [lim])) as Array<[number, number]>;
        const got = ranges.map(([x, y]) => s.slice(x, y));
        const want = s.split(sep, lim);
        if (got.length !== want.length || got.some((g, j) => g !== want[j])) bad.add(`${show(s)} by ${show(sep)} limit ${lim}: kernel ${show(JSON.stringify(got))}`);
      }
    }
    expect(bad.out).toEqual([]);
  });

  it('trim, trimStart, trimEnd, padStart', () => {
    const bad = firsts();
    for (let i = 0; i < cases(5000); i++) {
      const s = randomString(8);
      const b = [toBuf(s)];
      const [x, y] = JSON.parse(kb('trim', b));
      if (s.slice(x, y) !== s.trim()) bad.add(`trim ${show(s)}`);
      if (s.slice(JSON.parse(kb('trimStart', b))) !== s.trimStart()) bad.add(`trimStart ${show(s)}`);
      if (s.slice(0, JSON.parse(kb('trimEnd', b))) !== s.trimEnd()) bad.add(`trimEnd ${show(s)}`);
      const fill = randomString(2);
      const pb = [b[0], toBuf(fill)];
      for (const n of [-1, 0, 3, 7, 12.9, NaN]) {
        if (kb('padStart', pb, [n]) !== ser(s.padStart(n, fill))) bad.add(`padStart(${n}, ${show(fill)}) of ${show(s)}`);
      }
    }
    expect(bad.out).toEqual([]);
  });

  it('String(number), parseInt and Number for the integers and decimals the layer formats and parses', () => {
    const nums: number[] = [0, -0, 1, -1, 0.1, 0.5, 1e21, 1e-7, 123456789, 2 ** 53, 2 ** 53 + 2, -(2 ** 31), 1 / 3, 5e-324, 1.7976931348623157e308, NaN, Infinity, -Infinity];
    for (let i = 0; i < cases(20_000); i++) {
      const r = rng.next();
      if (r < 0.3) nums.push(Math.floor(rng.next() * 2 ** 40) - 2 ** 39);
      else if (r < 0.5) nums.push(Math.floor(rng.next() * 100_000) / 100);
      else if (r < 0.7) nums.push(Math.floor(rng.next() * 1e6) / 1e3);
      else if (r < 0.85) nums.push((rng.next() - 0.5) * 10 ** (rng.below(60) - 30));
      else {
        const b = new DataView(new ArrayBuffer(8));
        b.setUint32(0, Math.floor(rng.next() * 2 ** 32));
        b.setUint32(4, Math.floor(rng.next() * 2 ** 32));
        nums.push(b.getFloat64(0));
      }
    }
    expect(k('numberToString', [], nums)).toBe(ser(nums.map((x) => String(x))));
    const PI = ['0', '7', '42', '-42', '+5', '  12', '\u00a012', '\ufeff9', '0x1F', '0X1f', '-0x10', '010', '12px', '1e3', '1.9', '', ' ', 'abc', '9007199254740993', '123456789012345678901234567890', 'z', 'Z1', '0b11', '\u0085 1'];
    for (let i = 0; i < cases(5000); i++) {
      PI.push(
        (rng.next() < 0.2 ? rng.pick([' ', '\t', '\n', '\u3000', '\u0085']) : '') +
          (rng.next() < 0.2 ? rng.pick(['-', '+']) : '') +
          (rng.next() < 0.1 ? '0x' : '') +
          String(Math.floor(rng.next() * 10 ** rng.below(16))) +
          (rng.next() < 0.3 ? rng.pick(['.5', 'e2', 'px', ' ', 'g', '_1']) : '')
      );
    }
    const bad = firsts();
    for (const s of PI) {
      const b = [toBuf(s)];
      for (const radix of [undefined, 0, 2, 8, 10, 16, 36, 37, 1]) {
        const want = String(parseInt(s, radix));
        const got = kb('parseInt', b, radix === undefined ? [] : [radix]);
        // Refused only in a radix that is neither 10 nor a power of two, past 2^53.
        if (got === ser('REFUSED')) {
          if ([undefined, 0, 2, 8, 10, 16].includes(radix)) bad.add(`parseInt(${show(s)}, ${radix}) refused`);
          if (!(Math.abs(parseInt(s, radix)) >= 2 ** 53)) bad.add(`parseInt(${show(s)}, ${radix}) refused below 2^53`);
          continue;
        }
        if (got !== ser(want)) bad.add(`parseInt(${show(s)}, ${radix}): kernel ${got}, V8 ${ser(want)}`);
      }
      if (kb('number', b) !== ser(String(Number(s)))) bad.add(`Number(${show(s)}): kernel ${kb('number', b)}`);
    }
    expect(bad.out).toEqual([]);
    for (const s of ['Infinity', '-Infinity', '+Infinity', 'infinity', 'inf', 'nan', 'NaN', '.5', '5.', '.', 'e5', '1e', '1e+', '0o17', '0b2', '0x', '1_000', ' 1 2 ']) {
      expect(k('number', [s]), `Number(${show(s)})`).toBe(ser(String(Number(s))));
    }
  });

  it('JSON.stringify of a string, lone surrogates and control characters included', () => {
    const bad = firsts();
    for (let i = 0; i < cases(10_000); i++) {
      const s = randomString(10) + String.fromCharCode(rng.below(0x30));
      if (k('json', [s]) !== ser(JSON.stringify(s))) bad.add(`json ${show(s)}: ${k('json', [s])}`);
    }
    expect(bad.out).toEqual([]);
  });

  it('JsMap and JsSet iterate in insertion order, as Map and Set do', () => {
    const bad = firsts();
    for (let i = 0; i < cases(3000); i++) {
      const keys: string[] = [];
      const ops: number[] = [];
      for (let j = rng.below(40); j > 0; j--) {
        keys.push(rng.pick(['a', 'b', 'c', 'd', 'é', '\u{1F600}', '', 'ab']));
        ops.push(rng.next() < 0.3 ? 1 : 0);
      }
      const m = new Map<string, number>();
      const st = new Set<string>();
      keys.forEach((key, j) => {
        if (ops[j] === 1) {
          m.delete(key);
          st.delete(key);
        } else {
          m.set(key, j);
          st.add(key);
        }
      });
      if (k('map', keys, ops) !== ser([[...m.entries()], [...st]])) bad.add(`map ${show(JSON.stringify(keys))} ${ops}`);
    }
    expect(bad.out).toEqual([]);
  });
});
