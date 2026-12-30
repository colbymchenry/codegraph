/**
 * What an F# name means is decided by the syntax tree, as the compiler decides
 * it: where the name is written (a type, a pattern, a call, a value), what the
 * arguments of a call are, which keywords a declaration carries. Never by its
 * letter case, and never by reading the source text again.
 */
import { describe, it, expect, afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { loadGrammarsForLanguages } from '../src/extraction/grammars';
import { readFileFacts } from '../src/extraction/languages/fsharp-store';
import { extractFromSource } from '../src/extraction/tree-sitter';

describe('F# names bound by the syntax tree', () => {
  let dir = '';
  let project: CodeGraph;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-syntax-'));
    const files: Record<string, string> = {
      'Facts.fs': `module Facts

type Tag = Tag of string

type Box() =
    member this.Add(x: string) = x.Length
    member this.Add(x: int) = x
    member self.Twice(x: int) = self.Add(x)
    member this.scale(size: int) = size

type Bag() =
    member this.Put(x: int) = x
    member this.Put(x: string) = x.Length

type point = { px: int }

module utils =
    let limit = 3
    let helper () = limit

let size = 2
let Other () = 1
let Check (b: bool) = b

let annotatedArg (b: Box) (x: int) = b.Add(x)
let boundArg (b: Bag) = let s = "a" in b.Put(s)
let patternArg (b: Bag) (t: Tag) = match t with Tag s -> b.Put(s)
let commentedArg (b: Box) = b.Add((* count *) 1)
let lowercaseNamed (b: Box) = b.scale(size = 2)
let pascalEquality () = Check (size = 2)
let lowercaseType (p: point) = p.px
let lowercaseModule () = utils.helper () + utils.limit
let patternBinding x = match x with Other -> 1
let tupleType (p: int * Tag) = p
let multiLine (t:
                 Tag) = t
let make () = Tag "a"
`,
      'Keywords.fs': `module Keywords

type S = (* a value type *) struct
    val X: int
end

type Calc =
    static member Twice x = x * 2

type Plain() =
    [<System.Obsolete("static")>]
    member this.Go x = x

[<AbstractClass>]
type Shape() =
    abstract Name : (* not int -> int *) string

module A =
    let f n = n

module B =
    open A
    [<System.Obsolete("rec")>]
    let f n = f n

module UseCalc =
    open (* the static members *) type Calc
    let four () = Twice 2
`,
      'Global.fs': `namespace (* top *) global

module Util =
    let g () = 1
`,
      'App.fs': `module App

let run () = Util.g ()
`,
      'Pricing.fs': `namespace Shop

module Pricing =
    [<CompiledName "Apply">]
    let discount x = x
`,
      'Web.cs': 'using Shop;\nnamespace Web { class Page { void Render() { Pricing.Apply(1); } } }\n',
    };
    for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), content);
    project = await CodeGraph.init(dir, { index: true });
  });

  afterAll(() => {
    project?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const nodeIn = (file: string, name: string) => project.getNodesInFile(file).find((n) => n.name === name)!;
  const edgesOf = (file: string, name: string, kinds: string[]): string[] => {
    const out = project.getOutgoingEdgesFrom([nodeIn(file, name).id]).filter((e) => kinds.includes(e.kind)).map((e) => {
      const t = project.getNode(e.target)!;
      return `${e.kind}:${t.qualifiedName}@${t.startLine}`;
    });
    return [...new Set(out)].sort();
  };

  describe('overloads by the arguments the tree shows', () => {
    it('reads an argument\'s type from its annotation', () => {
      expect(edgesOf('Facts.fs', 'annotatedArg', ['calls'])).toEqual(['calls:Facts::Box::Add@7']);
    });
    it('reads an argument\'s type from the literal it is bound to', () => {
      expect(edgesOf('Facts.fs', 'boundArg', ['calls'])).toEqual(['calls:Facts::Bag::Put@13']);
    });
    it('reads an argument\'s type from the case field a pattern binds', () => {
      expect(edgesOf('Facts.fs', 'patternArg', ['calls'])).toEqual(['calls:Facts::Bag::Put@13']);
    });
    it('reads a literal argument past a comment', () => {
      expect(edgesOf('Facts.fs', 'commentedArg', ['calls'])).toEqual(['calls:Facts::Box::Add@7']);
    });
    it('reads a member called through any self identifier', () => {
      expect(edgesOf('Facts.fs', 'Twice', ['calls'])).toEqual(['calls:Facts::Box::Add@7']);
    });
  });

  describe('where a name is written, not how it is spelled', () => {
    it('reads `size = 2` in a method\'s arguments as a named argument, whatever the method\'s case', () => {
      expect(edgesOf('Facts.fs', 'lowercaseNamed', ['references'])).not.toContain('references:Facts::size@21');
    });
    it('reads `size = 2` handed to a function as an equality, whatever the function\'s case', () => {
      expect(edgesOf('Facts.fs', 'pascalEquality', ['references'])).toEqual(['references:Facts::size@21']);
    });
    it('links a type written in lower case', () => {
      expect(edgesOf('Facts.fs', 'lowercaseType', ['references'])).toContain('references:Facts::point@15');
    });
    it('reaches a module written in lower case through its name', () => {
      expect(edgesOf('Facts.fs', 'lowercaseModule', ['calls', 'references'])).toEqual([
        'calls:Facts::utils::helper@19',
        'references:Facts::utils::limit@18',
      ]);
    });
    it('reads a capitalised name in a pattern as a new binding when no case of that name is in scope', () => {
      expect(edgesOf('Facts.fs', 'patternBinding', ['references'])).toEqual([]);
    });
    it('reads a name inside a tuple type as the type', () => {
      expect(edgesOf('Facts.fs', 'tupleType', ['references'])).toEqual(['references:Facts::Tag@3']);
    });
    it('reads an annotation that runs onto the next line as the type', () => {
      expect(edgesOf('Facts.fs', 'multiLine', ['references'])).toEqual(['references:Facts::Tag@3']);
    });
    it('reads a call of a single-case union\'s name as its case', () => {
      expect(edgesOf('Facts.fs', 'make', ['calls'])).toEqual(['calls:Facts::Tag::Tag@3']);
    });
  });

  describe('keywords and attributes as the tree holds them', () => {
    it('reads `struct` past a comment', () => {
      expect(nodeIn('Keywords.fs', 'S').kind).toBe('struct');
    });
    it('reads `static` from the keyword, not from an attribute\'s text', () => {
      expect(nodeIn('Keywords.fs', 'Go').isStatic).toBeFalsy();
    });
    it('reads `rec` from the keyword, not from an attribute\'s text', () => {
      const f = project.getNodesInFile('Keywords.fs').find((n) => n.name === 'f' && n.qualifiedName.includes('B'))!;
      const targets = project.getOutgoingEdgesFrom([f.id]).filter((e) => e.kind === 'calls').map((e) => project.getNode(e.target)!.qualifiedName);
      expect(targets).toEqual(['Keywords::A::f']);
    });
    it('reads an abstract member as a property when its type is no function, whatever a comment says', () => {
      expect(nodeIn('Keywords.fs', 'Name').kind).toBe('property');
    });
    it('reads `open type` past a comment', () => {
      expect(edgesOf('Keywords.fs', 'four', ['calls'])).toEqual(['calls:Keywords::Calc::Twice@8']);
    });
    it('reads `namespace global` past a comment', () => {
      expect(edgesOf('App.fs', 'run', ['calls'])).toEqual(['calls:global::Util::g@4']);
    });
    it('reads `CompiledName` written without parentheses', () => {
      expect(edgesOf('Web.cs', 'Render', ['calls'])).toEqual(['calls:Shop::Pricing::discount@5']);
    });
  });
});

