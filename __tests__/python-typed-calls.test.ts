/**
 * A Python method call goes to the method of its receiver's type, read from
 * what the project declares: annotations, constructor calls, what functions
 * return, attributes set on `self`, `super()`, `with`, loops, `isinstance`,
 * overloads, decorators and pytest fixtures. One on a value of the
 * language's or a library's is to none of the project's methods, however few
 * are named like it, and a sync reads a call again when a file its type came
 * from changes (see src/resolution/python-receiver-types.ts).
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let roots: string[] = [];
let graphs: CodeGraph[] = [];

afterEach(() => {
  for (const graph of graphs) graph.close();
  graphs = [];
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  roots = [];
});

function write(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

async function index(files: Record<string, string>): Promise<{ graph: CodeGraph; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-typed-'));
  roots.push(root);
  write(root, files);
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return { graph, root };
}

/** Every call in `file` of something named `method`, by line: `3 Owner::method`. */
function calls(graph: CodeGraph, file: string, method: string): string[] {
  return graph.getNodesInFile(file).flatMap((n) => graph.getOutgoingEdges(n.id))
    .filter((e) => e.kind === 'calls')
    .map((e) => ({ line: e.line!, to: graph.getNode(e.target)! }))
    .filter(({ to }) => to.name === method)
    .sort((a, b) => a.line - b.line || a.to.startLine - b.to.startLine)
    .map(({ line, to }) => `${line} ${to.qualifiedName}`);
}

/** The same, of calls to any method, with how sure each is. */
function sure(graph: CodeGraph, file: string): string[] {
  return graph.getNodesInFile(file).flatMap((n) => graph.getOutgoingEdges(n.id))
    .filter((e) => e.kind === 'calls')
    .map((e) => ({ line: e.line!, to: graph.getNode(e.target)!, confidence: e.metadata?.confidence }))
    .filter(({ to }) => to.kind === 'method')
    .sort((a, b) => a.line - b.line || a.to.startLine - b.to.startLine)
    .map(({ line, to, confidence }) => `${line} ${to.qualifiedName} ${confidence}`);
}

/** Two classes that both have `send`, and what makes them. */
const MAIL = `
from __future__ import annotations
import typing as t
from contextlib import contextmanager

T = t.TypeVar("T")

class Mail:
    sent: list[Receipt]

    def send(self) -> Receipt:
        return Receipt()

    def copy(self):
        return self

    @property
    def draft(self) -> Mail:
        return self

    def __enter__(self: T) -> T:
        return self

    def __exit__(self, *args): ...

    @classmethod
    def blank(cls) -> t.Self:
        return cls()

class Letter(Mail):
    pass

class Parcel:
    def send(self):
        return None

class Receipt:
    def send(self):
        return None

class Box(t.Generic[T]):
    def take(self) -> T: ...

def compose(kind: str) -> Mail:
    return Mail()

def guess():
    return Parcel()

async def fetch() -> Parcel: ...

def every() -> t.Iterator[Mail]:
    yield Mail()

@contextmanager
def opened():
    yield Parcel()

Any = t.Union[Mail, Parcel]
`;

const USE = (body: string): Record<string, string> => ({
  'mail.py': MAIL,
  'use.py': `import mail\nfrom mail import Any, Box, Letter, Mail, Parcel, compose, every, fetch, guess, opened\n${body}`,
});

