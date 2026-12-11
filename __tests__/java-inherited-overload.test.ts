/**
 * A Java call that no overload of the receiver class's own method fits is to a
 * method of that name the class inherits (#3721). jsoup's `Document` declares
 * `text(String)` and inherits `text()` from `Element`, so `doc.text()` is
 * `Element.text()`; `Element` declares `attr(String, String)` and inherits
 * `attr(String)` from `Node`, so `el.attr("href")` is `Node.attr(String)`. Both
 * linked the subclass's own method of the wrong arity.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'src/a/Base.java': `package a;

public class Base {
    public String text() { return "t"; }
}
`,
  'src/a/Doc.java': `package a;

public class Doc extends Base {
    public Doc text(String t) { return this; }
}
`,
  'src/a/Plain.java': `package a;

public class Plain extends Base {
}
`,
  'src/a/Mid.java': `package a;

public class Mid extends Base {
}
`,
  'src/a/Leaf.java': `package a;

public class Leaf extends Mid {
    public Leaf text(String t) { return this; }
}
`,
  'src/a/Node.java': `package a;

public class Node {
    public String attr(String key) { return key; }
    public Node attr(String key, String value) { return this; }
}
`,
  'src/a/Element.java': `package a;

public class Element extends Node {
    @Override public Element attr(String key, String value) { return this; }
    public Element attr(String key, boolean value) { return this; }
}
`,
  'src/a/Outer.java': `package a;

public class Outer {
    public interface Nest {}
    public static class Impl implements Nest {}
}
`,
  'src/a/Color.java': 'package a;\n\npublic enum Color { RED }\n',
  'src/a/Holder.java': `package a;

public class Holder {
    public String text(Object o) { return ""; }
    public Holder put(String k, Object v, int ttl) { return this; }
}
`,
  'src/a/Nested.java': `package a;

public class Nested extends Holder {
    public Nested text(double x) { return this; }
    public Nested text(Outer.Nest n) { return this; }
    public Nested text(Color c) { return this; }
    public Nested put(String k, Object v) { return this; }
}
`,
  'src/a/KMid.kt': `package a

open class KMid : Base() {
    override fun text(): String = "k"
}
`,
  'src/a/KLeaf.java': `package a;

public class KLeaf extends KMid {
    public KLeaf text(String t) { return this; }
}
`,
  'src/a/Use2.java': `package a;

import java.util.Map;

public class Use2 {
    void run2(Nested n, Outer.Impl impl, KLeaf k, Doc d, Element e) {
        n.text(impl);
        k.text();
        d.text().text("x");
        n.put("k", /* legacy, unused */ "v");
        n.put("k", Map.<String, Integer>of());
        e.attr("a, b");
        n.put("k", "v", 3);
    }
}
`,
  'src/a/H.java': `package a;

public class H {
    public H put(String k) { return this; }
    public H add() { return this; }
    public H wide(Object a, Object b) { return this; }
    public H flag(boolean a) { return this; }
}
`,
  'src/a/Q.java': `package a;

public class Q extends H {
    public Q put(String k, Object v) { return this; }
    public Q add(int a, int b) { return this; }
    public Q wide(Object a) { return this; }
    public Q flag(boolean a, boolean b) { return this; }
}
`,
  'src/a/IDef.java': 'package a;\n\npublic interface IDef { default IDef tag() { return this; } }\n',
  'src/a/TBase.java': 'package a;\n\npublic class TBase { public TBase tag() { return this; } }\n',
  'src/a/TMid.java': 'package a;\n\npublic class TMid extends TBase {}\n',
  'src/a/TDoc.java': 'package a;\n\npublic class TDoc extends TMid implements IDef { public TDoc tag(String t) { return this; } }\n',
  'src/a/Use3.java': `package a;

import java.util.*;

