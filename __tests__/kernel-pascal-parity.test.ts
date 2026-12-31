/**
 * Kernel↔wasm Pascal / Delphi extraction parity (kernel port milestone 1).
 *
 * Asserts the native walker (codegraph-kernel/src/pascal.rs) produces the
 * SAME ExtractionResult as the wasm TreeSitterExtractor: nodes, edges and
 * unresolved refs compared as full objects IN EMISSION ORDER (a different
 * order changes DB rowids, and resolution iterates refs in rowid order).
 *
 * Torture.pas covers the declarations (unit, uses, constants, enums, aliases,
 * routine types, a forward class, an interface with a GUID, classes with
 * every visibility section, a nested class, a generic class, class and record
 * helpers, a record with an operator), the routine index (overloads, a class
 * method, implementations relocated to their bodies, a nested routine, a
 * generic nested routine left out, `{$IFDEF}` twin implementations joined),
 * the calls (chains, `TFoo.Factory().Method`, `inherited` in every form,
 * paren-less names in each mode, `with`, an anonymous method, for-in) and the
 * function values and value references. TortureMore.pas adds the receiver
 * shapes (subscripts, `^` chains, `inherited` as an assignment's target), the
 * name modes (`is`, conditions, case, loop bounds), `with` and the System
 * names, Inc/Dec, the value-reference body pull and its shadow prune, overload
 * scoring through type synonyms, and parameter attributes the preParse blanks
 * (with non-ASCII text, so UTF-8 offsets and UTF-16 positions differ) that a
 * signature still shows: the kernel reads it from the source as written.
 * TortureEdge.pas pins the order-dependent reads: the data names of a class
 * frozen at its first lookup, a twin separated by code, an implementation of
 * a class the file doesn't declare, and `inherited` in a nested routine, an
 * anonymous method and a generic method. A program file and a Pascal include
 * (a stray block, read with its declarations) complete it. TortureOneLine.pas
 * (signatures read as written far along one line) and TortureChains.pas (call
 * chains whose names grow with their length) pin verification round 1's
 * findings. Pascal is routed by default (2026-12-02); every case here routes
 * it itself all the same, and one pins the default. CRLF and BOM
 * variants are derived in memory (#1329), so no checkout can normalize them
 * away.
 *
 * The full-repo sweep lives in scripts/kernel-parity.mjs; this suite keeps the
 * invariant alive in `npm test`. Skips when no kernel binary is staged;
 * CODEGRAPH_KERNEL_EXPECT=1 turns that into a failure (kernel-scaffold.test.ts).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { tryKernelExtract, tryKernelExtractRaw, getKernel, decodeExtractBuffers, kernelRoutes, resetKernelForTests } from '../src/extraction/kernel';
import { EXTRACTORS } from '../src/extraction/languages';
import { generateNodeId } from '../src/extraction/tree-sitter-helpers';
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

/** Full objects in emission order — only the wall-clock timestamp is dropped. */
function ordered(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[] } {
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())),
    edges: result.edges.map((e) => JSON.stringify(e, Object.keys(e).sort())),
    refs: result.unresolvedReferences.map((r) => JSON.stringify(r, Object.keys(r).sort())),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

const fixture = (name: string): string => fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
const crlf = (s: string): string => s.replace(/(?<!\r)\n/g, '\r\n');

