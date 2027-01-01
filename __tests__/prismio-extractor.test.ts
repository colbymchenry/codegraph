import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { PrismioExtractor } from '../src/extraction/prismio-extractor';
import {
  detectLanguage,
  initGrammars,
  isLanguageSupported,
  isGrammarLoaded,
  loadGrammarsForLanguages,
} from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['prismio']);
});

const extract = (source: string) => {
  const result = new PrismioExtractor('src/sample.psm', source).extract();
  expect(result.errors).toEqual([]);
  const node = (kind: string, qualified: string) =>
    result.nodes.find((n) => n.kind === kind && n.qualifiedName === qualified);
  const callsFrom = (qualified: string) => {
    const from = result.nodes.find((n) => n.qualifiedName === qualified);
    return result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls' && r.fromNodeId === from?.id)
      .map((r) => r.referenceName);
  };
  return { ...result, node, callsFrom };
};

describe('Prismio extraction', () => {
  it('registers .psm as the prismio language', () => {
    expect(detectLanguage('src/main.psm')).toBe('prismio');
    expect(isLanguageSupported('prismio')).toBe(true);
    expect(isGrammarLoaded('prismio')).toBe(true);
  });

  it('extracts declarations with their members, docs and visibility', () => {
    const { node } = extract(`
// Represents a 2D point.
@derive(Debug)
public struct Point {
    public x: Int,
    public y: Int
    meta: Meta
    type: Int,
    align: Int
}

public enum Color { Red, Green, Blue(Int) }

codeset Status: U16 {
    Ok = 200,
    Missing = 404
}

public type Alias = Point
typelist Row { Int, String }
public const ORIGIN = 0
let mut counter: Int = 0
extern let mut optind: Int

private fn helper(p: Point) -> Meta { return p.meta }

public extern fn rt_alloc(n: Int) -> Ptr produce(rt_free)
`);
    const point = node('struct', 'Point');
    expect(point).toMatchObject({ visibility: 'public', isExported: true, startLine: 4, endLine: 10 });
    expect(point?.docstring).toBe('Represents a 2D point.');
    expect(point?.decorators).toEqual(['derive']);
    for (const field of ['x', 'y', 'meta', 'type', 'align']) expect(node('field', `Point::${field}`)).toBeDefined();
    for (const variant of ['Red', 'Green', 'Blue']) expect(node('enum_member', `Color::${variant}`)).toBeDefined();
    expect(node('enum', 'Status')).toBeDefined();
    expect(node('enum_member', 'Status::Missing')).toBeDefined();
    expect(node('type_alias', 'Alias')).toBeDefined();
    expect(node('type_alias', 'Row')).toBeDefined();
    expect(node('constant', 'ORIGIN')).toBeDefined();
    expect(node('variable', 'counter')).toBeDefined();
    expect(node('variable', 'optind')).toBeDefined();
    expect(node('function', 'helper')).toMatchObject({ visibility: 'private', returnType: 'Meta' });
    expect(node('function', 'rt_alloc')?.signature).toBe('public extern fn rt_alloc(n: Int) -> Ptr produce(rt_free)');
  });

  it('keeps a body whose header runs over several lines, or whose braces sit on their own', () => {
    const { node, callsFrom } = extract(`
public fn longHeader(first: Int,
                     second: Int)
                     -> Int
{
    combine(first, second)
}

fn oneLine() -> Int { return inner() }

fn after() {}
`);
    expect(node('function', 'longHeader')).toMatchObject({ startLine: 2, endLine: 7 });
    expect(callsFrom('longHeader')).toEqual(['combine']);
    expect(callsFrom('oneLine')).toEqual(['inner']);
    expect(node('function', 'after')).toBeDefined();
  });

  it('reads generics, contextual words used as names, and nested functions', () => {
    const { node, callsFrom } = extract(`
fn pick<F: Fn(Int) -> Bool, T: Ord<Vec<Int>>>(f: F) -> Bool {
    fn step(n: Int) -> Int { return join(n) }
    let v = Vec<Int>.withCapacity(4)
    free(v)
    return f(step(1))
}
`);
    expect(node('function', 'pick')).toBeDefined();
    expect(node('function', 'pick::step')).toBeDefined();
    expect(callsFrom('pick::step')).toEqual(['join']);
    expect(callsFrom('pick')).toEqual(['Vec.withCapacity', 'free', 'f', 'step']);
  });

  it('names a method call by the receiver type the file states', () => {
    const { node, callsFrom } = extract(`
struct Point { x: Int }

trait Drawable {
    fn draw(self)
}

impl Drawable for Point {
    fn draw(self) {
        self.paint()
        io.println("p")
        "a".concat("b")
    }
}

impl Point {
    public prop doubled(self) -> Int { return self.x * 2 }
    fn paint(self) {}
}

fn show(p: inout Point) {
    let q = Point { x: 1 }
    let r: Point = make()
    p.draw()
    q.draw()
    r.draw()
    build().draw()
}
`);
    expect(node('method', 'Point::draw')).toMatchObject({ visibility: 'public' });
    expect(node('method', 'Drawable::draw')).toBeDefined();
    expect(node('property', 'Point::doubled')).toBeDefined();
    expect(callsFrom('Point::draw')).toEqual(['Point.paint', 'io.println', 'String.concat']);
    expect(callsFrom('show')).toEqual(['make', 'Point.draw', 'Point.draw', 'Point.draw', 'build', '_.draw']);
  });

  it('ignores comments and string text, and reads interpolations', () => {
    const { callsFrom } = extract(`
/* fake() /* nested() */ still() */
fn f() {
    let a = "notACall() } {" // fake()
    let b = "count=\${format(pick("}"))} tail()"
    let c = """
        raw() \${inside()}
    """
    let d = '}'
    last()
}
`);
    expect(callsFrom('f')).toEqual(['format', 'pick', 'inside', 'last']);
  });

  it('extracts every import form', () => {
    const { nodes } = extract(`
import ir.bridge // trailing comment
import std.io as out
import {
    lexer,
    token as t
} from parse
from std import {string}
import std.*
import * from aif
linux { import std.sys.syscall }
`);
    expect(nodes.filter((n) => n.kind === 'import').map((n) => n.name)).toEqual([
      'ir.bridge', 'std.io', 'parse.lexer', 'parse.token', 'std.string', 'std', 'aif', 'std.sys.syscall',
    ]);
  });
});