public class Use3 {
    void run3(Q q, TDoc t, int a, int b, int c, int e) {
        q.put("k", /* :) */ "v");
        q.put("k", // see f)
              "v");
        q.add() // reset;
            .add(1, 2);
        q.wide(Collections.<String, List<Map<String, Integer>>>emptyMap());
        q.flag(a<b, c>e);
        t.tag();
    }
}
`,
  'src/a/IStr.java': 'package a;\n\npublic interface IStr { default IStr say(String s) { return this; } }\n',
  'src/a/SBase.java': 'package a;\n\npublic class SBase { public SBase say(int n) { return this; } }\n',
  'src/a/SMid.java': 'package a;\n\npublic class SMid extends SBase {}\n',
  'src/a/SDoc.java': 'package a;\n\npublic class SDoc extends SMid implements IStr { public SDoc say() { return this; } }\n',
  'src/a/Use4.java': `package a;

public class Use4 {
    void run4(Q q, SDoc s, int MAX, int b, int c, int e) {
        q.put(")", "v");
        q.put(')', "v");
        q.flag(MAX<b, c>e);
        s.say("x");
        q.add()
            .hashCode1()
            .hashCode2()
            .hashCode3()
            .hashCode4()
            .hashCode5()
            .hashCode6()
            .hashCode7()
            .hashCode8()
            .hashCode9()
            .hashCode10()
            .hashCode11()
            .add(1, 2);
    }
}
`,
  'src/a/IS.java': 'package a;\n\npublic interface IS { static String m(String s) { return s; } }\n',
  'src/a/SB.java': 'package a;\n\npublic class SB { public SB m(Object o) { return this; } }\n',
  'src/a/SD.java': 'package a;\n\npublic class SD extends SB implements IS { public SD m(int a, int b) { return this; } }\n',
  'src/a/FBase.java': 'package a;\n\npublic class FBase { public FBase spec(String s) { return this; } }\n',
  'src/a/FMid.java': 'package a;\n\npublic class FMid extends FBase { public FMid spec(Object o) { return this; } }\n',
  'src/a/FLeaf.java': 'package a;\n\npublic class FLeaf extends FMid { public FLeaf spec(int a, int b) { return this; } }\n',
  'src/a/GBase.java': 'package a;\n\npublic class GBase<T> { public GBase<T> handle(T t) { return this; } }\n',
  'src/a/GI.java': 'package a;\n\npublic interface GI { default GI handle(String s) { return this; } }\n',
  'src/a/GDoc.java': 'package a;\n\npublic class GDoc extends GBase<String> implements GI { public GDoc handle(int a, int b) { return this; } }\n',
  'src/a/I1.java': 'package a;\n\npublic interface I1 { default String z() { return "1"; } }\n',
  'src/a/I2.java': 'package a;\n\npublic interface I2 extends I1 { default String z() { return "2"; } }\n',
  'src/a/ZC.java': 'package a;\n\npublic class ZC implements I1, I2 { public ZC z(String s) { return this; } }\n',
  'src/a/Use5.java': `package a;

