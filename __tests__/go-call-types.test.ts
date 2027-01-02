/**
 * Which function a Go call reaches follows from the types of the values where
 * it is written (src/resolution/go): what a parameter, a field, a range or a
 * type switch declares, what each function returns, what is embedded, what a
 * generic function is given. A call to another module's function, or through a
 * value, links nothing, even where the project has one function of that name.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { goDeclarations } from '../src/resolution/go/syntax';

let root = '';
let cg: CodeGraph | undefined;

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = '';
});

function write(files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
}

async function index(files: string | Record<string, string>): Promise<CodeGraph> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-go-call-types-'));
  write({ 'go.mod': 'module example.com/app\n\ngo 1.24\n', ...(typeof files === 'string' ? { 'app.go': files } : files) });
  return (cg = await CodeGraph.init(root, { index: true }));
}

/** What a function calls, as `Type::method` or `function`, with `?` after a doubtful one. */
function calls(graph: CodeGraph, from: string, withFile = false): string[] {
  const out = new Set<string>();
  for (const node of graph.getNodesByName(from)) {
    for (const edge of graph.getOutgoingEdges(node.id)) {
      if (edge.kind !== 'calls') continue;
      const target = graph.getNode(edge.target)!;
      const confidence = (edge.metadata?.confidence as number | undefined) ?? 1;
      out.add((withFile ? `${target.filePath}:` : '') + target.qualifiedName + (confidence < 0.8 ? '?' : ''));
    }
  }
  return [...out].sort();
}

// `Save` is a method of each, so that a guess by the name has somewhere wrong to go.
const STORES = `
type Store struct{ name string }
func (s *Store) Save() error { return nil }
func (s *Store) With(name string) *Store { return s }
type Cache struct{}
func (c *Cache) Save() error { return nil }
type Saver interface{ Save() error }
`;

