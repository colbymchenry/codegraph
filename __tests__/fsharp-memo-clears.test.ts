/**
 * What the F# and .NET lookups keep per context is read from the project, and a
 * resolver outlives any one sync (see name-matcher-memo-clears.test.ts). So
 * what these files keep they keep in a memo of project-memo.ts, which
 * clearDotnetLookupCaches empties, or in a module-level collection that a
 * `clear…` function it reaches drops, or one named below with why it may be kept.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { clearDotnetLookupCaches } from '../src/resolution/dotnet-lookup';
import { oncePer, oncePerName, oncePerNode, oncePerProject } from '../src/resolution/project-memo';
import type { ResolutionContext } from '../src/resolution/types';
import type { Node } from '../src/types';

const dir = path.join(__dirname, '..', 'src', 'resolution');
const read = (file: string): string => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
const files = fs.readdirSync(dir).filter((f) => /^(?:fsharp|dotnet|csharp|overload|msbuild|grouped|dotted|project-memo)\b.*\.ts$/.test(f));
const sources = new Map(files.map((file) => [file, read(file)]));

/** Module-level state these files may keep past clearCaches. */
const HOLDS_NO_PROJECT_STATE: ReadonlyMap<string, string> = new Map([
  ['PLAIN_NUMBERS', 'keyed by a type of the .NET library, which no project changes'],
  ['REQUIRED', 'keyed by a member of the .NET library, which no project changes'],
  ['TYPES_ABOVE', 'keyed by a type of the .NET library, which no project changes'],
  ['SETTLED_BASES', 'keyed by a type of the .NET library, which no project changes'],
  ['RESOLVED_SCOPES', 'keyed by a scope object, dropped with the memo that made it'],
  ['REF_SCOPES', 'keyed by the reference object, which a sync makes anew'],
  ['TREE_MEMOS', 'keyed by a syntax tree, dropped with the unit that holds it'],
  ['NO_TYPE_PARAMETERS', 'the empty answer, never added to'],
]);

/** A module-level collection that starts empty; one annotated ReadonlyMap or ReadonlySet is a constant. */
const MEMO = /^(?:export )?const ([A-Za-z_$][\w$]*)\b(?!: Readonly)[^=\n]*= new (?:WeakMap|WeakSet|Map|Set|LRUCache)\b(?:<.*>)?\(\)/gm;

const declared = [...sources.values()].flatMap((source) => [...source.matchAll(MEMO)].map((m) => m[1]!));

/** What each `clear…` function says, by its name. */
const clearing = new Map([...sources.values()].flatMap((source) =>
  [...source.matchAll(/^export function (clear\w+)\([^)]*\): void \{\n([\s\S]*?)\n\}\n/gm)].map((m) => [m[1]!, m[2]!] as const)));

/** The text of every clearing function that clearing a resolver's memos runs. */
const cleared = ((): string => {
  const reached = new Set(['clearDotnetLookupCaches']);
  for (const name of reached) for (const other of clearing.keys()) if (new RegExp(`\\b${other}\\(`).test(clearing.get(name)!)) reached.add(other);
  return [...reached].map((name) => clearing.get(name)!).join('\n');
})();
const isCleared = (name: string): boolean => cleared.includes(` ${name}.delete(context)`);

describe('the memos of the F# and .NET lookups', () => {
  it('are found, with the functions that clear them', () => {
    // Against a pattern that silently stops matching.
    expect(declared.length).toBeGreaterThan(8);
    expect(['MEMOS', 'UNITS'].filter((name) => !declared.includes(name) || !isCleared(name))).toEqual([]);
  });

  it('are read again once the resolver has dropped its caches, and not before', () => {
    const context = { getProjectRoot: () => '' } as ResolutionContext;
    const node = { id: 'n' } as Node;
    let version = 1;
    const asked = [
      oncePerProject(() => version), oncePerName((name) => `${name}${version}`), oncePerNode(({ id }) => `${id}${version}`), oncePer((of: number) => `${of}`, (of) => of * version),
    ] as const;
    const answers = (): unknown[] => [asked[0](context), asked[1]('a', context), asked[2](node, context), asked[3](5, context)];
    expect(answers()).toEqual([1, 'a1', 'n1', 5]);
    version = 2;
    expect(answers()).toEqual([1, 'a1', 'n1', 5]);
    clearDotnetLookupCaches(context);
    expect(answers()).toEqual([2, 'a2', 'n2', 10]);
  });

  it('are each dropped with the resolver\'s caches, or hold no project state', () => {
    expect(declared.filter((name) => !isCleared(name) && !HOLDS_NO_PROJECT_STATE.has(name))).toEqual([]);
  });

  it('are kept only where the list above says why', () => {
    expect([...HOLDS_NO_PROJECT_STATE.keys()].filter((name) => !declared.includes(name) || isCleared(name))).toEqual([]);
  });
});
