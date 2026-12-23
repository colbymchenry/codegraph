//! `isTestFile` (src/search/query-utils.ts), statement for statement: whether
//! a path reads as a test, a fixture, an example or another file that is not
//! the program's own. `ambient_modules.rs` asks it of every declaration file
//! and importing file (`isTestCode`).
//!
//! What follows the running engine: `filePath.toLowerCase()` folds with the
//! running Node's Unicode tables (`jsstring::to_lower_case`), and a path
//! outside ASCII with no tables held is not exact (`None`: the caller defers);
//! `path.basename` is the bare `path` of the reference's line, `path.win32` on
//! Windows (`jspath::bare`, told the platform by the run's `PathEnv`).
//!
//! The reference memoizes `isTestPath` process-wide (`TEST_PATHS`, a pure
//! function of the path); the port computes it each time.
//!
//! Patterns, each matched by hand below (no `u` flag, so `\w` is
//! `[A-Za-z0-9_]` and every class reads code units):
//! - `/[._-](test|tests|unittest|unittests|spec|specs)\.[a-z0-9]+$/` on the
//!   lowered name;
//! - `/(?:Test|Tests|TestCase|Tester|Spec|Specs)\.[A-Za-z0-9]+$/` on the name;
//! - `/(?:^|\/)[A-Za-z0-9]*(?:Test|Tests|Spec)\//` on the path;
//! - `/(?:^|\/)(?:[\w.]+[-_]test(?:s|ing)?|testdata|testutils?|test[-_]utils?|fakes?|mocks?|__mocks__|stubs)\//`
//!   and `/(?:^|\/)(?:unittests|[\w.]+[-_]unittests?)\//` on the lowered path.
//!
//! Each `$`-anchored one: the extension after the last `.` is a run of its
//! class to the end (the class holds no `.`), so the word before that `.` is
//! decided. Each `(?:^|\/)…\/` one: the alternatives hold no `/`, so a match is
//! one whole segment that a `/` follows.

use crate::jspath::{bare, PathEnv};

fn is_alnum(u: u16) -> bool {
    matches!(u, 0x30..=0x39 | 0x41..=0x5A | 0x61..=0x7A)
}

fn is_lower_alnum(u: u16) -> bool {
    matches!(u, 0x30..=0x39 | 0x61..=0x7A)
}

fn ends_with(s: &[u16], w: &str) -> bool {
    let w: Vec<u16> = w.encode_utf16().collect();
    s.len() >= w.len() && s[s.len() - w.len()..] == w[..]
}

/// `<word>\.[class]+$` for any of `words`, the word preceded by a unit `before` accepts (or by anything).
fn named_ext(name: &[u16], words: &[&str], ext: fn(u16) -> bool, before: Option<fn(u16) -> bool>) -> bool {
    let Some(dot) = name.iter().rposition(|&u| u == b'.' as u16) else { return false };
    let tail = &name[dot + 1..];
    if tail.is_empty() || !tail.iter().all(|&u| ext(u)) {
        return false;
    }
    let head = &name[..dot];
    words.iter().any(|w| {
        if !ends_with(head, w) {
            return false;
        }
        match before {
            None => true,
            Some(ok) => {
                let at = head.len() - w.encode_utf16().count();
                at > 0 && ok(head[at - 1])
            }
        }
    })
}

/// Each segment of `path` that a `/` follows, with the segment's start.
fn closed_segments(path: &[u16]) -> impl Iterator<Item = &[u16]> {
    let mut start = 0;
    let mut out = Vec::new();
    for (i, &u) in path.iter().enumerate() {
        if u == b'/' as u16 {
            out.push(&path[start..i]);
            start = i + 1;
        }
    }
    out.into_iter()
}

fn eq(s: &[u16], w: &str) -> bool {
    s.iter().copied().eq(w.encode_utf16())
}

fn is_word_or_dot(u: u16) -> bool {
    crate::jstext::is_word(u) || u == b'.' as u16
}

/// `[\w.]+<sep><word>` as a whole segment: a nonempty `[\w.]` run, then `-` or `_`, then the word.
fn dotted_word_then(seg: &[u16], word: &str) -> bool {
    if !ends_with(seg, word) {
        return false;
    }
    let at = seg.len() - word.encode_utf16().count();
    at >= 2 && (seg[at - 1] == b'-' as u16 || seg[at - 1] == b'_' as u16) && seg[..at - 1].iter().all(|&u| is_word_or_dot(u))
}

