/**
 * A class a Python function declares in its own body (pytest's `class
 * MySchema(Schema)` inside a test) is what a name of it means in that function
 * and in the functions nested in it (#3723): it hides a class of the name the
 * module imports, and a sibling function's class of the same name is not in
 * scope. That holds for the instantiation, for a call on a local built from it
 * (`s = MySchema(); s.dump()`, annotated too), for a call on a new instance
 * (`MySchema().dump()`), and for the class used as a value. A name the function
 * binds any other way as well (a parameter, an assignment, two `class`
 * statements) is left to the strategies that read it today.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as inspector from 'node:inspector';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let tempDir: string | undefined;
let cg: CodeGraph | null = null;

async function index(files: Record<string, string>): Promise<void> {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-pydeflocal-'));
  for (const [rel, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tempDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(tempDir, rel), source);
  }
  cg = await CodeGraph.init(tempDir, { index: true });
}

afterEach(() => {
  cg?.close();
  cg = null;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

/** Every calls / instantiates / references edge written in `file`, as `line kind -> qualifiedName@file`. */
function edgesIn(file: string): string[] {
  const out: string[] = [];
  for (const n of cg!.getNodesInFile(file)) {
    for (const e of cg!.getOutgoingEdges(n.id)) {
      if (e.kind !== 'calls' && e.kind !== 'instantiates' && e.kind !== 'references') continue;
      const t = cg!.getNode(e.target);
      if (t) out.push(`${e.line} ${e.kind} -> ${t.qualifiedName}@${t.filePath}`);
    }
  }
  return out.sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b));
}

const MODELS = [
  'class UserSchema:',
  '    def dump(self):',
  '        return "module"',
  '',
].join('\n');

