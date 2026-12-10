package com.example.funiface

// `fun interface` where the pre-parse does not blank the `fun`: the grammar misreads
// each of these, and the reference's hook recovers an interface from the pieces.
fun interface Reader(x) { fun read(): Int }

@Marker fun interface Writer { fun write(v: Int( }

class Holder { fun interface Inner { fun run() } fun use() { call() } }

fun interface.extension() { helper() }

fun after() { helper() }

fun helper() {}
