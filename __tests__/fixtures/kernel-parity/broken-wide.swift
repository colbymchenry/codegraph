// Une classe « café » : a Swift file with an error and characters outside
// ASCII. Policy `Ascii` reads it with the reference until tree-sitter-swift's
// scanner answers from one character table: it defers.

/// Grüße 😀.
public func grüße(_ name: String) -> String {
    helper(name).run()
}

public final class Café {
    let ñ: Int = 1

    func méthode() -> String {
        grüße("ü😀"
    }
}

func helper(_ s: String) -> Runner {
    Runner(s)
}
