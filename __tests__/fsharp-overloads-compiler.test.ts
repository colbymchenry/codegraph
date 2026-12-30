/**
 * F# calls of overloads against the F# compiler. Each `use_…` of the fixtures
 * ends with the line of the method the compiler calls there: every method
 * returns its own line, and the numbers are what running the file printed, or
 * what the compiler names as the method each call means. Further lines are that
 * method's other declarations: of another branch of an `#if`, or the other half
 * of a C# partial method.
 * Whatever the index knows, that method is among those it links; where it
 * leaves nothing open, it links the declarations of that method and no other.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const FIXTURES = path.join(__dirname, 'fixtures', 'fsharp-overloads');
const project = (items: string): string => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items}</ItemGroup></Project>\n`;

interface Case {
  /** The files to index, by their place in the project; the uses are in the first. */
  files: Record<string, string>;
  /** The uses whose method the index leaves open, each a call that needs a fact it does not have yet. */
  open: string[];
}

const fsharp = (name: string, open: string[]): [string, Case] => [name, { files: { 'Use.fs': `${name}.fs` }, open }];
const csharp = (name: string, open: string[]): [string, Case] => [name, { files: { 'Use.fs': `${name}/Use.fs`, 'Lib/Lib.cs': `${name}/Lib.cs` }, open }];

/** Extension members met in the files of the project itself, `First.fs` before `Second.fs`, and in one it references. */
const opened: [string, Case] = ['Opened', { files: { 'Use.fs': 'Opened/Use.fs', 'First.fs': 'Opened/First.fs', 'Second.fs': 'Opened/Second.fs', 'Far/Far.fs': 'Opened/Lib.fs' }, open: [] }];

const CASES: Array<[string, Case]> = [
  fsharp('Preference', []),
  fsharp('Arguments', []),
  fsharp('Members', []),
  fsharp('Order', []),
  fsharp('Literals', []),
  fsharp('Overrides', []),
  fsharp('Groups', []),
  fsharp('Passed', []),
  fsharp('Bound', []),
  fsharp('Short', []),
  fsharp('Required', []),
  fsharp('Converted', [
    'warned', 'warnedLess', 'warnedNone', 'warnedClose',
  ]),
  fsharp('Named', [
    'beside',
  ]),
  csharp('Service', [
    'l1',
  ]),
  csharp('Generic', []),
  csharp('Access', []),
  csharp('Reference', []),
  csharp('Extension', []),
  csharp('Owner', []),
  csharp('Family', []),
  opened,
];

describe.each(CASES)('F# calls the method the compiler calls: %s', (_, { files, open }) => {
  let dir = '';
  let cg: CodeGraph;
  const uses: Array<{ name: string; lines: number[] }> = [];
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-compiler-'));
    for (const other of ['Lib', 'Far']) fs.mkdirSync(path.join(dir, other));
    for (const [place, fixture] of Object.entries(files)) fs.copyFileSync(path.join(FIXTURES, fixture), path.join(dir, place));
    fs.writeFileSync(path.join(dir, 'Use.fsproj'), project(`${Object.keys(files).filter((place) => /^[^/]+\.fs$/.test(place)).sort().map((place) => `<Compile Include="${place}" />`).join('')}<ProjectReference Include="Lib/Lib.csproj" /><ProjectReference Include="Far/Far.fsproj" />`));
    fs.writeFileSync(path.join(dir, 'Far', 'Far.fsproj'), project('<Compile Include="Far.fs" />'));
    fs.writeFileSync(path.join(dir, 'Lib', 'Lib.csproj'), project(''));
    for (const m of fs.readFileSync(path.join(dir, 'Use.fs'), 'utf8').matchAll(/^(?:\s*(?:static )?let |\s+(?:static )?member (?:\w+\.)?)(use_\w+)\b.* \/\/ (\d+(?: \d+)*)\r?$/gm)) uses.push({ name: m[1]!, lines: m[2]!.split(' ').map(Number) });
    cg = await CodeGraph.init(dir, { index: true });
  });
  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('links that method, alone where the declarations settle it', () => {
    expect(uses.length).toBeGreaterThan(10);
    const wrong: string[] = [];
    const undecided: string[] = [];
    for (const { name, lines } of uses) {
      // What an object expression's members call is the code of the use that writes it.
      const inFile = cg.getNodesInFile('Use.fs');
      const named = inFile.filter((n) => n.name === name);
      const from = inFile.filter((n) => named.some((use) => use.startLine <= n.startLine && n.endLine <= use.endLine));
      const links = cg.getOutgoingEdgesFrom(from.map((n) => n.id))
        .map((e) => ({ to: cg.getNode(e.target)!, oneOf: e.metadata?.oneOf }))
        .filter(({ to }) => to.kind === 'method' || to.kind === 'function' || to.kind === 'property');
      const called = links.find(({ to }) => to.startLine === lines[0])?.to.name;
      const overloads = links.filter(({ to }) => to.name === called);
      // An overload linked without a mark is claimed to be the method; with nothing marked, every declaration of it is linked.
      const claimed = new Set(overloads.filter(({ oneOf }) => oneOf === undefined).map(({ to }) => to.startLine));
      const right = called !== undefined && [...claimed].every((line) => lines.includes(line)) &&
        (overloads.some(({ oneOf }) => oneOf !== undefined) || lines.every((line) => claimed.has(line)));
      if (!right) wrong.push(`${name}: ${(called === undefined ? links : overloads).map(({ to }) => to.startLine).join()}, not ${lines.join()}`);
      if (links.some(({ oneOf }) => oneOf !== undefined)) undecided.push(name.slice('use_'.length));
    }
    expect(wrong).toEqual([]);
    expect(undecided).toEqual(open);
  });
});
