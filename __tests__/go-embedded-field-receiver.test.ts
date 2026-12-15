/**
 * A Go call through an embedded field, written by the embedded type's name
 * (#3724):
 *
 *   type Embeds struct {
 *     *Writer
 *   }
 *
 *   func ThroughEmbedded(e *Embeds) { e.Writer.Flush() }   // Writer.Flush
 *
 * The receiver `e.Writer` was typed from the struct's named fields alone,
 * `Writer <type>`, which an embedding has none of, so the call got no edge
 * while `e.Flush()` and the same call through a named field linked. chi's
 * `f.basicWriter.flush()` and echo's `be.HTTPError.Error()` have this shape.
 * The embedded field's type is read as a named field's is: a type of another
 * of the project's packages is that package's, and one from outside the
 * project (`*bufio.Writer`) links nothing, even beside a project type of the
 * same name.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'go.mod': 'module example.com/w\n\ngo 1.22\n',
  'other/other.go': `package other

type Writer struct{}

func (w *Writer) Flush() {}

type Thing struct{}

func (t *Thing) Run() {}
`,
  'w.go': `package w

import (
	"bufio"

	"example.com/w/other"
)

type Writer struct{ n int }

func (w *Writer) Flush() { w.n = 0 }

func (w *Writer) Reset() { w.n = 0 }

type basicWriter struct{ n int }

func (b *basicWriter) flush() { b.n = 0 }

type Box[T any] struct{ v T }

func (b *Box[T]) Get() T { return b.v }

type Embeds struct {
	*Writer
}

type ValEmbeds struct {
	Writer // a value embed
}

type Lower struct {
	basicWriter
}

type Ext struct {
	*bufio.Writer
}

type Pkg struct {
	*other.Writer
	other.Thing
}

type Generic struct {
	*Box[int]
}

type Shadow struct {
	*Writer
}

func (s *Shadow) Flush() {}

type Outer struct {
	Embeds
	In Named
}

type Named struct {
	Out *Writer
}

func ThroughEmbedded(e *Embeds) { e.Writer.Flush() }

func OnlyEmbedded(e *Embeds) { e.Writer.Reset() }

func ThroughValue(v ValEmbeds) { v.Writer.Flush() }

func ThroughLower(l *Lower) { l.basicWriter.flush() }

func ThroughOutside(x *Ext) { x.Writer.Flush() }

func ThroughPackage(p *Pkg) {
	p.Writer.Flush()
	p.Thing.Run()
}

func ThroughGeneric(g *Generic) { g.Box.Get() }

func PastOwnMethod(s *Shadow) { s.Writer.Flush() }

func TwoLevels(o *Outer) { o.Embeds.Writer.Flush() }

func Local() {
	e := &Embeds{}
	e.Writer.Flush()
}

func Promoted(e *Embeds) { e.Flush() }

func ThroughNamed(n *Named) { n.Out.Flush() }
`,
};

describe.each(['default', 'wasm'])('Go calls through an embedded field named by its type (%s)', (backend) => {
  let root = '';
  let cg: CodeGraph | undefined;
  let kernel: string | undefined;

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-go-embedded-field-'));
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

  /** `<source line> -> <target file>::<target qualified name>` for each call edge of function `name` in w.go. */
  function calls(name: string): string[] {
    const lines = FILES['w.go']!.split('\n');
    const fn = cg!.getNodesInFile('w.go').find((n) => n.kind === 'function' && n.name === name);
    expect(fn, name).toBeDefined();
    return cg!
      .getOutgoingEdges(fn!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => `${lines[e.line! - 1]!.trim()} -> ${cg!.getNode(e.target)!.filePath}::${cg!.getNode(e.target)!.qualifiedName}`)
      .sort();
  }

  it('links a call through a pointer embed, as the promoted call links', () => {
    expect(calls('ThroughEmbedded')).toEqual(['func ThroughEmbedded(e *Embeds) { e.Writer.Flush() } -> w.go::Writer::Flush']);
    expect(calls('OnlyEmbedded')).toEqual(['func OnlyEmbedded(e *Embeds) { e.Writer.Reset() } -> w.go::Writer::Reset']);
    expect(calls('Local')).toEqual(['e.Writer.Flush() -> w.go::Writer::Flush']);
  });

  it('links a call through a value embed and an unexported one', () => {
    expect(calls('ThroughValue')).toEqual(['func ThroughValue(v ValEmbeds) { v.Writer.Flush() } -> w.go::Writer::Flush']);
    expect(calls('ThroughLower')).toEqual(['func ThroughLower(l *Lower) { l.basicWriter.flush() } -> w.go::basicWriter::flush']);
  });

  it('links the embedded type of the package the embedding names, and of a generic type', () => {
    expect(calls('ThroughPackage')).toEqual([
      'p.Thing.Run() -> other/other.go::Thing::Run',
      'p.Writer.Flush() -> other/other.go::Writer::Flush',
    ]);
    expect(calls('ThroughGeneric')).toEqual(['func ThroughGeneric(g *Generic) { g.Box.Get() } -> w.go::Box::Get']);
  });

  it("takes the embedded type's method, not the embedding struct's own of the name", () => {
    expect(calls('PastOwnMethod')).toEqual(['func PastOwnMethod(s *Shadow) { s.Writer.Flush() } -> w.go::Writer::Flush']);
  });

  it('links nothing through an embedded type from outside the project, beside a project namesake', () => {
    expect(calls('ThroughOutside')).toEqual([]);
  });

  it('keeps the calls that already linked', () => {
    expect(calls('TwoLevels')).toEqual(['func TwoLevels(o *Outer) { o.Embeds.Writer.Flush() } -> w.go::Writer::Flush']);
    expect(calls('Promoted')).toEqual(['func Promoted(e *Embeds) { e.Flush() } -> w.go::Writer::Flush']);
    expect(calls('ThroughNamed')).toEqual(['func ThroughNamed(n *Named) { n.Out.Flush() } -> w.go::Writer::Flush']);
  });
});