public class Use5 {
    void run5(Q q, SD sd, FLeaf fl, GDoc g, ZC zc, int i, int n, int j, int k) {
        q.flag(i<n, j>=0);
        q.flag(i<n, j>-1);
        q.flag(i<n, j>(k));
        q.flag(i<n, j>>2 > 0);
        sd.m("x");
        fl.spec("x");
        g.handle("x");
        zc.z();
    }
}
`,
  'src/a/L0.java': 'package a;\n\npublic class L0 extends L1 { public L0 m(int a, int b) { return this; } }\n',
  'src/a/L1.java': 'package a;\n\npublic class L1 extends L2 { public L1 m(String s) { return this; } }\n',
  'src/a/L2.java': 'package a;\n\npublic class L2 extends L3 { }\n',
  'src/a/L3.java': 'package a;\n\npublic class L3 extends L4 { }\n',
  'src/a/L4.java': 'package a;\n\npublic class L4 extends L5 { }\n',
  'src/a/L5.java': 'package a;\n\npublic class L5 extends L6 { }\n',
  'src/a/L6.java': 'package a;\n\npublic class L6 extends L7 { }\n',
  'src/a/L7.java': 'package a;\n\npublic class L7 { public L7 m(Object o) { return this; } }\n',
  'src/a/B6.java': 'package a;\n\npublic class B6<T> { public B6<T> m(T t) { return this; } }\n',
  'src/a/M6.java': 'package a;\n\npublic class M6<T> extends B6<Integer> { public M6<T> m(T t) { return this; } }\n',
  'src/a/F6.java': 'package a;\n\npublic class F6 extends M6<String> { public F6 m(int a, int b) { return this; } }\n',
  'src/a/B7.java': 'package a;\n\nimport java.util.Map;\n\npublic class B7 { public B7 text(Map m) { return this; } }\n',
  'src/a/D7.java': 'package a;\n\npublic class D7 extends B7 { public D7 text() { return this; } }\n',
  'src/a/Use6.java': `package a;

import java.util.*;

public class Use6 {
    void run6(Q q, L0 l0, F6 f6, D7 d7, Map<String, List<Integer>> m, int n, int j, int k) {
        q.flag(1.<n, j>k);
        l0.m(5);
        f6.m(5);
        d7.text(new HashMap<String, List<Integer>>());
        d7.text((Map<String, List<Integer>>) m);
    }
}
`,
  'src/a/Cb.java': 'package a;\n\npublic class Cb { public Cb put(Object k) { return this; } public Cb put(Object k, Object v) { return this; } }\n',
  'src/a/Cache.java': `package a;

public class Cache extends Cb {
    public Cache put(String key, // the key, never null
                     Object v) { return this; }
    public Cache put(String key, Object v, int ttl) { return this; }
}
`,
  'src/a/Use7.java': `package a;

public class Use7 {
    static Use7 pair(String a, Integer b) { return null; }
    void run7(Cache c, Q q) {
        c.put("k", c);
        q.wide(Use7::<String, Integer>pair);
    }
}
`,
  'src/a/A8.java': 'package a;\n\npublic @interface A8 { String value() default ""; }\n',
  'src/a/B8.java': 'package a;\n\npublic class B8 { public B8 put(Object k) { return this; } public B8 put(Object a, Object b) { return this; } public B8 put(Object a, Object b, Object c) { return this; } }\n',
  'src/a/R8.java': 'package a;\n\npublic class R8 extends B8 { public R8 put(R8 this, String a) { return this; } }\n',
  'src/a/T8.java': 'package a;\n\nimport java.util.Map;\n\npublic class T8 extends B8 { public Map<String, @A8("x") Integer> put(int a, int b) { return null; } }\n',
  'src/a/U8.java': 'package a;\n\npublic class U8 extends B8 { public U8 put(@A8("/*") int a, int b, /* c */ int c) { return this; } }\n',
  'src/a/V8.java': 'package a;\n\nimport java.util.Map;\n\npublic class V8 extends B8 { public Map<String, Integer /* (x) */> put(int a, int b) { return null; } }\n',
  'src/a/W8.java': 'package a;\n\npublic class W8 extends B8 { public W8 put(Object a, Object b) { return this; } }\n',
  'src/a/Foo8.java': 'package a;\n\npublic class Foo8 { public <A, B> Foo8() {} }\n',
  'src/a/Use8.java': `package a;

public class Use8 {
    void run8(R8 r, T8 t, U8 u, V8 v, W8 w) {
        r.put("a");
        t.put(1, 2);
        u.put(1, 2, 3);
        v.put(1, 2);
        w.put(new <String, Integer>Foo8(), 1);
    }
}
`,
  'src/a/Use.java': `package a;

