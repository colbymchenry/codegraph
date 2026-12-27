/**
 * name-matcher.ts's Go source functions (`blankGoCode` and `goClosing`) in the native kernel
 * (codegraph-kernel/src/resolve/go_scopes.rs), function for function, through
 * `debugResolveLookup('goBlank' | 'goClosing' | 'time:…', …)` (docs/design/kernel-resolution.md).
 *
 * - `blankGoCode`: every written Go text and its CRLF form, 3,000 random texts of one to forty
 *   tokens, and every text of one to five tokens of an eight-token vocabulary (37,448 texts), each
 *   held to the reference's answer. The blanked text keeps its length and its line feeds.
 * - `goClosing`: every written text, its CRLF form and 1,000 random texts, at every offset from 0
 *   to the length plus 2, each held to the reference's answer.
 * - Time: a text of about 1.2 MB with comments and strings, and one of 1.2 MB on one line, are
 *   blanked in under two seconds. The reference is not run on either of them.
 *
 * The reference is the TypeScript source transpiled as the build compiles it
 * (scripts/resolve-go-scopes-lib.mjs). Skipped when no kernel is built (CODEGRAPH_KERNEL_EXPECT=1
 * makes that a failure elsewhere).
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import { getKernel } from '../src/extraction/kernel/loader';
import {
  ENUM_VOCAB, GO_SHAPES, GO_SIG_VOCAB, WRITTEN, crlf, enumerate, enumerateSpaced, frameLocal, frameNames, frameOffsets, frameTexts, kernelBlank,
  kernelBlockAt, kernelClosing, kernelContinuesAfterDot, kernelHeaderBlocks, kernelLocalDecl, kernelParamNames,
  kernelRedeclared, kernelScopes, kernelScopesOf, kernelSignature, kernelStatementEnd, kernelTime, localQueries, randomText,
  refBlockAt, refContinuesAfterDot, refHeaderBlocks, refLocalDecl, refParamNames, refRedeclared, refScopesJson, refScopesOf,
  refSignature, refStatementEnd, referenceFromSource, rng, VOCAB, frameQualifier, kernelQualifier, refQualifier,
  lineStartsOf, placeOf,
  // @ts-expect-error: an ES module script without types.
} from '../scripts/resolve-go-scopes-lib.mjs';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || !!process.env.CODEGRAPH_KERNEL_PATH;

// CODEGRAPH_GO_SCOPE_REFERENCE names another copy of the source, with one piece of the reference
// broken on purpose, to check that this file notices the break.
const REFERENCE_SOURCE = process.env.CODEGRAPH_GO_SCOPE_REFERENCE ?? path.join(REPO, 'src', 'resolution', 'name-matcher.ts');
const R = referenceFromSource(fs.readFileSync(REFERENCE_SOURCE, 'utf8'), ts);

const BATCH = 200;

function batches<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** `count` random Go texts of one to forty tokens, from one seed. */
function randomTexts(seed: number, count: number): string[] {
  const rand = rng(seed);
  return Array.from({ length: count }, () => randomText(rand, 1 + Math.floor(rand() * 40)));
}

const RANDOM_TEXTS = randomTexts(20261211, 3000);

/** A well-formed piece with a line comment, a block comment, a raw string and runes, repeated for the time test. */
const TIMED_UNIT = 'x := "s" // a comment\n/* block\ncomment */ y := `raw\ntext` + \'c\'\n';

