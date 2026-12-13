/**
 * JavaScript's `i` flag without `u` in the native kernel, for non-ASCII
 * characters (docs/design/kernel-js-semantics.md), proven against V8:
 *   1. the Canonicalize table, for every code unit, against this Node's;
 *   2. for every code unit x, `/x/i` matches exactly the units with x's
 *      Canonicalize (V8's answer, and the kernel's, on every class and on
 *      random units);
 *   3. the closure of sets under `i` (ranges, negated sets, the classes that
 *      cross case pairs) over every code unit, against V8's matchAll;
 *   4. back references under `i` (tier 2 on the text with the culprits
 *      replaced), against V8, for the running Unicode version's culprits (and
 *      the texts hold every unit, so every culprit and every substitute);
 *   5. the gate: the shapes it refuses and the shapes it accepts.
 * Run under Node 22 (Unicode 16.0) and, in Docker, under Node 24 (Unicode 17.0).
 */
import { describe, it, expect } from 'vitest';
import {
  loadKernel,
  proofRuns,
  provePattern,
  randomTexts,
  rngOf,
  toBuf,
  tiersOf,
  // @ts-expect-error: a JavaScript module without declarations.
} from '../scripts/jsre-proof.mjs';

const kernel = loadKernel();
const describeKernel = kernel ? describe : describe.skip;
const PROOF = proofRuns(kernel);
const describeProof = PROOF ? describe : describe.skip;
const LONG = 1_200_000;

const hex4 = (c: number) => c.toString(16).toUpperCase().padStart(4, '0');

/** Canonicalize (ECMA-262, `i` without `u`), computed in this Node: the reference. */
export const canonOf = (u: number): number => {
  const ch = String.fromCharCode(u);
  const up = ch.toUpperCase();
  if (up.length !== 1) return u;
  const cu = up.charCodeAt(0);
  if (u >= 0x80 && cu < 0x80) return u;
  return cu;
};

/** Every code unit, in chunks of 4,096 (a text of each chunk). */
const UNIT_CHUNKS: string[] = (() => {
  const out: string[] = [];
  for (let base = 0; base <= 0xffff; base += 0x1000) {
    let s = '';
    for (let c = base; c < base + 0x1000; c++) s += String.fromCharCode(c);
    out.push(s);
  }
  return out;
})();

describeKernel('1. the Canonicalize table', () => {
  it('equals this Node\'s Canonicalize for every code unit (when the table is held for this Unicode version)', () => {
    const table: number[] = kernel.debugJsCanonicalize(process.versions.unicode);
    if (table.length === 0) {
      // No table for this Unicode version: the kernel refuses the non-ASCII `i` sets (checked elsewhere).
      expect(process.versions.unicode).not.toBe('16.0');
      return;
    }
    expect(table.length).toBe(0x10000);
    const bad: string[] = [];
    for (let u = 0; u <= 0xffff; u++) if (table[u] !== canonOf(u)) bad.push(`${hex4(u)}: kernel ${table[u]?.toString(16)}, Node ${canonOf(u).toString(16)}`);
    expect(bad.slice(0, 10)).toEqual([]);
  });
});

