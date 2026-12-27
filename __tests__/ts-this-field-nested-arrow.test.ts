/**
 * An arrow function has the `this` of the code around it, so
 * `this.<field>.<method>()` in a named arrow declared in a class member is a
 * call on that class's field, as it is in the member itself. A `function`, an
 * object's method and a class have a `this` of their own: a call in one of
 * them links nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

/** A return type too long to look back over. */
const LONG_TYPE = Array.from({ length: 200 }, (_, i) => `'v${i}'`).join(' | ');

let dir: string;
let cg: CodeGraph;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-this-arrow-'));
  const w = (rel: string, body: string) => fs.writeFileSync(path.join(dir, rel), body);
  w('svc.ts', 'export class Svc { run(x: string): string { return x; } }\nexport class Other { run(x: string): string { return x; } }\n');
  w('links.ts', `import { Svc } from './svc';
export class A {
  #hidden = new Svc();
  constructor(private readonly svc: Svc, private items: string[], private list: Svc[]) {}
  named() { const inner = (x: string) => this.svc.run(x); return inner('1'); }
  twoLevels() {
    const outer = () => {
      const deep = () => { return this.svc.run('1'); };
      return deep();
    };
    return outer();
  }
  isAsync() { const inner = async (x: string): Promise<string> => { return await this.svc.run(x); }; return inner('1'); }
  callback(xs: string[]) {
    const inner = () => {
      if (xs.length > (1)) {
        for (const x of xs) { try { xs.map((y) => { return this.svc.run(x + y); }); } catch (e) { throw e; } }
      }
    };
    return inner();
  }
  typed(): { a: string } { const inner = (): { a: string } => { return { a: this.svc.run('1') }; }; return inner(); }
  field = () => { const inner = () => this.svc.run('1'); return inner(); };
  inLiteral() { const o = { load: () => { const inner = () => this.svc.run('1'); return inner(); } }; return o; }
  literalInArrow() { const inner = () => { const o = { load: () => this.svc.run('1') }; return o; }; return inner(); }
  isPrivate() { const inner = () => this.#hidden.run('1'); return inner(); }
  element() { const inner = () => this.list[0].run('1'); return inner(); }
  inTemplate() { const inner = () => \`a \${this.svc.run('1')}\`; return inner(); }
  afterDivision(a: number) { const inner = () => { const half = (a + 1) / (a / 2); return this.svc.run(String(half)); }; return inner(); }
  inSwitch(k: string) {
    const inner = () => {
      switch (k) {
        case 'a': { if (/[}/]/.test(k)) { return this.svc.run(k); } }
      }
    };
    return inner();
  }
  inCatch() { const inner = () => { try { return ''; } catch { return this.svc.run('1'); } }; return inner(); }
  inLabel(xs: string[]) { const inner = () => { all: { if (xs[0]) { this.svc.run('1'); break all; } } }; return inner(); }
  inTernary(ok: boolean) { const inner = () => (ok ? String(this.svc.run('1')) : null); return inner(); }
  inThrow() { const inner = () => { throw { a: this.svc.run('1') }; }; return inner(); }
  // The arrow is named like the method it calls (#1496).
  sameName() { const run = (x: string) => this.svc.run(x); return run('1'); }
  builtin() { const push = (x: string) => this.items.push(x); return push('1'); }
}
export function make() {
  class Local {
    constructor(private readonly svc: Svc) {}
    go() { const inner = () => this.svc.run('1'); return inner(); }
  }
  return Local;
}
`);
  w('own-this.ts', `import { Svc, Other } from './svc';
export class B {
  constructor(private readonly svc: Svc) {}
  declared() { function inner(this: any) { return this.svc.run('1'); } return inner(); }
  inDefault() { function inner(this: any, x = this.svc.run('1')) { return x; } return inner(); }
  expression() { const inner = function (this: any) { return this.svc.run('1'); }; return inner(); }
  arrowInFunction() { function mid(this: any) { const inner = () => this.svc.run('1'); return inner(); } return mid(); }
  objectMethod() { const o = { svc: new Other(), load() { const inner = () => this.svc.run('1'); return inner(); } }; return o; }
  anonymous(xs: string[]) { const inner = () => { xs.forEach(function (this: any, x) { this.svc.run(x); }); }; return inner(); }
  anonymousTyped(xs: string[]) { const inner = () => xs.map(function (this: any, x): { a: { b: string } } { return this.svc.run(x); }); return inner(); }
  anonymousDefault() { const inner = () => (function (this: any, x = this.svc.run('1')) { return x; }).call({ svc: new Other() }); return inner(); }
  afterRegex() { const inner = () => { (function (this: any) { const r = /}/; this.svc.run('1'); }).call({ svc: new Other() }); }; return inner(); }
  longReturnType() { const inner = () => { (function (this: any): ${LONG_TYPE} { return this.svc.run('1'); }).call({ svc: new Other() }); }; return inner(); }
  inTemplate() { const inner = () => \`\${(function (this: any) { return this.svc.run('1'); }).call({ svc: new Other() })}\`; return inner(); }
  ternaryDefault(ok: boolean) { const inner = () => (ok ? function (this: any, x = this.svc.run('1')): string { return x; } : null); return inner(); }
  methodDefault(ok: boolean) { const inner = () => (ok ? { svc: new Other(), load(x = this.svc.run('1')): string { return x; } } : null); return inner(); }
  keywordMethod() { const inner = () => ({ svc: new Other(), catch() { this.svc.run('1'); } }).catch(); return inner(); }
  passedObject(use: (o: object) => void) { const inner = () => { use({ svc: new Other(), load() { if (1) { this.svc.run('1'); } } }); }; return inner(); }
  passedGetter(use: (o: object) => void) { const inner = () => { use({ svc: new Other(), get load() { return this.svc.run('1'); } }); }; return inner(); }
  classExpression() { const inner = () => class extends Object { svc = new Other(); load = () => { this.svc.run('1'); }; }; return inner(); }
}
`);
  // Which class, and which of its fields, `this` reaches.
  w('which-class.ts', `import { Svc, Other } from './svc';
export class Both {
  static svc = new Other();
  svc = new Svc();
  static onClass() { const inner = () => this.svc.run('1'); return inner(); }
  onInstance() { const inner = () => this.svc.run('1'); return inner(); }
}
export class OnlyStatic {
  static svc = new Svc();
  static onClass() { const inner = () => this.svc.run('1'); return inner(); }
}
export class Same {
  svc = new Svc();
  make() {
    class Same {
      svc = new Other();
      go() { const inner = () => this.svc.run('1'); return inner(); }
    }
    return Same;
  }
}
export class Outer {
  make() {
    class Nested {
      svc = new Other();
    }
    const inner = () => this.svc.run('1');
    return [Nested, inner()];
  }
  svc = new Svc();
}
export class Host {
  svc = new Svc();
  Worker(this: Worker) { const inner = () => this.svc.run('1'); return inner(); }
}
export class HostBefore {
  svc = new Svc();
  Worker(/* receiver */ this: Worker) { const inner = () => this.svc.run('1'); return inner(); }
}
export class HostBetween {
  svc = new Svc();
  Worker(this /* the worker */ : Worker) { const inner = () => this.svc.run('1'); return inner(); }
}
export class HostField {
  svc = new Svc();
  Worker = function (this: Worker) { const inner = () => this.svc.run('1'); return inner(); };
}
class Worker {
  svc = new Other();
}
`);
  // A `this:` in the head of a member that is not the member's own.
  w('others-this.ts', `import { Svc, Other } from './svc';
type Fn = (this: void) => void;
const Dec = (f: Fn) => (...a: any[]): any => f;
export class First {
  svc = new Svc();
  Worker(cb: (this: void) => void) { const inner = () => this.svc.run('1'); return inner(); }
}
export class Later {
  svc = new Svc();
  Worker(a: string, cb: (this: void) => void): void { const inner = () => this.svc.run('1'); inner(); }
}
export class Returned {
  svc = new Svc();
  Worker(): (this: void) => void { const inner = () => this.svc.run('1'); inner(); return () => {}; }
}
export class Decorated {
  svc = new Svc();
  @Dec(function (this: void) {}) Worker() { const inner = () => this.svc.run('1'); return inner(); }
}
export class Constrained {
  svc = new Svc();
  Worker<T extends (this: void) => void>(cb: T) { const inner = () => this.svc.run('1'); return inner(); }
}
export class FieldFirst {
  svc = new Svc();
  Worker = function (cb: (this: void) => void) { const inner = () => this.svc.run('1'); return inner(); };
}
export class FieldTyped {
  svc = new Svc();
  Worker: (this: void) => void = () => { const inner = () => this.svc.run('1'); inner(); };
}
export class OwnToo {
  svc = new Svc();
  @Dec(() => {}) Worker<T extends (a: string) => void>(this: Worker, cb: T): (a: string) => void { const inner = () => this.svc.run('1'); inner(); return cb; }
}
class Worker {
  svc = new Other();
}
`);
  w('view.tsx', `import { Svc } from './svc';
export class View {
  constructor(private readonly svc: Svc) {}
  render() {
    const row = (x: string) => <li class="row">{this.svc.run(x)}</li>;
    const Cell = (p: { x: string }) => <td>{this.svc.run(p.x)}</td>;
    return <ul>{row('1')}<Cell x="1" /></ul>;
  }
}
`);
  w('plain.js', `import { Svc } from './svc';
export class Plain {
  constructor() { this.svc = new Svc(); }
  go() { const inner = x => this.svc.run(x); return inner('1'); }
}
`);
  cg = await CodeGraph.init(dir, { index: true });
}, 60_000);