describe.skipIf(!kernelBuilt)('Go source blanking and bracket matching in the native kernel', () => {
  const kernel = () => getKernel()!;

  it('blankGoCode gives the reference answer on every written text, as written and with CRLF line ends', () => {
    const texts = WRITTEN.flatMap((t: string) => [t, crlf(t)]);
    let compared = 0;
    for (const batch of batches(texts, BATCH)) {
      const port: string[] = kernelBlank(kernel(), batch);
      expect(port.length).toBe(batch.length);
      batch.forEach((t: string, i: number) => {
        expect(port[i], JSON.stringify(t)).toBe(R.blankGoCode(t));
        compared++;
      });
    }
    console.info(`blankGoCode: ${compared} written texts compared (${WRITTEN.length} texts and their CRLF forms)`);
    expect(compared).toBe(2 * WRITTEN.length);
  });

  it('blankGoCode gives the reference answer on 3,000 random texts of one to forty tokens', () => {
    let compared = 0;
    for (const batch of batches(RANDOM_TEXTS, BATCH)) {
      const port: string[] = kernelBlank(kernel(), batch);
      expect(port.length).toBe(batch.length);
      batch.forEach((t: string, i: number) => {
        expect(port[i], JSON.stringify(t)).toBe(R.blankGoCode(t));
        compared++;
      });
    }
    console.info(`blankGoCode: ${compared} random texts compared`);
    expect(compared).toBe(3000);
  });

  it('blankGoCode gives the reference answer on every text of one to five tokens of the eight-token vocabulary', () => {
    const texts = [1, 2, 3, 4, 5].flatMap((k) => enumerate(ENUM_VOCAB, k) as string[]);
    expect(texts.length).toBe(37448);
    let compared = 0;
    const bad: Array<[string, string, string]> = [];
    for (const batch of batches(texts, BATCH)) {
      const port: string[] = kernelBlank(kernel(), batch);
      expect(port.length).toBe(batch.length);
      batch.forEach((t: string, i: number) => {
        const ref = R.blankGoCode(t);
        if (port[i] !== ref && bad.length < 5) bad.push([JSON.stringify(t), port[i], ref]);
        compared++;
      });
    }
    expect(bad).toEqual([]);
    console.info(`blankGoCode: ${compared} enumerated texts compared`);
    expect(compared).toBe(37448);
  });

  it('the blanked text has the length of the text and its line feeds where the text has them, on the random texts', () => {
    const bad: string[] = [];
    let checked = 0;
    for (const batch of batches(RANDOM_TEXTS, BATCH)) {
      const port: string[] = kernelBlank(kernel(), batch);
      batch.forEach((t: string, i: number) => {
        const out = port[i];
        checked++;
        if (out.length !== t.length) {
          if (bad.length < 5) bad.push(`${JSON.stringify(t)}: length ${out.length}`);
          return;
        }
        for (let k = 0; k < t.length; k++) {
          if ((out[k] === '\n') !== (t[k] === '\n')) {
            if (bad.length < 5) bad.push(`${JSON.stringify(t)}: line feed at ${k}`);
            return;
          }
        }
      });
    }
    expect(bad).toEqual([]);
    expect(checked).toBe(3000);
  });

  it('goClosing gives the reference answer at every offset of the written texts, their CRLF forms and 1,000 random texts', () => {
    const texts = [...WRITTEN.flatMap((t: string) => [t, crlf(t)]), ...randomTexts(20261212, 1000)];
    let compared = 0;
    const bad: Array<[string, number, number, number]> = [];
    for (const text of texts) {
      const offsets = Array.from({ length: text.length + 3 }, (_, i) => i);
      const port: number[] = kernelClosing(kernel(), text, offsets);
      expect(port.length).toBe(offsets.length);
      offsets.forEach((o, i) => {
        const ref = R.goClosing(text, o);
        if (port[i] !== ref && bad.length < 5) bad.push([JSON.stringify(text), o, port[i], ref]);
        compared++;
      });
    }
    expect(bad).toEqual([]);
    console.info(`goClosing: ${compared} (text, offset) pairs compared`);
    expect(compared).toBeGreaterThan(0);
  });

  it('blankGoCode on a 1.2 MB text of comments and strings answers in under two seconds', () => {
    const big = TIMED_UNIT.repeat(Math.ceil(1_200_000 / TIMED_UNIT.length));
    expect(big.length).toBeGreaterThanOrEqual(1_200_000);
    const frame = frameTexts([big]);
    const ms = kernelTime(kernel(), 'goBlank', frame);
    console.info(`goBlank on ${big.length} units: ${ms.toFixed(2)} ms`);
    expect(ms).toBeLessThan(2000);
    const [out]: string[] = kernelBlank(kernel(), [big]);
    expect(out.length).toBe(big.length);
  });

  it('blankGoCode on a 1.2 MB text of one line of "s" repeated answers in under two seconds', () => {
    const big = '"s" '.repeat(Math.ceil(1_200_000 / 4));
    const frame = frameTexts([big]);
    const ms = kernelTime(kernel(), 'goBlank', frame);
    console.info(`goBlank on ${big.length} units of one line: ${ms.toFixed(2)} ms`);
    expect(ms).toBeLessThan(2000);
    const [out]: string[] = kernelBlank(kernel(), [big]);
    // Each string keeps its quotes and loses its one unit: `"s" ` becomes `" " `.
    expect(out).toBe('" " '.repeat(big.length / 4));
  });

  /** The pairs goParamNames is asked about in a text: each list after a `(`, up to its closer. */
  const parenPairs = (text: string): Array<[number, number]> => {
    const pairs: Array<[number, number]> = [];
    for (let o = 0; o < text.length; o++) {
      if (text[o] === '(') pairs.push([o + 1, R.goClosing(text, o)]);
    }
    return pairs;
  };

  /** Compares goParamNames on each pair of a text; returns the answers compared and the first mismatches. */
  const compareParamNames = (text: string, pairs: Array<[number, number]>, bad: string[]): number => {
    const port: unknown[] = kernelParamNames(kernel(), text, pairs);
    const ref: unknown[] = refParamNames(R, text, pairs);
    expect(port.length).toBe(pairs.length);
    pairs.forEach((pair, i) => {
      if (JSON.stringify(port[i]) !== JSON.stringify(ref[i]) && bad.length < 5) {
        bad.push(`${JSON.stringify(text)} ${JSON.stringify(pair)}: ${JSON.stringify(port[i])} vs ${JSON.stringify(ref[i])}`);
      }
    });
    return pairs.length;
  };

  /** Compares goSignature at every offset from 0 to the length plus 2 of a text; returns the answers compared. */
  const compareSignature = (text: string, bad: string[]): number => {
    const offsets = Array.from({ length: text.length + 3 }, (_, i) => i);
    const port: unknown[] = kernelSignature(kernel(), text, offsets);
    const ref: unknown[] = refSignature(R, text, offsets);
    expect(port.length).toBe(offsets.length);
    offsets.forEach((o, i) => {
      if (JSON.stringify(port[i]) !== JSON.stringify(ref[i]) && bad.length < 5) {
        bad.push(`${JSON.stringify(text)} at ${o}: ${JSON.stringify(port[i])} vs ${JSON.stringify(ref[i])}`);
      }
    });
    return offsets.length;
  };

  it('goParamNames gives the reference answer on every written text, its CRLF form and its blanked form', () => {
    const forms = WRITTEN.flatMap((t: string) => [t, crlf(t), R.blankGoCode(t)]);
    const bad: string[] = [];
    let compared = 0;
    for (const text of forms) {
      const pairs: Array<[number, number]> = [...parenPairs(text), [0, text.length], [0, 0], [text.length, text.length + 2], [3, 1]];
      compared += compareParamNames(text, pairs, bad);
    }
    expect(bad).toEqual([]);
    console.info(`goParamNames: ${compared} (text, pair) answers compared (${forms.length} forms of the written texts)`);
    expect(compared).toBeGreaterThan(0);
  });

  it('goParamNames gives the reference answer on 2,000 random texts of one to thirty tokens, on the whole text and at every "("', () => {
    const rand = rng(20261213);
    const bad: string[] = [];
    let compared = 0;
    for (let n = 0; n < 2000; n++) {
      const text = randomText(rand, 1 + Math.floor(rand() * 30));
      compared += compareParamNames(text, [...parenPairs(text), [0, text.length]], bad);
    }
    expect(bad).toEqual([]);
    console.info(`goParamNames: ${compared} (text, pair) answers compared on 2,000 random texts`);
    expect(compared).toBeGreaterThan(2000);
  });

  it('goSignature gives the reference answer at every offset of the written texts, their CRLF forms and their blanked forms', () => {
    const forms = WRITTEN.flatMap((t: string) => [t, crlf(t), R.blankGoCode(t)]);
    const bad: string[] = [];
    let compared = 0;
    for (const text of forms) compared += compareSignature(text, bad);
    expect(bad).toEqual([]);
    console.info(`goSignature: ${compared} (text, offset) answers compared (${forms.length} forms of the written texts)`);
    expect(compared).toBeGreaterThan(0);
  });

  it('goSignature gives the reference answer at every offset of 2,000 random texts of one to thirty tokens', () => {
    const rand = rng(20261214);
    const bad: string[] = [];
    let compared = 0;
    for (let n = 0; n < 2000; n++) {
      compared += compareSignature(randomText(rand, 1 + Math.floor(rand() * 30)), bad);
    }
    expect(bad).toEqual([]);
    console.info(`goSignature: ${compared} (text, offset) answers compared on 2,000 random texts`);
    expect(compared).toBeGreaterThan(2000);
  });

  it('goSignature at every offset, and goParamNames on the whole text, give the reference answer on every text of one to four tokens of the fourteen-token vocabulary', () => {
    const texts = [1, 2, 3, 4].flatMap((k) => enumerate(GO_SIG_VOCAB, k) as string[]);
    expect(texts.length).toBe(41370);
    const bad: string[] = [];
    let compared = 0;
    for (const text of texts) {
      compared += compareSignature(text, bad);
      compared += compareParamNames(text, [[0, text.length]], bad);
    }
    expect(bad).toEqual([]);
    console.info(`goSignature and goParamNames: ${texts.length} enumerated texts, ${compared} answers compared`);
    expect(texts.length).toBe(41370);
  }, 120_000);

  it('goSignature at the offset after every func of a 1.2 MB text answers in under two seconds', () => {
    const unit = 'func f(a, b int, c string) (n int, err error) {\n}\n';
    const big = unit.repeat(Math.ceil(1_200_000 / unit.length));
    const offsets: number[] = [];
    for (let at = big.indexOf('func'); at >= 0; at = big.indexOf('func', at + 4)) offsets.push(at + 4);
    expect(offsets.length).toBeGreaterThan(20000);
    const frame = frameOffsets(big, offsets);
    const ms = kernelTime(kernel(), 'goSignature', frame);
    console.info(`goSignature on ${big.length} units, ${offsets.length} queries: ${ms.toFixed(2)} ms`);
    expect(ms).toBeLessThan(2000);
    // Each func's body is the first `{` after it (the reference is not run on this text).
    const answer: Array<{ body: number } | null> = JSON.parse(kernel().debugResolveLookup('goSignature', frame, ''));
    expect(answer.length).toBe(offsets.length);
    const wrong = offsets.filter((o, i) => answer[i]?.body !== big.indexOf('{', o)).length;
    expect(wrong).toBe(0);
  }, 60_000);

  /** The twelve tokens every sequence of one to four of which is enumerated (22,620 texts). */
  const SCOPE_SHORT_VOCAB = ['x', 'y', ':=', ',', ' ', '\n', '{', '}', '(', ')', '.', 'if'];
  /** The fourteen tokens every sequence of one to four of which follows `x :=` (41,370 texts). */
  const SCOPE_RIGHT_VOCAB = ['T', 'pkg', '.', '{', '}', '(', ')', '&', 'new', '[', ']', ' ', '\n', 'f'];
  /** The fourteen tokens every sequence of one to four of which is enumerated for var and const (41,370 texts). */
  const SCOPE_VAR_VOCAB = ['var', 'const', '(', ')', 'x', 'y', 'T', ',', '=', ' ', '\n', '*', '[', '{'];
  /** The fourteen tokens every sequence of one to four of which is enumerated for func (41,370 texts). */
  const SCOPE_FUNC_VOCAB = ['func', '(', ')', '{', '}', 'x', 'T', ',', ' ', '\n', 'chan', '<-', ']', '*'];

  /**
   * The port's index of each text, as a string, held to the reference's. A text with no var, const or
   * func in it is compared on its `:=` declarations only (the same index for it); any other text, and
   * every text when `whole` is set, on the whole index.
   */
  const compareScopes = (texts: string[], bad: string[], whole = false): number => {
    const port: string[] = kernelScopes(kernel(), texts);
    expect(port.length).toBe(texts.length);
    texts.forEach((t, i) => {
      const ref = refScopesJson(R, t, !whole && !/var|const|func/.test(t));
      if (port[i] !== ref && bad.length < 5) bad.push(`${JSON.stringify(t)}:\n  port ${port[i]}\n  ref  ${ref}`);
    });
    return texts.length;
  };

  it('the scope index gives the reference answer on every written text, its CRLF form and its blanked form', () => {
    const forms = WRITTEN.flatMap((t: string) => [t, crlf(t), R.blankGoCode(t)]);
    const bad: string[] = [];
    const compared = compareScopes(forms, bad);
    expect(bad).toEqual([]);
    console.info(`goScopes: ${compared} written forms compared (${WRITTEN.length} texts)`);
    expect(compared).toBe(3 * WRITTEN.length);
  });

  it('the scope index gives the reference answer on 3,000 random texts of one to forty tokens, raw and blanked', () => {
    const bad: string[] = [];
    let compared = 0;
    for (const batch of batches(RANDOM_TEXTS, BATCH)) {
      compared += compareScopes(batch, bad);
      compared += compareScopes(batch.map((t: string) => R.blankGoCode(t)), bad);
    }
    expect(bad).toEqual([]);
    console.info(`goScopes: ${compared} random texts compared, raw and blanked`);
    expect(compared).toBe(6000);
  });

  it('the scope index gives the reference answer on every text of one to four tokens of the twelve-token vocabulary', () => {
    const texts = [1, 2, 3, 4].flatMap((k) => enumerate(SCOPE_SHORT_VOCAB, k) as string[]);
    expect(texts.length).toBe(22620);
    const bad: string[] = [];
    let compared = 0;
    for (const batch of batches(texts, BATCH)) compared += compareScopes(batch, bad);
    expect(bad).toEqual([]);
    console.info(`goScopes: ${compared} enumerated texts compared`);
    expect(compared).toBe(22620);
  }, 120_000);

  it('the scope index gives the reference answer on every `x :=` followed by one to four tokens of the fourteen-token vocabulary', () => {
    const texts = [1, 2, 3, 4].flatMap((k) => enumerate(SCOPE_RIGHT_VOCAB, k) as string[]).map((t) => `x :=${t}`);
    expect(texts.length).toBe(41370);
    const bad: string[] = [];
    let compared = 0;
    for (const batch of batches(texts, BATCH)) compared += compareScopes(batch, bad);
    expect(bad).toEqual([]);
    console.info(`goScopes: ${compared} enumerated right sides compared`);
    expect(compared).toBe(41370);
  }, 120_000);

  it('the scope index gives the reference answer on 1,000 random texts with no := made of braces, line ends, x and spaces', () => {
    const rand = rng(20261215);
    const TOKENS = ['{', '}', '\n', 'x', ' '];
    const texts = Array.from({ length: 1000 }, () => {
      let s = '';
      const n = 1 + Math.floor(rand() * 30);
      for (let k = 0; k < n; k++) s += TOKENS[Math.floor(rand() * TOKENS.length)];
      return s;
    });
    expect(texts.every((t) => !t.includes(':='))).toBe(true);
    const bad: string[] = [];
    let compared = 0;
    for (const batch of batches(texts, BATCH)) compared += compareScopes(batch, bad);
    expect(bad).toEqual([]);
    expect(compared).toBe(1000);
  });

  it('the scope index gives the reference answer on every name of GO_PREDECLARED_CALLS as a callee, and the same name with an x after it', () => {
    const names = [...R.GO_PREDECLARED_CALLS] as string[];
    expect(names.length).toBe(44);
    const texts = names.flatMap((n) => [`x := ${n}(1)`, `x := ${n}x(1)`]);
    const bad: string[] = [];
    const compared = compareScopes(texts, bad);
    expect(bad).toEqual([]);
    expect(compared).toBe(2 * names.length);
  });

  it('the whole scope index gives the reference answer on every written text, its CRLF form and its blanked form', () => {
    const forms = WRITTEN.flatMap((t: string) => [t, crlf(t), R.blankGoCode(t)]);
    const bad: string[] = [];
    const compared = compareScopes(forms, bad, true);
    expect(bad).toEqual([]);
    console.info(`goScopes, whole index: ${compared} written forms compared`);
    expect(compared).toBe(3 * WRITTEN.length);
  });

  it('the whole scope index gives the reference answer on 3,000 random texts of one to forty tokens, raw and blanked', () => {
    const bad: string[] = [];
    let compared = 0;
    for (const batch of batches(RANDOM_TEXTS, BATCH)) {
      compared += compareScopes(batch, bad, true);
      compared += compareScopes(batch.map((t: string) => R.blankGoCode(t)), bad, true);
    }
    expect(bad).toEqual([]);
    console.info(`goScopes, whole index: ${compared} random texts compared, raw and blanked`);
    expect(compared).toBe(6000);
  });

  it('the whole scope index gives the reference answer on every text of one to four tokens of the var and const vocabulary', () => {
    const texts = [1, 2, 3, 4].flatMap((k) => enumerate(SCOPE_VAR_VOCAB, k) as string[]);
    expect(texts.length).toBe(41370);
    const bad: string[] = [];
    let compared = 0;
    for (const batch of batches(texts, BATCH)) compared += compareScopes(batch, bad, true);
    expect(bad).toEqual([]);
    console.info(`goScopes, whole index: ${compared} enumerated var and const texts compared`);
    expect(compared).toBe(41370);
  }, 120_000);

  it('the whole scope index gives the reference answer on every text of one to four tokens of the func vocabulary', () => {
    const texts = [1, 2, 3, 4].flatMap((k) => enumerate(SCOPE_FUNC_VOCAB, k) as string[]);
    expect(texts.length).toBe(41370);
    const bad: string[] = [];
    let compared = 0;
    for (const batch of batches(texts, BATCH)) compared += compareScopes(batch, bad, true);
    expect(bad).toEqual([]);
    console.info(`goScopes, whole index: ${compared} enumerated func texts compared`);
    expect(compared).toBe(41370);
  }, 120_000);

  it('goScopes on a 1.2 MB text of var, const and func declarations answers in under two seconds, with every declaration of it', () => {
    const unit = 'var a, b = f(x), g(y)\nconst c int = 3\nfunc f(a, b int) (n int) {\n\tx := a\n}\n';
    const units = Math.ceil(1_200_000 / unit.length);
    const big = unit.repeat(units);
    expect(big.length).toBeGreaterThanOrEqual(1_200_000);
    const frame = frameTexts([big]);
    const ms = kernelTime(kernel(), 'goScopes', frame);
    console.info(`goScopes on ${big.length} units of var, const and func: ${ms.toFixed(2)} ms`);
    expect(ms).toBeLessThan(2000);
    // Seven declarations per unit: a and b, c, the parameters a, b and n, and x.
    const [answer] = JSON.parse(kernel().debugResolveLookup('goScopes', frame, ''));
    const declared = answer.decls.reduce((n: number, d: [string, unknown[]]) => n + d[1].length, 0);
    expect(declared).toBe(7 * units);
    // The reference is run on a 12 KB copy of the same shape only.
    const small = unit.repeat(Math.ceil(12_000 / unit.length));
    const bad: string[] = [];
    expect(compareScopes([small], bad, true)).toBe(1);
    expect(bad).toEqual([]);
  }, 60_000);

  it('goScopes on a group that never closes gives the reference answer at 250 groups, and is timed at 250, 500 and 1,000', () => {
    const group = 'var (\n';
    const bad: string[] = [];
    expect(compareScopes([group.repeat(250)], bad, true)).toBe(1);
    expect(bad).toEqual([]);
    const timed = [250, 500, 1000].map((n) => {
      const frame = frameTexts([group.repeat(n)]);
      const ms = kernelTime(kernel(), 'goScopes', frame);
      const answer = kernel().debugResolveLookup('goScopes', frame, '');
      return { n, ms, length: answer.length };
    });
    for (const t of timed) console.info(`goScopes on ${t.n} groups that never close: ${t.ms.toFixed(2)} ms, answer ${t.length} units`);
    for (const t of timed) expect(t.ms).toBeLessThan(2000);
  }, 300_000);

  it('goScopes on a 1.2 MB text of short declarations answers in under two seconds, with every declaration of it', () => {
    const unit = '\tx, err := pkg.New(a, b)\n\tif y := f(x); y != nil {\n\t}\n';
    const units = Math.ceil(1_200_000 / unit.length);
    const big = `func f() {\n${unit.repeat(units)}}\n`;
    expect(big.length).toBeGreaterThanOrEqual(1_200_000);
    const frame = frameTexts([big]);
    const ms = kernelTime(kernel(), 'goScopes', frame);
    console.info(`goScopes on ${big.length} units: ${ms.toFixed(2)} ms`);
    expect(ms).toBeLessThan(2000);
    // Three names per unit: x and err, then y.
    const [answer] = JSON.parse(kernel().debugResolveLookup('goScopes', frame, ''));
    const declared = answer.decls.reduce((n: number, d: [string, unknown[]]) => n + d[1].length, 0);
    expect(declared).toBe(3 * units);
    // The reference is run on a 12 KB copy of the same shape only.
    const small = `func f() {\n${unit.repeat(Math.ceil(12_000 / unit.length))}}\n`;
    const bad: string[] = [];
    expect(compareScopes([small], bad)).toBe(1);
    expect(bad).toEqual([]);
  }, 60_000);

  // ---------------------------------------------------------------- blocks, statements and scopes (a block and a statement; the scopes of a name)

  /** The tokens of the block and scope enumeration: twelve, of one to four of which every text is made (22,620 texts). */
  const BLOCK_VOCAB = ['x :=1', 'x', '{', '}', '\n', 'case 1:', 'default:', 'if x := 1; x {', '} else {', 'func f(x int) {', ';', '.'];

  /** Every written text, its blanked form, and 2,000 random texts of one to forty tokens (a block, a statement and the scopes of a name). */
  const blockTexts = (): string[] => {
    const rand = rng(20261216);
    const random = Array.from({ length: 2000 }, () => randomText(rand, 1 + Math.floor(rand() * 40)));
    return [...WRITTEN.flatMap((t: string) => [t, R.blankGoCode(t)]), ...random];
  };
  const BLOCK_TEXTS: string[] = blockTexts();

  /** Compares the port's answers with the reference's, query by query, as JSON; returns the queries compared. */
  const compareAnswers = (label: string, text: string, port: unknown[], ref: unknown[], bad: string[]): number => {
    expect(port.length).toBe(ref.length);
    ref.forEach((r, i) => {
      if (JSON.stringify(port[i]) !== JSON.stringify(r) && bad.length < 5) {
        bad.push(`${label} ${JSON.stringify(text)} query ${i}: port ${JSON.stringify(port[i])} vs ref ${JSON.stringify(r)}`);
      }
    });
    return ref.length;
  };

  it('the block and scope texts are the written texts, their blanked forms and 2,000 random texts', () => {
    expect(BLOCK_TEXTS.length).toBe(2 * WRITTEN.length + 2000);
  });

  it('goBlockAt gives the reference answer at every offset from -1 to the length plus 2, and at 0.5, NaN and Infinity', () => {
    const bad: string[] = [];
    let compared = 0;
    for (const text of BLOCK_TEXTS) {
      const offsets = [...Array.from({ length: text.length + 4 }, (_, i) => i - 1), 0.5, NaN, Infinity];
      compared += compareAnswers('goBlockAt', text, kernelBlockAt(kernel(), text, offsets), refBlockAt(R, text, offsets), bad);
    }
    expect(bad).toEqual([]);
    console.info(`goBlockAt: ${compared} (text, offset) answers compared`);
    expect(compared).toBeGreaterThan(BLOCK_TEXTS.length * 4);
  }, 120_000);

  it('goStatementEnd gives the reference answer at every offset from 0 to the length plus 2', () => {
    const bad: string[] = [];
    let compared = 0;
    for (const text of BLOCK_TEXTS) {
      const offsets = Array.from({ length: text.length + 3 }, (_, i) => i);
      compared += compareAnswers('goStatementEnd', text, kernelStatementEnd(kernel(), text, offsets), refStatementEnd(R, text, offsets), bad);
    }
    expect(bad).toEqual([]);
    console.info(`goStatementEnd: ${compared} (text, offset) answers compared`);
    expect(compared).toBeGreaterThan(BLOCK_TEXTS.length * 3);
  }, 120_000);

  it('goHeaderBlocks gives the reference answer at every offset from 0 to the length plus 2', () => {
    const bad: string[] = [];
    let compared = 0;
    for (const text of BLOCK_TEXTS) {
      const offsets = Array.from({ length: text.length + 3 }, (_, i) => i);
      compared += compareAnswers('goHeaderBlocks', text, kernelHeaderBlocks(kernel(), text, offsets), refHeaderBlocks(R, text, offsets), bad);
    }
    expect(bad).toEqual([]);
    console.info(`goHeaderBlocks: ${compared} (text, offset) answers compared`);
    expect(compared).toBeGreaterThan(BLOCK_TEXTS.length * 3);
  }, 120_000);

  it('goContinuesAfterDot gives the reference answer for every line feed, with start at 0, at the line feed and every third offset before it', () => {
    const bad: string[] = [];
    let compared = 0;
    for (const text of BLOCK_TEXTS) {
      const pairs: Array<[number, number]> = [];
      for (let nl = 0; nl < text.length; nl++) {
        if (text[nl] !== '\n') continue;
        pairs.push([0, nl], [nl, nl]);
        for (let s = nl - 1; s >= 0; s -= 3) pairs.push([s, nl]);
      }
      if (pairs.length === 0) continue;
      compared += compareAnswers('goContinuesAfterDot', text, kernelContinuesAfterDot(kernel(), text, pairs), refContinuesAfterDot(R, text, pairs), bad);
    }
    expect(bad).toEqual([]);
    console.info(`goContinuesAfterDot: ${compared} (text, start, line feed) answers compared`);
    expect(compared).toBeGreaterThan(0);
  }, 120_000);

  it('goScopesOf gives the reference answer for every name the index declares, and for x, nothing and the empty name', () => {
    const bad: string[] = [];
    let compared = 0;
    for (const text of BLOCK_TEXTS) {
      const names = [...R.readGoScopes(text).decls.keys(), 'x', 'nothing', ''];
      compared += compareAnswers('goScopesOf', text, kernelScopesOf(kernel(), text, names), refScopesOf(R, text, names), bad);
    }
    expect(bad).toEqual([]);
    console.info(`goScopesOf: ${compared} (text, name) answers compared`);
    expect(compared).toBeGreaterThan(BLOCK_TEXTS.length);
  }, 120_000);

  it('goRedeclared gives the reference answer for every name and every position of its list, and one past it', () => {
    const bad: string[] = [];
    let compared = 0;
    for (const text of BLOCK_TEXTS) {
      const queries: Array<[string, number]> = [];
      for (const [name, list] of R.readGoScopes(text).decls) {
        for (let k = 0; k <= list.length; k++) queries.push([name, k]);
      }
      if (queries.length === 0) continue;
      compared += compareAnswers('goRedeclared', text, kernelRedeclared(kernel(), text, queries), refRedeclared(R, text, queries), bad);
    }
    expect(bad).toEqual([]);
    console.info(`goRedeclared: ${compared} (text, name, position) answers compared`);
    expect(compared).toBeGreaterThan(0);
  }, 120_000);

  it('goLocalDecl gives the reference answer on every written text and its CRLF form, at every token start, at the special positions, for every name the index declares and for nothing', () => {
    const bad: string[] = [];
    let compared = 0;
    for (const t of WRITTEN) {
      for (const joined of [t, crlf(t).split(/\r?\n/).join('\n')]) {
        const names = [...R.readGoScopes(R.blankGoCode(joined)).decls.keys(), 'nothing'];
        for (const name of names) {
          const queries = localQueries(name, joined);
          compared += compareAnswers('goLocalDecl', joined, kernelLocalDecl(kernel(), joined, queries), refLocalDecl(R, joined, queries), bad);
        }
      }
    }
    expect(bad).toEqual([]);
    console.info(`goLocalDecl: ${compared} (text, name, line, column) answers compared on the written texts`);
    expect(compared).toBeGreaterThan(WRITTEN.length * 10);
  }, 300_000);

  it('goScopesOf and goLocalDecl give the reference answer on every text of one to four tokens of the twelve-token block vocabulary', () => {
    const texts = [1, 2, 3, 4].flatMap((k) => enumerateSpaced(BLOCK_VOCAB, k) as string[]);
    expect(texts.length).toBe(22620);
    const bad: string[] = [];
    let compared = 0;
    for (const text of texts) {
      compared += compareAnswers('goScopesOf', text, kernelScopesOf(kernel(), text, ['x']), refScopesOf(R, text, ['x']), bad);
      const queries = localQueries('x', text);
      compared += compareAnswers('goLocalDecl', text, kernelLocalDecl(kernel(), text, queries), refLocalDecl(R, text, queries), bad);
    }
    expect(bad).toEqual([]);
    console.info(`goScopesOf and goLocalDecl: ${texts.length} enumerated texts, ${compared} answers compared`);
    expect(texts.length).toBe(22620);
  }, 300_000);

  it('goLocalDecl answers 20,000 questions on a 1.2 MB text of 2,000 functions, each with its own locals, in under two seconds', () => {
    // Twenty-five lines a function: the function's line, twelve locals (lines 2 to 13), the header name `b`
    // (line 14), `c` declared on 15 and used on 16, a bare block with `d` declared on 19 and used on 20, and
    // the `for` header's `e` declared on 22 and used on 23.
    const LINES = 25;
    const unitOf = (i: number): string =>
      [
        `func f${i}(p${i} int) {`,
        ...Array.from({ length: 12 }, (_, j) => `\ta${i}_${j} := p${i}`),
        `\tif b${i} := p${i}; b${i} > 0 {`,
        `\t\tc${i} := 2`,
        `\t\tuse(c${i})`,
        '\t}',
        '\t{',
        `\t\td${i} := 3`,
        `\t\tuse(d${i}, a${i}_0)`,
        '\t}',
        `\tfor e${i} := 0; e${i} < 1; e${i}++ {`,
        `\t\tuse(e${i})`,
        '\t}',
        '}',
      ].join('\n') + '\n';
    const units: string[] = [];
    let total = 0;
    for (let i = 0; total < 1_200_000; i++) {
      const u = unitOf(i);
      units.push(u);
      total += u.length;
    }
    const big = units.join('');
    const F = units.length;
    expect(big.length).toBeGreaterThanOrEqual(1_200_000);
    expect(big.split('\n').length - 1).toBe(LINES * F);
    const queries: Array<[string, number, number]> = [];
    const expected: unknown[] = [];
    for (let k = 0; k < 20000; k++) {
      const i = Math.floor((k * F) / 20000);
      const base = LINES * i;
      switch (k % 4) {
        case 0:
          queries.push([`c${i}`, base + 16, 2]);
          expected.push([0, base + 15, 2, null]);
          break;
        case 1:
          queries.push([`d${i}`, base + 20, 2]);
          expected.push([0, base + 19, 2, null]);
          break;
        case 2:
          queries.push([`a${i}_0`, base + 20, 2]);
          expected.push([0, base + 2, 1, null]);
          break;
        default:
          queries.push([`e${i}`, base + 23, 2]);
          expected.push([0, base + 22, 5, null]);
      }
    }
    const ms = kernelTime(kernel(), 'goLocalDecl', frameLocal(big, queries));
    console.info(`goLocalDecl: 20,000 questions on ${big.length} units of ${F} functions, index built inside the clock: ${ms.toFixed(2)} ms`);
    expect(ms).toBeLessThan(2000);
    const answer: unknown[] = kernelLocalDecl(kernel(), big, queries);
    expect(answer).toEqual(expected);
    // Each question's name is declared once, so the scopes a question looks at are its name's: one each.
    const sample = queries.filter((_, k) => k % 50 === 0).map(([name]) => name);
    const counts: number[] = kernelScopesOf(kernel(), big, sample).map((s: unknown[]) => s.length);
    console.info(`goLocalDecl: scopes per sampled name: ${[...new Set(counts)].join(',')} (${counts.length} names)`);
    expect(counts.every((c) => c === 1)).toBe(true);
  }, 120_000);

  it('goScopesOf on 3,000 declarations of one name with 3,000 case lines after them: the reference at 300, the port at 300, 1,500 and 3,000', () => {
    const shape = (n: number): string => `func f() {\n${'\tx := 1\n'.repeat(n)}\tswitch x {\n${'\tcase 1:\n'.repeat(n)}\t}\n}\n`;
    const small = shape(300);
    const bad: string[] = [];
    const compared = compareAnswers('goScopesOf', small, kernelScopesOf(kernel(), small, ['x']), refScopesOf(R, small, ['x']), bad);
    expect(bad).toEqual([]);
    expect(compared).toBe(1);
    const port = kernelScopesOf(kernel(), small, ['x'])[0];
    expect(port.length).toBe(300);
    const times = [300, 1500, 3000].map((n) => `${n}: ${kernelTime(kernel(), 'goScopesOf', frameNames(shape(n), ['x'])).toFixed(2)} ms`);
    console.info(`goScopesOf, declarations of one name with case lines after them: ${times.join('; ')}`);
  }, 60_000);

  it('goScopesOf on a statement followed by a dot and 20,000 blank lines: the reference at 2,000, the port at 2,000, 10,000 and 20,000', () => {
    const shape = (n: number): string => `func f() {\n\tx := f().${'\n'.repeat(n)}\tuse(x)\n}\n`;
    const small = shape(2000);
    const bad: string[] = [];
    const compared = compareAnswers('goScopesOf', small, kernelScopesOf(kernel(), small, ['x']), refScopesOf(R, small, ['x']), bad);
    expect(bad).toEqual([]);
    expect(compared).toBe(1);
    const port = kernelScopesOf(kernel(), small, ['x'])[0];
    expect(port.length).toBe(1);
    const times = [2000, 10000, 20000].map((n) => `${n}: ${kernelTime(kernel(), 'goScopesOf', frameNames(shape(n), ['x'])).toFixed(2)} ms`);
    console.info(`goScopesOf, a statement followed by a dot and blank lines: ${times.join('; ')}`);
  }, 60_000);
});