describe('a Go call on a value', () => {

  it('reads on past every way to write a number', async () => {
    const graph = await index(`package app
type Box struct{}
func (Box) Open(...any) {}
type Lid struct{}
func (Lid) Open(...any) {}
func use(box Box) {
\tbox.Open(0x1.8p3, 0x.8P-1, 0X_FFp0, 0x1p-2i, 0b1_0, 0o17, 1_0.5e+3, .5e1, 6.)
\tx := 0x1e+5; _ = x
\tbox.Open(x)
}
`);
    expect(calls(graph, 'use')).toEqual(['Box::Open']);
  });
  it('goes to the method of the type that a range, an index, a channel or a map hands out', async () => {
    const graph = await index(`package app
${STORES}
type group struct { all []*Store; byName map[string]*Cache; ready chan *Store }
func ranged(g *group) { for _, x := range g.all { x.Save() } }
func keyed(g *group) { for _, x := range g.byName { x.Save() } }
func found(g *group) { if x, ok := g.byName["a"]; ok { x.Save() } }
func received(g *group) { x := <-g.ready; x.Save() }
func waited(g *group) { select { case x := <-g.ready: x.Save(); default: } }
func sliced(g *group) { g.all[1:][0].Save() }
func counted(g *group) { for i := range g.all { g.all[i].Save() } }
`);
    for (const fn of ['ranged', 'received', 'waited', 'sliced', 'counted']) expect(calls(graph, fn), fn).toEqual(['Store::Save']);
    for (const fn of ['keyed', 'found']) expect(calls(graph, fn), fn).toEqual(['Cache::Save']);
  });

  it('is typed in each clause of a type switch, and by each of several results', async () => {
    const graph = await index(`package app
${STORES}
func open() (*Store, *Cache, error) { return nil, nil, nil }
func second() { _, c, _ := open(); c.Save() }
func switched(v any) {
	switch x := v.(type) {
	case *Store:
		x.Save()
	case nil:
	}
}
func either(v Saver) {
	switch x := v.(type) {
	case *Store, *Cache:
		x.Save()
	}
}
func shadowed(x *Store) {
	{
		x := &Cache{}
		x.Save()
	}
}
`);
    expect(calls(graph, 'second')).toEqual(['Cache::Save', 'open']);
    expect(calls(graph, 'switched')).toEqual(['Store::Save']);
    expect(calls(graph, 'either')).toEqual(['Saver::Save']);
    expect(calls(graph, 'shadowed')).toEqual(['Cache::Save']);
  });

  it('reads a closure, a function-typed field and a literal table', async () => {
    const graph = await index(`package app
${STORES}
type options struct { open func(name string) (*Store, error) }
func viaField(o options) { s, err := o.open("a"); if err != nil { return }; s.Save() }
func viaClosure() { make := func() *Cache { return nil }; make().Save() }
func table() {
	for _, c := range []struct { name string; store *Store }{{"a", &Store{}}} {
		c.store.Save()
	}
}
func elided() { m := map[string]Store{"a": {name: "b"}}; x := m["a"]; x.Save() }
func chained() {
	new(Store).
		With("a").
		With("b").
		Save()
}
`);
    for (const fn of ['viaField', 'table', 'elided']) expect(calls(graph, fn), fn).toEqual(['Store::Save']);
    expect(calls(graph, 'viaClosure')).toEqual(['Cache::Save']);
    expect(calls(graph, 'chained')).toEqual(['Store::Save', 'Store::With']);
  });

  it('finds what is embedded, the shallowest first, and what an interface asks for', async () => {
    const graph = await index(`package app
${STORES}
type base struct{ *Store }
type both struct{ base; *Cache }
type wider interface{ Saver; Load() }
func deep(b base) { b.Save() }
func shallow(b *both) { b.Save() }
func byName(b *both) { b.base.Store.Save() }
func asked(w wider) { w.Save(); w.Load() }
func expression(s *Store) { (*Store).Save(s) }
type local = Store
func (l *local) Reset() {}
func aliased(s *Store) { s.Reset() }
`);
    expect(calls(graph, 'deep')).toEqual(['Store::Save']);
    expect(calls(graph, 'shallow')).toEqual(['Cache::Save']);
    expect(calls(graph, 'byName')).toEqual(['Store::Save']);
    expect(calls(graph, 'asked')).toEqual(['Saver::Save', 'wider::Load']);
    expect(calls(graph, 'expression')).toEqual(['Store::Save']);
    expect(calls(graph, 'aliased')).toEqual(['local::Reset']);
  });

  it('finds it far down, through types that are embedded in several ways', async () => {
    const level = (i: number) => ['L', 'M', 'R'].map((side) => `type ${side}${i} struct{ *L${i + 1}; *M${i + 1}; *R${i + 1} }\n`).join('');
    const levels = Array.from({ length: 20 }, (_, i) => level(i)).join('');
    const graph = await index(`package app
${levels}type L20 struct{}
type M20 struct{}
type R20 struct{}
func (l *L20) Save() {}
type Other struct{}
func (o *Other) Save() {}
func far(l *L0) { l.Save() }
`);
    expect(calls(graph, 'far')).toEqual(['L20::Save']);
  });
});

describe('a Go generic', () => {
  it('hands out what it is given', async () => {
    const graph = await index(`package app
import (
	"maps"
	"slices"
	"sync"
	"sync/atomic"
)
${STORES}
type list[T any] struct{ items []T }
func (l *list[T]) First() T { return l.items[0] }
func listOf[T any](items ...T) *list[T] { return &list[T]{items} }
func mapped[T, R any](xs []T, f func(T) R) []R { return nil }
func saveAll[S Saver](xs []S) { for _, x := range xs { x.Save() } }
func inferred() { listOf(&Store{}).First().Save() }
func through(xs []string) { mapped(xs, func(string) *Cache { return nil })[0].Save() }
func partly(xs []string) { mapped[string](xs, func(string) *Cache { return nil })[0].Save() }
func sorted(m map[string]*Store) { for _, k := range slices.Sorted(maps.Keys(m)) { m[k].Save() } }
func cloned(xs []*Cache) { slices.Clone(xs)[0].Save() }
var shared atomic.Pointer[Store]
func loaded() { shared.Load().Save() }
var once = sync.OnceValue(func() *Cache { return &Cache{} })
func lazy() { once().Save() }
`);
    expect(calls(graph, 'inferred')).toEqual(['Store::Save', 'list::First', 'listOf']);
    for (const fn of ['through', 'partly']) expect(calls(graph, fn), fn).toEqual(['Cache::Save', 'mapped']);
    expect(calls(graph, 'saveAll')).toEqual(['Saver::Save']);
    for (const fn of ['sorted', 'loaded']) expect(calls(graph, fn), fn).toEqual(['Store::Save']);
    expect(calls(graph, 'cloned')).toEqual(['Cache::Save']);
    expect(calls(graph, 'lazy').filter((c) => c !== 'once')).toEqual(['Cache::Save']);
  });
});

