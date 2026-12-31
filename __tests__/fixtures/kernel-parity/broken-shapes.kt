package com.example.shapes

import kotlinx.coroutines.flow.Flow
import com.example.api.Listener // the listener every item takes

const val MAX_ITEMS = 10

/** Where items are kept. */
interface Repository {
    fun load(id: Int): Item?
    suspend fun save(item: Item)
}

class Item(val id: Int, val name: String = defaultName()) : Base(id), Marker {
    val label: String get() = name.uppercase()

    fun render(): String {
        return format(name, MAX_ITEMS
    }

    fun ok() { helper() }

    ) ;

    companion object {
        const val TAG = "item"
        fun create(): Item = Item(1)
    }
}

fun Item.describe(): String = render() + Item.TAG

private fun helper() {
    val listener = object : Listener {
        override fun onEvent() { handle( }
    }
    run(::helper, Item::render)
}

enum class Kind { A, B, ; fun next() = values().first() }

fun broken(a: Int, b: ) { a.plus(b) }

fun afterAll(repo: Repository) {
    repo.load(MAX_ITEMS)?.describe()
    Users.id eq MAX_ITEMS
}
