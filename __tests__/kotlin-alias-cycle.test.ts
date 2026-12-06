/**
 * Kotlin: a property's initializer is read where it is written, and aliases
 * are followed three deep on every path (#3527).
 *
 * A receiver bound as an alias (`val prefs = _prefs`) is typed as the value
 * it names. Followed from a local, the count of aliases was kept; followed
 * through a property (`private val _prefs = prefs`), it started again at
 * zero, and the property's initializer was read from the call site, with the
 * calling method's locals in scope. So the ordinary backing-property pattern
 *
 *     class User(prefs: Prefs) {
 *         private val _prefs = prefs
 *         fun work(): Int {
 *             val prefs = _prefs
 *             return prefs.method()
 *         }
 *     }
 *
 * read the local as the property and the property as the local without end,
 * and one such call ended the whole index build with "Maximum call stack size
 * exceeded".
 *
 * Read on its own line, an initializer sees what code outside any function
 * sees: its class's constructor parameters and the properties above it, the
 * classes around that class, and the file's top level. Not a parameter or a
 * local of a method written above it, nor another class's.
 *
 * Every project here has two interfaces declaring `method`, and but for the
 * issue's own file no receiver is named after either, so a call linked to
 * `Prefs::method` is one whose receiver was typed, never a guess by name.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const TYPES = `interface Prefs {
    fun method(): Int
}

interface Other {
    fun method(): Int
}
`;

describe.each(['default', 'wasm'])('Kotlin aliases through a property (%s)', (backend) => {
  const roots: string[] = [];
  const graphs: CodeGraph[] = [];
  let kernel: string | undefined;

  beforeAll(() => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
  });

  afterAll(() => {
    for (const cg of graphs) cg.close();
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  /** A project of `Types.kt` and the given files, indexed. Throws if indexing does. */
  async function project(files: Record<string, string>): Promise<CodeGraph> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-kotlin-alias-cycle-'));
    roots.push(root);
    for (const [rel, content] of Object.entries({ 'Types.kt': TYPES, ...files })) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    const cg = await CodeGraph.init(root, { index: true });
    graphs.push(cg);
    return cg;
  }

  /**
   * The methods that `name` calls, sorted: a function or a method, or, for
   * code outside any function, the property or the class it belongs to.
   */
  function calls(cg: CodeGraph, name: string): string[] {
    const from = (['function', 'method', 'constant', 'field', 'variable', 'class'] as const)
      .flatMap((kind) => cg.getNodesByKind(kind))
      .find((n) => n.name === name);
    expect(from, name).toBeDefined();
    return cg
      .getOutgoingEdges(from!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => cg.getNode(e.target)!.qualifiedName)
      .sort();
  }

  describe('a local named as what its backing property holds', () => {
    it("indexes the issue's file", async () => {
      const cg = await project({
        'User.kt': `class User(
    prefs: Prefs,
) {
    private val _prefs = prefs

    fun work(): Int {
        val prefs = _prefs
        return prefs.method()
    }
}
`,
      });
      expect(calls(cg, 'work')).toEqual(['Prefs::method']);
    });

    it('types the call by the constructor parameter', async () => {
      const cg = await project({
        'User.kt': `class User(
    item: Prefs,
) {
    private val _item = item

    fun work(): Int {
        val item = _item
        return item.method()
    }
}
`,
      });
      expect(calls(cg, 'work')).toEqual(['Prefs::method']);
    });

    it('through a local of another name, or none', async () => {
      const cg = await project({
        'User.kt': `class User(
    item: Prefs,
) {
    private val _item = item

    fun renamed(): Int {
        val local = _item
        return local.method()
    }

    fun direct(): Int {
        return _item.method()
    }
}
`,
      });
      expect(calls(cg, 'renamed')).toEqual(['Prefs::method']);
      expect(calls(cg, 'direct')).toEqual(['Prefs::method']);
    });

    it('with the property written below the method', async () => {
      const cg = await project({
        'User.kt': `class User(
    item: Prefs,
) {
    fun work(): Int {
        val item = _item
        return item.method()
    }

    private val _item = item
}
`,
      });
      expect(calls(cg, 'work')).toEqual(['Prefs::method']);
    });

    it('read through `?: return` and `!!`', async () => {
      const cg = await project({
        'User.kt': `class User(
    item: Prefs?,
) {
    private var _item = item

    fun work(): Int {
        val item = _item ?: return 0
        return item.method()
    }

    fun sure(): Int {
        val item = _item!!
        return item.method()
    }
}
`,
      });
      expect(calls(cg, 'work')).toEqual(['Prefs::method']);
      expect(calls(cg, 'sure')).toEqual(['Prefs::method']);
    });

    it('through two properties in a row', async () => {
      const cg = await project({
        'User.kt': `class User(
    item: Prefs,
) {
    private val first = item
    private val second = first

    fun work(): Int {
        val item = second
        return item.method()
    }
}
`,
      });
      expect(calls(cg, 'work')).toEqual(['Prefs::method']);
    });

    it('in an object expression, whose code sees the class around it', async () => {
      const cg = await project({
        'Outer.kt': `class Outer(
    cb: Prefs,
) {
    private val _cb = cb

    val listener = object : Runnable {
        override fun run() {
            val cb = _cb
            cb.method()
        }
    }
}
`,
      });
      expect(calls(cg, 'run')).toEqual(['Prefs::method']);
    });

    it('declared by a superclass, in the same file or another', async () => {
      const cg = await project({
        'Base.kt': `open class Base(
    item: Prefs,
) {
    protected val _item = item
}
`,
        'Child.kt': `class Child(p: Prefs) : Base(p) {
    fun work(): Int {
        val item = _item
        return item.method()
    }
}
`,
        'Both.kt': `class Lower(p: Prefs) : Upper(p) {
    fun lower(): Int {
        val held = _held
        return held.method()
    }
}

open class Upper(
    held: Prefs,
) {
    protected val _held = held
}
`,
      });
      expect(calls(cg, 'work')).toEqual(['Prefs::method']);
      expect(calls(cg, 'lower')).toEqual(['Prefs::method']);
    });
  });

  describe('names that only name each other', () => {
    it('indexes a local and a property with no type between them, and links nothing', async () => {
      const cg = await project({
        'User.kt': `class User {
    private val _item = item

    fun work(): Int {
        val item = _item
        return item.method()
    }
}
`,
      });
      expect(calls(cg, 'work')).toEqual([]);
    });

    it('indexes two properties, and two in an object expression', async () => {
      const cg = await project({
        'Loop.kt': `class Loop {
    private val a = b
    private val b = a

    fun run(): Int {
        return a.method()
    }

    val listener = object : Runnable {
        private val c = d
        private val d = c
        override fun inside() {
            val d = c
            d.method()
        }
    }
}
`,
      });
      expect(calls(cg, 'run')).toEqual([]);
      expect(calls(cg, 'inside')).toEqual([]);
    });

    it('indexes two locals, and four aliases in a row', async () => {
      const cg = await project({
        'Locals.kt': `fun locals(): Int {
    val a = b
    val b = a
    return a.method()
}

class Chain(
    start: Prefs,
) {
    private val one = start
    private val two = one
    private val three = two
    private val four = three

    fun far(): Int {
        return four.method()
    }

    fun near(): Int {
        return three.method()
    }
}
`,
      });
      expect(calls(cg, 'locals')).toEqual([]);
      // Three aliases are followed, a fourth is not.
      expect(calls(cg, 'near')).toEqual(['Prefs::method']);
      expect(calls(cg, 'far')).toEqual([]);
    });
  });

  describe('an alias is read where it is written', () => {
    it("does not take a property's initializer for a local of the calling method", async () => {
      const cg = await project({
        'User.kt': `class User(
    item: Prefs,
) {
    private val held = item

    fun work(item: Other): Int {
        return held.method() + item.method()
    }

    fun shadowed(swap: Other): Int {
        val item = swap
        return held.method() + item.method()
    }
}
`,
      });
      expect(calls(cg, 'work')).toEqual(['Other::method', 'Prefs::method']);
      expect(calls(cg, 'shadowed')).toEqual(['Other::method', 'Prefs::method']);
    });

    it('nor for a local of a method written above the property', async () => {
      const cg = await project({
        'User.kt': `class User(
    item: Prefs,
) {
    fun first(swap: Other): Int {
        val item = swap
        return item.method()
    }

    private val held = item

    fun second(): Int {
        return held.method()
    }
}
`,
      });
      expect(calls(cg, 'first')).toEqual(['Other::method']);
      expect(calls(cg, 'second')).toEqual(['Prefs::method']);
    });

    it('nor for a parameter of a method written above the property', async () => {
      const cg = await project({
        'User.kt': `class User(
    item: Prefs,
) {
    fun first(item: Other): Int {
        return item.method()
    }

    private val held = item

    fun second(): Int {
        return held.method()
    }
}

class Bare {
    fun third(item: Other): Int {
        return item.method()
    }

    private val held = item

    fun fourth(): Int {
        return held.method()
    }
}
`,
      });
      expect(calls(cg, 'first')).toEqual(['Other::method']);
      expect(calls(cg, 'second')).toEqual(['Prefs::method']);
      expect(calls(cg, 'third')).toEqual(['Other::method']);
      // Nothing in `Bare` says what `item` is.
      expect(calls(cg, 'fourth')).toEqual([]);
    });

    it("nor for another class's constructor parameter or property", async () => {
      const cg = await project({
        'User.kt': `class Before(private val item: Other) {
    val kept: Other = item
    fun before(): Int = item.method()
}

class User(item: Prefs) {
    private val held = item
    fun second(): Int = held.method()
}

class Bare {
    private val held = item
    private val again = kept
    fun fourth(): Int = held.method() + again.method()
}
`,
      });
      expect(calls(cg, 'before')).toEqual(['Other::method']);
      expect(calls(cg, 'second')).toEqual(['Prefs::method']);
      expect(calls(cg, 'fourth')).toEqual([]);
    });

    it('nor a local alias for a local declared after it', async () => {
      const cg = await project({
        'User.kt': `class User(
    private val item: Prefs,
) {
    fun work(swap: Other): Int {
        val held = item
        val item = swap
        return held.method()
    }
}
`,
      });
      expect(calls(cg, 'work')).toEqual(['Prefs::method']);
    });

    it('takes it from the class around an inner class, and from a top-level property', async () => {
      const cg = await project({
        'User.kt': `val shared: Prefs = make()

class Outer(item: Prefs) {
    inner class In {
        private val held = item
        fun inner(): Int = held.method()
    }
}

class User {
    private val held = shared
    fun top(): Int = held.method()
}
`,
      });
      expect(calls(cg, 'inner')).toEqual(['Prefs::method']);
      expect(calls(cg, 'top')).toEqual(['Prefs::method']);
    });
  });

  describe('code outside any function', () => {
    it('reads a receiver from its own class, not from a method written above it', async () => {
      const cg = await project({
        'User.kt': `class User(item: Prefs) {
    fun first(item: Other): Int = item.method()
    val now = item.method()
}

class Bare {
    fun second(item: Other): Int = item.method()
    val later = item.method()
}
`,
      });
      expect(calls(cg, 'first')).toEqual(['Other::method']);
      expect(calls(cg, 'now')).toEqual(['Prefs::method']);
      expect(calls(cg, 'second')).toEqual(['Other::method']);
      expect(calls(cg, 'later')).toEqual([]);
    });

    it("still reads a lambda's typed parameter, and an initializer block's local", async () => {
      const cg = await project({
        'User.kt': `class User(item: Prefs) {
    val handler = { ws: Prefs ->
        val w = ws
        w.method()
    }
    val direct = { ws: Other -> ws.method() }
}

class Block(item: Prefs) {
    private val held: Prefs
    init {
        val local = item
        held = local
        local.method()
    }
}
`,
      });
      expect(calls(cg, 'handler')).toEqual(['Prefs::method']);
      expect(calls(cg, 'direct')).toEqual(['Other::method']);
      expect(calls(cg, 'Block')).toEqual(['Prefs::method']);
    });
  });

  describe('what worked before', () => {
    it('still types a local alias of a typed property and of a constructor property', async () => {
      const cg = await project({
        'User.kt': `class Typed(
    item: Prefs,
) {
    private val _item: Prefs = item

    fun typed(): Int {
        val item = _item
        return item.method()
    }
}

class Held(
    private val item: Prefs,
) {
    private val _item = item

    fun held(): Int {
        val item = _item
        return item.method()
    }
}
`,
      });
      expect(calls(cg, 'typed')).toEqual(['Prefs::method']);
      expect(calls(cg, 'held')).toEqual(['Prefs::method']);
    });
  });
});