describe('a Python call by the type of its receiver', () => {
  const cases: [string, string, string[]][] = [
    ['an annotated parameter', 'def f(m: Mail, p: "Parcel | None"):\n    m.send()\n    p.send()\n', ['4 Mail::send', '5 Parcel::send']],
    ['a module\'s class in an annotation', 'def f(m: mail.Parcel):\n    m.send()\n', ['4 Parcel::send']],
    ['an alias of several', 'def f(m: Any):\n    m.send()\n', ['4 Mail::send', '4 Parcel::send']],
    ['a constructed local', 'def f():\n    x = Parcel()\n    x.send()\n', ['5 Parcel::send']],
    ['a local given another value later', 'def f():\n    x = Parcel()\n    x.send()\n    x = Mail()\n    x.send()\n', ['5 Parcel::send', '7 Mail::send']],
    ['either arm of an if', 'def f(a):\n    if a:\n        x = Parcel()\n    else:\n        x = Mail()\n        x.send()\n    x.send()\n', ['8 Mail::send', '9 Mail::send', '9 Parcel::send']],
    ['what an annotated function returns', 'def f():\n    compose("a").send()\n    x = compose("a").send()\n    x.send()\n', ['4 Mail::send', '5 Mail::send', '6 Receipt::send']],
    ['what an unannotated function returns', 'def f():\n    x = guess()\n    x.send()\n', ['5 Parcel::send']],
    ['what a coroutine gives', 'async def f():\n    x = await fetch()\n    x.send()\n', ['5 Parcel::send']],
    ['a generator\'s values', 'def f():\n    for x in every():\n        x.send()\n    [y.send() for y in every()]\n', ['5 Mail::send', '6 Mail::send']],
    ['a list\'s values', 'def f(all: list[Parcel], by: dict[str, Mail]):\n    all[0].send()\n    for k, v in by.items():\n        v.send()\n    for i, p in enumerate(all):\n        p.send()\n', ['4 Parcel::send', '6 Mail::send', '8 Parcel::send']],
    ['what `with` enters', 'def f():\n    with Letter() as x:\n        x.send()\n    with opened() as y:\n        y.send()\n', ['5 Mail::send', '7 Parcel::send']],
    ['a fluent method, a property and a class method', 'def f():\n    y = Mail().copy()\n    y.send()\n    x = Letter.blank()\n    x.draft.send()\n', ['5 Mail::send', '7 Mail::send']],
    ['a generic class\'s parameter', 'def f(b: Box[Parcel]):\n    b.take().send()\n', ['4 Parcel::send']],
    ['what isinstance says', 'def f(m):\n    if isinstance(m, Parcel):\n        m.send()\n        return\n    if not isinstance(m, Mail):\n        return\n    m.send()\n', ['5 Parcel::send', '9 Mail::send']],
    ['an attribute set from an annotated parameter', 'class A:\n    def __init__(self, m: Parcel):\n        self.m = m\n        self.n = compose("a")\n    def go(self):\n        self.m.send()\n        self.n.send()\n', ['8 Parcel::send', '9 Mail::send']],
  ];
  for (const [what, body, expected] of cases) {
    it(what, async () => {
      const { graph } = await index(USE(body));
      expect(calls(graph, 'use.py', 'send')).toEqual(expected);
    });
  }

  it('super(), through what the class derives from', async () => {
    const { graph } = await index({
      'base.py': 'class Base:\n    def __init__(self): ...\n    def run(self): ...\n\nclass Other:\n    def __init__(self): ...\n    def run(self): ...\n',
      'use.py': 'from base import Base\n\nclass Mid(Base):\n    pass\n\nclass Use(Mid):\n    def __init__(self):\n        super().__init__()\n    def run(self):\n        super().run()\n        super(Use, self).run()\n',
    });
    expect(calls(graph, 'use.py', '__init__')).toEqual(['8 Base::__init__']);
    expect(calls(graph, 'use.py', 'run')).toEqual(['10 Base::run', '11 Base::run']);
  });

  it('what overrides a class comes before it, however the bases are listed', async () => {
    const { graph } = await index({
      'use.py': 'class Base:\n    def run(self): ...\n\nclass Left(Base):\n    pass\n\nclass Right(Base):\n    def run(self): ...\n\nclass Both(Left, Right):\n    pass\n\ndef f(b: Both):\n    b.run()\n',
    });
    expect(calls(graph, 'use.py', 'run')).toEqual(['14 Right::run']);
  });

  it('the overload a call takes', async () => {
    const { graph } = await index(USE(
      'from typing import overload\n@overload\ndef pick(x: str) -> Mail: ...\n@overload\ndef pick(x: int) -> Parcel: ...\ndef pick(x): ...\n\ndef f():\n    pick("a").send()\n    pick(1).send()\n',
    ));
    expect(calls(graph, 'use.py', 'send')).toEqual(['11 Mail::send', '12 Parcel::send']);
  });

  it('what a decorator makes of a function', async () => {
    const { graph } = await index({
      'cli.py': 'from typing import Callable\n\nclass Group:\n    def add(self): ...\n\nclass Sum:\n    def add(self): ...\n\ndef group(name: str = "") -> Callable[[Callable], Group]: ...\n',
      'use.py': 'import cli\n\n@cli.group()\ndef main():\n    pass\n\nmain.add()\n',
    });
    expect(calls(graph, 'use.py', 'add')).toEqual(['7 Group::add']);
  });

  it('a pytest fixture, of the file or of a conftest.py above it', async () => {
    const { graph } = await index({
      'mail.py': MAIL,
      'tests/conftest.py': 'import pytest\nfrom mail import Mail, Parcel\n\n@pytest.fixture\ndef parcel():\n    yield Parcel()\n',
      'tests/unit/test_use.py': 'import pytest\nfrom mail import Mail\n\n@pytest.fixture\ndef letter() -> Mail:\n    return Mail()\n\ndef test_a(parcel, letter):\n    parcel.send()\n    letter.send()\n\ndef helper(parcel):\n    return 1\n',
    });
    expect(calls(graph, 'tests/unit/test_use.py', 'send')).toEqual(['9 Parcel::send', '10 Mail::send']);
  });
});

