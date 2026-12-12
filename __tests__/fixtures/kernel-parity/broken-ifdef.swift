// Conditional compilation around half a declaration: the shape most Swift
// files with a parse error have (kernel-error-trees.md, Swift's table).

import Foundation
#if canImport(UIKit)
import UIKit
#endif

public final class ImageLoader {
    private let session: URLSession

#if os(iOS) || os(tvOS)
    public func load(_ url: URL) -> UIImage? {
#else
    public func load(_ url: URL) -> NSImage? {
#endif
        let data = fetch(url)
        return decode(data)
    }

    #if DEBUG
    func debugDump() {
        print(state())
    }
    #endif

    func fetch(_ url: URL) -> Data {
        session.dataTask(with: url).resume()
        return Data()
    }
}

public enum Platform {
    case iOS
#if os(macOS)
    case macOS
#else
}
#endif

struct Options {
#if canImport(UIKit)
    let view: UIView
#elseif canImport(AppKit)
    let view: NSView
#endif
    func render() {
        view.setNeedsDisplay()
    }
}