/** A query of goWrittenQualifier: the reference name, whether its kind is `imports`, its line (none: null), its column. */
interface Query {
  name: string;
  imports: boolean;
  line: string | null;
  column: number;
}

function asked(name: string, line: string | null, column: number, imports = false): Query {
  return { name, imports, line, column };
}

/** The column of the first `word` on `line`, moved by `delta`. */
function columnOf(line: string, word: string, delta = 0): number {
  return line.indexOf(word) + delta;
}

/** Every sequence of one to `maxLength` tokens of `tokens`, joined with nothing. */
function sequencesOf(tokens: string[], maxLength: number): string[] {
  const out: string[] = [];
  let level = [''];
  for (let k = 1; k <= maxLength; k++) {
    level = level.flatMap((prefix) => tokens.map((t) => prefix + t));
    out.push(...level);
  }
  return out;
}

/** `count` lines of one to twelve tokens of the lib's vocabulary (its line feeds left out), from one seed. */
function randomQualifierLines(seed: number, count: number): string[] {
  const rand = rng(seed);
  const tokens: string[] = VOCAB.filter((t: string) => !/[\r\n]/.test(t));
  return Array.from({ length: count }, () => {
    let line = '';
    const n = 1 + Math.floor(rand() * 12);
    for (let i = 0; i < n; i++) line += tokens[Math.floor(rand() * tokens.length)];
    return line;
  });
}

