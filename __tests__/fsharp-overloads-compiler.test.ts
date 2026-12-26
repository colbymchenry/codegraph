/**
 * F# calls of overloads against the F# compiler. Each `use_…` of the fixtures
 * ends with the line of the method the compiler calls there: every method
 * returns its own line, and the numbers are what running the file printed.
 * Whatever the index knows, that method is among those it links; where it
 * links one, it is that one.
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

const CASES: Array<[string, Case]> = [
  fsharp('Preference', [
    'q2', 'opt3', 'pb3', 'conv', 'br2', 'k3',
  ]),
  fsharp('Arguments', [
    'add', 'adds', 'cmp', 'cmp2', 'lt', 'field', 'field2', 'fnf', 'opadd', 'opmul', 'opcust', 'len', 'idx', 'opidx', 'opidx2',
    'shadow4', 'if', 'for', 'rec', 'pipearg', 'not', 'kg', 'dot', 'dot2', 'pct', 'fmt', 'and', 'h6', 'bx2', 'arr', 'n2', 'f', 'f1',
    'f2', 'f3',
  ]),
  fsharp('Members', [
    'rf', 'dt', 'dt2', 'dt3', 'nu', 'go3', 'wr3', 'cn', 'cn1',
  ]),
  fsharp('Order', []),
  fsharp('Literals', [
    'ub', 'ubi', 'l15', 'l22', 'st',
  ]),
  fsharp('Overrides', [
    'f4',
  ]),
  fsharp('Groups', []),
  csharp('Service', [
    'c', 'd', 'd1', 'g2', 'j1', 'j2', 'l1', 'o1', 'u', 'v',
  ]),
  csharp('Generic', [
    'pu', 'pu1', 'rc', 'rc1',
  ]),
];

describe.each(CASES)('F# calls the method the compiler calls: %s', (_, { files, open }) => {
  let dir = '';
  let cg: CodeGraph;
  const uses: Array<{ name: string; line: number }> = [];
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-compiler-'));
    fs.mkdirSync(path.join(dir, 'Lib'));
    for (const [place, fixture] of Object.entries(files)) fs.copyFileSync(path.join(FIXTURES, fixture), path.join(dir, place));
    fs.writeFileSync(path.join(dir, 'Use.fsproj'), project('<Compile Include="Use.fs" /><ProjectReference Include="Lib/Lib.csproj" />'));
    fs.writeFileSync(path.join(dir, 'Lib', 'Lib.csproj'), project(''));
    for (const m of fs.readFileSync(path.join(dir, 'Use.fs'), 'utf8').matchAll(/^let (use_\w+) .* \/\/ (\d+)\r?$/gm)) uses.push({ name: m[1]!, line: Number(m[2]) });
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
    for (const { name, line } of uses) {
      const from = cg.getNodesInFile('Use.fs').filter((n) => n.name === name);
      const links = cg.getOutgoingEdgesFrom(from.map((n) => n.id))
        .map((e) => ({ to: cg.getNode(e.target)!, oneOf: e.metadata?.oneOf }))
        .filter(({ to }) => to.kind === 'method' || to.kind === 'function');
      if (!links.some(({ to }) => to.startLine === line)) wrong.push(`${name}: ${links.map(({ to }) => to.startLine).join()}, not ${line}`);
      if (links.some(({ oneOf }) => oneOf !== undefined)) undecided.push(name.slice('use_'.length));
    }
    expect(wrong).toEqual([]);
    expect(undecided).toEqual(open);
  });
});
