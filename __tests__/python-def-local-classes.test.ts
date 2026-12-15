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

  it("another function's class of the name hides nothing from the module's import (the sibling functions' view)", async () => {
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
        '',
        'def three(s: UserSchema):', // 16
        '    return s.dump()', // 17
        '',
        '',
        'def four(s):', // 20
        '    s: UserSchema = s',
        '    return s.dump()', // 22
        '',
      ].join('\n'),
    });
    expect(edgesIn('a.py')).toEqual([
      '8 instantiates -> one::UserSchema@a.py',
      '12 instantiates -> UserSchema@models.py',
      '13 calls -> UserSchema::dump@models.py',
      '17 calls -> UserSchema::dump@models.py',
      '22 calls -> UserSchema::dump@models.py',
    ]);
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
});
