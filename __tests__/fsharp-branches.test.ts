/**
 * An F# file with `#if` in it, as each of its builds reads it.
 *
 * The graph expected of the project at the end is what the F# compiler
 * (`FSharpChecker.GetAllUsesOfAllSymbols`, SDK 10) reports for it built twice:
 * with none of its symbols defined, and with `NET8_0`, `DEBUG` and `FABLE`
 * defined. A declaration's edges are those of both builds together.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph, type EdgeKind } from '../src';
import {
  branchingsOf, buildConditionOf, directivesOf, firstReadingOf, laterReadingsOf, lineStartsOf, readingsOf, someBuildMeets, textOf, type BuildCondition,
} from '../src/extraction/languages/fsharp-branches';

const lines = (...rows: string[]): string => rows.join('\n');

/** Every reading of `source`, the first one first. */
function readings(source: string): string[] {
  const starts = lineStartsOf(source);
  const directives = directivesOf(source, starts);
  const branchings = branchingsOf(directives, starts.length);
  return readingsOf(branchings).map((reading) => textOf(source, starts, directives, branchings, reading));
}

describe('the readings of a file', () => {
  it('have one branch of an `#if` in place each, and every position where the file has it', () => {
    const source = lines('let a =', '#if FAST', '    1', '#else', '    2', '#endif', 'let b = a');
    expect(readings(source)).toEqual([
      lines('let a =', '        ', '    1', '     ', '     ', '      ', 'let b = a'),
      lines('let a =', '        ', '     ', '     ', '    2', '      ', 'let b = a'),
    ]);
    for (const text of readings(source)) expect(text.length).toBe(source.length);
  });

  it('are one where no `#if` has an `#else`', () => {
    const source = lines('#if FAST', 'let a = 1', '#endif', 'let b = 2');
    expect(readings(source)).toEqual([lines('        ', 'let a = 1', '      ', 'let b = 2')]);
    expect(laterReadingsOf(source).texts).toEqual([]);
  });

  it('are as many as the deepest alternative needs, not one for each combination', () => {
    const source = lines(
      '#if A', 'let a = 1', '#else', 'let a = 2', '#endif',
      '#if B', 'let b = 1', '#else', 'let b = 2', '#endif',
      '#if C', 'let c = 1', '#else', 'let c = 2', '#endif',
    );
    const texts = readings(source);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain('let a = 1');
    expect(texts[0]).toContain('let c = 1');
    expect(texts[1]).toContain('let a = 2');
    expect(texts[1]).toContain('let c = 2');
  });

  it('reach an `#if` written inside an `#else`, each of its branches once', () => {
    const source = lines('#if A', 'let v = 1', '#else', '#if B', 'let v = 2', '#else', 'let v = 3', '#endif', '#endif');
    const kept = readings(source).map((text) => text.split('\n').filter((row) => row.trim() !== '').join(';'));
    expect(kept).toEqual(['let v = 1', 'let v = 2', 'let v = 3']);
  });

  it('keep CRLF line ends where they are', () => {
    const source = '#if A\r\nlet a = 1\r\n#else\r\nlet a = 2\r\n#endif\r\n';
    expect(readings(source)).toEqual([
      '     \r\nlet a = 1\r\n     \r\n         \r\n      \r\n',
      '     \r\n         \r\n     \r\nlet a = 2\r\n      \r\n',
    ]);
  });

  it('take an `#if` nothing closes to the end of the file, and an `#else` no `#if` is open for closes nothing', () => {
    expect(readings(lines('let a = 1', '#if A', 'let b = 2'))).toEqual([lines('let a = 1', '     ', 'let b = 2')]);
    expect(readings(lines('#if A', 'let a = 1', '#endif', '#else', 'let b = 2'))).toEqual([lines('     ', 'let a = 1', '      ', '     ', 'let b = 2')]);
  });

  it('blank an `#if` on the first line of a file that starts with a byte order mark', () => {
    const source = lines('\uFEFF#if INTERACTIVE', '#r "a.dll"', '#else', '#endif', 'module Shop');
    expect(readings(source)[1]).toBe(lines('                ', '          ', '     ', '      ', 'module Shop'));
  });

  it('read no directive in a string or a comment', () => {
    const source = lines('let text = """', '#if NOT_A_DIRECTIVE', '"""', '(*', '#else', '*)', 'let b = 2');
    expect(firstReadingOf(source)).toBe(source);
    expect(laterReadingsOf(source)).toEqual({ texts: [], conditionals: [] });
  });

  it('say where each `#if` stands, by line, and what it asks of a build', () => {
    const source = lines('let a =', '#if FAST', '    1', '#else', '    2', '#endif', '#if !FAST', 'let b = 1', '#endif');
    expect(laterReadingsOf(source).conditionals).toEqual([
      { start: 2, otherwise: 4, end: 6, asks: { is: 'defined', symbol: 'FAST' } },
      { start: 7, otherwise: 9, end: 9, asks: { is: 'not', of: { is: 'defined', symbol: 'FAST' } } },
    ]);
  });
});

