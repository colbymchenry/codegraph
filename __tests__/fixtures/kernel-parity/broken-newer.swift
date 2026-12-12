// Swift 5.9 to 6.2 syntax beside ordinary declarations (kernel-error-trees.md,
// Swift's table). tree-sitter-swift 0.7.4 reads most of it; a `sending`
// result is newer than the grammar and is the file's error.

import SwiftUI
import Observation

@freestanding(expression)
public macro stringify<T>(_ value: T) -> (T, String) = #externalMacro(module: "Macros", type: "StringifyMacro")

@Observable
final class Model {
    var items: [Item] = []
    nonisolated(unsafe) static var shared = Model()

    func load() async throws(LoadError) {
        items = try await fetch()
    }

    func take(_ item: consuming Item, _ other: borrowing Item) {
        let moved = consume item
        store(moved)
    }

    func perform<T>(_ body: () throws -> sending T) rethrows -> T {
        try body()
    }

    func all<each T>(_ values: repeat each T) {
        repeat log(each values)
    }

    func label(for value: Int) -> String {
        let text = if value > 0 { "plus" } else { "minus" }
        return switch value {
        case 0: zero()
        default: text
        }
    }

    func matches(_ s: String) -> Bool {
        let pattern = /a+b/
        return s.contains(pattern)
    }
}

struct ContentView: View {
    @State private var model = Model()

    var body: some View {
        List(model.items) { item in
            Text(item.name)
        }
        .task { try? await model.load() }
    }
}

#Preview {
    ContentView()
}