describe.skipIf(!kernelBuilt)('kernel Pascal extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['pascal']);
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
    const viaKernel = tryKernelExtract(filePath, source, 'pascal');
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'pascal');
    delete process.env.CODEGRAPH_KERNEL;

    const k = ordered(viaKernel!);
    const w = ordered(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(viaKernel!.errors).toEqual(viaWasm.errors);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaKernel!;
  }

  const refNames = (r: ExtractionResult): string[] => r.unresolvedReferences.map((x) => x.referenceName);
  const node = (r: ExtractionResult, qn: string) => r.nodes.find((n) => n.qualifiedName === qn);

  it('Torture.pas: declarations, the routine index, calls, function values and value refs', () => {
    const result = assertParity('src/Torture.pas', fixture('Torture.pas'), 60);
    const names = refNames(result);
    // Pinned on the KERNEL arm, so both arms drifting together can't lose them.
    // A method's node moves to its implementation; a class method is static.
    expect(node(result, 'TBase::Run')?.startLine).toBe(148);
    expect(node(result, 'TBase::Instance')?.isStatic).toBe(true);
    // The comment run above a method declaration is its docstring.
    expect(node(result, 'TBase::Run')?.docstring).toBe('Runs the thing.\nTwice.');
    // A `{$IFDEF}` twin implementation joins the first one's range.
    const fast = result.nodes.find((n) => n.name === 'Fast')!;
    expect([fast.startLine, fast.endLine]).toEqual([329, 337]);
    // A nested routine is qualified under its routine; a generic one is left out.
    expect(node(result, 'MakeBase::Normalize')?.kind).toBe('function');
    expect(result.nodes.some((n) => n.name.startsWith('Inner'))).toBe(false);
    // `inherited` in every form.
    expect(names).toContain('{inherited@TBase}.Create');
    expect(names).toContain('{inherited/0@TBase}.Destroy');
    expect(names).toContain('{inherited/1@TDerived}.Run');
    // A class-factory chain re-encodes; a typed chain becomes a scoped reference.
    expect(names).toContain('TBase.Instance().Run');
    expect(names).toContain('{args@TBase}.TBase.Instance.Run');
    // Paren-less names, with the target an assignment gives them.
    expect(names).toContain('{ref=OnChange@TDerived}.Handler');
    expect(names).toContain('{read=:TNotify@TDerived}.Handler');
    // `@Handler` is a function value; a bare `Handler` argument is not.
    const fnRefs = result.unresolvedReferences.filter((r) => r.referenceKind === 'function_ref').map((r) => r.referenceName);
    expect(fnRefs).toEqual(['Handler', 'MakeBase']);
    // A class constant reads a unit constant (value reference).
    expect(result.edges.some((e) => e.kind === 'references' && e.metadata?.valueRef)).toBe(true);
  });

  it('Torture.pas CRLF and BOM parity', () => {
    assertParity('src/Torture.pas', crlf(fixture('Torture.pas')), 60);
    assertParity('src/Torture.pas', '﻿' + fixture('Torture.pas'), 60);
  });

  it('TortureMore.pas: receivers, name modes, value-ref body pull and prune, attributes read as written', () => {
    const source = fixture('TortureMore.pas');
    const result = assertParity('src/TortureMore.pas', source, 25);
    const names = refNames(result);
    // `inherited Items[0] := 5` assigns a property: no call.
    expect(names.filter((n) => n === '{inherited@TKid}.Items')).toHaveLength(1);
    // In a `with` body a System routine may be the object's member: left out.
    expect(names).not.toContain('Delete');
    expect(names).toContain('Assign');
    // The value-reference body pull and the shadow prune: SHADOWED is declared
    // again in Walk, HEIGHT_PX is assigned there, so neither is a target.
    const byId = new Map(result.nodes.map((n) => [n.id, n.name]));
    const valueRefs = result.edges
      .filter((e) => e.metadata?.valueRef)
      .map((e) => `${byId.get(e.source)}->${byId.get(e.target)}`);
    expect(valueRefs).toEqual(['Stray->WIDTH_PX', 'Stray->Tiny', 'Area2->WIDTH_PX', 'Area2->Tiny']);
    // Overloads matched through a type synonym (Longint/Integer).
    expect(result.nodes.find((n) => n.name === 'Number' && n.signature === '(N: Longint)')?.startLine).toBe(127);
    // The preParse blanks parameter attributes; the signature still shows them,
    // read from the source as written (the attribute holds é😀, so the blanked
    // text's UTF-8 offsets are not the written text's).
    const pre = EXTRACTORS.pascal!.preParse!(source, 'src/TortureMore.pas');
    expect(pre).not.toBe(source);
    const attr = result.nodes.find((n) => n.name === 'Attr')!;
    expect(attr.signature).toBe("(const [ref] AValue: Integer; [Desc('é😀 ü')] Owner: TObject; [Weak] const Tail: string = 'ß')");
    expect(attr.endColumn).toBe(4);
  });

  it('TortureMore.pas: the kernel reads signatures from the source as written, and only when it differs', () => {
    const source = fixture('TortureMore.pas');
    const pre = EXTRACTORS.pascal!.preParse!(source, 'src/TortureMore.pas');
    const kernel = getKernel()!;
    const attrSig = (buffers: ReturnType<typeof kernel.extractFile>): string | undefined =>
      decodeExtractBuffers(buffers, 'src/TortureMore.pas', 'pascal').nodes.find((n) => n.name === 'Attr')?.signature;
    // Without the text as written the kernel reads the blanked one.
    expect(attrSig(kernel.extractFile('src/TortureMore.pas', pre, 'pascal'))).not.toContain('[ref]');
    expect(attrSig(kernel.extractFile('src/TortureMore.pas', pre, 'pascal', undefined, source))).toContain("[Desc('é😀 ü')]");
    // Passing the parsed text itself changes nothing.
    const plain = kernel.extractFile('src/TortureMore.pas', pre, 'pascal');
    const same = kernel.extractFile('src/TortureMore.pas', pre, 'pascal', undefined, pre);
    expect(Buffer.compare(plain.arena, same.arena)).toBe(0);
    expect(Buffer.compare(plain.nodes, same.nodes)).toBe(0);
  });

  it('TortureMore.pas CRLF and BOM parity', () => {
    assertParity('src/TortureMore.pas', crlf(fixture('TortureMore.pas')), 25);
    assertParity('src/TortureMore.pas', '﻿' + fixture('TortureMore.pas'), 25);
  });

  it('TortureEdge.pas: data names frozen at a class first lookup, twins, foreign classes, inherited', () => {
    const result = assertParity('src/TortureEdge.pas', fixture('TortureEdge.pas'), 15);
    const names = refNames(result);
    // `Later` is declared after TA's first lookup: still a read for TA, data for TB.
    expect(names.filter((n) => n === '{read@TA}.Later')).toHaveLength(2);
    expect(names.some((n) => n.startsWith('{read@TB}.Later'))).toBe(false);
    // Bare `inherited` in a nested routine runs the nested routine's name.
    expect(names).toContain('{inherited/2@TB}.Deeper');
    // In an anonymous method a bare `inherited` names nothing.
    expect(names.filter((n) => n.startsWith('{inherited') && n.endsWith('.Baz'))).toEqual(['{inherited@TB}.Baz']);
    // A class the file doesn't declare: the calls are the file's.
    expect(names).toContain('{inherited/1@TOther}.Ghost');
    expect(node(result, 'TOther::Ghost::Inside')?.kind).toBe('function');
    // A twin separated by code keeps the first implementation's range.
    const twin = result.nodes.find((n) => n.name === 'Twin')!;
    expect([twin.startLine, twin.endLine]).toEqual([98, 101]);
    assertParity('src/TortureEdge.pas', crlf(fixture('TortureEdge.pas')), 15);
  });

  it('a program file and a Pascal include take the same walker', () => {
    const program = assertParity('src/TortureProgram.dpr', fixture('TortureProgram.dpr'), 5);
    expect(program.nodes.some((n) => n.kind === 'module' && n.name === 'TortureProgram')).toBe(true);
    assertParity('src/TortureProgram.dpr', crlf(fixture('TortureProgram.dpr')), 5);
    const include = assertParity('src/TortureInclude.inc', fixture('TortureInclude.inc'), 3);
    // The stray block at the end is read as a block of the file's.
    expect(refNames(include)).toContain('Inner.Go');
    assertParity('src/TortureInclude.inc', crlf(fixture('TortureInclude.inc')), 3);
  });

  // A backslash separates path components on Windows and is part of a filename on Unix.
  const backslashPath = 'a\\b.pas';
  const fallbackName = process.platform === 'win32' ? 'b' : 'a\\b';
  it.each([
    { filePath: backslashPath, source: 'unit; interface implementation end.', name: fallbackName },
    { filePath: backslashPath, source: 'program; begin end.', name: fallbackName },
    { filePath: backslashPath, source: 'library; begin end.', name: fallbackName },
    { filePath: 'src/Normal.pas', source: 'program; begin end.', name: 'Normal' },
    { filePath: backslashPath, source: 'unit Declared; interface implementation end.', name: 'Declared' },
  ])('uses the correct module name and ID for $filePath with "$source"', ({ filePath, source, name }) => {
    const modules = (result: ExtractionResult) =>
      result.nodes.filter((n) => n.kind === 'module').map(({ name, id }) => ({ name, id }));
    const expected = [{ name, id: generateNodeId(filePath, 'module', name, 1) }];

    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource(filePath, source, 'pascal');
    expect(modules(viaWasm), 'WASM module').toEqual(expected);

    delete process.env.CODEGRAPH_KERNEL;
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    const viaKernel = tryKernelExtract(filePath, source, 'pascal');
    expect(viaKernel, 'native extraction').not.toBeNull();
    expect(modules(viaKernel!), 'native module').toEqual(expected);
  });

  it('a Delphi form never reaches the Pascal walker: the kernel reads it as a form, on either entry point', () => {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const form = 'object Form1: TForm1\n  Caption = \'x\'\n  object Button1: TButton\n    OnClick = Button1Click\n  end\nend\n';
    const kernel = getKernel()!;
    const extractFile = kernel.extractFile;
    const walked: string[] = [];
    kernel.extractFile = (...args: Parameters<typeof extractFile>) => {
      walked.push(args[0]);
      return extractFile.apply(kernel, args);
    };
    // A binary that applies Pascal's hook itself walks a `.pas` file from its own entry point.
    const extractFileAsWritten = kernel.extractFileAsWritten;
    if (extractFileAsWritten) {
      kernel.extractFileAsWritten = (...args: Parameters<typeof extractFileAsWritten>) => {
        walked.push(args[0]);
        return extractFileAsWritten.apply(kernel, args);
      };
    }
    try {
      // The form reader's result, on the raw path and the decoded one, is DfmExtractor's.
      process.env.CODEGRAPH_KERNEL = '0';
      const reference = ordered(extractFromSource('src/Main.dfm', form, 'pascal'));
      delete process.env.CODEGRAPH_KERNEL;
      for (const p of ['src/Main.dfm', 'src/Main.FMX']) {
        const raw = tryKernelExtractRaw(p, form, 'pascal');
        expect(raw, p).not.toBeNull();
        const decoded = decodeExtractBuffers(raw!.buffers as Parameters<typeof decodeExtractBuffers>[0], p, 'pascal');
        process.env.CODEGRAPH_KERNEL = '0';
        expect(ordered(decoded), p).toEqual(ordered(extractFromSource(p, form, 'pascal')));
        delete process.env.CODEGRAPH_KERNEL;
      }
      expect(ordered(tryKernelExtract('src/Main.dfm', form, 'pascal')!)).toEqual(reference);
      // extractFromSource asks the kernel's form reader first.
      const viaSource = extractFromSource('src/Main.dfm', form, 'pascal');
      expect(viaSource.nodes.some((n) => n.name === 'Button1')).toBe(true);
      expect(ordered(viaSource)).toEqual(reference);
      expect(walked, 'no form reached the Pascal walker').toEqual([]);
      // A `.pas` file takes the raw path, through the Pascal walker.
      expect(tryKernelExtractRaw('src/Main.pas', 'unit Main;\ninterface\nimplementation\nend.\n', 'pascal')).not.toBeNull();
      expect(walked).toEqual(['src/Main.pas']);
    } finally {
      kernel.extractFile = extractFile;
      if (extractFileAsWritten) kernel.extractFileAsWritten = extractFileAsWritten;
    }
  });

  it('a Delphi form never reaches the kernel when the binary reads no forms, on either entry point', () => {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const form = 'object Form1: TForm1\n  Caption = \'x\'\n  object Button1: TButton\n    OnClick = Button1Click\n  end\nend\n';
    const mod = getKernel()! as unknown as { contractInfo: () => Record<string, unknown> };
    const original = mod.contractInfo;
    try {
      // A binary built before forms lists no `dfm` among its documents.
      mod.contractInfo = () => {
        const info = original.call(mod);
        info.documents = (info.documents as string[]).filter((kind) => kind !== 'dfm');
        return info;
      };
      resetKernelForTests();
      expect(getKernel()).not.toBeNull();
      expect(kernelRoutes('pascal')).toBe(true);
      expect(tryKernelExtractRaw('src/Main.dfm', form, 'pascal')).toBeNull();
      expect(tryKernelExtractRaw('src/Main.FMX', form, 'pascal')).toBeNull();
      expect(tryKernelExtract('src/Main.dfm', form, 'pascal')).toBeNull();
      // extractFromSource hands it to the form extractor.
      const viaSource = extractFromSource('src/Main.dfm', form, 'pascal');
      expect(viaSource.nodes.some((n) => n.name === 'Button1')).toBe(true);
      // A `.pas` file takes the raw path.
      expect(tryKernelExtractRaw('src/Main.pas', 'unit Main;\ninterface\nimplementation\nend.\n', 'pascal')).not.toBeNull();
    } finally {
      mod.contractInfo = original;
      resetKernelForTests();
    }
  });

  // Verification round 1: a signature was read from the text as written by
  // walking its row from the start, once per signature, so a one-line file
  // preParse changed cost a read of the line per routine (16,000 routines on
  // one 1.2 MB line: 33 s). The fixture puts 120 routines with blanked
  // attributes, characters of two to four bytes among them, on one line; the
  // generated file is the verifier's reproducer at a quarter of its size.
  it('TortureOneLine.pas: signatures read as written far along one line', () => {
    const source = fixture('TortureOneLine.pas');
    expect(EXTRACTORS.pascal!.preParse!(source, 'src/TortureOneLine.pas')).not.toBe(source);
    const result = assertParity('src/TortureOneLine.pas', source, 100);
    const sig = (name: string) => result.nodes.find((n) => n.name === name)?.signature;
    expect(sig('P0')).toBe("(const [ref] A: Integer; [Desc('é')] B: string)");
    expect(sig('F117')).toBe("([Desc('😀 ΣΑΣ')] const A: TObj; var B: Integer): Integer");
    expect(sig('G119')).toBe("(const [Desc('ü😀ü')] A: Integer = 119): string");
    expect(result.nodes.find((n) => n.name === 'G119')?.startColumn).toBe(9156);

    let wide = 'unit O; interface implementation ';
    for (let i = 0; i < 4000; i++) wide += `procedure P${i}(const [ref] A: Integer; B: string): Integer; begin end; `;
    wide += 'end.\n';
    const many = assertParity('src/O.pas', wide, 4000);
    expect(many.nodes.find((n) => n.name === 'P3999')?.signature).toBe('(const [ref] A: Integer; B: string): Integer');
  });

  // Verification round 1: a call chain names the rest of the chain at every
  // link, so its names grow with the square of its length, on both arms. The
  // fixture's chains (each shape that builds such a name) stay at parity; a
  // chain long enough to pass the arena budget now defers while the walk builds
  // the names, not after it has built them all (20,000 links: 35 s and 634 MB
  // before; the walk now stops within the first links' names).
  it('TortureChains.pas: chain names at parity, and a chain past the budget defers early', () => {
    const result = assertParity('src/TortureChains.pas', fixture('TortureChains.pas'), 5);
    const chain = refNames(result).filter((n) => n.startsWith('{args@TNode}.A.'));
    expect(chain).toHaveLength(149);
    expect(chain[0]).toBe('{args@TNode}.A' + Array.from({ length: 150 }, (_, i) => `.B${i % 10}`).join(''));
    assertParity('src/TortureChains.pas', crlf(fixture('TortureChains.pas')), 5);

    const links = Array.from({ length: 20_000 }, (_, i) => `.B${i % 10}()`).join('');
    const long = `unit C;\ninterface\nimplementation\nprocedure TFoo.f;\nbegin\n  X := A${links};\nend;\nend.\n`;
    expect(() => getKernel()!.extractFile('src/C.pas', long, 'pascal')).toThrow(/defer:/);
  });

  // Review round 2: every unit of a `uses` clause holds the whole clause as its
  // signature, a copy each in the walker, so a clause of N units held N times
  // the clause until the end of the walk (20,000 units: about 5 GB before the
  // file deferred). The copies are now charged against the arena budget as
  // they are made, so such a clause defers while the walk builds them.
  it('a uses clause stays at parity, and one past the budget defers early', () => {
    const clause = (n: number) =>
      `unit U;\ninterface\nuses\n${Array.from({ length: n }, (_, i) => `  Unit${i},\n`).join('')}  Last;\nimplementation\nend.\n`;
    const result = assertParity('src/U.pas', clause(300), 300);
    const imports = result.nodes.filter((n) => n.kind === 'import');
    expect(imports).toHaveLength(301);
    expect(new Set(imports.map((n) => n.signature)).size).toBe(1);
    expect(imports[300].signature).toMatch(/^uses\s+Unit0,[\s\S]*\bLast\b/);
    assertParity('src/U.pas', crlf(clause(300)), 300);

    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    expect(() => getKernel()!.extractFile('src/U.pas', clause(20_000), 'pascal')).toThrow(/defer:/);
  });

  // The same shape elsewhere: a qualified name holds its ancestors' names (a
  // type of a long name and N members holds the name N times), and each name
  // of a parameter or local group holds the group's type. Charged the same way.
  it('names repeated per member stay at parity, and past the budget defer early', () => {
    const shapes = (long: string, n: number) => {
      const names = (p: string) => Array.from({ length: n }, (_, i) => `${p}${i}`);
      return {
        enum: `unit U;\ninterface\ntype\n  ${long} = (${names('e').join(', ')});\nimplementation\nend.\n`,
        fields: `unit U;\ninterface\ntype\n  ${long} = class\n${names('F').map((f) => `    ${f}: Integer;\n`).join('')}  end;\nimplementation\nend.\n`,
        params: `unit U;\ninterface\nprocedure P(${names('a').join(', ')}: ${long});\nimplementation\nprocedure P(${names('a').join(', ')}: ${long});\nbegin\n  P(a0);\nend;\nend.\n`,
        locals: `unit U;\ninterface\nimplementation\nprocedure P;\nvar\n  ${names('a').join(', ')}: ${long};\nbegin\n  a0.Run;\nend;\nend.\n`,
      };
    };
    for (const [shape, source] of Object.entries(shapes(`T${'a'.repeat(100)}`, 300))) {
      assertParity(`src/${shape}.pas`, source, 3);
    }
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    for (const [shape, source] of Object.entries(shapes(`T${'a'.repeat(10_000)}`, 10_000))) {
      expect(() => getKernel()!.extractFile(`src/${shape}.pas`, source, 'pascal'), shape).toThrow(/defer:/);
    }
  });

  // The routing decision (2026-12-02): Pascal is routed by default, the native
  // engine being the default and not the TypeScript one (kernel/index.ts).
  // With no variable set the file goes to the kernel and the result is the
  // reference's; CODEGRAPH_KERNEL=0 still sends it to the reference, even with
  // CODEGRAPH_KERNEL_LANGS=all; routing it by name is the same as the default.
  it('is routed by default: the default route gives the reference result, and CODEGRAPH_KERNEL=0 is the reference', () => {
    const kernel = getKernel();
    expect(kernel).not.toBeNull();
    const calls: string[] = [];
    const extractFile = kernel!.extractFile.bind(kernel);
    kernel!.extractFile = ((filePath: string, content: string, language: string, budget?: number, asWritten?: string) => {
      calls.push(language);
      return extractFile(filePath, content, language, budget, asWritten);
    }) as typeof kernel.extractFile;
    // A binary that applies Pascal's hook itself is handed the text as written on its own entry point.
    const ownAsWritten = kernel!.extractFileAsWritten;
    const extractFileAsWritten = ownAsWritten?.bind(kernel);
    if (extractFileAsWritten) {
      kernel!.extractFileAsWritten = ((filePath: string, content: string, language: string, budget?: number) => {
        calls.push(language);
        return extractFileAsWritten(filePath, content, language, budget);
      }) as typeof kernel.extractFileAsWritten;
    }
    try {
      // A clean file and one whose tree has an error (TortureEdge.pas has a
      // stray block and a program-level `begin`; the uses clause below does
      // not parse).
      const broken = 'unit B;\ninterface\nuses X in \'x.pas\';\nimplementation\nprocedure P;\nbegin\n  Q(1);\nend;\nend.\n';
      for (const [name, source] of [['Torture.pas', fixture('Torture.pas')], ['broken.pas', broken]] as const) {
        // The kill switch: the reference path, and the kernel is never called.
        process.env.CODEGRAPH_KERNEL = '0';
        delete process.env.CODEGRAPH_KERNEL_LANGS;
        calls.length = 0;
        const reference = ordered(extractFromSource(`src/${name}`, source, 'pascal'));
        expect(reference.nodes.length).toBeGreaterThanOrEqual(name === 'broken.pas' ? 4 : 60);
        // ... with every language named as well.
        process.env.CODEGRAPH_KERNEL_LANGS = 'all';
        expect(kernelRoutes('pascal')).toBe(false);
        expect(ordered(extractFromSource(`src/${name}`, source, 'pascal'))).toEqual(reference);
        expect(calls, `${name}: no kernel call with CODEGRAPH_KERNEL=0`).toEqual([]);

        // A clean environment: the kernel reads the file, and the result is the reference's.
        delete process.env.CODEGRAPH_KERNEL;
        delete process.env.CODEGRAPH_KERNEL_LANGS;
        expect(kernelRoutes('pascal')).toBe(true);
        expect(kernelRoutes('typescript')).toBe(true);
        calls.length = 0;
        expect(ordered(extractFromSource(`src/${name}`, source, 'pascal')), name).toEqual(reference);
        expect(calls, name).toEqual(['pascal']);
        expect(tryKernelExtractRaw(`src/${name}`, source, 'pascal'), name).not.toBeNull();

        // Routed by name: the same.
        process.env.CODEGRAPH_KERNEL_LANGS = 'pascal';
        calls.length = 0;
        expect(ordered(extractFromSource(`src/${name}`, source, 'pascal')), name).toEqual(reference);
        expect(calls, name).toEqual(['pascal']);
      }
    } finally {
      kernel!.extractFile = extractFile;
      if (ownAsWritten) kernel!.extractFileAsWritten = ownAsWritten;
    }
  });

  // Files with parse errors used to defer to the wasm extractor (2026-12-01);
  // the kernel now reads them from their UTF-16 tree, the reference's own
  // (docs/design/kernel-error-trees.md), at parity.
  it('files with parse errors are read by the kernel, at parity', () => {
    const broken = 'unit B;\ninterface\nuses X in \'x.pas\';\nimplementation\nprocedure P;\nbegin\nend;\nend.\n';
    process.env.CODEGRAPH_KERNEL = '0';
    const viaWasm = extractFromSource('src/broken.pas', broken, 'pascal');
    expect(viaWasm.nodes.some((n) => n.kind === 'file')).toBe(true);
    assertParity('src/broken.pas', broken, 4);
    assertParity('src/broken-crlf.pas', crlf(broken), 4);
  });
});