describeProof('2. for every code unit x, /x/i matches the units with x\'s Canonicalize', () => {
  it(
    'the kernel and V8 agree on every class and on random units, for each of the 65,536 units',
    () => {
      const rng = rngOf(20261212);
      const classes = new Map<number, number[]>();
      for (let u = 0; u <= 0xffff; u++) {
        const c = canonOf(u);
        if (!classes.has(c)) classes.set(c, []);
        classes.get(c)!.push(u);
      }
      // The Unicode case-fold variants: the units whose simple case fold (this Node's
      // lower(upper(c)) where it is one unit) is x's, plus the special folds named by the
      // task (U+017F, U+212A, U+1E9E, U+0130, U+0131, the Greek sigma forms), offered to every x.
      const fold = (c: number): number => {
        const up = String.fromCharCode(c).toUpperCase();
        if (up.length !== 1) return c;
        const low = up.toLowerCase();
        return low.length === 1 ? low.charCodeAt(0) : c;
      };
      const foldClasses = new Map<number, number[]>();
      for (let u = 0; u <= 0xffff; u++) {
        const f = fold(u);
        if (!foldClasses.has(f)) foldClasses.set(f, []);
        foldClasses.get(f)!.push(u);
      }
      const SPECIAL_FOLDS = [0x017f, 0x212a, 0x1e9e, 0x0130, 0x0131, 0x03a3, 0x03c2, 0x03c3];
      const bad: string[] = [];
      let tested = 0;
      for (let x = 0; x <= 0xffff; x++) {
        const ch = String.fromCharCode(x);
        const cands = new Set<number>(classes.get(canonOf(x)) ?? []);
        for (const u of foldClasses.get(fold(x)) ?? []) cands.add(u);
        for (const u of SPECIAL_FOLDS) cands.add(u);
        for (const v of [ch.toUpperCase(), ch.toLowerCase(), ch.toUpperCase().toLowerCase(), ch.toLowerCase().toUpperCase()]) {
          if (v.length === 1) cands.add(v.charCodeAt(0));
        }
        for (let k = 0; k < 64; k++) cands.add(rng.below(0x10000));
        const list = [...cands];
        const src = `\\u${hex4(x)}`;
        const re = new RegExp(src, 'i');
        const got = kernel.debugJsRegexMatchStarts(src, 'gi', list.map((y: number) => toBuf(String.fromCharCode(y)))) as number[][];
        list.forEach((y, i) => {
          tested++;
          const want = re.test(String.fromCharCode(y));
          const canon = canonOf(y) === canonOf(x);
          if (want !== canon) bad.push(`V8 /${src}/i on ${hex4(y)}: ${want}, Canonicalize says ${canon}`);
          if ((got[i].length > 0) !== want) bad.push(`kernel /${src}/gi on ${hex4(y)}: ${got[i].length > 0}, V8 ${want}`);
        });
      }
      expect(tested).toBeGreaterThan(65536 * 10);
      expect(bad.slice(0, 10)).toEqual([]);
    },
    LONG
  );
});

/** Sets and literals under `i` whose closure is not ASCII: positive, negated, ranges crossing case pairs. */
const SET_PATTERNS = [
  'é',
  '[é]',
  '[^é]',
  '[À-ÿ]',
  '[^À-ÿ]',
  '\\u017F',
  '[\\u0131]',
  '[\\u03A3\\u03C2]',
  'ß',
  '[\\u1E9E]',
  '[\\u212A]',
  '[\\u0100-\\u017F]',
  '[^\\u0100-\\u017F]',
  '[\\u00E0-\\u00FF\\u0100]',
  '\\u0130',
  '[\\s\\S]',
  '\\W',
  '\\S',
  '[^\\x00-\\x7F]',
  '[a-z\\u00E9]',
  '[^a-z\\u00E9]',
  '[\\u0391-\\u03A9]',
  '[\\u0410-\\u044F]',
];

describeProof('3. the closure of a set under i, over every code unit', () => {
  it(
    'matchAll gives V8\'s starts for each set, over every unit',
    () => {
      const bad: string[] = [];
      for (const src of SET_PATTERNS) {
        const re = new RegExp(src, 'gi');
        const want: number[][] = UNIT_CHUNKS.map((t) => Array.from(t.matchAll(re), (m) => m.index as number));
        const got = kernel.debugJsRegexMatchStarts(src, 'gi', UNIT_CHUNKS.map(toBuf)) as number[][];
        want.forEach((w, i) => {
          const g = got[i];
          if (g.length !== w.length || g.some((x, j) => x !== w[j])) bad.push(`/${src}/gi chunk ${i}: kernel ${g.length} matches, V8 ${w.length}`);
        });
      }
      expect(bad.slice(0, 10)).toEqual([]);
    },
    LONG
  );
});

/** The culprits of the running Unicode version (the table the kernel reads for it). */
const culpritsHere = (): number[] => kernel.debugJsCulprits(process.versions.unicode) as number[];