describe('what an `#if` asks of a build', () => {
  const defined = (symbol: string): BuildCondition => ({ is: 'defined', symbol });

  it('is read by F#\'s grouping: `!` before `&&` before `||`', () => {
    expect(buildConditionOf(' A || !B && C')).toEqual({ is: 'either', left: defined('A'), right: { is: 'both', left: { is: 'not', of: defined('B') }, right: defined('C') } });
    expect(buildConditionOf(' !(A || B) // neither')).toEqual({ is: 'not', of: { is: 'either', left: defined('A'), right: defined('B') } });
  });

  it('is not read where the line does not show it whole', () => {
    expect(buildConditionOf(' A &&')).toEqual({ is: 'unread' });
    expect(buildConditionOf(' A B')).toEqual({ is: 'unread' });
    expect(buildConditionOf('')).toEqual({ is: 'unread' });
  });

  it('is met together with another by some build, or by none', () => {
    expect(someBuildMeets([defined('A'), { is: 'not', of: defined('A') }])).toBe(false);
    expect(someBuildMeets([defined('A'), { is: 'not', of: defined('B') }])).toBe(true);
    expect(someBuildMeets([{ is: 'either', left: defined('A'), right: defined('B') }], [[defined('A')], [defined('B')]])).toBe(false);
    expect(someBuildMeets([defined('A')], [[defined('A'), defined('B')]])).toBe(true);
    expect(someBuildMeets([defined('A')], [[]])).toBe(false);
    expect(someBuildMeets([{ is: 'unread' }, { is: 'not', of: { is: 'unread' } }])).toBe(true);
  });
});

