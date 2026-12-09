/**
 * The C pre-parse hook's functions as the reference defines them, the
 * module-local ones included (`maskCppCode`, `restoreDirectiveLines`,
 * `looksLikeCudaSource`, `cStatementLines`, `preParseCSource`, …), for the
 * parity tests of the kernel's port (kernel-preparse-parity.test.ts).
 *
 * `src/extraction/languages/c-cpp.ts` is read as it is, transpiled, and run
 * as a second instance of the module with one line appended that exports
 * those functions: the reference's own text, unchanged, with a memo of its
 * own (`cppMaskMemo`). Its one import (`../tree-sitter-helpers`) is the real
 * module. `exportedAgree` is checked by the tests: this instance's
 * `preParseCSource` writes what `EXTRACTORS.c.preParse` writes.
 */

import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import * as helpers from '../src/extraction/tree-sitter-helpers';

const SOURCE = path.join(__dirname, '..', 'src', 'extraction', 'languages', 'c-cpp.ts');

/** Module-local functions of c-cpp.ts the tests call. */
const INTERNALS = [
  'maskCppCode',
  'maskCppCommentsAndLiterals',
  'restoreDirectiveLines',
  'looksLikeCudaSource',
  'cStatementLines',
  'preParseCSource',
  'blankCppSpans',
] as const;

/** What the copy exports: every export of c-cpp.ts and the internals above. */
export interface CPreParseReference {
  [name: string]: unknown;
  maskCppRawStrings: (source: string) => { source: string; restore: (blanked: string) => string };
  rewriteFoundationEnumMacros: (source: string) => string;
  blankCCplusplusGuardBodies: (source: string) => string;
  blankCKernelAnnotations: (source: string) => string;
  blankCDesignatedMacroArgs: (source: string) => string;
  blankCSandwichedAnnotations: (source: string) => string;
  blankCAutoInference: (source: string) => string;
  blankCParameterizedAnnotationMacros: (source: string) => string;
  blankCTypeKeywordArgs: (source: string) => string;
  blankCVaArgQualifiedTypeArgs: (source: string) => string;
  blankCFileScopePrefixedDeclMacros: (source: string) => string;
  rewriteCPrefixedDeclMacroInitializers: (source: string) => string;
  blankCppAnnotationMacroCalls: (source: string, options?: { keepCReturnTypes?: boolean }) => string;
  blankCTrailingParamAttrMacros: (source: string) => string;
  blankCStatementMacroCalls: (source: string) => string;
  blankLoneMacroLines: (source: string, rules?: unknown) => string;
  OBJC_LONE_MACROS: unknown;
  blankCLeadingAttrMacros: (source: string) => string;
  blankCudaConstructs: (source: string) => string;
  blankCNamedVariadicDefineDots: (source: string) => string;
  blankCUnbalancedConditionalBranches: (source: string) => string;
  __internals: {
    maskCppCode: (source: string) => string;
    maskCppCommentsAndLiterals: (source: string) => string;
    restoreDirectiveLines: (original: string, blanked: string) => string;
    looksLikeCudaSource: (source: string) => boolean;
    cStatementLines: (code: string) => boolean[];
    preParseCSource: (source: string) => string;
    blankCppSpans: (source: string, spans: ReadonlyArray<readonly [number, number]>, code?: string) => string;
  };
}

let loaded: CPreParseReference | null = null;

/** The reference's C functions (one instance per test process). */
export function cPreParseReference(): CPreParseReference {
  if (loaded) return loaded;
  const text = `${fs.readFileSync(SOURCE, 'utf8')}\nexport const __internals = { ${INTERNALS.join(', ')} };\n`;
  const js = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const requireFor = (id: string): unknown => {
    if (id === '../tree-sitter-helpers') return helpers;
    throw new Error(`c-preparse-reference: unexpected import ${id}`);
  };
  new Function('exports', 'require', 'module', js)(mod.exports, requireFor, mod);
  loaded = mod.exports as unknown as CPreParseReference;
  return loaded;
}

/**
 * Each function of the composition by the kernel's step name, as the
 * reference runs it alone (`arg` as `debugPreParseStep` takes it).
 */
