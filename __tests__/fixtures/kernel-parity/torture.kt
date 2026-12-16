/** KDoc for the file's package. */
package com.example.torture

import com.example.other.OtherClass
import com.example.util.helper
import com.example.wild.*
import com.example.alias.LongName as Short

// line comment run 1
// line comment run 2
fun topLevel(x: Int, s: String): WidgetK {
    val local = x + 1
    return WidgetK(local)
}

/** KDoc on extension fn. */
fun WidgetK.extend(n: Int): Int {
    render()
    return n
}

fun <T> List<T>.genericExt(): T = first()

fun com.example.Qualified.qext() {}

suspend fun suspender(): Unit { helper() }

private internal fun visFn() {}
private val hiddenTop = 1
internal var sharedTop = 2


fun inferred() = helper()

fun nullableRet(): WidgetK? = null

fun lambdaRet(): (Int) -> Unit = { }

expect fun platformThing(): Int

actual fun actualThing(): Int = 1

tailrec fun tailer(n: Int): Int = if (n <= 0) 0 else tailer(n - 1)

infix fun Int.pow(e: Int): Int = this

operator fun WidgetK.plus(o: WidgetK): WidgetK = this

val topVal: Int = 3
var topVar = "s"
const val TOP_CONST = 99
val topDelegated by lazy { WidgetK(1) }
val (destA, destB) = makePair()
val withGetter: Int
    get() = 42
val initLambda: () -> Unit = { caller() }
val initSam = Runnable { caller() }
val handlerList = listOf(::caller)
val initObject = object : Runnable {
    override fun run() {
        caller()
    }
}

class WidgetK(val size: Int, private var name: String = defaultName()) {
    val area: Int = size * size
    val hooks = listOf(::caller)
    var label: String? = null
    val computed: Int
        get() = size * 2

    init {
        val initLocal = 5
        register(initLocal)
    }

    constructor(s: String) : this(s.length) {
        log(s)
    }

    fun render(): Unit {
        draw(size)
    }

    fun chainInner(): WidgetK = this

    companion object {
        val SHARED = WidgetK(0)
        const val COMPANION_CONST = 7
        fun create(): WidgetK = WidgetK(1)
    }

    companion object Named { }
}

data class DataK(val a: Int, val b: String)

abstract class AbstractK {
    abstract fun impl(): Int
}

open class OpenBase(n: Int) {
    open fun over() {}
}

class SubK(n: Int) : OpenBase(n), Drawable, Comparable<SubK> {
    override fun over() {}
    override fun compareTo(other: SubK): Int = 0
    override fun draw() {}
}

class QualifiedSuper : com.example.deep.RemoteBase() { }

class DelegatedImpl(d: Drawable) : Drawable by d

interface Drawable {
    fun draw()
    fun outline(): Int = 1
    val prop: Int get() = 2
}

sealed class SealedOp {
    object Add : SealedOp()
    data class Mul(val f: Int) : SealedOp()
}

sealed interface SealedIface

enum class Color {
    RED, GREEN, BLUE
}

enum class Http(val code: Int) {
    OK(200) {
        override fun label(): String = "ok"
    },
    ERR(500) {
        override fun label(): String = "err"
    };

    abstract fun label(): String
    fun common(): Int = code
    companion object {
        fun of(c: Int): Http = OK
    }
}

object Registry {
    val instances = mutableListOf<WidgetK>()
    var count = 0
    const val REG_CONST = 1
    fun register(w: WidgetK) { instances.add(w) }
}

annotation class MyMarker(val why: String = "")

@MyMarker
class Annotated {
    @JvmStatic
    fun jvmStatic() {}

    @Deprecated("gone", ReplaceWith("new"))
    fun old() {}

    @field:JvmField
    val fielded: Int = 1

    @get:MyMarker
    val got: Int = 2
}

typealias Handler = (Int) -> Unit
typealias WidgetList = List<WidgetK>

expect class PlatformFile {
    fun path(): String
}

actual class ActualFile {
    actual fun path(): String = "/"
}

actual typealias PlatformClock = java.time.Clock

fun caller() {
    val w = WidgetK(1)
    w.render()
    this.toString()
    super.hashCode()
    Registry.register(w)
    Registry.count
    Color.RED
    com.example.Fq.CONST_READ
    WidgetK.create().render()
    Foo.getInstance().bar()
    lowerFactory().chain()
    w.chainInner().render()
    "literal".uppercase()
    5.toString()
    listOf(1, 2).size
    w.label?.length
    w.label!!.length
    helper()
    Short.static()
    val fn: Handler = { i -> println(i) }
    fn(3)
    (fn)(4)
    run { helper() }
    listOf(1).forEach { it + 1 }
    w.let { it.render() }
    generic<Int>(1)
    register(::topLevel)
    register(OtherClass::handle)
    register(w::render)
    register(this::caller)
    obtain(String::class)
    val m = ::caller
    val bound = w::render
    val s = "interp $topVal and ${w.render()} end"
    val multi = """raw $topVal"""
    when (w.size) {
        1 -> helper()
        else -> draw(0)
    }
    if (topVal > 1) { helper() }
    for (i in 1..3) { draw(i) }
    fun localFn(): Int = 5
    localFn()
    class LocalClass {
        fun lm() {}
    }
    object LocalObj {
        fun om() {}
    }
    val anon = object : Drawable {
        override fun draw() { helper() }
    }
    anon.draw()
    label@ for (i in 1..2) { break@label }
    val backtick = `weird name`()
}