describe('a Go call that leaves the project', () => {
  it('links nothing, whatever the project names alike', async () => {
    const graph = await index({
      'app.go': `package app
import (
	"bytes"
	"example.org/other/yaml.v3"
	"example.org/other/toolbox" // of package \`kit\`
	"io"
	"net/http"
)
type file struct{}
func (f *file) Close() error { return nil }
func (f *file) Write(p []byte) (int, error) { return 0, nil }
func (f *file) Encode(v any) error { return nil }
func Marshal(v any) ([]byte, error) { return nil, nil }
func response(r *http.Response) { r.Body.Close() }
func stream(w io.Writer) { w.Write(nil) }
func buffer() { var b bytes.Buffer; b.Write(nil) }
func encoded(w io.Writer) { yaml.NewEncoder(w).Encode(1); yaml.Marshal(1) }
type embeds struct { http.ResponseWriter }
func (e embeds) pass() { e.Write(nil) }
func renamed() { f := kit.Open(); f.Encode(1); kit.Encode(1) }
`,
    });
    for (const fn of ['response', 'stream', 'buffer', 'encoded', 'pass', 'renamed']) expect(calls(graph, fn), fn).toEqual([]);
  });

  it('links nothing through a parameter or a local that holds a function', async () => {
    const graph = await index(`package app
func apply() {}
func param(apply func()) { apply() }
func local() { apply := func() {}; apply() }
func own() { apply() }
func ranged(all []func()) { for _, apply := range all { apply() } }
type Store struct{ Done func() }
func (s *Store) Persist() {}
type hooks struct{ Persist func(); inner *Store }
func field(h *hooks) { h.Persist(); h.inner.Done() }
type done struct{}
func (d *done) Done() {}
`);
    expect(calls(graph, 'ranged')).toEqual([]);
    expect(calls(graph, 'field')).toEqual([]);
    expect(calls(graph, 'param')).toEqual([]);
    expect(calls(graph, 'local')).toEqual([]);
    expect(calls(graph, 'own')).toEqual(['apply']);
  });

  it("is a guess where another module's generic may hand out the project's value", async () => {
    const graph = await index(`package app
import (
	"bufio"
	"example.org/other/lru"
)
type Store struct{}
func (s *Store) Persist() {}
func (s *Store) Flush() error { return nil }
func (s *Store) Write(p []byte) (int, error) { return 0, nil }
func cached(c *lru.Cache[string, *Store]) { s, _ := c.Get("a"); s.Persist() }
func given(all []*Store) { x := lru.First(all); store := x; store.Persist() }
func second(all []*Store) { n, x := lru.Oldest(all); store := x; store.Persist(); print(n) }
func written() { x := lru.Make[*Store](); store := x; store.Persist() }
func standard(s *Store) { x := bufio.NewWriter(s); w := x; w.Flush() }
`);
    for (const fn of ['cached', 'given', 'second', 'written']) expect(calls(graph, fn), fn).toEqual(['Store::Persist?']);
    expect(calls(graph, 'standard')).toEqual([]);
  });
});