describe('fsharp.db follows codegraph.db', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-store-'));
    fs.writeFileSync(path.join(dir, 'Lib.fs'), `module Lib

type Box() =
    member this.Add(x: string) = x.Length
    member this.Add(x: int) = x
`);
    fs.writeFileSync(path.join(dir, 'Use.fs'), 'module Use\n\nopen Lib\n\nlet go (b: Box) (x: int) = b.Add(x)\n');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const addTargets = (graph: CodeGraph): string[] => {
    const go = graph.getNodesInFile('Use.fs').find((n) => n.name === 'go')!;
    return graph.getOutgoingEdgesFrom([go.id]).filter((e) => e.kind === 'calls').map((e) => `${graph.getNode(e.target)!.qualifiedName}@${graph.getNode(e.target)!.startLine}`);
  };

  /** The files `fsharp.db` holds what the tree shows about. */
  const storedFiles = (): string[] => {
    const { db } = createDatabase(path.join(dir, '.codegraph', 'fsharp.db'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT file FROM files ORDER BY file').all() as Array<{ file: string }>;
      return rows.map((r) => r.file);
    } finally {
      db.close();
    }
  };

  it('reads what a sync changes in one file when it resolves a call from it', async () => {
    const graph = await CodeGraph.init(dir, { index: true });
    try {
      expect(addTargets(graph)).toEqual(['Lib::Box::Add@5']);
      fs.writeFileSync(path.join(dir, 'Use.fs'), 'module Use\n\nopen Lib\n\nlet go (b: Box) (x: string) = b.Add(x)\n');
      await graph.sync();
      expect(addTargets(graph)).toEqual(['Lib::Box::Add@4']);
    } finally {
      graph.close();
    }
  });

  it('holds nothing of a file gone by the time codegraph.db is built anew', async () => {
    const graph = await CodeGraph.init(dir, { index: true });
    graph.close();
    expect(storedFiles()).toEqual(['Lib.fs', 'Use.fs']);
    fs.rmSync(path.join(dir, 'Use.fs'));
    const rebuilt = await CodeGraph.recreate(dir);
    try {
      await rebuilt.indexAll();
    } finally {
      rebuilt.close();
    }
    expect(storedFiles()).toEqual(['Lib.fs']);
  });

  it('is written where the file is stored, and not where it is read: a writer that has the store holds no reader up', async () => {
    const graph = await CodeGraph.init(dir, { index: true });
    await loadGrammarsForLanguages(['fsharp']);
    const { db } = createDatabase(path.join(dir, '.codegraph', 'fsharp.db'));
    db.exec('BEGIN IMMEDIATE');
    try {
      const { errors, fsharpFacts } = extractFromSource('Use.fs', fs.readFileSync(path.join(dir, 'Use.fs'), 'utf8'), 'fsharp');
      expect(errors).toEqual([]);
      expect(fsharpFacts).toBeDefined();
    } finally {
      db.exec('ROLLBACK');
      db.close();
      graph.close();
    }
  });
});

