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
      expect.soft(built('inheritedTail')).toEqual([]);
      expect.soft(built('throughHolder')).toEqual([]);
      expect.soft(built('throughSub')).toEqual([]);
    } finally {
      cg.close();
    }
  });
});