describe('Prismio resolution', () => {
  let dir: string | undefined;
  let graph: CodeGraph | undefined;

  afterEach(() => {
    graph?.close();
    graph = undefined;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const index = async (files: Record<string, string>) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-prismio-'));
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    graph = await CodeGraph.init(dir, { index: true });
    return graph;
  };
  const calleesOf = (file: string, qualified: string) => {
    const from = graph!.getNodesInFile(file).find((n) => n.qualifiedName === qualified)!;
    return graph!
      .getOutgoingEdges(from.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => graph!.getNode(e.target)!.qualifiedName)
      .sort();
  };

  it('keeps a nested function to the function it is written in', async () => {
    await index({
      'src/main.psm': `
import util

fn a() {
    fn step() {}
    step()
}

fn b() {
    fn step() {}
    step()
}

fn c() { step() }
`,
      'src/util.psm': 'public fn step() {}\n',
    });
    expect(calleesOf('src/main.psm', 'a')).toEqual(['a::step']);
    expect(calleesOf('src/main.psm', 'b')).toEqual(['b::step']);
    expect(calleesOf('src/main.psm', 'c')).toEqual(['step']);
  });

  it('imports every module of a directory, and leaves a Vec method on an unknown receiver alone', async () => {
    await index({
      'src/main.psm': `
import parts.*

fn main() {
    let items = load()
    items.push(1)
}
`,
      'src/parts/buffer.psm': `
public struct Buffer {}

impl Buffer {
    public fn push(inout self, value: Int) {}
}
`,
      'src/parts/source.psm': 'public fn load() -> Int { return 0 }\n',
    });
    const file = graph!.getNodesInFile('src/main.psm').find((n) => n.kind === 'file')!;
    const imported = graph!
      .getOutgoingEdges(file.id)
      .filter((e) => e.kind === 'imports')
      .map((e) => graph!.getNode(e.target)!.filePath)
      .sort();
    expect(imported).toEqual(['src/parts/buffer.psm', 'src/parts/source.psm']);
    expect(calleesOf('src/main.psm', 'main')).toEqual(['load']);
  });

  it('follows imports, visibility, receiver types, traits and extern C functions', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-prismio-'));
    const files: Record<string, string> = {
      'src/main.psm': `
import shapes.point
import util.text as text

fn helper() {}

fn main() {
    helper()
    let p = Point.origin()
    p.draw()
    text.shout("hi")
    hidden()
    native_tick()
    paint(p)
    show(p)
}

fn show(d: Drawable) { d.draw() }

extern fn native_tick()
`,
      'src/shapes/point.psm': `
import shapes.drawable

public struct Point { public x: Int }

impl Point {
    public fn origin() -> Point { return Point { x: 0 } }
}

impl Drawable for Point {
    fn draw(self) {}
}

public fn paint(p: Point) {}
`,
      'src/shapes/drawable.psm': `
trait Drawable {
    fn draw(self)
}
`,
      'src/util/text.psm': `
public fn shout(s: String) {}
public fn shout(n: Int, m: Int) {}
fn hidden() {}
`,
      // Same names, imported by nothing: private, so never a target.
      'src/other/decoy.psm': `
fn helper() {}
fn shout(s: String) {}
`,
      'runtime/tick.c': `
void native_tick(void) {}
`,
    };
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    graph = await CodeGraph.init(dir, { index: true });

    const find = (file: string, qualified: string) => {
      const node = graph!.getNodesInFile(file).find((n) => n.qualifiedName === qualified && n.kind !== 'import');
      expect(node, `${file} ${qualified}`).toBeDefined();
      return node!;
    };
    const callees = (file: string, qualified: string) =>
      graph!
        .getOutgoingEdges(find(file, qualified).id)
        .filter((e) => e.kind === 'calls')
        .map((e) => {
          const target = graph!.getNode(e.target)!;
          return `${target.filePath} ${target.qualifiedName}`;
        })
        .sort();

    expect(callees('src/main.psm', 'main')).toEqual([
      'src/main.psm helper',
      'src/main.psm native_tick',
      'src/main.psm show',
      'src/shapes/point.psm Point::draw',
      'src/shapes/point.psm Point::origin',
      'src/shapes/point.psm paint',
      'src/util/text.psm shout',
    ]);
    // The call through the trait, and the trait method onto what implements it.
    expect(callees('src/main.psm', 'show')).toEqual(['src/shapes/drawable.psm Drawable::draw']);
    expect(callees('src/shapes/drawable.psm', 'Drawable::draw')).toEqual(['src/shapes/point.psm Point::draw']);
    // The declaration onto the C definition.
    expect(callees('src/main.psm', 'native_tick')).toEqual(['runtime/tick.c native_tick']);

    const imported = graph
      .getOutgoingEdges(find('src/main.psm', 'src/main.psm').id)
      .filter((e) => e.kind === 'imports')
      .map((e) => graph!.getNode(e.target)!.filePath)
      .sort();
    expect(imported).toEqual(['src/shapes/point.psm', 'src/util/text.psm']);
  });

  it('tells overloads apart by argument type, and follows values handed on', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-prismio-'));
    fs.writeFileSync(path.join(dir, 'bundle.psm'), `
public struct Bundle { public n: Int }
public fn tr(inout b: Bundle, key: String) {}
public fn open() -> Cursor { return Cursor { n: 0 } }
public struct Cursor { public n: Int }
impl Cursor { public fn advance(self) {} }
`);
    fs.writeFileSync(path.join(dir, 'main.psm'), `
import bundle

struct Scope { bundles: Vec<Bundle> }
struct Hooks { draw: fn() }

fn tr(scope: Scope, key: String) { tr(scope.bundles[0], key) }
fn blank() -> Int { return 0 }
fn paintNothing() {}

fn main(size: Int = blank()) {
    let cursor = open()
    cursor.advance()
    let hooks = Hooks { draw: paintNothing }
}
`);
    graph = await CodeGraph.init(dir, { index: true });

    const targets = (name: string) => {
      const from = graph!.getNodesInFile('main.psm').find((n) => n.name === name && n.kind === 'function')!;
      return graph!
        .getOutgoingEdges(from.id)
        .filter((e) => e.kind === 'calls' || (e.kind === 'references' && e.metadata?.fnRef))
        .map((e) => {
          const target = graph!.getNode(e.target)!;
          return `${target.filePath} ${target.qualifiedName}`;
        })
        .sort();
    };
    expect(targets('tr')).toEqual(['bundle.psm tr']);
    expect(targets('main')).toEqual([
      'bundle.psm Cursor::advance',
      'bundle.psm open',
      'main.psm blank',
      'main.psm paintNothing',
    ]);
  });
});