describe('a class a function declares itself is the one its name means there (#3723)', () => {
  it("the issue's repro: an imported namesake, sibling tests' namesakes, a call on a new instance", async () => {
    await index({
      'models.py': MODELS,
      'test_shadow.py': [
        'from models import UserSchema', // 1
        '',
        '',
        'def test_local_class():', // 4
        '    class UserSchema:',
        '        def dump(self):',
        '            return "local"',
        '',
        '    return UserSchema().dump()', // 9
        '',
      ].join('\n'),
      'test_siblings.py': [
        'def test_one():', // 1
        '    class MySchema:',
        '        def dump(self):',
        '            return 1',
        '',
        '    s = MySchema()', // 6
        '    return s.dump()', // 7
        '',
        '',
        'def test_two():', // 10
        '    class MySchema:',
        '        def dump(self):',
        '            return 2',
        '',
        '    s = MySchema()', // 15
        '    return s.dump()', // 16
        '',
        '',
        'def test_three():', // 19
        '    class MySchema:',
        '        def dump(self):',
        '            return 3',
        '',
        '    return MySchema().dump()', // 24
        '',
      ].join('\n'),
    });
    expect(edgesIn('test_shadow.py')).toEqual([
      '9 calls -> test_local_class::UserSchema::dump@test_shadow.py',
      '9 instantiates -> test_local_class::UserSchema@test_shadow.py',
    ]);
    expect(edgesIn('test_siblings.py')).toEqual([
      '6 instantiates -> test_one::MySchema@test_siblings.py',
      '7 calls -> test_one::MySchema::dump@test_siblings.py',
      '15 instantiates -> test_two::MySchema@test_siblings.py',
      '16 calls -> test_two::MySchema::dump@test_siblings.py',
      '24 calls -> test_three::MySchema::dump@test_siblings.py',
      '24 instantiates -> test_three::MySchema@test_siblings.py',
    ]);
  });

  it('a nested function, a class written after its use, an annotated local, a method, a value', async () => {
    await index({
      'models.py': MODELS,
      'shapes.py': [
        'from models import UserSchema', // 1
        '',
        '',
        'def closure():', // 4
        '    class UserSchema:',
        '        def dump(self):',
        '            return "local"',
        '',
        '    def inner():',
        '        return UserSchema().dump()', // 10
        '',
        '    return inner', // 12
        '',
        '',
        'def defined_after():', // 15
        '    s = UserSchema()', // 16
        '    s.dump()', // 17
        '',
        '    class UserSchema:', // 19
        '        def dump(self):',
        '            return "late"',
        '',
        '',
        'def annotated():', // 24
        '    class UserSchema:',
        '        def dump(self):',
        '            return "annotated"',
        '',
        '    s: UserSchema = UserSchema()', // 29
        '    return s.dump()', // 30
        '',
        '',
        'class Holder:', // 33
        '    def method(self):',
        '        class UserSchema:',
        '            def dump(self):',
        '                return "in method"',
        '',
        '        u = UserSchema()', // 39
        '        return u.dump()', // 40
        '',
        '',
        'def as_value(x):', // 43
        '    class UserSchema:',
        '        def dump(self):',
        '            return "v"',
        '',
        '    return isinstance(x, UserSchema)', // 48
        '',
        '',
        'def module_one():', // 51
        '    return UserSchema().dump()', // 52
        '',
      ].join('\n'),
    });
    expect(edgesIn('shapes.py')).toEqual([
      '10 calls -> closure::UserSchema::dump@shapes.py',
      '10 instantiates -> closure::UserSchema@shapes.py',
      '12 references -> closure::inner@shapes.py',
      '16 instantiates -> defined_after::UserSchema@shapes.py',
      '17 calls -> defined_after::UserSchema::dump@shapes.py',
      '29 instantiates -> annotated::UserSchema@shapes.py',
      '30 calls -> annotated::UserSchema::dump@shapes.py',
      '39 instantiates -> Holder::method::UserSchema@shapes.py',
      '40 calls -> Holder::method::UserSchema::dump@shapes.py',
      '48 references -> as_value::UserSchema@shapes.py',
      '52 calls -> UserSchema::dump@models.py',
      '52 instantiates -> UserSchema@models.py',
    ]);
  });

  // Known limit, unchanged from main: a call on a local of the module's
  // imported class, in a function beside one that declares a class of the
  // same name, still links that other function's class's method (main does
  // the same). This fix only changes the instantiation inside `one`; it adds
  // no wrong edge here and removes none.
  it("a sibling function's class of the name: the module import's calls are as main links them", async () => {
    await index({
      'models.py': MODELS,
      'a.py': [
        'from models import UserSchema', // 1
        '',
        '',
        'def one():', // 4
        '    class UserSchema:',
        '        def dump(self):',
        '            return 1',
        '    return UserSchema()', // 8
        '',
        '',
        'def two():', // 11
        '    s = UserSchema()', // 12
        '    return s.dump()', // 13
        '',
      ].join('\n'),
    });
    expect(edgesIn('a.py')).toEqual([
      '8 instantiates -> one::UserSchema@a.py',
      '12 instantiates -> UserSchema@models.py',
      '13 calls -> one::UserSchema::dump@a.py', // as on main
    ]);
  });

  it("a nested def's annotated parameter and a local subclass: left as main links them", async () => {
    await index({
      'models.py': MODELS,
      'a.py': [
        'from models import UserSchema', // 1
        '',
        '',
        'def one():', // 4
        '    class UserSchema:',
        '        def dump(self):',
        '            return 1',
        '',
        '    def inner(s: UserSchema):',
        '        return s.dump()', // 10
        '',
        '    return inner',
        '',
        '',
        'def test():', // 15
        '    class UserSchema:',
        '        def dump(self):',
        '            return "local"',
        '',
        '    class Child(UserSchema):',
        '        pass',
        '',
        '    return Child().dump()', // 23
        '',
      ].join('\n'),
    });
    const edges = edgesIn('a.py');
    // The nested def's annotation is the enclosing def's class, as on main.
    expect(edges).toContain('10 calls -> one::UserSchema::dump@a.py');
    // A method reached only through a def-local class's bases: no edge, as on
    // main, never the imported class's method.
    expect(edges.filter((e) => e.startsWith('23 calls'))).toEqual([]);
    expect(edges).toContain('23 instantiates -> test::Child@a.py');
  });

  it("a def-local subclass's inherited method, from a nested def's closure: the base's method, as on main", async () => {
    // marshmallow's tests/test_decorators.py: `schema = ExampleSchema()` with
    // `class ExampleSchema(Schema)` declared in the test (and another test's
    // class of the name), `schema.load(…)` in a nested `make_item`. Only a
    // method the local class declares itself is read from it; for `load` the
    // local is typed as main types it, and the call links the base's method.
    await index({
      'pyproject.toml': '[project]\nname = "pkg"\n',
      'src/pkg/__init__.py': 'from pkg.schema import Schema\n\n__all__ = ["Schema"]\n',
      'src/pkg/schema.py': 'class Schema:\n    def load(self, data):\n        return data\n',
      'tests/__init__.py': '',
      'tests/test_a.py': [
        'from pkg import Schema', // 1
        '',
        '',
        'def test_hooks():', // 4
        '    class ExampleSchema(Schema):',
        '        def own(self):',
        '            return 1',
        '',
        '    def make_item(foo):',
        '        return schema.load({"foo": foo})', // 10
        '',
        '    schema = ExampleSchema()', // 12
        '    schema.load({})', // 13
        '    schema.own()', // 14
        '    return make_item(1)',
        '',
        '',
        'def test_other():', // 18
        '    class ExampleSchema(Schema):',
        '        def own(self):',
        '            return 2',
        '',
        '    return ExampleSchema()',
        '',
      ].join('\n'),
    });
    const edges = edgesIn('tests/test_a.py');
    expect(edges).toContain('10 calls -> Schema::load@src/pkg/schema.py');
    expect(edges).toContain('13 calls -> Schema::load@src/pkg/schema.py');
    expect(edges).toContain('14 calls -> test_hooks::ExampleSchema::own@tests/test_a.py');
    expect(edges).toContain('12 instantiates -> test_hooks::ExampleSchema@tests/test_a.py');
  });

  it('a name the function binds some other way too is not taken for its class', async () => {
    await index({
      'models.py': MODELS,
      'other.py': [
        'from models import UserSchema', // 1
        '',
        '',
        'def two_defs(flag):', // 4
        '    if flag:',
        '        class UserSchema:',
        '            def dump(self):',
        '                return 1',
        '    else:',
        '        class UserSchema:',
        '            def dump(self):',
        '                return 2',
        '    return UserSchema().dump()', // 13
        '',
        '',
        'def param_shadow():', // 16
        '    class UserSchema:',
        '        def dump(self):',
        '            return "local"',
        '',
        '    def inner(UserSchema):',
        '        return UserSchema().dump()', // 22
        '',
        '    return inner',
        '',
      ].join('\n'),
    });
    const edges = edgesIn('other.py');
    // Neither call is the function's own class: two of them, or a parameter nearer.
    expect(edges.filter((e) => e.startsWith('13 ') || e.startsWith('22 '))
      .some((e) => e.includes('two_defs::UserSchema') || e.includes('param_shadow::UserSchema'))).toBe(false);
  });

  it("a call on a new def-local subclass's instance in a nested def: the base's inherited method, as on main", async () => {
    // marshmallow's tests/test_decorators.py with the instance made in the
    // nested def itself: `ExampleSchema().load(…)`. The local class declares no
    // `load`, so the call is read as main reads it, which links the base's.
    await index({
      'models.py': 'class Schema:\n    def load(self, data):\n        return data\n',
      'test_a.py': [
        'from models import Schema', // 1
        '',
        '',
        'def test_hooks():', // 4
        '    class ExampleSchema(Schema):',
        '        pass',
        '',
        '    def make_item():',
        '        return ExampleSchema().load({})', // 9
        '',
        '    return make_item()',
        '',
      ].join('\n'),
    });
    const edges = edgesIn('test_a.py');
    expect(edges).toContain('9 calls -> Schema::load@models.py');
    expect(edges).toContain('9 instantiates -> test_hooks::ExampleSchema@test_a.py');
  });
});

