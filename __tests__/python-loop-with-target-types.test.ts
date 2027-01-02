/**
 * A Python loop or `with` target holds one value of what it is bound from, and
 * where that says what it makes, a method call on the target is that class's
 * (#3446). A standard-library object has no project method: click's
 * `with runner.isolation() as (_, err, _): err.getvalue()` reads an
 * `io.BytesIO`, and `for t in threads: t.start()` a `threading.Thread`, yet
 * each linked the only project method of that name (`HelpFormatter.getvalue`,
 * `_FDCapture.start`), because a tuple `as` target was no binding at all and a
 * loop target was one of unknown type.
 *
 * Read exactly, or not at all: the elements of a list, tuple or set written
 * out or built by a comprehension, in place or as the one value of a local the
 * def never rebinds or adds to; and what a generator under contextlib's
 * `contextmanager` yields, by its `-> Iterator[T]` or by every `yield` of its
 * body. A target bound from anything else is as unknown as before, and the
 * name strategies still decide it.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let root = '';
let cg: CodeGraph;

const FILES: Record<string, string> = {
  // The issue's two files, as written there.
  'src/formatting.py': `class HelpFormatter:
    def getvalue(self):
        return ""


class Capture:
    def start(self):
        pass
`,
  'src/use.py': `import io
import threading
from contextlib import contextmanager


@contextmanager
def isolation():
    yield io.BytesIO(), io.BytesIO()


def with_tuple():
    with isolation() as (out, err):
        return err.getvalue()


def loop_threads():
    threads = [threading.Thread(target=print) for _ in range(3)]
    for t in threads:
        t.start()


def direct():
    buf = io.BytesIO()
    buf.getvalue()
    t = threading.Thread(target=print)
    t.start()
`,
  'src/runner.py': `import contextlib
import io
import typing as t


class Runner:
    @contextlib.contextmanager
    def isolation(self) -> t.Iterator[tuple[io.BytesIO, io.BytesIO, io.BytesIO]]:
        yield make_streams()

    @contextlib.contextmanager
    def unannotated(self):
        out = io.BytesIO()
        err = io.BytesIO()
        yield (out, err)

    def run(self):
        with self.unannotated() as (out, err):
            return err.getvalue()
`,
  'src/more.py': `import io
import threading
from contextlib import contextmanager
from typing import Iterator

from formatting import Capture, HelpFormatter
from runner import Runner


@contextmanager
def paired():
    yield Capture(), HelpFormatter()


def with_project_tuple():
    with paired() as (cap, fmt):
        cap.start()
        return fmt.getvalue()


@contextmanager
def capturing():
    cap = Capture()
    yield cap


def with_project_single():
    with capturing() as c:
        c.start()


@contextmanager
def buffered():
    yield io.BytesIO()


def with_stdlib_single():
    with buffered() as b:
        return b.getvalue()


@contextmanager
def annotated() -> Iterator[tuple[io.BytesIO, Capture]]:
    yield make_pair()


def with_annotated():
    with annotated() as (buf, cap):
        buf.getvalue()
        cap.start()


def with_two_items():
    with buffered() as b, capturing() as c:
        b.getvalue()
        c.start()


def with_method_of_local():
    runner = Runner()
    with runner.isolation() as (_, err, _):
        return err.getvalue()


def loop_written_out():
    for t in [threading.Thread(target=print), threading.Thread(target=print)]:
        t.start()


def loop_project():
    caps = [Capture() for _ in range(3)]
    for c in caps:
        c.start()


def comprehension_over_threads():
    threads = [threading.Thread(target=print) for _ in range(3)]
    return [t.start() for t in threads]
`,
  // Nothing here says what the target holds: the name strategies decide, as before.
  'src/unknown.py': `import threading
from contextlib import contextmanager

from formatting import Capture


def with_unknown_manager(make):
    with make() as (a, b):
        return b.getvalue()


def with_class_manager():
    with Capture() as (a, b):
        return b.getvalue()


@contextmanager
def yields_a_call():
    yield make_streams()


def with_unread_yield():
    with yields_a_call() as (a, b):
        return b.getvalue()


def loop_unknown_iterable(make):
    for t in make():
        t.start()


def loop_appended(extra):
    threads = [threading.Thread(target=print) for _ in range(3)]
    threads.append(extra)
    for t in threads:
        t.start()


def loop_rebound(flag):
    threads = [threading.Thread(target=print) for _ in range(3)]
    if flag:
        threads = load()
    for t in threads:
        t.start()


def loop_pairs():
    threads = [threading.Thread(target=print) for _ in range(3)]
    for i, t in enumerate(threads):
        t.start()
`,
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-targets-'));
  for (const [rel, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

/** The methods the function or method with this qualified name calls, as `Class::method`. */
function methodCalls(file: string, qualified: string): string[] {
  const from = cg.getNodesInFile(file).filter((n) => n.qualifiedName === qualified && (n.kind === 'function' || n.kind === 'method'));
  expect(from.length, `${qualified} should be indexed once in ${file}`).toBe(1);
  return cg
    .getOutgoingEdges(from[0]!.id)
    .filter((e) => e.kind === 'calls')
    .map((e) => cg.getNode(e.target))
    .filter((n): n is NonNullable<typeof n> => !!n && n.kind === 'method')
    .map((n) => n.qualifiedName)
    .sort();
}

