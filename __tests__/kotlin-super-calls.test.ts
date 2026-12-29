/**
 * Kotlin `super.m()`, `super<Type>.m()`, and `super@Outer.m()` calls (#3977).
 *
 * The extractor records a `super` call under the method's bare name. Before
 * this fix, `super.close()` inside an override lost its edge (matched its own
 * method and was dropped by the super self-call gate), `super.close()` from
 * another method of the subclass linked the subclass's own override instead of
 * the base's, and `super<Named>.name()` had no link. Meanwhile, a `super` call
 * whose superclass lives outside the project (e.g., Android's `Activity`) must
 * stay unresolved rather than linking an unrelated class's method of the same
 * name.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const FILES: Record<string, string> = {
  'app/Main.kt': `package app

open class Base {
    open fun close(): String = "base"
}

class Sub : Base() {
    override fun close(): String {
        return super.close()
    }

    fun stop(): String {
        return super.close()
    }

    fun bothOnOneLine(): String = super.close() + close()
}

interface Named {
    fun name(): String = "named"
    fun abstractOnly(x: Int = 1): String
}

class Both : Named {
    override fun name(): String = super<Named>.name()
    override fun abstractOnly(x: Int): String = "both"
}
`,
  'app/Disambiguate.kt': `package app

interface Left {
    fun pick(): String = "left"
}

interface Right {
    fun pick(): String = "right"
}

class Choice : Left, Right {
    override fun pick(): String = super<Left>.pick() + super<Right>.pick()
}

open class GrandBase {
    open fun deep(): String = "grand"
}

open class MidBase : GrandBase()

class Leaf : MidBase() {
    override fun deep(): String = super.deep()
}

open class OuterBase {
    open fun ping(): String = "outer-base"
}

open class InnerBase {
    open fun ping(): String = "inner-base"
}

open class Outer : OuterBase() {
    override fun ping(): String = "outer"

    inner class Inner : InnerBase() {
        override fun ping(): String = super.ping() + super@Outer.ping()
    }
}
`,
  'app/External.kt': `package app

class Unrelated {
    fun onCreate(): String = "unrelated"
    fun onStart(): String = "unrelated-start"
}

class MyActivity : ExternalActivity() {
    override fun onCreate(): String {
        return super.onCreate()
    }

    fun restart(): String {
        return super.onCreate() + super.onStart()
    }
}
`,
  'app/other/RemoteBase.kt': `package app.other

open class RemoteBase {
    open fun flush(): String = "remote"
}
`,
  'app/CrossFile.kt': `package app

import app.other.RemoteBase

class LocalSub : RemoteBase() {
    override fun flush(): String {
        return super.flush()
    }
}
`,
  'app/AbstractVsDefault.kt': `package app

abstract class AbstractContract {
    abstract fun label(prefix: String = "a"): String
}

interface DefaultLabel {
    fun label(prefix: String = "d"): String = prefix
}

class ConcreteLabel : AbstractContract(), DefaultLabel {
    override fun label(prefix: String): String = super.label(prefix)
}
`,
  'app/JavaBase.java': `package app;

public class JavaBase {
    public String encode() {
        return "java-base";
    }
}
`,
  'app/KotlinFromJava.kt': `package app

class KotlinFromJava : JavaBase() {
    override fun encode(): String = super.encode()
}

open class HostBase {
    open fun close(): String = "host-base"
}

class Host : HostBase() {
    fun makeAnon(): Base = object : Base() {
        override fun close(): String = super.close()
    }
}
`,
};

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-kotlin-super-'));
  for (const [rel, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
}, 30_000);

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

/** Qualified names of methods called by `callerQname` in `file`. */
function callsFrom(file: string, callerQname: string): string[] {
  const caller = cg.getNodesInFile(file).find((n) => n.qualifiedName === callerQname && n.kind === 'method');
  expect(caller, `${file} ${callerQname}`).toBeDefined();
  return cg
    .getOutgoingEdges(caller!.id)
    .filter((e) => e.kind === 'calls')
    .map((e) => cg.getNode(e.target)!)
    .filter((n) => n.kind === 'method')
    .map((n) => n.qualifiedName)
    .sort();
}

describe('Kotlin super calls (#3977)', () => {
  it('links super.close() inside an override and from another method to Base.close', () => {
    expect(callsFrom('app/Main.kt', 'app::Sub::close')).toEqual(['app::Base::close']);
    expect(callsFrom('app/Main.kt', 'app::Sub::stop')).toEqual(['app::Base::close']);
  });

  it('distinguishes super.close() and bare close() on the same line', () => {
    expect(callsFrom('app/Main.kt', 'app::Sub::bothOnOneLine')).toEqual([
      'app::Base::close',
      'app::Sub::close',
    ]);
  });

  it('links super<Named>.name() to the named interface default implementation', () => {
    expect(callsFrom('app/Main.kt', 'app::Both::name')).toEqual(['app::Named::name']);
  });

  it('disambiguates super<Left>.pick() and super<Right>.pick() by qualifier', () => {
    expect(callsFrom('app/Disambiguate.kt', 'app::Choice::pick')).toEqual([
      'app::Left::pick',
      'app::Right::pick',
    ]);
  });

  it('walks multi-level inheritance to the nearest ancestor defining the method', () => {
    expect(callsFrom('app/Disambiguate.kt', 'app::Leaf::deep')).toEqual(['app::GrandBase::deep']);
  });

  it('resolves labeled super@Outer.ping() on the outer class supertype', () => {
    expect(callsFrom('app/Disambiguate.kt', 'app::Outer::Inner::ping')).toEqual([
      'app::InnerBase::ping',
      'app::OuterBase::ping',
    ]);
  });

  it('resolves cross-file imported superclass super.flush()', () => {
    expect(callsFrom('app/CrossFile.kt', 'app::LocalSub::flush')).toEqual(['app.other::RemoteBase::flush']);
  });

  it('prefers concrete default interface implementation over abstract superclass declaration', () => {
    expect(callsFrom('app/AbstractVsDefault.kt', 'app::ConcreteLabel::label')).toEqual([
      'app::DefaultLabel::label',
    ]);
  });

  it('resolves super.encode() when a Kotlin class extends a Java superclass', () => {
    expect(callsFrom('app/KotlinFromJava.kt', 'app::KotlinFromJava::encode')).toEqual(['app::JavaBase::encode']);
  });

  it('resolves super.close() inside an anonymous object expression to the object supertype', () => {
    const anonClose = cg
      .getNodesInFile('app/KotlinFromJava.kt')
      .find((n) => n.kind === 'method' && n.name === 'close' && n.qualifiedName.includes('<Base$anon@'));
    expect(anonClose).toBeDefined();
    const targets = cg
      .getOutgoingEdges(anonClose!.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => cg.getNode(e.target)!.qualifiedName);
    expect(targets).toEqual(['app::Base::close']);
  });

  it('leaves super calls unresolved when the superclass is outside the project', () => {
    expect(callsFrom('app/External.kt', 'app::MyActivity::onCreate')).toEqual([]);
    expect(callsFrom('app/External.kt', 'app::MyActivity::restart')).toEqual([]);
  });
});
