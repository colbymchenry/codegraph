/**
 * A project that reuses the same type names across many files indexes in the
 * time its size asks for.
 *
 * A compiler's test suite is thousands of small independent files, each with
 * its own `P`, `S` and `C`: Swift's has 264 protocols named `P`. A supertype is
 * found by name, so the walk up a class's supertypes for an inherited method
 * (`D.shared()`, where `shared` is the base class's) reached every declaration
 * of each name, and every class of a level that named `P` went through all the
 * declarations of `P` again. The Swift compiler's 1,838 test files had settled
 * almost none of their references after 200 seconds.
 *
 * The walk is now made by name, once per name, and shared between lookups. What
 * it finds must be what it found before: the method of the NEAREST supertype
 * first, never a same-named class's of another language, Python's base that a
 * file imports from outside the project left out, and the receiver's own name
 * reached again (a name cycle) handled as the class-by-class walk handles it.
 * The last test pins every call edge of a small project of repeated names, as
 * the class-by-class walk made them.
 *
 * The time allowed is generous, for a loaded machine: the large case takes a
 * few seconds, where it took minutes.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 60_000 });

/** What the large case may take. */
const ALLOWED_MS = 60_000;

/** A Swift test file of the compiler-suite shape: its own `P`, `P1`, `C` and `S`, and a class named for it. */
const swiftNamesake = (i: number): string => `protocol P {
  func shared()
  func only${i}()
}

protocol P1: P {
  func step()
}

class C: P1 {
  func shared() {}
  func only${i}() {}
  func step() {}
}

class D${i}: C {
  func run() {
    D${i}.shared()
    D${i}.step()
    D${i}.only${i}()
    D${i}.missing()
  }
}

struct S: P1 {
  func shared() {}
  func only${i}() {}
  func step() {}
}
`;