describe('a target holding a standard-library object links no project method (#3446)', () => {
  it("the issue's repro: a `with` tuple target, and a loop over a list of threads", () => {
    expect(methodCalls('src/use.py', 'with_tuple')).toEqual([]);
    expect(methodCalls('src/use.py', 'loop_threads')).toEqual([]);
  });

  it('the plain assignments beside them still link nothing', () => {
    expect(methodCalls('src/use.py', 'direct')).toEqual([]);
  });

  it('a single `as` target, a list written out in the loop, and a comprehension over the list', () => {
    expect(methodCalls('src/more.py', 'with_stdlib_single')).toEqual([]);
    expect(methodCalls('src/more.py', 'loop_written_out')).toEqual([]);
    expect(methodCalls('src/more.py', 'comprehension_over_threads')).toEqual([]);
  });

  it("a context manager's `-> Iterator[tuple[…]]`, on a method of a local's class", () => {
    expect(methodCalls('src/more.py', 'with_method_of_local')).toEqual(['Runner::isolation']);
  });

  it('a generator method read through `self`, yielding its own locals', () => {
    expect(methodCalls('src/runner.py', 'Runner::run')).toEqual(['Runner::unannotated']);
  });
});

describe('a target holding a project class links that class', () => {
  it('each place of a yielded tuple, and a local the generator yields', () => {
    expect(methodCalls('src/more.py', 'with_project_tuple')).toEqual(['Capture::start', 'HelpFormatter::getvalue']);
    expect(methodCalls('src/more.py', 'with_project_single')).toEqual(['Capture::start']);
  });

  it('each place of an annotated tuple, and each item of one `with`', () => {
    expect(methodCalls('src/more.py', 'with_annotated')).toEqual(['Capture::start']);
    expect(methodCalls('src/more.py', 'with_two_items')).toEqual(['Capture::start']);
  });

  it('the elements of a comprehension', () => {
    expect(methodCalls('src/more.py', 'loop_project')).toEqual(['Capture::start']);
  });
});

describe('a target nothing types is decided as before', () => {
  it('a manager that is a parameter, a class, or a generator yielding a call', () => {
    expect(methodCalls('src/unknown.py', 'with_unknown_manager')).toEqual(['HelpFormatter::getvalue']);
    expect(methodCalls('src/unknown.py', 'with_class_manager')).toEqual(['HelpFormatter::getvalue']);
    expect(methodCalls('src/unknown.py', 'with_unread_yield')).toEqual(['HelpFormatter::getvalue']);
  });

  it('an iterable that is what calling a parameter gives', () => {
    expect(methodCalls('src/unknown.py', 'loop_unknown_iterable')).toEqual(['Capture::start']);
  });

  it('but a list the def adds to, or rebinds in one branch, still holds threads, and so does what `enumerate` pairs', () => {
    expect(methodCalls('src/unknown.py', 'loop_appended')).toEqual([]);
    expect(methodCalls('src/unknown.py', 'loop_rebound')).toEqual([]);
    expect(methodCalls('src/unknown.py', 'loop_pairs')).toEqual([]);
  });
});