describeProof('4. back references under i: the culprits replaced, against V8', () => {
  it(
    'every culprit, its partners and the block, as the back reference\'s group, against V8 on every unit',
    () => {
      const cul = culpritsHere();
      expect(cul.length, 'the running Unicode version holds culprits').toBeGreaterThan(0);
      // The groups: each culprit, each unit of its class, and the letters of a class (I i S s).
      const groups = new Set<number>(cul);
      // The letters regress folds onto a culprit (its case variants, one unit each).
      const single = (x: string) => (x.length === 1 ? x.charCodeAt(0) : -1);
      for (const d of cul) {
        const ch = String.fromCharCode(d);
        for (const v of [ch.toUpperCase(), ch.toLowerCase(), ch.toUpperCase().toLowerCase(), ch.toLowerCase().toUpperCase()]) {
          const u = single(v);
          if (u >= 0) groups.add(u);
        }
      }
      for (const u of [...groups]) {
        for (let v = 0; v <= 0xffff; v++) if (canonOf(v) === canonOf(u)) groups.add(v);
      }
      const sources: string[] = [];
      // A culprit as a literal is refused (the gate); every other unit of the groups is a literal read exactly.
      for (const u of groups) {
        if (cul.includes(u)) {
          expect(JSON.parse(kernel.debugJsRegexInfo(`(\\u${hex4(u)})\\1`, 'gi')).tier, `culprit ${hex4(u)} as a literal`).toBe('none');
        } else {
          sources.push(`(\\u${hex4(u)})\\1`);
        }
      }
      for (const g of ['(\\w)\\1', '([\\s\\S])\\1', '(.)\\1', '(?<n>.)\\k<n>', '(\\w+)\\s*=\\s*\\1']) sources.push(g);
      const rng = rngOf(91);
      const diffs: string[] = [];
      let tested = 0;
      for (const src of sources) {
        const info = JSON.parse(kernel.debugJsRegexInfo(src, 'gi'));
        expect(info.tier, `/${src}/gi`).toBe('fallback');
        const texts = [...UNIT_CHUNKS, ...randomTexts(kernel, src, 'gi', rng, 30)];
        const r = provePattern(kernel, src, 'gi', texts, tiersOf(info));
        tested += texts.length;
        for (const d of r.diffs) diffs.push(`/${src}/gi [${d.tier}] on ${JSON.stringify(String(d.text).slice(0, 80))}\n  kernel ${String(d.kernel).slice(0, 200)}\n  v8     ${String(d.v8).slice(0, 200)}`);
      }
      expect(tested).toBeGreaterThan(sources.length * 16);
      expect(diffs.slice(0, 5)).toEqual([]);
    },
    LONG
  );
});

describeKernel('5. the gate: what it refuses, what it accepts', () => {
  it('a back reference under i whose set holds a culprit (not every unit), part of the block, or the block without every culprit: no exact tier', () => {
    const tier = (s: string) => JSON.parse(kernel.debugJsRegexInfo(s, 'gi')).tier;
    for (const s of [
      '(a)\\1\\u0131',
      '(a)\\1\\W',
      '(a)\\1\\S',
      '(a)\\1[\\u0131]',
      '(a)\\1[^\\u0131]',
      '(a)\\1[\\u0100-\\u017F]',
      '(\\u017F)\\1',
      '(a)\\1[\\uE000]',
      '(a)\\1[\\uE000-\\uF8FF]',
      '(a)\\1[^\\uE000-\\uF8FF]',
      '(a)\\1[\\uE000-\\uF8FF\\u0131]',
    ]) {
      expect(tier(s), `/${s}/gi`).toBe('none');
    }
  });

  it('the sets it accepts: no culprit and no block, every unit, or the negation of a set with none of them', () => {
    const tier = (s: string) => JSON.parse(kernel.debugJsRegexInfo(s, 'gi')).tier;
    for (const s of ['(a)\\1[^a]', '(a)\\1\\w', '(a)\\1\\s', '([\\s\\S])\\1', '(a)\\1[\\x00-\\uFFFF]', '(a)\\1[^\\uFFFF]']) {
      expect(tier(s), `/${s}/gi`).toBe('fallback');
    }
  });
});
