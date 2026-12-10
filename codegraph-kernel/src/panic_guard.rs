//! A panic becomes one file's error, not the end of the process.
//!
//! A Rust panic that reaches the napi boundary aborts the whole Node process
//! (`fatal runtime error: failed to initiate panic`): nothing above the
//! addon's frames can catch it. On a tree with an error a missing child, an
//! empty name or a zero-width node is routine, so every extraction runs under
//! [`catch`]: a panic comes back as an `Err` whose message neither starts with
//! `timeout:` nor holds `defer:`, which the TypeScript side treats as a kernel
//! failure: it warns once per language and the reference extracts the file.
//!
//! The default panic hook would print the panic to stderr for every file; an
//! MCP server keeps stderr for its own messages. So the hook installed here
//! prints nothing for a panic inside [`catch`] and keeps where and why it
//! happened for the error message instead (the TypeScript side's one warning
//! per language shows it); a panic anywhere else goes to the previous hook.
//!
//! What a walk leaves behind when it unwinds: the deadline is restored by
//! `parse_budget`'s `Drop`, and the stack guard's and the arena budget's
//! thread-locals by `stack::run_guarded`'s, so the next extraction on the
//! thread (and a direct walker call after it) starts as on a fresh thread.

use std::cell::{Cell, RefCell};
use std::panic::{self, AssertUnwindSafe};
use std::sync::Once;

thread_local! {
    /// Set while [`catch`] runs a body on this thread.
    static INSIDE: Cell<bool> = const { Cell::new(false) };
    /// Where and why the last panic inside [`catch`] happened.
    static LAST: RefCell<Option<String>> = const { RefCell::new(None) };
}

static HOOK: Once = Once::new();

fn install_hook() {
    HOOK.call_once(|| {
        let previous = panic::take_hook();
        panic::set_hook(Box::new(move |info| {
            if INSIDE.with(Cell::get) {
                let place = info.location().map(|l| format!(" at {}:{}", l.file(), l.line())).unwrap_or_default();
                let what = payload_text(info.payload());
                LAST.with(|l| *l.borrow_mut() = Some(format!("{what}{place}")));
            } else {
                previous(info);
            }
        }));
    });
}

fn payload_text(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "a panic".to_string()
    }
}

/// The message of a caught panic: never `defer:` anywhere in it (the
/// TypeScript side looks for it anywhere) and never starting `timeout:`.
fn message(detail: &str) -> String {
    format!("kernel panic: {}", detail.replace("defer:", "defer").replace("timeout:", "timeout"))
}

/// Run `f`; a panic inside it comes back as `Err("kernel panic: …")`.
pub fn catch<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    install_hook();
    let was_inside = INSIDE.with(|i| i.replace(true));
    let out = panic::catch_unwind(AssertUnwindSafe(f));
    INSIDE.with(|i| i.set(was_inside));
    match out {
        Ok(result) => result,
        Err(payload) => {
            let detail = LAST.with(|l| l.borrow_mut().take()).unwrap_or_else(|| payload_text(&*payload));
            Err(message(&detail))
        }
    }
}

/// Test support (`debug_panic`): a real panic of the kind a walker could hit
/// on an unexpected tree, raised where `extract_file` would raise it.
pub fn provoke(kind: u32) -> Result<(), String> {
    let empty: Vec<u32> = std::hint::black_box(Vec::new());
    let text = std::hint::black_box("ab");
    match kind {
        // An index past the end of a list.
        0 => Err(empty[3].to_string()),
        // A string sliced past its end.
        1 => Err(text[1..9].to_string()),
        // `unwrap` on nothing, with `defer:` in the message (must not defer).
        2 => Err(std::hint::black_box(None::<String>).expect("defer: and timeout: in a panic message")),
        // A panic deep in a recursion, after the arena budget was passed and
        // the stack guard tripped.
        _ => {
            crate::stack::pass_arena_budget();
            fn down(n: u32) -> u32 {
                if n == 0 {
                    panic!("deep panic");
                }
                down(n - 1) + 1
            }
            Err(down(std::hint::black_box(200)).to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_panic_is_an_error_and_the_thread_goes_on() {
        for kind in 0..4 {
            // As `extract_file` runs a walker (lib.rs `guarded`).
            let r = crate::guarded(Some(10_000), 10, || provoke(kind).map(|_| 0u32));
            let err = r.err().expect("a panic is an error");
            assert!(err.starts_with("kernel panic: "), "{err}");
            assert!(!err.contains("defer:") && !err.contains("timeout:"), "{err}");
            assert!(!crate::stack::exhausted(), "the guard must not outlive the panic");
            assert_eq!(crate::stack::arena_limit(), crate::stack::ARENA_BUDGET_CAP);
        }
        let ok = crate::guarded(Some(10_000), 6, || crate::python::extract("ok.py", "x = 1\n", None));
        assert!(ok.is_ok(), "{:?}", ok.err());
    }

    #[test]
    fn a_panic_outside_catch_still_panics() {
        install_hook();
        assert!(std::panic::catch_unwind(|| provoke(0)).is_err());
    }
}
