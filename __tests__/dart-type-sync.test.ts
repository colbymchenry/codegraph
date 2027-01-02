/**
 * A Dart call goes by types that other files declare, so an edit there can
 * change where it leads. A sync links those calls again and leaves the rest
 * alone: it compares what the edited file declares with what it declared
 * before (src/resolution/dart/declared.ts). Whatever the edit, the graph has
 * to be the one that a fresh index makes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ReferenceResolver } from '../src/resolution';
import { dartChange, dartDeclared } from '../src/resolution/dart/declared';

let root = '';
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-dart-type-sync-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function write(files: Record<string, string | null>): void {
  for (const [rel, text] of Object.entries(files)) {
    const at = path.join(root, rel);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    if (text === null) fs.rmSync(at); else fs.writeFileSync(at, text);
  }
}

/** Every link of the Dart files: from what, to what, how sure, and read from which files. */
function links(graph: CodeGraph): string[] {
  const out: string[] = [];
  for (const file of graph.getFiles()) {
    for (const node of graph.getNodesInFile(file.path)) {
      for (const e of graph.getOutgoingEdges(node.id)) {
        if (e.kind === 'contains') continue;
        const to = graph.getNode(e.target)!;
        out.push([e.kind, node.filePath, node.qualifiedName, e.line, '->', to.filePath, to.qualifiedName, e.metadata?.confidence, e.metadata?.typeFrom].join(' '));
      }
    }
  }
  return out.sort();
}
const called = (all: string[], from: string): string[] =>
  [...new Set(all.filter((l) => l.startsWith('calls ') && l.split(' ')[2] === from).map((l) => l.split(' -> ')[1]!.split(' ')[1]!))].sort();

const PETS = 'class Cat { void feed() {} }\nclass Dog { void feed() {} }\n';

/** Edit the project, sync, and give what it links then, which has to be what a fresh index links. */
async function edit(before: Record<string, string>, after: Record<string, string | null>, between?: () => void): Promise<{ was: string[]; now: string[] }> {
  write({ 'pubspec.yaml': 'name: app\nenvironment:\n  sdk: ^3.5.0\n', 'lib/pets.dart': PETS, ...before });
  let graph = await CodeGraph.init(root, { index: true });
  try {
    const was = links(graph);
    if (between) { graph.close(); between(); graph = await CodeGraph.open(root); }
    write(after);
    await graph.sync();
    const now = links(graph);
    graph.close();
    fs.rmSync(path.join(root, '.codegraph'), { recursive: true });
    graph = await CodeGraph.init(root, { index: true });
    expect(now).toEqual(links(graph));
    return { was, now };
  } finally {
    graph.close();
  }
}