fun `weird name`(): Int = 1

fun trailing(block: (Int) -> Int): Int = block(1)

fun useTrailing() {
    trailing { it * 2 }
    trailing() { it * 3 }
}

fun defaults(a: Int = compute(), b: String = "x") {}

fun varargFn(vararg xs: Int) {}

fun destructuringBody(p: Pair<Int, Int>) {
    val (x, y) = p
    draw(x + y)
}

fun assignRefs() {
    Registry.count = 5
    Registry.count += 1
}

fun nullish(x: WidgetK?) {
    x?.render()
    val l = x ?: WidgetK(0)
}

fun stringsEdge() {
    val a = "quote \" and dollar ${'$'} done"
}

fun labeledLambda() {
    listOf(1).forEach loop@{ if (it == 0) return@loop }
}

fun whereClause(): Int where Int : Comparable<Int> = 1

class AccessorK {
    val sameLineGetter: Int get() = compute()
    var sameLinePair: Int get() = compute()
        set(v) { draw(v) }
}

class SiblingAccessorK {
    var nextLine: Int = 0
        get() = compute()
        set(v) { draw(v) }
    val (localA, localB) = makePair()
    init {
        val fromInit = compute()
        register(fromInit)
    }
}

class ReceiverChainK(private val engine: EngineK) {
    fun chains() {
        engine.pump.drain()
        this.engine.drain()
        engine?.pump?.drain()
        engine
            .pump
            .drain()
        engine.a.b.c.drain()
        engine.a.b.c.d.drain()
        engine!!.pump.drain()
        (engine).pump.drain()
        engine.pump().drain()
        super.toString().length.toString()
    }
}

// Object expressions as anonymous classes: dotted and generic supertypes, a
// constructor and a `by` delegate in the header, nested and supertype-less ones.
// (Multi-line bodies: a one-line class body sets the grammar's phantom error.)
class ObjectExpressions {
    val held = object : Outer.Listener, Runnable {
        override fun on() {
            helper()
        }
        override fun run() {
        }
    }
    fun make(): Base = object : Base(compute()) {
        override fun run() {
            val inner = object : Runnable {
                override fun run() {
                    helper()
                }
            }
        }
    }
    fun delegated() = object : api.IFoo by makeDelegate(), Marker {
        val x = 1
    }
    fun generic() = object : pkg.Outer<IFoo.Stub>.Inner<List<String>>() {
        val y = 2
    }
    fun bare() = object {
        fun x() {
            helper()
        }
    }
    fun helper() {
    }
    fun compute(): Int = 1
}

class DottedSuper : Outer.Inner(), com.example.Api.Listener

// A header's code is the class's own, body or no body: constructor-parameter
// defaults (a call, a lambda, a qualified call), the superclass constructor's
// arguments (a call, a function reference), a `by` delegate (a call, a
// property read, an object expression); an enum's defaults; a companion's
// header (walked for the class around it).
class HeaderCode(
    val a: WidgetK = WidgetK(1),
    b: Int = 2,
    val cb: () -> Unit = { helper() },
    val d: Repo = Repo.create(),
) : OpenBase(compute(3), ::topLevel), Drawable by makeDrawable(seed()) {
    fun own() {
        helper()
    }
}

object HeaderObject : OpenBase(objArg()), Drawable by Defaults.INSTANCE {
    fun own() {
        helper()
    }
}

class AnonDelegate : Runnable by object : Runnable {
    override fun run() {
        helper()
    }
} {
    fun own() {
    }
}

enum class EnumHeader(val v: Int = enumDefault()) {
    A, B;
    fun own() {
    }
}

class CompanionHeader {
    companion object : Factory by factoryOf(companionArg()) {
        fun c() {
        }
    }
}

class BodilessHeader(val b: Int = initB()) : OpenBase(readCfg2()), Drawable by makeDrawable(seed())

// `I by x` names a supertype like `I` does: plain, qualified, generic; a
// function type names no class.
class ByQualified(x: api.IFoo) : api.IFoo by x {
    fun own() {
    }
}

class ByGeneric<E>(c: Channel<E>) : Channel<E> by c

class ByFunction(f: (Int) -> Unit) : (Int) -> Unit by f

// A parameter's default is the function's code, with a body or without (#3776).
fun defaults(a: Int = initA(), vararg b: Int, c: () -> Int = { initB() }, d: Int = /* why */ seed()): Int = a

fun String.defaultsExt(a: Int = length.plus(initA()), f: (Int) -> Int = ::twice): Int = a

interface DefaultsApi {
    fun get(a: Int = initA(), listener: Listener = object : Listener { override fun on() { seed() } }): Int
}