describe('a class body between the reference and the def is a scope of its own (#3723)', () => {
  it("a name a class body binds itself is not the def's class of the name", async () => {
    await index({
      'models.py': 'class Row:\n    def check(self):\n        return 1\n',
      'q3.py': [
        'def test():', // 1
        '    class Row:',
        '        pass',
        '    class K2:',
        '        class Row:',
        '            pass',
        '        b = Row()', // 7
        '        def m(self):',
        '            return Row()', // 9
        '',
      ].join('\n'),
      'q1.py': [
        'from models import Row', // 1
        '',
        'def test():', // 3
        '    class Row:',
        '        pass',
        '    class K:',
        '        Row = int',
        '        a = Row()', // 8
        '',
      ].join('\n'),
    });
    const q3 = edgesIn('q3.py');
    // The class body's own `Row`, as on main; a method of it skips the body.
    expect(q3).toContain('7 instantiates -> test::K2::Row@q3.py');
    expect(q3).toContain('9 instantiates -> test::Row@q3.py');
    // `Row = int` in the body: never the def's class.
    expect(edgesIn('q1.py').filter((e) => e.startsWith('8 ') && e.includes('test::Row'))).toEqual([]);
  });
});

describe("a def-local class's inherited method on a new instance in a nested def: only where main reads the same class (#3723)", () => {
  // `Other` makes each method name ambiguous, so no edge below is a guess by name.
  const OTHER = 'class Other:\n    def dump(self):\n        return 2\n\n    def load(self, d):\n        return 2\n';

  it("a base the def declares itself: not the imported namesake's method", async () => {
    await index({
      'models.py': 'class UserSchema:\n    def dump(self):\n        return 0\n',
      'other.py': OTHER,
      'a.py': [
        'from models import UserSchema', // 1
        '',
        '',
        'def test():', // 4
        '    class UserSchema:',
        '        pass',
        '',
        '    class Child(UserSchema):',
        '        pass',
        '',
        '    def inner():',
        '        return Child().dump()', // 12
        '',
        '    return inner',
        '',
      ].join('\n'),
    });
    const edges = edgesIn('a.py');
    // The def's `UserSchema` has no `dump`.
    expect(edges.filter((e) => e.startsWith('12 calls'))).toEqual([]);
    expect(edges).toContain('12 instantiates -> test::Child@a.py');
  });

  it("a def-local class the module imports a namesake of: not the namesake's method", async () => {
    await index({
      'models.py': 'class Schema:\n    def load(self, d):\n        return 0\n\n\nclass UserSchema:\n    def load(self, d):\n        return 1\n',
      'other.py': OTHER,
      'a.py': [
        'from models import Schema, UserSchema', // 1
        '',
        '',
        'def test():', // 4
        '    class UserSchema(Schema):',
        '        pass',
        '',
        '    def inner():',
        '        return UserSchema().load({})', // 9
        '',
        '    return inner',
        '',
      ].join('\n'),
    });
    const edges = edgesIn('a.py');
    expect(edges).not.toContain('9 calls -> UserSchema::load@models.py');
    expect(edges).toContain('9 instantiates -> test::UserSchema@a.py');
  });

  it("a def-local base the def around the subclass declares, and the only one of its name: the base's method, as on main", async () => {
    await index({
      'other.py': OTHER + '\n    def get(self):\n        return 2\n',
      'a.py': [
        'def mod():', // 1
        '    class A:',
        '        def get(self):',
        '            return 1',
        '',
        '    class B(A):',
        '        pass',
        '',
        '    def inner():',
        '        z = B()', // 10
        '        z.get()', // 11
        '',
        '    return inner',
        '',
        '',
        'def test():', // 16
        '    class C:',
        '        def dump(self):',
        '            return 1',
        '',
        '    def mid():',
        '        class D(C):',
        '            pass',
        '',
        '        def inner():',
        '            D().dump()', // 26
        '',
        '        return inner',
        '',
        '    return mid',
        '',
      ].join('\n'),
    });
    const edges = edgesIn('a.py');
    expect(edges).toContain('11 calls -> mod::A::get@a.py');
    expect(edges).toContain('26 calls -> test::C::dump@a.py');
  });
});

