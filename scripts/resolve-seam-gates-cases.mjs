// Small projects that take each branch of the seam gates (RES-9), indexed in
// check mode by __tests__/kernel-resolve-seam-gates.test.ts (in the process,
// through src/) and by scripts/resolve-seam-gates-harness.mjs (through dist/):
// every call of a routed function is answered by both engines and compared,
// and the kernel counts the branch each answer took. Written beside the
// projects the reference's own tests index
// (__tests__/fixtures/kernel-resolve/seam-gates-projects.json).

/**
 * Every branch label the kernel counts (seam_gates.rs `branch`): the test file requires each. Two
 * more are counted and not required here: `preferPythonImplementation:memo` (a memo hit: the
 * memos' own test holds it) and `gateTypeParameter:scala value parameter` (reached only where a
 * strategy resolves the call first, as on cats: the real projects' table holds it), and
 * `gateTypeParameter:kept, not a capitalized name` (since the route keeps every such call back
 * outside Scala, a Scala type reference written in lower case; the generated data cases take it).
 */
export const BRANCHES = [
  'gateTypeParameter:scala out of scope, no type',
  'gateTypeParameter:scala out of scope, none in scope',
  'gateTypeParameter:scala retarget',
  'gateTypeParameter:cpp member of the default',
  'gateTypeParameter:cpp template parameter',
  'gateTypeParameter:type parameter',
  'gateTypeParameter:kept, no type reference',
  'gateTypeParameter:kept, no type parameter of the name',
  'preferPythonImplementation:not a Python def',
  'preferPythonImplementation:one def of the name',
  'preferPythonImplementation:no stub',
  'preferPythonImplementation:stub, implementation below',
  'preferPythonImplementation:stub, none below',
  'gateSwiftTypeTarget:not a Swift type',
  'gateSwiftTypeTarget:bare, in scope',
  'gateSwiftTypeTarget:qualified, fits',
  'gateSwiftTypeTarget:no declaration',
  'gateSwiftTypeTarget:another declaration',
  'resolveSwiftTypePathCall:a nested type',
  'resolveSwiftTypePathCall:a member',
  'resolveSwiftTypePathCall:a reducer\'s case',
  'resolveSwiftTypePathCall:nothing on the path',
];

