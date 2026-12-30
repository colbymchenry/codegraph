/**
 * The calls F# makes of a type's members without naming them, against the F#
 * compiler: an operator (`a + b`, `-a`, `int a`, `List.sum xs`), and what a
 * computation expression calls of its builder (`let!`, `return`, the `Delay`
 * and `Run` of its braces, a custom operation). Each `use_…` of the fixtures
 * ends its first line with the line of every declaration of the file that the
 * compiled code calls there, and with none where it calls none: the index links
 * those, all of them, and nothing else.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const FIXTURES = path.join(__dirname, 'fixtures', 'fsharp-unnamed');
const FILES = ['Prefix', 'Operators', 'Builders', 'Applicative', 'Yields', 'Operations', 'Added', 'Braces', 'Within', 'Order', 'Branches', 'Written', 'Listed', 'Through'].map((name) => `${name}.fs`);

describe('F# links the calls it makes of members it does not name', () => {
  let dir = '';
  let cg: CodeGraph;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-unnamed-'));
    for (const file of FILES) fs.copyFileSync(path.join(FIXTURES, file), path.join(dir, file));
    fs.writeFileSync(path.join(dir, 'Use.fsproj'), `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${FILES.map((file) => `<Compile Include="${file}" />`).join('')}</ItemGroup></Project>\n`);
    cg = await CodeGraph.init(dir, { index: true });
  });
  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(FILES)('%s', (file) => {
    const uses = [...fs.readFileSync(path.join(dir, file), 'utf8').matchAll(/^let (use_\w+)\b.* \/\/ ?([\d ]*)\r?$/gm)]
      .map((m) => ({ name: m[1]!, lines: m[2]!.split(' ').filter((n) => n !== '').map(Number) }));
    expect(uses.length).toBeGreaterThan(7);
    const nodes = cg.getNodesInFile(file);
    const linked = uses.map(({ name }) => {
      const use = nodes.find((n) => n.name === name)!;
      const targets = cg.getOutgoingEdgesFrom([use.id]).map((e) => ({ to: cg.getNode(e.target)!, oneOf: e.metadata?.oneOf }))
        .filter(({ to }) => to.kind === 'method' || to.kind === 'function' || to.kind === 'property');
      expect(targets.filter(({ to, oneOf }) => to.filePath !== file || oneOf !== undefined)).toEqual([]);
      return { name, lines: [...new Set(targets.map(({ to }) => to.startLine))].sort((a, b) => a - b) };
    });
    expect(linked).toEqual(uses);
  });

  it('links a case to the union it is of, written through another name of it', () => {
    const nodes = cg.getNodesInFile('Through.fs');
    const cases = ['use_case_told', 'use_alias_case', 'use_alias_case_object'].map((use) =>
      cg.getOutgoingEdgesFrom([nodes.find((n) => n.name === use)!.id]).map((e) => cg.getNode(e.target)!).filter((n) => n.kind === 'enum_member').map((n) => n.qualifiedName));
    expect(cases).toEqual([['Through::U::Case'], ['Through::U::Case'], ['Through::U::Case']]);
  });

  /**
   * `inline` code calls the one member that the types bound in it have. In an `open_…` they have several, and F# may
   * keep the constraint for each use to meet: the line ends with the ones that can take the call, and a use may bring one
   * of its own, which counts for one more. In a `some_…` a use of a local function tells the types, but F# may have
   * chosen before it. The code of an inline function is compiled into its uses, which here are linked to the function.
   */
  it('inline functions', async () => {
    const at = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-unnamed-'));
    fs.copyFileSync(path.join(FIXTURES, 'Inline.fs'), path.join(at, 'Inline.fs'));
    fs.writeFileSync(path.join(at, 'Use.fsproj'), '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="Inline.fs" /></ItemGroup></Project>\n');
    const read = await CodeGraph.init(at, { index: true });
    const uses = [...fs.readFileSync(path.join(at, 'Inline.fs'), 'utf8').matchAll(/^(?:let|    static member) (?:inline )?((open|some|use)_\w+)\b.* \/\/ ?([\d |]*)\r?$/gm)].map((m) => {
      // One call after another, each with the lines of what it may mean.
      const more = m[2] === 'open' ? 1 : m[2] === 'some' ? 0 : null;
      const calls = m[3]!.split('|').map((lines) => lines.split(' ').filter((n) => n !== '').map(Number));
      return { name: m[1]!, links: calls.flatMap((lines) => lines.map((line) => (more === null ? { line } : { line, oneOf: lines.length + more }))) };
    });
    expect(uses.length).toBeGreaterThan(25);
    const nodes = read.getNodesInFile('Inline.fs');
    const linked = uses.map(({ name }) => {
      const links = read.getOutgoingEdgesFrom([nodes.find((n) => n.name === name)!.id])
        .map((e) => ({ to: read.getNode(e.target)!, oneOf: e.metadata?.oneOf }))
        .filter(({ to }) => to.kind === 'method' || to.kind === 'function' || to.kind === 'property')
        .map(({ to, oneOf }) => (oneOf === undefined ? { line: to.startLine } : { line: to.startLine, oneOf }));
      const distinct = new Map(links.map((link) => [JSON.stringify(link), link]));
      return { name, links: [...distinct.values()].sort((a, b) => a.line - b.line) };
    });
    read.close();
    fs.rmSync(at, { recursive: true, force: true });
    expect(linked).toEqual(uses);
  });

  it('ends where a required member only requires itself again', async () => {
    const at = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-unnamed-'));
    fs.copyFileSync(path.join(FIXTURES, 'Endless.fs'), path.join(at, 'Endless.fs'));
    fs.writeFileSync(path.join(at, 'Use.fsproj'), '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="Endless.fs" /></ItemGroup></Project>\n');
    const read = await CodeGraph.init(at, { index: true });
    const use = read.getNodesInFile('Endless.fs').find((n) => n.name === 'use_a1')!;
    expect(read.getOutgoingEdgesFrom([use.id]).map((e) => read.getNode(e.target)!.name).sort()).toEqual(['Stop', 'result', 'start']);
    read.close();
    fs.rmSync(at, { recursive: true, force: true });
  });
});