describe('a Python call on what the project doesn\'t declare', () => {
  /** One class whose methods are named as the language's own are. */
  const TEXT = 'class Text:\n    def decode(self): ...\n    def json(self): ...\n    def get(self, key): ...\n    def strip(self): ...\n    def load(self): ...\n';

  it('is to none of the project\'s methods', async () => {
    const { graph } = await index({
      'text.py': TEXT,
      'use.py': 'import requests\nimport yaml\nimport os\nfrom requests import Session\n\ndef f(raw: bytes, s: Session, d: dict[str, str]):\n' +
        '    b"a".decode()\n    raw.decode()\n    f"{raw}".strip()\n    requests.get("u").json()\n    r = s.get("u")\n    r.json()\n    yaml.load(raw)\n    d.get("a")\n    os.environ.get("A")\n    open("f").read().strip()\n',
    });
    for (const name of ['decode', 'json', 'get', 'strip', 'load']) expect(calls(graph, 'use.py', name), name).toEqual([]);
  });

  it('is to the project\'s where a method named as the language\'s own is called on a class of its', async () => {
    const { graph } = await index({
      'text.py': TEXT,
      'use.py': 'from text import Text\n\ndef f(t: Text):\n    t.get("a")\n    t.decode()\n\nclass More(Text):\n    def go(self):\n        self.get("a")\n',
    });
    expect(calls(graph, 'use.py', 'get')).toEqual(['4 Text::get', '9 Text::get']);
    expect(calls(graph, 'use.py', 'decode')).toEqual(['5 Text::decode']);
  });

  it('is to none where a library\'s class is what the method comes from', async () => {
    const { graph } = await index({
      'store.py': 'class Store:\n    def update(self, other): ...\n',
      'use.py': 'from collections.abc import MutableMapping\n\nclass Headers(MutableMapping):\n    def __init__(self, data):\n        self.update(data)\n',
    });
    expect(calls(graph, 'use.py', 'update')).toEqual([]);
  });

  it('a function of the language\'s name is the project\'s where it is imported', async () => {
    const { graph } = await index({
      'out.py': 'def print(*args): ...\n',
      'use.py': 'from out import print\n\ndef f():\n    print("a")\n',
      'plain.py': 'def f():\n    print("a")\n',
    });
    expect(calls(graph, 'use.py', 'print')).toEqual(['4 print']);
    expect(calls(graph, 'plain.py', 'print')).toEqual([]);
  });

  it('a name a function imports itself is not the function of that name', async () => {
    const { graph } = await index({ 'use.py': 'def pformat(x):\n    from pprint import pformat\n    return pformat(x)\n' });
    expect(calls(graph, 'use.py', 'pformat')).toEqual([]);
  });

  it('a parameter that is called is not the function named like it', async () => {
    const { graph } = await index({
      'use.py': 'def receive(): ...\n\ndef f(receive):\n    receive()\n\ndef g():\n    def receive(): ...\n    receive()\n',
    });
    expect(calls(graph, 'use.py', 'receive')).toEqual(['8 g::receive']);
  });
});