/** A small project of repeated names, in the languages whose supertypes the walk reads. */
const REPEATED_NAMES: Record<string, string> = {
  // Swift: the same names in several files, a chain three levels deep, a
  // method on the nearest supertype and another on a farther one.
  'swift/one.swift': `protocol P {
  func shared()
}

class Base {
  func far() {}
}

class C: Base, P {
  func shared() {}
  func near() {}
}

class D1: C {
  func run() {
    D1.near()
    D1.far()
    D1.shared()
    D1.nowhere()
  }
}
`,
  'swift/two.swift': `class Base {
  func far() {}
  func near() {}
}

class C: Base {
  func other() {}
}

class D2: C {
  func run() {
    D2.near()
    D2.other()
    D2.far()
    D2.shared()
  }
}
`,
  'swift/three.swift': `protocol P {
  func shared()
  func deep()
}

class Top {
  func deep() {}
}

class C: Top {
  func lone() {}
}

class D3: C {
  func run() {
    D3.lone()
    D3.deep()
    D3.far()
  }
}
`,
  // Swift: supertype names that lead back to the receiver's own name.
  'swift/cycle.swift': `class Spin: Ring {
  func go() {
    Spin.turn()
    Spin.twist()
    Spin.none()
  }
}

class Ring: Spin {
}
`,
  'swift/cycle2.swift': `class Spin {
  func turn() {}
}

class Ring {
  func twist() {}
}
`,
  // Swift: a supertype name whose method only a Kotlin class of that name has.
  'swift/kid.swift': `class Shape {
}

class Kid: Shape {
  func go() {
    Kid.onlyKotlin()
  }
}
`,
  'kotlin/Shape.kt': `open class Shape {
    fun onlyKotlin() {}
}
`,
  // Kotlin: the same names in two files, supertypes read from each class head.
  'kotlin/One.kt': `interface P {
    fun shared()
}

open class Base {
    fun far() {}
}

open class C : Base(), P {
    override fun shared() {}
    fun near() {}
}

class K1 : C() {
    fun run() {
        K1.near()
        K1.far()
        K1.shared()
    }

    companion object {
        fun make() = K1()
    }
}
`,
  'kotlin/Two.kt': `open class Base {
    fun far() {}
    fun near() {}
}

open class C : Base() {
    fun other() {}
}

class K2 : C() {
    fun run() {
        K2.near()
        K2.other()
        K2.far()
    }

    companion object {
        fun make() = K2()
    }
}
`,
  // Python: a base imported from outside the project is not the project's class of that name.
  'py/models.py': `class Enum:
    def values(self):
        return []


class Base:
    def values(self):
        return []
`,
  'py/color.py': `from enum import Enum
from models import Base


class Color(Enum):
    RED = 1

    def use(self):
        return Color.values()


class Shade(Base):
    def use(self):
        return Shade.values()
`,
  // Java, as protobuf generates it: nested classes all named `Builder`, in two
  // files, each naming `Builder` itself (through a qualified generic base) and
  // an interface of its own.
  'java/a/Protos.java': `package p;

public final class Protos {
  public interface AOrBuilder {
    int getA();
  }

  public static final class A extends GeneratedMessage implements AOrBuilder {
    public int getA() { return 0; }

    public static final class Builder extends GeneratedMessage.Builder<Builder> implements AOrBuilder {
      public void setA(int v) { }
      public void clear() { }
      public void run() {
        Builder.setA(1);
        Builder.setB(2);
        Builder.setC(3);
        Builder.fromB();
        Builder.nothingHasThis();
      }
    }
  }

  public interface BOrBuilder {
    int getB();
    void fromB();
  }

  public static final class B extends GeneratedMessage implements BOrBuilder {
    public int getB() { return 0; }

    public static final class Builder extends GeneratedMessage.Builder<Builder> implements BOrBuilder {
      public void setB(int v) { }
      public void clear() { }
    }
  }
}
`,
  'java/b/Others.java': `package p;

public final class Others {
  public interface COrBuilder {
    void fromC();
  }

  public static final class C extends GeneratedMessage implements COrBuilder {
    public static final class Builder extends GeneratedMessage.Builder<Builder> implements COrBuilder {
      public void setC(int v) { }
    }
  }

  public interface DOrBuilder {
    void fromD();
  }

  public static final class D extends GeneratedMessage implements DOrBuilder {
    public static final class Builder extends GeneratedMessage.Builder<Builder> implements DOrBuilder {
      public void setD(int v) { }
      public void clear() { }
    }
  }

  public static final class E extends GeneratedMessage {
    public static final class Builder extends GeneratedMessage.Builder<Builder> {
      public void setE(int v) { }
    }
  }
}
`,
  'java/User.java': `package p;

public class User {
  void use() {
    builder.setA(1);
    builder.setD(2);
    builder.fromB();
    builder.fromC();
    builder.clear();
    builder.nothingHasThis();
    Builder.setE(3);
    Builder.fromD();
    Builder.clear();
  }
}
`,
};

/** Every call edge of REPEATED_NAMES as the class-by-class walk made them: `file caller -> file callee`. */
const REPEATED_NAMES_CALLS = [
  'java/User.java p::User::use -> java/a/Protos.java p::Protos::A::Builder::clear',
  'java/User.java p::User::use -> java/a/Protos.java p::Protos::A::Builder::setA',
  'java/User.java p::User::use -> java/a/Protos.java p::Protos::BOrBuilder::fromB',
  'java/User.java p::User::use -> java/b/Others.java p::Others::COrBuilder::fromC',
  'java/User.java p::User::use -> java/b/Others.java p::Others::D::Builder::setD',
  'java/User.java p::User::use -> java/b/Others.java p::Others::DOrBuilder::fromD',
  'java/User.java p::User::use -> java/b/Others.java p::Others::E::Builder::setE',
  'java/a/Protos.java p::Protos::A::Builder::run -> java/a/Protos.java p::Protos::A::Builder::setA',
  'java/a/Protos.java p::Protos::A::Builder::run -> java/a/Protos.java p::Protos::B::Builder::setB',
  'java/a/Protos.java p::Protos::A::Builder::run -> java/a/Protos.java p::Protos::BOrBuilder::fromB',
  'java/a/Protos.java p::Protos::A::Builder::run -> java/b/Others.java p::Others::C::Builder::setC',
  'java/a/Protos.java p::Protos::AOrBuilder::getA -> java/a/Protos.java p::Protos::A::getA',
  'java/a/Protos.java p::Protos::BOrBuilder::getB -> java/a/Protos.java p::Protos::B::getB',
  'kotlin/One.kt K1::run -> kotlin/One.kt Base::far',
  'kotlin/One.kt K1::run -> kotlin/One.kt C::near',
  'kotlin/One.kt K1::run -> kotlin/One.kt C::shared',
  'kotlin/One.kt P::shared -> kotlin/One.kt C::shared',
  'kotlin/Two.kt K2::run -> kotlin/One.kt Base::far',
  'kotlin/Two.kt K2::run -> kotlin/One.kt C::near',
  'kotlin/Two.kt K2::run -> kotlin/Two.kt C::other',
  'py/color.py Shade::use -> py/models.py Base::values',
  'swift/cycle.swift Spin::go -> swift/cycle2.swift Ring::twist',
  'swift/cycle.swift Spin::go -> swift/cycle2.swift Spin::turn',
  'swift/one.swift D1::run -> swift/one.swift Base::far',
  'swift/one.swift D1::run -> swift/one.swift C::near',
  'swift/one.swift D1::run -> swift/one.swift C::shared',
  'swift/three.swift D3::run -> swift/one.swift Base::far',
  'swift/three.swift D3::run -> swift/three.swift C::lone',
  'swift/three.swift D3::run -> swift/three.swift Top::deep',
  'swift/two.swift D2::run -> swift/one.swift Base::far',
  'swift/two.swift D2::run -> swift/one.swift C::near',
  'swift/two.swift D2::run -> swift/one.swift C::shared',
  'swift/two.swift D2::run -> swift/two.swift C::other',
];