export const BRANCH_PROJECTS = [
  {
    name: 'scala type and value parameters, out-of-scope members',
    files: {
      'src/Inst.scala': `package app
object Inst {
  implicit def A: Int = 1
  case class Cfg(f: Int)
}
object Fns {
  def f(a: Int, b: Int): Int = a
  def g(x: Int): Int = x
}
`,
      'src/Seqs.scala': `package app
object Seqs {
  def zipWith[A, B, C](fa: List[A], fb: List[B])(f: (A, B) => C): List[C] = fa.zip(fb).map { case (a, b) => f(a, b) }
  def run(implicit G: Ordering[Int], using: Int)(val x: Int): Int = G.compare(x, using)
  def apply2(f: Int => Int, @deprecated("x") g: Int => Int)(implicit h: Int): Int = f(g(h))
}
trait Heyting[@sp(Int, Long) A] {
  def and(a: A, b: A): A
}
class Box[+A, -B](a: A) { def get: A = a }
`,
      'src/Eval.scala': `package app
sealed abstract class Eval[A]
object Eval {
  final case class FlatMap[A](run: A) extends Eval[A]
  val Limit: Int = 3
}
`,
      'src/FlatMap.scala': `package app
trait FlatMap[F[_]] {
  def flatMap[A, B](fa: F[A])(f: A => F[B]): F[B]
}
`,
      'src/Use.scala': `package app
object Use {
  def go(x: FlatMap[List]): Int = Limit
  def other(y: Eval.FlatMap[Int]): Int = 1
  val h: Inst.Cfg = null
}
`,
      'src/Imported.scala': `package app
import app.Eval._
object Imported {
  val l: Int = Limit
  def make: FlatMap[Int] = null
}
`,
      'src/Local.scala': `package app
class LocalSpec {
  def t1(): Unit = { case class B(); val b = B() }
  def t2(): B = null
}
`,
    },
  },
  {
    name: 'java, kotlin, typescript, dart, go, swift, rust, csharp type parameters',
    files: {
      'src/Box.java': `package p;
public class Box<T extends Comparable<T>> {
  public <U> U map(T value, Class<U> type) { return null; }
  public static <K, V> java.util.Map<K, V> of(K k, V v) { return null; }
  T get() { return null; }
}
class T {}
class U {}
class K {}
`,
      'src/Repo.kt': `package p
interface Repository<T> { fun save(entity: T): T }
fun <R> first(xs: List<R>): R = xs[0]
class R
inline fun <reified Q> make(): Q = TODO()
class Q
`,
      'src/heads.ts': `export class Foo<T extends Bar, U = string> {
  get(x: T): U { return null as any; }
}
export function pick<K extends keyof Obj, V>(k: K): V { return null as any; }
export class Bar {}
export class T {}
export interface Obj {}
export type K = string;
`,
      'lib/store.dart': `class Store<T> {
  T? value;
  T read() => value!;
}
class T {}
`,
      'pool.go': `package pool

type Pool[T any] struct{ items []T }

func (p *Pool[T]) Get() T { return p.items[0] }
func (LazyLoader[K, V]) Load(k K) V { var v V; return v }

type LazyLoader[K comparable, V any] struct{}
type T struct{}
type K struct{}
type item struct{}

func mk() item { return item{} }
`,
      'Sources/Stack.swift': `struct Stack<Element> {
  var items: [Element] = []
  func top() -> Element? { return items.last }
}
struct Element {}
`,
      'src/lib.rs': `pub struct Wrapper<T: Display> { inner: T }
impl<T: Display> Wrapper<T> {
  pub fn get(&self) -> &T { &self.inner }
}
pub struct T;
pub trait Display {}
`,
      'src/Gen.cs': `namespace P {
  public class Gen<T> where T : class {
    public T Make<TOut>(TOut x) { return default; }
  }
  public class T {}
  public class TOut {}
}
`,
    },
  },
  {
    name: 'cpp template parameters with and without defaults',
    files: {
      'cache.h': `#pragma once
class ClockCacheShard {
 public:
  static int ComputeHash(int k);
};
class TcParser {
 public:
  static int ParseLoop(int x);
};
template <class CacheShard>
class ShardedCache {
 public:
  int Hash(int k) { return CacheShard::ComputeHash(k); }
};
template <typename Parser = TcParser>
class Reader {
 public:
  int Read(int x) { return Parser::ParseLoop(x); }
};
template <typename T, int N = 0, class Alloc = std::allocator<T>>
class Vec {
 public:
  int size() { return Alloc::max_size(); }
};
`,
      'cache.cc': `#include "cache.h"
int ClockCacheShard::ComputeHash(int k) { return k; }
int TcParser::ParseLoop(int x) { return x; }
`,
    },
  },
  {
    name: 'python overload stubs',
    files: {
      'lib.py': `from typing import overload, Union
import typing as t
from typing import overload as ov


@overload
def go(x: int) -> int: ...
@overload
def go(x: str) -> str: ...
def go(x):
    return helper(x)


@t.overload
def two(x: int) -> int: ...
@t.overload
def two(x: str) -> str: ...
def two(x):
    return x


@ov
def three(x: int) -> int: ...
def three(x):
    return x


@overload
def only(x: int) -> int: ...
@overload
def only(x: str) -> str: ...


@decorate(
    1,
    2,
)
def deco(x):
    return x
def deco(x, y):
    return y


def helper(x):
    return x


class Shape:
    @overload
    def area(self, x: int) -> int: ...
    @overload
    def area(self, x: str) -> str: ...
    def area(self, x):
        return x


def decorate(*a):
    return lambda f: f
`,
      'main.py': `from lib import go, two, three, only, deco, Shape, helper

go(1)
go("a")
two(1)
three(1)
only(1)
deco(1)
helper(2)
Shape().area(1)
s = Shape()
s.area(2)
`,
      'plum_use.py': `from plum import overload, dispatch

@overload
def f(x: int) -> int:
    return 1
@overload
def f(x: str) -> str:
    return "a"

f(1)
`,
    },
  },
  {
    name: 'swift extensions, nested types, qualified names, type paths and reducers',
    files: {
      'Sources/App/Views.swift': `import SwiftUI

extension View {
  func card() -> some View { self }
}

struct HomeView: View {
  @State var count = 0
  var body: some View { Text("Hi") }
}

enum API {
  enum PackageController {
    enum GetRoute {
      static func query(on db: Int) -> Int { db }
      struct Model { let name: String }
    }
  }
}

extension API.PackageController.GetRoute {
  static func helper() -> Int { 1 }
}

struct Build { struct Id {} }
struct Package { struct Id {} }

func use() {
  let a: Build.Id = Build.Id()
  let m = API.PackageController.GetRoute.Model(name: "x")
  _ = API.PackageController.GetRoute.query(on: 1)
  _ = API.PackageController.Nothing.call()
  _ = m
  _ = a
}
`,
      'Sources/App/Accounts.swift': `final class AccountsListViewModel {
  struct State { var items: [Int] = [] }
  var state = State()
}

struct Other {
  var s: State? = nil
}
`,
      'Sources/App/Feature.swift': `import ComposableArchitecture

@Reducer
enum Path {
  case detail(Detail)
  case settings(Settings)
}

struct Detail {}
struct Settings {}

func route() -> Path.State {
  return Path.State.detail(Detail())
}
`,
      'Sources/App/Ext.swift': `extension String {
  func shout() -> String { self }
}

extension Color {
  static let brand = Color.red
}

struct Color {}
`,
    },
  },
  {
    name: 'csharp and kotlin overrides of overloads',
    files: {
      'src/Store.cs': `namespace S {
  public interface IStore {
    object Put(string key);
    object Put(int key, double count);
  }
  public class Store : IStore {
    [Obsolete("Put(int) instead")]
    public object Put(String key) { return null; }
    public object Put(int key, double count) { return null; }
    object IStore.Put(string key) { return null; }
  }
}
`,
      'src/Service.java': `package s;
import java.util.List;
public interface Service {
  Object putValue(String key);
  Object putValue(List<String> keys, double count);
  <A> A appendTo(A target, String s);
}
`,
      'src/ServiceImpl.java': `package s;
import java.util.List;
public class ServiceImpl implements Service {
  public Object putValue(String key) { return null; }
  public Object putValue(List<String> keys, double count) { return null; }
  public Object putValue(final java.lang.String key, int extra) { return null; }
  public <A> A appendTo(A target, String s) { return target; }
  public StringBuilder appendTo(StringBuilder target, String s) { return target; }
}
`,
      'src/KService.kt': `package s
class KService : Service {
  override fun putValue(key: String): Any? = null
  override fun putValue(keys: List<String>, count: Double): Any? = null
  override fun <A> appendTo(target: A, s: String): A = target
}
`,
      'src/Repo.scala': `package s
trait Repo[T] {
  def save(entity: T): T
  def save(entity: T, flush: Boolean): T
}
class StringRepo extends Repo[String] {
  def save(entity: String): String = entity
  def save(entity: String, flush: Boolean): String = entity
}
`,
    },
  },
];
