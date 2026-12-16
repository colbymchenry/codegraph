/**
 * `new Outer.Inner(...)` in Java builds the member type `Outer` declares,
 * never another class named `Inner` the file has in reach: one in its own
 * package, one it imports, or another type's nested one. One `Outer` only
 * inherits is not followed: no edge rather than a namesake's.
 * jsoup's `new Evaluator.Tag("title")` linked `org.jsoup.parser.Tag` (#3722).
 */
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const roots: string[] = [];
afterAll(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const FILES: Record<string, string> = {
  'src/a/Attribute.java': `package a;

public class Attribute {
    public Attribute(String key) { }
}
`,
  'src/x/Tag.java': `package x;

public class Tag {
    public Tag(String n) { }
}
`,
  'src/c/Eval.java': `package c;

public abstract class Eval {
    public static final class Attribute extends Eval {
        public Attribute(String key) { }
    }
    public static final class Tag extends Eval {
        public Tag(String n) { }
    }
    public static class Box<T> {
        public Box(T v) { }
    }
}
`,
  'src/c/Sub.java': `package c;

public abstract class Sub extends Eval {
}
`,
  'src/c/Inside.java': `package c;

public class Inside extends Eval {
    Object insideOwner(String k) { return new Attribute(k); }
}
`,
  'src/d/Other.java': `package d;

public class Other {
    public static class Attribute {
        public Attribute(String key) { }
    }
    Object inOther(String k) { return new Attribute(k); }
    Object qualifiedInOther(String k) { return new c.Eval.Attribute(k); }
}
`,
  'src/a/Element.java': `package a;

import c.Eval;
import c.Sub;
import x.Tag;
import java.util.Map;

public class Element {
    Object byEval(String key) { return new Eval.Attribute(key); }
    Object byOwn(String key) { return new Attribute(key); }
    Object byImported(String n) { return new Eval.Tag(n); }
    Object bareImported(String n) { return new Tag(n); }
    Object generic(String v) { return new Eval.Box<String>(v); }
    Object diamond(String v) { return new Eval.Box<>(v); }
    Object fullyQualified(String key) { return new c.Eval.Attribute(key); }
    Object packageQualified(String key) { return new a.Attribute(key); }
    Object inherited(String key) { return new Sub.Attribute(key); }
    Object external() { return new Map.Entry(); }
    Object anonymous(String key) { return new Eval.Attribute(key) { }; }
}
`,
};

/**
 * The qualifier is the type its name means in the file; a member type it only
 * inherits, however near, gets no edge: the review shapes of #3722.
 */
const INHERITED: Record<string, string> = {
  // Two `Sub`s: the file imports x.Sub, whose own `Attribute` it means, not c.Sub's inherited one.
  'src/c/Eval.java': `package c;

public abstract class Eval {
    public static class Attribute { public Attribute(String k) { } }
    public static class Tag { public Tag(String k) { } }
}
`,
  'src/c/Sub.java': `package c;

public abstract class Sub extends Eval {
}
`,
  'src/x/Sub.java': `package x;

public class Sub {
    public static class Attribute { public Attribute(String k) { } }
}
`,
  'src/w/ImportsX.java': `package w;

import x.Sub;

public class ImportsX {
    Object viaImport(String k) { return new Sub.Attribute(k); }
}
`,
  'src/w/ImportsC.java': `package w;

import c.Sub;

public class ImportsC {
    Object viaInherited(String k) { return new Sub.Attribute(k); }
}
`,
  // A nearer supertype's member type hides a farther one's.
  'src/m/Mid.java': `package m;

public abstract class Mid extends c.Eval {
    public static class Attribute { public Attribute(String k) { } }
}
`,
  'src/m/Leaf.java': `package m;

public abstract class Leaf extends Mid {
}
`,
  'src/m/UsesLeaf.java': `package m;

public class UsesLeaf {
    Object hidden(String k) { return new Leaf.Attribute(k); }
    Object farther(String k) { return new Leaf.Tag(k); }
}
`,
  // Two packages each declare an `Eval` with an `Attribute`: the supertype is the one the header's file sees.
  'src/b/Eval.java': `package b;

public abstract class Eval {
    public static class Attribute { public Attribute(String k) { } }
}
`,
  'src/d/Eval.java': `package d;

public abstract class Eval {
    public static class Attribute { public Attribute(String k) { } }
}
`,
  'src/d/DSub.java': `package d;

public abstract class DSub extends Eval {
}
`,
  'src/u/UsesD.java': `package u;

import d.DSub;

public class UsesD {
    Object samePackageSuper(String k) { return new DSub.Attribute(k); }
}
`,
  // A member type of an inherited member type.
  'src/o/Outer.java': `package o;

public class Outer {
    public static class Inner {
        public static class Deep { }
    }
}
`,
  'src/o/OSub.java': `package o;

public class OSub extends Outer {
}
`,
  'src/o/Deep.java': `package o;

public class Deep { }
`,
  'src/o/UsesDeep.java': `package o;

public class UsesDeep {
    Object deepThroughSub() { return new OSub.Inner.Deep(); }
}
`,
};

/**
 * A member type of a supertype, a library's or one written with its package,
 * gets no edge, never an unrelated project namesake's.
 */
const SUPERTYPE_REACH: Record<string, string> = {
  // A library supertype: an unrelated project class of its name is no supertype.
  'src/com/other/Base.java': `package com.other;

public class Base {
    public static class Tag { public Tag() { } }
}
`,
  'src/com/app/Sub.java': `package com.app;

import org.lib.Base;

public class Sub extends Base {
}
`,
  'src/com/app/UsesSub.java': `package com.app;

public class UsesSub {
    Object libraryTag() { return new Sub.Tag(); }
}
`,
  // A supertype written with its package, beside two other packages' types of its name.
  'src/b/Eval.java': `package b;

public abstract class Eval {
    public static class Attribute { public Attribute(String k) { } }
}
`,
  'src/c/Eval.java': `package c;

public abstract class Eval {
    public static class Attribute { public Attribute(String k) { } }
}
`,
  'src/d/Eval.java': `package d;

public abstract class Eval {
    public static class Attribute { public Attribute(String k) { } }
}
`,
  'src/m/Mid2.java': `package m;

public abstract class Mid2 extends c.Eval {
}
`,
  'src/m/UsesMid2.java': `package m;

public class UsesMid2 {
    Object writtenPackage(String k) { return new Mid2.Attribute(k); }
}
`,
};

/**
 * No class header is read: a type-parameter bound, a `permits` list, a type
 * argument or another declaration on the same line can't make an inherited
 * member type link a namesake (#3722).
 */
const HEADERS: Record<string, string> = {
  // X2: a type parameter's bound is no supertype.
  'src/k/Foo.java': `package k;

public class Foo {
    public static class Tag { public Tag() { } }
}
`,
  'src/k/Base.java': `package k;

public class Base { }
`,
  'src/k/Base2.java': `package k;

public class Base2 {
    public static class Tag { public Tag() { } }
}
`,
  'src/k/Sub.java': `package k;

public class Sub<T extends Foo, U> extends Base { }
`,
  'src/k/Sub2.java': `package k;

public class Sub2<T extends Foo & Comparable<T>, U extends java.util.Map<String, Foo>> extends Base2 { }
`,
  'src/k/Rec.java': `package k;

public record Rec<T extends Foo, U>(T t, U u) { }
`,
  'src/k/UsesK.java': `package k;

public class UsesK {
    Object typeParameterBound() { return new Sub.Tag(); }
    Object typeParametersSkipped() { return new Sub2.Tag(); }
    Object recordBound() { return new Rec.Tag(); }
}
`,
  // X3: a declaration's header starts at its own column.
  'src/q/Holder.java': `package q;

public class Holder {
    public static class Tag { public Tag() { } }
}
`,
  'src/q/Plain.java': `package q;

public class Plain { }
`,
  'src/q/Outer.java': `package q;

public class Outer extends Holder { public static class Sub { } }
class Left extends Holder { } class Right extends Plain { }
`,
  'src/q/UsesQ.java': `package q;

public class UsesQ {
    Object nestedOnOneLine() { return new Outer.Sub.Tag(); }
    Object secondOnOneLine() { return new Right.Tag(); }
    Object firstOnOneLine() { return new Left.Tag(); }
}
`,
  // X4: a type nested in an unrelated class does not hide the import.
  'src/l/c/Base.java': `package l.c;

public class Base {
    public static class Tag { public Tag() { } }
}
`,
  'src/l/x/Sub.java': `package l.x;

import l.c.Base;

class Other { static class Base { static class Tag { Tag() { } } } }
public class Sub extends Base { }
`,
  'src/l/x/UsesL.java': `package l.x;

public class UsesL {
    Object importNotHidden() { return new Sub.Tag(); }
}
`,
  // X5: a dotted supertype's head is read as the file sees it before any exact name.
  'src/Outer5.java': `public class Outer5 {
    public static class Base { public static class Tag { public Tag() { } } }
}
`,
  'src/m/c/Outer5.java': `package m.c;

public class Outer5 {
    public static class Base { public static class Tag { public Tag() { } } }
}
`,
  'src/m/x/Sub.java': `package m.x;

import m.c.Outer5;

public class Sub extends Outer5.Base { }
`,
  'src/m/x/UsesM.java': `package m.x;

public class UsesM {
    Object headFirst() { return new Sub.Tag(); }
}
`,
  // X6: a sealed type's permitted subtypes are no supertypes.
  'src/s/Base.java': `package s;

public class Base { }
`,
  'src/s/Shape.java': `package s;

public sealed class Shape extends Base permits Circle, Square { }
`,
  'src/s/Circle.java': `package s;

public final class Circle extends Shape { }
`,
  'src/s/Square.java': `package s;

public final class Square extends Shape {
    public static class Tag { public Tag() { } }
}
`,
  'src/s/UsesS.java': `package s;

public class UsesS {
    Object permitted() { return new Shape.Tag(); }
}
`,
  // X7: a type argument nested three deep is no supertype.
  'src/h/AbstractHandler.java': `package h;

public class AbstractHandler<A, B, C> { }
`,
  'src/h/Request.java': `package h;

public class Request {
    public static class Tag { public Tag() { } }
}
`,
  'src/h/Item.java': `package h;

public class Item { }
`,
  'src/h/Handler.java': `package h;

import java.util.List;
import java.util.Map;

public class Handler extends AbstractHandler<Map<String, List<Item>>, Request, Object> { }
`,
  'src/h/UsesH.java': `package h;

public class UsesH {
    Object deepTypeArgument() { return new Handler.Tag(); }
}
`,
  // X8: a nested type's supertype is first a member type its enclosing types inherit.
  'src/n/c/Holder.java': `package n.c;

public class Holder {
    public static class Base { public static class Tag { public Tag() { } } }
}
`,
  'src/n/p/Base.java': `package n.p;

public class Base {
    public static class Tag { public Tag() { } }
}
`,
  'src/n/p/Outer.java': `package n.p;

public class Outer extends n.c.Holder {
    public static class Sub extends Base { }
}
`,
  'src/n/p/Outer2.java': `package n.p;

import org.lib.Thing;

public class Outer2 extends Thing {
    public static class Sub extends Base { }
}
`,
  'src/n/p/UsesN.java': `package n.p;

public class UsesN {
    Object enclosingInherits() { return new Outer.Sub.Tag(); }
    Object enclosingUnknown() { return new Outer2.Sub.Tag(); }
}
`,
};

/**
 * Round-5 review shapes: a direct member type is found however the class
 * around the construction is written, and no inherited one gives a namesake.
 */
const DIRECT: Record<string, string> = {
  // Seven annotation lines before the class: the qualifier still reads.
  'src/c/Eval.java': `package c;

public class Eval { public static class Attribute { public Attribute(String k) { } } }
`,
  'src/a/Attribute.java': `package a;

public class Attribute { public Attribute(String k) { } }
`,
  'src/a/Annotated.java': `package a;

import c.Eval;

@A
@B
@C
@D
@E
@F
@G
public class Annotated {
    Object annotated() { return new Eval.Attribute("k"); }
}
`,
  // A nested class in a hierarchy: Token is no member of Expr or Node.
  'src/p/Node.java': `package p;

public abstract class Node { }
`,
  'src/p/Token.java': `package p;

public class Token {
    public static class Kind { public Kind() { } }
}
`,
  'src/p/Expr.java': `package p;

public abstract class Expr extends Node {
    static final class Binary extends Expr {
        Object nestedInHierarchy() { return new Token.Kind(); }
    }
}
`,
  // A class phrase inside an annotation string, before a class whose Tag is inherited.
  'src/kw/Foo.java': `package kw;

public @interface Foo { String a(); }
`,
  'src/kw/Bar.java': `package kw;

public class Bar { public static class Tag { public Tag() { } } }
`,
  'src/kw/Base.java': `package kw;

public class Base { public static class Tag { public Tag() { } } }
`,
  'src/kw/Sub.java': `package kw;

@Foo(a = "class Sub extends Bar {") public class Sub extends Base { }
`,
  'src/kw/UsesKw.java': `package kw;

public class UsesKw {
    Object annotationString() { return new Sub.Tag(); }
}
`,
  // A member type inherited through a dotted supertype's tail, beside a top-level namesake.
  'src/h/Parent.java': `package h;

public class Parent {
    public static class Base {
        public static class Config { public static class Builder { public Builder() { } } }
    }
}
`,
  'src/h/Holder.java': `package h;

public class Holder extends Parent { }
`,
  'src/h/Config.java': `package h;

public class Config { public static class Builder { public Builder() { } } }
`,
  'src/h/Sub.java': `package h;

public class Sub extends Holder.Base {
    Object inheritedTail() { return new Config.Builder(); }
}
`,
  'src/h/UsesH.java': `package h;

public class UsesH {
    Object throughHolder() { return new Holder.Base.Config.Builder(); }
    Object throughSub() { return new Sub.Config.Builder(); }
}
`,
};

describe('Java: new Outer.Inner(...) builds Outer\'s Inner (#3722)', () => {
  it('honours the qualifier against same-package, imported and other nested namesakes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-qualified-new-'));
    roots.push(root);
    for (const [rel, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const built = (method: string): string[] => {
        const from = cg.getNodesByName(method).find((n) => n.kind === 'method')!;
        return cg.getOutgoingEdgesFrom([from.id], ['instantiates']).map((e) => cg.getNode(e.target)!.qualifiedName).sort();
      };
      // Qualified by a type: that type's member, not the same-package or imported namesake.
      expect(built('byEval')).toEqual(['c::Eval::Attribute']);
      expect(built('byImported')).toEqual(['c::Eval::Tag']);
      expect(built('generic')).toEqual(['c::Eval::Box']);
      expect(built('diamond')).toEqual(['c::Eval::Box']);
      expect(built('anonymous')).toEqual(['c::Eval::Attribute']);
      // Fully qualified, from a file with its own nested namesake.
      expect(built('fullyQualified')).toEqual(['c::Eval::Attribute']);
      expect(built('qualifiedInOther')).toEqual(['c::Eval::Attribute']);
      // A member type the qualifier only inherits: no edge (not followed).
      expect(built('inherited')).toEqual([]);
      // A type outside the project names nothing in it.
      expect(built('external')).toEqual([]);
      // Unchanged: bare names, a package qualifier, inside the owner or a subtype.
      expect(built('byOwn')).toEqual(['a::Attribute']);
      expect(built('bareImported')).toEqual(['x::Tag']);
      expect(built('packageQualified')).toEqual(['a::Attribute']);
      expect(built('insideOwner')).toEqual(['c::Eval::Attribute']);
      expect(built('inOther')).toEqual(['d::Other::Attribute']);
    } finally {
      cg.close();
    }
  });

  it('reads the qualifier as the file sees it, and gives no edge for a member type it only inherits', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-qualified-new-inherited-'));
    roots.push(root);
    for (const [rel, content] of Object.entries(INHERITED)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const built = (method: string): string[] => {
        const from = cg.getNodesByName(method).find((n) => n.kind === 'method')!;
        return cg.getOutgoingEdgesFrom([from.id], ['instantiates']).map((e) => cg.getNode(e.target)!.qualifiedName).sort();
      };
      expect(built('viaImport')).toEqual(['x::Sub::Attribute']);
      // Inherited member types are not followed: no edge, never a namesake.
      expect(built('viaInherited')).toEqual([]);
      expect(built('hidden')).toEqual([]);
      expect(built('farther')).toEqual([]);
      expect(built('samePackageSuper')).toEqual([]);
      expect(built('deepThroughSub')).toEqual([]);
    } finally {
      cg.close();
    }
  });

  it('gives no edge for a member type of a supertype, in the project or outside it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-qualified-new-reach-'));
    roots.push(root);
    for (const [rel, content] of Object.entries(SUPERTYPE_REACH)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const built = (method: string): string[] => {
        const from = cg.getNodesByName(method).find((n) => n.kind === 'method')!;
        return cg.getOutgoingEdgesFrom([from.id], ['instantiates']).map((e) => cg.getNode(e.target)!.qualifiedName).sort();
      };
      expect(built('libraryTag')).toEqual([]);
      expect(built('writtenPackage')).toEqual([]);
    } finally {
      cg.close();
    }
  });
  it('gives no edge for an inherited member type, whatever the class header says', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-qualified-new-headers-'));
    roots.push(root);
    for (const [rel, content] of Object.entries(HEADERS)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const built = (method: string): string[] => {
        const from = cg.getNodesByName(method).find((n) => n.kind === 'method')!;
        return cg.getOutgoingEdgesFrom([from.id], ['instantiates']).map((e) => cg.getNode(e.target)!.qualifiedName).sort();
      };
      expect.soft(built('typeParameterBound')).toEqual([]);
      expect.soft(built('typeParametersSkipped')).toEqual([]);
      expect.soft(built('recordBound')).toEqual([]);
      expect.soft(built('nestedOnOneLine')).toEqual([]);
      expect.soft(built('secondOnOneLine')).toEqual([]);
      expect.soft(built('firstOnOneLine')).toEqual([]);
      expect.soft(built('importNotHidden')).toEqual([]);
      expect.soft(built('headFirst')).toEqual([]);
      expect.soft(built('permitted')).toEqual([]);
      expect.soft(built('deepTypeArgument')).toEqual([]);
      expect.soft(built('enclosingInherits')).toEqual([]);
      expect.soft(built('enclosingUnknown')).toEqual([]);
    } finally {
      cg.close();
    }
  });
  it('links a declared member type however the class is written, and never an inherited one\'s namesake', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-qualified-new-direct-'));
    roots.push(root);
    for (const [rel, content] of Object.entries(DIRECT)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const built = (method: string): string[] => {
        const from = cg.getNodesByName(method).find((n) => n.kind === 'method')!;
        return cg.getOutgoingEdgesFrom([from.id], ['instantiates']).map((e) => cg.getNode(e.target)!.qualifiedName).sort();
      };
      expect.soft(built('annotated')).toEqual(['c::Eval::Attribute']);
      expect.soft(built('nestedInHierarchy')).toEqual(['p::Token::Kind']);
      expect.soft(built('annotationString')).toEqual([]);
      // Known limit, as before this change: Config is inherited (Parent.Base's), so
      // the top-level namesake the file has in reach is linked.
      expect.soft(built('inheritedTail')).toEqual(['h::Config::Builder']);
      expect.soft(built('throughHolder')).toEqual([]);
      expect.soft(built('throughSub')).toEqual([]);
    } finally {
      cg.close();
    }
  });
});