/**
 * What a method of a def-local class returns, and what a loop or `with`
 * target of one holds, are read as main reads them (#3723): those readers look
 * the class's name and its bases up from the module, so handed the def's own
 * class they would type it with the module's namesakes.
 */
describe("a local's class is read as main reads it where only the module's names are looked up (#3723)", () => {
  // `Other` makes each method name ambiguous, so no edge below is a guess by name.
  const OTHER = 'class Other:\n    def run(self):\n        return 2\n\n    def dump(self):\n        return 2\n\n    def items(self):\n        return []\n\n    def commit(self):\n        return 2\n';
  const MODELS2 = [
    'class Item:', // 1
    '    def run(self):',
    '        return 0',
    '',
    '',
    'class Base:', // 6
    '    def items(self) -> list[Item]:',
    '        return [Item()]',
    '',
    '    def dump(self):',
    '        return 0',
    '',
    '',
    'class Stage:', // 14
    '    def commit(self):',
    '        return 0',
    '',
    '',
    'class Store:', // 19
    '    def stage(self) -> Stage:',
    '        return Stage()',
    '',
    '',
    'class UserSchema:', // 24
    '    def other(self):',
    '        return 0',
    '',
  ].join('\n');

  it("what a def-local class's method returns: read by the class's name, as main reads it", async () => {
    await index({
      'models.py': MODELS2,
      'other.py': OTHER,
      'a.py': [
        'from models import Store', // 1
        '',
        '',
        'def test_chain():', // 4
        '    class Fake:',
        '        def commit(self):',
        '            return 1',
        '',
        '    class Store:',
        '        def stage(self):',
        '            return Fake()',
        '',
        '    st = Store()', // 13
        '    s = st.stage()', // 14
        '    s.commit()', // 15
        '',
      ].join('\n'),
    });
    const edges = edgesIn('a.py');
    expect(edges).toContain('13 instantiates -> test_chain::Store@a.py');
    expect(edges).toContain('14 calls -> test_chain::Store::stage@a.py');
    // Known limit, as on main: `stage`'s result is read from the module's
    // `Store`, so `s` is typed as that class's `-> Stage`.
    expect(edges).toContain('15 calls -> Stage::commit@models.py');
  });

  it("a loop over a def-local class's inherited method: never typed through the module's class of a base's name", async () => {
    await index({
      'models.py': MODELS2,
      'other.py': OTHER,
      'b.py': [
        'from models import Store, Base', // 1
        '',
        '',
        'def test_loop():', // 4
        '    class Base:',
        '        def other(self):',
        '            return 1',
        '',
        '    class Store(Base):',
        '        pass',
        '',
        '    st = Store()', // 12
        '    for it in st.items():', // 13
        '        it.run()', // 14
        '',
      ].join('\n'),
    });
    const edges = edgesIn('b.py');
    // The def's `Base` has no `items`: `it` holds nothing known.
    expect(edges.filter((e) => e.includes('@models.py'))).toEqual([]);
    expect(edges).toContain('12 instantiates -> test_loop::Store@b.py');
  });

  it("a `with` target a generator yields from its own def-local class: never typed through the module's class of a base's name", async () => {
    await index({
      'models.py': MODELS2,
      'other.py': OTHER,
      'c.py': [
        'from contextlib import contextmanager', // 1
        'from models import UserSchema, Base', // 2
        '',
        '',
        '@contextmanager', // 5
        'def make():', // 6
        '    class Base:',
        '        def other(self):',
        '            return 1',
        '',
        '    class UserSchema(Base):',
        '        pass',
        '',
        '    c = UserSchema()', // 14
        '    yield c', // 15
        '',
        '',
        'def test_with():', // 18
        '    with make() as c:', // 19
        '        c.dump()', // 20
        '',
      ].join('\n'),
    });
    const edges = edgesIn('c.py');
    // The def's `Base` has no `dump`.
    expect(edges.filter((e) => e.startsWith('20 '))).toEqual([]);
    expect(edges).toContain('14 instantiates -> make::UserSchema@c.py');
  });

  // Known limit (#3723): a loop or `with` target read through a def-local
  // class is left untyped. Those readers look names up at file scope, where an
  // import or a module class of the name would win over the def's own class.
  it("a loop over a def-local class's own method: no edge (Known limit)", async () => {
    await index({
      'models.py': MODELS2,
      'other.py': OTHER,
      'b.py': [
        'from models import Store', // 1
        '',
        '',
        'def test_loop():', // 4
        '    class Fake:',
        '        def run(self):',
        '            return 1',
        '',
        '    class Store:',
        '        def items(self) -> list[Fake]:',
        '            return [Fake()]',
        '',
        '    st = Store()', // 13
        '    for it in st.items():', // 14
        '        it.run()', // 15
        '',
      ].join('\n'),
    });
    const edges = edgesIn('b.py');
    expect(edges).toContain('14 calls -> test_loop::Store::items@b.py');
    expect(edges.filter((e) => e.startsWith('15 '))).toEqual([]);
    expect(edges.filter((e) => e.includes('@models.py'))).toEqual([]);
  });

  it("a loop over a def-local class's own method whose element annotation names a def-local class the file also imports: no edge", async () => {
    await index({
      'models.py': MODELS2 + '\n\nclass Fake:\n    def run(self):\n        return 3\n',
      'other.py': OTHER,
      'b.py': [
        'from models import Store, Fake', // 1
        '',
        '',
        'def test_loop():', // 4
        '    class Fake:',
        '        def run(self):',
        '            return 1',
        '',
        '    class Store:',
        '        def items(self) -> list[Fake]:',
        '            return [Fake()]',
        '',
        '    st = Store()', // 13
        '    for it in st.items():', // 14
        '        it.run()', // 15
        '',
      ].join('\n'),
    });
    const edges = edgesIn('b.py');
    expect(edges.filter((e) => e.startsWith('15 '))).toEqual([]);
    expect(edges.filter((e) => e.includes('@models.py'))).toEqual([]);
  });

  it("a `with` target a generator yields from its own def-local class: no edge (Known limit)", async () => {
    await index({
      'models.py': MODELS2.replace('class UserSchema:\n    def other(self):', 'class UserSchema:\n    def dump(self):'),
      'other.py': OTHER,
      'c.py': [
        'from contextlib import contextmanager', // 1
        'from models import UserSchema', // 2
        '',
        '',
        '@contextmanager', // 5
        'def make():', // 6
        '    class UserSchema:',
        '        def dump(self):',
        '            return 1',
        '',
        '    c = UserSchema()', // 11
        '    yield c', // 12
        '',
        '',
        'def test_with():', // 15
        '    with make() as c:', // 16
        '        c.dump()', // 17
        '',
      ].join('\n'),
    });
    const edges = edgesIn('c.py');
    expect(edges.filter((e) => e.startsWith('17 '))).toEqual([]);
    expect(edges.filter((e) => e.includes('@models.py'))).toEqual([]);
  });
});

