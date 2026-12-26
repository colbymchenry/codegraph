/**
 * MQL5 (MetaTrader 5) programs and headers, read with the C++ grammar
 * (src/extraction/languages/mql5.ts), and the UTF-16 files MetaEditor saves.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { extractFromSource } from '../src/extraction';
import { detectLanguage, initGrammars, isSourceFile, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, tryKernelExtract, tryKernelExtractRaw } from '../src/extraction/kernel';
import { isMql5File, normalizeMql5Source } from '../src/extraction/languages/mql5';
import { buildDeadCodeReport } from '../src/graph/dead-code';
import { filesChangedSinceIndexed } from '../src/graph/file-drift';
import { decodeSource, sourceIncludes } from '../src/source-encoding';
import type { ExtractionResult } from '../src/types';

const EXPERT = [
  '#property copyright "Me"',
  '#include <Trade\\Trade.mqh>',
  '#include "Signals\\Cross.mqh"',
  '#import "kernel32.dll"',
  '   int GetTickCount();',
  '#import',
  'input group "=== Risk ==="',
  'input double Lots = 0.1; // input size',
  'sinput string Note = "input int x;";',
  "input datetime From = D'2024.01.31 12:00';",
  "color Line = C'255,128,0';",
  'enum ENUM_MODE { MODE_A, MODE_B };',
  'interface ISignal { int Check(); };',
  'struct Header pack(4) { int size; };',
  'CTrade trade;',
  'int OnInit() { return INIT_SUCCEEDED; }',
  'void OnTick() { double prices[]; Open(prices); }',
  'void Open(double &prices[]) { trade.Buy(Lots); }',
  'double Twice(double v) export { return v * 2; }',
  '',
].join('\n');

const named = (result: ExtractionResult, name: string) => result.nodes.find((n) => n.name === name && n.kind !== 'import');

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cpp']);
});

describe('MQL5 files', () => {
  it('are detected by extension and read as C++', () => {
    expect(detectLanguage('Experts/Robot.mq5')).toBe('cpp');
    expect(detectLanguage('Include/Trade/Trade.mqh')).toBe('cpp');
    expect(isSourceFile('Experts/Robot.MQ5')).toBe(true);
    expect(isMql5File('a.mqh')).toBe(true);
    expect(isMql5File('a.cpp')).toBe(false);
    expect(isMql5File(undefined)).toBe(false);
  });
});

describe('normalizeMql5Source', () => {
  const cases: [string, string, string][] = [
    ['input', 'input int P = 1;', '      int P = 1;'],
    ['sinput', 'sinput int P = 1;', '       int P = 1;'],
    ['input group', 'input group "a \\" b"\nint x;', '                    \nint x;'],
    ['datetime literal', "x = D'2024.01.31';", 'x =  "2024.01.31";'],
    ['color literal', "x = C'1,2,3';", 'x =  "1,2,3";'],
    ['interface', 'interface IA : IB {};', 'struct    IA : IB {};'],
    ['export', 'int f() export { }', 'int f()        { }'],
    ['pack', 'struct A pack(8) { };', 'struct A         { };'],
    ['void constructor', 'void CA::CA(void) : m(1) {}', '     CA::CA(void) : m(1) {}'],
    ['void destructor', 'void CA::~CA(void) {}', '     CA::~CA(void) {}'],
    ['override const', 'int T(void) override const { }', 'int T(void) const override { }'],
    ['qualified static prototype', 'static void CA::Run(int &a);', 'static void     Run(int &a);'],
    ['include path', '#include <A\\B.mqh>', '#include <A/B.mqh>'],
    ['quoted include path', '#include "..\\B.mqh"', '#include "../B.mqh"'],
  ];
  it.each(cases)('rewrites %s in place', (_name, source, expected) => {
    expect(normalizeMql5Source(source)).toBe(expected);
  });

  it('leaves comments, literals, defines and ordinary code as they are', () => {
    for (const source of [
      "// input int a; D'2020'",
      '/* interface I { }; */',
      '/* input int never closed',
      '"input int a; C:\\\\dir"',
      "'\\''",
      "#define DAY D'2020.01.01' \\\n  interface X {",
      'int input_count = 1;',
      'void CA::CB(void) {}',
      'static double m = CMath::Abs(1);',
      'CMath::Abs(1);',
      'Export(1);',
    ]) expect(normalizeMql5Source(source), source).toBe(source);
  });

  it('expands an event map without moving a line', () => {
    const source = [
      'EVENT_MAP_BEGIN(CPanel)',
      '   ON_EVENT(ON_CLICK,m_close,OnClose)',
      '   ON_NO_ID_EVENT(ON_APP_CLOSE,OnQuit)',
      'EVENT_MAP_END(CAppDialog)',
    ].join('\n');
    const lines = normalizeMql5Source(source).split('\n');
    expect(lines.map((l) => l.trim())).toEqual(['bool CPanel::OnEvent(){', 'OnClose();', 'OnQuit();', 'CAppDialog::OnEvent();}']);
    expect(lines.map((l) => l.length)).toEqual(source.split('\n').map((l) => l.length));
  });

  it('keeps every offset and line of a whole file, with LF or CRLF line endings', () => {
    for (const source of [EXPERT, EXPERT.replace(/\n/g, '\r\n')]) {
      const out = normalizeMql5Source(source);
      expect(out.length).toBe(source.length);
      expect([...out].map((c, i) => (c === '\n' ? i : -1)).filter((i) => i >= 0))
        .toEqual([...source].map((c, i) => (c === '\n' ? i : -1)).filter((i) => i >= 0));
    }
  });

  it('takes time in proportion to the file', () => {
    // An opener that never closes, over and over, is what a careless pattern rescans from each one.
    for (const piece of ['/* ', '"', "D'", 'ON_EVENT(', 'static int A::', '#define \\']) {
      const source = piece.repeat(Math.ceil(1_000_000 / piece.length));
      const started = performance.now();
      normalizeMql5Source(source);
      expect(performance.now() - started, piece).toBeLessThan(5_000);
    }
  });
});