describe('a Go call that the types leave open', () => {
  it('through an interface written in place is a guess at what implements it', async () => {
    const graph = await index(`package app
type file struct{}
func (f *file) Shut(now bool) error { return nil }
func (f *file) Name() string { return "" }
func fits(v any) { if s, ok := v.(interface{ Shut(bool) error }); ok { s.Shut(true) } }
func other(v any) { if s, ok := v.(interface{ Shut() }); ok { s.Shut() } }
func more(v any) { if s, ok := v.(interface{ Shut(bool) error; Sync() }); ok { s.Shut(true) } }
`);
    expect(calls(graph, 'fits')).toEqual(['file::Shut?']);
    expect(calls(graph, 'other')).toEqual([]);
    expect(calls(graph, 'more')).toEqual([]);
  });

  it("is a guess where a package of the project's own isn't here", async () => {
    const graph = await index({
      'app.go': `package app
import (
	"example.com/app/gen/api"
	"net/http"
)
type Store struct{}
func (s *Store) Persist() {}
func generated() { s := api.NewStore(); s.Persist() }
func outcome() { s, err := api.Open(); if err != nil { return }; s.Persist() }
func named(s *api.Store) { s.Persist() }
type embeds struct { api.Base; http.ResponseWriter }
func embedded(s *embeds) { s.Persist() }
`,
    });
    for (const fn of ['generated', 'outcome', 'named', 'embedded']) expect(calls(graph, fn), fn).toEqual(['Store::Persist?']);
  });

  it("is no guess at a type of another package's tests", async () => {
    const graph = await index({
      'a/a_test.go': 'package a\ntype fake struct{}\nfunc (f *fake) Persist() {}\nfunc inA(v any) { if s, ok := v.(interface{ Persist() }); ok { s.Persist() } }\n',
      'b/b_test.go': 'package b\nfunc inB(v any) { if fake, ok := v.(interface{ Persist() }); ok { fake.Persist() } }\n',
    });
    expect(calls(graph, 'inA')).toEqual(['fake::Persist?']);
    expect(calls(graph, 'inB')).toEqual([]);
  });

  it('keeps its links beside a type that is nested deeper than anyone writes', async () => {
    const graph = await index(`package app
type Deep ${'[]'.repeat(5000)}int
type Store struct{}
func (s *Store) Save() {}
type Cache struct{}
func (c *Cache) Save() {}
func run(s *Store) { s.Save() }
`);
    expect(calls(graph, 'run')).toEqual(['Store::Save']);
  });

  it('in a chain too long for the stack is found by its name', async () => {
    const graph = await index(`package app
type Store struct{}
func (s *Store) Step() *Store { return s }
func (s *Store) Save() {}
func open() *Store { return nil }
func chained() { open()${'.Step()'.repeat(1500)}.Save() }
func plain() { open().Save() }
`);
    expect(calls(graph, 'chained')).toContain('Store::Save');
    expect(calls(graph, 'plain')).toEqual(['Store::Save', 'open']);
  }, 30_000);

  it("through a package's var goes on to the function that it is set to", async () => {
    const graph = await index(`package app
func openFile() {}
var open = openFile
func run() { open() }
`);
    expect(calls(graph, 'run')).toEqual(['openFile']);
  });
});

