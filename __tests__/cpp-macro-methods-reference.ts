/**
 * The C++ macro-method pass's functions as the reference defines them, the
 * module-local ones included (`cppMacroMethods`, the scanners, the patterns),
 * for the parity tests of the kernel's port (kernel-preparse-parity.test.ts).
 *
 * `src/extraction/languages/cpp-macro-methods.ts` is read as it is,
 * transpiled, and run as an instance of its own with one line appended that
 * exports those functions: the reference's own text, unchanged. Its imports
 * are the engine's own modules.
 */

import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import * as helpers from '../src/extraction/tree-sitter-helpers';
import * as cCpp from '../src/extraction/languages/c-cpp';
import * as braceScopes from '../src/extraction/languages/cpp-brace-scopes';
import * as utils from '../src/utils';
import type { Edge, Node } from '../src/types';

const SOURCE = path.join(__dirname, '..', 'src', 'extraction', 'languages', 'cpp-macro-methods.ts');

const INTERNALS = [
  'METHOD_MACRO_CANDIDATE',
  'mayDefineCppMacroMethods',
  'appendCppMacroMethods',
  'cppMacroMethods',
  'composeQualifiedName',
  'cppTypeText',
  'matching',
  'quotedEnd',
  'skipBlank',
  'wordEnd',
  'qualifiedCallableAt',
  'bodyOpenAfter',
  'cppDefinitionHeads',
  'liveMacro',
  'expandCppMacro',
  'cppMacroDirectives',
  'cppMacroInvocations',
  'withoutComments',
  'withoutLineComment',
  'skipBlankAndComments',
  'cppCodeScan',
] as const;

export interface CppMacro {
  name: string;
  params: string[];
  body: string;
  at: number;
}

export interface CppDefinitionHead {
  receiver: string;
  name: string;
  returnText: string;
  head: string;
}

/** What the copy exports: the module's functions, the local ones included. */
export interface CppMacroMethodsReference {
  METHOD_MACRO_CANDIDATE: RegExp;
  mayDefineCppMacroMethods: (source: string) => boolean;
  cppMacroMethods: (
    filePath: string,
    source: string,
    preParse: (source: string) => string,
    nodes: readonly Node[]
  ) => { nodes: Node[]; edges: Edge[] };
  composeQualifiedName: (prefix: readonly string[], receiver: string, name: string) => string;
  cppTypeText: (returnText: string) => string;
  matching: (text: string, from: number, open: string, close: string) => number;
  quotedEnd: (text: string, i: number) => number;
  skipBlank: (text: string, i: number) => number;
  wordEnd: (text: string, i: number) => number;
  qualifiedCallableAt: (text: string, i: number) => { segments: string[]; open: number } | null;
  bodyOpenAfter: (text: string, i: number) => number;
  cppDefinitionHeads: (text: string) => CppDefinitionHead[];
  expandCppMacro: (macro: CppMacro, args: string[]) => string | null;
  cppMacroDirectives: (source: string) => { macros: CppMacro[]; undefs: Array<{ name: string; at: number }> };
  cppMacroInvocations: (source: string, names: ReadonlySet<string>) => Array<{ name: string; at: number; end: number; args: string[] }>;
  withoutComments: (text: string) => string;
  withoutLineComment: (text: string) => string;
  skipBlankAndComments: (source: string, i: number) => number;
  cppCodeScan: (
    source: string,
    names: ReadonlySet<string> | null
  ) => { directives: Array<{ at: number; text: string }>; words: Array<{ name: string; at: number; end: number }> };
}

let loaded: CppMacroMethodsReference | null = null;

/** The reference's functions of the pass (one instance per test process). */
export function cppMacroMethodsReference(): CppMacroMethodsReference {
  if (loaded) return loaded;
  const text = `${fs.readFileSync(SOURCE, 'utf8')}\nexport const __internals = { ${INTERNALS.join(', ')} };\n`;
  const js = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const modules: Record<string, unknown> = {
    '../tree-sitter-helpers': helpers,
    './c-cpp': cCpp,
    './cpp-brace-scopes': braceScopes,
    '../../utils': utils,
    '../../types': {},
  };
  const requireFor = (id: string): unknown => {
    if (id in modules) return modules[id];
    throw new Error(`cpp-macro-methods-reference: unexpected import ${id}`);
  };
  new Function('exports', 'require', 'module', js)(mod.exports, requireFor, mod);
  loaded = mod.exports.__internals as CppMacroMethodsReference;
  return loaded;
}