describe('MQL5 extraction', () => {
  it('finds the symbols of a program that uses every MQL5-only construct', () => {
    const result = extractFromSource('Experts/Robot.mq5', EXPERT);
    expect(result.errors).toEqual([]);
    for (const [name, kind] of [
      ['Lots', 'variable'], ['Note', 'variable'], ['From', 'variable'],
      ['ENUM_MODE', 'enum'], ['MODE_B', 'enum_member'], ['ISignal', 'struct'], ['Header', 'struct'],
      ['OnInit', 'function'], ['OnTick', 'function'], ['Open', 'function'], ['Twice', 'function'],
    ]) expect(named(result, name!)?.kind, name).toBe(kind);
    expect(named(result, 'OnTick')!.startLine).toBe(17);
    expect(result.nodes.filter((n) => n.kind === 'import').map((n) => n.name)).toEqual(['Trade/Trade.mqh', 'Signals/Cross.mqh']);
    const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName);
    expect(calls).toEqual(expect.arrayContaining(['Open', 'trade.Buy']));
  });

  it('reads inputs and globals with their values, and who reads them', () => {
    const result = extractFromSource('Bot.mq5', [
      'input double InpLots = 0.1;',
      'const int MAX_TRIES = 3;',
      'double Buffer[], Signal[];',
      'CTrade *Trader = NULL;',
      'int Handle;',
      'input int Period_ = 5;',
      'int Declared(int a);',
      'void OnTick() { int local = 1; Use(InpLots, Buffer); }',
      'void Shadow(const int &Period_) { Use(Period_); }',
    ].join('\n'));
    const globals = result.nodes.filter((n) => n.kind === 'variable' || n.kind === 'constant').map((n) => `${n.kind} ${n.name}`);
    expect(globals).toEqual([
      'variable InpLots', 'constant MAX_TRIES', 'variable Buffer', 'variable Signal', 'variable Trader', 'variable Handle', 'variable Period_',
    ]);
    expect(named(result, 'InpLots')!.signature).toContain('0.1');
    const name = (id: string) => result.nodes.find((n) => n.id === id)?.name;
    expect(result.edges.filter((e) => e.kind === 'references').map((e) => `${name(e.source)} > ${name(e.target)}`).sort())
      .toEqual(['OnTick > Buffer', 'OnTick > InpLots']);
  });

  it('reads a large file of classes and out-of-class methods in time that grows with its size', () => {
    const source = (count: number): string => Array.from({ length: count }, (_, i) =>
      `input double Lots${i} = 0.1;\nclass CThing${i} {\npublic:\n   int Run(int n);\n};\nint CThing${i}::Run(int n) { return Helper(n); }\n`).join('');
    const cost = (count: number): number => {
      const text = source(count);
      // CPU time, not the clock's: a busy machine slows the one far less than the other.
      const started = process.cpuUsage();
      const result = extractFromSource('Big.mq5', text);
      const used = process.cpuUsage(started);
      const took = used.user + used.system;
      // Each method belongs to its own class, not the first or the last one.
      const byId = new Map(result.nodes.map((n) => [n.id, n]));
      const last = result.nodes.find((n) => n.name === `CThing${count - 1}`)!;
      expect(result.edges.filter((e) => e.source === last.id && e.kind === 'contains').map((e) => byId.get(e.target)!.qualifiedName))
        .toContain(`CThing${count - 1}::Run`);
      return took;
    };
    cost(200);
    const small = Math.min(cost(1_000), cost(1_000));
    // Eight times the size: 64 times the time when a method walks every symbol before it.
    expect(cost(8_000) / small).toBeLessThan(24);
  }, 300_000);

  it('does not touch the same words in a C++ file', () => {
    const result = extractFromSource('a.cpp', 'int input;\nint interface() { return input; }\n');
    expect(named(result, 'input')?.kind).toBe('variable');
    expect(named(result, 'interface')?.kind).toBe('function');
  });
});

