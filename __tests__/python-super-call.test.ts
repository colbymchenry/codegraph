/**
 * Both extractors record `super().run()` as the name `super().run`, and no
 * strategy read that name, so every call through `super()` stayed unresolved. A
 * base class's `__init__` showed none of the subclasses that call it, and an
 * override never reached the method it extends.
 *
 * The target is what Python runs: the first class after the caller's in its
 * method resolution order that defines the name. With none in the project, as
 * for a base from a library, the call stays unlinked: a project method of that
 * name is no candidate.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import type { Node } from '../src/types';

const KERNEL = path.join(__dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const ARMS = [
  { arm: 'wasm', env: { CODEGRAPH_KERNEL: '0' } as Record<string, string> },
  ...(fs.existsSync(KERNEL) ? [{ arm: 'kernel', env: { CODEGRAPH_KERNEL_LANGS: 'python' } as Record<string, string> }] : []),
];

describe.each(ARMS)('a Python call through super() ($arm)', ({ env }) => {
  let root: string;
  let cg: CodeGraph;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
  });

  afterEach(() => {
    cg.destroy();
    fs.rmSync(root, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const index = async (files: Record<string, string[]>): Promise<void> => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-py-super-'));
    for (const [file, lines] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), lines.join('\n') + '\n');
    }
    cg = await CodeGraph.init(root, { index: true });
  };

  const method = (qualified: string): Node =>
    [...cg.getNodesByKind('method'), ...cg.getNodesByKind('function')].find((n) => n.qualifiedName === qualified)!;
  // Methods only: `super(B, self)` also mentions the class `B`.
  const callees = (qualified: string): string[] => cg.getCallees(method(qualified).id)
    .filter((c) => c.node.kind === 'method').map((c) => c.node.qualifiedName).sort();

  it('reaches the method of a base in the same file', async () => {
    await index({
      'same.py': [
        'class A:',
        '    def __init__(self):',
        '        self.x = 1',
        '',
        '    def run(self):',
        '        return 1',
        '',
        'class B(A):',
        '    def __init__(self):',
        '        super().__init__()',
        '',
        '    def run(self):',
        '        return super().run()',
      ],
    });
    expect(callees('B::__init__')).toEqual(['A::__init__']);
    expect(callees('B::run')).toEqual(['A::run']);
    expect(cg.getCallers(method('A::__init__').id).map((c) => c.node.qualifiedName)).toEqual(['B::__init__']);
  });

  it('reaches the method of a base in another file', async () => {
    await index({
      'pkg/__init__.py': [''],
      'pkg/base.py': ['class Base:', '    def __init__(self, name):', '        self.name = name'],
      'pkg/child.py': [
        'from pkg.base import Base',
        '',
        'class Child(Base):',
        '    def __init__(self, name):',
        '        super().__init__(',
        '            name,',
        '        )',
      ],
    });
    expect(callees('Child::__init__')).toEqual(['Base::__init__']);
  });

  it('skips a base that does not define the name', async () => {
    await index({
      'three.py': [
        'class A:',
        '    def run(self):',
        '        return 1',
        '',
        'class B(A):',
        '    pass',
        '',
        'class C(B):',
        '    def run(self):',
        '        return super().run()',
      ],
    });
    expect(callees('C::run')).toEqual(['A::run']);
  });

  it('calls a method other than the one it is written in', async () => {
    await index({
      'other.py': [
        'class A:',
        '    def helper(self):',
        '        return 1',
        '',
        'class B(A):',
        '    def helper(self):',
        '        return 2',
        '',
        '    def go(self):',
        '        return super().helper()',
      ],
    });
    expect(callees('B::go')).toEqual(['A::helper']);
  });

  it('reads the two-argument form', async () => {
    await index({
      'old.py': [
        'class A:',
        '    def run(self):',
        '        return 1',
        '',
        'class B(A):',
        '    def run(self):',
        '        return super(B, self).run()',
      ],
    });
    expect(callees('B::run')).toEqual(['A::run']);
  });

  it('stays out of a two-argument form that names another class', async () => {
    await index({
      'skip.py': [
        'class A:',
        '    def run(self):',
        '        return 1',
        '',
        'class B(A):',
        '    def run(self):',
        '        return 2',
        '',
        'class C(B):',
        '    def run(self):',
        '        return super(B, self).run()',
      ],
    });
    expect(callees('C::run')).toEqual([]);
  });

  it('works inside a function nested in a method', async () => {
    await index({
      'nested.py': [
        'class A:',
        '    def run(self):',
        '        return 1',
        '',
        'class B(A):',
        '    def run(self):',
        '        def inner():',
        '            return super(B, self).run()',
        '        return inner()',
      ],
    });
    expect(callees('B::run::inner')).toEqual(['A::run']);
  });

  it('follows the method resolution order across a diamond', async () => {
    await index({
      'diamond.py': [
        'class Root:',
        '    def run(self):',
        '        return 0',
        '',
        'class Left(Root):',
        '    pass',
        '',
        'class Right(Root):',
        '    def run(self):',
        '        return 1',
        '',
        'class Both(Left, Right):',
        '    def run(self):',
        '        return super().run()',
      ],
    });
    // Both, Left, Right, Root: Right comes before Root, depth first would say Root.
    expect(callees('Both::run')).toEqual(['Right::run']);
  });

  it('takes the bases in the order the class names them', async () => {
    await index({
      'order.py': [
        'class First:',
        '    def run(self):',
        '        return 1',
        '',
        'class Second:',
        '    def run(self):',
        '        return 2',
        '',
        'class Both(Second, First):',
        '    def run(self):',
        '        return super().run()',
      ],
    });
    expect(callees('Both::run')).toEqual(['Second::run']);
  });

  it('takes the last def of the name, below any overload stubs', async () => {
    await index({
      'stubs.py': [
        'from typing import overload',
        '',
        'class A:',
        '    @overload',
        '    def get(self, x: int) -> int: ...',     // 5
        '    @overload',
        '    def get(self, x: str) -> str: ...',     // 7
        '    def get(self, x):',                     // 8
        '        return x',
        '',
        'class B(A):',
        '    def get(self, x):',
        '        return super().get(x)',
      ],
    });
    expect(cg.getCallees(method('B::get').id).map((c) => c.node.startLine)).toEqual([8]);
  });

  it('stays unlinked when the base is from outside the project', async () => {
    await index({
      'app/models.py': [
        'from django.db import models',
        '',
        'class Site(models.Model):',
        '    def save(self):',
        '        return super().save()',
        '',
        '    def __init__(self):',
        '        super().__init__()',
        '',
        'class Unrelated:',
        '    def save(self):',
        '        return 1',
        '',
        '    def __init__(self):',
        '        self.x = 1',
      ],
      'app/save.py': ['def save():', '    return 1'],
    });
    expect(callees('Site::save')).toEqual([]);
    expect(callees('Site::__init__')).toEqual([]);
  });

  it('stops at a base from outside the project, which may define the name itself', async () => {
    await index({
      'mixed.py': [
        'from django.db import models',
        '',
        'class Local:',
        '    def run(self):',
        '        return 1',
        '',
        'class After(models.Model, Local):',
        '    def run(self):',
        '        return super().run()',
        '',
        'class Before(Local, models.Model):',
        '    def run(self):',
        '        return super().run()',
      ],
    });
    expect(callees('After::run')).toEqual([]);
    expect(callees('Before::run')).toEqual(['Local::run']);
  });

  it('stops at an outside base that a project base brings in', async () => {
    await index({
      'deep.py': [
        'class Ext(dict):',
        '    pass',
        '',
        'class Local:',
        '    def get(self):',
        '        return 1',
        '',
        'class Both(Ext, Local):',
        '    def get(self):',
        '        return super().get()',
      ],
    });
    expect(callees('Both::get')).toEqual([]);
  });

  it('passes over the bases that define nothing a call could reach', async () => {
    await index({
      'plain.py': [
        'from abc import ABC',
        'from typing import Generic, Protocol, TypeVar',
        '',
        'T = TypeVar("T")',
        '',
        'class Base:',
        '    def run(self):',
        '        return 1',
        '',
        'class Typed(Generic[T], ABC, Base, metaclass=type):',
        '    def run(self):',
        '        return super().run()',
      ],
    });
    expect(callees('Typed::run')).toEqual(['Base::run']);
  });

  it('stops at Generic or Protocol for the hooks they do define', async () => {
    await index({
      'hooks.py': [
        'from typing import Generic, Protocol, TypeVar',
        '',
        'T = TypeVar("T")',
        '',
        'class Local:',
        '    def __init_subclass__(cls):',
        '        pass',
        '',
        '    def run(self):',
        '        return 1',
        '',
        'class ViaGeneric(Generic[T], Local):',
        '    def __init_subclass__(cls):',
        '        super().__init_subclass__()',
        '',
        '    def run(self):',
        '        return super().run()',
        '',
        'class ViaProtocol(Protocol, Local):',
        '    def __init_subclass__(cls):',
        '        super().__init_subclass__()',
      ],
    });
    expect(callees('ViaGeneric::__init_subclass__')).toEqual([]);
    expect(callees('ViaProtocol::__init_subclass__')).toEqual([]);
    expect(callees('ViaGeneric::run')).toEqual(['Local::run']);
  });

  it('follows the written order of bases that share a name, through import aliases', async () => {
    await index({
      'a.py': ['class Base:', '    def run(self):', '        return 1'],
      'b.py': ['class Base:', '    def run(self):', '        return 2'],
      'use.py': [
        'from a import Base as First',
        'from b import Base as Second',
        '',
        'class AB(First, Second):',
        '    def run(self):',
        '        return super().run()',
        '',
        'class BA(Second, First):',
        '    def run(self):',
        '        return super().run()',
      ],
    });
    const target = (caller: string): string[] => cg.getCallees(method(caller).id)
      .filter((c) => c.node.kind === 'method').map((c) => c.node.filePath);
    expect(target('AB::run')).toEqual(['a.py']);
    expect(target('BA::run')).toEqual(['b.py']);
  });

  it('reads a base list wrapped over lines, with a comment in it', async () => {
    await index({
      'wrapped.py': [
        'class First:',
        '    def run(self):',
        '        return 1',
        '',
        'class Second:',
        '    def run(self):',
        '        return 2',
        '',
        'class Both(',
        '    Second,  # this one, first',
        '    First,',
        '):',
        '    def run(self):',
        '        return super().run()',
      ],
    });
    expect(callees('Both::run')).toEqual(['Second::run']);
  });

  it('reads the header of a decorated class', async () => {
    await index({
      'decorated.py': [
        'from dataclasses import dataclass',
        '',
        'class A:',
        '    def run(self):',
        '        return 1',
        '',
        '@dataclass(',
        '    frozen=True,',
        ')',
        'class B(A):',
        '    def run(self):',
        '        return super().run()',
      ],
    });
    expect(callees('B::run')).toEqual(['A::run']);
  });

  it('keeps each super call on a line to its own form', async () => {
    await index({
      'twice.py': [
        'class A:',
        '    def foo(self):',
        '        return 1',
        '',
        'class Mixin:',
        '    def bar(self):',
        '        return 2',
        '',
        'class B(A, Mixin):',
        '    def named_first(self):',
        '        return super(A, self).foo() + super().bar()',
        '',
        '    def plain_first(self):',
        '        return super().bar() + super(A, self).foo()',
      ],
    });
    // `super(A, self)` names a class other than the caller's, so it stays out; `super()` beside it doesn't.
    expect(callees('B::named_first')).toEqual(['Mixin::bar']);
    expect(callees('B::plain_first')).toEqual(['Mixin::bar']);
  });

  it('stays unlinked in a mixin, whose next class is not written down', async () => {
    await index({
      'mixin.py': [
        'class Mixin:',
        '    def run(self):',
        '        return super().run()',
        '',
        'class Other:',
        '    def run(self):',
        '        return 1',
      ],
    });
    expect(callees('Mixin::run')).toEqual([]);
  });

  const withFirstBase = (body: string[]): Record<string, string[]> => ({
    'bind.py': [
      'def helper(self):',
      '    return 0',
      '',
      'class P1:',
      ...body,
      '',
      'class P2:',
      '    def run(self):',
      '        return 2',
      '',
      'class C(P1, P2):',
      '    def run(self):',
      '        return super().run()',
    ],
  });

  it.each([
    [['    run = helper']],
    [['    run = None']],
    [['    run = lambda self: 1']],
    [['    run: object = helper']],
    [['    other = run = helper']],
    [['    from lib import run']],
    [['    from lib import (', '        other,', '        run,', '    )']],
    [['    (other,', '     run) = helper, helper']],
    [['    if helper:', '        run = helper']],
    [['    class run:', '        pass']],
  ])('stops at a base that binds the name without a def: %j', async (binding) => {
    await index(withFirstBase(binding));
    expect(callees('C::run')).toEqual([]);
  });

  it('passes over a base that only mentions the name', async () => {
    // An annotation alone binds nothing, nor does a use of the name, an instance's attribute or a nested def's local.
    await index(withFirstBase([
      '    run: object',
      '    table = dict(run=1)',
      '    def __init__(self):',
      '        self.run = 1',
      '        run = 2',
    ]));
    expect(callees('C::run')).toEqual(['P2::run']);
  });

  it('reads the arguments of super over the lines they are on', async () => {
    await index({
      'split.py': [
        'class P1:',
        '    def run(self):',
        '        return 1',
        '',
        'class P2(P1):',
        '    def run(self):',
        '        return 2',
        '',
        'class M(P2):',
        '    def other(self):',
        '        return super(',
        '            P2, self',
        '        ).run()',
        '',
        '    def own(self):',
        '        return super(  # the class, itself',
        '            M,',
        '            self,',
        '        ).run()',
        '',
        '    def bare(self):',
        '        return super(',
        '        ).run()',
        '',
        '    def typed(self):',
        '        return super(type(self), self).run()',
        '',
        '    def cell(self):',
        '        return super(__class__, self).run()',
      ],
    });
    expect(callees('M::other')).toEqual([]);
    expect(callees('M::own')).toEqual(['P2::run']);
    expect(callees('M::bare')).toEqual(['P2::run']);
    expect(callees('M::typed')).toEqual([]);
    expect(callees('M::cell')).toEqual(['P2::run']);
  });

  it('puts an outside class that two bases share after both', async () => {
    await index({
      'pkg/__init__.py': [''],
      'pkg/a.py': [
        'from django.db import models',
        '',
        'class A(models.Model):',
        '    pass',
        '',
        'class Failed(Exception):',
        '    pass',
      ],
      'pkg/b.py': [
        'from django.db.models import Model as Row',
        '',
        'class B(Row):',
        '    def save(self):',
        '        return 1',
        '',
        'class Coded(Exception):',
        '    def code(self):',
        '        return 2',
      ],
      'pkg/c.py': [
        'from pkg.a import A, Failed',
        'from pkg.b import B, Coded',
        '',
        'class C(A, B):',
        '    def save(self):',
        '        return super().save()',
        '',
        'class E(Failed, Coded):',
        '    def code(self):',
        '        return super().code()',
      ],
    });
    expect(callees('C::save')).toEqual(['B::save']);
    expect(callees('E::code')).toEqual(['Coded::code']);
  });

  it.each([
    [['from django.db.models import Model'], 'Model', ['from peewee import Model'], 'Model'],
    [['from collections import namedtuple'], "namedtuple('X', 'a')", ['from collections import namedtuple'], "namedtuple('Y', 'b')"],
    [['from errors import *'], 'Failure', ['from faults import *'], 'Failure'],
    [['import lib'], 'lib.Base', ['import lib'], 'lib.sub.Base'],
  ])('keeps outside classes apart when they only look alike: %j %s, %j %s', async (first, a, second, b) => {
    await index({
      'one.py': [...first, `class A(${a}):`, '    pass'],
      'two.py': [...second, `class B(${b}):`, '    def save(self):', '        return 1'],
      'three.py': ['from one import A', 'from two import B', '', 'class C(A, B):', '    def save(self):', '        return super().save()'],
    });
    expect(callees('C::save')).toEqual([]);
  });

  it('reads each class of stacked diamonds once', async () => {
    const lines = ['class L0:', '    def run(self):', '        return 0'];
    for (let i = 1; i <= 24; i++) lines.push(`class A${i}(L${i - 1}):`, '    pass', `class B${i}(L${i - 1}):`, '    pass', `class L${i}(A${i}, B${i}):`, '    pass');
    lines.push('class Z(L24):', '    def run(self):', '        return super().run()');
    await index({ 'stacked.py': lines });
    expect(callees('Z::run')).toEqual(['L0::run']);
  }, 30_000);

  it('follows a recorded base only where the file can mean that class', async () => {
    const user = (header: string[], base = 'Base'): string[] => [...header, '', `class User(${base}):`, '    def __init__(self, **kw):', '        super().__init__(**kw)'];
    await index({
      'a/__init__.py': [''],
      'a/storage.py': ['class Base:', '    def __init__(self, path):', '        self.path = path'],
      'a/models.py': user(['from sqlalchemy.orm import declarative_base', '', 'Base = declarative_base()']),
      'a/tables.py': user(['from a.models import Base']).map((l) => l.replace('User', 'Table')),
      'a/outside.py': user(['from acme.db import *']).map((l) => l.replace('User', 'Outside')),
      'a/star.py': user(['from .storage import *']).map((l) => l.replace('User', 'Star')),
      'a/names.py': ['from .storage import Base'],
      'a/through.py': user(['from a.names import *']).map((l) => l.replace('User', 'Through')),
      'a/dotted.py': user(['import a.storage'], 'a.storage.Base').map((l) => l.replace('User', 'Dotted')),
      'a/named.py': user(['from . import storage'], 'storage.Base').map((l) => l.replace('User', 'Named')),
    });
    expect(callees('Dotted::__init__')).toEqual(['Base::__init__']);
    expect(callees('User::__init__')).toEqual([]);
    expect(callees('Table::__init__')).toEqual([]);
    expect(callees('Outside::__init__')).toEqual([]);
    expect(callees('Star::__init__')).toEqual(['Base::__init__']);
    expect(callees('Through::__init__')).toEqual(['Base::__init__']);
    expect(callees('Named::__init__')).toEqual(['Base::__init__']);
  });

  it('stays unlinked where an outside base could come before the class found', async () => {
    const derived = (name: string, bases: string): string[] => [`class ${name}(${bases}):`, '    def run(self):', '        return super().run()', ''];
    await index({
      'plugin.py': [
        'import argparse',
        'from plugin import External',
        '',
        'class Root:',
        '    def run(self):',
        '        return 1',
        '',
        'class A(Root):',
        '    pass',
        '',
        'class Over(External):',
        '    def run(self):',
        '        return 2',
        '',
        ...derived('Hidden', 'A, External'),
        ...derived('Listed', 'Root, External'),
        ...derived('Above', 'A, Over'),
        ...derived('Own', 'A, argparse.Namespace'),
        ...derived('Builtin', 'A, dict'),
      ],
    });
    // `External` may extend `Root`, and Python would then run it first.
    expect(callees('Hidden::run')).toEqual([]);
    expect(callees('Above::run')).toEqual([]);
    // Listed after `Root`, it can't; nor can a class of Python's own.
    expect(callees('Listed::run')).toEqual(['Root::run']);
    expect(callees('Own::run')).toEqual(['Root::run']);
    expect(callees('Builtin::run')).toEqual(['Root::run']);
  });

  it('goes by what a base binds the name to below its def', async () => {
    const base = (name: string, below: string[]): string[] => [
      `class ${name}:`, '    def run(self):', '        return 1', ...below, '',
      `class Of${name}(${name}):`, '    def run(self):', '        return super().run()', '',
    ];
    await index({
      'below.py': [
        'def helper(self):',
        '    return 0',
        '',
        ...base('Replaced', ['    run = helper']),
        ...base('Removed', ['    run = None']),
        ...base('Wrapped', ['    run = staticmethod(run)']),
        ...base('Declared', ['    run: object']),
        ...base('Other', ['    walk = run']),
      ],
    });
    expect(callees('OfReplaced::run')).toEqual([]);
    expect(callees('OfRemoved::run')).toEqual([]);
    expect(callees('OfWrapped::run')).toEqual(['Wrapped::run']);
    expect(callees('OfDeclared::run')).toEqual(['Declared::run']);
    expect(callees('OfOther::run')).toEqual(['Other::run']);
  });

  it('reads only its own lines for each class of a file of many', async () => {
    const count = 4000;
    await index({
      'many.py': ['class Base:', '    def run(self): return 0',
        ...Array.from({ length: count }, (_, i) => [
          `class M${i}:`, `    x = ${i}`, `class D${i}(M${i}, Base):`, '    def run(self): return super().run()',
        ]).flat()],
    });
    expect(callees(`D${count - 1}::run`)).toEqual(['Base::run']);
  }, 60_000);

  it('reads the body of a large class once, not once for each name looked for in it', async () => {
    const count = 6000;
    const big = (name: string, method: string): string[] => [`class ${name}:`,
      ...Array.from({ length: count }, (_, i) => [`    def ${method}${i}(self): return ${i}`, `    ${method}_v${i} = ${i}`]).flat()];
    await index({
      'big.py': [
        ...big('Mixin', 'm'), '    b7 = helper', ...big('Base', 'b'), 'class C(Mixin, Base):',
        ...Array.from({ length: count }, (_, i) => `    def b${i}(self): return super().b${i}()`),
      ],
    });
    expect(callees('C::b5999')).toEqual(['Base::b5999']);
    // The one name the mixin does bind.
    expect(callees('C::b7')).toEqual([]);
  }, 60_000);

  it.each<[string[], string, string[]]>([
    [['from abc import ABC'], 'ABC', ['Local::run']],
    [['import abc'], 'abc.ABC', ['Local::run']],
    [['import typing as t', "T = t.TypeVar('T')"], 't.Generic[T]', ['Local::run']],
    [['try:', '    from typing import Protocol', 'except ImportError:', '    from typing_extensions import Protocol'], 'Protocol', ['Local::run']],
    [['from thirdparty import ABC'], 'ABC', []],
    [['import thirdparty'], 'thirdparty.Protocol', []],
    [['try:', '    from typing import Protocol', 'except ImportError:', '    from thirdparty import Protocol'], 'Protocol', []],
  ])('passes over ABC, Generic and Protocol only when they are the standard ones: %j %s', async (header, base, expected) => {
    await index({
      'origin.py': [
        ...header,
        'class Local:',
        '    def run(self):',
        '        return 1',
        '',
        `class C(${base}, Local):`,
        '    def run(self):',
        '        return super().run()',
      ],
    });
    expect(callees('C::run')).toEqual(expected);
  });

  it('reads the bases after type parameters that hold brackets', async () => {
    await index({
      'params.py': [
        'class Mixin:',
        '    pass',
        '',
        'class Base[T]:',
        '    def run(self):',
        '        return 1',
        '',
        'class Bounded[T: dict[str, int], *Ts, **P](Mixin, Base[T]):',
        '    def run(self):',
        '        return super().run()',
        '',
        'class Wrapped[',
        '    T: (list[int], dict[str, int]),',
        '](Base[T]):',
        '    def run(self):',
        '        return super().run()',
        '',
        'class Alone[T: dict[str, int]]:',
        '    def run(self):',
        '        return super().run()',
      ],
    });
    expect(callees('Bounded::run')).toEqual(['Base::run']);
    expect(callees('Wrapped::run')).toEqual(['Base::run']);
    expect(callees('Alone::run')).toEqual([]);
  });

  it('stays out of a super that is not the builtin', async () => {
    const base = ['class A:', '    def run(self):', '        return 1', ''];
    await index({
      'shadow.py': [
        ...base,
        'class B(A):',
        '    def param(self, super):',
        '        return super().run()',
        '',
        '    def local(self):',
        '        super = make()',
        '        return super().run()',
        '',
        '    def closure(self, super):',
        '        def inner():',
        '            return super().run()',
        '        return inner()',
        '',
        '    def plain(self):',
        '        return super().run()',
      ],
      'defined.py': ['def super():', '    return 1', '', 'class D:', '    def run(self):', '        return 1', '', 'class E(D):', '    def run(self):', '        return super().run()'],
      'imported.py': ['from thirdparty import super', '', 'class F:', '    def run(self):', '        return 1', '', 'class G(F):', '    def run(self):', '        return super().run()'],
      'compat.py': ['from builtins import super', '', 'class H:', '    def run(self):', '        return 1', '', 'class I(H):', '    def run(self):', '        return super().run()'],
    });
    expect(callees('B::param')).toEqual([]);
    expect(callees('B::local')).toEqual([]);
    expect(callees('B::closure::inner')).toEqual([]);
    expect(callees('B::plain')).toEqual(['A::run']);
    expect(callees('E::run')).toEqual([]);
    expect(callees('G::run')).toEqual([]);
    expect(callees('I::run')).toEqual(['H::run']);
  });
});
