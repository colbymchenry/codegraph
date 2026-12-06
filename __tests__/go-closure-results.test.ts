/**
 * A Go local given what a local closure returns has the type the closure's
 * signature writes for that result (#3448). `_, r := split(new(Route))`, with
 * `split := func(r *Route) (*Route, *Router) {…}` above it, is a `*Router`.
 * Nothing read a func literal's results, so the local was left to a scan of
 * the lines above for a declaration of its name. That scan has no block
 * scope: it found the closure's own parameter, `r *Route`, and `r.Path("/b")`
 * reached `Route.Path`. gorilla/mux's subrouter tests are written this way.
 *
 * The closure's results are read from its literal, or from the func type a
 * parameter is declared with. And a local given a call that can't be read is
 * left untyped: the line scan reads a literal's type, a `var`'s or a
 * parameter's, never a call's result, so what it finds for the name is
 * another declaration of it. One other declaration is the same variable's,
 * the one a `:=` assigns to: a name its block already declares, the
 * function's parameters and results among them, keeps the type that writes.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'go.mod': 'module repro\n\ngo 1.21\n',
  // The issue's file.
  'm.go': `package repro

type Router struct{}
type Route struct{}

func (r *Router) Path(p string) *Route { return &Route{} }
func (r *Route) Path(p string) *Route  { return r }
func (r *Route) Subrouter() *Router    { return &Router{} }

func closureSameName() {
	split := func(r *Route) (*Route, *Router) { return r, r.Subrouter() }
	_, r := split(new(Route))
	r.Path("/b")
}

func closureRenamed() {
	split := func(x *Route) (*Route, *Router) { return x, x.Subrouter() }
	_, r := split(new(Route))
	r.Path("/b")
}

func splitFn(r *Route) (*Route, *Router) { return r, r.Subrouter() }

func topLevel() {
	_, r := splitFn(new(Route))
	r.Path("/b")
}
`,
  'more.go': `package repro

type Maker func() *Router

func firstResult() {
	split := func(r *Route) (*Route, *Router) { return r, r.Subrouter() }
	r, _ := split(new(Route))
	r.Path("/b")
}

func namedResults() {
	split := func(r *Route) (rt *Route, sub *Router) { return r, r.Subrouter() }
	_, r := split(new(Route))
	r.Path("/b")
}

func severalLines() {
	var mk = func(r *Route) *Router {
		return r.Subrouter()
	}
	r := mk(new(Route))
	r.Path("/b")
}

func inHeader() {
	mk := func(r *Route) *Router { return r.Subrouter() }
	if r := mk(new(Route)); r != nil {
		r.Path("/b")
	}
}

func funcParam(mk func(r *Route) *Router) {
	r := mk(new(Route))
	r.Path("/b")
}

func laterLink() {
	mk := func() *Route { return &Route{} }
	mk().Subrouter().Path("/b")
}

func calledWhereWritten() {
	r := func(r *Route) *Router { return r.Subrouter() }(new(Route))
	r.Path("/b")
}

func namedFuncType(mk Maker) {
	each := func(r *Route) {}
	each(nil)
	r := mk()
	r.Path("/b")
}

func literalLocal() {
	r := &Route{}
	r.Path("/b")
}

func varLocal() {
	var r Router
	r.Path("/b")
}

func paramLocal(r *Router) {
	r.Path("/b")
}

func shadowedParam(r *Route) {
	func() {
		r := &Router{}
		r.Path("/b")
	}()
}

type Maker2 func() (*Router, error)

func assignedResult(mk Maker2) (r *Router) {
	each := func(r *Route) {}
	each(nil)
	r, err := mk()
	_ = err
	r.Path("/b")
	return
}

func assignedParam(mk Maker2, r *Router) {
	r, err := mk()
	_ = err
	r.Path("/b")
}

func assignedLocal(mk Maker2) {
	r := &Router{}
	r, err := mk()
	_ = err
	r.Path("/b")
}

func declaredInInnerBlock(mk Maker2, r *Route) {
	if mk != nil {
		r, err := mk()
		_ = err
		r.Path("/b")
	}
}
`,
};

describe.each(['default', 'wasm'])('a Go local given what a local closure returns (%s)', (backend) => {
  let root = '';
  let cg: CodeGraph | undefined;
  let kernel: string | undefined;

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-go-closure-results-'));
    for (const [rel, content] of Object.entries(FILES)) {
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

  /** The `Path` methods the function `name` calls, as their qualified names. */
  function pathCalls(name: string): string[] {
    const fn = cg!.getNodesByKind('function').find((n) => n.name === name);
    expect(fn, name).toBeDefined();
    return cg!
      .getOutgoingEdges(fn!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => cg!.getNode(e.target)!)
      .filter((n) => n.name === 'Path')
      .map((n) => n.qualifiedName)
      .sort();
  }

  const ROUTER = ['Router::Path'];
  const ROUTE = ['Route::Path'];

  it("types the issue's local by the closure's second result, not by the closure's parameter of the same name", () => {
    expect(pathCalls('closureSameName')).toEqual(ROUTER);
  });

  it('types it the same whatever the closure calls its parameter', () => {
    expect(pathCalls('closureRenamed')).toEqual(ROUTER);
  });

  it('still reads a package function\'s results', () => {
    expect(pathCalls('topLevel')).toEqual(ROUTER);
  });

  it('reads each result in its place, and named results', () => {
    expect(pathCalls('firstResult')).toEqual(ROUTE);
    expect(pathCalls('namedResults')).toEqual(ROUTER);
  });

  it('reads a literal written over several lines, a `var`, and an `if` header', () => {
    expect(pathCalls('severalLines')).toEqual(ROUTER);
    expect(pathCalls('inHeader')).toEqual(ROUTER);
  });

  it('reads the func type a parameter is declared with', () => {
    expect(pathCalls('funcParam')).toEqual(ROUTER);
  });

  it('types a later link of a chain that starts with the closure\'s call', () => {
    expect(pathCalls('laterLink')).toEqual(ROUTER);
  });

  // The local holds what the call returns and nothing reads that: no type,
  // rather than the type of the literal's parameter on the same line.
  it('leaves a local untyped when its call can\'t be read, whatever else declares the name', () => {
    expect(pathCalls('calledWhereWritten')).toEqual([]);
    expect(pathCalls('namedFuncType')).toEqual([]);
  });

  // Go's `:=` declares the names that are new and assigns the ones its block
  // already has, the function's parameters and results among them.
  it('keeps the type of a name that an unreadable `:=` only assigns', () => {
    expect(pathCalls('assignedResult')).toEqual(ROUTER);
    expect(pathCalls('assignedParam')).toEqual(ROUTER);
    expect(pathCalls('assignedLocal')).toEqual(ROUTER);
  });

  // In an inner block the same `:=` declares a new variable, a `*Router`
  // here, which the parameter `r *Route` of the function does not type.
  it('does not give a new variable the type of the one it shadows', () => {
    expect(pathCalls('declaredInInnerBlock')).toEqual([]);
  });

  it('still types a local by the literal, the `var` or the parameter that declares it', () => {
    expect(pathCalls('literalLocal')).toEqual(ROUTE);
    expect(pathCalls('varLocal')).toEqual(ROUTER);
    expect(pathCalls('paramLocal')).toEqual(ROUTER);
    expect(pathCalls('shadowedParam')).toEqual(ROUTER);
  });
});
