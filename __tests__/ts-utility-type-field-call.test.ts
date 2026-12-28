/**
 * A call through a class field whose type is a utility type over a class,
 * `svc: Pick<Svc, 'run'>`, or an alias of one, links to that class's method.
 *
 * The field's type was read by its leading name, `Pick`, which no class of the
 * project is named, so the call linked to nothing. A missing link is better than
 * a wrong one: every shape but those recognised stays unlinked.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const roots: string[] = [];
const graphs: CodeGraph[] = [];
afterEach(() => {
  for (const cg of graphs.splice(0)) cg.close();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
}

async function indexProject(files: Record<string, string>): Promise<{ cg: CodeGraph; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-utility-field-'));
  roots.push(root);
  write(root, files);
  const cg = await CodeGraph.init(root, { index: true });
  graphs.push(cg);
  return { cg, root };
}

/** What the methods of each class call, by the class's name: `<file>:<qualified name>` of each target. */
function callsByClass(cg: CodeGraph, file: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const n of cg.getNodesInFile(file)) {
    if (n.kind === 'class') out[n.name] ??= [];
    if (n.kind !== 'method') continue;
    const owner = n.qualifiedName.split('::').at(-2)!;
    for (const e of cg.getOutgoingEdges(n.id)) {
      if (e.kind !== 'calls') continue;
      const target = cg.getNode(e.target)!;
      (out[owner] ??= []).push(`${target.filePath}:${target.qualifiedName}`);
    }
  }
  return out;
}

const SVC = `export class Base { inherited() {} }
export class Svc extends Base { run(x?: string) { return x; } stop() {} }
export class Other { run() {} stop() {} }
export class Repo<T> { find(x?: T) { return x; } }
export interface Port { send(): void }
`;
const RUN = 'svc.ts:Svc::run';

/** A class for each type, whose field is of it, calling \`this.svc.<method>()\`. */
function holders(types: Record<string, string>, method = 'run'): string {
  return Object.entries(types)
    .map(([name, type]) => `export class ${name} {\n  constructor(private readonly svc: ${type}) {}\n  go() { return this.svc.${method}(); }\n}\n`)
    .join('');
}

async function expectAll(source: string, types: Record<string, string>, want: string[], method = 'run', more: Record<string, string> = {}): Promise<void> {
  const { cg } = await indexProject({ 'svc.ts': SVC, 'use.ts': source + holders(types, method), ...more });
  const got = callsByClass(cg, 'use.ts');
  for (const name of Object.keys(types)) expect(got[name], `${name}: ${types[name]}`).toEqual(want);
}

const IMPORT = "import { Svc, Other, Repo, Port } from './svc';\n";