describe('awkward Python source', () => {
  it('is read past without losing the calls after it', async () => {
    const lines = [
      'from mail import Mail, make',
      's = """a "quoted" \'text\' # no comment',
      'def fake(): ...',
      '"""; make().send()',
      'r = rb"\\\\"; f = f"{make()!r:>{4}} {{}} {\'x\' if 1 else \'y\'}"',
      'k = rf"\\{{[^{s}]\\{{1}}" + f"\\N{DASH}{s}" + rf"\\{s}"',
      'def g(a, /, b: "Mail", *, c=lambda x, *y: {x: y}, **kw) -> "Mail": return b',
      'if (n := 10) > 5: make().send()',
      'x = [i for i in range(3) if i',
      '     ] ; g(1, make(), c=2).send()',
      'total = 1 + \\',
      '    2',
      'match = make()',
      'match.send()',
      'match s:',
      '    case {"k": Mail() as m} if m:',
      '        make().send()',
      '    case _: pass',
      'try: pass',
      'except* ValueError: make().send()',
      'def p[T: Mail](v: T) -> T: return v',
      'async def h(): await (await k()).send(); make().send()',
    ];
    const { graph } = await index({ 'mail.py': 'class Mail:\n    def send(self): ...\n\nclass Parcel:\n    def send(self): ...\n\ndef make() -> Mail: ...\n', 'use.py': lines.join('\n') + '\n' });
    expect(calls(graph, 'use.py', 'send')).toEqual(['4', '8', '10', '14', '17', '20', '22'].map((line) => `${line} Mail::send`));
  });

  it('that breaks off in the middle costs nothing but itself', async () => {
    for (const broken of ['s = """', 'def f(', 'class X', 'x = [1, {', 'f"{', '@', 'if x', 'def f():\n\t a\n  b\n c', 'lambda', '\\']) {
      const { graph } = await index({ 'mail.py': 'class Mail:\n    def send(self): ...\n\nclass Parcel:\n    def send(self): ...\n', 'broken.py': broken, 'use.py': 'from mail import Mail\nMail().send()\n' });
      expect(calls(graph, 'use.py', 'send'), broken).toEqual(['2 Mail::send']);
    }
  });
});

describe('a name in a class', () => {
  it('that a property has is called through the property', async () => {
    const { graph } = await index({
      'graph.py': [
        'from functools import cached_property', '',
        'class View:', '    def __call__(self, data=False): ...', '',
        'class Graph:',
        '    @cached_property', '    def nodes(self):', '        return View()', '',
        '    @property', '    def edges(self):', '        return View()', '',
        '    @edges.setter', '    def edges(self, value): ...', '',
        '    def size(self):', '        return self.nodes()', '',
        'class Forest(Graph): ...', '',
        'class Tree:', '    def nodes(self): ...', '    def edges(self): ...', '',
      ].join('\n'),
      'use.py': 'from graph import Forest, Graph\n\ndef use(g: Graph):\n    g.nodes(data=True)\n    g.edges()\n    Forest().nodes()\n    Graph.nodes()\n',
    });
    expect(calls(graph, 'use.py', 'nodes')).toEqual(['4 Graph::nodes', '6 Graph::nodes']);
    expect(calls(graph, 'use.py', 'edges')).toEqual(['5 Graph::edges']);
    expect(graph.getNodesInFile('use.py').flatMap((n) => graph.getOutgoingEdges(n.id)).find((e) => graph.getNode(e.target)!.name === 'edges')!.line).toBe(5);
    expect(calls(graph, 'graph.py', 'nodes')).toEqual(['19 Graph::nodes']);
  });

  it('that a decorator shares with what it decorates is the decorator', async () => {
    const { graph } = await index({
      'hooks.py': 'def after_load(many=False):\n    return lambda fn: fn\n',
      'use.py': 'from hooks import after_load\n\nclass Schema:\n    @after_load(many=True)\n    def after_load(self, data): ...\n',
    });
    expect(calls(graph, 'use.py', 'after_load')).toEqual(['4 after_load']);
  });
});