public class Use {
    void run(Doc d, Plain p, Leaf l, Element e) {
        d.text();
        d.text("x");
        p.text();
        l.text();
        l.text("x");
        e.attr("k");
        e.attr("k", "v");
        e.attr("k", true);
        d.text("x", "y");
    }
}
`,
};

describe('a Java call only an inherited overload fits (#3721)', () => {
  let dir: string;
  let cg: CodeGraph;

  // The `calls` targets of a method's line `line` (Use.java's `run` by default), as `Owner.name(params)`.
  const targetsAt = (line: number, file = 'src/a/Use.java', method = 'run'): string[] => {
    const run = cg.getNodesByKind('method').find((n) => n.filePath === file && n.name === method)!;
    return cg.getOutgoingEdges(run.id)
      .filter((e) => e.kind === 'calls' && e.line === line)
      .map((e) => cg.getNode(e.target)!)
      .map((n) => `${n.qualifiedName.split('::').slice(-2).join('.')}${n.signature!.slice(n.signature!.indexOf('('))}`)
      .sort();
  };

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-inherited-overload-'));
    for (const [rel, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    cg = await CodeGraph.init(dir, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('links the inherited method when the class\'s own overload takes other arguments', () => {
    expect(targetsAt(5)).toEqual(['Base.text()']);
  });

  it('walks past a class that declares nothing of the name', () => {
    expect(targetsAt(8)).toEqual(['Base.text()']);
  });

  it('links the inherited overload the arguments fit when the class has overloads of its own', () => {
    expect(targetsAt(10)).toEqual(['Node.attr(String key)']);
  });

  it('keeps the class\'s own method when its own overload fits', () => {
    expect(targetsAt(6)).toEqual(['Doc.text(String t)']);
    expect(targetsAt(9)).toEqual(['Leaf.text(String t)']);
    expect(targetsAt(11)).toEqual(['Element.attr(String key, String value)']);
    expect(targetsAt(12)).toEqual(['Element.attr(String key, boolean value)']);
  });

  it('keeps an inherited method reached through a class that declares none', () => {
    expect(targetsAt(7)).toEqual(['Base.text()']);
  });

  it('leaves a call nothing fits where it was', () => {
    expect(targetsAt(13)).toEqual(['Doc.text(String t)']);
  });

  // Moved only when the argument COUNT rules out every overload the class declares:
  // the argument types are not read well enough to move a call on them (review F1).
  const at2 = (line: number) => targetsAt(line, 'src/a/Use2.java', 'run2');

  it('keeps an own overload whose count fits, though its argument type is read as not fitting', () => {
    expect(at2(7)).toEqual(['Nested.text(Outer.Nest n)']);
  });

  it('stops at a supertype whose signatures it can\'t read', () => {
    expect(at2(8)).toEqual(['KLeaf.text(String t)']);
  });

  it('moves nothing on a line that calls the name twice', () => {
    expect(at2(9)).toContain('Doc.text(String t)');
  });

  it('counts the arguments without the commas of a comment or an explicit type argument', () => {
    expect(at2(10)).toEqual(['Nested.put(String k, Object v)']);
    expect(at2(11)).toEqual(['Nested.put(String k, Object v)']);
  });

  it('counts a string with a comma in it as one argument', () => {
    expect(at2(12)).toEqual(['Node.attr(String key)']);
  });

  const at3 = (line: number) => targetsAt(line, 'src/a/Use3.java', 'run3');

  it('reads past a parenthesis in a comment inside the argument list', () => {
    expect(at3(7)).toEqual(['Q.put(String k, Object v)']);
    expect(at3(8)).toEqual(['Q.put(String k, Object v)']);
  });

  it('moves nothing in a chain that calls the name again after a line holding a semicolon', () => {
    expect(at3(10)).toContain('Q.add(int a, int b)');
  });

  it('counts an explicit type argument nested three deep as no argument', () => {
    expect(at3(12)).toEqual(['Q.wide(Object a)']);
  });

  it('moves nothing when a comparison written without spaces could read as type arguments', () => {
    expect(at3(13)).toEqual(['Q.flag(boolean a, boolean b)']);
  });

  it('takes a superclass method over an interface default', () => {
    expect(at3(14)).toEqual(['TBase.tag()']);
  });

  const at4 = (line: number) => targetsAt(line, 'src/a/Use4.java', 'run4');
  const at5 = (line: number) => targetsAt(line, 'src/a/Use5.java', 'run5');

  it('moves nothing when a comparison could read as type arguments', () => {
    for (const line of [5, 6, 7, 8]) expect(at5(line)).toEqual(['Q.flag(boolean a, boolean b)']);
  });

  it('ignores a static interface method, which is not inherited', () => {
    expect(at5(9)).toEqual(['SB.m(Object o)']);
  });

  it('moves nothing when superclasses declare different methods the count fits', () => {
    expect(at5(10)).toEqual(['FLeaf.spec(int a, int b)']);
  });

  const at6 = (line: number) => targetsAt(line, 'src/a/Use6.java', 'run6');

  it('reads a double literal before a comparison as no type arguments', () => {
    expect(at6(7)).toEqual(['Q.flag(boolean a, boolean b)']);
  });

  it('sees a competing method however far up the superclasses it is', () => {
    expect(at6(8)).toEqual(['L0.m(int a, int b)']);
  });

  it('takes no two methods whose parameter is a type variable for the same method', () => {
    expect(at6(9)).toEqual(['F6.m(int a, int b)']);
  });

  it('moves a call with nested type arguments in its argument', () => {
    expect(at6(10)).toEqual(['B7.text(Map m)']);
    expect(at6(11)).toEqual(['B7.text(Map m)']);
  });

  const at7 = (line: number) => targetsAt(line, 'src/a/Use7.java', 'run7');

  it('moves nothing when a parameter list holds a line comment', () => {
    const targets = at7(6);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatch(/^Cache\.put\(String key, \/\/ the key/);
  });

  it('counts a method reference with type arguments as one argument', () => {
    expect(at7(7)).toEqual(['Q.wide(Object a)']);
  });

  const at8 = (line: number) => targetsAt(line, 'src/a/Use8.java', 'run8');

  it('moves nothing when a declaration may be read with the wrong number of parameters', () => {
    expect(at8(5)).toEqual(['R8.put(R8 this, String a)']);
    expect(at8(6)).toHaveLength(1);
    expect(at8(6)[0]).toMatch(/^T8\.put/);
    expect(at8(7)).toHaveLength(1);
    expect(at8(7)[0]).toMatch(/^U8\.put/);
    expect(at8(8)).toHaveLength(1);
    expect(at8(8)[0]).toMatch(/^V8\.put/);
  });

  it('moves nothing when a constructor call in the arguments has type arguments', () => {
    expect(at8(9)).toEqual(['W8.put(Object a, Object b)']);
  });

  it('moves nothing onto an interface method', () => {
    expect(at5(12)).toEqual(['ZC.z(String s)']);
  });

  it('reads past a parenthesis in a string or character argument', () => {
    expect(at4(5)).toEqual(['Q.put(String k, Object v)']);
    expect(at4(6)).toEqual(['Q.put(String k, Object v)']);
  });

  it('moves nothing when a comparison of a capitalised name could read as type arguments', () => {
    expect(at4(7)).toEqual(['Q.flag(boolean a, boolean b)']);
  });

  it('moves nothing when an interface declares another method the count fits', () => {
    expect(at4(8)).toEqual(['SDoc.say()']);
    expect(at5(11)).toEqual(['GDoc.handle(int a, int b)']);
  });

  it('moves nothing in a chain longer than the lines it reads', () => {
    expect(at4(9)).toContain('Q.add(int a, int b)');
  });

  it('moves a call the count rules out of the class onto the inherited overload it fits', () => {
    expect(at2(13)).toEqual(['Holder.put(String k, Object v, int ttl)']);
  });
});