describe('a call through a field typed by a utility type', () => {
  it('links to the method of the class the type keeps it from', async () => {
    await expectAll(IMPORT, {
      Picked: "Pick<Svc, 'run'>",
      PickedTwo: "Pick<Svc, 'stop' | 'run'>",
      Omitted: "Omit<Svc, 'stop'>",
      Part: 'Partial<Svc>',
      Whole: 'Required<Svc>',
      Frozen: 'Readonly<Svc>',
      Nested: "Readonly<Partial<Pick<Omit<Svc, 'stop'>, 'run'>>>",
      Nullable: "Pick<Svc, 'run'> | null | undefined",
      InParens: "Partial<(Pick<Svc, 'run'>)>",
      Both: "Pick<Svc, 'run'> & Partial<Pick<Svc, 'stop'>>",
      WithItself: 'Readonly<Svc> & Svc',
    }, [RUN]);
  });

  it('links the same through an alias, declared in the file or imported, under its name or another', async () => {
    const aliases = `import { Svc } from './svc';
export type Narrow = Pick<Svc, 'run'>;
export type Mixed = Pick<Svc, 'run'> & Partial<Pick<Svc, 'stop'>>;
export type Again = Narrow;
export type Over = Partial<Again> | null;
`;
    const types = { A: 'Narrow', B: 'Mixed', C: 'Again', D: 'Over', E: 'Readonly<Narrow>', F: 'Narrow | undefined', G: 'Narrow & Pick<Mixed, "stop">' };
    await expectAll(aliases, types, [RUN]);
    await expectAll("import { Svc } from './svc';\nimport type { Narrow, Mixed, Again, Over } from './types';\n", types, [RUN], 'run', { 'types.ts': aliases });
    await expectAll("import type { Narrow as Slim } from './barrel';\nimport * as t from './types';\n", { A: 'Slim', B: 't.Mixed' }, [RUN], 'run', {
      'types.ts': aliases,
      'barrel.ts': "export * from './types';\n",
    });
  });

  it('reads a property, a private name, a generic class, an interface and an inherited method', async () => {
    const { cg } = await indexProject({
      'svc.ts': SVC,
      'use.ts': `${IMPORT}export class Prop { private svc?: Pick<Svc, 'run'>; go() { return this.svc?.run(); } }
export class Hidden { #svc!: Pick<Svc, 'run'>; go() { return this.#svc.run(); } }
export class Generic { constructor(private svc: Pick<Repo<{ id: string }>, 'find'>) {} go() { this.svc.find(); } }
export class Iface { constructor(protected svc: Readonly<Port>) {} go() { this.svc.send(); } }
export class Inherits { constructor(public svc: Pick<Svc, 'inherited'>) {} go() { this.svc.inherited(); } }
`,
    });
    expect(callsByClass(cg, 'use.ts')).toEqual({
      Prop: [RUN], Hidden: [RUN], Generic: ['svc.ts:Repo::find'], Iface: ['svc.ts:Port::send'], Inherits: ['svc.ts:Base::inherited'],
    });
  });

  it('reads the type past comments, line breaks, trailing commas, decorators and brackets in strings', async () => {
    await expectAll(IMPORT, {
      Lines: "Pick<\n    Svc, // the > service\n    /* 'stop', */\n    | 'run'\n    | 'stop',\n  >",
      Keys: "Pick<Svc, 'a<b' | \"c>,d\" | 'run'>",
      OmitKeys: "Omit<Svc, 'a>' | '(' | 'stop'>",
    }, [RUN]);
    const { cg } = await indexProject({
      'svc.ts': SVC,
      'use.ts': `${IMPORT}export class A {
  constructor(
    @Inject('),(') private readonly other: Map<string, Other>,
    @Inject(forwardRef(() => Svc)) private readonly svc: Pick<Svc, 'run'>, // private svc: Other
    private readonly last: Other = make<Other>({ svc: 1 }),
  ) {}
  go() { return this.svc.run(); }
}
`,
    });
    expect(callsByClass(cg, 'use.ts').A).toEqual([RUN]);
  });

  it('links nothing for a method the type does not keep', async () => {
    await expectAll(IMPORT, {
      Picked: "Pick<Svc, 'run'>",
      Omitted: "Omit<Svc, 'run' | 'stop'>",
      Nested: "Pick<Partial<Omit<Svc, 'stop'>>, 'stop' | 'run'>",
      Both: "Pick<Svc, 'run'> & Omit<Svc, 'stop'>",
    }, [], 'stop');
  });

  it('links nothing for any other type', async () => {
    const source = `${IMPORT}type Either = Pick<Svc, 'run'> | Pick<Other, 'run'>;
type Mix = Pick<Svc, 'run'> & Pick<Other, 'stop'>;
type Mapped = { [K in keyof Svc]: Svc[K] };
type Cond<T> = T extends string ? Pick<Svc, 'run'> : Pick<Other, 'run'>;
type Keep<T> = Pick<T, 'run'>;
type Narrow = Pick<Svc, 'run'>;
type CycleA = Pick<CycleB, 'run'>;
type CycleB = Pick<CycleA, 'run'>;
type Self = Partial<Self>;
type Key = 'run';
declare const svc: Svc;
`;
    await expectAll(source, {
      A: 'Either', B: 'Mix', C: 'Mapped', D: 'Cond<string>', E: 'Keep<Svc>', F: 'CycleA', G: 'Self',
      H: "Pick<Svc, 'run'> | Other", I: "Pick<Svc, 'run'> & Other", J: 'Narrow | Other', K: 'Narrow & Other',
      L: 'Narrow[]', M: "Narrow['run']", N: 'Partial<Svc>[]', O: 'Record<string, Svc>', P: 'ReturnType<Svc>',
      Q: 'InstanceType<typeof Svc>', R: 'Readonly<typeof svc>', S: 'Pick<Svc, Key>', T: 'Pick<Svc, keyof Svc>',
      U: 'Pick<Svc | Other, "run">', V: 'Partial<Svc[]>', W: 'Partial<Record<string, Svc>>', X: '() => Partial<Svc>',
      Y: "Narrow extends Svc ? Narrow : Other", Z: "Pick<Svc, `run`>",
    }, []);
  });

  it("leaves a project's own type of a utility type's name to be read as before", async () => {
    const own = 'export class Pick<T, K> { a?: T; b?: K; }\nexport type Partial<T> = { value: T };\n';
    const types = { A: "Pick<Svc, 'run'>", B: 'Partial<Svc>' };
    await expectAll(IMPORT + own, types, []);
    await expectAll(`${IMPORT}import { Pick, Partial } from './own';\n`, types, [], 'run', { 'own.ts': own });
    await expectAll(`${IMPORT}import type { Shape as Pick, Partial } from 'elsewhere';\n`, types, []);
    await expectAll(`${IMPORT}import Pick = Lib.Pick;\nimport /* its */ Partial = Lib.Partial;\n`, types, []);
    // One that is itself made of utility types is read for what it is.
    await expectAll(`${IMPORT}type Pick<T, K> = Readonly<Other>;\n`, { A: "Pick<Svc, 'run'>" }, ['svc.ts:Other::run']);
    // Another file's is not this one's.
    await expectAll(IMPORT, types, [RUN], 'run', { 'own.ts': own.replace('a?: T;', 'run() {}') });
  });

  it('reads the declaration of the field, not another of its name', async () => {
    const { cg } = await indexProject({
      'svc.ts': SVC,
      'use.ts': `${IMPORT}export class Param { go(svc: Pick<Svc, 'run'>) { return svc && this.svc.run(); } private svc: Repo<string>; }
export class Unmodified { constructor(svc: Pick<Svc, 'run'>) {} go() { return this.svc.run(); } }
export class Static { static svc: Pick<Svc, 'run'>; go() { return this.svc.run(); } }
export class Bound<Svc> { constructor(private svc: Pick<Svc, 'run'>) {} go() { return this.svc.run(); } }
export class Commented</* its own */ Svc extends { run(): void }> { constructor(private svc: Pick<Svc, 'run'>) {} go() { return this.svc.run(); } }
export class Quoted<T extends '>', Svc extends { run(): void }> { constructor(private svc: Pick<Svc, 'run'>) {} go() { return this.svc.run(); } }
type Narrow<in out Svc extends { run(): void }> = Pick<Svc, 'run'>;
export class Varied { constructor(private svc: Narrow<Other>) {} go() { return this.svc.run(); } }
export class Bounded<const T extends Svc = Svc> { constructor(private svc: Pick<Svc, 'run'>) {} go() { return this.svc.run(); } }
export class Parent { protected svc: Pick<Svc, 'run'>; }
export class Child extends Parent { svc = { run() {} }; go() { return this.svc.run(); } }
export function scope() {
  type Svc = Repo<string>;
  class Inner { private svc: Partial<Svc>; go() { return this.svc.run(); } }
  return Inner;
}
export class Twin { private svc: Partial<Svc>; }
export function other() {
  class Twin { private svc: Repo<string>; go() { return this.svc.run(); } }
  return Twin;
}
`,
    });
    expect(callsByClass(cg, 'use.ts')).toEqual({ Param: [], Unmodified: [], Static: [], Bound: [], Commented: [], Quoted: [], Varied: [], Bounded: [RUN], Parent: [], Child: [], Inner: [], Twin: [] });
  });

  it('follows the import between two classes of one name', async () => {
    const two = 'export class Svc { run() {} }\n';
    const { cg } = await indexProject({
      'one/svc.ts': two,
      'two/svc.ts': two,
      'two/types.ts': "import { Svc } from './svc';\nexport type Narrow = Pick<Svc, 'run'>;\n",
      'one/use.ts': `import { Svc } from '../two/svc';\nimport { Narrow } from '../two/types';\n${holders({ A: "Pick<Svc, 'run'>", B: 'Narrow' })}`,
    });
    expect(callsByClass(cg, 'one/use.ts')).toEqual({ A: ['two/svc.ts:Svc::run'], B: ['two/svc.ts:Svc::run'] });
  });

  it('links nothing for a class it cannot tell from another, or a static method', async () => {
    const two = 'namespace Local { export class Svc { run() {} } }\nexport class Svc { run() {} }\n';
    await expectAll(two, { A: 'Partial<Svc>' }, []);
    await expectAll("import { Svc } from './two';\n", { A: 'Partial<Svc>' }, [], 'run', { 'two.ts': two });
    await expectAll("import { Svc } from './two';\n", { A: 'Partial<Svc>' }, [], 'run', {
      'two.ts': 'class Base { run() {} }\nexport class Svc extends Base { static run() {} }\n',
    });
    await expectAll('namespace Lib { export class Svc { run() {} } }\nimport Svc = Elsewhere.Svc;\n', { A: 'Partial<Svc>' }, []);
  });

  it('links after a sync as a fresh index does, when a barrel or the class changes', async () => {
    const alias = (of: string) => `import { ${of} } from './svc';\nexport type Narrow = Pick<${of}, 'run'>;\n`;
    const barrel = await indexProject({
      'svc.ts': SVC, 'one.ts': alias('Svc'), 'two.ts': alias('Other'),
      'barrel.ts': "export { Narrow } from './one';\n",
      'outer.ts': "export { Narrow } from './barrel';\n",
      'use.ts': `import { Narrow } from './barrel';\n${holders({ A: 'Narrow' })}`,
      'far.ts': `import { Narrow } from './outer';\n${holders({ B: 'Narrow' })}`,
    });
    expect(callsByClass(barrel.cg, 'use.ts').A).toEqual([RUN]);
    // Behind a second barrel, whose change a sync wouldn't see.
    expect(callsByClass(barrel.cg, 'far.ts').B).toEqual([]);
    write(barrel.root, { 'barrel.ts': "export { Narrow } from './two';\n" });
    await barrel.cg.sync();
    expect(callsByClass(barrel.cg, 'use.ts').A).toEqual(['svc.ts:Other::run']);

    // The barrel leads to the alias's file, but for another name.
    const barrels = {
      Named: "export { Narrow } from './behind';\nexport { foo } from './one';\n",
      Starred: "export * from './behind';\nexport { foo } from './one';\n",
      Imported: "import { Narrow } from './behind';\nexport { Narrow };\nexport * from './one';\n",
      Renaming: "export * from './renamed';\nexport * from './hidden';\n",
      Direct: "export { Narrow } from './one';\nexport * from './behind';\n",
      Stars: "export * from './svc';\nexport * from './one';\n",
    };
    const several = await indexProject({
      'svc.ts': SVC, 'one.ts': alias('Svc') + 'export const foo = 1;\n',
      'hidden.ts': "import { Svc } from './svc';\ntype Narrow = Pick<Svc, 'run'>;\nexport { Narrow as Shown };\n",
      'behind.ts': "export { Narrow } from './one';\n",
      ...Object.fromEntries(Object.entries(barrels).flatMap(([name, text]) => [
        [`${name}/index.ts`, text.replaceAll("'./", "'../")],
        [`${name}/use.ts`, `import { Narrow } from './index';\n${holders({ [name]: 'Narrow' })}`],
      ])),
      'renamed.ts': "export { Shown as Narrow } from './hidden';\n",
    });
    for (const name of Object.keys(barrels)) {
      expect(callsByClass(several.cg, `${name}/use.ts`)[name], name).toEqual(name === 'Direct' || name === 'Stars' ? [RUN] : []);
    }

    const own = (body: string) => `export class Base { run() {} }\nexport class Svc extends Base { ${body} }\n`;
    const { cg, root } = await indexProject({ 'svc.ts': own('stop() {}'), 'use.ts': `import { Svc } from './svc';\n${holders({ A: 'Partial<Svc>' })}` });
    expect(callsByClass(cg, 'use.ts').A).toEqual(['svc.ts:Base::run']);
    write(root, { 'svc.ts': own('stop() {} run() {}') });
    await cg.sync();
    expect(callsByClass(cg, 'use.ts').A).toEqual([RUN]);
  });

  it("reads a constructor's parameters once, however many of its fields are called", async () => {
    const n = 40;
    const list = (f: (i: number) => string, by: string) => Array.from({ length: n }, (_, i) => f(i)).join(by);
    const match = vi.spyOn(String.prototype, 'match');
    const { cg } = await indexProject({
      'svc.ts': SVC,
      'use.ts': `${IMPORT}export class Wide {\n  constructor(${list((i) => `private s${i}: Pick<Svc, 'run'>`, ', ')}) {}\n${list((i) => `  go${i}() { this.s${i}.run(); }`, '\n')}\n}\n`,
    });
    const reads = match.mock.contexts.filter((text) => String(text).startsWith("(private s0: Pick<Svc, 'run'>")).length;
    match.mockRestore();
    expect(callsByClass(cg, 'use.ts').Wide).toEqual(Array(n).fill(RUN));
    expect(reads).toBe(1);
  });

  it('is read again when a sync changes the alias in another file', async () => {
    const { cg, root } = await indexProject({
      'svc.ts': SVC,
      'types.ts': "import { Svc, Other } from './svc';\nexport type Narrow = Pick<Svc, 'run'>;\n",
      'use.ts': `import { Narrow } from './types';\n${holders({ A: 'Narrow' })}`,
    });
    expect(callsByClass(cg, 'use.ts').A).toEqual([RUN]);
    write(root, { 'types.ts': "import { Svc, Other } from './svc';\nexport type Narrow = Pick<Other, 'run'>;\n" });
    await cg.sync();
    expect(callsByClass(cg, 'use.ts').A).toEqual(['svc.ts:Other::run']);
  });
});