describe('a value of several types', () => {
  const SHAPES = ['Round', 'Square', 'Flat', 'Tall', 'Wide'].map((name) => `class ${name}:\n    kind = "${name}"\n    def roll(self): ...\n`).join('\n');
  const use = (body: string, type = 'Round | Square') => index({ 'shapes.py': SHAPES, 'use.py': `from shapes import Round, Square, Flat, Tall, Wide\nfrom away import Away\ndef run(shape: ${type}, kind=None):\n${body}\n` });
  /** Of which classes `roll` is called, and how surely. */
  const rolls = async (body: string, type?: string) => sure((await use(body, type)).graph, 'use.py').map((c) => c.replace(/^\d+ /, '').replace('::roll', ''));

  it('reaches each of up to four, and of more the first, which it can be too', async () => {
    expect(await rolls('    shape.roll()', 'Round | Square | Flat | Tall')).toEqual(['Round 0.9', 'Square 0.9', 'Flat 0.9', 'Tall 0.9']);
    expect(await rolls('    shape.roll()', 'Round | Square | Flat | Tall | Wide')).toEqual(['Round 0.9']);
  });

  it('reaches the one that is known, if another is a library\'s', async () => {
    expect(await rolls('    shape.roll()', 'Round | Away | None')).toEqual(['Round 0.9']);
  });

  it('is a guess where a test that isn\'t read says which it is', async () => {
    for (const body of [
      '    if shape.kind == "Round":\n        shape.roll()',
      '    if shape.kind == "Flat":\n        pass\n    else:\n        shape.roll()',
      '    if shape.kind == "Flat":\n        pass\n    elif kind:\n        shape.roll()',
      '    if shape.kind != "Round":\n        return\n    shape.roll()',
      '    while shape.kind == kind:\n        shape.roll()',
      '    match shape.kind:\n        case "Round":\n            shape.roll()',
      '    match shape:\n        case Round():\n            shape.roll()',
      '    return shape.kind == "Round" and shape.roll()',
      '    return shape.roll() if shape.kind == "Round" else None',
      '    if hasattr(shape, "round"):\n        shape.roll()',
      '    if type(shape) is Round:\n        shape.roll()',
    ]) expect(await rolls(body), body).toEqual(['Round 0.7', 'Square 0.7']);
  }, 30_000);

  it('is sure where no test is of its type', async () => {
    for (const body of [
      '    if shape:\n        shape.roll()',
      '    if shape is not None and kind:\n        shape.roll()',
      '    if shape is None:\n        return\n    shape.roll()',
      '    if not shape:\n        return\n    shape.roll()',
      '    return shape and shape.roll()',
      '    if kind == "Round":\n        shape.roll()',
      '    if shape.kind == "Round":\n        pass\n    shape.roll()',
    ]) expect(await rolls(body), body).toEqual(['Round 0.9', 'Square 0.9']);
  }, 30_000);

  it('is the one that `isinstance` says', async () => {
    expect(await rolls('    if isinstance(shape, Square):\n        shape.roll()')).toEqual(['Square 0.9']);
  });
});

