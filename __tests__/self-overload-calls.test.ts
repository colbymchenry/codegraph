/**
 * A call that lands on an overload its arguments cannot fit is to the one
 * sibling overload they do: `toInstant(instant)` delegating to
 * `toInstant(instant, Instant.EPOCH)` bound to itself (commons-lang had 180
 * such self-edges, Newtonsoft 107), and `HashCodeBuilder.reflectionHashCode(this)`
 * to the first overload indexed, a three-parameter one.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-self-overload-'));
  const files: Record<string, string> = {
    'src/main/java/app/Instants.java': `package app;

public class Instants {
  public static Object toInstant(final Object instant) {
    return toInstant(instant, null);
  }

  public static Object toInstant(final Object instant, final Object defaultInstant) {
    return instant != null ? instant : defaultInstant;
  }

  public static int depth(final int n) {
    return n <= 0 ? 0 : depth(n - 1);
  }
}
`,
    'src/main/java/app/HashCodeBuilder.java': `package app;

public class HashCodeBuilder {
  public static int reflectionHashCode(final int initial, final int multiplier, final Object object) {
    return initial * multiplier;
  }

  public static int reflectionHashCode(final Object object, final String... excludeFields) {
    return 1;
  }
}
`,
    'src/main/java/app/Point.java': `package app;

public class Point {
  public int hash() {
    return HashCodeBuilder.reflectionHashCode(this);
  }
}
`,
    'src/main/java/app/Util.java': `package app;

public class Util {
  public static String load(java.io.File f, String c, String b) { return b; }
  public static String load(java.io.File f, String c, String b, Parser p) { return b; }
  public static String load(java.nio.file.Path f, String c, String b, Parser p) { return b; }
}
`,
    'src/main/java/app/Parser.java': `package app;

public class Parser {
}
`,
    'src/main/java/app/Loader.java': `package app;

public class Loader {
  String run(java.io.File file, String c, String b, Parser p) {
    return Util.load(file, c, b, p);
  }
}
`,
    'src/Json/Reader.cs': `namespace App
{
    public static class Reader
    {
        public static string Read(string value)
        {
            return Read(value, null);
        }

        public static string Read(string value, string root)
        {
            return value + root;
        }

        public static string Read(string value, int depth)
        {
            return value;
        }
    }
}
`,
    'src/App/Util.cs': `namespace App
{
    public static class Util
    {
        public static string Load(string f, string c) { return c; }
        public static string Load(string f, string c, string b, int p) { return b; }
        public static string Load(int f, string c, string b, int p) { return b; }
    }

    public class Loader
    {
        public string Run(string f, string c, string b, int p)
        {
            return Util.Load(f, c, b, p);
        }
    }
}
`,
    'src/main/kotlin/app/Reader.kt': `package app

object Reader {
    fun read(value: String): String {
        return read(value, null)
    }

    fun read(value: String, root: String?): String {
        return value
    }

    fun read(value: String, depth: Int): String {
        return value
    }
}
`,
    'src/main/kotlin/app/KUtil.kt': `package app

object KUtil {
    fun load(f: String, c: String): String = c
    fun load(f: String, c: String, b: String, p: Int): String = b
    fun load(f: Int, c: String, b: String, p: Int): String = b
}

class KLoader {
    fun run(f: String, c: String, b: String, p: Int): String {
        return KUtil.load(f, c, b, p)
    }
}
`,
    'src/Probe/Scanner.cs': `namespace Probe
{
    public class Scanner
    {
        public static string Read(string a) => "s";
        public static string Read(string a, string b) => "ss";
        public static string Read(string a, int b) => "si";
    }

    public class U
    {
        public static void Go() { Scanner.Read("a", 5); }
    }
}
`,
    'src/main/kotlin/app/Dsl.kt': `package app

class Router {
    fun route(path: String, build: () -> Unit) { }
    fun route(path: String, method: String, build: () -> Unit) { }
    fun route(path: Int, build: () -> Unit) { }
    fun route(build: () -> Unit) { }
    fun route(build: (Int) -> Unit) { }
}

class Site(val r: Router) {
    fun setup() {
        r.route("/x") { }
    }

    fun brace() {
        r.route { }
        r.route("/y", "GET") { }
    }
}
`,
    'src/main/kotlin/app/Pager.kt': `package app

class Pager {
    fun page(n: Int) { }
    fun page(n: Int, build: () -> Unit) { }
}

class Book(val p: Pager) {
    fun open() {
        p.page(1) { }
    }
}
`,
    'src/main/kotlin/app/Parser.kt': `package app

class Parser {
    fun <T> parse(kind: Int, text: String): T? = null
    fun <T> parse(text: String): T? = null
    fun <T> parse(kind: Int, text: String, build: () -> T): T? = null
}

class ParserUser(val p: Parser) {
    fun nested() = p.parse<List<String>>("a")
    fun deeper() = p.parse<Map<String, List<Int?>>>("a")
    fun typed() = p.parse<() -> Unit>("a")
    fun lambda() = p.parse<List<Pair<Int, Int>>>(1, "a") { emptyList() }
    fun less(parse: Int) = parse < 3 && listOf(1, 2).size > (1)
}
`,
    'src/main/kotlin/app/Walker.kt': `package app

object Walker {
    fun walk(n: Int, f: (Int) -> Unit) {
        walk(n - 1) { f(it) }
    }
    fun walk(n: Int) { }
    fun walk(s: String) { }
}
`,
    'src/Json/Convert.cs': `namespace App
{
    public static class Convert
    {
        public static string DeserializeXNode(string value)
        {
            return DeserializeXNode(value, null);
        }

        public static string DeserializeXNode(string value, string root)
        {
            return value + root;
        }
    }
}
`,
    'src/cpp/one.cpp': `class One {
public:
  int read(int a) {
    return read(a, make());
  }
  int read(int a, Widget b) { return a; }
};
`,
    'src/cpp/two.cpp': `class Two {
public:
  int read(int a) {
    return read(a, make());
  }
  int read(int a, Widget b) { return a; }
  int read(int a, Gadget b) { return 0; }
};
`,
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

/** `callerLine -> targetLine` of the calls between same-named methods of a file. */
const selfNamed = (file: string, name: string) => {
  const nodes = cg.getNodesInFile(file).filter((n) => n.name === name);
  const ids = new Set(nodes.map((n) => n.id));
  return cg.getOutgoingEdgesFrom([...ids]).filter((e) => e.kind === 'calls' && ids.has(e.target))
    .map((e) => `${cg.getNode(e.source)!.startLine} -> ${cg.getNode(e.target)!.startLine}`);
};