describe('a sync links again the calls that an edit elsewhere bears on', () => {
  const home = `import 'pets.dart';\nCat pet() => Cat();\n`;
  const use = `import 'home.dart';\nvoid use() { pet().feed(); }\n`;

  it('when a function returns another type, or one of the SDK, and back', async () => {
    write({ 'pubspec.yaml': 'name: app\n', 'lib/pets.dart': PETS, 'lib/home.dart': home, 'lib/use.dart': use });
    const graph = await CodeGraph.init(root, { index: true });
    try {
      expect(called(links(graph), 'use')).toEqual(['Cat::feed', 'pet']);
      for (const [text, to] of [
        [`import 'pets.dart';\nDog pet() => Dog();\n`, ['Dog::feed', 'pet']],
        ['StringBuffer pet() => StringBuffer();\n', ['pet']],
        [home, ['Cat::feed', 'pet']],
      ] as const) {
        write({ 'lib/home.dart': text });
        await graph.sync();
        expect(called(links(graph), 'use')).toEqual(to);
      }
    } finally {
      graph.close();
    }
  });

  const dog = `import 'pets.dart';\nDog pet() => Dog();\n`;
  const cases: Array<[string, Record<string, string>, Record<string, string | null>, string[], string[]]> = [
    ['through what a third file makes of it',
      { 'lib/home.dart': home, 'lib/mid.dart': `import 'home.dart';\nfinal kept = pet();\nfinal again = kept;\n`, 'lib/use.dart': `import 'mid.dart';\nvoid use() { again.feed(); }\n` },
      { 'lib/home.dart': dog }, ['Cat::feed'], ['Dog::feed']],
    ['through a field of its own class that the function reads',
      { 'lib/home.dart': home, 'lib/use.dart': `import 'home.dart';\nclass Use { final own = pet(); void use() { own.feed(); } }\n` },
      { 'lib/home.dart': dog }, ['Cat::feed'], ['Dog::feed']],
    ['through a parameter whose type it is',
      { 'lib/home.dart': `import 'pets.dart';\ntypedef Pet = Cat;\n`, 'lib/use.dart': `import 'home.dart';\nvoid use(Pet p) { p.feed(); }\n` },
      { 'lib/home.dart': `import 'pets.dart';\ntypedef Pet = Dog;\n` }, ['Cat::feed'], ['Dog::feed']],
    ['through the type of a variable whose value does not name it',
      { 'lib/home.dart': `import 'pets.dart';\ntypedef Pet = Cat;\n`, 'lib/use.dart': `import 'home.dart';\nfinal List<void Function(Pet)> use = [(p) => p.feed()];\n` },
      { 'lib/home.dart': `import 'pets.dart';\ntypedef Pet = Dog;\n` }, ['Cat::feed'], ['Dog::feed']],
    ['through a class above, which the function does not name either',
      { 'lib/home.dart': `import 'pets.dart';\nclass Home extends Cat {}\n`, 'lib/use.dart': `import 'home.dart';\nclass Use { final home = Home(); void use() { home.feed(); } }\n` },
      { 'lib/home.dart': `import 'pets.dart';\nclass Home extends Dog {}\n` }, ['Cat::feed'], ['Dog::feed']],
    ['through an operator, which a use does not name',
      { 'lib/home.dart': `import 'pets.dart';\nclass Home { Cat operator [](int i) => Cat(); }\n`, 'lib/use.dart': `import 'home.dart';\nvoid use(Home h) { h[0].feed(); }\n` },
      { 'lib/home.dart': `import 'pets.dart';\nclass Home { Dog operator [](int i) => Dog(); }\n` }, ['Cat::feed'], ['Dog::feed']],
    ['through an operator of a third file that is what the changed name makes it',
      { 'lib/home.dart': `import 'pets.dart';\ntypedef Pet = Cat;\n`, 'lib/mid.dart': `import 'home.dart';\nclass Home { Pet operator [](int i) => throw i; }\n`, 'lib/use.dart': `import 'mid.dart';\nvoid use(Home h) { h[0].feed(); }\n` },
      { 'lib/home.dart': `import 'pets.dart';\ntypedef Pet = Dog;\n` }, ['Cat::feed'], ['Dog::feed']],
    ['through a constructor that sets a field',
      { 'lib/home.dart': `import 'pets.dart';\nclass Home<T> { Home(this.pet); final T pet; }\nfinal home = Home(Cat());\n`, 'lib/use.dart': `import 'home.dart';\nvoid use() { home.pet.feed(); }\n` },
      { 'lib/home.dart': `import 'pets.dart';\nclass Home<T> { Home(this.pet); final T pet; }\nfinal home = Home(Dog());\n` }, ['Cat::feed'], ['Dog::feed']],
    ['when a call that left the project stays in it now',
      { 'lib/home.dart': `import 'pets.dart';\nclass Home { StringBuffer pet() => StringBuffer(); }\n`, 'lib/use.dart': `import 'home.dart';\nvoid use(Home h) { h.pet().feed(); }\n` },
      { 'lib/home.dart': `import 'pets.dart';\nclass Home { Cat pet() => Cat(); }\n` }, ['Home::pet'], ['Cat::feed', 'Home::pet']],
    ['when a call that was a guess leaves the project',
      { 'lib/home.dart': `import 'pets.dart';\nclass Tree { void grow() {} }\ndynamic pet() => Tree();\n`, 'lib/use.dart': `import 'home.dart';\nvoid use() { final p = pet(); p.grow(); }\n` },
      { 'lib/home.dart': `import 'pets.dart';\nclass Tree { void grow() {} }\nString pet() => '';\n` }, ['Tree::grow', 'pet'], ['pet']],
    ['when the type comes from another file now, though it is the same',
      { 'lib/home.dart': home, 'lib/names.dart': `import 'pets.dart';\ntypedef Pet = Cat;\n`, 'lib/use.dart': use },
      { 'lib/home.dart': `import 'names.dart';\nPet pet() => Pet();\n` }, ['Cat::feed', 'pet'], ['Cat::feed', 'pet']],
    ['when a name that a guess goes by is declared',
      { 'lib/home.dart': 'class Tree {}\n', 'lib/use.dart': `import 'home.dart';\nvoid use(found) { found.grow(); }\n` },
      { 'lib/home.dart': 'class Tree { void grow() {} }\n' }, [], ['Tree::grow']],
    ['when the file is gone',
      { 'lib/a.dart': home, 'lib/home.dart': `export 'a.dart';\n`, 'lib/use.dart': `import 'home.dart';\nvoid use() { pet().feed(); }\nvoid other() {}\n` },
      { 'lib/a.dart': null, 'lib/home.dart': dog }, ['Cat::feed', 'pet'], ['Dog::feed', 'pet']],
  ];
  for (const [name, before, after, was, now] of cases) {
    it(name, async () => {
      const got = await edit(before, after);
      expect(called(got.was, got.was.some((l) => l.includes(' Use::use ')) ? 'Use::use' : 'use')).toEqual(was);
      expect(called(got.now, got.was.some((l) => l.includes(' Use::use ')) ? 'Use::use' : 'use')).toEqual(now);
    });
  }

  it('in an index that was made before the declarations were kept', async () => {
    const { now } = await edit({ 'lib/home.dart': home, 'lib/use.dart': use }, { 'lib/home.dart': dog }, () => {
      const { db } = createDatabase(path.join(root, '.codegraph', 'codegraph.db'));
      expect(db.prepare(`DELETE FROM project_metadata WHERE key LIKE 'dart_declared:%'`).run().changes).toBeGreaterThan(0);
      db.close();
    });
    expect(called(now, 'use')).toEqual(['Dog::feed', 'pet']);
  });
});

