/**
 * A C# call that writes its type arguments — `store.Get<int>(1)` — calls the
 * method the same call without them does (#4089). The list stayed in the
 * callee's name, `store.Get<int>`, which no definition has, so none linked.
 * What the list does say is which overload is meant: one declaring as many
 * type parameters.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'Store.cs': `using System;

public class Store
{
    public T Get<T>(T v) { return v; }
    public static T Make<T>(T v) { return v; }
    public static Store Open() { return new Store(); }
}

public static class Json
{
    public static object Parse(string s) { return s; }

    [Obsolete("Parse<A, B, C>(x)")]
    public static T Parse<T>(string s) { return default; }

    public static (A, B) Parse<A, B>(string s) { return default; }

    public static object Plain(string s) { return s; }
}

public class Row
{
    public static Row Add(int n) { return new Row(); }
    public static Row Add<T>(T v) { return new Row(); }
    public static Row Wrap(Row r) { return r; }
    public Row Put(int n) { return this; } public Row Put<T>(T v) { return this; }
}

public static class StoreExtensions
{
    public static void Add(this Store s, Type t) { }
    public static void Add<T>(this Store s) { }
    public static void Add<TService, TImpl>(this Store s) where TImpl : TService { }
}
`,
  'Use.cs': `using System.Collections.Generic;

public class Use
{
    private Store _store = new Store();

    static T Own<T>(T v) { return v; }

    int Value(Store s) { return s.Get<int>(1); }
    int Static() { return Store.Make<int>(1); }
    int Bare() { return Own<int>(1); }
    int This() { return this._store.Get<int>(1); }
    int Maybe(Store? s) { return s?.Get<int>(1) ?? 0; }
    object Nested(Store s) { return s.Get<Dictionary<string, List<int[]>>>(null); }
    int Chained() { return Store.Open().Get<int>(1); }

    object Zero() { return Json.Parse("a"); }
    int One() { return Json.Parse<int>("a"); }
    object Two() { return Json.Parse<int, Dictionary<string, int>>("a"); }
    object None() { return Json.Plain<int>("a"); }

    Row TypedAfterPlain() { return Row.Add(1).Add<string>("a"); }
    Row TypedInside() { return Row.Add(Row.Add<string>("a")).Add(2); }
    Row TypedInsideAnother() { return Row.Wrap(Row.Add<string>("a) ")).Add(2); }
    Row Spaced() { return Row.Add <string> ("a"); }
    Row OnNew() { return new Row().Put<string>("a"); }

    void AddOne(Store s) { s.Add<Use>(); }
    void AddTwo(Store s) { s.Add<object, Use>(); }
}
`,
};

describe.each(['default', 'wasm'])('C# calls with explicit type arguments (%s)', (backend) => {
  let root = '';
  let cg: CodeGraph | undefined;
  let kernel: string | undefined;

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cs-typed-'));
    for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  /** The source line declaring each method `caller` in Use.cs calls. */
  function callees(caller: string): string[] {
    const from = cg!.getNodesInFile('Use.cs').find((n) => n.name === caller && n.kind === 'method')!;
    return cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => {
      const to = cg!.getNode(e.target)!;
      const lines = FILES[to.filePath]!.split('\n').slice(to.startLine - 1, to.endLine);
      lines[0] = lines[0]!.slice(to.startColumn);
      return /(\w+(?:<[\w, ]+>)?)\((?!")/.exec(lines.find((l) => !l.trim().startsWith('['))!)![1]!;
    }).sort();
  }

  it.each([
    ['Value', ['Get<T>']],
    ['Static', ['Make<T>']],
    ['Bare', ['Own<T>']],
    ['This', ['Get<T>']],
    ['Maybe', ['Get<T>']],
    ['Nested', ['Get<T>']],
    ['Chained', ['Get<T>', 'Open']],
  ])('%s links the method', (caller, expected) => {
    expect(callees(caller)).toEqual(expected);
  });

  it.each([
    ['Zero', ['Parse']],
    ['One', ['Parse<T>']],
    ['Two', ['Parse<A, B>']],
    ['None', []],
    ['TypedAfterPlain', ['Add', 'Add<T>']],
    // (Both plain calls start at one place, so they are one edge.)
    ['TypedInside', ['Add', 'Add<T>']],
    ['TypedInsideAnother', ['Add', 'Add<T>', 'Wrap']],
    ['Spaced', ['Add<T>']],
    ['OnNew', ['Put<T>']],
    ['AddOne', ['Add<T>']],
    ['AddTwo', ['Add<TService, TImpl>']],
  ])('%s links the overload with as many type parameters', (caller, expected) => {
    expect(callees(caller)).toEqual(expected);
  });
});