/** Target lines of the calls `from` in a file makes to methods named `to`. */
const callsFrom = (file: string, from: string, to: string) => {
  const src = cg.getNodesInFile(file).find((n) => n.name === from)!;
  return cg.getOutgoingEdges(src.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!)
    .filter((t) => t.name === to).map((t) => t.startLine);
};

describe('a method calling its own name', () => {
  it('Java: reaches the overload the arguments fit; real recursion stays', () => {
    expect(selfNamed('src/main/java/app/Instants.java', 'toInstant')).toEqual(['4 -> 8']);
    expect(selfNamed('src/main/java/app/Instants.java', 'depth')).toEqual(['12 -> 12']);
  });

  it('from another class: reaches the overload the arguments fit, not the first indexed', () => {
    const hash = cg.getNodesInFile('src/main/java/app/Point.java').find((n) => n.name === 'hash')!;
    const lines = cg.getOutgoingEdges(hash.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!)
      .filter((t) => t.name === 'reflectionHashCode').map((t) => t.startLine);
    expect(lines).toEqual([8]);
  });

  it('Java: with several overloads the arguments fit, stays among them, not the first declared (#3040)', () => {
    const run = cg.getNodesInFile('src/main/java/app/Loader.java').find((n) => n.name === 'run')!;
    const lines = cg.getOutgoingEdges(run.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!)
      .filter((t) => t.name === 'load').map((t) => t.startLine);
    expect(lines).toEqual([5]);
  });

  // Argument types aren't compared outside Java, so when several overloads fit
  // the argument count and the one found can't take it, the call links none.
  it('C#: with several overloads the arguments fit, a self-call links none of them, nor itself', () => {
    expect(selfNamed('src/Json/Reader.cs', 'Read')).toEqual([]);
  });

  it('C#: from another class, with several overloads the arguments fit, links none of them', () => {
    expect(callsFrom('src/App/Util.cs', 'Run', 'Load')).toEqual([]);
  });

  it('C#: Read("a", 5) among Read(string, string) and Read(string, int) links neither', () => {
    expect(callsFrom('src/Probe/Scanner.cs', 'Go', 'Read')).toEqual([]);
  });

  it('Kotlin: with several overloads the arguments fit, a self-call links none of them, nor itself', () => {
    expect(selfNamed('src/main/kotlin/app/Reader.kt', 'read')).toEqual([]);
  });

  it('Kotlin: from another class, with several overloads the arguments fit, links none of them', () => {
    expect(callsFrom('src/main/kotlin/app/KUtil.kt', 'run', 'load')).toEqual([]);
  });

  it('Kotlin: a trailing lambda is an argument', () => {
    expect(callsFrom('src/main/kotlin/app/Dsl.kt', 'setup', 'route')).toEqual([4]);
    expect(callsFrom('src/main/kotlin/app/Pager.kt', 'open', 'page')).toEqual([5]);
    expect(selfNamed('src/main/kotlin/app/Walker.kt', 'walk')).toEqual(['4 -> 4']);
  });

  it('Kotlin: type arguments that take type arguments, or are a function type, stand before the argument list', () => {
    const file = 'src/main/kotlin/app/Parser.kt';
    expect(callsFrom(file, 'nested', 'parse')).toEqual([5]);
    expect(callsFrom(file, 'deeper', 'parse')).toEqual([5]);
    expect(callsFrom(file, 'typed', 'parse')).toEqual([5]);
    expect(callsFrom(file, 'lambda', 'parse')).toEqual([6]);
    expect(callsFrom(file, 'less', 'parse')).toEqual([]);
  });

  it('Kotlin: a call of only a lambda takes no parentheses from the next line', () => {
    expect(callsFrom('src/main/kotlin/app/Dsl.kt', 'brace', 'route')).toEqual([5]);
  });

  // C++ lookup has already moved these calls off the caller by the time
  // retargetSelfOverload sees them, so its fallthrough isn't what answers
  // here. The tests pin the answer all the same.
  it('C++: a self-call its parameters cannot take moves to the one same-count sibling', () => {
    expect(selfNamed('src/cpp/one.cpp', 'read')).toEqual(['3 -> 6']);
  });

  it('C++: with two same-count siblings, a self-call moves to the first declared', () => {
    expect(selfNamed('src/cpp/two.cpp', 'read')).toEqual(['3 -> 6']);
  });

  it('C#: reaches the overload the arguments fit', () => {
    expect(selfNamed('src/Json/Convert.cs', 'DeserializeXNode')).toEqual(['5 -> 10']);
  });
});