afterAll(() => {
  cg?.destroy();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The callers of the method `qn` written in `file`, by qualified name. */
const callersIn = (qn: string, file: string) => {
  const target = cg.getNodesByKind('method').find((n) => n.qualifiedName === qn)!;
  return cg.getCallers(target.id).map(({ node }) => node).filter((n) => n.filePath === file).map((n) => n.qualifiedName).sort();
};

describe('this.<field>.<method>() in an arrow function a class member declares', () => {
  it('links to the method of the field\'s type, from the arrow', () => {
    expect(callersIn('Svc::run', 'links.ts')).toEqual([
      'A::afterDivision::inner',
      'A::callback::inner',
      'A::element::inner',
      'A::field::inner',
      'A::inCatch::inner',
      'A::inLabel::inner',
      'A::inLiteral::o::load::inner',
      'A::inSwitch::inner',
      'A::inTemplate::inner',
      'A::inTernary::inner',
      'A::inThrow::inner',
      'A::isAsync::inner',
      'A::isPrivate::inner',
      'A::literalInArrow::inner::o::load',
      'A::named::inner',
      'A::sameName::run',
      'A::twoLevels::outer::deep',
      'A::typed::inner',
      'make::Local::go::inner',
    ]);
  });

  it('links in JSX and in plain JavaScript', () => {
    expect(callersIn('Svc::run', 'view.tsx')).toEqual(['View::render::Cell', 'View::render::row']);
    expect(callersIn('Svc::run', 'plain.js')).toEqual(['Plain::go::inner']);
  });

  it('never makes an arrow named like the method its own callee (#1496)', () => {
    for (const qn of ['A::sameName::run', 'A::builtin::push']) {
      const arrow = cg.getNodesByKind('function').find((n) => n.qualifiedName === qn)!;
      expect(cg.getCallees(arrow.id).map(({ node }) => node.qualifiedName)).toEqual(qn === 'A::builtin::push' ? [] : ['Svc::run']);
    }
  });

  it('links nothing where a function, an object\'s method or a class has its own `this`', () => {
    expect(callersIn('Svc::run', 'own-this.ts')).toEqual([]);
    expect(callersIn('Other::run', 'own-this.ts')).toEqual([]);
  });

  it('reads the field of the class `this` is, static or not, or links nothing', () => {
    expect(callersIn('Svc::run', 'others-this.ts')).toEqual(
      ['Constrained', 'Decorated', 'FieldFirst', 'FieldTyped', 'First', 'Later', 'Returned'].map((c) => `${c}::Worker::inner`)
    );
    expect(callersIn('Other::run', 'others-this.ts')).toEqual(['OwnToo::Worker::inner']);
    expect(callersIn('Svc::run', 'which-class.ts')).toEqual(['OnlyStatic::onClass::inner']);
    // `Worker(this: Worker)` says what its `this` is.
    expect(callersIn('Other::run', 'which-class.ts')).toEqual([
      'Host::Worker::inner',
      'HostBefore::Worker::inner',
      'HostBetween::Worker::inner',
      'HostField::Worker::inner',
      'Same::make::Same::go::inner',
    ]);
  });
});
