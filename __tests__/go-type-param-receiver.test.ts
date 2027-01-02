/**
 * A Go method call on a value whose type is a type parameter — a parameter
 * `c C`, a local `var c C`, a local typed by a type parameter of the method's
 * receiver (`var m M` in a method of `Holder[T, M]`) — calls the method its
 * constraint declares (#3685). A type parameter's name (`C`, `M`) is no type
 * the project declares, so such a call was left with no edge, while the same
 * call on a value of the interface type itself linked to the interface's
 * method. The constraint was read only for a call on an indexed element or
 * on `new(T)` (#2755, #3237).
 *
 * A field typed by one of its struct's type parameters (`creator VC` in
 * `Flag[T any, VC Maker[T]]`) has its constraint's methods the same way.
 *
 * A constraint that names no project interface — `any`, `comparable`, an
 * interface literal, a union — declares no method of the project's, so the
 * call still links nothing rather than a namesake.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'go.mod': 'module example.com/p\n\ngo 1.22\n',
  // The issue's module.
  'creator.go': `package p

type Creator interface {
	Create(int) int
}

type Maker[T any] interface {
	Make(T) T
}

type Impl struct{}

func (Impl) Create(x int) int { return x }

func (Impl) Make(x int) int { return x }
`,
  'use.go': `package p

import "example.com/p/sub"

func viaInterface(c Creator) int { return c.Create(1) }

func viaTypeParam[C Creator](c C) int { return c.Create(1) }

func viaTypeParamVar[C Creator]() int {
	var c C
	return c.Create(1)
}

type Holder[T any, M Maker[T]] struct{ v T }

func (h *Holder[T, M]) viaReceiverTypeParam() T {
	var m M
	return m.Make(h.v)
}

func viaPackage[V sub.Validator](v V) error { return v.Validate() }

func viaShadow[Impl Creator](c Impl) int { return c.Create(1) }

func viaAny[C any](c C) int { return c.Create(1) }

func viaComparable[C comparable](c C) int { return c.Create(1) }

func viaLiteral[C interface{ Create(int) int }](c C) int { return c.Create(1) }

func viaUnion[C Impl | Other](c C) int { return c.Create(1) }

type Flag[T any, VC Maker[T]] struct {
	creator VC
	value   T
}

func (f *Flag[T, VC]) viaField(x T) T { return f.creator.Make(x) }

func (f *Flag[T, VC]) viaAnyField() int { return f.value.Create(1) }

type Box[Impl Creator] struct{ c Impl }

func (b Box[Impl]) viaShadowField() int { return b.c.Create(1) }
`,
  'other.go': `package p

type Other struct{}

func (Other) Create(x int) int { return x }
`,
  'sub/sub.go': `package sub

type Validator interface {
	Validate() error
}

type Rule struct{}

func (Rule) Validate() error { return nil }
`,
};

describe.each(['default', 'wasm'])('Go calls on a value typed by a type parameter (#3685, %s)', (backend) => {
  let root = '';
  let cg: CodeGraph | undefined;
  let kernel: string | undefined;

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-go-type-param-recv-'));
    for (const [rel, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  /** `<line> <target file>::<target qualified name>` for every call the function or method `name` in use.go makes. */
  function calls(name: string): string[] {
    const fn = cg!.getNodesInFile('use.go').find((n) => n.name === name && (n.kind === 'function' || n.kind === 'method'));
    expect(fn, name).toBeDefined();
    return cg!
      .getOutgoingEdges(fn!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => `${e.line} ${cg!.getNode(e.target)!.filePath}::${cg!.getNode(e.target)!.qualifiedName}`)
      .sort();
  }

  it('links a call on the interface type itself, as before', () => {
    expect(calls('viaInterface')).toEqual(['5 creator.go::Creator::Create']);
  });

  it("links a call on a parameter typed by a type parameter to its constraint's method", () => {
    expect(calls('viaTypeParam')).toEqual(['7 creator.go::Creator::Create']);
  });

  it("links a call on a local typed by the function's type parameter", () => {
    expect(calls('viaTypeParamVar')).toEqual(['11 creator.go::Creator::Create']);
  });

  it("links a call on a local typed by a type parameter of the method's receiver type", () => {
    expect(calls('viaReceiverTypeParam')).toEqual(['18 creator.go::Maker::Make']);
  });

  it('reads a constraint written through a project package', () => {
    expect(calls('viaPackage')).toEqual(['21 sub/sub.go::Validator::Validate']);
  });

  it('takes the type parameter over a project type it shadows', () => {
    expect(calls('viaShadow')).toEqual(['23 creator.go::Creator::Create']);
  });

  it('links nothing for a constraint that names no project interface', () => {
    expect(calls('viaAny')).toEqual([]);
    expect(calls('viaComparable')).toEqual([]);
    expect(calls('viaLiteral')).toEqual([]);
    expect(calls('viaUnion')).toEqual([]);
  });

  it("links a call on a field typed by a type parameter of its struct to its constraint's method", () => {
    expect(calls('viaField')).toEqual(['38 creator.go::Maker::Make']);
    expect(calls('viaShadowField')).toEqual(['44 creator.go::Creator::Create']);
    expect(calls('viaAnyField')).toEqual([]);
  });
});