describe('a receiver whose type isn\'t known', () => {
  const JOBS = 'class Job:\n    def run_soon(self): ...\n\nclass Other:\n    def stop(self): ...\n';
  /** Of a file that declares nothing named `run_soon`: what `use.py` calls of methods, and how surely. */
  const use = async (body: string, files: Record<string, string> = {}) => sure((await index({ 'jobs.py': JOBS, 'use.py': body, ...files })).graph, 'use.py');

  it('keeps the link its name gives, no surer than that is', async () => {
    for (const [what, body, line, sureness] of [
      ['a library\'s class above', 'from away import Base\nclass Mine(Base):\n    def go(self):\n        self.run_soon()\n', 4, 0.7],
      ['an attribute that is only annotated', 'from typing import Any\nclass Mine:\n    job: Any\n    def go(self):\n        self.job.run_soon()\n', 5, 0.65],
      ['a test\'s parameter without a fixture', 'def test_it(job):\n    job.run_soon()\n', 2, 0.8],
      ['a library\'s or one not known', 'import away\ndef go(c):\n    job = away.Job() if c else c.find()\n    job.run_soon()\n', 4, 0.8],
    ] as const) {
      expect(await use(body), what).toEqual([`${line} Job::run_soon ${sureness}`]);
    }
  }, 30_000);

  it('takes nothing from what the value is sure to be, if it may be one that is all read too', async () => {
    expect(await use('from away import Base\nfrom jobs import Job\nclass Mine(Base):\n    def leave(self): ...\ndef go(job: Mine | Job):\n    job.run_soon()\n')).toEqual(['6 Job::run_soon 0.9']);
  });

  it('may hold what a subclass defines, where it is declared to hold a function', async () => {
    expect(await use('from typing import Callable\nclass Mine:\n    run_soon: Callable[[], None]\ndef go(job: Mine):\n    job.run_soon()\n')).toEqual(['5 Job::run_soon 0.8']);
  });

  it('is no link where it is a library\'s, or a class that is all read', async () => {
    expect(await use('from jobs import Other\ndef go(o: Other):\n    o.stop()\n')).toEqual(['3 Other::stop 0.9']);
    expect(await use('import away\ndef go():\n    job = away.Job()\n    job.run_soon()\n')).toEqual([]);
    expect(await use('import away\nimport yonder\ndef go(c):\n    job = away.Job() if c else yonder.Job()\n    job.run_soon()\n')).toEqual([]);
    expect(await use('from away import One, Two\ndef go(job: One | Two):\n    job.run_soon()\n')).toEqual([]);
    // (`Mine` may have it from a library's class above it.)
    expect(await use('import away\nclass Mine(away.Base):\n    def leave(self): ...\ndef go(c):\n    job = Mine() if c else away.Job()\n    job.run_soon()\n')).toEqual(['6 Job::run_soon 0.7']);
  });

  it('is what a library makes of a class or a value of the project\'s, as far as its name tells', async () => {
    const jobs = 'import away\nfrom away import Session\nfrom jobs import Job\n';
    for (const [body, line] of [
      ['def go(s: Session):\n    job = s.get(Job, 1)\n    job.run_soon()\n', 6],
      ['def go(s: Session):\n    job = s.scalar(away.select(Job).where(Job.id == 1))\n    job.run_soon()\n', 6],
      ['def go(s: Session):\n    wanted = away.select(Job)\n    job = s.scalar(wanted)\n    job.run_soon()\n', 7],
      ['def go():\n    job = away.Box[Job]().take()\n    job.run_soon()\n', 6],
      ['def go():\n    job = away.get_model("Job").first()\n    job.run_soon()\n', 6],
    ] as const) expect(await use(jobs + body), body).toEqual([`${line} Job::run_soon 0.8`]);
    expect(await use(`${jobs}def go(text):\n    job = away.loads(text)\n    job.run_soon()\n`)).toEqual([]);
  }, 30_000);

  it('is what a holder of the language\'s own is written with', async () => {
    expect(await use(
      'from contextvars import ContextVar\nfrom queue import Queue\nfrom asyncio import Task\nfrom jobs import Job\n' +
      'now: ContextVar[Job] = ContextVar("now")\n' +
      'def go(jobs: Queue[Job], names: Queue[str]):\n    now.get().run_soon()\n    jobs.get().run_soon()\n    jobs.get_nowait().run_soon()\n    names.get().run_soon()\n    jobs.run_soon()\n' +
      'def done(task: Task[Job], job: Job):\n    task.result().run_soon()\n    now.set(job).run_soon()\n',
    )).toEqual(['7 Job::run_soon 0.9', '8 Job::run_soon 0.9', '9 Job::run_soon 0.9', '13 Job::run_soon 0.9']);
  });

  it('is what was pickled, where that is read back at once, and may be it elsewhere', async () => {
    const head = 'import json\nimport pickle\nfrom jobs import Job\n';
    expect(await use(`${head}def go(job: Job):\n    again = pickle.loads(pickle.dumps(job))\n    again.run_soon()\n`)).toEqual(['6 Job::run_soon 0.9']);
    expect(await use(`${head}def go(data):\n    job = pickle.loads(data)\n    job.run_soon()\n`)).toEqual(['6 Job::run_soon 0.8']);
    expect(await use(`${head}def go(job: Job):\n    again = json.loads(json.dumps(vars(job)))\n    again.run_soon()\n`)).toEqual([]);
  });

  it('is what a fixture of a plugin gives', async () => {
    const plugin = { 'conftest.py': 'pytest_plugins = ["plugins.jobs"]\n', 'plugins/__init__.py': '', 'plugins/jobs.py': 'import pytest\nfrom jobs import Job\n\n@pytest.fixture\ndef job() -> Job:\n    return Job()\n',
      'elsewhere/test_more.py': 'import pytest\n\nclass Task:\n    def run_soon(self): ...\n\n@pytest.fixture\ndef job() -> Task:\n    return Task()\n' };
    expect(await use('def test_it(job):\n    job.run_soon()\n', plugin)).toEqual(['2 Job::run_soon 0.9']);
  });

  it('is the class it is called on, where a method gives a copy of it', async () => {
    expect(await use('import copy\nclass Base:\n    def twin(self):\n        return copy.copy(self)\nclass Mine(Base):\n    def leave(self): ...\ndef go(m: Mine):\n    m.twin().leave()\n'))
      .toEqual(['8 Base::twin 0.9', '8 Mine::leave 0.9']);
  });

  it('is each function of the name, where a test says which is defined', async () => {
    const { graph } = await index({ 'use.py': 'def go(soon):\n    if soon:\n        def wait(): ...\n    else:\n        def wait(): ...\n    wait()\n' });
    expect(graph.getNodesInFile('use.py').flatMap((n) => graph.getOutgoingEdges(n.id)).filter((e) => e.kind === 'calls').map((e) => graph.getNode(e.target)!.startLine).sort()).toEqual([3, 5]);
  });
});

