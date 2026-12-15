/**
 * C++ overloaded operators invoked infix (`a + b`) or by subscript (`a[i]`)
 * reach the receiver type's operator method (#1258). The receiver's declared
 * type decides; a primitive or pointer use is the language's own operation and
 * must never guess a same-named operator elsewhere in the project.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cpp']);
});

const roots: string[] = [];
const graphs: CodeGraph[] = [];

afterEach(() => {
  for (const cg of graphs.splice(0)) cg.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cpp-infix-'));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

async function index(files: Record<string, string>): Promise<CodeGraph> {
  const cg = await CodeGraph.init(project(files), { index: true });
  graphs.push(cg);
  return cg;
}

function callerNamesOf(cg: CodeGraph, qualifiedName: string): string[] {
  const target = cg.getNodesByKind('method').find((n) => n.qualifiedName === qualifiedName);
  if (!target) return [];
  return [...new Set(cg.getIncomingEdges(target.id)
    .filter((e) => e.kind === 'calls')
    .map((e) => cg.getNode(e.source)?.name)
    .filter((n): n is string => !!n))].sort();
}

describe('C++ infix/subscript operator refs (#1258)', () => {
  it('emits receiver-qualified operator refs for infix and subscript expressions', () => {
    const refs = extractFromSource(
      'op.cpp',
      'struct V { V operator+(const V& o) const; V operator[](int i) const; };\n' +
      'V f(const V& a, const V& b) { return a + b; }\n' +
      'V g(const V& a) { return a[3]; }\n',
    ).unresolvedReferences.filter((r) => r.referenceKind === 'calls').map((r) => r.referenceName);

    expect(refs).toContain('a.operator+');
    expect(refs).toContain('a.operator[]');
  });

  it('resolves infix and subscript operator uses to the receiver type, never a same-named decoy', async () => {
    const cg = await index({
      'optest.cpp': `struct Aaa {
  Aaa operator+(const Aaa& o) const { return o; }
  Aaa operator[](int i) const { return *this; }
};
struct V {
  int x;
  V operator+(const V& o) const { return V{x + o.x}; }
  V operator[](int i) const { return V{x + i}; }
  int get() const { return x; }
};
int plainCaller(const V& a) { return a.get(); }
V infixCaller(const V& a, const V& b) { return a + b; }
V subscriptCaller(const V& a) { return a[3]; }
int primitiveInfix(int a, int b) { return a + b; }
int primitiveSubscript(const int* a) { return a[3]; }
const V* pointerSubscript(const V* a) { return a[3]; }
`,
    });

    expect(callerNamesOf(cg, 'V::operator+')).toEqual(['infixCaller']);
    expect(callerNamesOf(cg, 'V::operator[]')).toEqual(['subscriptCaller']);
    expect(callerNamesOf(cg, 'V::get')).toEqual(['plainCaller']);
    expect(callerNamesOf(cg, 'Aaa::operator+')).toEqual([]);
    expect(callerNamesOf(cg, 'Aaa::operator[]')).toEqual([]);
  });

  it('resolves an out-of-line operator definition (declaration in header)', async () => {
    const cg = await index({
      'v.hpp': `#pragma once
struct V { int x; V operator+(const V& o) const; V operator[](int i) const; };
`,
      'v.cpp': `#include "v.hpp"
V V::operator+(const V& o) const { return V{x + o.x}; }
V V::operator[](int i) const { return V{x + i}; }
`,
      'app.cpp': `#include "v.hpp"
V add(const V& a, const V& b) { return a + b; }
V at(const V& a) { return a[1]; }
`,
    });

    expect(callerNamesOf(cg, 'V::operator+')).toEqual(['add']);
    expect(callerNamesOf(cg, 'V::operator[]')).toEqual(['at']);
  });


  it('uses local, member, namespaced, and inherited receiver declarations', async () => {
    const cg = await index({
      'op.cpp': `namespace ns {
struct Base { int x; Base operator+(const Base& o) const { return o; } };
struct V : Base {};
struct W {
  V member;
  V combine(const V& o) const { return member + o; }
};
V localCaller(const V& b) { V a; return a + b; }
V autoConstructedCaller(const V& b) { auto a = V{}; return a + b; }
V autoCopyCaller(const V& b) { auto a = b; return a + b; }
V qualifiedCaller(const V& a, const V& b) { return a + b; }
}
ns::V freeCaller(const ns::V& a, const ns::V& b) { return a + b; }
`,
    });

    expect(callerNamesOf(cg, 'ns::Base::operator+')).toEqual(['autoConstructedCaller', 'autoCopyCaller', 'combine', 'freeCaller', 'localCaller', 'qualifiedCaller']);
  });

});
