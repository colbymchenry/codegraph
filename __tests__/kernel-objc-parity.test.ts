/**
 * Kernel↔wasm Objective-C extraction parity (milestone 1 of the all-Rust
 * engine).
 *
 * Asserts the native walker (codegraph-kernel/src/objc.rs) produces the SAME
 * ExtractionResult as the wasm TreeSitterExtractor — nodes, edges and
 * unresolved refs, full objects, in emission order — over the checked-in
 * torture fixtures: torture.m (every reference branch an Objective-C file
 * exercises — the preParse rewrites through the route point, imports,
 * typedef'd enums/structs/unions/blocks/function pointers, file-scope
 * variables incl. bare declarators and a surrogate pair at the 100-unit
 * signature cut, member type refs, @protocol / @interface / categories /
 * class extensions / @implementation reuse, properties, selectors, return
 * types, message sends and their chains, C calls, fn-refs and the hook's
 * file-scope re-scan, docstrings through `implementation_definition`) and
 * torture-objc.h (an Objective-C header), plus CRLF and BOM variants derived
 * in memory (#1329), JS-whitespace docstring edges, and files with parse
 * errors, which the kernel reads itself (policy `All`; their shapes are in
 * kernel-error-tree-parity.test.ts), a React Native bridge module among them.
 *
 * Objective-C++: a `.mm` file is read by extractFromSource (the C++ split in
 * objcpp-extractor.ts), its Objective-C part through the kernel. Both `.mm`
 * fixtures are compared on that path, and the parse worker's undecoded fast
 * path is pinned to step aside for them.
 *
 * The full-repo sweep lives in scripts/kernel-parity.mjs (AFNetworking /
 * SDWebImage / react-native for the §5 gate); this suite keeps the invariant
 * alive in `npm test`. Skips when no kernel binary is staged;
 * CODEGRAPH_KERNEL_EXPECT=1 turns that into a failure (kernel-scaffold).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, kernelRoutes, tryKernelExtract, tryKernelExtractRaw, resetKernelForTests } from '../src/extraction/kernel';
import type { ExtractionResult } from '../src/types';

const KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelBuilt = fs.existsSync(KERNEL_PATH);

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'kernel-parity');

/** Full objects, ORDER kept: emission order is DB rowid order downstream. */
function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())),
    refs: result.unresolvedReferences.map((r) => JSON.stringify(r, Object.keys(r).sort())),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

