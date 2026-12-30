/**
 * A large F# file indexes in the time its size asks for.
 *
 * large-file-indexing.test.ts covers the languages the kernel reads, and
 * large-file-frameworks.test.ts the ones it does not. F# names are not looked
 * up as theirs are: a name means what F# says it means where it is written,
 * which takes what is open there, what is declared above, the types the
 * source leaves out and, in a solution, the C# beside it. Work done for each
 * name that went through all of any of those made the time grow with the
 * square of the file.
 *
 * Each case here is a shape large F# files take, at a size where the square
 * was minutes. They pin that it is indexed in seconds, and that the faster
 * path means what the slow one meant: a name is its own module's, a label the
 * nearest record's above, an overload the one its arguments choose, a name
 * read through the projects its own project references.
 *
 * The time allowed is generous, for a loaded machine: every case takes
 * seconds.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import type { Node } from '../src/types';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 60_000 });

/** What a case may take. Each took from a minute to never. */
const ALLOWED_MS = 60_000;

const MB = 1024 * 1024;

/** `unit(i)` repeated until the text is `bytes` long, between a head and a tail. */
function fill(bytes: number, unit: (i: number) => string, head = '', tail = ''): { text: string; count: number } {
  const parts = [head];
  let length = head.length + tail.length;
  let count = 0;
  for (; length < bytes; count++) {
    const part = unit(count);
    parts.push(part);
    length += part.length;
  }
  parts.push(tail);
  return { text: parts.join(''), count };
}

