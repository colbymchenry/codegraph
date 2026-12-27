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
  passedObject(use: (o: object) => void) { const inner = () => { use({ svc: new Other(), load() { if (1) { this.svc.run('1'); } } }); }; return inner(); }
  passedGetter(use: (o: object) => void) { const inner = () => { use({ svc: new Other(), get load() { return this.svc.run('1'); } }); }; return inner(); }
  classExpression() { const inner = () => class extends Object { svc = new Other(); load = () => { this.svc.run('1'); }; }; return inner(); }
}
`);
  w('view.tsx', `import { Svc } from './svc';
export class View {
  constructor(private readonly svc: Svc) {}
  render() {
    const row = (x: string) => <li class="row">{x} is {this.svc.run(x)}</li>;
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
      'A::callback::inner',
      'A::element::inner',
      'A::field::inner',
      'A::inLiteral::o::load::inner',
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
  });
});