// The kernel's C++ walker knows no MQL5, so the route leaves these files to the TypeScript extractor.
describe.skipIf(!getKernel())('MQL5 with the native kernel loaded', () => {
  it('is declined, where C++ is read', () => {
    expect(tryKernelExtract('Robot.mq5', EXPERT, 'cpp')).toBeNull();
    expect(tryKernelExtractRaw('Robot.mqh', EXPERT, 'cpp')).toBeNull();
    expect(tryKernelExtract('robot.cpp', 'int f() { return 1; }\n', 'cpp')).not.toBeNull();
  });
});

describe('UTF-16 source', () => {
  const text = '\uFEFFint OnInit() { return 0; } // é';
  const little = Buffer.from(text, 'utf16le');
  const big = Buffer.from(little).swap16();

  it('is decoded by its byte-order mark', () => {
    expect(decodeSource(little)).toBe(text);
    expect(decodeSource(big)).toBe(text);
    expect(decodeSource(Buffer.concat([big, Buffer.from([0])]))).toBe(text);
    expect(decodeSource(little, 'latin1')).toBe(text);
  });

  it('leaves every other file as it was', () => {
    for (const bytes of [Buffer.alloc(0), Buffer.from([0xff]), Buffer.from('int a; // é'), Buffer.from('\uFEFFint a;'), Buffer.from([0xff, 0xfe, 0, 0, 0x41, 0, 0, 0])]) {
      expect(decodeSource(bytes)).toBe(bytes.toString('utf8'));
    }
  });

  it('is searched as text', () => {
    expect(sourceIncludes(little, 'OnInit')).toBe(true);
    expect(sourceIncludes(big, 'OnTick')).toBe(false);
    expect(sourceIncludes(Buffer.from('OnInit'), 'OnInit')).toBe(true);
  });
});