describe('a large F# file indexes in the time its size asks for', () => {
  let dir: string;
  let cg: CodeGraph | null = null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-large-fsharp-'));
  });

  afterEach(() => {
    cg?.close();
    cg = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Writes the files, indexes them, and returns how long indexing took. */
  async function index(files: Record<string, string>): Promise<number> {
    for (const [file, content] of Object.entries(files)) {
      const full = path.join(dir, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    cg = await CodeGraph.init(dir);
    const started = Date.now();
    await cg.indexAll();
    return Date.now() - started;
  }

  const inFile = (file: string, kind?: Node['kind']): Node[] =>
    cg!.getNodesInFile(file).filter((n) => n.kind !== 'file' && (!kind || n.kind === kind));
  const named = (file: string, name: string): Node => {
    const found = cg!.getNodesInFile(file).filter((n) => n.name === name);
    expect(found.map((n) => n.kind), `${name} in ${file}`).toHaveLength(1);
    return found[0]!;
  };
  const callersOf = (node: Node): string[] => cg!.getCallers(node.id).map((c) => c.node.name).sort();


  it('F# types whose methods share their names, calling overloads of theirs and of as many C# classes', async () => {
    const fsharp = fill(0.6 * MB, (i) => [
      `type T${i}() =`,
      ...(i % 10 ? [`    inherit T${i - 1}()`] : []),
      '    member _.Run(x: int) = x',
      `    member _.Run(x: T${i}) = 2`,
      `let use${i} (t: T${i}) (c: C${i}) = t.Run(1) + t.Run(t) + c.Go("a") + c.Go(c.Self)`,
      '',
      '',
    ].join('\n'), 'module Big\nopen Lib\n\n');
    const csharp = Array.from({ length: fsharp.count }, (_, i) =>
      `public class C${i} {\n  public int Go(string a, int b = 0) { return b; }\n  public int Go(C${i} a) { return 1; }\n  public C${i} Self { get; set; }\n}\n`);
    const took = await index({
      'Lib/Lib.csproj': '<Project />',
      'Lib/Lib.cs': `namespace Lib;\n${csharp.join('')}`,
      'App/App.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup></Project>',
      'App/Big.fs': fsharp.text,
    });
    expect(took).toBeLessThan(ALLOWED_MS);
    // Each reaches the one its argument fits, of the type it is written on.
    for (const i of [0, 7, fsharp.count - 1]) {
      const calls = cg!.getOutgoingEdges(named('App/Big.fs', `use${i}`).id).filter((e) => e.kind === 'calls');
      const [type, cls] = [named('App/Big.fs', `T${i}`), named('Lib/Lib.cs', `C${i}`)];
      const run = type.startLine + (i % 10 ? 2 : 1);
      expect(calls.map((e) => cg!.getNode(e.target)!).map((n) => `${n.name}@${n.startLine}`).sort(), `use${i}`)
        .toEqual([`Go@${cls.startLine + 1}`, `Go@${cls.startLine + 2}`, `Run@${run}`, `Run@${run + 1}`].sort());
      expect(calls.some((e) => e.metadata?.oneOf !== undefined)).toBe(false);
    }
  });

  it('F# records that all share their fields, each built right after it: the labels mean the nearest above', async () => {
    const { text, count } = fill(0.6 * MB, (i) => [
      `type ${i % 5 === 3 ? 'private ' : ''}R${i} = { Name: string; Age: int${i % 5 === 4 ? '; More: int' : ''} }`,
      `let ${i % 5 === 3 ? 'private ' : ''}make${i} () = { Name = "a"; Age = ${i} }`,
      '',
    ].join('\n'), 'module Big\n\n');
    const took = await index({
      'App.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /><Compile Include="Use.fs" /></ItemGroup></Project>',
      'Big.fs': text,
      'Use.fs': 'module Use\nopen Big\nlet outside () = { Name = "a"; Age = 1 }\nlet copied (r: R1) = { r with Name = "b" }\n',
    });
    expect(took).toBeLessThan(ALLOWED_MS);
    const built = (file: string, name: string): string[] => cg!.getOutgoingEdges(named(file, name).id).filter((e) => e.kind === 'instantiates').map((e) => cg!.getNode(e.target)!.name);
    // One with a field more gives way to the one before it, whose fields are the labels and no others.
    const last = count - (count % 5);
    for (const i of [0, 1, 7, last - 5, last - 3]) expect(built('Big.fs', `make${i}`), `make${i}`).toEqual([`R${i}`]);
    for (const i of [4, last - 1]) expect(built('Big.fs', `make${i}`), `make${i}`).toEqual([`R${i - 1}`]);
    // From another file the private ones are not seen.
    const seen = Array.from({ length: count }, (_, i) => i).filter((i) => i % 5 < 3).pop()!;
    expect(built('Use.fs', 'outside')).toEqual([`R${seen}`]);
    expect(built('Use.fs', 'copied')).toEqual(['R1']);
  });

  /** An F# project of the one file `Big.fs` with the text `fsharp`, and a C# one that references it, of the one file `Big.cs`. */
  const mixed = (fsharp: string, csharp: string): Record<string, string> => ({
    'Lib/Lib.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>',
    'Lib/Big.fs': fsharp,
    'App/App.csproj': '<Project><ItemGroup><ProjectReference Include="../Lib/Lib.fsproj" /></ItemGroup></Project>',
    'App/Big.cs': csharp,
  });
  /** What the C# method `name` calls in F#: each by its name and line, with how many it is left between. */
  const callsInFsharp = (name: string): string[] => cg!.getOutgoingEdges(named('App/Big.cs', name).id)
    .filter((e) => e.kind === 'calls' && e.target !== e.source)
    .map((e) => ({ to: cg!.getNode(e.target)!, oneOf: e.metadata?.oneOf }))
    .filter(({ to }) => to.language === 'fsharp')
    .map(({ to, oneOf }) => `${to.name}@${to.startLine}${oneOf === undefined ? '' : ` of ${String(oneOf)}`}`)
    .sort();

  it('C# methods of one class, each calling the one before and a method of an F# type', async () => {
    const { text, count } = fill(1.2 * MB, (i) => `  int M${i}(int a, string b) { s.Put(b); return ${i ? `M${i - 1}(a, b)` : 'a'} + s.Put(field${i}); }\n  readonly int field${i} = ${i};\n`,
      'using Lib;\nclass C {\n  readonly S s = new S();\n', '}\n');
    const took = await index(mixed('namespace Lib\ntype S() =\n    member _.Put(x: int) = x\n    member _.Put(x: string) = 2\n', text));
    expect(took).toBeLessThan(ALLOWED_MS);
    expect(inFile('App/Big.cs', 'method')).toHaveLength(count);
    for (const i of [1, 7, count - 1]) {
      expect(callsInFsharp(`M${i}`), `M${i}`).toEqual(['Put@3', 'Put@4']);
      expect(cg!.getOutgoingEdges(named('App/Big.cs', `M${i}`).id).filter((e) => e.target === named('App/Big.cs', `M${i - 1}`).id)).toHaveLength(1);
    }
  });

  it('C# calls of as many F# unions, whose cases, members and extension methods share their names', async () => {
    const fsharp = fill(0.6 * MB, (i) => `type U${i} =\n    | One of int\n    | Two\n    member x.Get() = ${i}\n[<Extension>]\ntype X${i} =\n    [<Extension>] static member More(u: U${i}) = ${i}\n`,
      'namespace Lib\nopen System.Runtime.CompilerServices\n');
    const calls = Array.from({ length: fsharp.count }, (_, i) => `  void M${i}(U${i} u) { U${i}.NewOne(1).Get(); u.More(); }\n`).join('');
    const took = await index(mixed(fsharp.text, `using Lib;\nclass C {\n${calls}}\n`));
    expect(took).toBeLessThan(ALLOWED_MS);
    // Union `i` starts on line 3 + 7i.
    for (const i of [0, 7, fsharp.count - 1]) expect(callsInFsharp(`M${i}`), `M${i}`).toEqual([`Get@${6 + 7 * i}`, `More@${9 + 7 * i}`, `One@${4 + 7 * i}`]);
  });

  it('a C# method of thousands of locals, each read by the next and handed to F#', async () => {
    const { text, count } = fill(0.6 * MB, (i) => `    var v${i} = ${i ? `v${i - 1} + 1` : '0'};\n    s.Put(v${i});\n`,
      'using Lib;\nclass C {\n  void Run(S s) {\n', '    s.Put("a");\n  }\n}\n');
    expect(count).toBeGreaterThan(10_000);
    const took = await index(mixed('namespace Lib\ntype S() =\n    member _.Put(x: int) = x\n    member _.Put(x: string) = 2\n', text));
    expect(took).toBeLessThan(ALLOWED_MS);
    // Each initializer is followed to the number the first local holds.
    const lines = cg!.getOutgoingEdges(named('App/Big.cs', 'Run').id).filter((e) => e.kind === 'calls').map((e) => [e.line, cg!.getNode(e.target)!.startLine, e.metadata?.oneOf]);
    expect(lines.filter(([line]) => line === 5 || line === 11)).toEqual([[5, 3, undefined], [11, 3, undefined]]);
    expect(lines.filter(([line]) => line === 4 + 2 * count)).toEqual([[4 + 2 * count, 4, undefined]]);
  });

  /** The declaration of `file` named `name` that starts on `line`. */
  const at = (file: string, name: string, line: number): Node => {
    const found = cg!.getNodesInFile(file).filter((n) => n.name === name && n.startLine === line);
    expect(found.map((n) => n.kind), `${name} at ${file}:${line}`).toHaveLength(1);
    return found[0]!;
  };
  /** How many calls `node` makes of each declaration, by its name. */
  const callsOf = (node: Node): Record<string, number> => {
    const counts: Record<string, number> = {};
    for (const edge of cg!.getOutgoingEdges(node.id)) {
      if (edge.kind === 'calls') counts[cg!.getNode(edge.target)!.name] = (counts[cg!.getNode(edge.target)!.name] ?? 0) + 1;
    }
    return counts;
  };

  it('an F# file of modules that each hold the same two names: a name is its own module\'s', async () => {
    const { text, count } = fill(1.2 * MB, (i) => `module M${i} =\n    let run x = ${i ? `M${i - 1}.run x` : 'x'}\n    let own y = run y\n\n`, 'namespace Big\n\n');
    expect(await index({ 'A.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>', 'Big.fs': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('Big.fs', 'function')).toHaveLength(2 * count);
    // Module `i` starts on line 3 + 4i; its `run` is called by its own `own` and by the next module's `run`.
    for (const i of [0, 7, count - 2]) {
      const callers = cg!.getCallers(at('Big.fs', 'run', 4 + 4 * i).id).map((c) => `${c.node.name}@${c.node.startLine}`).sort();
      expect(callers, `M${i}.run`).toEqual([`own@${5 + 4 * i}`, `run@${8 + 4 * i}`].sort());
    }
  });

  it('an F# type of thousands of members, each calling the one before', async () => {
    const { text, count } = fill(1.2 * MB, (i) => `    member this.M${i}(x: int) = this.M${i ? i - 1 : 0}(x) + this.Helper(x)\n`,
      'module Big\ntype T() =\n    member this.Helper(x: int) = x\n');
    expect(await index({ 'A.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>', 'Big.fs': text })).toBeLessThan(ALLOWED_MS);
    expect(inFile('Big.fs', 'method')).toHaveLength(count + 1);
    expect(cg!.getCallers(named('Big.fs', 'Helper').id)).toHaveLength(count);
    expect(callersOf(named('Big.fs', 'M7'))).toEqual(['M8']);
    expect(callsOf(named('Big.fs', `M${count - 1}`))).toEqual({ [`M${count - 2}`]: 1, Helper: 1 });
  });

  it('an F# recursive module of more than a thousand functions, each calling two others', async () => {
    const count = 1_500;
    const each = (write: (i: number) => string): string => Array.from({ length: count }, (_, i) => write(i)).join('');
    const text = `module rec Big\n\ntype Item = { Name: string }\n\nlet all (x: Item) =\n${each((i) => `    f${i} x |> ignore\n`)}`
      + each((i) => `let f${i} x = if x.Name = "" then f${(i * 7 + 3) % count} x else f${(i * 5 + 1) % count} x\n`);
    expect(await index({ 'A.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>', 'Big.fs': text })).toBeLessThan(ALLOWED_MS);
    // What `all` gives a function says what each takes: an item, whose name it reads.
    const field = named('Big.fs', 'Name');
    expect(cg!.getIncomingEdges(field.id).filter((e) => e.kind === 'references')).toHaveLength(count);
    expect(callsOf(named('Big.fs', 'f7'))).toEqual({ f52: 1, f36: 1 });
  });

  it('an F# function of thousands of statements, each inside the one before, which overflowed the stack', async () => {
    const { text, count } = fill(0.6 * MB, (i) => `    let v${i} = helper ${i ? `v${i - 1}` : '0'}\n    log v${i}\n`,
      'module Big\nlet helper x = x\nlet log (x: int) = ()\nlet run () =\n', '    0\n');
    expect(count).toBeGreaterThan(10_000);
    expect(await index({ 'A.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>', 'Big.fs': text })).toBeLessThan(ALLOWED_MS);
    expect(callsOf(named('Big.fs', 'run'))).toEqual({ helper: count, log: count });
  });

  it('an F# function of thousands of `let`s, each of a new name and calling another function of the module', async () => {
    const count = 18_000;
    const each = (one: (i: number) => string): string => Array.from({ length: count }, (_, i) => one(i)).join('');
    // From where `run` binds `helper0` itself, the name is that value.
    const text = `module Big
${each((i) => `let helper${i} x = x + ${i}\n`)}let run () =
${each((i) => `    let v${i} = helper${i} ${i ? `v${i - 1}` : '0'}\n`)}    let helper0 y = y
    helper0 v${count - 1}
`;
    expect(text.length).toBeGreaterThan(MB);
    expect(await index({ 'A.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>', 'Big.fs': text })).toBeLessThan(ALLOWED_MS);
    expect(callsOf(named('Big.fs', 'run'))).toEqual(Object.fromEntries(Array.from({ length: count }, (_, i) => [`helper${i}`, 1])));
  });

  it('an F# computation expression of thousands of steps', async () => {
    const { text, count } = fill(0.6 * MB, (i) => `    let! v${i} = fetch ${i}\n    do! put v${i}\n`,
      'module Big\nlet fetch (n: int) = async { return n }\nlet put (n: int) = async { return () }\nlet job () = async {\n', '    return 0\n}\n');
    expect(count).toBeGreaterThan(10_000);
    expect(await index({ 'A.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>', 'Big.fs': text })).toBeLessThan(ALLOWED_MS);
    expect(callsOf(named('Big.fs', 'job'))).toEqual({ fetch: count, put: count });
  });

  it('an F# table of thousands of numbers and names on one line', async () => {
    const row = (one: (i: number) => string): string => `[| ${Array.from({ length: 15_000 }, (_, i) => one(i)).join('; ')} |]`;
    // A word that starts as a keyword does (`else`, `begin`) is looked at more closely.
    const text = `module Big
let numbers = ${row((i) => `${i}`)}
let edge, base1 = 1, 2
let names = ${row((i) => (i % 2 ? 'edge' : 'base1'))}
let total () = Array.sum numbers + Array.sum names
let shown () = total ()
`;
    expect(await index({ 'A.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>', 'Big.fs': text })).toBeLessThan(ALLOWED_MS);
    expect(callsOf(named('Big.fs', 'shown'))).toEqual({ total: 1 });
  });

  it('an F# sum of thousands of calls, each operand inside the one before, which overflowed the stack', async () => {
    const members = fill(0.2 * MB, (i) => `    abstract M${i}: int -> int\n`, 'module Big\ntype I =\n');
    const terms = Array.from({ length: members.count }, (_, i) => ` + c.M${i} 1`).join('\n      ');
    const took = await index({ 'A.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>', 'Big.fs': `${members.text}let total (c: I) =\n    0${terms}\n` });
    expect(members.count).toBeGreaterThan(5_000);
    expect(took).toBeLessThan(ALLOWED_MS);
    const calls = callsOf(named('Big.fs', 'total'));
    expect(Object.keys(calls)).toHaveLength(members.count);
    expect([calls.M0, calls.M7, calls[`M${members.count - 1}`]]).toEqual([1, 1, 1]);
  });

  it('an F# call of hundreds of named arguments, and a condition of thousands of comparisons', async () => {
    const [filled, compared] = [500, 8_000];
    const list = (count: number, one: (i: number) => string, between: string): string => Array.from({ length: count }, (_, i) => one(i)).join(between);
    const took = await index({
      'A.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>',
      'Big.fs': `module Big
type S() =
    static member All(${list(filled, (i) => `p${i}: int`, ', ')}) = 1
    static member Is(x: bool) = 1
    static member Is(x: string) = 2
let total () =
    S.All(${list(filled, (i) => `p${i} = ${i} + 1`, ',\n          ')})
let test (x: int) =
    S.Is(${list(compared, (i) => `x = ${i}`, '\n         || ')})
`,
    });
    expect(callsOf(named('Big.fs', 'total')).All).toBe(1);
    // Compared, `x` is no name of what `Is` takes: the argument is a `bool`.
    const tested = cg!.getOutgoingEdges(named('Big.fs', 'test').id).filter((e) => e.kind === 'calls').map((e) => cg!.getNode(e.target)!.startLine);
    expect(tested).toEqual([4]);
    expect(took).toBeLessThan(ALLOWED_MS);
  });

  it('an F# record of thousands of fields, built and read', async () => {
    const fields = fill(0.5 * MB, (i) => `      F${i}: int\n`, 'module Big\ntype R =\n    {\n', '    }\n');
    const built = Array.from({ length: fields.count }, (_, i) => `      F${i} = ${i}\n`).join('');
    const read = Array.from({ length: fields.count }, (_, i) => ` + r.F${i}`).join('\n      ');
    const took = await index({
      'A.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>',
      'Big.fs': `${fields.text}let make () =\n    {\n${built}    }\nlet sum (r: R) =\n    0${read}\n`,
    });
    expect(inFile('Big.fs', 'field')).toHaveLength(fields.count);
    const record = named('Big.fs', 'R');
    expect(cg!.getOutgoingEdges(named('Big.fs', 'make').id).filter((e) => e.kind === 'instantiates').map((e) => e.target)).toEqual([record.id]);
    // Each label written and each field read is a reference to its own field, once.
    for (const from of ['make', 'sum']) {
      const referenced = cg!.getOutgoingEdges(named('Big.fs', from).id).filter((e) => e.kind === 'references').map((e) => cg!.getNode(e.target)!);
      const fieldsReferenced = referenced.filter((n) => n.kind === 'field').map((n) => n.name);
      expect(fieldsReferenced, from).toHaveLength(fields.count);
      expect(new Set(fieldsReferenced).size, from).toBe(fields.count);
      expect(referenced.filter((n) => n.kind !== 'field').map((n) => n.id), from).toEqual(from === 'sum' ? [record.id] : []);
    }
    expect(took).toBeLessThan(ALLOWED_MS);
  });

  it('an F# inline function of thousands of operators on one argument of an open type', async () => {
    const calls = 6_000;
    const took = await index({
      'A.fsproj': '<Project><ItemGroup><Compile Include="Big.fs" /></ItemGroup></Project>',
      'Big.fs': `module Big
type Over() =
    static member ($) (a: int, _: Over) = 1
    static member ($) (a: string, _: Over) = 1
let inline each x (o: Over) =
${Array.from({ length: calls }, (_, i) => `    let r${i} = x $ o\n`).join('')}    x
`,
    });
    const called = cg!.getOutgoingEdges(named('Big.fs', 'each').id).filter((e) => e.kind === 'calls');
    expect(called.map((e) => cg!.getNode(e.target)!.startLine).sort()).toEqual([...Array(calls).fill(3), ...Array(calls).fill(4)]);
    // The type of `x` is each use's to choose.
    expect(new Set(called.map((e) => e.metadata?.oneOf))).toEqual(new Set([3]));
    expect(took).toBeLessThan(ALLOWED_MS);
  });

  it('a chain of F# projects, each referencing the one before: a name is read through the projects its own references', async () => {
    const count = 1_500;
    const files: Record<string, string> = {};
    for (let i = 0; i < count; i++) {
      const reference = i ? `<ProjectReference Include="../P${i - 1}/P${i - 1}.fsproj" />` : '';
      files[`P${i}/P${i}.fsproj`] = `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="Lib.fs" />${reference}</ItemGroup></Project>`;
      // Each sees the modules of every project below it, and names one two below, which only the chain reaches.
      files[`P${i}/Lib.fs`] = `module P${i}.Lib\nlet v = ${i ? `P${i - 1}.Lib.v + 1` : '0'}\nlet w () = ${i > 1 ? `P${i - 2}.Lib.v` : 'v'}\n`;
    }
    expect(await index(files)).toBeLessThan(ALLOWED_MS);
    for (const i of [2, 700, count - 1]) {
      const targetsOf = (name: string): string[] => cg!.getOutgoingEdges(named(`P${i}/Lib.fs`, name).id)
        .filter((e) => e.kind !== 'contains').map((e) => cg!.getNode(e.target)!.filePath);
      expect(targetsOf('v'), `P${i}.Lib.v`).toEqual([`P${i - 1}/Lib.fs`]);
      expect(targetsOf('w'), `P${i}.Lib.w`).toEqual([`P${i - 2}/Lib.fs`]);
    }
  });
});