describe.skipIf(!kernelBuilt)('kernel Objective-C extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['objc', 'cpp']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  function assertParity(filePath: string, source: string, minNodes = 3): ExtractionResult {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, source, 'objc');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'objc');
    delete process.env.CODEGRAPH_KERNEL;

    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaKernel!;
  }

  const read = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');

  it('torture fixture: classes, protocols, methods, properties, sends, typedefs, fn-refs', () => {
    const result = assertParity('fixtures/torture.m', read('torture.m'), 70);

    // Pin the Objective-C-distinctive quirks on the KERNEL arm so both arms
    // drifting together can't silently lose them (objc checklist §Quirks).
    const nodes = (kind: string, name: string) => result.nodes.filter((n) => n.kind === kind && n.name === name);
    const node = (kind: string, name: string) => nodes(kind, name)[0];
    // @interface, its category and its class extension are three class nodes;
    // @implementation reuses the first and mints none.
    expect(nodes('class', 'TortureObject')).toHaveLength(3);
    const greet = node('method', 'greet');
    const contains = result.edges.filter((e) => e.kind === 'contains' && e.target === greet?.id);
    expect(contains.map((e) => e.source)).toEqual([node('class', 'TortureObject')?.id]);
    // An @implementation with no @interface mints a bare class.
    expect(node('class', 'Undeclared')?.docstring).toBeUndefined();
    // The RN extern shim reads as the implementation of the Swift class.
    expect(node('method', 'requiresMainQueueSetup')?.qualifiedName).toBe('TortureModule::requiresMainQueueSetup');
    // Selectors, static methods, return types.
    expect(node('method', 'doThing:with:')).toBeTruthy();
    expect(node('method', 'setValue:')).toBeTruthy();
    expect(node('method', 'sharedObject')?.isStatic).toBe(true);
    expect(node('method', 'maybeOther')?.returnType).toBe('Other');
    // Functions carry isStatic false (objc's hook reads a leading `+`).
    expect(node('function', 'handlerA')?.isStatic).toBe(false);
    // A property's signature leads with its attributes, else its declaration.
    expect(node('property', 'name')?.signature).toBe('(nonatomic, strong) name');
    expect(node('property', 'items')?.signature).toBe('NSArray<NSString *> *items; items');
    // A protocol is not class-like: its property mints nothing, its C
    // declaration is a variable.
    expect(node('property', 'greeting')).toBeUndefined();
    expect(node('variable', 'protocolGlobal')?.qualifiedName).toBe('Greeter::protocolGlobal');
    // A declaration in an @implementation is file-scope C under the class.
    expect(node('variable', 'kImplKey')?.qualifiedName).toBe('TortureObject::kImplKey');
    // hasFunctionAncestor reads function_definition only.
    expect(node('variable', 'localProtoVar')).toBeUndefined();
    expect(node('variable', 'methodLocalProtoVar')).toBeTruthy();
    // The generic parameter is an `implements` ref.
    const refs = result.unresolvedReferences.map((r) => `${r.referenceKind} ${r.referenceName} ${r.line}:${r.column}`);
    expect(refs).toContain('implements ObjectType 65:25');
    // A capitalized receiver's `references` ref comes before the call.
    const at = refs.indexOf('references NSString 158:3');
    expect(refs[at + 1]).toBe('calls NSString.stringWithFormat: 158:2');
    expect(refs).toContain('calls TortureObject.sharedObject().greet 152:2');
    // The hook's re-scan captures a method's fn-ref from the file as well.
    const greetRefs = result.unresolvedReferences.filter((r) => r.referenceKind === 'function_ref' && r.referenceName === 'greet');
    expect(greetRefs.map((r) => r.fromNodeId)).toEqual([greet?.id, 'file:fixtures/torture.m']);
    // Docstrings climb out of implementation_definition.
    expect(greet?.docstring).toBe('greet doc line 1\ngreet doc line 2');
  });

  // The routing decision (2026-12-02): Objective-C is routed by default now
  // that the kernel reads a file with parse errors itself (nothing is parsed
  // twice). A clean environment takes the kernel, and its result is the
  // reference's; CODEGRAPH_KERNEL_LANGS=objc routes it by name, the same.
  it('is routed by default, to the reference\'s result; CODEGRAPH_KERNEL_LANGS=objc the same', () => {
    const kernel = getKernel();
    expect(kernel).not.toBeNull();
    const calls: string[] = [];
    const extractFile = kernel!.extractFile.bind(kernel);
    kernel!.extractFile = ((filePath: string, content: string, language: string, budget?: number, asWritten?: string) => {
      calls.push(language);
      return extractFile(filePath, content, language, budget, asWritten);
    }) as typeof kernel.extractFile;
    // Objective-C's pre-parse hook is applied in the kernel (kernel-preparse-parity.test.ts): the
    // route hands such a file over as written, through the second entry point. Both are counted.
    const extractFileAsWritten = kernel!.extractFileAsWritten!.bind(kernel);
    kernel!.extractFileAsWritten = ((filePath: string, content: string, language: string, budget?: number, base?: number) => {
      calls.push(language);
      return extractFileAsWritten(filePath, content, language, budget, base);
    }) as typeof kernel.extractFileAsWritten;
    try {
      const source = read('torture.m');
      process.env.CODEGRAPH_KERNEL = '0';
      delete process.env.CODEGRAPH_KERNEL_LANGS;
      const reference = canon(extractFromSource('fixtures/torture.m', source, 'objc'));
      expect(reference.nodes.length).toBeGreaterThanOrEqual(70);

      // A clean environment: the kernel, and the reference's result.
      delete process.env.CODEGRAPH_KERNEL;
      delete process.env.CODEGRAPH_KERNEL_LANGS;
      expect(kernelRoutes('objc')).toBe(true);
      expect(kernelRoutes('c')).toBe(true);
      calls.length = 0;
      expect(canon(extractFromSource('fixtures/torture.m', source, 'objc'))).toEqual(reference);
      expect(calls).toEqual(['objc']);
      expect(tryKernelExtractRaw('fixtures/torture.m', source, 'objc')).not.toBeNull();

      // Routed by name: the same file comes back from the kernel, unchanged.
      process.env.CODEGRAPH_KERNEL_LANGS = 'objc';
      expect(kernelRoutes('objc')).toBe(true);
      calls.length = 0;
      expect(canon(extractFromSource('fixtures/torture.m', source, 'objc'))).toEqual(reference);
      expect(calls).toEqual(['objc']);
      expect(tryKernelExtractRaw('fixtures/torture.m', source, 'objc')).not.toBeNull();
    } finally {
      kernel!.extractFile = extractFile;
      kernel!.extractFileAsWritten = extractFileAsWritten;
    }
  });

  it('header fixture: an Objective-C .h', () => {
    assertParity('fixtures/torture-objc.h', read('torture-objc.h'), 10);
  });

  // CRLF variant — the shape every Windows autocrlf checkout has. Derived in
  // memory so no platform or editor can silently normalize it away.
  it.each(['torture.m', 'torture-objc.h'])('%s CRLF parity', (name) => {
    const crlf = read(name).replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
    assertParity(`fixtures/${name} (crlf)`, crlf, 10);
  });

  it.each(['torture.m', 'torture-objc.h'])('%s BOM parity', (name) => {
    assertParity(`fixtures/${name} (bom)`, '﻿' + read(name), 10);
  });

  it('docstrings and names keep JavaScript whitespace semantics', () => {
    // U+0085 is whitespace to Rust, not to JavaScript; U+FEFF is the reverse.
    const source = [
      '// nel at the end\u0085',
      'int withNel(void) { return 1; }',
      '//﻿bom after the slashes',
      'int withBom(void) { return 2; }',
      '/*   line separator */',
      'int withLs(void) { return 3; }',
      '',
    ].join('\n');
    assertParity('fixtures/whitespace.m', source, 4);
  });

  it('Objective-C++ files take the engine path: the C++ split, the Objective-C part through the kernel', () => {
    const kernel = getKernel();
    expect(kernel).not.toBeNull();
    const calls: string[] = [];
    const extractFile = kernel!.extractFile.bind(kernel);
    kernel!.extractFile = ((filePath: string, content: string, language: string, budget?: number, asWritten?: string) => {
      calls.push(language);
      return extractFile(filePath, content, language, budget, asWritten);
    }) as typeof kernel.extractFile;
    // A C++ part and an Objective-C part reach the kernel as written where the binary applies
    // their pre-parse hooks itself (kernel-preparse-parity.test.ts): counted the same.
    const extractFileAsWritten = kernel!.extractFileAsWritten;
    if (extractFileAsWritten) {
      kernel!.extractFileAsWritten = ((filePath: string, content: string, language: string, ...rest: [number?, number?]) => {
        calls.push(language);
        return extractFileAsWritten.call(kernel, filePath, content, language, ...rest);
      }) as typeof kernel.extractFileAsWritten;
    }
    // A binary that reads an Objective-C++ file whole (a document of kind `objcpp`,
    // kernel-preparse-parity.test.ts 3m) is called once, for the file: counted by its kind.
    const extractDocument = kernel!.extractDocument;
    if (extractDocument) {
      kernel!.extractDocument = ((filePath: string, content: string, kind: string, language: string, budget?: number) => {
        calls.push(kind);
        return extractDocument.call(kernel, filePath, content, kind, language, budget);
      }) as typeof kernel.extractDocument;
    }
    try {
      // The split file and the plain file (no C++): each read whole by the
      // kernel, the split and its three reads inside it.
      const expected: Record<string, string[]> = {
        'torture-objcpp.mm': ['objcpp'],
        'torture-plain.mm': ['objcpp'],
      };
      for (const [name, languages] of Object.entries(expected)) {
        const source = read(name);
        process.env.CODEGRAPH_KERNEL_LANGS = 'all';
        delete process.env.CODEGRAPH_KERNEL;
        calls.length = 0;
        const viaKernel = extractFromSource(`fixtures/${name}`, source, 'objc');
        expect(calls, `${name}: the kernel calls`).toEqual(languages);
        process.env.CODEGRAPH_KERNEL = '0';
        const viaWasm = extractFromSource(`fixtures/${name}`, source, 'objc');
        delete process.env.CODEGRAPH_KERNEL;
        expect(canon(viaKernel), name).toEqual(canon(viaWasm));
        expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(5);
      }
    } finally {
      kernel!.extractFile = extractFile;
      kernel!.extractFileAsWritten = extractFileAsWritten;
      kernel!.extractDocument = extractDocument;
    }
  });

  it("the parse worker's undecoded fast path takes a .mm file as a document of kind objcpp", () => {
    // Read whole as Objective-C, an Objective-C++ file would skip the C++
    // split. The worker names the kind for a `.mm` (parse-worker.ts), which
    // the kernel reads with the split, as extractFromSource does; the raw
    // entry point itself still reads whatever it is given.
    const worker = fs.readFileSync(path.join(__dirname, '..', 'src', 'extraction', 'parse-worker.ts'), 'utf8');
    expect(worker).toMatch(/const objcpp = language === 'objc' && path\.extname\(filePath!\)\.toLowerCase\(\) === '\.mm'/);
    expect(worker).toMatch(/tryKernelExtractRaw\(filePath!, content!, language, objcpp \? 'objcpp' : undefined\)/);
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    expect(tryKernelExtractRaw('fixtures/torture.m', read('torture.m'), 'objc')).not.toBeNull();
  });

  it('an indexed project holds the same Objective-C and Objective-C++ graph on both arms (the worker path)', async () => {
    const files: Record<string, string> = {
      'Bridge.mm': read('torture-objcpp.mm'),
      'Plain.mm': read('torture-plain.mm'),
      'Torture.m': read('torture.m'),
      'Torture.h': read('torture-objc.h'),
    };
    const graphOf = async (kernelOff: boolean): Promise<string[]> => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-objc-index-'));
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
      // Objective-C is routed by default: the kernel arm is the default
      // environment; afterEach restores the variables.
      if (kernelOff) {
        process.env.CODEGRAPH_KERNEL = '0';
        delete process.env.CODEGRAPH_KERNEL_LANGS;
      } else {
        delete process.env.CODEGRAPH_KERNEL;
        delete process.env.CODEGRAPH_KERNEL_LANGS;
      }
      const cg = await CodeGraph.init(dir);
      try {
        await cg.indexAll();
        const lines: string[] = [];
        for (const name of Object.keys(files).sort()) {
          const nodes = cg.getNodesInFile(name);
          for (const n of nodes) {
            lines.push(`${n.id} ${n.kind} ${n.qualifiedName} ${n.startLine}:${n.startColumn}-${n.endLine}:${n.endColumn} ${n.language}`);
          }
          for (const e of cg.getOutgoingEdgesFrom(nodes.map((n) => n.id))) {
            lines.push(`edge ${e.source} ${e.kind} ${e.target}`);
          }
        }
        return lines.sort();
      } finally {
        cg.destroy();
        delete process.env.CODEGRAPH_KERNEL;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const viaKernel = await graphOf(false);
    const viaWasm = await graphOf(true);
    expect(viaKernel).toEqual(viaWasm);
    // The split file keeps its C++ class (cpp) and its Objective-C class.
    expect(viaKernel.some((l) => / class engine::Counter .* cpp$/.test(l))).toBe(true);
    expect(viaKernel.some((l) => / class EngineBridge .* objc$/.test(l))).toBe(true);
  }, 120_000);

  it('files with parse errors are read by the kernel, to the reference\'s result', () => {
    // A preprocessor conditional inside an enum body errors in this grammar.
    const broken = 'enum E {\n  A,\n#if X\n  B,\n#endif\n};\n@interface Foo : NSObject\n- (void)bar;\n@end\n';
    const viaKernel = assertParity('src/broken.m', broken, 2);
    expect(viaKernel.nodes.some((n) => n.kind === 'class' && n.name === 'Foo')).toBe(true);
  });

  // objc verification round 1: a deferring file paid a whole native parse
  // before the wasm one, which made the kernel arm slower on rn/legacy-bridge,
  // and the parse was made to stop once every version of it is in error. Now
  // (policy `All`) that UTF-8 parse only says the tree has an error, and the
  // file is read from its UTF-16 tree, the reference's: no deferral.
  it('a file whose parse is sure to hold an error is read, not deferred (React Native bridge module)', () => {
    const kernel = getKernel();
    expect(kernel).not.toBeNull();
    const deferral = (filePath: string, source: string): string => {
      try {
        kernel!.extractFile(filePath, source, 'objc', 60_000);
        return 'no deferral';
      } catch (err) {
        return String(err instanceof Error ? err.message : err);
      }
    };
    // rn/legacy-bridge's shape: `RCT_EXPORT_METHOD(name:(Type)arg) { … }` is
    // not Objective-C this grammar reads. Written here rather than under
    // fixtures/, which node-id-kind.test.ts indexes whole: the React Native
    // bridge mints `rn-export:` ids there, which its rule does not allow for.
    // tree-sitter reports progress every 100 operations, so the stop is seen
    // at the first report that finds every version in error; fifty methods
    // hold several (codegraph-kernel objc::tests generates the same text).
    const bridge = [
      '#import <React/RCTBridgeModule.h>',
      '',
      '@interface Bridge : NSObject <RCTBridgeModule>',
      '@end',
      '',
      '@implementation Bridge',
      'RCT_EXPORT_MODULE(Bridge)',
      '',
      ...Array.from({ length: 50 }, (_, i) =>
        `RCT_EXPORT_METHOD(thing${i}:(NSString *)name resolver:(RCTPromiseResolveBlock)resolve) {\n  [self helper:name];\n}\n`),
      '- (void)helper:(NSString *)name {',
      '  NSLog(@"%@", name);',
      '}',
      '',
      '@end',
      '',
    ].join('\n');
    expect(deferral('ios/Bridge.m', bridge)).toBe('no deferral');
    expect(deferral('ios/Bridge.m', bridge.replace(/\n/g, '\r\n'))).toBe('no deferral');
    // A missing `;` is recovered by a version that is not in error, so that
    // parse runs to the end; the file is read from its UTF-16 tree all the same.
    const missingSemicolon = '@implementation A\n- (void)m { [self n] }\n@end\n';
    expect(deferral('src/missing.m', missingSemicolon)).toBe('no deferral');
    for (const [name, source] of [['ios/Bridge.m', bridge], ['src/missing.m', missingSemicolon]]) {
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      delete process.env.CODEGRAPH_KERNEL;
      expect(tryKernelExtract(name!, source!, 'objc')).not.toBeNull();
      const viaEngine = extractFromSource(name!, source!, 'objc');
      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(name!, source!, 'objc');
      delete process.env.CODEGRAPH_KERNEL;
      expect(canon(viaEngine), name).toEqual(canon(viaWasm));
    }
    // A clean file is read too (torture.m is clean once its preParse has
    // run, which tryKernelExtract applies).
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    expect(tryKernelExtract('fixtures/torture.m', read('torture.m'), 'objc')).not.toBeNull();
  });

  // objc verification round 1 (finding 3, a reference quirk kept on both
  // sides): a call whose callee is a call is named by the callee's full text,
  // so an N-link `g()()()…` chain names N calls whose names add up to N²
  // characters. Pinned so a fix lands on both arms together.
  it('a chain of calls of calls keeps the reference quirk: each callee named by its full text', () => {
    const links = 300;
    const result = assertParity('src/chain.m', `void f(void) { g${'()'.repeat(links)}; }\n`, 2);
    const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
    expect(calls).toHaveLength(links);
    expect(calls.reduce((sum, r) => sum + r.referenceName.length, 0)).toBe(links * links);
  });
});
