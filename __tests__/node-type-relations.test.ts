/**
 * `codegraph_node` on a type names its direct supertypes and subtypes (#1328).
 * Before, a class's answer named neither, and finding its superclass took a
 * query against the database.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { directTypeRelations } from '../src/graph/type-hierarchy';
import type { Node } from '../src/types';

const JAVA: Record<string, string> = {
  'Processor.java': `package p;
class Processor {
  void start() { }
}
`,
  'Closer.java': `package p;
interface Closer {
  void close();
}
`,
  'BinaryProcessor.java': `package p;
class BinaryProcessor extends Processor implements Closer {
  public void close() { }
}
`,
  'AudioProcessor.java': `package p;
class AudioProcessor extends BinaryProcessor {
  void audio() { }
}
`,
  'CameraProcessor.java': `package p;
class CameraProcessor extends BinaryProcessor {
  void camera() { }
}
`,
  'External.java': `package p;
class External extends java.util.ArrayList {
  void own() { new AudioProcessor().audio(); }
}
`,
};

describe('codegraph_node names the types above and below a type', () => {
  let dir: string;
  let cg: CodeGraph;
  let handler: ToolHandler;

  const node = async (symbol: string, includeCode = true): Promise<string> => {
    const result = await handler.execute('codegraph_node', { symbol, includeCode });
    expect(result.isError).toBeFalsy();
    return result.content[0]!.text;
  };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-node-relations-'));
    const files = { ...JAVA, 'Wide.java': 'package p;\nclass Wide {\n  void w() { }\n}\n' };
    for (let i = 10; i < 25; i++) {
      files[`Leaf${i}.java`] = `package p;\nclass Leaf${i} extends Wide {\n}\n`;
    }
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    handler = new ToolHandler(cg);
  });

  afterAll(() => {
    cg?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a class: its superclass, its interface and its direct subclasses', async () => {
    const text = await node('BinaryProcessor');
    expect(text).toContain('**Extends:** Processor (Processor.java:2)');
    expect(text).toContain('**Implements:** Closer (Closer.java:2)');
    expect(text).toContain('**Extended by:** AudioProcessor (AudioProcessor.java:2), CameraProcessor (CameraProcessor.java:2)');
    // Above the members, where a long member list can't push them out.
    expect(text.indexOf('**Extended by:**')).toBeLessThan(text.indexOf('**Members ('));
  });

  it('without code, the same lines', async () => {
    expect(await node('BinaryProcessor', false)).toContain('**Extends:** Processor (Processor.java:2)');
  });

  it('an interface: what implements it', async () => {
    const text = await node('Closer');
    expect(text).toContain('**Implemented by:** BinaryProcessor (BinaryProcessor.java:2)');
    expect(text).not.toContain('**Extended by:**');
  });

  it('one step each way: a grandchild is not a subclass of its grandparent', async () => {
    const text = await node('Processor');
    expect(text).toContain('**Extended by:** BinaryProcessor (BinaryProcessor.java:2)');
    expect(text).not.toContain('AudioProcessor');
    expect(await node('AudioProcessor')).toMatch(/^\*\*Extends:\*\* BinaryProcessor \(BinaryProcessor\.java:2\)$/m);
  });

  it('many subclasses are capped, and the rest are counted', async () => {
    const text = await node('Wide');
    expect(text).toContain('Leaf21 (Leaf21.java:2), +3 more');
    expect(text).not.toContain('Leaf22');
  });

  it('a superclass outside the index is not named, and a method gets no such lines', async () => {
    const relations = /\*\*(Extends|Implements|Extended by|Implemented by):\*\*/;
    expect(await node('External')).not.toMatch(relations);
    expect(await node('audio')).not.toMatch(relations);
  });

  it('a file changed since the last sync still gets the lines', async () => {
    const file = path.join(dir, 'CameraProcessor.java');
    const before = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, `// moved\n${before}`);
    try {
      const text = await node('CameraProcessor');
      expect(text).toContain('changed on disk');
      expect(text).toContain('**Extends:** BinaryProcessor (BinaryProcessor.java:2)');
    } finally {
      fs.writeFileSync(file, before);
    }
  });
});