export function referenceStep(name: string, text: string, arg = ''): string | boolean | Array<boolean | null> {
  const r = cPreParseReference();
  const i = r.__internals;
  switch (name) {
    case 'mask_cpp_raw_strings': return r.maskCppRawStrings(text).source;
    case 'mask_cpp_raw_strings_restore': return r.maskCppRawStrings(text).restore(arg);
    case 'mask_cpp_code': return i.maskCppCode(text);
    case 'mask_cpp_comments_and_literals': return i.maskCppCommentsAndLiterals(text);
    case 'c_statement_lines': return Array.from(i.cStatementLines(text), (b) => (b === undefined ? null : b));
    case 'rewrite_foundation_enum_macros': return r.rewriteFoundationEnumMacros(text);
    case 'blank_c_cplusplus_guard_bodies': return r.blankCCplusplusGuardBodies(text);
    case 'blank_c_kernel_annotations': return r.blankCKernelAnnotations(text);
    case 'blank_c_designated_macro_args': return r.blankCDesignatedMacroArgs(text);
    case 'blank_c_sandwiched_annotations': return r.blankCSandwichedAnnotations(text);
    case 'blank_c_auto_inference': return r.blankCAutoInference(text);
    case 'blank_c_parameterized_annotation_macros': return r.blankCParameterizedAnnotationMacros(text);
    case 'blank_c_type_keyword_args': return r.blankCTypeKeywordArgs(text);
    case 'blank_c_va_arg_qualified_type_args': return r.blankCVaArgQualifiedTypeArgs(text);
    case 'blank_c_file_scope_prefixed_decl_macros': return r.blankCFileScopePrefixedDeclMacros(text);
    case 'rewrite_c_prefixed_decl_macro_initializers': return r.rewriteCPrefixedDeclMacroInitializers(text);
    case 'blank_cpp_annotation_macro_calls': return r.blankCppAnnotationMacroCalls(text, { keepCReturnTypes: arg === 'keep' });
    case 'blank_c_trailing_param_attr_macros': return r.blankCTrailingParamAttrMacros(text);
    case 'blank_c_statement_macro_calls': return r.blankCStatementMacroCalls(text);
    case 'blank_lone_macro_lines': return arg === 'objc' ? r.blankLoneMacroLines(text, r.OBJC_LONE_MACROS) : r.blankLoneMacroLines(text);
    case 'blank_c_leading_attr_macros': return r.blankCLeadingAttrMacros(text);
    case 'looks_like_cuda_source': return i.looksLikeCudaSource(text);
    case 'blank_cuda_constructs': return r.blankCudaConstructs(text);
    case 'restore_directive_lines': return i.restoreDirectiveLines(text, arg);
    case 'blank_c_named_variadic_define_dots': return r.blankCNamedVariadicDefineDots(text);
    case 'blank_c_unbalanced_conditional_branches': return r.blankCUnbalancedConditionalBranches(text);
    case 'pre_parse_c_source':
    case 'pre_parse_c_source_wide':
    case 'pre_parse_c_source_fresh_masks':
      return i.preParseCSource(text);
    default: throw new Error(`no reference step ${name}`);
  }
}

/** The steps of the composition, in its order, with the input each is given (`preParseCSource`'s trace). */
export const C_COMPOSITION = [
  'rewrite_foundation_enum_macros',
  'blank_c_cplusplus_guard_bodies',
  'blank_c_kernel_annotations',
  'blank_c_designated_macro_args',
  'blank_c_sandwiched_annotations',
  'blank_c_auto_inference',
  'blank_c_parameterized_annotation_macros',
  'blank_c_type_keyword_args',
  'blank_c_va_arg_qualified_type_args',
  'blank_c_file_scope_prefixed_decl_macros',
  'rewrite_c_prefixed_decl_macro_initializers',
  'blank_cpp_annotation_macro_calls',
  'blank_c_trailing_param_attr_macros',
  'blank_c_statement_macro_calls',
  'blank_lone_macro_lines',
  'blank_c_leading_attr_macros',
] as const;

/**
 * The input each function of the composition is given for `source`, in
 * order, computed with the reference's functions: `[step name, input, arg]`.
 * The CUDA blank, the directive restore and the two passes after it are
 * included (the last with the text the restore wrote).
 */
export function compositionInputs(source: string): Array<[string, string, string]> {
  const r = cPreParseReference();
  const out: Array<[string, string, string]> = [['mask_cpp_raw_strings', source, '']];
  const raw = r.maskCppRawStrings(source);
  let text = raw.source;
  out.push(['rewrite_foundation_enum_macros', text, '']);
  text = r.rewriteFoundationEnumMacros(text);
  const s0 = text;
  for (const name of C_COMPOSITION.slice(1)) {
    const arg = name === 'blank_cpp_annotation_macro_calls' ? 'keep' : '';
    out.push([name, text, arg]);
    text = referenceStep(name, text, arg) as string;
  }
  out.push(['looks_like_cuda_source', text, '']);
  if (r.__internals.looksLikeCudaSource(text)) {
    out.push(['blank_cuda_constructs', text, '']);
    text = r.blankCudaConstructs(text);
  }
  out.push(['restore_directive_lines', s0, text]);
  text = r.__internals.restoreDirectiveLines(s0, text);
  out.push(['blank_c_named_variadic_define_dots', text, '']);
  text = r.blankCNamedVariadicDefineDots(text);
  out.push(['blank_c_unbalanced_conditional_branches', text, '']);
  text = r.blankCUnbalancedConditionalBranches(text);
  out.push(['mask_cpp_raw_strings_restore', source, text]);
  return out;
}
