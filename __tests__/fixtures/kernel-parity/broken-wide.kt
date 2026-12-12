package com.example.wide

// Grüße, 漢字 und ein 😀 in a comment
class Café(val name: String) {
    fun grüße(): String {
        return greet("ü😀"
    }

    fun ok() { helper(name) }
}

fun helper(s: String) = s.length