describe('a call that led nowhere', () => {
  const app = { 'lib/app.dart': `import 'pets.dart';\nimport 'package:zoo/zoo.dart';\nvoid visit(Lion l) { l.feed(); }\n` };
  /** What an edit of `feed` has the sync try again. */
  async function retried(to: string): Promise<string[]> {
    const tried = vi.spyOn(ReferenceResolver.prototype, 'resolveAndPersistListYielding');
    try {
      await edit(app, { 'lib/pets.dart': PETS.replace('void feed() {}', to) }, () => tried.mockClear());
      return tried.mock.calls.flatMap(([refs]) => refs.map((r) => r.referenceName));
    } finally { tried.mockRestore(); }
  }
  it('is left alone when nothing it names was declared otherwise', async () => {
    expect(await retried('void feed() { print(1); }')).not.toContain('l.feed');
  });
  it('is tried again when something was', async () => {
    expect(await retried('int feed() => 1;')).toContain('l.feed');
  });
});

describe('what an edit of a Dart file changes for others', () => {
  const src = `import 'a.dart';
class Box extends Base {
  Box(this.size, {int? depth});
  final Size size;
  double get area => size.width * size.height;
  late final half = size / 2;
  void draw() { paint(size); }
  Size operator +(Box other) => size;
}
int depth = 3;
`;
  const change = (from: string, to: string, first = (s: string) => s): unknown => {
    expect(src).toContain(from);
    const c = dartChange(dartDeclared(first(src)), first(src).replace(from, to));
    return c instanceof Set ? [...c].sort() : c;
  };

  it('is nothing where only the code inside a function did', () => {
    expect(change('paint(size);', 'paint(size); // again\n print(size);')).toBeNull();
    expect(change('size.width * size.height', 'size.height * size.width')).toBeNull();
    expect(change(`  void draw`, `\n\n  /// Draws.\n  void draw`)).toBeNull();
  });
  it('is what was declared otherwise, and what is made of that', () => {
    expect(change('void draw()', 'int draw()')).toEqual(['draw']);
    expect(change('void draw()', 'void redraw() {} void draw()')).toEqual(['redraw']);
    expect(change('late final half = size / 2', 'late final half = depth')).toEqual(['half']);
    expect(change('final Size size', 'final Size2 size', (s) => s.replace(/.*operator.*\n/, ''))).toEqual(['Box', 'half', 'size']);
    // The parameter `depth` is another thing of that name.
    expect(change('int depth = 3', 'num depth = 3')).toEqual(['depth']);
  });
  it('is anything where that can not be told by a name', () => {
    expect(change('extends Base', 'extends Other')).toBe('all');
    expect(change(`import 'a.dart'`, `import 'b.dart'`)).toBe('all');
    expect(change('Size operator', 'Box operator')).toBe('all');
    // The operator takes a `Box`, which is made otherwise now.
    expect(change('final Size size', 'final Size2 size')).toBe('all');
    expect(dartChange(null, src)).toBe('all');
    expect(dartChange(dartDeclared(src), null)).toBe('all');
  });
});