/** The written cases: at least sixty queries, each one of the shapes the qualifier reads. */
function writtenQueries(): Query[] {
  const out: Query[] = [];
  const add = (name: string, line: string | null, column: number, imports = false) => out.push(asked(name, line, column, imports));
  // io.Closer named Closer at its column, one column left and one right, and at the line's start.
  const closer = 'var c io.Closer';
  for (const d of [-1, 0, 1]) add('Closer', closer, columnOf(closer, 'Closer', d));
  add('Closer', closer, 0);
  // klog.Error(err.Error()) asked for Error at each of its two places.
  const klog = 'klog.Error(err.Error())';
  add('Error', klog, columnOf(klog, 'Error'));
  add('Error', klog, klog.lastIndexOf('Error'));
  add('Error', klog, columnOf(klog, 'Error', 1));
  add('Error', klog, 0);
  // A variadic spelling, two dots, a second qualifier, and qualifiers that are no identifier.
  const variadic = '...chunks.Meta';
  add('Meta', variadic, columnOf(variadic, 'Meta'));
  const twoDots = '..chunks.Meta';
  add('Meta', twoDots, columnOf(twoDots, 'Meta'));
  const second = 'a.b.Meta';
  add('Meta', second, columnOf(second, 'Meta'));
  for (const line of ['1a.Meta', '_x.Meta', ' .Meta', 'x .Meta']) add('Meta', line, columnOf(line, 'Meta'));
  // Dotted reference names: only the first segment can be the receiver.
  for (const [name, line] of [['klog.Infof', 'klog.Infof(x)'], ['s.cache.Get', 's.cache.Get()'], ['1x.Get', '1x.Get()'], ['.Get', '.Get()'], ['a..b', 'a..b']]) {
    add(name, line, 0);
  }
  // The name is not on the line at all.
  add('Meta', 'nothing here', 0);
  // The name on the line bare and qualified, asked at a column that is not the name's.
  const digest = 'Digest: digest.Digest(d)';
  add('Digest', digest, 0);
  add('Digest', digest, columnOf(digest, 'digest.Digest') + 7);
  add('Digest', digest, columnOf(digest, 'Digest:'));
  // A bare name that is only part of a longer word.
  const longer = 'MyMeta x.Meta';
  add('Meta', longer, 0);
  add('Meta', longer, 7);
  add('Meta', longer, 3);
  // The qualified spelling followed by a word unit.
  add('Meta', 'x.Metadata', 0);
  add('Meta', 'x.Metadata', 2);
  // The name at the line's start, followed by a word unit: at column 0 (and a NaN or negative column) the
  // answer is none, where a column past the line's end would find the qualified spelling after it.
  const prefixed = 'Metax y.Meta';
  for (const c of [0, -1, NaN]) add('Meta', prefixed, c);
  // An empty line and no line.
  add('Meta', '', 0);
  add('Meta', null, 0);
  add('Meta', null, 3);
  // Columns that are negative, not numbers, fractions, huge or infinite.
  for (const c of [-1, NaN, 0.5, 1e9, Infinity]) {
    add('Closer', closer, c);
    add('Error', klog, c);
    add('Meta', variadic, c);
    add('Meta', longer, c);
  }
  // The imports kind is always answered null.
  add('io.Closer', closer, columnOf(closer, 'Closer'), true);
  add('Closer', closer, columnOf(closer, 'Closer'), true);
  add('klog.Infof', 'klog.Infof(x)', 0, true);
  add('Meta', variadic, columnOf(variadic, 'Meta'), true);
  // A reference name with no identifier after its last dot, or no identifier at all.
  for (const name of ['a.1b', 'a.', 'é', 'a.b.']) {
    add(name, name, 0);
    add(name, name, name.length);
  }
  // A reference name that starts with a dot, asked at the column of the dot in the qualified spelling.
  add('.x', 'a.x', 2);
  return out;
}