describe('fsharp.db holds what the tree shows of a file', () => {
  let dir = '';

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-kept-'));
    fs.writeFileSync(path.join(dir, 'Kept.fs'), `module Kept

#if FAST && !SAFE
let quick = 1
#else
#if TRACE || DEBUG
let traced = 2
#endif
let slow = 3
#endif

let inline join (x: ^a) (y: ^b) = ((^a or ^b): (static member Join: _ * _ -> _) x, y)

let boxed (v: 'T when 'T: struct) = v
`);
    fs.writeFileSync(path.join(dir, 'Taken.fs'), `module Taken
let radius shape =
    match shape with
    | Shape.Circle r -> r
    | Box(size = s) -> s
    | { Dom.Side.Length = l } -> l
    | Empty -> 0
let make size = Box(size = size)
let read text =
    match text with
    | Parse digits n -> n
let either pair =
    match pair with
    | Some 1, None | None, Some 1 -> 1
`);
    fs.writeFileSync(path.join(dir, 'Held.fs'), `module Held
type Job(id: int) =
    let later () = first ()
    member _.Now = second ()
    member _.Then = fun () -> third ()
    member _.Next = { new Job(fourth ()) with
                        override _.ToString() = fifth () }
    member _.Later = lazy seventh 1 :: [], lazy eighth
sixth ()
`);
    (await CodeGraph.init(dir, { index: true })).close();
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('each `#if`, by its lines and what it asks of a build', () => {
    expect(readFileFacts(dir, 'Kept.fs').conditionals).toEqual([
      { start: 3, otherwise: 5, end: 10, asks: { is: 'both', left: { is: 'defined', symbol: 'FAST' }, right: { is: 'not', of: { is: 'defined', symbol: 'SAFE' } } } },
      { start: 6, otherwise: 8, end: 8, asks: { is: 'either', left: { is: 'defined', symbol: 'TRACE' }, right: { is: 'defined', symbol: 'DEBUG' } } },
    ]);
  });

  it('a member called through a constraint, in a body marked inline', () => {
    const limited = (variable: string): unknown => ({ kind: 'limited', variable, atLeast: [], has: [], kinds: [], whole: false });
    const bodies = readFileFacts(dir, 'Kept.fs').bodies.map((placed) => placed.body);
    const lets = bodies.flatMap((body) => (body.root === 'let' ? [body] : []));
    expect(lets.map((body) => body.inline)).toEqual([false, false, false, true, false]);
    expect(lets[3]!.bindings[0]!.value).toEqual({
      e: 'trait',
      of: [limited('a'), limited('b')],
      name: 'Join',
      at: [12, 62],
      isStatic: true,
      signature: { kind: 'function', from: { kind: 'tuple', items: [{ kind: 'inferred' }, { kind: 'inferred' }] }, to: { kind: 'inferred' } },
      arg: { e: 'tuple', items: [{ e: 'local', local: 0 }, { e: 'local', local: 1 }] },
    });
  });

  it('each name of a pattern, by where it is written', () => {
    const [body] = readFileFacts(dir, 'Taken.fs').bodies.map((placed) => placed.body);
    const value = body?.root === 'let' ? body.bindings[0]!.value : undefined;
    expect(value?.e === 'match' && value.rules.map((rule) => rule.pattern)).toEqual([
      { p: 'case', path: ['Shape', 'Circle'], ats: [[4, 6], [4, 12]], items: [{ p: 'var', local: 1, name: 'r', at: [4, 19] }] },
      { p: 'case', path: ['Box'], ats: [[5, 6]], items: [{ p: 'fields', fields: [{ name: 'size', at: [5, 10], of: { p: 'var', local: 2, name: 's' } }] }] },
      { p: 'record', fields: [{ label: ['Dom', 'Side', 'Length'], ats: [[6, 8], [6, 12], [6, 17]], value: { p: 'var', local: 3, name: 'l' } }] },
      { p: 'var', local: 4, name: 'Empty', capital: [7, 6] },
    ]);
  });

  it('a named argument, by where its name is written', () => {
    const [, body] = readFileFacts(dir, 'Taken.fs').bodies.map((placed) => placed.body);
    const value = body?.root === 'let' ? body.bindings[0]!.value : undefined;
    expect(value?.e === 'apply' && value.arg).toEqual({ e: 'named', name: 'size', at: [8, 20], left: { e: 'local', local: 0 }, value: { e: 'local', local: 0 } });
  });

  it('whose code each reference is written in, and the body that reads it', () => {
    const { sites, bodies } = readFileFacts(dir, 'Held.fs');
    const places = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'].map((name) => [...sites.values()].find((site) => site.path[0] === name)!.place);
    // Each id is of a node: its kind and its line show which.
    const [later, now, then, next, inObject, run] = places.map(({ holder }) => holder.declaration.split(':')[0]);
    expect([later, now, then, next, inObject, run]).toEqual(['method', 'property', 'property', 'property', 'method', 'module']);
    const [job] = places.map(({ holder }) => holder.type);
    expect(job).toMatch(/^class:/);
    expect(places.slice(0, 4).map(({ holder }) => [holder.type, holder.inClosure ?? false])).toEqual([[job, true], [job, false], [job, true], [job, false]]);
    // The object expression is a class of its own, whose members the body around it reads.
    expect(places[4]!.holder.type).toMatch(/^class:/);
    expect(places[4]!.holder.type).not.toBe(job);
    expect(places[4]!.bodyAt).toEqual(places[3]!.bodyAt);
    expect(places[5]!.holder.type).toBeUndefined();
    const inLazy = [...sites.values()].filter((site) => site.path[0] === 'seventh' || site.path[0] === 'eighth');
    expect(inLazy.map((site) => site.place.holder.inClosure)).toEqual([true, true]);
    expect(bodies.filter(({ start }) => start[0] !== inLazy[0]!.place.bodyAt![0]).map(({ start, holder }) => [start, holder])).toEqual(
      [places[0]!, places[1]!, places[2]!, places[3]!, places[5]!].map(({ bodyAt, holder: { declaration, type, inClosure } }, i) => [
        bodyAt, { declaration, ...(type ? { type } : {}), ...(inClosure && i === 0 ? { inClosure } : {}) },
      ]),
    );
  });

  it('a name in an argument of a pattern, which may be an expression', () => {
    const [, , body] = readFileFacts(dir, 'Taken.fs').bodies.map((placed) => placed.body);
    const value = body?.root === 'let' ? body.bindings[0]!.value : undefined;
    expect(value?.e === 'match' && value.rules[0]!.pattern).toEqual(
      { p: 'case', path: ['Parse'], ats: [[11, 6]], items: [{ p: 'var', local: 1, name: 'digits', at: [11, 12] }, { p: 'var', local: 2, name: 'n', at: [11, 19] }] },
    );
  });

  it('tuples of a pattern beside each other: a comma binds before `|`', () => {
    const { body } = readFileFacts(dir, 'Taken.fs').bodies[3]!;
    const value = body.root === 'let' ? body.bindings[0]!.value : undefined;
    const pattern = value?.e === 'match' ? value.rules[0]!.pattern : undefined;
    expect(pattern?.p === 'either' && pattern.items.map((item) => (item.p === 'tuple' ? item.items.map((of) => (of.p === 'case' ? of.path[0] : of.p === 'var' ? of.name : of.p)) : item.p))).toEqual([['Some', 'None'], ['None', 'Some']]);
  });

  it('a type variable as the head of its declaration limits it', () => {
    expect([...readFileFacts(dir, 'Kept.fs').declarations.values()].flatMap((says) => (says.typeVariables ? [says.typeVariables] : []))).toEqual([
      [{ kind: 'limited', variable: 'T', atLeast: [], has: [], kinds: ['struct'], whole: true }],
    ]);
  });
});