describe('a sync', () => {
  it('knows of a call along a chain the files the whole chain was read from', async () => {
    const { graph } = await index({
      'a.py': 'from b import B\nclass A:\n    def b(self): return B()\n',
      'b.py': 'class B:\n    def c(self): return self\n',
      'use.py': 'from a import A\na = A()\na.b().c()\na.b().c().c()\n',
    });
    const edges = graph.getNodesInFile('use.py').flatMap((n) => graph.getOutgoingEdges(n.id)).filter((e) => e.kind === 'calls' && graph.getNode(e.target)?.name === 'c');
    expect(edges.length).toBeGreaterThanOrEqual(2);
    for (const edge of edges) expect(edge.metadata?.typeFrom).toEqual(['a.py', 'b.py']);
  });

  it('reads a call again when a file its type came from changes', async () => {
    const files = {
      'mail.py': 'class Mail:\n    def send(self): ...\n\nclass Parcel:\n    def send(self): ...\n',
      'make.py': 'from mail import Mail, Parcel\n\ndef make() -> Mail: ...\n',
      'use.py': 'import make\n\ndef f():\n    make.make().send()\n',
    };
    const { graph, root } = await index(files);
    expect(calls(graph, 'use.py', 'send')).toEqual(['4 Mail::send']);
    write(root, { 'make.py': files['make.py'].replace('-> Mail', '-> Parcel') });
    await graph.sync();
    expect(calls(graph, 'use.py', 'send')).toEqual(['4 Parcel::send']);
  });
});
