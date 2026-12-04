package chess.shapes

import cats.syntax.all.*

opaque type Square = Int

object Square:
  val Count = 64
  def apply(i: Int): Square = i
  extension (s: Square)
    def rank: Int = s / 8
    def file: Int = s %
    def next: Square = Square(s + 1)
end Square

trait Board:
  def pieces: Map[Square, Piece]
  def at(s: Square): Option[Piece] = pieces.get(s)

enum Piece(val value: Int):
  case Pawn extends Piece(1)
  case Knight extends Piece(3)
  case extends Piece(5)

given Ordering[Piece] with
  def compare(a: Piece, b: Piece): Int = a.value.compare(b.value)

case class Game(board: Board, turn: Int):
  def play(move: String): Either[String, Game] =
    if move.isEmpty then Left("empty")
    else
      val parsed = Move.parse(move
      parsed.map(m => copy(turn = turn + 1))

  def history: List[String] = Nil
end Game

object Move:
  def parse(s: String): Either[String, Int] =
    s.toIntOption match
      case Some(n) => Right(n)
      case None => Left(s"bad move: $s"
  val = Square.Count

def main(): Unit =
  val g = Game(null, 0)
  g.play("e4").foreach(println)
  val square: Square = Square(Square.Count -
