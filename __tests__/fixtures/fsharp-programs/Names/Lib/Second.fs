namespace App.Second

open App

module Text =
    let size (s: string) = Text.size s + 1
    let only = 1

module Uses =
    let one = Text.only
    let two = Text.size "a"
    let three = App.Text.size "b"
    let four = always + further
    let kept = { Kept = 1 }
    let five = Strict.value
    let six = [ Strict.Mode.On; Strict.On ]
    let seven = Colour.Red
    let eight = Level.High
    let nine = Weight.value Weight.zero
    let ten = Weight 3