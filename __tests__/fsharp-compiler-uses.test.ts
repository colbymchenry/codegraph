/**
 * Small F# programs held against the F# compiler, use by use.
 *
 * `fixtures/fsharp-compiler-uses/uses.tsv` lists every use of a declaration of
 * these files that `FSharpChecker.GetAllUsesOfAllSymbols` (SDK 10) reports
 * for them, compiled without an error as one project in the order below, in
 * each build their `#if`s make: without a symbol, and with `FAST`. A row is the
 * file and line of the use, the column its name starts at, the name, the file
 * and line of the declaration it means, and whether the use builds a value of
 * a type. Each is to be an edge of the graph from that place to that
 * declaration.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph, type Edge, type Node } from '../src';

const FIXTURES = path.join(__dirname, 'fixtures', 'fsharp-compiler-uses');

const FILES = [
  'ext1.fs', 'ext2.fs', 'lam3.fs', 'gen1.fs', 'casefield.fs', 'alias.fs', 'and1.fs', 'and2.fs', 'item1.fs', 'op1.fs',
  'op2.fs', 'op3.fs', 'dyn1.fs', 'dyn2.fs', 'apat1.fs', 'casemod.fs', 'seq1.fs', 'ext3.fs', 'shadow1.fs', 'conv1.fs',
  'seq2.fs', 'cons1.fs', 'same1.fs', 'shadow2.fs', 'ctor1.fs', 'apat2.fs', 'inh2.fs', 'enum1.fs', 'rec1.fs', 'opt1.fs',
  'pre1.fs', 'conv2.fs', 'flex1.fs', 'srtp1.fs', 'lab1.fs', 'ext4.fs', 'kind1.fs', 'trap1.fs', 'open1.fs', 'trap2.fs',
  'twice1.fs', 'or1.fs', 'cast1.fs', 'adj1.fs', 'gap1.fs', 'gap2.fs', 'gap3.fs', 'gap4.fs',
  'gap5.fs', 'gap6.fs', 'gap7.fs', 'text1.fs', 'apart1.fs',
];

interface Use {
  file: string;
  line: number;
  column: number;
  name: string;
  declaredIn: string;
  declaredAt: number;
  builds: boolean;
}

const uses: Use[] = fs
  .readFileSync(path.join(FIXTURES, 'uses.tsv'), 'utf8')
  .split(/\r?\n/)
  .filter((row) => row !== '')
  .map((row) => {
    const [file, line, column, name, declaredIn, declaredAt, how] = row.split('\t');
    return { file: file!, line: Number(line), column: Number(column), name: name!, declaredIn: declaredIn!, declaredAt: Number(declaredAt), builds: how === 'constructor' };
  });

/** A name as the compiler prints it: an operator without its parentheses and blanks. */
const printed = (name: string): string => name.replace(/[`()\s]/g, '');

describe('F# programs, each use where the compiler says it is', () => {
  let dir = '';
  let cg: CodeGraph;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-uses-'));
    for (const file of FILES) fs.copyFileSync(path.join(FIXTURES, file), path.join(dir, file));
    const items = FILES.map((file) => `<Compile Include="${file}" />`).join('');
    fs.writeFileSync(path.join(dir, 'App.fsproj'), `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${items}</ItemGroup></Project>\n`);
    cg = await CodeGraph.init(dir, { index: true });
  });

  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('has the uses of the fixtures', () => {
    expect(uses.flatMap((use) => [use.file, use.declaredIn]).filter((file) => !FILES.includes(file))).toEqual([]);
    expect(uses.length).toBeGreaterThan(1900);
  });

  it('links each to the declaration the compiler names, and none to another', () => {
    const linksAt = new Map<string, Array<{ edge: Edge; to: Node }>>();
    for (const file of FILES) {
      for (const from of cg.getNodesInFile(file)) {
        for (const edge of cg.getOutgoingEdges(from.id)) {
          const to = cg.getNode(edge.target);
          if (!to || edge.kind === 'contains' || edge.kind === 'imports' || to.kind === 'module' || to.kind === 'namespace' || to.kind === 'file') continue;
          const at = `${file}:${String(edge.line)}`;
          linksAt.set(at, [...(linksAt.get(at) ?? []), { edge, to }]);
        }
      }
    }
    // One written name can mean several declarations, an abbreviation and what it stands for or one in each build: any of them is right.
    const places = new Map<string, Use[]>();
    for (const use of uses) {
      const place = `${use.file}:${use.line}:${use.column} ${use.name}`;
      places.set(place, [...(places.get(place) ?? []), use]);
    }
    // An edge written at the place of one use is that use's, and no other's on the line.
    const written = new Set(uses.map((use) => `${use.file}:${use.line}:${use.column} ${use.name}`));
    const wrong: string[] = [];
    const missing: string[] = [];
    for (const [place, meant] of places) {
      const [use] = meant;
      const onLine = linksAt.get(`${use!.file}:${use!.line}`) ?? [];
      const here = onLine.filter(({ edge, to }) => edge.column === use!.column && (use!.builds || printed(to.name) === use!.name));
      const found = here.length > 0
        ? here
        : onLine.filter(({ edge, to }) => printed(to.name) === use!.name && !written.has(`${use!.file}:${use!.line}:${String(edge.column)} ${use!.name}`));
      if (found.length === 0) {
        missing.push(place);
        continue;
      }
      const isMeant = ({ to }: { to: Node }): boolean => meant.some((m) => to.filePath === m.declaredIn && to.startLine <= m.declaredAt && m.declaredAt <= to.endLine);
      // Links marked as one of several leave the choice open: the right one is to be among them. Without the mark each is claimed.
      const isOpen = found.some(({ edge }) => edge.metadata?.oneOf !== undefined);
      if (!(isOpen ? found.some(isMeant) : found.every(isMeant))) wrong.push(`${place}: ${found.map(({ to }) => `${to.name}@${to.filePath}:${to.startLine}`).join(', ')}`);
    }
    expect(wrong).toEqual([]);
    expect(missing).toEqual([]);
  });
});
