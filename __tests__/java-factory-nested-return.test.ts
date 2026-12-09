/**
 * A Java call on what a static factory returns, `Option.builder("a").get()`,
 * links the method of the type the factory's return type names where the
 * factory declares it (#3729). `Builder` in `Option` is `Option.Builder`; read
 * from the calling file it named no class (or another one the caller imports),
 * so the first `Builder.get` in the project was taken.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'src/a/CommandLine.java': `package a;
public class CommandLine {
    public static Builder builder() { return new Builder(); }
    public static final class Builder {
        public Builder hasArg() { return this; }
        public CommandLine get() { return new CommandLine(); }
    }
}
`,
  'src/a/Option.java': `package a;
public class Option {
    public static Builder builder(String name) { return new Builder(); }
    public static final class Builder {
        public Builder hasArg() { return this; }
        public Option get() { return new Option(); }
    }
}
`,
  'src/a/Base.java': `package a;
public class Base {
    public static class Builder {
        public Object get() { return null; }
    }
}
`,
  'src/a/Shell.java': `package a;
public class Shell {
    public static class Builder {
        public Object get() { return null; }
    }
    public static class Sub extends Base {
        public static Builder make() { return null; }
    }
    @SuppressWarnings({"unchecked", "rawtypes"})
    public static class Marked extends Base {
        public static Builder make() { return null; }
    }
}
`,
  'src/a/Gen.java': `package a;
public class Gen {
    public static <T> Builder<T> builder() { return new Builder<>(); }
    public static final class Builder<T> {
        public Gen get() { return new Gen(); }
    }
}
`,
  'src/a/Outer.java': `package a;
public class Outer {
    public static class Inner {
        public static Builder make() { return new Builder(); }
        public static final class Builder {
            public Inner get() { return new Inner(); }
        }
    }
}
`,
  'src/a/Kind.java': `package a;
public enum Kind {
    ONE;
    public static Builder builder() { return new Builder(); }
    public static final class Builder {
        public Kind get() { return ONE; }
    }
}
`,
  'src/a/Product.java': `package a;
public class Product {
    public void run() {}
}
`,
  'src/a/Maker.java': `package a;
public class Maker {
    public static Product make() { return new Product(); }
}
`,
  'src/b/Builder.java': `package b;
public class Builder {
    public Object get() { return null; }
}
`,
  'src/a/Use.java': `package a;
public class Use {
    Option direct() { return Option.builder("a").get(); }
    Option local() { Option.Builder b = Option.builder("a"); return b.get(); }
    CommandLine other() { return CommandLine.builder().get(); }
    Outer.Inner nested() { return Outer.Inner.make().get(); }
    Kind enumFactory() { return Kind.builder().get(); }
    Object inherited() { return Shell.Sub.make().get(); }
    Object marked() { return Shell.Marked.make().get(); }
    Gen generic() { return Gen.builder().get(); }
    Option chained() { return Option.builder("a").hasArg().get(); }
    void topLevel() { Maker.make().run(); }
    void absent() { Option.builder("a").missing(); }
}
`,
  'src/c/Imports.java': `package c;
import a.Option;
import b.Builder;
public class Imports {
    Option direct() { return Option.builder("a").get(); }
    Builder own() { return new Builder(); }
}
`,
};

// The extractor is the native kernel when it loads and the TS one otherwise;
// the chain is resolved the same way after either.
describe.each(['default', 'wasm'])('a factory\'s nested return type is read where the factory declares it (#3729, %s)', (backend) => {
  let dir: string;
  let cg: CodeGraph;
  let kernel: string | undefined;

  // The `calls` targets of method `method` in `file`, as `kind Owner.Nested.name` without the package.
  const callsFrom = (file: string, method: string): string[] => {
    const from = cg.getNodesByKind('method').find((n) => n.filePath === file && n.name === method)!;
    return cg.getOutgoingEdges(from.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => cg.getNode(e.target)!)
      .map((n) => `${n.kind} ${n.qualifiedName.split('::').slice(1).join('.')}`)
      .sort();
  };
  const use = (method: string) => callsFrom('src/a/Use.java', method);

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-factory-nested-return-'));
    for (const [rel, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    cg = await CodeGraph.init(dir, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  it('a nested type the factory\'s class declares, whichever class declares one first', () => {
    expect(use('direct')).toEqual(['method Option.Builder.get', 'method Option.builder']);
    expect(use('other')).toEqual(['method CommandLine.Builder.get', 'method CommandLine.builder']);
  });

  it('a factory whose class is itself nested, and an enum factory', () => {
    expect(use('nested')).toEqual(['method Outer.Inner.Builder.get', 'method Outer.Inner.make']);
    expect(use('enumFactory')).toEqual(['method Kind.Builder.get', 'method Kind.builder']);
  });

  it('a generic return type', () => {
    expect(use('generic')).toEqual(['method Gen.Builder.get', 'method Gen.builder']);
  });

  it('the next link of a longer chain', () => {
    expect(use('chained')).toContain('method Option.Builder.hasArg');
    expect(use('chained')).not.toContain('method CommandLine.Builder.hasArg');
  });

  it('only a type the factory\'s own class nests, not one a class around it does', () => {
    // In Sub, `Builder` is the one Base declares: javac reads a member type
    // the class inherits before one a class around it declares. Whatever its
    // header says (an annotation with braces, here), the call is read as before.
    for (const method of ['inherited', 'marked']) {
      expect(use(method)).toContain(`method Shell.${method === 'inherited' ? 'Sub' : 'Marked'}.make`);
      expect(use(method)).not.toContain('method Shell.Builder.get');
    }
  });

  it('not the type of that name the calling file imports', () => {
    expect(callsFrom('src/c/Imports.java', 'direct')).toEqual(['method Option.Builder.get', 'method Option.builder']);
  });

  it('as before: a declared local, a top-level return type, a method the type lacks', () => {
    expect(use('local')).toEqual(['method Option.Builder.get', 'method Option.builder']);
    expect(use('topLevel')).toEqual(['method Maker.make', 'method Product.run']);
    expect(use('absent')).toEqual(['method Option.builder']);
  });
});