describe.skipIf(!kernelBuilt)('the qualifier a Go reference is written through, in the native kernel', () => {
  const kernel = () => getKernel()!;

  /** The port's and the reference's answers for each query; the first mismatches go to `bad`. */
  function compareQualifiers(queries: Query[], bad: string[]): { compared: number; answered: number } {
    let compared = 0;
    let answered = 0;
    for (const batch of batches(queries, 20000)) {
      const port: Array<string | null> = kernelQualifier(kernel(), batch);
      const ref: Array<string | null> = refQualifier(R, batch);
      expect(port.length).toBe(batch.length);
      batch.forEach((q, i) => {
        if (port[i] !== null) answered++;
        if (JSON.stringify(port[i]) !== JSON.stringify(ref[i]) && bad.length < 5) {
          bad.push(JSON.stringify([q, port[i], ref[i]]));
        }
        compared++;
      });
    }
    return { compared, answered };
  }

  it('goWrittenQualifier gives the reference answer on the written cases (at least sixty)', () => {
    const queries = writtenQueries();
    expect(queries.length).toBeGreaterThanOrEqual(60);
    const bad: string[] = [];
    const { compared, answered } = compareQualifiers(queries, bad);
    expect(bad).toEqual([]);
    expect(compared).toBe(68);
    expect(answered).toBeGreaterThan(0);
    console.info(`goWrittenQualifier: ${compared} written cases compared (${answered} answered with a qualifier)`);
  });

  it('goWrittenQualifier gives the reference answer for Meta at every column of the 19,607 lines of one to five tokens of x, Meta, ., ..., a space, 1 and _', () => {
    const lines = sequencesOf(['x', 'Meta', '.', '...', ' ', '1', '_'], 5);
    expect(lines.length).toBe(19607);
    const queries: Query[] = [];
    for (const line of lines) for (let c = 0; c <= line.length + 1; c++) queries.push(asked('Meta', line, c));
    const bad: string[] = [];
    const { compared, answered } = compareQualifiers(queries, bad);
    expect(bad).toEqual([]);
    expect(compared).toBe(201682);
    expect(answered).toBeGreaterThan(0);
    console.info(`goWrittenQualifier: ${compared} enumerated queries for Meta compared (${answered} answered)`);
  }, 300_000);

  it('goWrittenQualifier gives the reference answer for x, T, pkg and err at every column of 2,000 random lines', () => {
    const lines = randomQualifierLines(20261212, 2000);
    const queries: Query[] = [];
    for (const line of lines) {
      for (const name of ['x', 'T', 'pkg', 'err']) for (let c = 0; c <= line.length + 1; c++) queries.push(asked(name, line, c));
    }
    const bad: string[] = [];
    const { compared, answered } = compareQualifiers(queries, bad);
    expect(bad).toEqual([]);
    expect(compared).toBe(141624);
    console.info(`goWrittenQualifier: ${compared} random-line queries compared (${answered} answered)`);
  }, 300_000);

  it('goWrittenQualifier answers one frame of 20,000 queries on lines of 200 units, the answers held to the reference, in under 2,000 ms', () => {
    const base = 'ab.Meta x.Meta ...Meta 1.Meta _.Meta, Meta ';
    const queries: Query[] = Array.from({ length: 20000 }, (_, i) => {
      const start = i % 41;
      return asked('Meta', base.repeat(20).slice(start, start + 200), (i * 7) % 201);
    });
    expect(queries.every((q) => q.line !== null && q.line.length === 200)).toBe(true);
    const frame = frameQualifier(queries);
    const port: Array<string | null> = JSON.parse(kernel().debugResolveLookup('goWrittenQualifier', frame, ''));
    const ref: Array<string | null> = refQualifier(R, queries);
    expect(port.length).toBe(queries.length);
    let mismatches = 0;
    let answered = 0;
    queries.forEach((_, i) => {
      if (port[i] !== null) answered++;
      if (JSON.stringify(port[i]) !== JSON.stringify(ref[i])) mismatches++;
    });
    expect(mismatches).toBe(0);
    expect(answered).toBeGreaterThan(0);
    const ms = kernelTime(kernel(), 'goWrittenQualifier', frame);
    console.info(`goWrittenQualifier: 20,000 queries on 200-unit lines in ${ms.toFixed(2)} ms (${answered} answered)`);
    expect(ms).toBeLessThan(2000);
  }, 120_000);

});