/** Writes `files` under a fresh root and returns it. */
function project(prefix: string, files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

/** The qualified names `method` instantiates in `cg`. */
function builtBy(cg: CodeGraph, method: string): string[] {
  const from = cg.getNodesByName(method).find((n) => n.kind === 'method')!;
  return cg.getOutgoingEdgesFrom([from.id], ['instantiates']).map((e) => cg.getNode(e.target)!.qualifiedName).sort();
}

describe('Java: new Q.Inner(...) reads Q from the reference\'s own file (#3722)', () => {
  it('links a member type imported by its own name or through its owner, and a sync agrees with a full index', async () => {
    const root = project('cg-java-qualified-new-sync-', {
      'src/c/Outer.java': `package c;

public class Outer {
    public static class Q { public static class Inner { public Inner() { } } }
}
`,
      'src/p/Config.java': `package p;

public class Config { public static class Builder { public Builder() { } } }
`,
      'src/u/Single.java': `package u;

import c.Outer.Q;

public class Single {
    Object importedMember() { return new Q.Inner(); }
}
`,
      'src/u/Demand.java': `package u;

import c.Outer.*;

public class Demand {
    Object onDemandMember() { return new Q.Inner(); }
}
`,
      'src/q/User.java': `package q;

import p.Config;

public class User {
    Object importedConfig() { return new Config.Builder(); }
}
`,
    });
    const cg = await CodeGraph.init(root, { index: true });
    try {
      expect.soft(builtBy(cg, 'importedMember')).toEqual(['c::Outer::Q::Inner']);
      expect.soft(builtBy(cg, 'onDemandMember')).toEqual(['c::Outer::Q::Inner']);
      expect.soft(builtBy(cg, 'importedConfig')).toEqual(['p::Config::Builder']);
      // Another file gains, then loses, a member type of the qualifier's name:
      // no reference to it changes, in a sync or a full index.
      for (const other of ['package x;\n\npublic class Other { public static class Config { } }\n', 'package x;\n\npublic class Other { }\n']) {
        fs.mkdirSync(path.join(root, 'src/x'), { recursive: true });
        fs.writeFileSync(path.join(root, 'src/x/Other.java'), other);
        await cg.sync();
        const full = project('cg-java-qualified-new-full-', {});
        fs.cpSync(path.join(root, 'src'), path.join(full, 'src'), { recursive: true });
        const fresh = await CodeGraph.init(full, { index: true });
        try {
          expect.soft(builtBy(cg, 'importedConfig')).toEqual(['p::Config::Builder']);
          expect.soft(builtBy(fresh, 'importedConfig')).toEqual(['p::Config::Builder']);
        } finally {
          fresh.close();
        }
      }
    } finally {
      cg.close();
    }
  });

  it('gives no edge for a qualifier outside the project, even beside an import of the bare name', async () => {
    const root = project('cg-java-qualified-new-outside-', {
      'src/com/app/Tag.java': `package com.app;

public class Tag { public Tag(String n) { } }
`,
      'src/b/User.java': `package b;

import com.app.Tag;
import org.lib.Evaluator;

public class User {
    Object libraryQualifier() { return new Evaluator.Tag("x"); }
    Object bareStill() { return new Tag("x"); }
}
`,
    });
    const cg = await CodeGraph.init(root, { index: true });
    try {
      expect.soft(builtBy(cg, 'libraryQualifier')).toEqual([]);
      expect.soft(builtBy(cg, 'bareStill')).toEqual(['com.app::Tag']);
    } finally {
      cg.close();
    }
  });

  it('reads Q as a local class of the method around the reference before any top-level, imported or package type', async () => {
    const root = project('cg-java-qualified-new-local-', {
      'src/p/Config.java': `package p;

public class Config { public static class Builder { public Builder() { } } }
`,
      'src/p/U.java': `package p;

public class U {
    void declares() {
        class Config { class Builder { } }
        Object localBuilder = new Config.Builder();
    }
    void lacks() {
        class Config { class Other { } }
        Object noLocalBuilder = new Config.Builder();
    }
    void after() {
        Object topLevelBuilder = new Config.Builder();
        class Config { class Builder { } }
    }
    void none() {
        Object plainBuilder = new Config.Builder();
    }
}
`,
    });
    const cg = await CodeGraph.init(root, { index: true });
    try {
      expect.soft(builtBy(cg, 'declares')).toEqual(['p::U::declares::Config::Builder']);
      // The local Config declares no Builder: no edge, never the top-level one's.
      expect.soft(builtBy(cg, 'lacks')).toEqual([]);
      // A local class is in scope only from its declaration on.
      expect.soft(builtBy(cg, 'after')).toEqual(['p::Config::Builder']);
      expect.soft(builtBy(cg, 'none')).toEqual(['p::Config::Builder']);
    } finally {
      cg.close();
    }
  });

  it('known limit: a Q an inner type inherits is not seen, and an outer type\'s Q is linked (as before this change)', async () => {
    // javac means Base.Q.Name here; member types a type only inherits are not followed.
    const root = project('cg-java-qualified-new-t1-', {
      'src/p/Base.java': `package p;

public class Base { public static class Q { public static class Name { } } }
`,
      'src/p/Outer.java': `package p;

public class Outer {
    static class Q { static class Name { } }
    static class Inner extends Base {
        Object inheritedQ() { return new Q.Name(); }
    }
}
`,
    });
    const cg = await CodeGraph.init(root, { index: true });
    try {
      expect(builtBy(cg, 'inheritedQ')).toEqual(['p::Outer::Q::Name']);
    } finally {
      cg.close();
    }
  });

  it('reads a file\'s imports once, not once for each construction', async () => {
    // N classes, a file importing each and building each one's member type.
    const read = async (n: number): Promise<number> => {
      const ids = Array.from({ length: n }, (_, i) => i);
      const root = project(`cg-java-qualified-new-work-${n}-`, {
        'src/q/Classes.java': `package q;\n\n${ids.map((i) => `class C${i} { static class Inner { Inner() { } } }`).join('\n')}\n`,
        'src/u/User.java': `package u;\n\n${ids.map((i) => `import q.C${i};`).join('\n')}\n\npublic class User {\n${ids.map((i) => `    Object m${i}() { return new C${i}.Inner(); }`).join('\n')}\n}\n`,
      });
      // Count the elements read out of the file's set of imports, each time it is gone through.
      const proto = Set.prototype as unknown as { [Symbol.iterator]: (this: Set<unknown>) => Iterator<unknown> };
      const iterate = proto[Symbol.iterator];
      let elements = 0;
      proto[Symbol.iterator] = function (this: Set<unknown>) {
        if (this.size === n && iterate.call(this).next().value === 'q.C0') elements += this.size;
        return iterate.call(this);
      };
      let cg: CodeGraph;
      try {
        cg = await CodeGraph.init(root, { index: true });
      } finally {
        proto[Symbol.iterator] = iterate;
      }
      try {
        expect(builtBy(cg, 'm0')).toEqual(['q::C0::Inner']);
        expect(builtBy(cg, `m${n - 1}`)).toEqual([`q::C${n - 1}::Inner`]);
      } finally {
        cg.close();
      }
      return elements;
    };
    const small = await read(200);
    const large = await read(800);
    // Four times the imports and constructions: about four times the reading, never sixteen.
    expect(large, `import elements read: ${small} at 200, ${large} at 800`).toBeLessThan(6 * Math.max(small, 200));
  }, 120000);
});
