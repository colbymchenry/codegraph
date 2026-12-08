import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { extractFromSource } from '../src/extraction';
import { loadGrammarsForLanguages } from '../src/extraction/grammars';

describe('Objective-C file-scope function prototypes', () => {
  let graph: CodeGraph | undefined;
  let root = '';
  beforeAll(async () => { await loadGrammarsForLanguages(['objc']); });
  afterEach(async () => {
    await graph?.close();
    graph = undefined;
    if (root) fs.rmSync(root, { recursive: true, force: true });
    root = '';
  });

  async function project(files: Record<string, string>) {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-objc-prototypes-'));
    fs.writeFileSync(path.join(root, 'codegraph.json'), JSON.stringify({ extensions: { '.h': 'objc' } }));
    for (const [name, source] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), source);
    }
    return graph = await CodeGraph.init(root, { index: true });
  }

  it('extracts Foundation returns, pointers, generics, void and block parameters', () => {
    const source = `#import <Foundation/Foundation.h>
NSData *Exchange(NSDictionary *device, NSData *request, NSError **error);
void Reset(void);
NSArray<NSDictionary *> *Devices(void);
void Observe(void (^observer)(NSData *));
void Check(BOOL force, void (^completion)(NSDictionary *, NSString *));
`;
    const result = extractFromSource('api.h', source, 'objc');
    expect(result.errors).toEqual([]);
    expect(result.nodes.filter(n => n.kind === 'function').map(n => n.name))
      .toEqual(['Exchange', 'Reset', 'Devices', 'Observe', 'Check']);
    expect(result.nodes.filter(n => n.name === 'observer' || n.name === 'completion')).toEqual([]);
  });

  it('handles multiple declarations and functions returning function pointers without inventing callback functions', () => {
    const result = extractFromSource('api.h', `
void A(void), B(int);
int (*Factory(void))(int);
int (*callback)(int);
void (^block)(void);
typedef void (*Handler)(int);
struct Holder { int (*field)(int); };
`, 'objc');
    expect(result.errors).toEqual([]);
    expect(result.nodes.filter(n => n.kind === 'function').map(n => n.name))
      .toEqual(['A', 'B', 'Factory']);
  });

  it('keeps variable declarators and reads multiline static prototypes with CRLF', () => {
    const result = extractFromSource('api.h', [
      'static',
      'int Hidden(void);',
      'int Public(void), value;',
      'int (*callback)(int), Other(void);',
      '',
    ].join('\r\n'), 'objc');
    expect(result.errors).toEqual([]);
    const functions = result.nodes.filter(n => n.kind === 'function');
    expect(functions.map(n => n.name)).toEqual(['Hidden', 'Public', 'Other']);
    expect(functions.find(n => n.name === 'Hidden')?.isStatic).toBe(true);
    expect(functions.find(n => n.name === 'Public')?.isStatic).toBe(false);
    expect(result.nodes.filter(n => n.kind === 'variable').map(n => n.name))
      .toEqual(['value']);
  });

  it('does not turn parameters or local declarations into global functions', () => {
    const result = extractFromSource('api.m', `
void Run(int (*callback)(int)) { extern int Local(int); callback(1); }
@interface Worker
- (void)work;
@end
@implementation Worker
- (void)work { extern int MethodLocal(int); }
@end
`, 'objc');
    expect(result.errors).toEqual([]);
    expect(result.nodes.filter(n => n.kind === 'function').map(n => n.name)).toEqual(['Run']);
  });

  it('keeps calls linked to an available implementation, rather than its header prototype', async () => {
    const cg = await project({
      'API.h': 'int Calculate(int n);\n',
      'API.m': '#import "API.h"\nint Calculate(int n) { return n + 1; }\n',
      'Use.m': '#import "API.h"\nint Use(void) { return Calculate(2); }\n',
    });
    const caller = cg.getNodesByName('Use').find(n => n.kind === 'function')!;
    const calls = cg.getOutgoingEdges(caller.id).filter(e => e.kind === 'calls')
      .map(e => cg.getNode(e.target)).map(n => `${n?.name} ${n?.filePath}`);
    expect(calls).toEqual(['Calculate API.m']);
    expect(cg.getNodesByName('Calculate').filter(n => n.kind === 'function').map(n => n.filePath).sort())
      .toEqual(['API.h', 'API.m']);
  });

  it('can resolve an external API known only through its imported header', async () => {
    const cg = await project({
      'API.h': 'int External(int n);\n',
      'Use.m': '#import "API.h"\nint Use(void) { return External(2); }\n',
    });
    const caller = cg.getNodesByName('Use').find(n => n.kind === 'function')!;
    const calls = cg.getOutgoingEdges(caller.id).filter(e => e.kind === 'calls')
      .map(e => cg.getNode(e.target)).map(n => `${n?.name} ${n?.filePath}`);
    expect(calls).toEqual(['External API.h']);
  });

  for (const [label, extra] of Object.entries({
    unrelated: { 'Other.m': 'int External(int n) { return n; }\n' },
    static: { 'Other.m': '#import "API.h"\nstatic int External(int n) { return n; }\n' },
    ambiguous: {
      'A.m': '#import "API.h"\nint External(int n) { return n; }\n',
      'B.m': '#import "API.h"\nint External(int n) { return n; }\n',
    },
  })) {
    it(`preserves conservative or existing resolution with ${label} definitions`, async () => {
      const cg = await project({
        'API.h': 'int External(int n);\n',
        'Use.m': '#import "API.h"\nint Use(void) { return External(2); }\n',
        ...extra,
      });
      const caller = cg.getNodesByName('Use').find(n => n.kind === 'function')!;
      const calls = cg.getOutgoingEdges(caller.id).filter(e => e.kind === 'calls')
        .map(e => cg.getNode(e.target)).map(n => `${n?.name} ${n?.filePath}`);
      // C-linkage definitions need not include the declaring header. The
      // unchanged 1.6.7 matcher already chooses Other.m, or A.m when ambiguous.
      expect(calls).toEqual([label === 'ambiguous' ? 'External A.m' : label === 'unrelated' ? 'External Other.m' : 'External API.h']);
    });
  }

  it('refreshes declaration/implementation choices after adding and removing an implementation', async () => {
    const cg = await project({
      'API.h': 'int External(int n);\n',
      'Use.m': '#import "API.h"\nint Use(void) { return External(2); }\n',
    });
    const targets = () => {
      const caller = cg.getNodesByName('Use').find(n => n.kind === 'function')!;
      return cg.getOutgoingEdges(caller.id).filter(e => e.kind === 'calls')
        .map(e => cg.getNode(e.target)?.filePath);
    };
    expect(targets()).toEqual(['API.h']);
    fs.writeFileSync(path.join(root, 'API.m'), '#import "API.h"\nint External(int n) { return n; }\n');
    await cg.sync();
    expect(targets()).toEqual(['API.m']);
    fs.unlinkSync(path.join(root, 'API.m'));
    await cg.sync();
    expect(targets()).toEqual(['API.h']);
  });

  it('uses resolved nested header imports and does not borrow static from the preceding line', async () => {
    const cg = await project({
      'native/API.h': 'int External(int n);\n',
      'native/API.m': '#import "API.h"\nstatic int count;\nint External(int n) { return n + count; }\n',
      'native/Use.m': '#import "API.h"\nint Use(void) { return External(2); }\n',
    });
    const caller = cg.getNodesByName('Use').find(n => n.kind === 'function')!;
    const calls = cg.getOutgoingEdges(caller.id).filter(e => e.kind === 'calls')
      .map(e => cg.getNode(e.target)?.filePath);
    expect(calls).toEqual(['native/API.m']);
  });

  it('does not replace a header-only API with a multiline attributed static definition', async () => {
    const cg = await project({
      'API.h': 'int External(int n);\n',
      'Other.m': '__attribute__((unused))\nstatic\nint External(int n) { return n; }\n',
      'Use.m': '#import "API.h"\nint Use(void) { return External(2); }\n',
    });
    const caller = cg.getNodesByName('Use').find(n => n.kind === 'function')!;
    const targets = cg.getOutgoingEdges(caller.id).filter(e => e.kind === 'calls')
      .map(e => cg.getNode(e.target)?.filePath);
    expect(targets).toEqual(['API.h']);
  });

  for (const extension of ['c', 'cpp']) {
    it(`keeps a ${extension} implementation on a line with a later static function`, async () => {
      const cg = await project({
        'API.h': 'int External(int n);\n',
        [`API.${extension}`]: 'int External(int n) { return n; } static int Private(int n) { return n; }\n',
        'Use.m': '#import "API.h"\nint Use(void) { return External(2); }\n',
      });
      const caller = cg.getNodesByName('Use').find(n => n.kind === 'function')!;
      const targets = cg.getOutgoingEdges(caller.id).filter(e => e.kind === 'calls')
        .map(e => cg.getNode(e.target)?.filePath);
      expect(targets).toEqual([`API.${extension}`]);
    });
  }

  for (const [label, files, expected] of [
    ['Swift callers', {
      'API.h': 'int External(int n);\n',
      'API.m': '#import "API.h"\nint External(int n) { return n; }\n',
      'Use.swift': 'import Foundation\nfunc Use() -> Int32 { return External(2) }\n',
    }, 'API.m'],
    ['Swift C exports', {
      'API.h': 'int External(int n);\n',
      'API.swift': '@_cdecl("External")\npublic func External(_ n: Int32) -> Int32 { return n }\n',
      'Use.m': '#import "API.h"\nint Use(void) { return External(2); }\n',
    }, 'API.swift'],
    ['an unrelated Swift function', {
      'API.h': 'int External(int n);\n',
      'API.swift': 'private func External(_ n: Int32) -> Int32 { return n }\n',
      'Use.m': '#import "API.h"\nint Use(void) { return External(2); }\n',
    }, 'API.h'],
    ['Swift header-only calls', {
      'API.h': 'int External(int n);\n',
      'Use.swift': 'import Foundation\nfunc Use() -> Int32 { return External(2) }\n',
    }, 'API.h'],
  ] as const) {
    it(`preserves native interoperability for ${label}`, async () => {
      const cg = await project(files);
      const caller = cg.getNodesByName('Use').find(n => n.kind === 'function')!;
      const targets = cg.getOutgoingEdges(caller.id).filter(e => e.kind === 'calls')
        .map(e => cg.getNode(e.target)?.filePath);
      expect(targets).toEqual([expected]);
    });
  }

  it('keeps a function handed on as a value linked to its local definition', async () => {
    const cg = await project({
      'API.m': 'static int External(int n);\nint Use(void) { int (*callback)(int) = External; return callback(2); }\nstatic int External(int n) { return n; }\n',
    });
    const caller = cg.getNodesByName('Use').find(n => n.kind === 'function')!;
    const targets = cg.getOutgoingEdges(caller.id).filter(e => e.kind !== 'contains')
      .map(e => cg.getNode(e.target)).filter(n => n?.name === 'External');
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.every(n => n?.startLine === 3)).toBe(true);
  });
});