describe('a project whose files have `#if` in them holds what every build of it has', () => {
  const files: Record<string, string> = {
    'A.fs': `namespace Depot

module Calc =
    let one (x: int) = x
    let two (x: int) = x
    let three (x: int) = x

type Base1() = class end
type Base2() = class end

type Crane() =
#if NET8_0
    inherit Base1()
#else
    inherit Base2()
#endif
    member _.Lift (x: int) =
#if DEBUG
        Calc.one x
#else
        Calc.two x
#endif

module Use =
#if FABLE
    let run
        (x: int)
#else
    let run
        (x: int) (y: int)
#endif
        = Calc.three x
    let after () = Calc.one 1
    let text = """
#if NOT_A_DIRECTIVE
"""
    let last () = Calc.two 2
`,
    'Use.fs': `module Depot.Shed

#if FABLE
type Failed(value: obj) =
    inherit System.Exception()
    member this.Value = value
let wrap (e: obj) = Failed(e)
#else
type Failed<'a>(value: 'a) =
    inherit System.Exception()
    member this.Value = value
let wrap (e: 'a) = Failed<'a>(e)
#endif

let read (x: exn) =
#if FABLE
    match x with
    | :? Failed as f -> f.Value
    | _ -> null
#else
    match x with
    | :? Failed<obj> as f -> f.Value
    | _ -> null
#endif

let lifted (c: Crane) = c.Lift 1
`,
    'Pick.fs': `module Depot.Pick

type Chooser =
    static member Take(x: int) = 1
    static member Take(x: string) = 2
    static member Give(x: int) = 3
    static member Give(x: string) = 4
    static member Run(n: int) =
#if FABLE
        Chooser.Give(string n)
#else
        Chooser.Take(n + 1)
#endif
`,
    'Script.fsx': `#if INTERACTIVE
#r "nuget: Depot"
#else
module Samples.Script
#endif
type Rope<'a> = { Turns: 'a list }
type Rope<'a> with
    static member coil (x: 'a) = { Turns = [x] }
    static member again (x: 'a) = Rope<'a>.coil x
`,
  };
  const names = Object.keys(files);
  let dir = '';
  let cg: CodeGraph;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-branches-'));
    for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), content);
    const items = names.map((f) => `<Compile Include="${f}" />`).join('');
    fs.writeFileSync(path.join(dir, 'App.fsproj'), `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items}</ItemGroup></Project>\n`);
    cg = await CodeGraph.init(dir, { index: true });
  });
  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  /** The edges out of the declarations of a name, as `kind place name`: the place is the file's number in thousands plus the line. */
  const links = (file: string, name: string): string[] => {
    const from = cg.getNodesInFile(file).filter((n) => n.name === name);
    return cg.getOutgoingEdgesFrom(from.map((n) => n.id))
      .filter((e) => e.kind !== 'contains' && e.kind !== 'imports')
      .map((e) => {
        const to = cg.getNode(e.target)!;
        return `${e.kind} ${(names.indexOf(to.filePath) + 1) * 1000 + to.startLine} ${to.name}`;
      })
      .sort();
  };

  it('a base class for each target', () => {
    expect(links('A.fs', 'Crane')).toEqual(['extends 1008 Base1', 'extends 1009 Base2']);
  });

  it('a body for each configuration', () => {
    expect(links('A.fs', 'Lift')).toEqual(['calls 1004 one', 'calls 1005 two']);
  });

  it('one body under a head written for each target, and what follows it', () => {
    expect(links('A.fs', 'run')).toEqual(['calls 1006 three']);
    expect(links('A.fs', 'after')).toEqual(['calls 1004 one']);
  });

  it('what follows a string that holds the text of a directive', () => {
    expect(links('A.fs', 'last')).toEqual(['calls 1005 two']);
  });

  it('a type declared once for each target, and each use of it in the branch that declares it', () => {
    expect(cg.getNodesInFile('Use.fs').filter((n) => n.name === 'Failed').map((n) => n.startLine)).toEqual([4, 9]);
    expect(links('Use.fs', 'wrap')).toEqual(['instantiates 2004 Failed', 'instantiates 2009 Failed']);
    expect(links('Use.fs', 'read')).toEqual(['references 2004 Failed', 'references 2006 Value', 'references 2009 Failed', 'references 2011 Value']);
  });

  it('the overload each branch of a body calls, by what that branch gives it', () => {
    expect(links('Pick.fs', 'Run')).toEqual(['calls 3004 Take', 'calls 3007 Give', 'references 3003 Chooser', 'references 3003 Chooser']);
  });

  it('one module around a file whose head is written for the compiler alone', () => {
    const declared = cg.getNodesInFile('Script.fsx').filter((n) => n.name !== 'Script.fsx').map((n) => n.qualifiedName).sort();
    expect(declared).toEqual(['Samples.Script', 'Samples.Script::Rope', 'Samples.Script::Rope', 'Samples.Script::Rope::Turns', 'Samples.Script::Rope::again', 'Samples.Script::Rope::coil']);
    expect(links('Script.fsx', 'again').filter((l) => l.endsWith('coil'))).toHaveLength(1);
  });

  it('a member of a type whose body has `#if` in it, from another file', () => {
    expect(links('Use.fs', 'lifted')).toEqual(['calls 1017 Lift', 'references 1011 Crane']);
  });
});