/**
 * Calls of each named function of the name matcher while `run` runs, from V8's
 * precise coverage: the work counted, never timed.
 */
async function countCalls(names: string[], run: () => Promise<void>): Promise<Record<string, number>> {
  const session = new inspector.Session();
  session.connect();
  const post = (method: string, params: object = {}): Promise<any> =>
    new Promise((resolve, reject) => session.post(method, params, (err, res) => (err ? reject(err) : resolve(res))));
  try {
    await post('Profiler.enable');
    await post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
    await post('Profiler.takePreciseCoverage'); // what ran before is not counted
    await run();
    const { result } = await post('Profiler.takePreciseCoverage');
    const counts: Record<string, number> = Object.fromEntries(names.map((n) => [n, 0]));
    for (const script of result as { url: string; functions: { functionName: string; ranges: { count: number }[] }[] }[]) {
      if (!script.url.includes('name-matcher')) continue;
      for (const fn of script.functions) if (fn.functionName in counts) counts[fn.functionName]! += fn.ranges[0]!.count;
    }
    return counts;
  } finally {
    await post('Profiler.stopPreciseCoverage').catch(() => undefined);
    session.disconnect();
  }
}

describe('a def-local class read for its calls costs the same for every call (#3723)', () => {
  it("a def-local subclass's inherited method, called on N locals: the work grows with N, not N squared", async () => {
    // `class Row(Base)` declared in the test declares no `check`, so each call
    // is read as main reads it; that reading asked of the whole function,
    // once per local, whether it binds `Row`.
    const file = (n: number): string => [
      'from models import Base',
      '',
      '',
      'def test_big():',
      '    class Row(Base):',
      '        pass',
      '',
      ...Array.from({ length: n }, (_, i) => `    r${i} = Row()\n    r${i}.check()`),
      '',
    ].join('\n');
    const counted: Record<string, number>[] = [];
    for (const n of [100, 200, 400]) {
      counted.push(await countCalls(['pythonAssignment'], () => index({
        'models.py': 'class Base:\n    def check(self):\n        return 0\n',
        'tests/test_big.py': file(n),
      })));
      const base = cg!.getNodesInFile('models.py').find((x) => x.qualifiedName === 'Base::check')!;
      expect(cg!.getIncomingEdges(base.id).filter((e) => e.kind === 'calls')).toHaveLength(n);
      cg!.close();
      cg = null;
      fs.rmSync(tempDir!, { recursive: true, force: true });
      tempDir = undefined;
    }
    const [a, b, c] = counted.map((x) => x.pythonAssignment!);
    expect(a).toBeGreaterThan(0);
    // Twice the calls, at most a little over twice the work.
    expect(b! / a!).toBeLessThan(2.5);
    expect(c! / b!).toBeLessThan(2.5);
  });
});