describe('a Go package', () => {
  it('has one definition of a name for each build target, and its test package is another', async () => {
    const graph = await index({
      'disk/disk.go': 'package disk\ntype Disk struct{}\nfunc Use(d *Disk) { d.Sync(); flush() }\n',
      'disk/disk_linux.go': 'package disk\nfunc (d *Disk) Sync() {}\nfunc flush() {}\n',
      'disk/disk_windows.go': 'package disk\nfunc (d *Disk) Sync() {}\nfunc flush() {}\nfunc onWindows(d *Disk) { d.Sync(); flush() }\n',
      'disk/disk_slow.go': '//go:build slow\n\npackage disk\nfunc (d *Disk) Sync() {}\nfunc flush() {}\nfunc onSlow(d *Disk) { d.Sync(); flush() }\n',
      'disk/disk_test.go': 'package disk_test\nimport "example.com/app/disk"\nfunc flush() {}\nfunc check() { flush(); disk.Use(nil) }\n',
    });
    expect(calls(graph, 'Use', true)).toEqual(['disk/disk_linux.go:Disk::Sync', 'disk/disk_linux.go:flush']);
    expect(calls(graph, 'onWindows', true)).toEqual(['disk/disk_windows.go:Disk::Sync', 'disk/disk_windows.go:flush']);
    expect(calls(graph, 'onSlow', true)).toEqual(['disk/disk_slow.go:Disk::Sync', 'disk/disk_slow.go:flush']);
    expect(calls(graph, 'check', true)).toEqual(['disk/disk.go:Use', 'disk/disk_test.go:flush']);
  });

  it('is found by the modules of a workspace, and by the name its files give it', async () => {
    const graph = await index({
      'go.mod': 'module example.com/app\n\ngo 1.24\n',
      'go.work': 'go 1.24\n\nuse (\n\t.\n\t./lib\n)\n',
      'lib/go.mod': 'module example.com/lib\n\ngo 1.24\n',
      'lib/go-store/store.go': 'package store\ntype Store struct{}\nfunc Open() *Store { return nil }\nfunc (s *Store) Save() {}\n',
      'other/store.go': 'package store\ntype Store struct{}\nfunc Open() *Store { return nil }\nfunc (s *Store) Save() {}\n',
      'main.go': 'package main\nimport "example.com/lib/go-store"\nfunc main() { store.Open().Save() }\n',
    });
    expect(calls(graph, 'main', true)).toEqual(['lib/go-store/store.go:Open', 'lib/go-store/store.go:Store::Save']);
  });
});

describe('a Go import', () => {
  it('is of the library in a folder that holds programs too, and of a vendored copy where that is indexed', async () => {
    const program = '//go:build ignore\n\npackage main\nfunc Open() {}\nfunc main() { Open() }\n';
    const graph = await index({
      '.gitignore': '!vendor/\n',
      'store/gen_a.go': program,
      'store/gen_b.go': program,
      'store/store.go': 'package store\nfunc Open() {}\n',
      'vendor/example.org/other/kit/kit.go': 'package kit\nfunc Start() {}\n',
      'use/use.go': 'package use\nimport (\n\t"example.com/app/store"\n\t"example.org/other/kit"\n)\nfunc run() { store.Open(); kit.Start() }\n',
    });
    expect(calls(graph, 'run', true)).toEqual(['store/store.go:Open', 'vendor/example.org/other/kit/kit.go:Start']);
  });
});

