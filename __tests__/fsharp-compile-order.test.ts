/**
 * The order an F# project compiles its files in, with what it imports in
 * place, against MSBuild: `compiled` is what `dotnet msbuild -getItem` lists
 * for the project, and `reads` the file whose `pick` the program built in
 * that order calls.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const project = (body: string): string => `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>${body}</Project>\n`;
const imported = (body: string): string => `<Project>${body}</Project>\n`;
const compile = (...files: string[]): string => `<ItemGroup>${files.map((file) => `<Compile Include="${file}" />`).join('')}</ItemGroup>`;
const IMPORT = '<Import Project="shared/Items.props" />';

interface Case {
  says: string;
  /** The project's files by path; `App/App.fsproj` is the project. */
  files: Record<string, string>;
  compiled: string;
  reads: 'Lib1.fs' | 'Lib2.fs';
}

const CASES: Case[] = [
  { says: 'items of the project', files: { 'App/App.fsproj': project(compile('Lib1.fs', 'Use.fs', 'Lib2.fs')) }, compiled: 'Lib1 Use Lib2', reads: 'Lib1.fs' },
  {
    says: 'items of an imported file, named from the project\'s folder',
    files: { 'App/App.fsproj': project(IMPORT), 'App/shared/Items.props': imported(compile('Lib1.fs', 'Use.fs', 'Lib2.fs')) }, compiled: 'Lib1 Use Lib2', reads: 'Lib1.fs',
  },
  {
    says: 'an imported file that compiles the use last',
    files: { 'App/App.fsproj': project(IMPORT), 'App/shared/Items.props': imported(compile('Lib1.fs', 'Lib2.fs', 'Use.fs')) }, compiled: 'Lib1 Lib2 Use', reads: 'Lib2.fs',
  },
  {
    says: 'an import between two items',
    files: { 'App/App.fsproj': project(compile('Lib1.fs') + IMPORT + compile('Lib2.fs')), 'App/shared/Items.props': imported(compile('Use.fs')) }, compiled: 'Lib1 Use Lib2', reads: 'Lib1.fs',
  },
  {
    says: 'an import of an imported file, named from that file\'s folder',
    files: {
      'App/App.fsproj': project(IMPORT + compile('Lib2.fs')),
      'App/shared/Items.props': imported(compile('Lib1.fs') + '<Import Project="More.props" />'),
      'App/shared/More.props': imported(compile('Use.fs')),
    },
    compiled: 'Lib1 Use Lib2', reads: 'Lib1.fs',
  },
  {
    says: 'a file imported twice',
    files: { 'App/App.fsproj': project(compile('Lib1.fs') + IMPORT + IMPORT + compile('Lib2.fs')), 'App/shared/Items.props': imported(compile('Use.fs')) }, compiled: 'Lib1 Use Lib2', reads: 'Lib1.fs',
  },
  {
    says: '`Directory.Build.props` before the project and `Directory.Build.targets` after it',
    files: { 'App/App.fsproj': project(compile('Use.fs')), 'Directory.Build.props': imported(compile('Lib1.fs')), 'Directory.Build.targets': imported(compile('Lib2.fs')) },
    compiled: 'Lib1 Use Lib2', reads: 'Lib1.fs',
  },
  {
    says: '`CompileBefore` and `CompileAfter` around what is imported',
    files: {
      'App/App.fsproj': project(`<ItemGroup><CompileAfter Include="Lib2.fs" /></ItemGroup>${IMPORT}<ItemGroup><CompileBefore Include="Lib1.fs" /></ItemGroup>`),
      'App/shared/Items.props': imported(compile('Use.fs')),
    },
    compiled: 'Lib1 Use Lib2', reads: 'Lib1.fs',
  },
  {
    says: 'an import under a condition, which moves nothing',
    files: { 'App/App.fsproj': project('<Import Project="shared/Items.props" Condition="false" />' + compile('Lib1.fs', 'Use.fs', 'Lib2.fs')), 'App/shared/Items.props': imported(compile('Lib2.fs')) },
    compiled: 'Lib1 Use Lib2', reads: 'Lib1.fs',
  },
  {
    says: 'an import under a condition, which lists every file',
    files: { 'App/App.fsproj': project('<Import Project="shared/Items.props" Condition="Exists(\'shared/Items.props\')" />'), 'App/shared/Items.props': imported(compile('Lib1.fs', 'Use.fs', 'Lib2.fs')) },
    compiled: 'Lib1 Use Lib2', reads: 'Lib1.fs',
  },
  {
    says: 'an import under a condition between two items',
    files: { 'App/App.fsproj': project(compile('Lib1.fs') + IMPORT.replace(' />', ' Condition="\'$(TargetFramework)\' != \'\'" />') + compile('Lib2.fs')), 'App/shared/Items.props': imported(compile('Use.fs')) },
    compiled: 'Lib1 Use Lib2', reads: 'Lib1.fs',
  },
  {
    says: 'an import that a file imported under a condition writes',
    files: {
      'App/App.fsproj': project(IMPORT.replace(' />', ' Condition="true" />') + compile('Use.fs')),
      'App/shared/Items.props': imported('<Import Project="More.props" />' + compile('Lib2.fs')),
      'App/shared/More.props': imported(compile('Lib1.fs')),
    },
    compiled: 'Lib1 Lib2 Use', reads: 'Lib2.fs',
  },
  {
    says: 'an import only the build can name, which moves nothing',
    files: {
      'App/App.fsproj': project('<PropertyGroup><Shared>shared</Shared></PropertyGroup><Import Project="$(Shared)/Items.props" />' + compile('Lib1.fs', 'Use.fs', 'Lib2.fs')),
      'App/shared/Items.props': imported(compile('Extra.fs')),
      'App/Extra.fs': 'module Extra\nlet extra = 1\n',
    },
    compiled: 'Extra Lib1 Use Lib2', reads: 'Lib1.fs',
  },
];

describe('an F# file sees what its project compiles before it', () => {
  let dir = '';
  let cg: CodeGraph | null = null;

  afterEach(() => {
    cg?.close();
    cg = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each(CASES)('$says: $compiled', async ({ files, reads }) => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-fsharp-order-'));
    const lib = (name: string, value: number): string => `namespace Domain\n[<AutoOpen>]\nmodule ${name} =\n    let pick (x: int) = ${value}\n`;
    const sources = { 'App/Lib1.fs': lib('Lib1', 11), 'App/Lib2.fs': lib('Lib2', 22), 'App/Use.fs': 'module Use\nopen Domain\nlet read () = pick 1\n' };
    for (const [file, text] of Object.entries({ ...sources, ...files })) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
    cg = await CodeGraph.init(dir, { index: true });
    const read = cg.getNodesInFile('App/Use.fs').find((n) => n.name === 'read')!;
    const called = cg.getOutgoingEdges(read.id).filter((e) => e.kind === 'calls').map((e) => ({ file: cg!.getNode(e.target)!.filePath, oneOf: e.metadata?.oneOf }));
    expect(called).toEqual([{ file: `App/${reads}`, oneOf: undefined }]);
  });
});
