/** Python contextmanager targets and list elements carry their values' types (#3446). */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let root: string | undefined;
let cg: CodeGraph | undefined;

async function index(files: Record<string, string>): Promise<void> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-3446-'));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  cg = await CodeGraph.init(root, { index: true });
}

afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function methods(fn: string): string[] {
  const node = cg!.getNodesByKind('function').find(n => n.name === fn);
  expect(node, `${fn} is indexed`).toBeDefined();
  return cg!.getOutgoingEdges(node!.id).filter(e => e.kind === 'calls')
    .map(e => cg!.getNode(e.target)).filter(n => n?.kind === 'method')
    .map(n => n!.qualifiedName).sort();
}

const CLASSES = `class HelpFormatter:
    def getvalue(self):
        return ""

class Capture:
    def start(self):
        pass
`;

const PROJECT = `class First:
    def act(self):
        pass

class Second:
    def act(self):
        pass
`;

describe('Python with and loop targets (#3446)', () => {
  it.each(['with_tuple', 'loop_threads', 'direct'])('%s does not call a project namesake', async fn => {
    await index({ 'src/formatting.py': CLASSES, 'src/use.py': `import io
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
` });
    expect(methods(fn)).toEqual([]);
  });

  it('selects each yielded project class by position, and reads a single yield', async () => {
    await index({ 'models.py': PROJECT, 'managers.py': `from contextlib import contextmanager
from models import First, Second

@contextmanager
def pair():
    yield First(), Second()

@contextmanager
def single():
    yield First()
`, 'use.py': `from managers import pair, single

def left():
    with pair() as (a, b):
        a.act()

def right():
    with pair() as (a, b):
        b.act()

def one():
    with single() as a:
        a.act()
` });
    expect(methods('left')).toEqual(['First::act']);
    expect(methods('right')).toEqual(['Second::act']);
    expect(methods('one')).toEqual(['First::act']);
  });

  it('reads single stdlib yields and inline stdlib lists without guessing', async () => {
    await index({ 'models.py': CLASSES, 'use.py': `import io
import threading
import contextlib as ctx

@ctx.contextmanager
def single():
    yield io.StringIO()

def one():
    with single() as buf:
        buf.getvalue()

def literal():
    for t in [threading.Thread(), threading.Thread()]:
        t.start()

def comprehension():
    for t in [threading.Thread(target=print) for _ in range(3)]:
        t.start()
` });
    for (const fn of ['one', 'literal', 'comprehension']) expect(methods(fn), fn).toEqual([]);
  });

  it.each([
    '[First() for _ in range(3)]',
    '[First(), First()]',
    '[\n        First(),\n        First(),\n    ]',
  ])('reads project elements from an inline or local list: %s', async list => {
    await index({ 'models.py': PROJECT, 'use.py': `from models import First

def inline():
    for x in ${list}:
        x.act()

def local():
    items = ${list}
    for x in items:
        x.act()
` });
    expect(methods('inline')).toEqual(['First::act']);
    expect(methods('local')).toEqual(['First::act']);
  });

  it('leaves mixed list elements and disagreeing yields unlinked, even with one candidate', async () => {
    await index({ 'models.py': CLASSES, 'use.py': `import io
import threading
from contextlib import contextmanager
from models import HelpFormatter, Capture

@contextmanager
def mixed(flag):
    if flag:
        yield io.BytesIO(), io.BytesIO()
    else:
        yield io.BytesIO(), HelpFormatter()

@contextmanager
def wrong_size(flag):
    if flag:
        yield io.BytesIO(), HelpFormatter()
    else:
        yield io.BytesIO()

def disagree():
    with mixed(True) as (out, err):
        err.getvalue()

def arity():
    with wrong_size(True) as (out, err):
        err.getvalue()

def mixed_list():
    items = [threading.Thread(), Capture()]
    for t in items:
        t.start()
` });
    for (const fn of ['disagree', 'arity', 'mixed_list']) expect(methods(fn), fn).toEqual([]);
  });

  it('does not type a shadowed constructor, or treat an undecorated generator as a contextmanager', async () => {
    await index({ 'models.py': CLASSES, 'use.py': `from models import Capture

def generator():
    yield Capture()

def shadowed(factory):
    Capture = factory
    for t in [Capture() for _ in range(3)]:
        t.start()

def comprehension_shadow(factories):
    for t in [Capture() for Capture in factories]:
        t.start()

def plain_generator():
    with generator() as t:
        t.start()
` });
    for (const fn of ['shadowed', 'comprehension_shadow', 'plain_generator']) expect(methods(fn), fn).toEqual([]);
  });

  it('preserves a valid single-candidate guess on an untyped iterable', async () => {
    await index({ 'models.py': CLASSES, 'use.py': `def untyped(captures):
    for capture in captures:
        capture.start()
` });
    expect(methods('untyped')).toEqual(['Capture::start']);
  });

  it('refreshes an unchanged caller after a contextmanager or its helper changes', async () => {
    const helper = (type: string) => `from models import First, Second\n\ndef make():\n    return ${type}()\n`;
    const manager = (expr: string) => `from contextlib import contextmanager
from helpers import make
from models import First, Second

@contextmanager
def pair():
    yield First(), ${expr}
`;
    await index({ 'models.py': PROJECT, 'helpers.py': helper('First'), 'managers.py': manager('make()'),
      'use.py': `from managers import pair

def use():
    with pair() as (a, b):
        b.act()
` });
    expect(methods('use')).toEqual(['First::act']);
    fs.writeFileSync(path.join(root!, 'helpers.py'), helper('Second'));
    expect((await cg!.sync()).filesModified).toBe(1);
    expect(methods('use')).toEqual(['Second::act']);
    fs.writeFileSync(path.join(root!, 'managers.py'), manager('First()'));
    expect((await cg!.sync()).filesModified).toBe(1);
    expect(methods('use')).toEqual(['First::act']);
  });
});