describe('an indexed MQL5 project', () => {
  let root: string;
  let cg: CodeGraph | undefined;

  const write = (rel: string, body: string | Buffer): void => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  };
  const index = async (): Promise<CodeGraph> => {
    cg = await CodeGraph.init(root, { silent: true } as never);
    await cg.indexAll();
    return cg;
  };
  const node = (graph: CodeGraph, qualifiedName: string, file?: string) => {
    const name = qualifiedName.split('::').pop()!;
    const found = graph.getNodesByName(name).filter((n) => n.qualifiedName.endsWith(qualifiedName) && n.kind !== 'import' && (!file || n.filePath === file));
    expect(found.length, qualifiedName).toBeGreaterThan(0);
    return found;
  };
  const callers = (graph: CodeGraph, qualifiedName: string, file?: string): string[] =>
    [...new Set(node(graph, qualifiedName, file).flatMap((n) => graph.getCallers(n.id).map((c) => `${c.node.filePath}:${c.node.name}`)))].sort();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-mql5-'));
  });
  afterEach(() => {
    cg?.close();
    cg = undefined;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('links includes ignoring case, in the nearest Include folder', async () => {
    write('MQL5/Include/Trade/trade.mqh', 'class CTrade { public: bool Buy(double v) { return true; } };\n');
    write('Other/MQL5/Include/Trade/Trade.mqh', 'class CTrade { public: bool Buy(double v) { return false; } };\n');
    write('MQL5/Experts/Bot/util.mqh', 'int Half(int n) { return n / 2; }\n');
    write('MQL5/Experts/Bot/Bot.mq5', '#include <Trade\\Trade.mqh>\n#include "Util.mqh"\n#include <Missing\\Gone.mqh>\nCTrade trade;\nvoid OnTick() { trade.Buy(Half(2)); }\n');
    const graph = await index();
    const bot = graph.getNodesByName('Bot.mq5').find((n) => n.kind === 'file')!;
    const included = graph.getOutgoingEdges(bot.id).filter((e) => e.kind === 'imports')
      .map((e) => graph.getNode(e.target)!).filter((n) => n.kind === 'file').map((n) => n.filePath).sort();
    expect(included).toEqual(['MQL5/Experts/Bot/util.mqh', 'MQL5/Include/Trade/trade.mqh']);
    expect(callers(graph, 'Half')).toEqual(['MQL5/Experts/Bot/Bot.mq5:OnTick']);
  });

  it('never takes a bare call for another class\'s method or another program\'s function', async () => {
    write('Include/Trade.mqh', [
      'class CBase { public: void Log(string s) { } };',
      'class CTrade : public CBase {',
      'public:',
      '   CTrade(int a) { }',
      '   bool OrderSend(int r);',
      '   bool Buy() { Log("x"); return OrderSend(1); }',
      '};',
      'bool CTrade::OrderSend(int r) { return ::OrderSend(r); }',
    ].join('\n'));
    write('Experts/A.mq5', '#include <Trade.mqh>\nvoid Shared() { }\nvoid OnTick() { OrderSend(1); Shared(); CTrade t = CTrade(1); t.Buy(); }\n');
    write('Experts/B.mq5', '#include <Trade.mqh>\nvoid OnTick() { OrderSend(2); Shared(); }\n');
    const graph = await index();
    expect(callers(graph, 'CTrade::OrderSend')).toEqual(['Include/Trade.mqh:Buy']);
    expect(callers(graph, 'CBase::Log')).toEqual(['Include/Trade.mqh:Buy']);
    expect(callers(graph, 'CTrade::Buy')).toEqual(['Experts/A.mq5:OnTick']);
    expect(callers(graph, 'Shared')).toEqual(['Experts/A.mq5:OnTick']);
  });

  it('types a receiver by its declaration, in this file or an included one, and never guesses past it', async () => {
    write('Feed.mqh', 'class CFeed {\npublic:\n   bool Read() { return true; }\n   bool Close() { return true; }\n};\nCFeed g_source;\n');
    write('Store.mqh', 'class CStore {\npublic:\n   bool Read() { return true; }\n   bool Execute(int n) { return true; }\n   string Name() { return ""; }\n   bool Create(int n) { return true; }\n};\n');
    // Signal.mqh includes neither: the program it is part of includes all three.
    write('Signal.mqh', [
      '#include <Expert\\ExpertSignal.mqh>',
      '#include <OpenCL\\OpenCL.mqh>',
      'class CSignal : public CExpertSignal {',
      '   COpenCL m_opencl;',
      'public:',
      '   bool Update() { return g_source.Read(); }',
      '   bool Kernel() { return m_opencl.Execute(1); }',
      '   string Symbol_() { return m_symbol.Name(); }',
      '   bool Create(int n) { return CExpertSignal::Create(n); }',
      '};',
    ].join('\n'));
    write('Bot.mq5', '#include "Feed.mqh"\n#include "Store.mqh"\n#include "Signal.mqh"\nvoid OnTick() { CSignal s; s.Update(); }\n');
    const graph = await index();
    expect(callers(graph, 'CFeed::Read')).toEqual(['Signal.mqh:Update']);
    expect(callers(graph, 'CSignal::Update')).toEqual(['Bot.mq5:OnTick']);
    for (const method of ['CStore::Read', 'CStore::Execute', 'CStore::Name', 'CStore::Create', 'CSignal::Create']) {
      expect(callers(graph, method), method).toEqual([]);
    }
  });

  it('types an array\'s element by the array, and leaves a receiver it cannot read', async () => {
    write('Council.mqh', [
      'class CSeat {',
      'public:',
      '   virtual void Fit(int n) { }',
      '   int Rows() { return 0; }',
      '};',
      'class CChair : public CSeat {',
      'public:',
      '   virtual void Fit(int n) { }',
      '};',
      'class COther {',
      'public:',
      '   int Rows() { return 0; }',
      '};',
      'class CCouncil {',
      '   CSeat *m_seats[];',
      'public:',
      '   void Train(int k) { m_seats[k].Fit(m_seats[k + m_first[0]].Rows()); }',
      '   void Chain(int k) { Pick(k).Rows(); }',
      '};',
    ].join('\n'));
    const graph = await index();
    expect(callers(graph, 'CSeat::Fit')).toEqual(['Council.mqh:Train']);
    expect(callers(graph, 'CSeat::Rows')).toEqual(['Council.mqh:Train']);
    expect(callers(graph, 'COther::Rows')).toEqual([]);
    const direct = node(graph, 'CChair::Fit').flatMap((n) => graph.getIncomingEdges(n.id))
      .filter((e) => e.kind === 'calls' && e.provenance !== 'heuristic').map((e) => graph.getNode(e.source)!.name);
    expect(direct).toEqual([]);
  });

  it('gives an event map\'s handlers their caller', async () => {
    write('Panel.mqh', [
      'class CPanel { public: virtual bool OnEvent(const int id, const long &l); void OnClose(); };',
      'EVENT_MAP_BEGIN(CPanel)',
      '   ON_EVENT(ON_CLICK,m_close,OnClose)',
      'EVENT_MAP_END(CPanel)',
      'void CPanel::OnClose() { }',
    ].join('\n'));
    const graph = await index();
    expect(callers(graph, 'CPanel::OnClose')).toContain('Panel.mqh:OnEvent');
  });

  it('indexes a UTF-16 file and does not then find it changed', async () => {
    write('Wide.mq5', Buffer.from('\uFEFFvoid Helper() { }\r\nvoid OnStart() { Helper(); }\r\n', 'utf16le'));
    const graph = await index();
    expect(callers(graph, 'Helper')).toEqual(['Wide.mq5:OnStart']);
    expect(await graph.getCode(node(graph, 'OnStart')[0]!.id)).toContain('void OnStart() { Helper(); }');
    // A touched file is read and hashed again.
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(root, 'Wide.mq5'), later, later);
    expect(filesChangedSinceIndexed(graph, ['Wide.mq5'])).toEqual([]);
    expect((await graph.sync()).filesModified).toBe(0);
  });

  it('does not call an event handler dead code', async () => {
    // The handlers often live in a header the program includes.
    write('Core.mqh', 'void OnTick() { Used(); }\nvoid Used() { }\nvoid Unused() { }\nvoid ontick() { }\n');
    write('Bot.mq5', '#include "Core.mqh"\nint OnInit() { Used(); return 0; }\n');
    const names = buildDeadCodeReport(await index(), { includeExported: true }).entries.map((e) => e.node.name).sort();
    expect(names).toEqual(['Unused', 'ontick']);
  });
});
