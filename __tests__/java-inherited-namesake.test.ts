/**
 * A Java call on a class that inherits the method reaches the supertype that
 * declares it, never a same-named class of another package that happens to
 * declare a method of the name (#3730). With one `HelpFormatter::printHelp` in
 * the project, `a.HelpFormatter`'s, a call on an `a.help.HelpFormatter` (which
 * inherits `printHelp`) went to it: the class the calling file means was asked
 * only to choose between two candidates or more.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

const FILES: Record<string, string> = {
  // A field inherited from another package, whose type has a namesake beside the caller.
  'src/h/lib/Result.java': `package h.lib;
public class Result { }
`,
  'src/h/lib/Formatter.java': `package h.lib;
public class Formatter { public Result format() { return null; } }
`,
  'src/h/lib/Base.java': `package h.lib;
public class Base { protected Formatter fmt; }
`,
  'src/h/app/Formatter.java': `package h.app;
public class Formatter { }
`,
  'src/h/app/Sub.java': `package h.app;
public class Sub extends h.lib.Base {
    void run() { fmt.format(); }
    void pass() { take(fmt.format()); }
    void take(String s) { }
    void take(h.lib.Result r) { }
}
`,
  // The same, with another package's `Base` the superclass written in full does not mean.
  'src/i/aaa/Formatter.java': `package i.aaa;
public class Formatter { public String format() { return null; } }
`,
  'src/i/aaa/Root.java': `package i.aaa;
public class Root { protected Formatter fmt; }
`,
  'src/i/lib/Formatter.java': `package i.lib;
public class Formatter { public String format() { return null; } }
`,
  'src/i/lib/Root.java': `package i.lib;
public class Root { protected Formatter fmt; }
`,
  'src/i/app/Formatter.java': `package i.app;
public class Formatter { }
`,
  'src/i/app/Sub.java': `package i.app;
public class Sub extends i.lib.Root {
    void run() { fmt.format(); }
}
`,
  // The four files of the report.
  'src/a/HelpFormatter.java': `package a;

public class HelpFormatter {
    public void printHelp(String syntax, boolean auto) { }
}
`,
  'src/a/help/AbstractHelpFormatter.java': `package a.help;

public abstract class AbstractHelpFormatter {
    public void printHelp(String syntax, boolean auto) { }
}
`,
  'src/a/help/HelpFormatter.java': `package a.help;

public class HelpFormatter extends AbstractHelpFormatter {
    public void render() { }
}
`,
  'src/a/help/Use.java': `package a.help;

public class Use {
    void inherited(HelpFormatter f) { f.printHelp("x", true); }
    void own(HelpFormatter f) { f.render(); }
}
`,
  // The other ways a file names one of the two, and a field.
  'src/m/Single.java': `package m;
import a.help.HelpFormatter;
public class Single {
    private HelpFormatter held;
    void parameter(HelpFormatter f) { f.printHelp("x", true); }
    void local() { HelpFormatter f = new HelpFormatter(); f.printHelp("x", true); }
    void field() { held.printHelp("x", true); }
    void thisField() { this.held.printHelp("x", true); }
}
`,
  'src/m/Wildcard.java': `package m;
import a.help.*;
public class Wildcard {
    void parameter(HelpFormatter f) { f.printHelp("x", true); }
}
`,
  'src/m/Old.java': `package m;
import a.HelpFormatter;
public class Old {
    void parameter(HelpFormatter f) { f.printHelp("x", true); }
}
`,
  'src/a/OldToo.java': `package a;
public class OldToo {
    void parameter(HelpFormatter f) { f.printHelp("x", true); }
}
`,
  // Both classes declare the method.
  'src/b/Report.java': `package b;
public class Report { public void send() { } }
`,
  'src/b/next/Report.java': `package b.next;
public class Report extends Sent { public void send() { } }
`,
  'src/b/next/Sent.java': `package b.next;
public class Sent { public void send() { } }
`,
  'src/b/next/Use.java': `package b.next;
public class Use { void go(Report r) { r.send(); } }
`,
  // The class meant extends one from outside the project.
  'src/c/Panel.java': `package c;
public class Panel { public void repaintAll() { } }
`,
  'src/c/view/Panel.java': `package c.view;
import org.toolkit.Widget;
public class Panel extends Widget { public void open() { } }
`,
  'src/c/view/Use.java': `package c.view;
public class Use {
    private Panel held;
    void parameter(Panel p) { p.repaintAll(); }
    void named(Panel panel) { panel.repaintAll(); }
    void field() { held.repaintAll(); }
    void lambda() { Run.with((Panel p) -> p.repaintAll()); }
}
`,
  // Several levels up, past a namesake of a class on the way.
  'src/d/Leaf.java': `package d;
public class Leaf { public void walk() { } }
`,
  'src/d/Mid.java': `package d;
public class Mid { public void walk() { } }
`,
  'src/d/deep/Leaf.java': `package d.deep;
public class Leaf extends Mid { }
`,
  'src/d/deep/Mid.java': `package d.deep;
public class Mid extends Base implements Marked { }
`,
  'src/d/deep/Marked.java': `package d.deep;
public interface Marked { default void mark() { } }
`,
  'src/d/deep/Base.java': `package d.deep;
public class Base { public void walk() { } }
`,
  'src/d/deep/Use.java': `package d.deep;
public class Use {
    void go(Leaf l) { l.walk(); }
    void mark(Leaf l) { l.mark(); }
}
`,
  // Neither class declares it: each inherits its own.
  'src/e/Shape.java': `package e;
public class Shape extends Former { }
`,
  'src/e/Former.java': `package e;
public class Former { public void draw() { } }
`,
  'src/e/next/Shape.java': `package e.next;
public class Shape extends Latter { }
`,
  'src/e/next/Latter.java': `package e.next;
public class Latter { public void draw() { } }
`,
  'src/e/Use.java': `package e;
public class Use { void go(Shape s) { s.draw(); } }
`,
  'src/e/next/Use.java': `package e.next;
public class Use { void go(Shape s) { s.draw(); } }
`,
  // Nested types of two classes of one name.
  'src/f/Table.java': `package f;
public class Table {
    public static class Row { public void fill() { } }
}
`,
  'src/f/next/Cell.java': `package f.next;
public class Cell { public void fill() { } }
`,
  'src/f/next/Table.java': `package f.next;
public class Table {
    public static class Row extends Cell { }
}
`,
  'src/f/next/Use.java': `package f.next;
public class Use { void go(Table.Row r) { r.fill(); } }
`,
  // Two modules, each with its own copy of the classes.
  ...Object.fromEntries(['android', 'jre'].flatMap((module) => [
    [`${module}/src/g/Limiter.java`, `package g;
import g.fast.Bursty;
public class Limiter {
    static void create() { Bursty b = new Bursty(); b.setRate(); }
    public void setRate() { }
}
`],
    [`${module}/src/g/fast/Bursty.java`, `package g.fast;
import g.Limiter;
public class Bursty extends Limiter { }
`],
  ])),
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-inherited-namesake-'));
  for (const [rel, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** The methods `calls` edges from `caller` reach, by qualified name, by file or by line. */
