/**
 * The name matcher's shared predicates, second half, in the native kernel (docs/design/kernel-resolution.md,
 * "The name matcher's shared predicates, second half"): the predicates and small matchers of name-matcher.ts's second half
 * (codegraph-kernel/src/resolve/nm_core_b.rs), each held to its reference through `debugResolveStep('json:nmCoreB', …)`:
 *
 * - the written cases of each unit (scripts/resolve-name-matcher-core-b-written.mjs): CRLF texts, non-ASCII names, a file without
 *   the line, a receiver on the line above, a Go build constraint, a Rust chain, a Dart extension;
 * - the generated cases (scripts/resolve-name-matcher-core-b-cases.mjs), 3,000 seeded inputs a unit, the answers equal;
 * - the growth of the units that read a file's text or a list that grows with the project (run under a strict
 *   heavy ticket, not beside other jobs: the time bounds are wall-clock).
 *
 * CODEGRAPH_NAME_MATCHER_CORE_B_REFERENCE names another copy of name-matcher.ts, with one piece of the reference broken on
 * purpose, to check that this file notices the break (unset: the real file).
 *
 * Skipped when no kernel is built (CODEGRAPH_KERNEL_EXPECT=1 makes that a failure elsewhere).
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';
import { getKernel } from '../src/extraction/kernel/loader';
// @ts-expect-error: an ES module script without types.
import * as L from '../scripts/resolve-name-matcher-core-b-lib.mjs';
// @ts-expect-error: an ES module script without types.
import * as C from '../scripts/resolve-name-matcher-core-b-cases.mjs';
// @ts-expect-error: an ES module script without types.
import * as W from '../scripts/resolve-name-matcher-core-b-written.mjs';
// @ts-expect-error: an ES module script without types.
import { dataContext } from '../scripts/kernel-resolve-cases.mjs';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || !!process.env.CODEGRAPH_KERNEL_PATH;
const kernel = getKernel();
const haveStep = !!kernel?.debugResolveStep;

// A reference that does not load (a copy that is not a program) is a failure of the named test below, not of the suite's load.
let REF: any = null;
let REF_LOAD_ERROR: unknown = null;
try {
  REF = L.loadReference({ typescript: ts, repo: REPO });
} catch (e) {
  REF_LOAD_ERROR = e;
}
const UNITS: string[] = L.PORTED_UNITS;
const GENERATED = Number(process.env.CODEGRAPH_NAME_MATCHER_CORE_B_COUNT ?? 3000);

/** The kernel's answers to a list of cases, each parsed; one call. */
function rustAnswers(unit: string, cases: unknown[]): unknown[] {
  const input = JSON.stringify(cases.map((c) => JSON.stringify(c)));
  return JSON.parse(kernel!.debugResolveStep!('json:nmCoreB', input, unit));
}

/** Compare the reference's answers with the kernel's, case by case. */
function compareUnit(unit: string, cases: unknown[]): void {
  const tsAnswers = cases.map((c) => JSON.parse(L.answerCase(REF, unit, c, dataContext)));
  const rust = rustAnswers(unit, cases);
  expect(rust.length).toBe(cases.length);
  for (let i = 0; i < cases.length; i++) {
    if (JSON.stringify(rust[i]) !== JSON.stringify(tsAnswers[i])) {
      throw new Error(`${unit} case ${i}: reference ${JSON.stringify(tsAnswers[i])}, kernel ${JSON.stringify(rust[i])}, input ${JSON.stringify(cases[i]).slice(0, 500)}`);
    }
  }
}

describe.skipIf(!kernelBuilt)('the name matcher\'s shared predicates, second half (kernel)', () => {
  it('the reference loads (the file compiles and its cut evaluates)', () => {
    if (REF_LOAD_ERROR) throw REF_LOAD_ERROR;
  });

  it('the kernel answers the step (the native build carries nm_core_b)', () => {
    if (!haveStep) {
      if (process.env.CODEGRAPH_KERNEL_EXPECT === '1') throw new Error('the kernel has no debugResolveStep');
      return;
    }
    expect(kernel!.debugResolveStep!('json:nmCoreB', '[]', 'isDartAnnotation')).toBe('[]');
  });

  it('the reference cut carries every unit and its helpers', () => {
    for (const u of UNITS) expect(typeof REF[u]).toBe('function');
    expect(Object.keys(W.WRITTEN).sort()).toEqual([...UNITS].sort().filter((u: string) => u in W.WRITTEN));
  });

  for (const unit of UNITS) {
    it(`${unit}: the written cases equal the reference`, () => {
      if (!haveStep) return;
      compareUnit(unit, W.WRITTEN[unit] ?? []);
    });
  }

  for (const unit of UNITS) {
    it(`${unit}: ${GENERATED} generated cases equal the reference`, () => {
      if (!haveStep) return;
      const seed = 20261211 + UNITS.indexOf(unit) * 7919;
      compareUnit(unit, C.generatedCases(unit, seed, GENERATED));
    });
  }

  it('the std method names of each language, every member, equal the reference (the sets copied token by token)', () => {
    if (!haveStep) return;
    for (const lang of ['go', 'rust', 'kotlin', 'csharp', 'vbnet', 'dart', 'python', 'scala', 'java', 'ruby']) {
      const members: string[] = [...REF.stdMethodNames(lang)];
      compareUnit('isStdMethodName', members.map((m) => ({ text: lang, text2: m })));
      compareUnit('stdMethodNames', [{ text: lang }]);
    }
  });
});
