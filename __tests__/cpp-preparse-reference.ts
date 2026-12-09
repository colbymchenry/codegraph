/**
 * The C++ pre-parse hook's functions as the reference defines them, the
 * module-local ones included (`preParseCppSource`, `normalizeCppComInterfaces`,
 * `maskCppCode`, the scanners), and its `maskCppCode` memo (`cppMaskMemo`),
 * for the parity tests of the kernel's port (kernel-preparse-parity.test.ts).
 *
 * `src/extraction/languages/c-cpp.ts` is read as it is, transpiled, and run
 * as an instance of its own with one line appended that exports those
 * functions and reads and sets the memo: the reference's own text, unchanged.
 * Each function can so be run with the memo the composition gives it (a span
 * pass takes its mask from the memo when it is handed the memo's text).
 */

import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import * as helpers from '../src/extraction/tree-sitter-helpers';

const SOURCE = path.join(__dirname, '..', 'src', 'extraction', 'languages', 'c-cpp.ts');

const INTERNALS = [
  'maskCppCode',
  'restoreDirectiveLines',
  'looksLikeCudaSource',
  'preParseCppSource',
  'normalizeCppComInterfaces',
  'skipCppSpace',
  'skipCppAngleArgs',
  'closesParameterList',
  'followsDeclaredName',
] as const;

type Text = (source: string) => string;
interface Memo { source: string; code: string }

/** What the copy exports: every export of c-cpp.ts, the internals above, and the memo. */
export interface CppPreParseReference {
  [name: string]: unknown;
  maskCppRawStrings: (source: string) => { source: string; restore: (blanked: string) => string };
  rewriteFoundationEnumMacros: Text;
  rewriteCppAccessMacros: Text;
  flattenMidStatementConditionals: Text;
  blankCppExportMacros: Text;
  blankCppInlineMacros: Text;
  blankCppApiPrefixMacros: Text;
  blankCppInlineAnnotationMacros: Text;
  blankCppPointerAnnotationMacros: Text;
  blankCppTrailingAttributeMacros: Text;
  blankCppDeclaratorAttributeMacros: Text;
  blankCppAnnotationMacroCalls: (source: string, options?: { keepCReturnTypes?: boolean }) => string;
  blankCLeadingAttrMacros: Text;
  blankCppLeadingAttributeMacros: Text;
  blankLoneMacroLines: Text;
  blankMetalAttributes: Text;
  blankCudaConstructs: Text;
  __internals: {
    maskCppCode: Text;
    restoreDirectiveLines: (original: string, blanked: string) => string;
    looksLikeCudaSource: (source: string) => boolean;
    preParseCppSource: (source: string, filePath?: string) => string;
    normalizeCppComInterfaces: Text;
    skipCppSpace: (code: string, i: number) => number;
    skipCppAngleArgs: (code: string, open: number) => number;
    closesParameterList: (code: string, close: number) => boolean;
    followsDeclaredName: (code: string, last: number) => boolean;
  };
  __memo: { get: () => Memo | null; set: (m: Memo | null) => void };
}

let loaded: CppPreParseReference | null = null;

/** The reference's C++ functions (one instance per test process). */
export function cppPreParseReference(): CppPreParseReference {
  if (loaded) return loaded;
  const text =
    `${fs.readFileSync(SOURCE, 'utf8')}\nexport const __internals = { ${INTERNALS.join(', ')} };\n` +
    'export const __memo = { get: () => cppMaskMemo, set: (m: typeof cppMaskMemo) => { cppMaskMemo = m; } };\n';
  const js = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const requireFor = (id: string): unknown => {
    if (id === '../tree-sitter-helpers') return helpers;
    throw new Error(`cpp-preparse-reference: unexpected import ${id}`);
  };
  new Function('exports', 'require', 'module', js)(mod.exports, requireFor, mod);
  loaded = mod.exports as unknown as CppPreParseReference;
  return loaded;
}

/** The five passes that take their mask from the memo and hand a blanked one on. */
export const CPP_SPAN_STEPS: ReadonlySet<string> = new Set([
  'blank_cpp_export_macros',
  'blank_cpp_pointer_annotation_macros',
  'blank_cpp_trailing_attribute_macros',
  'blank_cpp_declarator_attribute_macros',
  'blank_cpp_leading_attribute_macros',
]);

