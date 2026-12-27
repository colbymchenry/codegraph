//! The JavaScript engine the reference runs on (docs/design/kernel-js-semantics.md,
//! "Adding a V8 version").
//!
//! The rule: what depends on the running engine's version follows it, or is
//! refused. The kernel's regular expressions are proven against V8 itself,
//! its bugs included (the two-ways engines, the half pair, the lone astral
//! atom's string search, the syntax a version accepts), and that was shown
//! under the V8 versions listed here only. Under any other, or none handed
//! over, no pattern has an exact tier and a port defers to the reference.
//! The string operations are not gated: they follow the specification and
//! the Unicode tables.

use std::sync::OnceLock;

/// What differs between the V8 versions the proof has run under: one
/// profile per major.minor, each measured (docs/design/kernel-js-semantics.md,
/// "V8 versions").
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Profile {
    /// major.minor.
    pub version: &'static str,
    /// Under `u`, `exec` from inside a surrogate pair steps back to its lead
    /// for every pattern. False in 12.4, which searches a lone astral
    /// character (no `i`, no `y`) as a plain string and does not step back
    /// for it (`/😀/gu` from 1 of `😀😀😀` matches at 2; 13.6 at 0).
    pub lone_astral_atom_steps_back: bool,
    /// V8 reads modifier groups (`(?i:a)`, `(?i-m:a)`) and a group name used
    /// in different alternatives (`(?<a>x)|(?<a>y)`), ES2025. 12.4 throws a
    /// SyntaxError on both, as the kernel then does; under 13.6 the kernel
    /// does not read them, so a pattern with one has no exact tier.
    pub modifiers_and_duplicate_names: bool,
}

/// The V8 versions (major.minor) the proof has been run under: V8 12.4
/// (Node 22) and V8 13.6 (Node 24, the release's bundled runtime).
pub const PROFILES: &[Profile] = &[
    Profile { version: "12.4", lone_astral_atom_steps_back: false, modifiers_and_duplicate_names: false },
    Profile { version: "13.6", lone_astral_atom_steps_back: true, modifiers_and_duplicate_names: true },
];

/// The major.minor of every profile.
pub const V8_PROVEN: &[&str] = &["12.4", "13.6"];

static V8: OnceLock<String> = OnceLock::new();

/// Hand over the running `process.versions.v8`, once per process (the loader
/// does it with the Unicode version). Answers whether the proof has run
/// under that version. A later call with the same version changes nothing
/// and answers the same; a later call with a different version changes
/// nothing and answers false.
pub fn set_runtime(version: &str) -> bool {
    let held = V8.get_or_init(|| version.to_owned());
    held == version && proven(version)
}

/// The version handed over. Rust unit tests, which no loader runs, read
/// V8 12.4 when none was handed over.
pub fn runtime_v8() -> Option<&'static str> {
    match V8.get() {
        Some(v) => Some(v.as_str()),
        None if cfg!(test) => Some("12.4.254.21"),
        None => None,
    }
}

/// The profile of `version` (`12.4.254.21-node.33`), by major.minor; None
/// for a version the proof has not run under.
pub fn profile(version: &str) -> Option<&'static Profile> {
    let mut parts = version.split('.');
    match (parts.next(), parts.next()) {
        (Some(major), Some(minor)) => {
            let minor: String = minor.chars().take_while(char::is_ascii_digit).collect();
            let mm = format!("{major}.{minor}");
            PROFILES.iter().find(|p| p.version == mm)
        }
        _ => None,
    }
}

/// `version` is on the list, by major.minor.
pub fn proven(version: &str) -> bool {
    profile(version).is_some()
}

/// The running version's profile (12.4's in Rust unit tests when none was
/// handed over).
pub fn runtime_profile() -> Option<&'static Profile> {
    runtime_v8().and_then(profile)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn listed_versions_by_major_minor() {
        assert!(proven("12.4.254.21-node.33") && proven("12.4.254.21-node.57") && proven("12.4"));
        assert!(proven("13.6.233.17-node.58"));
        assert!(!proven("13.5.1") && !proven("14.0.1") && !proven("12.40.1") && !proven("12") && !proven(""));
        assert_eq!(V8_PROVEN, PROFILES.iter().map(|p| p.version).collect::<Vec<_>>().as_slice());
    }
}
