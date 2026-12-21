use crate::emit_rows::{has_edge, node_index};

fn check(source: &str) -> Result<(), String> {
    let out = crate::swift::extract("A.swift", source)
        .map_err(|e| format!("expected Ok, got Err({e})"))?;
    let owner = node_index(&out, "struct", "PassageTests").ok_or("missing PassageTests struct")?;
    let method = node_index(&out, "method", "explicitFirst").ok_or("missing explicitFirst method")?;
    if !has_edge(&out, "contains", owner, method) {
        return Err("missing PassageTests contains explicitFirst edge".into());
    }
    Ok(())
}

#[test]
fn raw_strings_preserve_method_ownership() {
    let cases = [
        ("v1", r####"struct PassageTests {
    func explicitFirst() {
        let x = 1
    }
    private static let oracle = #"""
    {"body":"# A\n\ntext"}
    """#
}
"####),
        ("v2", r####"struct PassageTests {
    private static let oracle = #"""
    {"body":"# A\n\ntext"}
    """#
    func explicitFirst() {
        let x = 1
    }
}
"####),
        ("v3", r####"struct PassageTests {
    func explicitFirst() {
        let x = 1
    }
    private static let oracle = """
    {"body":"A text"}
    """
}
"####),
        ("v4", r####"struct PassageTests {
    func explicitFirst() {
        let x = 1
    }
    private static let oracle = #"""
    {"body":"A text"}
    """#
}
"####),
        ("two_hashes", r####"struct PassageTests {
    func explicitFirst() { let x = 1 }
    private static let oracle = ##"""
    first "# still inside
    second """# still inside
    third {"body":"## B"} still inside
    fourth ""## still inside
    """##
}
"####),
        ("multiline_interpolation", r####"struct PassageTests {
    func explicitFirst() { let x = 1 }
    private static let x = 1
    private static let oracle = #"""
    value \#(x)
    {"body":"# A"}
    """#
}
"####),
        ("single_line", r####"struct PassageTests {
    func explicitFirst() { let x = 1 }
    private static let oracle = #"a"#
}
"####),
        ("empty_single_line", r####"struct PassageTests {
    func explicitFirst() { let x = 1 }
    private static let oracle = #""#
}
"####),
        ("single_line_interpolation", r####"struct PassageTests {
    func explicitFirst() { let x = 1 }
    private static let x = 1
    private static let oracle = #"a \#(x) b"#
}
"####),
        ("one_line_three_quotes", r####"struct PassageTests {
    private static let oracle = #"""#
    func explicitFirst() { let x = 1 }
}
"####),
        ("one_line_four_quotes", r####"struct PassageTests {
    private static let oracle = #""""#
    func explicitFirst() { let x = 1 }
}
"####),
        ("multiline_after_newline", r####"struct PassageTests {
    private static let oracle = #"""
    a "# b
    """#
    func explicitFirst() { let x = 1 }
}
"####),
    ];
    let mut failures = Vec::new();
    for (name, source) in cases {
        match check(source) {
            Ok(()) => println!("{name}: passed"),
            Err(error) => failures.push(format!("{name}: {error}")),
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
