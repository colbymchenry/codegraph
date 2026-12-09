/**
 * The Objective-C pre-parse hook's functions as the reference defines them,
 * the module-local ones of `objc-rn-extern.ts` included
 * (`skipCommentOrLiteral`, `closingParen`, `classNameSpan`, `scanShimBody`),
 * for the parity tests of the kernel's port (kernel-preparse-parity.test.ts).
 *
 * `src/extraction/languages/objc-rn-extern.ts` is read as it is, transpiled,
 * and run as a second instance of the module with one line appended that
 * exports those functions: the reference's own text, unchanged. It has no
 * import. The tests check that this instance's `rewriteRctExternShims`
 * writes what the module's own does. The hook's other two functions are
 * C's (`c-preparse-reference.ts`).
 */

import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';

const SOURCE = path.join(__dirname, '..', 'src', 'extraction', 'languages', 'objc-rn-extern.ts');

/** Module-local functions of objc-rn-extern.ts the tests call. */
const INTERNALS = ['skipCommentOrLiteral', 'closingParen', 'classNameSpan', 'scanShimBody'] as const;

/** What the copy exports: `rewriteRctExternShims` and the internals above. */
export interface ObjcPreParseReference {
  rewriteRctExternShims: (source: string) => string;
  __internals: {
    skipCommentOrLiteral: (source: string, at: number) => number;
    closingParen: (source: string, open: number) => number;
    classNameSpan: (source: string, from: number, to: number, remap: boolean) => [number, number] | null;
    scanShimBody: (source: string, from: number, spans: Array<[number, number]>) => number;
  };
}

let loaded: ObjcPreParseReference | null = null;

/** The reference's Objective-C functions (one instance per test process). */
export function objcPreParseReference(): ObjcPreParseReference {
  if (loaded) return loaded;
  const text = `${fs.readFileSync(SOURCE, 'utf8')}\nexport const __internals = { ${INTERNALS.join(', ')} };\n`;
  const js = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const requireFor = (id: string): unknown => {
    throw new Error(`objc-preparse-reference: unexpected import ${id}`);
  };
  new Function('exports', 'require', 'module', js)(mod.exports, requireFor, mod);
  loaded = mod.exports as unknown as ObjcPreParseReference;
  return loaded;
}

/**
 * One function of `objc-rn-extern.ts` by the kernel's step name, as the
 * reference runs it alone, its answer as `debugPreParseStep` writes it
 * (parsed from JSON): a position, -1, a span or null, `{ end, spans }`, or
 * the text the rewrite wrote. `arg` as the step takes it.
 */
export function objcReferenceStep(name: string, text: string, arg = ''): unknown {
  const r = objcPreParseReference();
  const i = r.__internals;
  switch (name) {
    case 'rewrite_rct_extern_shims': return r.rewriteRctExternShims(text);
    case 'skip_comment_or_literal': return i.skipCommentOrLiteral(text, Number(arg));
    case 'closing_paren': return i.closingParen(text, Number(arg));
    case 'class_name_span': {
      const [from, to, remap] = arg.split(',');
      return i.classNameSpan(text, Number(from), Number(to), remap === 'remap');
    }
    case 'scan_shim_body': {
      const spans: Array<[number, number]> = [];
      const end = i.scanShimBody(text, Number(arg), spans);
      return { end, spans };
    }
    default: throw new Error(`no reference step ${name}`);
  }
}
