import Foundation

typealias TopLevel = A.Client
    & B.Client

extension StatusEditor {
    final class EditorStore {
        typealias EditorClient = AutocompleteService.Client
          & PostingService.Client
          & MediaUploadService.Client
        @MainActor private(set) var client: (any EditorClient)?
          & Sendable
        @Published @available(iOS 17, *) public var model: any Model
          & Identifiable
        lazy var cache: Cache<String, [Int]>
          & Clearable
        let optional: Value?
          & Equatable
        let forced: Value!
          & Hashable
        var commented: Value // a comment swallows the next line
          & Sendable
        let letter = a
          & b
        var total = a
          && b
          &+ c

        init() {
            mask(&value)
            let x = flags
              & 1
        }

        func post() -> Bool { validate() }
        func validate() -> Bool { true }
    }
}

struct Wrapper<T> {
    typealias Inner = Box<T>
      & Container
    static let shared: any P
      & Q
}