function calls(caller: string, by: 'qualified_name' | 'file_path' | 'start_line' = 'qualified_name'): string[] {
  const db = (cg as unknown as { db: { getDb(): { prepare(sql: string): { all(...a: unknown[]): Array<{ q: string }> } } } }).db;
  return db.getDb().prepare(`
    SELECT CAST(t.${by} AS TEXT) q FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE e.kind = 'calls' AND t.kind = 'method' AND s.qualified_name = ?`).all(caller).map((r) => r.q).sort();
}

describe('a Java call on a class that inherits the method, beside a namesake that declares it', () => {
  it('#3730: reaches the supertype that declares it', () => {
    expect(calls('a.help::Use::inherited')).toEqual(['a.help::AbstractHelpFormatter::printHelp']);
    expect(calls('a.help::Use::own')).toEqual(['a.help::HelpFormatter::render']);
  });

  it('does so through an import, a wildcard import, a local and a field', () => {
    for (const caller of ['Single::parameter', 'Single::local', 'Single::field', 'Single::thisField', 'Wildcard::parameter']) {
      expect(calls(`m::${caller}`), caller).toEqual(['a.help::AbstractHelpFormatter::printHelp']);
    }
  });

  it('still reaches the class that declares it where the file means that one', () => {
    expect(calls('m::Old::parameter')).toEqual(['a::HelpFormatter::printHelp']);
    expect(calls('a::OldToo::parameter')).toEqual(['a::HelpFormatter::printHelp']);
  });

  it("prefers the class's own method to the one it inherits", () => {
    expect(calls('b.next::Use::go')).toEqual(['b.next::Report::send']);
  });

  it('links nothing when the method can only come from outside the project', () => {
    for (const caller of ['parameter', 'named', 'field', 'lambda']) {
      expect(calls(`c.view::Use::${caller}`).filter((q) => q.endsWith('repaintAll')), caller).toEqual([]);
    }
  });

  it('climbs several levels, past a namesake of a class on the way', () => {
    expect(calls('d.deep::Use::go')).toEqual(['d.deep::Base::walk']);
    expect(calls('d.deep::Use::mark')).toEqual(['d.deep::Marked::mark']);
  });

  it('climbs from the class the file means when its namesake inherits the method too', () => {
    expect(calls('e::Use::go')).toEqual(['e::Former::draw']);
    expect(calls('e.next::Use::go')).toEqual(['e.next::Latter::draw']);
  });

  it('tells nested types of two same-named classes apart', () => {
    expect(calls('f.next::Use::go')).toEqual(['f.next::Cell::fill']);
  });

  it("stays in the calling file's module where each has a copy of the classes", () => {
    expect(calls('g::Limiter::create', 'file_path')).toEqual(['android/src/g/Limiter.java', 'jre/src/g/Limiter.java']);
  });

  it('reads the type of a field the class inherits where the field is declared', () => {
    expect(calls('h.app::Sub::run')).toEqual(['h.lib::Formatter::format']);
    expect(calls('h.app::Sub::pass', 'start_line')).toEqual(['2', '6']);
  });

  it('reads the field from the superclass written with its package, beside a namesake of it', () => {
    expect(calls('i.app::Sub::run')).toEqual(['i.lib::Formatter::format']);
  });
});
