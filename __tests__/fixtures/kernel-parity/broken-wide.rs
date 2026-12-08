//! Une crate « café » : a Rust file with an error and characters outside ASCII.
//! Policy `Ascii` reads it with the reference until tree-sitter-rust's scanner
//! answers from one character table: it defers.

/// Grüße 😀.
pub fn grüße(名前: &str) -> String {
    helper(名前).run()
}

pub struct Café {
    ñ: u32,
}

impl Café {
    pub fn méthode(&self) -> String {
        grüße("ü😀"
    }
}

fn helper(s: &str) -> Runner {
    Runner::new(s)
}