describe.skipIf(!kernelBuilt)('the Go scope index grows in proportion to its text', () => {
  const kernel = () => getKernel()!;

  // The growth of the index, measured the way the Dart file's growth test measures it: the least of the
  // port's readings at each size, four times the text each step. A step whose ratio is ten or more is
  // measured again (up to six times), since a machine can slow one reading; a step still over ten is a
  // finding (a quadratic index would show about sixteen). The largest size's least is under ten seconds.
  const GROWTH_SIZES = [250_000, 1_000_000, 4_000_000];
  const growthHolds = (shape: string): void => {
    const make: (n: number) => string = GO_SHAPES[shape];
    expect(make, shape).toBeTypeOf('function');
    // Held to the reference on a small copy: the reference never gets a large one.
    const small = make(4_000).slice(0, 4_000);
    expect(kernelScopes(kernel(), [small])[0], shape).toBe(refScopesJson(R, small, false));
    const frames = GROWTH_SIZES.map((n) => frameTexts([make(n).slice(0, n)]));
    const reads: number[][] = GROWTH_SIZES.map(() => []);
    const measure = (i: number): void => {
      reads[i]!.push(kernelTime(kernel(), 'goScopes', frames[i]!));
    };
    const least = (xs: number[]): number => Math.min(...xs);
    const ratio = (i: number): number => least(reads[i]!) / Math.max(least(reads[i - 1]!), 5);
    const shown = (i: number): string => reads[i]!.map((x) => x.toFixed(1)).join(', ');
    for (let i = 0; i < GROWTH_SIZES.length; i++) {
      for (let k = 0; k < 3; k++) measure(i);
      if (i === 0) continue;
      for (let again = 0; again < 6 && ratio(i) >= 10; again++) {
        measure(i - 1);
        measure(i);
      }
      expect(ratio(i), `${shape}: index ${shown(i - 1)} ms, then ${shown(i)} ms at ${GROWTH_SIZES[i]} units`).toBeLessThan(10);
    }
    const last = GROWTH_SIZES.length - 1;
    expect(least(reads[last]!), `${shape}: ${GROWTH_SIZES[last]} units in ${shown(last)} ms`).toBeLessThan(10_000);
  };

  it('the index of many small functions grows in proportion to its size, from 250 thousand to 4 million units', () => {
    growthHolds('many small functions');
  }, 120_000);

  it('the index of one enormous function of locals grows in proportion to its size, from 250 thousand to 4 million units', () => {
    growthHolds('one enormous function of locals');
  }, 120_000);

  it('the index of var and const groups grows in proportion to its size, from 250 thousand to 4 million units', () => {
    growthHolds('var and const groups');
  }, 120_000);

  it('the index of functions with a 30-parameter list grows in proportion to its size, from 250 thousand to 4 million units', () => {
    growthHolds('functions with a 30-parameter list');
  }, 120_000);

  it('the index of if headers grows in proportion to its size, from 250 thousand to 4 million units', () => {
    growthHolds('if headers');
  }, 120_000);

  // A statement, a dot and n blank lines: the statement's end is found in one pass over its text. Measured at 2,000
  // and 20,000 blank lines (ten times the text): the least of three readings of the port's goScopesOf at each, and
  // a ratio of twenty or more measured again, up to six times, before it is a finding.
  it('goScopesOf on a statement, a dot and blank lines grows in proportion to the blank lines, from 2,000 to 20,000', () => {
    const shape = (n: number): string => `func f() {\n\tx := f().${'\n'.repeat(n)}\tuse(x)\n}\n`;
    const frames = [2_000, 20_000].map((n) => frameNames(shape(n), ['x']));
    const reads: number[][] = [[], []];
    const measure = (i: number): void => {
      reads[i]!.push(kernelTime(kernel(), 'goScopesOf', frames[i]!));
    };
    const least = (xs: number[]): number => Math.min(...xs);
    const ratio = (): number => least(reads[1]!) / Math.max(least(reads[0]!), 5);
    const shown = (i: number): string => reads[i]!.map((x) => x.toFixed(1)).join(', ');
    for (let k = 0; k < 3; k++) measure(0);
    for (let k = 0; k < 3; k++) measure(1);
    for (let again = 0; again < 6 && ratio() >= 20; again++) {
      measure(0);
      measure(1);
    }
    expect(ratio(), `2,000 blank lines in ${shown(0)} ms, 20,000 in ${shown(1)} ms`).toBeLessThan(20);
  }, 120_000);
});

