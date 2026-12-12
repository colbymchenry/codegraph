package demo.preparse

import kotlin.collections.List

fun interface Transformer {
    fun transform(x: Int): Int
}

public expect fun interface Reply {
    fun reply(message: String): String
}

internal  fun	interface Spaced { fun go() }

/** After a fun interface. */
interface Sink {
    fun put(x: Int)
}

class DatabaseConfig {
    class Builder {
        var url: String = ""
    }
}

class Database(
    private val configure: (DatabaseConfig.Builder.() -> Unit)? = null,
    private val nested: (a.b.Outer<String>.Inner.() -> Unit)? = null,
) {
    fun connect(block: DatabaseConfig.Builder.() -> Unit): DatabaseConfig.Builder {
        val builder = DatabaseConfig.Builder()
        builder.block()
        return builder
    }
}

expect open class ByteString
internal constructor(data: ByteArray) : Comparable<ByteString> {
    fun size(): Int
}

class Injected<T : Any, R>
// a comment between
  // and another
@Inject @Named("x") public constructor(private val t: T) {
    fun get(): T = t
}

class Plain
constructor(val name: String) {
    fun name(): String = name
}

sealed interface Dialect
object H2Dialect : Dialect
object PgDialect : Dialect

fun describe(dialect: Dialect, mode: Int, n: Int): String = when (dialect) {
    is H2Dialect if mode == 1 -> "h2 strict"
    !is PgDialect if (mode > 2) -> other(mode)
    in listOf(H2Dialect) if n > 0 -> describeMore(n)
    is PgDialect -> if (mode == 0) "pg" else "pg2"
    else -> "none"
}

fun other(mode: Int): String = "other $mode"

fun describeMore(n: Int): String {
    var total = 0
    for (i in 0..<n) {
        total += i
    }
    return "range ..< $total"
}

fun combine(op: Op<Boolean>?.() -> Op<Boolean>, x: Op<Boolean>): Op<Boolean> = x.op()

class Op<T>