describe('a sync', () => {
  const FILES = {
    'store/open.go': 'package store\nfunc Open() *Disk { return nil }\n',
    'store/store.go': 'package store\ntype Disk struct{}\nfunc (d *Disk) Save() {}\ntype Memory struct{}\nfunc (m *Memory) Save() {}\n',
    'use/use.go': 'package use\nimport "example.com/app/store"\nfunc run() { s := store.Open(); s.Save() }\n',
  };

  it('reads a call again when what its receiver was typed by changes', async () => {
    const graph = await index(FILES);
    expect(calls(graph, 'run')).toEqual(['Disk::Save', 'Open']);
    write({ 'store/open.go': 'package store\nfunc Open() *Memory { return nil }\n' });
    await graph.sync();
    expect(calls(graph, 'run')).toEqual(['Memory::Save', 'Open']);
  });

  it('does so in an index that was made before it kept what files declare', async () => {
    const graph = await index(FILES);
    (graph as unknown as { queries: { setMetadata(key: string, value: string): void } }).queries.setMetadata('go_declarations', '{}');
    write({ 'store/open.go': 'package store\nfunc Open() *Memory { return nil }\n' });
    await graph.sync();
    expect(calls(graph, 'run')).toEqual(['Memory::Save', 'Open']);
  });

  it('links a call that left the project when it no longer does', async () => {
    const graph = await index({ ...FILES, 'store/open.go': 'package store\nimport "example.org/other/disk"\nfunc Open() *disk.Disk { return nil }\n' });
    expect(calls(graph, 'run')).toEqual(['Open']);
    write({ 'store/open.go': FILES['store/open.go'] });
    await graph.sync();
    expect(calls(graph, 'run')).toEqual(['Disk::Save', 'Open']);
    // What it was typed by can itself have changed since.
    const outside = (fn: string) => `package store\nimport "example.org/other/disk"\nfunc ${fn}() *disk.Disk { return nil }\n`;
    write({ 'store/open.go': outside('Open') });
    await graph.sync();
    write({ 'store/open.go': 'package store\nvar Open = later\n', 'store/later.go': outside('later') });
    await graph.sync();
    expect(calls(graph, 'run')).not.toContain('Disk::Save');
    write({ 'store/later.go': 'package store\nfunc later() *Disk { return nil }\n' });
    await graph.sync();
    expect(calls(graph, 'run')).toContain('Disk::Save');
  });

  it('tells a guess for what it is as its type comes to be known, and back', async () => {
    const opaque = 'package store\nimport "example.org/other/lru"\nvar cache lru.Cache[string, *Disk]\nfunc Open() *Disk { return nil }\nvar Last, _ = cache.Get("b")\n';
    const graph = await index({
      'store/open.go': opaque,
      'store/store.go': 'package store\ntype Disk struct{}\nfunc (d *Disk) Save() {}\n',
      'use/use.go': 'package use\nimport "example.com/app/store"\nfunc run() { s := store.Last; s.Save() }\n',
    });
    expect(calls(graph, 'run')).toEqual(['Disk::Save?']);
    write({ 'store/open.go': opaque.replace('var Last, _ = cache.Get("b")', 'var Last = Open()') });
    await graph.sync();
    expect(calls(graph, 'run')).toEqual(['Disk::Save']);
    write({ 'store/open.go': opaque });
    await graph.sync();
    expect(calls(graph, 'run')).toEqual(['Disk::Save?']);
  });

  it('reads a call again when a nearer method, or a field of another type, takes its place', async () => {
    const files = {
      'store/disk.go': 'package store\ntype Disk struct{}\nfunc (d *Disk) Save() {}\ntype Memory struct{}\nfunc (m *Memory) Save() {}\n',
      'store/cached.go': 'package store\ntype Cached struct{ *Disk }\n',
      'store/app.go': 'package store\ntype App struct{ Main *Disk }\n',
      'use/use.go': 'package use\nimport "example.com/app/store"\nfunc embedded(c *store.Cached) { c.Save() }\nfunc field(a *store.App) { a.Main.Save() }\n',
    };
    const graph = await index(files);
    expect([calls(graph, 'embedded'), calls(graph, 'field')]).toEqual([['Disk::Save'], ['Disk::Save']]);
    write({ 'store/cached.go': `${files['store/cached.go']}func (c *Cached) Save() {}\n`, 'store/app.go': 'package store\ntype App struct{ Main *Memory }\n' });
    await graph.sync();
    expect([calls(graph, 'embedded'), calls(graph, 'field')]).toEqual([['Cached::Save'], ['Memory::Save']]);
  });

  it('takes an edit inside a function for no change of what its file declares', () => {
    const src = '//go:build linux\n\npackage store\n\n// Open opens.\nfunc Open() *Disk { return nil }\n\ntype Disk struct{}\n';
    const parts = (text: string) => goDeclarations(text).sort();
    expect(parts(src.replace('return nil', 'd := Disk{}\n\treturn &d').replace('opens', 'opens one'))).toEqual(parts(src));
    expect(parts(`${src}\nfunc Close() {}\n`)).toEqual(expect.arrayContaining(parts(src)));
    for (const [from, to] of [['*Disk {', 'Disk {'], ['struct{}', 'struct{ n int }'], ['linux', 'darwin'], ['package store', 'package disk']] as const) {
      expect(parts(src.replace(from, to))).not.toEqual(expect.arrayContaining(parts(src)));
    }
  });
});