describe('codegraph_node type relations in other shapes', () => {
  const dirs: string[] = [];
  const index = async (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-node-relations-'));
    dirs.push(dir);
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
    const cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    const handler = new ToolHandler(cg);
    return {
      cg,
      node: async (symbol: string) =>
        (await handler.execute('codegraph_node', { symbol, includeCode: true })).content[0]!.text,
    };
  };

  afterAll(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('past the hierarchy walk\'s cap, both lines are there with true counts', async () => {
    const wide = Array.from({ length: 450 }, (_, i) => `export class C${i} extends Base { c${i}() {} }`);
    const impl = Array.from({ length: 15 }, (_, i) => `export class D${i} implements Base { b() {} }`);
    const { cg, node } = await index({ 'base.ts': ['export class Base { b() {} }', ...wide, ...impl].join('\n') });
    try {
      const text = await node('Base');
      expect(text).toMatch(/^\*\*Extended by:\*\* C0 .*, \+438 more$/m);
      expect(text).toMatch(/^\*\*Implemented by:\*\* D0 .*, \+3 more$/m);
    } finally {
      cg.close();
    }
  });

  it('a trait implemented twice for one generic type names the type once', async () => {
    const { cg, node } = await index({
      'lib.rs': `pub trait Named { fn name(&self); }
pub struct Wrap<T> { v: T }
impl Named for Wrap<u8> { fn name(&self) {} }
impl Named for Wrap<u16> { fn name(&self) {} }
`,
    });
    try {
      expect(await node('Named')).toMatch(/^\*\*Implemented by:\*\* Wrap \(lib\.rs:2\)$/m);
    } finally {
      cg.close();
    }
  });

  it('a Ruby module names the classes that include it', async () => {
    const { cg, node } = await index({
      'greet.rb': 'module Greet\n  def hi; end\nend\n\nclass Person\n  include Greet\n  def walk; end\nend\n',
    });
    try {
      expect(await node('Greet')).toContain('**Implemented by:** Person (greet.rb:5)');
      expect(await node('Person')).toContain('**Implements:** Greet (greet.rb:1)');
    } finally {
      cg.close();
    }
  });

  it('a Scala object names the trait it extends', async () => {
    const { cg, node } = await index({
      'a.scala': 'trait Runner { def go(): Unit }\nobject Main extends Runner { def go(): Unit = () }\n',
    });
    try {
      expect(await node('Main')).toContain('**Extends:** Runner (a.scala:1)');
      expect(await node('Runner')).toContain('**Extended by:** Main (a.scala:2)');
    } finally {
      cg.close();
    }
  });

  it('an Erlang behaviour names the modules that implement it', async () => {
    const { cg, node } = await index({
      'beh.erl': '-module(beh).\n-callback run() -> ok.\n',
      'impl.erl': '-module(impl).\n-behaviour(beh).\n-export([run/0]).\nrun() -> ok.\n',
    });
    try {
      expect(await node('beh')).toContain('**Implemented by:** impl (impl.erl:1)');
      expect(await node('impl')).toContain('**Implements:** beh (beh.erl:1)');
    } finally {
      cg.close();
    }
  });

  it('a class that both extends and implements one type is under Extends alone', async () => {
    const { cg, node } = await index({
      'base.ts': 'export class Base { b() {} }\nexport class Both extends Base implements Base { c() {} }\n',
    });
    try {
      const [both] = cg.getNodesByName('Both');
      expect(cg.getOutgoingEdges(both!.id).map((e) => e.kind).filter((k) => k !== 'contains').sort()).toEqual(['extends', 'implements']);
      for (const text of [await node('Both'), await node('Base')]) expect(text).not.toMatch(/Implement/);
      expect(await node('Both')).toContain('**Extends:** Base (base.ts:1)');
      expect(await node('Base')).toContain('**Extended by:** Both (base.ts:2)');
    } finally {
      cg.close();
    }
  });

  it('a Go struct that satisfies an interface is marked as inferred', async () => {
    const { cg, node } = await index({
      'go.mod': 'module example.com/clock\n',
      'clock.go': 'package clock\n\ntype Clock interface {\n\tNow() int\n}\n\ntype Fixed struct{}\n\nfunc (f Fixed) Now() int { return 1 }\n',
    });
    try {
      expect(await node('Clock')).toContain('**Implemented by:** Fixed (clock.go:7) [inferred: go implements]');
    } finally {
      cg.close();
    }
  });
});

describe('directTypeRelations', () => {
  it.each([[['implements', 'extends']], [['extends', 'implements']]])('extends wins, whichever edge is read first: %s', (kinds) => {
    const type = (id: string) => ({ id, kind: 'class', name: id, filePath: `${id}.ts`, startLine: 1 }) as Node;
    const stub: any = {
      getOutgoingEdgesFrom: () => [],
      getIncomingEdgesTo: () => kinds.map((kind) => ({ source: 'Sub', target: 'Base', kind })),
      getNodesByIds: (ids: string[]) => new Map(ids.map((id) => [id, type(id)])),
    };
    const { supertypes, subtypes } = directTypeRelations(stub, type('Base'));
    expect(supertypes).toEqual([]);
    expect(subtypes.map((e) => [e.node.name, e.relation])).toEqual([['Sub', 'extends']]);
  });
});