describe('F# declarations, whichever form they are written in', () => {
  beforeAll(() => loadGrammarsForLanguages(['fsharp']));

  const extracted = (source: string) => extractFromSource('Heads.fs', source, 'fsharp');
  const shown = (source: string): string[] => extracted(source).nodes.filter((n) => n.kind !== 'file' && n.kind !== 'module').map((n) => `${n.kind} ${n.name}`);

  it('a struct tuple declares what it is taken apart into, and no `struct`', () => {
    expect(shown('module Heads\nlet struct (left, right) = pair ()\n')).toEqual(['variable left', 'variable right']);
  });

  it('a record pattern declares what its fields are bound to, and not their names', () => {
    expect(shown('module Heads\nlet { Name = name } = load ()\n')).toEqual(['variable name']);
  });

  it('each name of a tuple written out has the part of it that is its own', () => {
    const { nodes, unresolvedReferences } = extracted(`module Heads
let client, (clock: Clock) = connect (), start 1
let struct (left, (right, _ as rest)) = struct (first (), (-second (), third))
let { Host = host; Port = port } as address = parse ()
type Worker(source: Pair) =
    let log, count = source.Log, fun x -> total x
`);
    const said = (name: string) => {
      const [node] = nodes.filter((n) => n.name === name);
      return [node?.kind, node?.signature, node?.returnType ?? null, unresolvedReferences.filter((r) => r.fromNodeId === node?.id).map((r) => r.referenceName).sort()];
    };
    expect(said('client')).toEqual(['variable', '= connect ()', null, ['connect']]);
    expect(said('clock')).toEqual(['variable', '= start 1', 'Clock', ['Clock', 'start']]);
    expect(said('left')).toEqual(['variable', '= first ()', null, ['first']]);
    expect(said('right')).toEqual(['variable', '= -second ()', null, ['(~-)', 'second']]);
    expect(said('rest')).toEqual(['variable', '= (-second (), third)', null, ['(~-)', 'second', 'third']]);
    expect(said('host')).toEqual(['variable', '= parse ()', null, ['Host', 'parse']]);
    expect(said('address')).toEqual(['variable', '= parse ()', null, ['parse']]);
    expect(said('log')).toEqual(['field', '= source.Log', null, ['source.Log']]);
    expect(said('count')).toEqual(['method', 'x', null, ['total']]);
  });

  it('a `let` that declares nothing is code its module runs', () => {
    const { nodes, unresolvedReferences } = extracted('module Heads\nlet _ = first ()\nlet () = second ()\n');
    const module = nodes.find((n) => n.kind === 'module')!;
    expect(unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => [r.referenceName, r.fromNodeId])).toEqual([['first', module.id], ['second', module.id]]);
  });

  it('attributes, access and the type written are of each', () => {
    const { nodes, unresolvedReferences } = extracted(`module Heads
let [<Fact>] private check () = ()
type Box() =
    [<Lazy>] member val Held : Size = zero with get, set
    [<Lazy>] val mutable private Kept : Size
    private new (x: int) = Box()
type Shape = | [<Hidden>] Round
`);
    const said = (name: string) => nodes.filter((n) => n.name === name).map((n) => [n.visibility ?? 'public', n.decorators ?? [], n.returnType ?? null])[0];
    expect(said('check')).toEqual(['private', ['Fact'], null]);
    expect(said('Held')).toEqual(['public', ['Lazy'], 'Size']);
    expect(said('Kept')).toEqual(['private', ['mutable', 'Lazy'], 'Size']);
    expect(said('new')).toEqual(['private', [], null]);
    expect(said('Round')).toEqual(['public', ['Hidden'], null]);
    expect(unresolvedReferences.filter((r) => r.referenceName === 'Size').map((r) => r.line)).toEqual([4, 5]);
  });

  it('a type written after the last argument is what a member gives', () => {
    const { nodes } = extracted('module Heads\ntype Log() =\n    member _.Write message: unit = ()\n    member _.Read (from: int) : string when \'T: equality = ""\n');
    expect(nodes.filter((n) => n.kind === 'method').map((n) => [n.name, n.signature, n.returnType])).toEqual([
      ['Write', 'message : unit', 'unit'],
      ['Read', '(from: int) : string', 'string'],
    ]);
  });
});