/** Every occurrence of `name.` in `text`, as the [name, line, column] of its first unit: the questions a dotted use asks. */
function dotQueries(text: string, name: string): Array<[string, number, number]> {
  const starts = lineStartsOf(text);
  const out: Array<[string, number, number]> = [];
  const re = new RegExp(`\\b${name}\\.`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const [line, column] = placeOf(starts, m.index);
    out.push([name, line, column]);
  }
  return out;
}

/** The written texts of the lookups: parameters named twice, nested blocks, switch clauses, a chain of redeclarations, an unclosed block. */
const LOOKUP_WRITTEN: string[] = [
  'func f(x, x int) {\n\tuse(x)\n}',
  'func f(x, x, x int) {\n\tuse(x)\n}',
  'func f() {\n\tx := 1\n\t{\n\t\tx := 2\n\t\tuse(x)\n\t}\n\tuse(x)\n\t{\n\t\tx := 3\n\t\tuse(x)\n\t}\n}\n',
  `func TestAll(t *T) {\n${'\tt.Run("c", func(t *T) {\n\t\tt.Add(1)\n\t})\n'.repeat(40)}}\n`,
  Array.from({ length: 40 }, (_, i) => `func F${i}(p *T) {\n\tb := newB(p)\n\tb.Add(p)\n\tb.Done()\n}\n`).join(''),
  'func f() {\n\tv := 0\n\tswitch n {\n\tcase 1:\n\t\tv := 1\n\t\tuse(v)\n\tcase 2:\n\t\tv := 2\n\t\tuse(v)\n\t}\n\tuse(v)\n}\n',
  'func f() {\n\tv := 0\n\tswitch n {\n\tcase 1:\n\t\tv := 1\n\t\tuse(v)\n\tdefault :\n\t\tv := 3\n\t\tuse(v)\n\t}\n\tuse(v)\n}\n',
  'func f() {\n\tv := 0\n\tswitch n {\n\tcase 1:\n\t\tv := 1\n\t\tswitch m {\n\t\tcase 2:\n\t\t\tv := 2\n\t\t\tuse(v)\n\t\t}\n\t\tuse(v)\n\tcase 3:\n\t\tv := 3\n\t\tuse(v)\n\t}\n\tuse(v)\n}\n',
  'func f(n int) {\n\tswitch n {\n\tcase 1:\n\tx := 1\n\tcase 2:\n\t\tuse(x)\n\t}\n}\n',
  '\ncase 1:\nfunc f() {\n\tx := 1\n}',
  'func f(err error) {\n\ta, err := f()\n\tb, err := g()\n\tc, err := h()\n\tuse(a, b, c, err)\n}\n',
  'func f() {\n\tx := 1\n\tuse(x)\n\tx := 2\n\tuse(x)',
];

