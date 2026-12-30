/**
 * What of an F# text is code, read as F#'s own lexer reads it — the names it
 * holds, and whether a `.fs` file holds any code — and the compile order a
 * project file gives.
 */
import { describe, it, expect } from 'vitest';
import { fsharpNames, hasFsharpCode } from '../src/extraction/fsharp-lexer';
import { inCompileOrder, msbuildElements, readMsbuild } from '../src/resolution/msbuild';

describe('fsharpNames', () => {
  it('reads `(*)` as the multiplication operator, not a comment, and nested comments as one', () => {
    expect(fsharpNames('val (*) : int -> int\nval dot : int\n(* a (* nested *) comment *)\nval cross : int // (* not a comment start *)\n'))
      .toEqual(['val', '(*)', 'int', 'int', 'val', 'dot', 'int', 'val', 'cross', 'int']);
    // The operator's name neither opens a comment nor ends one.
    expect(fsharpNames('let one = (* a (*) b *) c\nlet two = (* a (* d (*) e *) (*) f *) g\n')).toEqual(['let', 'one', 'c', 'let', 'two', 'g']);
  });

  it('names operators and active patterns as their declarations spell them', () => {
    expect(fsharpNames('val ( +++ ) : int\nval (|Even|Odd|) : int -> Choice<unit,unit>\nval (|Int|_|) : string -> int option'))
      .toEqual(expect.arrayContaining(['(+++)', '(|Even|Odd|)', '(|Int|_|)']));
  });

  it('reads no names in strings, verbatim and triple-quoted strings, or character literals', () => {
    expect(fsharpNames('let a = "x (* y" + @"c:\\dir""q" + """b (* """ + \'(\'\nlet b = 1')).toEqual(['let', 'a', 'let', 'b']);
  });

  it('reads a character literal in a comment as one, and an apostrophe there as text', () => {
    expect(fsharpNames(`let one = (* the quote '"' ends it, don't "nest *) this" *) a\nlet two = (* '"' *) b`)).toEqual(['let', 'one', 'a', 'let', 'two', 'b']);
  });

  it('keeps a type parameter and a primed name apart from a character literal', () => {
    expect(fsharpNames("val f : 'T -> 'T\nlet x' = 1")).toEqual(['val', 'f', 'T', 'T', 'let', "x'"]);
  });
});

describe('hasFsharpCode', () => {
  it('finds no code in comments alone, and code after `(*)`', () => {
    expect(hasFsharpCode('// header\n(* block *)\n')).toBe(false);
    expect(hasFsharpCode('(*) 2 3\n')).toBe(true);
  });
});

describe('inCompileOrder', () => {
  it('orders `CompileBefore`, `Compile`, `CompileAfter`, whatever order the attributes are in, and skips comments', () => {
    const project = `<Project>
  <ItemGroup>
    <!-- <Compile Include="Old.fs" /> -->
    <CompileAfter Include="Last.fs" />
    <Compile Link="Shared/B.fs" Include="..\\Shared\\B.fs" />
    <Compile Include="A.fs;C.fs" />
    <Compile Include="Gen/*.fs" />
    <CompileBefore Include='First.fs' />
  </ItemGroup>
</Project>`;
    const items = readMsbuild(project).compiles.flatMap((step) => (step.is === 'items' ? [step] : []));
    expect(inCompileOrder(items).flatMap((item) => item.paths)).toEqual(['First.fs', '../Shared/B.fs', 'A.fs', 'C.fs', 'Last.fs']);
  });
});

describe('msbuildElements', () => {
  const compile = new Set(['compile']);

  it('reads an element\'s text where a letter before it changes length in lower case', () => {
    const xml = '<Project><PropertyGroup><Authors>İİİ</Authors><RootNamespace>Kit</RootNamespace></PropertyGroup></Project>';
    expect(msbuildElements(xml, new Set(['rootnamespace'])).map((e) => e.text)).toEqual(['Kit']);
  });

  it('reads a project file of many items in the time its size asks for', () => {
    const items = (count: number, close: string): string =>
      `<Project><ItemGroup>${Array.from({ length: count }, (_, i) => `<Compile Include="src/File${i}.fs">${close}\n`).join('')}</ItemGroup></Project>`;
    for (const close of ['<Link>x</Link></Compile>', '']) {
      const started = Date.now();
      const found = msbuildElements(items(40_000, close), compile);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(found).toHaveLength(40_000);
      expect(found[39_999]!.attributes.get('include')).toBe('src/File39999.fs');
      expect(found[7]!.text).toBe(close === '' ? '' : '<Link>x</Link>');
    }
  });
});
