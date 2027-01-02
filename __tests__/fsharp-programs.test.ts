/**
 * Small F# programs of ordinary code, each held against what the F# compiler
 * says of it: what every name means, what is called without being named, and
 * where every declaration ends.
 *
 * Each folder of `fixtures/fsharp-programs` is one program. Beside its sources
 * are two lists written from the compiler's own answers (`FSharpChecker` of
 * SDK 10: the uses it reports and the calls of its typed tree), over every
 * build the program's `#if`s make.
 *
 * `uses.tsv`: file, line and column a name is written at, the name, file and
 * line of the declaration it means, and how:
 * - `names`: the name means that declaration.
 * - `builds`: the name of a type, where it runs its constructor.
 * - `calls`: nothing there names it, the compiler calls it all the same (a
 *   builder's `Bind`); the place is where the calling expression starts.
 * - `local`: a value of the function or the type around it. The graph need not
 *   link it, and links it nowhere else.
 *
 * `declarations.tsv`: file and first line of a function, value or member, its
 * name, and the last line of its body with the brackets that close it.
 *
 * What the graph has no declaration of is left out: a field of an anonymous
 * record, the `Invoke` of a delegate. So is the name an `override` declares,
 * which the compiler counts as a use of the member it overrides.
 *
 * A third list is ours. `open.tsv` names each place where the graph leaves the
 * choice between several declarations open, marked as such, and how many. One of
 * them is the compiler's; a place that is not in the list has to be settled.
 *
 * A fourth is ours too, beside some of the programs. `shown.tsv` has the text
 * shown after the name of each declaration, as the source has it: file, first
 * line, name, and its parameters, its type or its value.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph, type Edge, type Node } from '../src';

const FIXTURES = path.join(__dirname, 'fixtures', 'fsharp-programs');
const PROGRAMS = fs.readdirSync(FIXTURES);
const REQUIRED_LISTS = ['uses.tsv', 'declarations.tsv', 'open.tsv'];

interface Use {
  file: string;
  line: number;
  column: number;
  name: string;
  declaredIn: string;
  declaredAt: number;
  how: 'names' | 'builds' | 'calls' | 'local';
}

interface Declaration {
  file: string;
  line: number;
  name: string;
  lastLine: number;
}

interface Link {
  from: Node;
  edge: Edge;
  to: Node;
}

const rowsOf = (program: string, list: string): string[][] =>
  fs.readFileSync(path.join(FIXTURES, program, list), 'utf8').split(/\r?\n/).filter((row) => row !== '').map((row) => row.split('\t'));

const hasList = (program: string, list: string): boolean => fs.existsSync(path.join(FIXTURES, program, list));

const usesOf = (program: string): Use[] =>
  rowsOf(program, 'uses.tsv').map(([file, line, column, name, declaredIn, declaredAt, how]) => ({
    file: file!, line: Number(line), column: Number(column), name: name!, declaredIn: declaredIn!, declaredAt: Number(declaredAt), how: how as Use['how'],
  }));

const declarationsOf = (program: string): Declaration[] =>
  rowsOf(program, 'declarations.tsv').map(([file, line, name, lastLine]) => ({ file: file!, line: Number(line), name: name!, lastLine: Number(lastLine) }));

/** A name as the compiler prints it: an operator or an active pattern without its parentheses, blanks and outer bars. */
const printed = (name: string): string => name.replace(/[`()\s]/g, '').replace(/^\|(.+)\|$/, '$1');

const isHeldBy = (use: Use, to: Node): boolean => to.filePath === use.declaredIn && to.startLine <= use.declaredAt && use.declaredAt <= to.endLine;

const writeOut = (program: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-program-'));
  fs.cpSync(path.join(FIXTURES, program), dir, { recursive: true, filter: (from) => !from.endsWith('.tsv') });
  return dir;
};

const linksOf = (cg: CodeGraph): Link[] =>
  cg.getFiles()
    .flatMap((file) => cg.getNodesInFile(file.path))
    .flatMap((from) => cg.getOutgoingEdges(from.id).flatMap((edge) => {
      const to = cg.getNode(edge.target);
      return to && edge.kind !== 'contains' && edge.kind !== 'imports' && !['module', 'namespace', 'file', 'import'].includes(to.kind) ? [{ from, edge, to }] : [];
    }));

const said = ({ edge, to }: Link): string => `${edge.kind} ${to.name}@${to.filePath}:${to.startLine}${edge.metadata?.oneOf === undefined ? '' : ` (one of ${String(edge.metadata.oneOf)})`}`;

/** Every declaration and every link of the graph, as text. */
const everythingIn = (cg: CodeGraph): string[] =>
  [
    ...cg.getFiles().flatMap((file) => cg.getNodesInFile(file.path)).map((node) =>
      [node.filePath, node.startLine, node.startColumn, node.endLine, node.endColumn, node.kind, node.qualifiedName, node.signature, node.decorators?.join(' ')].join(' ')),
    ...linksOf(cg).map((link) => `${link.from.filePath}:${String(link.edge.line)}:${String(link.edge.column)} ${link.from.name} ${said(link)}`),
  ].sort();

it('has every list each F# program is held against', () => {
  expect(PROGRAMS.length).toBeGreaterThan(0);
  expect(PROGRAMS.filter((program) => hasList(program, 'shown.tsv'))).toEqual(['Members', 'Shadows', 'Types']);
  expect(PROGRAMS.flatMap((program) => REQUIRED_LISTS.filter((list) => !hasList(program, list)).map((list) => `${program}/${list}`))).toEqual([]);
});

describe.each(PROGRAMS)('the F# program %s, against the compiler', (program) => {
  let dir = '';
  let cg: CodeGraph;
  let links: Link[] = [];
  let uses: Use[] = [];

  beforeAll(async () => {
    uses = usesOf(program);
    dir = writeOut(program);
    cg = await CodeGraph.init(dir, { index: true });
    links = linksOf(cg);
  });

  afterAll(() => {
    cg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('links each name to what it means', () => {
    // One name can mean several declarations, one in each build: any of them is right.
    const places = new Map<string, Use[]>();
    for (const use of uses.filter(({ how }) => how === 'names' || how === 'builds')) {
      const place = `${use.file}:${use.line}:${use.column} ${use.name}`;
      places.set(place, [...(places.get(place) ?? []), use]);
    }
    const wrong: string[] = [];
    for (const [place, meant] of places) {
      const { file, line, column } = meant[0]!;
      const here = links.filter(({ from, edge }) => from.filePath === file && edge.line === line && edge.column === column);
      const isMeant = ({ to }: Link): boolean => meant.some((use) => isHeldBy(use, to));
      // Links marked as one of several leave the choice open: the right one is to be among them.
      const isOpen = here.some(({ edge }) => edge.metadata?.oneOf !== undefined);
      if (here.length === 0 || !(isOpen ? here.some(isMeant) : here.every(isMeant))) {
        wrong.push(`${place}: means ${meant.map((use) => `${use.declaredIn}:${use.declaredAt}`).join(' or ')}, linked to ${here.map(said).join(', ') || 'nothing'}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('links what a function calls without naming it', () => {
    const missing = uses
      .filter(({ how }) => how === 'calls')
      .filter((use) => {
        const around = links.filter(({ from }) => from.filePath === use.file && from.startLine <= use.line && use.line <= from.endLine);
        return !around.some(({ from, to }) => from.kind !== 'file' && from.kind !== 'module' && isHeldBy(use, to) && printed(to.name) === use.name);
      })
      .map((use) => `${use.file}:${use.line} ${use.name}@${use.declaredIn}:${use.declaredAt}`);
    expect(missing).toEqual([]);
  });

  it('leaves a choice open where it is known to, and nowhere else', () => {
    const open = new Map<string, number>();
    for (const { from, edge, to } of links) {
      if (edge.metadata?.oneOf === undefined) continue;
      const place = [from.filePath, edge.line, edge.column, printed(to.name)].join('\t');
      open.set(place, (open.get(place) ?? 0) + 1);
    }
    expect([...open].map(([place, count]) => `${place}\t${count}`).sort()).toEqual(rowsOf(program, 'open.tsv').map((row) => row.join('\t')).sort());
  });

  it('links nothing the compiler does not', () => {
    const more = links
      .filter(({ from, edge }) => /\.fs$/.test(from.filePath) && edge.metadata?.oneOf === undefined)
      .filter(({ from, edge, to }) => !uses.some((use) => use.file === from.filePath && isHeldBy(use, to) && (use.how === 'calls'
        ? from.startLine <= use.line && use.line <= from.endLine
        : use.line === edge.line && use.column === edge.column)
        // A record expression builds the type its first label belongs to.
        || (edge.kind === 'instantiates' && use.file === from.filePath && isHeldBy(use, to) && use.line >= edge.line! && use.line <= from.endLine)))
      .map((link) => `${link.from.filePath}:${String(link.edge.line)}:${String(link.edge.column)} ${said(link)}`);
    expect(more).toEqual([]);
  });

  it('has each declaration, from its first line to its last', () => {
    const wrong = declarationsOf(program).flatMap(({ file, line, name, lastLine }) => {
      const here = cg.getNodesInFile(file).filter((node) => printed(node.name) === name && node.startLine <= line && line <= node.endLine);
      return here.some((node) => node.endLine === lastLine) ? [] : [`${file}:${line} ${name} ends on ${lastLine}, found ${here.map((node) => `${node.kind} ${node.startLine}-${node.endLine}`).join(', ') || 'nothing'}`];
    });
    expect(wrong).toEqual([]);
  });

  it('declares no function or value of a module where a local is bound', () => {
    const declared = uses.filter(({ how }) => how === 'local').flatMap((use) =>
      cg.getNodesInFile(use.declaredIn)
        .filter((node) => ['function', 'variable', 'constant'].includes(node.kind) && node.startLine === use.declaredAt && printed(node.name) === use.name)
        .map((node) => `${node.filePath}:${node.startLine} ${node.kind} ${node.name}`));
    expect([...new Set(declared)]).toEqual([]);
  });

  if (hasList(program, 'shown.tsv')) {
    it('shows each declaration as it is written', () => {
      const shown = cg.getFiles()
        .filter((file) => file.path.endsWith('.fs'))
        .flatMap((file) => cg.getNodesInFile(file.path))
        .flatMap((node) => (node.signature === undefined ? [] : [[node.filePath, node.startLine, node.name, node.signature].join('\t')]));
      expect(shown.sort()).toEqual(rowsOf(program, 'shown.tsv').map((row) => row.join('\t')).sort());
    });
  }

  it('says of a moved file what it says of the files read for the first time', async () => {
    const [first] = cg.getFiles().map(({ path: file }) => file).filter((file) => file.endsWith('.fs')).sort();
    const moved = path.join(dir, first!);
    fs.writeFileSync(moved, `// one line more\n${fs.readFileSync(moved, 'utf8')}`);
    await cg.sync();
    const again = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-program-again-'));
    fs.cpSync(dir, again, { recursive: true, filter: (from) => path.basename(from) !== '.codegraph' });
    const anew = await CodeGraph.init(again, { index: true });
    const expected = everythingIn(anew);
    anew.close();
    fs.rmSync(again, { recursive: true, force: true });
    expect(everythingIn(cg)).toEqual(expected);
  });
});
