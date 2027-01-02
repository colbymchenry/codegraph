/**
 * What F# gives a type without the source naming it — `System.Exception` of an
 * exception, the interfaces of equality and comparison of a record, a union
 * and a struct, `System.Enum`, `System.Delegate`, what a tuple is — against the
 * compilers. Each use of the fixtures ends with the line of the F# method the
 * compiled program calls there.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const FIXTURES = path.join(__dirname, 'fixtures', 'fsharp-given-bases');
const FILES: Record<string, string> = { 'Types.fs': 'Lib/Types.fs', 'Use.fs': 'Lib/Use.fs', 'Client.cs': 'App/Client.cs' };

/**
 * The uses whose method the index leaves open: whether FSharp.Core's `Async` has equality the library read does
 * not say, and a C# argument's own type arguments are not read against the bases of its F# type.
 */
const OPEN: Record<string, string[]> = {
  'Use.fs': ['use_equalAsync'],
  'Client.cs': ['OfItselfGeneric'],
};

describe('the bases F# gives a type', () => {
  let dir = '';
  let cg: CodeGraph;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-given-'));
    for (const folder of ['Lib', 'App']) fs.mkdirSync(path.join(dir, folder));
    for (const [fixture, place] of Object.entries(FILES)) fs.copyFileSync(path.join(FIXTURES, fixture), path.join(dir, place));
    fs.writeFileSync(path.join(dir, 'Lib', 'Lib.fsproj'), '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="Types.fs" /><Compile Include="Use.fs" /></ItemGroup></Project>\n');
    fs.writeFileSync(path.join(dir, 'App', 'App.csproj'), '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../Lib/Lib.fsproj" /></ItemGroup></Project>\n');
    cg = await CodeGraph.init(dir, { index: true });
  });

  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([['Use.fs', 90], ['Client.cs', 20]])('decide what a call in %s means as the compiler does', (fixture, atLeast) => {
    const uses = fs.readFileSync(path.join(FIXTURES, fixture), 'utf8').split(/\r?\n/).flatMap((text, i) => {
      const use = /(?:let |static int )(\w+).* \/\/ (\d+)$/.exec(text);
      return use ? [{ at: i + 1, name: use[1]!, line: Number(use[2]) }] : [];
    });
    expect(uses.length).toBeGreaterThan(atLeast);
    const edges = cg.getOutgoingEdgesFrom(cg.getNodesInFile(FILES[fixture]!).map((n) => n.id));
    const wrong: string[] = [];
    const open: string[] = [];
    for (const { at, name, line } of uses) {
      const links = edges.filter((e) => e.line === at)
        .map((e) => ({ to: cg.getNode(e.target)!, oneOf: e.metadata?.oneOf }))
        .filter(({ to }) => to.kind === 'method');
      const linked = links.map(({ to }) => to.startLine);
      if (links.some(({ oneOf }) => oneOf !== undefined) && linked.includes(line)) open.push(name);
      else if (linked.join() !== String(line)) wrong.push(`${name}: ${linked.join() || 'nothing'}, not ${line}`);
    }
    expect({ wrong, open }).toEqual({ wrong: [], open: OPEN[fixture] });
  });
});