describe('a project that reuses type names across many files', () => {
  let dir: string;
  let cg: CodeGraph | null = null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-namesakes-'));
  });

  afterEach(() => {
    cg?.close();
    cg = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function index(files: Record<string, string>): Promise<number> {
    for (const [file, content] of Object.entries(files)) {
      const full = path.join(dir, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    cg = await CodeGraph.init(dir);
    const started = Date.now();
    await cg.indexAll();
    return Date.now() - started;
  }

  /** The call edges out of a file, as `caller -> file callee`. */
  const callsFrom = (file: string): string[] =>
    cg!.getNodesInFile(file).flatMap((n) => cg!.getOutgoingEdges(n.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => {
        const target = cg!.getNode(e.target);
        return `${n.qualifiedName} -> ${target ? `${target.filePath} ${target.qualifiedName}` : e.target}`;
      }))
      .sort();

  it('a thousand Swift files that each declare the same protocols and classes', async () => {
    const files: Record<string, string> = {};
    const count = 1000;
    for (let i = 0; i < count; i++) files[`test/t${i}.swift`] = swiftNamesake(i);
    expect(await index(files)).toBeLessThan(ALLOWED_MS);
    // A name's declarations are taken in the order the index gives them (by
    // path), so every file's `D.shared()` and `D.step()` reach the first
    // file's `C`: the nearest supertype, not the protocols `P1` and `P` above
    // it. `D.only7()` is the `C` of the one file that has it.
    for (const i of [0, 7, count - 1]) {
      expect([...new Set(callsFrom(`test/t${i}.swift`))], `t${i}`).toEqual([
        `D${i}::run -> test/t0.swift C::shared`,
        `D${i}::run -> test/t0.swift C::step`,
        `D${i}::run -> test/t${i}.swift C::only${i}`,
      ].sort());
    }
  });

  it('every call edge of a small project of repeated names is the one the class-by-class walk made', async () => {
    await index(REPEATED_NAMES);
    const calls = Object.keys(REPEATED_NAMES).sort().flatMap((file) => callsFrom(file).map((edge) => `${file} ${edge}`));
    expect([...new Set(calls)].sort()).toEqual(REPEATED_NAMES_CALLS);
    // The nearest supertype first: D2's `C` (a level up) has `near` in another
    // file, and its `Base` (two levels up) has one in its own.
    expect(calls).toContain('swift/two.swift D2::run -> swift/one.swift C::near');
    // A Swift class named `Shape` has no `onlyKotlin`: the Kotlin `Shape`'s is no candidate.
    expect(calls.filter((edge) => edge.includes('onlyKotlin'))).toEqual([]);
    // Color's `Enum` is the standard library's: the project's `Enum.values` is not reached.
    expect(calls.filter((edge) => edge.startsWith('py/color.py Color::'))).toEqual([]);
    expect(calls).toContain('py/color.py Shade::use -> py/models.py Base::values');
  });
});