describe.skipIf(!kernelBuilt)('the lookups of a Go name read what they need', () => {
  const kernel = () => getKernel()!;

  /** The names a text declares, raw and blanked (so a name in a comment is asked too), and `x`. */
  const namesOfLookups = (text: string): string[] => [
    ...new Set<string>([...R.readGoScopes(text).decls.keys(), ...R.readGoScopes(R.blankGoCode(text)).decls.keys(), 'x']),
  ];

  /** Compares the port's answers with the reference's, query by query, as JSON; returns the queries compared. */
  const compareAll = (label: string, text: string, port: unknown[], ref: unknown[], bad: string[]): number => {
    expect(port.length).toBe(ref.length);
    ref.forEach((r, i) => {
      if (JSON.stringify(port[i]) !== JSON.stringify(r) && bad.length < 5) {
        bad.push(`${label} ${JSON.stringify(text)} query ${i}: port ${JSON.stringify(port[i])} vs ref ${JSON.stringify(r)}`);
      }
    });
    return ref.length;
  };

  it('the lookups of a name give the reference answer on every written text of the lookups, at every token start, for every name, at every position', () => {
    const bad: string[] = [];
    let compared = 0;
    for (const t of LOOKUP_WRITTEN) {
      const names = namesOfLookups(t);
      compared += compareAll('goScopesOf', t, kernelScopesOf(kernel(), t, names), refScopesOf(R, t, names), bad);
      const raw = R.readGoScopes(t);
      const redeclared: Array<[string, number]> = [];
      for (const [name, list] of raw.decls) for (let k = 0; k <= list.length; k++) redeclared.push([name, k]);
      if (redeclared.length > 0) {
        compared += compareAll('goRedeclared', t, kernelRedeclared(kernel(), t, redeclared), refRedeclared(R, t, redeclared), bad);
      }
      for (const name of names) {
        const queries = localQueries(name, t);
        compared += compareAll('goLocalDecl', t, kernelLocalDecl(kernel(), t, queries), refLocalDecl(R, t, queries), bad);
      }
    }
    expect(bad).toEqual([]);
    console.info(`the lookups of a name: ${LOOKUP_WRITTEN.length} written texts, ${compared} answers compared`);
    expect(compared).toBeGreaterThan(LOOKUP_WRITTEN.length * 10);
  }, 120_000);

  it('goLocalDecl gives the reference answer for a NaN column and for a column of -1, at every token start of two written texts', () => {
    const bad: string[] = [];
    let compared = 0;
    for (const t of [LOOKUP_WRITTEN[0]!, LOOKUP_WRITTEN[5]!]) {
      const starts = lineStartsOf(t);
      const tokens: Array<[number, number]> = [];
      for (let k = 0; k < t.length; k++) if (t[k] !== ' ' && t[k] !== '\t') tokens.push(placeOf(starts, k));
      for (const name of namesOfLookups(t)) {
        const queries: Array<[string, number, number]> = [];
        for (const [line] of tokens) {
          queries.push([name, line, NaN], [name, line, -1]);
        }
        compared += compareAll('goLocalDecl', t, kernelLocalDecl(kernel(), t, queries), refLocalDecl(R, t, queries), bad);
      }
    }
    expect(bad).toEqual([]);
    console.info(`goLocalDecl with a NaN column and a column of -1: ${compared} answers compared`);
    expect(compared).toBeGreaterThan(0);
  }, 120_000);

  it('the lookups of a name give the reference answer on 3,000 random texts of one to forty tokens, at every token start, for every name, at every position', () => {
    const rand = rng(20261218);
    const texts: string[] = Array.from({ length: 3000 }, () => randomText(rand, 1 + Math.floor(rand() * 40)));
    const bad: string[] = [];
    let compared = 0;
    for (const t of texts) {
      const names = namesOfLookups(t);
      compared += compareAll('goScopesOf', t, kernelScopesOf(kernel(), t, names), refScopesOf(R, t, names), bad);
      const redeclared: Array<[string, number]> = [];
      for (const [name, list] of R.readGoScopes(t).decls) for (let k = 0; k <= list.length; k++) redeclared.push([name, k]);
      if (redeclared.length > 0) {
        compared += compareAll('goRedeclared', t, kernelRedeclared(kernel(), t, redeclared), refRedeclared(R, t, redeclared), bad);
      }
      for (const name of names) {
        const queries = localQueries(name, t);
        compared += compareAll('goLocalDecl', t, kernelLocalDecl(kernel(), t, queries), refLocalDecl(R, t, queries), bad);
      }
    }
    expect(bad).toEqual([]);
    console.info(`the lookups of a name: 3,000 random texts, ${compared} answers compared`);
    expect(compared).toBeGreaterThan(3000);
  }, 600_000);

  // The growth of the lookups of one name. Before the lookups read a sorted list (each question scanned the
  // name's scopes, and there are as many scopes as functions), the three shapes below took 27.4, 36.4 and 55.2 ms
  // at 250 thousand units and 399.1, 512.0 and 771.8 ms at one million on the machine that measured them: about
  // fourteen times for each step of four. Each question is now a search of a sorted list, so the step is about
  // four. Measured in the test the same way as the index's growth above: the least of three readings at each
  // size, a step of ten or more measured again up to six times, and the largest size's least under ten seconds;
  // the port alone is timed, and the reference is held to a 4,000-unit copy.
  const LOOKUP_SIZES = [250_000, 1_000_000, 4_000_000];
  const growthOfLookups = (shape: string, name: string): void => {
    const make: (n: number) => string = GO_SHAPES[shape];
    expect(make, shape).toBeTypeOf('function');
    const small = make(4_000).slice(0, 4_000);
    const smallQueries = dotQueries(small, name);
    expect(smallQueries.length, shape).toBeGreaterThan(0);
    const bad: string[] = [];
    expect(compareAll('goLocalDecl', small, kernelLocalDecl(kernel(), small, smallQueries), refLocalDecl(R, small, smallQueries), bad), shape).toBe(smallQueries.length);
    expect(bad, shape).toEqual([]);
    const frames = LOOKUP_SIZES.map((n) => {
      const text = make(n).slice(0, n);
      return frameLocal(text, dotQueries(text, name));
    });
    const reads: number[][] = LOOKUP_SIZES.map(() => []);
    const measure = (i: number): void => {
      reads[i]!.push(kernelTime(kernel(), 'goLocalDecl', frames[i]!));
    };
    const least = (xs: number[]): number => Math.min(...xs);
    const ratio = (i: number): number => least(reads[i]!) / Math.max(least(reads[i - 1]!), 5);
    const shown = (i: number): string => reads[i]!.map((x) => x.toFixed(1)).join(', ');
    for (let i = 0; i < LOOKUP_SIZES.length; i++) {
      for (let k = 0; k < 3; k++) measure(i);
      if (i === 0) continue;
      for (let again = 0; again < 6 && ratio(i) >= 10; again++) {
        measure(i - 1);
        measure(i);
      }
      expect(ratio(i), `${shape}: goLocalDecl ${shown(i - 1)} ms, then ${shown(i)} ms at ${LOOKUP_SIZES[i]} units`).toBeLessThan(10);
    }
    const last = LOOKUP_SIZES.length - 1;
    expect(least(reads[last]!), `${shape}: ${LOOKUP_SIZES[last]} units in ${shown(last)} ms`).toBeLessThan(10_000);
  };

  it('the lookups of a name declared by every function of a text grow in proportion to the text, from 250 thousand to 4 million units', () => {
    growthOfLookups('functions that each declare b and call it', 'b');
  }, 120_000);

  it('the lookups of a parameter named by every function of a text grow in proportion to the text, from 250 thousand to 4 million units', () => {
    growthOfLookups('functions that each take t and call it', 't');
  }, 120_000);

  it('the lookups of a parameter of many closures in one function grow in proportion to the text, from 250 thousand to 4 million units', () => {
    growthOfLookups('one function of t.Run closures', 't');
  }, 120_000);
});