/** Each function of the composition by the kernel's step name, as the reference runs it alone. */
export function cppReferenceFunction(name: string): Text {
  const r = cppPreParseReference();
  const fns: Record<string, Text> = {
    rewrite_foundation_enum_macros: r.rewriteFoundationEnumMacros,
    rewrite_cpp_access_macros: r.rewriteCppAccessMacros,
    flatten_mid_statement_conditionals: r.flattenMidStatementConditionals,
    normalize_cpp_com_interfaces: r.__internals.normalizeCppComInterfaces,
    blank_cpp_export_macros: r.blankCppExportMacros,
    blank_cpp_inline_macros: r.blankCppInlineMacros,
    blank_cpp_api_prefix_macros: r.blankCppApiPrefixMacros,
    blank_cpp_inline_annotation_macros: r.blankCppInlineAnnotationMacros,
    blank_cpp_pointer_annotation_macros: r.blankCppPointerAnnotationMacros,
    blank_cpp_trailing_attribute_macros: r.blankCppTrailingAttributeMacros,
    blank_cpp_declarator_attribute_macros: r.blankCppDeclaratorAttributeMacros,
    blank_cpp_annotation_macro_calls: (t) => r.blankCppAnnotationMacroCalls(t),
    blank_c_leading_attr_macros: r.blankCLeadingAttrMacros,
    blank_cpp_leading_attribute_macros: r.blankCppLeadingAttributeMacros,
    blank_lone_macro_lines: (t) => r.blankLoneMacroLines(t),
    blank_metal_attributes: r.blankMetalAttributes,
    blank_cuda_constructs: r.blankCudaConstructs,
  };
  const fn = fns[name];
  if (!fn) throw new Error(`no reference step ${name}`);
  return fn;
}

/** The composition's steps in order, from the inside out (after the first three rewrites). */
export const CPP_COMPOSITION = [
  'normalize_cpp_com_interfaces',
  'blank_cpp_export_macros',
  'blank_cpp_inline_macros',
  'blank_cpp_api_prefix_macros',
  'blank_cpp_inline_annotation_macros',
  'blank_cpp_pointer_annotation_macros',
  'blank_cpp_trailing_attribute_macros',
  'blank_cpp_declarator_attribute_macros',
  'blank_cpp_annotation_macro_calls',
  'blank_c_leading_attr_macros',
  'blank_cpp_leading_attribute_macros',
  'blank_lone_macro_lines',
] as const;

/**
 * The input each function of `preParseCppSource` is given for `source` at
 * `filePath`, in order, computed with the reference's functions on a fresh
 * memo: `[step name, input, arg, memo]`, `memo` the mask the reference's
 * `maskCppCode` would return for that input (`''` for none). The restores
 * take their second text as `arg`. Returns the hook's text too.
 */
export function cppCompositionInputs(source: string, filePath: string): { steps: Array<[string, string, string, string]>; result: string } {
  const r = cppPreParseReference();
  const i = r.__internals;
  r.__memo.set(null);
  const steps: Array<[string, string, string, string]> = [['mask_cpp_raw_strings', source, '', '']];
  const raw = r.maskCppRawStrings(source);
  let t = raw.source;
  const memoOf = (x: string): string => {
    const m = r.__memo.get();
    return m && m.source === x ? m.code : '';
  };
  for (const name of ['rewrite_foundation_enum_macros', 'rewrite_cpp_access_macros', 'flatten_mid_statement_conditionals']) {
    steps.push([name, t, '', memoOf(t)]);
    t = cppReferenceFunction(name)(t);
  }
  const s0 = t;
  for (const name of CPP_COMPOSITION) {
    steps.push([name, t, '', memoOf(t)]);
    t = cppReferenceFunction(name)(t);
  }
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.metal')) {
    steps.push(['blank_metal_attributes', t, '', '']);
    t = r.blankMetalAttributes(t);
  } else if (lower.endsWith('.cu') || lower.endsWith('.cuh') || i.looksLikeCudaSource(s0)) {
    steps.push(['blank_cuda_constructs', t, '', '']);
    t = r.blankCudaConstructs(t);
  }
  steps.push(['restore_directive_lines', s0, t, '']);
  t = i.restoreDirectiveLines(s0, t);
  steps.push(['mask_cpp_raw_strings_restore', source, t, '']);
  r.__memo.set(null);
  return { steps, result: raw.restore(t) };
}

/**
 * One function alone as the reference runs it, with the memo holding `memo`
 * for `input` (or empty): its text, and for a span pass the mask the memo
 * then holds for that text (`null` for none).
 */
export function cppReferenceStep(name: string, input: string, arg: string, memo: string): { text: string; memo: string | null } {
  const r = cppPreParseReference();
  const i = r.__internals;
  if (name === 'mask_cpp_raw_strings') return { text: r.maskCppRawStrings(input).source, memo: null };
  if (name === 'mask_cpp_raw_strings_restore') return { text: r.maskCppRawStrings(input).restore(arg), memo: null };
  if (name === 'restore_directive_lines') return { text: i.restoreDirectiveLines(input, arg), memo: null };
  r.__memo.set(memo ? { source: input, code: memo } : null);
  const text = cppReferenceFunction(name)(input);
  const m = r.__memo.get();
  r.__memo.set(null);
  return { text, memo: m && m.source === text ? m.code : null };
}
