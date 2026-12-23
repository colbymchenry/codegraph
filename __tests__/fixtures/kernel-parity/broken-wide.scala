// Un « café » : a Scala file with an error and characters outside ASCII.
// Policy `Ascii` reads it with the reference until tree-sitter-scala's
// scanner answers from one character table: it defers.

/** Grüße 😀. */
object Grüße {
  val Größe = 3
  def hallo(名前: String): String = helper(名前).run()
}

class Café(ñ: Int) {
  def méthode(): String = Grüße.hallo("ü😀"
}

def helper(s: String): Runner = Runner(s)
