/**
 * A path a project writes is looked up only in those of the open places where
 * the library has its first name. Held here: no way F# has of writing a name of
 * the library is taken for a name of the project.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { dotnetLibrary } from '../src/resolution/dotnet-library';
import { libraryName, libraryPath } from '../src/resolution/fsharp-inference';

const library = dotnetLibrary();

/** The type or the module that has what `written` names. */
function found(opened: readonly string[], written: string): string | undefined {
  const named = libraryPath(library, [...library.opened, ...opened].map((at) => ({ path: at, line: 0 })), written.split(' ').map(libraryName));
  switch (named?.is) {
    case undefined: return undefined;
    case 'types': return named.entities[0]?.fullName;
    case 'values': case 'field': return named.in.fullName;
    case 'case': return named.union.fullName;
  }
}

describe('a name of the .NET library', () => {
  it.each([
    ['an abbreviation', [], 'ResizeArray', 'Microsoft.FSharp.Collections.ResizeArray`1'],
    ['a type written with its number of parameters', [], 'List`1', 'Microsoft.FSharp.Collections.FSharpList`1'],
    ['an operator', [], '(+)', 'Microsoft.FSharp.Core.Operators'],
    ['a function of a module', [], 'List map', 'Microsoft.FSharp.Collections.ListModule'],
    ['a type of an opened namespace', ['System.Collections.Generic'], 'Dictionary`2', 'System.Collections.Generic.Dictionary`2'],
    ['a type by its whole path', [], 'System Collections Generic Dictionary`2', 'System.Collections.Generic.Dictionary`2'],
  ] as const)('is found as %s', (_, opened, written, fullName) => {
    expect(found(opened, written)).toBe(fullName);
  });

  it('begins a path where it is declared, for every type the library lists', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '../src/resolution/dotnet-library.json'), 'utf8')) as { strings: string[]; entities: Array<[string, number, number]> };
    expect(raw.entities.length).toBeGreaterThan(0);
    const missed = raw.entities.filter(([, at, name]) => {
      const place = raw.strings[at]!;
      return !library.beginsPathIn(place, raw.strings[name]!) || (place !== '' && !library.beginsPathIn('', place.split('.')[0]!));
    });
    expect(missed.map(([fullName]) => fullName)).toEqual([]);
  });

  it.each([
    ['a value of a module that opens itself, in its namespace', 'Microsoft.FSharp.Core', 'printfn', true],
    ['a namespace by its short path', '', 'FSharp', true],
    ['a type in a namespace written short', 'FSharp.Collections', 'List', true],
    ['a member of a type, which no path begins with', 'System', 'Substring', false],
    ['a type of another namespace', 'System.IO', 'Dictionary', false],
  ])('begins a path or not: %s', (_, place, name, begins) => {
    expect(library.beginsPathIn(place, name)).toBe(begins);
  });
});