/// `readsAsTestPath`. `None`: not exact (a path outside ASCII with no case tables held).
fn reads_as_test_path(env: &PathEnv, file_path: &str) -> Option<bool> {
    let units: Vec<u16> = file_path.encode_utf16().collect();
    let lower = crate::jsstring::to_lower_case(&units)?;
    let file_name = bare::basename(env, &units, None);
    let lower_name = crate::jsstring::to_lower_case(&file_name)?;

    // --- Filename patterns ---
    if lower_name.starts_with(&[0x74, 0x65, 0x73, 0x74, 0x5F]) // test_
        || lower_name.starts_with(&[0x74, 0x65, 0x73, 0x74, 0x2E]) // test.
        || named_ext(&lower_name, &["test", "tests", "unittest", "unittests", "spec", "specs"], is_lower_alnum, Some(|u| matches!(u, 0x2E | 0x5F | 0x2D)))
        || named_ext(&file_name, &["Test", "Tests", "TestCase", "Tester", "Spec", "Specs"], is_alnum, None)
    {
        return Some(true);
    }

    // --- Directory patterns ---
    let has = |w: &str| crate::jsstring::includes(&lower, &w.encode_utf16().collect::<Vec<u16>>(), 0.0);
    let starts = |w: &str| lower.starts_with(&w.encode_utf16().collect::<Vec<u16>>());
    if has("/tests/") || has("/test/") || has("/__tests__/") || has("/spec/") || has("/specs/") || has("/testlib/") || has("/testing/") || has("/e2e/")
        || starts("test/") || starts("tests/") || starts("spec/") || starts("specs/") || starts("e2e/")
        // /(?:^|\/)[A-Za-z0-9]*(?:Test|Tests|Spec)\// on the path as written
        || closed_segments(&units).any(|seg| seg.iter().all(|&u| is_alnum(u)) && (ends_with(seg, "Test") || ends_with(seg, "Tests") || ends_with(seg, "Spec")))
        || closed_segments(&lower).any(|seg| {
            dotted_word_then(seg, "test") || dotted_word_then(seg, "tests") || dotted_word_then(seg, "testing")
                || ["testdata", "testutil", "testutils", "test-util", "test-utils", "test_util", "test_utils", "fake", "fakes", "mock", "mocks", "__mocks__", "stubs"].iter().any(|w| eq(seg, w))
        })
        || closed_segments(&lower).any(|seg| eq(seg, "unittests") || dotted_word_then(seg, "unittest") || dotted_word_then(seg, "unittests"))
    {
        return Some(true);
    }
    Some(false)
}

/// `matchesNonProductionDir(lowerPath)`.
fn matches_non_production_dir(lower_path: &[u16]) -> bool {
    const DIRS: [&str; 11] = ["integration", "sample", "samples", "example", "examples", "fixture", "fixtures", "benchmark", "benchmarks", "demo", "demos"];
    let src: Vec<u16> = "/src/".encode_utf16().collect();
    let scope: &[u16] = match crate::jsstring::index_of(lower_path, &src, 0.0) {
        Some(at) => &lower_path[..at + 1],
        None if lower_path.starts_with(&[0x73, 0x72, 0x63, 0x2F]) => &[],
        None => lower_path,
    };
    DIRS.iter().any(|d| {
        let mid: Vec<u16> = format!("/{d}/").encode_utf16().collect();
        let start: Vec<u16> = format!("{d}/").encode_utf16().collect();
        crate::jsstring::includes(scope, &mid, 0.0) || scope.starts_with(&start)
    })
}

/// `isTestFile(filePath)`: `None` where it is not exact.
///
/// In time proportional to the path: each pattern is a fixed number of
/// passes over the path, its name or its segments (a segment's test reads
/// that segment), and the lowering and the base name are one pass each.
pub fn is_test_file(env: &PathEnv, file_path: &str) -> Option<bool> {
    if reads_as_test_path(env, file_path)? {
        return Some(true);
    }
    let units: Vec<u16> = file_path.encode_utf16().collect();
    Some(matches_non_production_dir(&crate::jsstring::to_lower_case(&units)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_test(windows: bool, f: impl FnOnce(&PathEnv)) {
        let cwd = || Some("/w".encode_utf16().collect());
        let drive = |_: &[u16]| Some(None);
        let mut env = PathEnv::platform(&cwd, &drive);
        env.is_windows = windows;
        f(&env);
    }

    #[test]
    fn the_reference_shapes() {
        env_test(false, |env| {
            for (p, want) in [
                ("src/a.test.ts", true),
                ("src/foo_test.go", true),
                ("src/FooTest.kt", true),
                ("src/latest.kt", false),
                ("src/manifest.kt", false),
                ("test_x.py", true),
                ("a/tests/b.py", true),
                ("tests/b.py", true),
                ("a/jvmTest/x.kt", true),
                ("a/latest/x.kt", false),
                ("core/data-test/x.kt", true),
                ("core/data-tests/x.kt", true),
                ("core/x-testing/x.kt", true),
                ("a/testdata/x.go", true),
                ("a/__mocks__/x.js", true),
                ("a/unittests/x.cc", true),
                ("a/dcheck_unittest/x.cc", true),
                ("Lib/unittest/x.py", false),
                ("examples/a.ts", true),
                ("core/data/src/main/kotlin/com/google/samples/apps/x.kt", false),
                ("src/examples/a.ts", false),
                ("a/x.unittest.cc", true),
                ("a/unittest.go", false),
                ("pkg/foo-bar-test/x.ts", false),
            ] {
                assert_eq!(is_test_file(env, p), Some(want), "{p}");
            }
        });
    }

    #[test]
    fn win32_basename_reads_backslashes() {
        env_test(true, |env| assert_eq!(is_test_file(env, "a\\foo.test.ts"), Some(true)));
        env_test(false, |env| assert_eq!(is_test_file(env, "a\\Xfoo.test.ts"), Some(true)));
    }
}
