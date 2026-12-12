/**
 * The Objective-C++ split and reader as the reference defines them, their
 * module-local functions included, for the parity tests of the kernel's port
 * (kernel-preparse-parity.test.ts, section 3m).
 *
 * `src/extraction/languages/objcpp.ts` and `src/extraction/objcpp-extractor.ts`
 * are read as they are, transpiled, and run as second instances of the
 * modules with one line appended to each that exports their module-local
 * functions (`placeholder`, `directiveEnd`, `directiveName`, `groupEnd`,
 * `OPERATOR_NAME`; `checkCppPass`, `lineStartsOf`, `lastStartingBefore`): the
 * reference's own text, unchanged. Their imports are the real modules. The
 * split's first test is written inline in `splitObjcpp`: it is read out of
 * the module's text and compiled alone (`FIRST_TEST`), and a test holds it to
 * the split's own answer.
 */

import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import * as braceScopes from '../src/extraction/languages/cpp-brace-scopes';
import type { ExtractionResult, Language } from '../src/types';

const LANGUAGES = path.join(__dirname, '..', 'src', 'extraction', 'languages');
const SPLIT = path.join(LANGUAGES, 'objcpp.ts');
const READER = path.join(__dirname, '..', 'src', 'extraction', 'objcpp-extractor.ts');

export interface ObjcppItem {
  start: number;
  end: number;
  bodyEnd: number;
  bare: boolean;
}
export interface ObjcppParts {
  cpp: string;
  sends: string | null;
  items: ObjcppItem[];
  spans: Array<[number, number]>;
}

export interface ObjcppReference {
  splitObjcpp: (source: string, exclude?: ReadonlySet<number>) => ObjcppParts | null;
  withoutObjcppItems: (source: string, items: readonly ObjcppItem[]) => string;
  placeholder: (text: string) => string;
  directiveEnd: (source: string, i: number) => number;
  directiveName: (source: string, i: number) => string;
  groupEnd: (source: string, i: number, open: number, close: number) => number;
  OPERATOR_NAME: RegExp;
  extractObjcpp: (filePath: string, source: string, run: (text: string, language: Language) => ExtractionResult) => ExtractionResult | null;
  checkCppPass: (
    cpp: ExtractionResult,
    parts: ObjcppParts,
    offsetOf: (line: number, column: number) => number
  ) => { misread: Set<number>; found: Uint32Array } | null;
  lineStartsOf: (source: string) => number[];
  lastStartingBefore: (starts: ArrayLike<number>, offset: number) => number;
  /** `splitObjcpp`'s first test, read out of the module's text. */
  FIRST_TEST: RegExp;
}

function load(file: string, append: string, modules: Record<string, unknown>): Record<string, unknown> {
  const text = `${fs.readFileSync(file, 'utf8')}\n${append}\n`;
  const js = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const requireFor = (id: string): unknown => {
    if (id in modules) return modules[id];
    throw new Error(`objcpp-reference: unexpected import ${id} in ${path.basename(file)}`);
  };
  new Function('exports', 'require', 'module', js)(mod.exports, requireFor, mod);
  return mod.exports;
}

let loaded: ObjcppReference | null = null;

/** The reference's Objective-C++ functions (one instance per test process). */
export function objcppReference(): ObjcppReference {
  if (loaded) return loaded;
  const split = load(SPLIT, 'export const __internals = { placeholder, directiveEnd, directiveName, groupEnd, OPERATOR_NAME };', {
    './cpp-brace-scopes': braceScopes,
  });
  const reader = load(READER, 'export const __internals = { checkCppPass, lineStartsOf, lastStartingBefore };', {
    './languages/cpp-brace-scopes': braceScopes,
    './languages/objcpp': split,
  });
  const source = fs.readFileSync(SPLIT, 'utf8');
  const m = /if \(!(\/.*\/)\.test\(source\)\) \{/.exec(source);
  if (!m) throw new Error("objcpp-reference: splitObjcpp's first test was not found in objcpp.ts");
  const literal = m[1]!;
  const FIRST_TEST = new RegExp(literal.slice(1, literal.lastIndexOf('/')), literal.slice(literal.lastIndexOf('/') + 1));
  loaded = {
    splitObjcpp: split.splitObjcpp as ObjcppReference['splitObjcpp'],
    withoutObjcppItems: split.withoutObjcppItems as ObjcppReference['withoutObjcppItems'],
    ...(split.__internals as Pick<ObjcppReference, 'placeholder' | 'directiveEnd' | 'directiveName' | 'groupEnd' | 'OPERATOR_NAME'>),
    extractObjcpp: reader.extractObjcpp as ObjcppReference['extractObjcpp'],
    ...(reader.__internals as Pick<ObjcppReference, 'checkCppPass' | 'lineStartsOf' | 'lastStartingBefore'>),
    FIRST_TEST,
  };
  return loaded;
}
