import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let graph: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-go-range-3681-'));
  const files: Record<string, string> = {
    'go.mod': 'module example.com/p\n\ngo 1.22\n',
    'item.go': `package p
type Item struct{}
func (i *Item) Label() string { return "item" }
type Other struct{}
func (o *Other) Label() string { return "other" }
type Key struct{}
func (k Key) Label() string { return "key" }
type FakeFS struct{}
func (f FakeFS) Open(name string) error { return nil }
`,
    'holder.go': `package p
import "io/fs"
type Holder struct {
  Items []*Item
  first *Item
  byKey map[Key]*Item
  external fs.FS
}
`,
    'use.go': `package p
func (h *Holder) rangeField() {
  for _, it := range h.Items {
    it.Label()
  }
}
func (h *Holder) localFromField() {
  f := h.first
  f.Label()
}
func rangeParam(items []*Item) {
  for _, it := range items {
    it.Label()
  }
}
func (h *Holder) rangeMapValue() {
  for _, it := range h.byKey {
    it.Label()
  }
}
func (h *Holder) rangeMapKey() {
  for key := range h.byKey {
    key.Label()
  }
}
func rangeLocal() {
  items := []*Item{}
  for _, it := range items {
    it.Label()
  }
}
func indexParam(items []*Item) { items[0].Label() }
func (h *Holder) all() []*Item { return h.Items }
func (h *Holder) rangeCall() {
  for _, it := range h.all() {
    it.Label()
  }
}
func rangeShadow(items []*Item, others []*Other) {
  for _, it := range items {
    it.Label()
  }
  for _, it := range others {
    it.Label()
  }
}
func (h *Holder) externalField() {
  filesystem := h.external
  filesystem.Open("file")
}
func (h *Holder) missingMethod() {
  f := h.first
  f.Later()
}
`,
  };
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  graph = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  graph?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function methodTargets(name: string): string[] {
  const from = graph.getNodesInFile('use.go').find((node) => node.name === name);
  expect(from, name).toBeDefined();
  return graph.getOutgoingEdges(from!.id)
    .filter((edge) => edge.kind === 'calls')
    .map((edge) => graph.getNode(edge.target))
    .filter((node) => node?.kind === 'method' && (node.name === 'Label' || node.name === 'Open' || node.name === 'Later'))
    .map((node) => `${node!.filePath.replace(/\\/g, '/')}::${node!.qualifiedName}`)
    .sort();
}

describe('Go range values and local copies of fields (#3681)', () => {
  it.each(['rangeField', 'localFromField', 'rangeParam', 'rangeMapValue', 'rangeLocal', 'rangeCall'])
  ('links %s to the element or copied field type', (name) => {
    expect(methodTargets(name)).toEqual(['item.go::Item::Label']);
  });

  it('keeps the already working indexed-element call', () => {
    expect(methodTargets('indexParam')).toEqual(['item.go::Item::Label']);
  });

  it('uses the map key type for the first range binding', () => {
    expect(methodTargets('rangeMapKey')).toEqual(['item.go::Key::Label']);
  });

  it('distinguishes shadowed range bindings in adjacent loops', () => {
    expect(methodTargets('rangeShadow')).toEqual(['item.go::Item::Label', 'item.go::Other::Label']);
  });

  it('does not guess a project method for a copied standard-library field', () => {
    expect(methodTargets('externalField')).toEqual([]);
  });

  it('retries a missing project method when another file adds it', async () => {
    expect(methodTargets('missingMethod')).toEqual([]);
    fs.writeFileSync(path.join(root, 'item-extra.go'), 'package p\nfunc (i *Item) Later() {}\n');
    await graph.sync();
    expect(methodTargets('missingMethod')).toEqual(['item-extra.go::Item::Later']);
  });

  it('updates field-copy and range calls when their field types change on sync', async () => {
    const file = path.join(root, 'holder.go');
    const before = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, before.replace('Items []*Item', 'Items []*Other').replace('first *Item', 'first *Other'));
    await graph.sync();
    expect(methodTargets('rangeField')).toEqual(['item.go::Other::Label']);
    expect(methodTargets('localFromField')).toEqual(['item.go::Other::Label']);
  });

  it('retries a previously external field when its type becomes a project type', async () => {
    const file = path.join(root, 'holder.go');
    const before = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, before.replace('import "io/fs"\n', '').replace('external fs.FS', 'external FakeFS'));
    await graph.sync();
    expect(methodTargets('externalField')).toEqual(['item.go::FakeFS::Open']);
  });
});