describe('a name an `open` under `#if` brings in means what each build opens', () => {
  const source = `module Depot.Opens

module Fast =
    let run (x: int) = x
    let only (x: int) = x
module Slow =
    let run (x: int) = x + 1
module Late =
    let run (x: int) = x + 2

module EitherBranch =
#if !FAST
    open Slow
#else
    open Fast
#endif
    let either () = run 1
    let inOneBuild () = only 1

module OpenedAfter =
#if FAST
    open Fast
#endif
    open Late
    let after () = run 1

module OpenedBefore =
    open Late
#if FAST
    open Fast
#endif
    let before () = run 1

module OpenedTwice =
#if FAST
    open Fast
#endif
    open Late
#if FAST
    open Fast
#else
    open Slow
#endif
    let twice () = run 1

module Ours =
    module Expect =
        let ok (x: int) = x
        type Note() = class end
module Theirs =
    module Expect =
        let ok (x: int) = x + 1
        type Note() = class end

module OpenedAround =
#if FAST
    open Theirs
#else
    open Ours
#endif
    let around () = Expect.ok 1
    let note () = Expect.Note()
    let noted (n: Expect.Note) = ()

module OpenedOver =
    open Theirs
#if FAST
    open Ours
#endif
    let over () = Expect.ok 1
`;
  let dir = '';
  let cg: CodeGraph;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-branches-'));
    fs.writeFileSync(path.join(dir, 'Opens.fs'), source);
    fs.writeFileSync(path.join(dir, 'App.fsproj'), '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="Opens.fs" /></ItemGroup></Project>\n');
    cg = await CodeGraph.init(dir, { index: true });
  });
  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  /** The lines of the functions a function calls. */
  const called = (name: string, kind: EdgeKind = 'calls'): number[] => {
    const from = cg.getNodesInFile('Opens.fs').filter((n) => n.name === name);
    return cg.getOutgoingEdgesFrom(from.map((n) => n.id)).filter((e) => e.kind === kind).map((e) => cg.getNode(e.target)!.startLine).sort((a, b) => a - b);
  };

  it.each([
    ['either', [4, 7], 'the one each branch opens'],
    ['inOneBuild', [5], 'the one a single branch opens'],
    ['after', [9], 'the one opened after the `#if`, in every build'],
    ['before', [4, 9], 'the one the `#if` opens where it is met, and the one opened before it where it is not'],
    ['twice', [4, 7], 'never the one that every build opens something after'],
    ['around', [48, 52], 'the one in the module each branch opens'],
    ['over', [48, 52], 'the one in the module the `#if` opens, and the one in the module opened before it'],
  ])('%s calls %j: %s', (name, lines) => {
    expect(called(name)).toEqual(lines);
  });

  it('a type written through a module is the one in the module each branch opens', () => {
    expect(called('note', 'instantiates')).toEqual([49, 53]);
    expect(called('noted', 'references')).toEqual([49, 53]);
  });
});

describe('a function each branch of an `#if` declares, the last thing in it', () => {
  let dir = '';
  let cg: CodeGraph;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-ends-'));
    fs.writeFileSync(path.join(dir, 'A.fs'), `module A

#if FAST
let twice (x: int) : int =
    x + x
#else
let twice (x: int) : int =
    let y = x
    y + x
#endif

/// Calls it.
let any () = twice 1
#if !FAST
let slow () = twice 2
#endif
`);
    cg = await CodeGraph.init(dir, { index: true });
  });
  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is declared in each, from its `let` to the end of its body', () => {
    expect(cg.getNodesInFile('A.fs').filter((n) => n.name === 'twice').map((n) => [n.startLine, n.endLine])).toEqual([[4, 5], [7, 9]]);
  });

  it('is what a call means in the builds that have both', () => {
    const called = (name: string): number[] => cg.getOutgoingEdgesFrom(cg.getNodesInFile('A.fs').filter((n) => n.name === name).map((n) => n.id))
      .filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!.startLine).sort((a, b) => a - b);
    expect(called('any')).toEqual([4, 7]);
    expect(called('slow')).toEqual([7]);
  });
});
