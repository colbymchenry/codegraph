//! Node's `path` module (`lib/path.js`), both flavours, on UTF-16 code units.
//!
//! Written from Node v22.22.0's `lib/path.js` statement for statement (the
//! Node the kernel's proof runs under). In Node v24.22.1, the runtime the
//! release bundles, the same functions differ only in spelling
//! (`posix.resolve` and `posix.normalize` test `path[0] === '/'` on a string
//! already found non-empty); see docs/design/kernel-js-semantics.md, "Node's path". The functions are the
//! ones `src/resolution/` calls: `join`, `resolve`, `relative`, `dirname`,
//! `basename` (with and without a suffix), `normalize`, `isAbsolute`, and
//! `sep`.
//!
//! - [`posix`] is `path.posix`, the same on every platform.
//! - [`win32`] is `path.win32`, the same on every platform.
//! - [`bare`] is a bare `path.x` in the reference: the PLATFORM's flavour
//!   (`win32` on Windows, `posix` elsewhere), chosen by [`PathEnv::is_windows`],
//!   which is `cfg!(windows)` in the kernel ([`PathEnv::platform`]) and set by a
//!   test to run the other platform's branches. A port calls the module its
//!   reference line names: `path.posix.join` is `posix::join`, `path.join` is
//!   `bare::join`, never the other.
//!
//! What reads the process: `resolve` and `relative` read `process.cwd()` when an
//! argument is relative, and `win32.resolve` reads `process.env['=X:']` (the
//! drive's own working directory) for a path on a drive with no root. Both are
//! asked of the [`PathEnv`] only by a call that needs them; the route answers
//! them from the host (`processCwd`, `driveCwd`). `isWindows` itself is read by
//! `win32.resolve` (its fast path for the current directory) and by
//! `posix.resolve` (whose working directory on Windows drops the drive).
//!
//! What reads Unicode: `win32.relative` lower-cases both paths, `win32.resolve`
//! lower-cases two devices, and `win32.normalize` / `win32.join` upper-case the
//! part before a colon (`isWindowsReservedName`). Outside ASCII that is the
//! running Node's case tables (`jsstring`); with no tables for its Unicode
//! version the function answers `None` (not exact) and the caller defers. The
//! posix flavour reads no Unicode data.
//!
//! An argument is never anything but a string here: `validateString` throws
//! for anything else, and no caller passes anything else.

use crate::jsstring;
use crate::jsunicode::Tables;

pub type U16 = Vec<u16>;

const SLASH: u16 = b'/' as u16;
const BACKSLASH: u16 = b'\\' as u16;
const DOT: u16 = b'.' as u16;
const COLON: u16 = b':' as u16;

/// Platform `path.basename(path)` for UTF-8 input, with no allocation.
pub fn basename_utf8(path: &str) -> &str {
    #[cfg(windows)]
    {
        basename_win32(path)
    }
    #[cfg(not(windows))]
    {
        basename_posix(path)
    }
}

#[cfg(any(not(windows), test))]
fn basename_posix(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or(trimmed)
}

#[cfg(any(windows, test))]
fn basename_win32(path: &str) -> &str {
    let b = path.as_bytes();
    let start = if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' { 2 } else { 0 };
    let trimmed = path[start..].trim_end_matches(['/', '\\']);
    trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed)
}

/// What `path` reads outside its arguments.
pub struct PathEnv<'a> {
    /// `isWindows` (`process.platform === 'win32'`).
    pub is_windows: bool,
    /// `process.cwd()`; None: not answered (the caller defers).
    pub cwd: &'a dyn Fn() -> Option<U16>,
    /// `process.env['=' + device]`: `Some(None)` for `undefined`; None: not answered.
    pub drive_cwd: &'a dyn Fn(&[u16]) -> Option<Option<U16>>,
    /// The running Node's case tables (None: no version held).
    pub tables: Option<&'static Tables>,
}

impl<'a> PathEnv<'a> {
    /// The platform the kernel was built for, which is the platform Node runs on.
    pub fn platform(cwd: &'a dyn Fn() -> Option<U16>, drive_cwd: &'a dyn Fn(&[u16]) -> Option<Option<U16>>) -> PathEnv<'a> {
        PathEnv { is_windows: cfg!(windows), cwd, drive_cwd, tables: crate::jsunicode::runtime() }
    }
}

/// `StringPrototypeCharCodeAt(s, i)`: the unit, or -1 for NaN (out of range),
/// which equals no unit.
#[inline]
fn cc(s: &[u16], i: isize) -> i32 {
    if i >= 0 && (i as usize) < s.len() { s[i as usize] as i32 } else { -1 }
}

/// `StringPrototypeSlice(s, a, b)` with JavaScript's negative and clamped indexes.
fn slice(s: &[u16], a: isize, b: isize) -> &[u16] {
    let len = s.len() as isize;
    let f = |x: isize| -> isize { if x < 0 { (len + x).max(0) } else { x.min(len) } };
    let (a, b) = (f(a), f(b));
    if a >= b { &[] } else { &s[a as usize..b as usize] }
}

fn slice_from(s: &[u16], a: isize) -> &[u16] {
    slice(s, a, s.len() as isize)
}

fn index_of(s: &[u16], c: u16, from: usize) -> isize {
    s.iter().skip(from).position(|&x| x == c).map_or(-1, |p| (p + from) as isize)
}

fn last_index_of(s: &[u16], c: u16) -> isize {
    s.iter().rposition(|&x| x == c).map_or(-1, |p| p as isize)
}

fn cat(parts: &[&[u16]]) -> U16 {
    let mut out = Vec::with_capacity(parts.iter().map(|p| p.len()).sum());
    for p in parts {
        out.extend_from_slice(p);
    }
    out
}

fn u(s: &str) -> U16 {
    s.encode_utf16().collect()
}

fn is_path_separator(code: i32) -> bool {
    code == SLASH as i32 || code == BACKSLASH as i32
}

fn is_posix_path_separator(code: i32) -> bool {
    code == SLASH as i32
}

fn is_windows_device_root(code: i32) -> bool {
    (b'A' as i32..=b'Z' as i32).contains(&code) || (b'a' as i32..=b'z' as i32).contains(&code)
}

const WINDOWS_RESERVED_NAMES: [&str; 28] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3",
    "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "COM\u{b9}", "COM\u{b2}", "COM\u{b3}", "LPT\u{b9}", "LPT\u{b2}", "LPT\u{b3}",
];

/// `isWindowsReservedName(path, colonIndex)`: the part before `colonIndex`
/// (`slice(0, -1)` for -1), upper-cased, among the reserved names. None: not exact.
fn is_windows_reserved_name(env: &PathEnv, path: &[u16], colon_index: isize) -> Option<bool> {
    let part = slice(path, 0, colon_index);
    let upper = jsstring::to_upper_case_with(env.tables, part)?;
    Some(WINDOWS_RESERVED_NAMES.iter().any(|n| n.encode_utf16().eq(upper.iter().copied())))
}

fn lower(env: &PathEnv, s: &[u16]) -> Option<U16> {
    jsstring::to_lower_case_with(env.tables, s)
}

/// `normalizeString(path, allowAboveRoot, separator, isPathSeparator)`.
fn normalize_string(path: &[u16], allow_above_root: bool, separator: u16, is_sep: fn(i32) -> bool) -> U16 {
    let mut res: U16 = Vec::new();
    let mut last_segment_length: isize = 0;
    let mut last_slash: isize = -1;
    let mut dots: i32 = 0;
    let mut code: i32 = 0;
    let len = path.len() as isize;
    let mut i: isize = 0;
    while i <= len {
        if i < len {
            code = path[i as usize] as i32;
        } else if is_sep(code) {
            break;
        } else {
            code = SLASH as i32;
        }

        if is_sep(code) {
            if last_slash == i - 1 || dots == 1 {
                // NOOP
            } else if dots == 2 {
                let rl = res.len() as isize;
                if rl < 2 || last_segment_length != 2 || cc(&res, rl - 1) != DOT as i32 || cc(&res, rl - 2) != DOT as i32 {
                    if rl > 2 {
                        let last_slash_index = rl - last_segment_length - 1;
                        if last_slash_index == -1 {
                            res = Vec::new();
                            last_segment_length = 0;
                        } else {
                            res.truncate(last_slash_index.max(0) as usize);
                            last_segment_length = res.len() as isize - 1 - last_index_of(&res, separator);
                        }
                        last_slash = i;
                        dots = 0;
                        i += 1;
                        continue;
                    } else if rl != 0 {
                        res = Vec::new();
                        last_segment_length = 0;
                        last_slash = i;
                        dots = 0;
                        i += 1;
                        continue;
                    }
                }
                if allow_above_root {
                    if !res.is_empty() {
                        res.push(separator);
                    }
                    res.push(DOT);
                    res.push(DOT);
                    last_segment_length = 2;
                }
            } else {
                let seg = slice(path, last_slash + 1, i);
                if !res.is_empty() {
                    res.push(separator);
                }
                res.extend_from_slice(seg);
                last_segment_length = i - last_slash - 1;
            }
            last_slash = i;
            dots = 0;
        } else if code == DOT as i32 && dots != -1 {
            dots += 1;
        } else {
            dots = -1;
        }
        i += 1;
    }
    res
}

/// The flavour a function of [`bare`] runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Flavour {
    Posix,
    Win32,
}

pub mod posix {
    use super::*;

    pub const SEP: &str = "/";

    /// `posixCwd()`: on Windows the working directory with `\` as `/`, from its first `/`.
    fn posix_cwd(env: &PathEnv) -> Option<U16> {
        let cwd = (env.cwd)()?;
        if env.is_windows {
            let cwd: U16 = cwd.iter().map(|&c| if c == BACKSLASH { SLASH } else { c }).collect();
            let at = index_of(&cwd, SLASH, 0);
            return Some(slice_from(&cwd, at).to_vec());
        }
        Some(cwd)
    }

    /// `path.posix.resolve(...args)`. None: the working directory was not answered.
    pub fn resolve(env: &PathEnv, args: &[&[u16]]) -> Option<U16> {
        if args.is_empty() || (args.len() == 1 && (args[0].is_empty() || args[0] == [DOT])) {
            let cwd = posix_cwd(env)?;
            if cc(&cwd, 0) == SLASH as i32 {
                return Some(cwd);
            }
        }
        let mut resolved_path: U16 = Vec::new();
        let mut resolved_absolute = false;
        let mut i = args.len() as isize - 1;
        while i >= 0 && !resolved_absolute {
            let path = args[i as usize];
            i -= 1;
            if path.is_empty() {
                continue;
            }
            resolved_path = cat(&[path, &[SLASH], &resolved_path]);
            resolved_absolute = cc(path, 0) == SLASH as i32;
        }
        if !resolved_absolute {
            let cwd = posix_cwd(env)?;
            resolved_path = cat(&[&cwd, &[SLASH], &resolved_path]);
            resolved_absolute = cc(&cwd, 0) == SLASH as i32;
        }
        resolved_path = normalize_string(&resolved_path, !resolved_absolute, SLASH, is_posix_path_separator);
        if resolved_absolute {
            return Some(cat(&[&[SLASH], &resolved_path]));
        }
        Some(if !resolved_path.is_empty() { resolved_path } else { vec![DOT] })
    }

    /// `path.posix.normalize(path)`.
    pub fn normalize(path: &[u16]) -> U16 {
        if path.is_empty() {
            return vec![DOT];
        }
        let is_absolute = cc(path, 0) == SLASH as i32;
        let trailing_separator = cc(path, path.len() as isize - 1) == SLASH as i32;
        let mut p = normalize_string(path, !is_absolute, SLASH, is_posix_path_separator);
        if p.is_empty() {
            if is_absolute {
                return vec![SLASH];
            }
            return if trailing_separator { vec![DOT, SLASH] } else { vec![DOT] };
        }
        if trailing_separator {
            p.push(SLASH);
        }
        if is_absolute { cat(&[&[SLASH], &p]) } else { p }
    }

    /// `path.posix.isAbsolute(path)`.
    pub fn is_absolute(path: &[u16]) -> bool {
        !path.is_empty() && cc(path, 0) == SLASH as i32
    }

    /// `path.posix.join(...args)`.
    pub fn join(args: &[&[u16]]) -> U16 {
        if args.is_empty() {
            return vec![DOT];
        }
        let parts: Vec<&[u16]> = args.iter().copied().filter(|a| !a.is_empty()).collect();
        if parts.is_empty() {
            return vec![DOT];
        }
        normalize(&parts.join(&SLASH))
    }

    /// `path.posix.relative(from, to)`. None: the working directory was not answered.
    pub fn relative(env: &PathEnv, from: &[u16], to: &[u16]) -> Option<U16> {
        if from == to {
            return Some(Vec::new());
        }
        let from = resolve(env, &[from])?;
        let to = resolve(env, &[to])?;
        if from == to {
            return Some(Vec::new());
        }
        let from_start: isize = 1;
        let from_end = from.len() as isize;
        let from_len = from_end - from_start;
        let to_start: isize = 1;
        let to_len = to.len() as isize - to_start;
        let length = if from_len < to_len { from_len } else { to_len };
        let mut last_common_sep: isize = -1;
        let mut i: isize = 0;
        while i < length {
            let from_code = cc(&from, from_start + i);
            if from_code != cc(&to, to_start + i) {
                break;
            } else if from_code == SLASH as i32 {
                last_common_sep = i;
            }
            i += 1;
        }
        if i == length {
            if to_len > length {
                if cc(&to, to_start + i) == SLASH as i32 {
                    return Some(slice_from(&to, to_start + i + 1).to_vec());
                }
                if i == 0 {
                    return Some(slice_from(&to, to_start + i).to_vec());
                }
            } else if from_len > length {
                if cc(&from, from_start + i) == SLASH as i32 {
                    last_common_sep = i;
                } else if i == 0 {
                    last_common_sep = 0;
                }
            }
        }
        let mut out: U16 = Vec::new();
        let mut i = from_start + last_common_sep + 1;
        while i <= from_end {
            if i == from_end || cc(&from, i) == SLASH as i32 {
                if out.is_empty() {
                    out.extend_from_slice(&[DOT, DOT]);
                } else {
                    out.extend_from_slice(&[SLASH, DOT, DOT]);
                }
            }
            i += 1;
        }
        Some(cat(&[&out, slice_from(&to, to_start + last_common_sep)]))
    }

    /// `path.posix.dirname(path)`.
    pub fn dirname(path: &[u16]) -> U16 {
        if path.is_empty() {
            return vec![DOT];
        }
        let has_root = cc(path, 0) == SLASH as i32;
        let mut end: isize = -1;
        let mut matched_slash = true;
        let mut i = path.len() as isize - 1;
        while i >= 1 {
            if cc(path, i) == SLASH as i32 {
                if !matched_slash {
                    end = i;
                    break;
                }
            } else {
                matched_slash = false;
            }
            i -= 1;
        }
        if end == -1 {
            return if has_root { vec![SLASH] } else { vec![DOT] };
        }
        if has_root && end == 1 {
            return vec![SLASH, SLASH];
        }
        slice(path, 0, end).to_vec()
    }

    /// `path.posix.basename(path, suffix)`.
    pub fn basename(path: &[u16], suffix: Option<&[u16]>) -> U16 {
        let mut start: isize = 0;
        let mut end: isize = -1;
        let mut matched_slash = true;
        if let Some(suffix) = suffix.filter(|s| !s.is_empty() && s.len() <= path.len()) {
            if suffix == path {
                return Vec::new();
            }
            let mut ext_idx = suffix.len() as isize - 1;
            let mut first_non_slash_end: isize = -1;
            let mut i = path.len() as isize - 1;
            while i >= 0 {
                let code = cc(path, i);
                if code == SLASH as i32 {
                    if !matched_slash {
                        start = i + 1;
                        break;
                    }
                } else {
                    if first_non_slash_end == -1 {
                        matched_slash = false;
                        first_non_slash_end = i + 1;
                    }
                    if ext_idx >= 0 {
                        if code == cc(suffix, ext_idx) {
                            ext_idx -= 1;
                            if ext_idx == -1 {
                                end = i;
                            }
                        } else {
                            ext_idx = -1;
                            end = first_non_slash_end;
                        }
                    }
                }
                i -= 1;
            }
            if start == end {
                end = first_non_slash_end;
            } else if end == -1 {
                end = path.len() as isize;
            }
            return slice(path, start, end).to_vec();
        }
        let mut i = path.len() as isize - 1;
        while i >= 0 {
            if cc(path, i) == SLASH as i32 {
                if !matched_slash {
                    start = i + 1;
                    break;
                }
            } else if end == -1 {
                matched_slash = false;
                end = i + 1;
            }
            i -= 1;
        }
        if end == -1 {
            return Vec::new();
        }
        slice(path, start, end).to_vec()
    }
}

pub mod win32 {
    use super::*;

    pub const SEP: &str = "\\";

    /// The root a UNC or device path starts with, as `resolve`, `normalize` and
    /// `dirname` each match it (written out in each, as Node does).
    ///
    /// `path.win32.resolve(...args)`. None: not exact (a working directory not
    /// answered, a device outside ASCII with no case tables).
    pub fn resolve(env: &PathEnv, args: &[&[u16]]) -> Option<U16> {
        let mut resolved_device: U16 = Vec::new();
        let mut resolved_tail: U16 = Vec::new();
        let mut resolved_absolute = false;
        let mut i = args.len() as isize - 1;
        while i >= -1 {
            let path: U16;
            if i >= 0 {
                let p = args[i as usize];
                if p.is_empty() {
                    i -= 1;
                    continue;
                }
                path = p.to_vec();
            } else if resolved_device.is_empty() {
                let cwd = (env.cwd)()?;
                if args.is_empty() || ((args.len() == 1 && (args[0].is_empty() || args[0] == [DOT])) && is_path_separator(cc(&cwd, 0))) {
                    if !env.is_windows {
                        return Some(cwd.iter().map(|&c| if c == SLASH { BACKSLASH } else { c }).collect());
                    }
                    return Some(cwd);
                }
                path = cwd;
            } else {
                // `process.env[`=${resolvedDevice}`] || process.cwd()`
                let drive = (env.drive_cwd)(&resolved_device)?;
                let mut p = match drive {
                    Some(d) if !d.is_empty() => d,
                    _ => (env.cwd)()?,
                };
                let head = lower(env, slice(&p, 0, 2))?;
                let device = lower(env, &resolved_device)?;
                if head != device && cc(&p, 2) == BACKSLASH as i32 {
                    p = cat(&[&resolved_device, &[BACKSLASH]]);
                }
                path = p;
            }

            let len = path.len() as isize;
            let mut root_end: isize = 0;
            let mut device: U16 = Vec::new();
            let mut is_absolute = false;
            let code = cc(&path, 0);

            if len == 1 {
                if is_path_separator(code) {
                    root_end = 1;
                    is_absolute = true;
                }
            } else if is_path_separator(code) {
                is_absolute = true;
                if is_path_separator(cc(&path, 1)) {
                    let mut j: isize = 2;
                    let mut last = j;
                    while j < len && !is_path_separator(cc(&path, j)) {
                        j += 1;
                    }
                    if j < len && j != last {
                        let first_part = slice(&path, last, j).to_vec();
                        last = j;
                        while j < len && is_path_separator(cc(&path, j)) {
                            j += 1;
                        }
                        if j < len && j != last {
                            last = j;
                            while j < len && !is_path_separator(cc(&path, j)) {
                                j += 1;
                            }
                            if j == len || j != last {
                                if first_part != [DOT] && first_part != [b'?' as u16] {
                                    device = cat(&[&[BACKSLASH, BACKSLASH], &first_part, &[BACKSLASH], slice(&path, last, j)]);
                                    root_end = j;
                                } else {
                                    device = cat(&[&[BACKSLASH, BACKSLASH], &first_part]);
                                    root_end = 4;
                                }
                            }
                        }
                    }
                } else {
                    root_end = 1;
                }
            } else if is_windows_device_root(code) && cc(&path, 1) == COLON as i32 {
                device = slice(&path, 0, 2).to_vec();
                root_end = 2;
                if len > 2 && is_path_separator(cc(&path, 2)) {
                    is_absolute = true;
                    root_end = 3;
                }
            }

            if !device.is_empty() {
                if !resolved_device.is_empty() {
                    if lower(env, &device)? != lower(env, &resolved_device)? {
                        i -= 1;
                        continue;
                    }
                } else {
                    resolved_device = device;
                }
            }

            if resolved_absolute {
                if !resolved_device.is_empty() {
                    break;
                }
            } else {
                resolved_tail = cat(&[slice_from(&path, root_end), &[BACKSLASH], &resolved_tail]);
                resolved_absolute = is_absolute;
                if is_absolute && !resolved_device.is_empty() {
                    break;
                }
            }
            i -= 1;
        }

        resolved_tail = normalize_string(&resolved_tail, !resolved_absolute, BACKSLASH, is_path_separator);

        Some(if resolved_absolute {
            cat(&[&resolved_device, &[BACKSLASH], &resolved_tail])
        } else {
            let r = cat(&[&resolved_device, &resolved_tail]);
            if r.is_empty() { vec![DOT] } else { r }
        })
    }

    /// `path.win32.normalize(path)`. None: not exact (a name before a colon
    /// outside ASCII, with no case tables).
    pub fn normalize(env: &PathEnv, path: &[u16]) -> Option<U16> {
        let len = path.len() as isize;
        if len == 0 {
            return Some(vec![DOT]);
        }
        let mut root_end: isize = 0;
        let mut device: Option<U16> = None;
        let mut is_absolute = false;
        let code = cc(path, 0);

        if len == 1 {
            return Some(if is_posix_path_separator(code) { vec![BACKSLASH] } else { path.to_vec() });
        }
        if is_path_separator(code) {
            is_absolute = true;
            if is_path_separator(cc(path, 1)) {
                let mut j: isize = 2;
                let mut last = j;
                while j < len && !is_path_separator(cc(path, j)) {
                    j += 1;
                }
                if j < len && j != last {
                    let first_part = slice(path, last, j).to_vec();
                    last = j;
                    while j < len && is_path_separator(cc(path, j)) {
                        j += 1;
                    }
                    if j < len && j != last {
                        last = j;
                        while j < len && !is_path_separator(cc(path, j)) {
                            j += 1;
                        }
                        if j == len || j != last {
                            if first_part == [DOT] || first_part == [b'?' as u16] {
                                device = Some(cat(&[&[BACKSLASH, BACKSLASH], &first_part]));
                                root_end = 4;
                                let colon_index = index_of(path, COLON, 0);
                                let possible_device = slice(path, 4, colon_index + 1).to_vec();
                                if is_windows_reserved_name(env, &possible_device, possible_device.len() as isize - 1)? {
                                    device = Some(cat(&[&u("\\\\?\\"), &possible_device]));
                                    root_end = 4 + possible_device.len() as isize;
                                }
                            } else if j == len {
                                return Some(cat(&[&[BACKSLASH, BACKSLASH], &first_part, &[BACKSLASH], slice_from(path, last), &[BACKSLASH]]));
                            } else {
                                device = Some(cat(&[&[BACKSLASH, BACKSLASH], &first_part, &[BACKSLASH], slice(path, last, j)]));
                                root_end = j;
                            }
                        }
                    }
                }
            } else {
                root_end = 1;
            }
        } else {
            let colon_index = index_of(path, COLON, 0);
            if colon_index > 0 {
                if is_windows_device_root(code) && colon_index == 1 {
                    device = Some(slice(path, 0, 2).to_vec());
                    root_end = 2;
                    if len > 2 && is_path_separator(cc(path, 2)) {
                        is_absolute = true;
                        root_end = 3;
                    }
                } else if is_windows_reserved_name(env, path, colon_index)? {
                    device = Some(slice(path, 0, colon_index + 1).to_vec());
                    root_end = colon_index + 1;
                }
            }
        }

        let mut tail: U16 = if root_end < len { normalize_string(slice_from(path, root_end), !is_absolute, BACKSLASH, is_path_separator) } else { Vec::new() };
        if tail.is_empty() && !is_absolute {
            tail = vec![DOT];
        }
        if !tail.is_empty() && is_path_separator(cc(path, len - 1)) {
            tail.push(BACKSLASH);
        }
        if !is_absolute && device.is_none() && path.contains(&COLON) {
            if tail.len() >= 2 && is_windows_device_root(cc(&tail, 0)) && cc(&tail, 1) == COLON as i32 {
                return Some(cat(&[&[DOT, BACKSLASH], &tail]));
            }
            let mut index = index_of(path, COLON, 0);
            loop {
                if index == len - 1 || is_path_separator(cc(path, index + 1)) {
                    return Some(cat(&[&[DOT, BACKSLASH], &tail]));
                }
                index = index_of(path, COLON, (index + 1) as usize);
                if index == -1 {
                    break;
                }
            }
        }
        let colon_index = index_of(path, COLON, 0);
        if is_windows_reserved_name(env, path, colon_index)? {
            return Some(cat(&[&[DOT, BACKSLASH], device.as_deref().unwrap_or(&[]), &tail]));
        }
        Some(match device {
            None => {
                if is_absolute { cat(&[&[BACKSLASH], &tail]) } else { tail }
            }
            Some(device) => {
                if is_absolute { cat(&[&device, &[BACKSLASH], &tail]) } else { cat(&[&device, &tail]) }
            }
        })
    }

    /// `path.win32.isAbsolute(path)`.
    pub fn is_absolute(path: &[u16]) -> bool {
        let len = path.len();
        if len == 0 {
            return false;
        }
        let code = cc(path, 0);
        is_path_separator(code) || (len > 2 && is_windows_device_root(code) && cc(path, 1) == COLON as i32 && is_path_separator(cc(path, 2)))
    }

    /// `path.win32.join(...args)`. None: not exact (as `normalize`).
    pub fn join(env: &PathEnv, args: &[&[u16]]) -> Option<U16> {
        if args.is_empty() {
            return Some(vec![DOT]);
        }
        let path: Vec<&[u16]> = args.iter().copied().filter(|a| !a.is_empty()).collect();
        if path.is_empty() {
            return Some(vec![DOT]);
        }
        let first_part = path[0];
        let mut joined: U16 = path.join(&BACKSLASH);

        let mut needs_replace = true;
        let mut slash_count: usize = 0;
        if is_path_separator(cc(first_part, 0)) {
            slash_count += 1;
            let first_len = first_part.len();
            if first_len > 1 && is_path_separator(cc(first_part, 1)) {
                slash_count += 1;
                if first_len > 2 {
                    if is_path_separator(cc(first_part, 2)) {
                        slash_count += 1;
                    } else {
                        needs_replace = false;
                    }
                }
            }
        }
        if needs_replace {
            while slash_count < joined.len() && is_path_separator(cc(&joined, slash_count as isize)) {
                slash_count += 1;
            }
            if slash_count >= 2 {
                joined = cat(&[&[BACKSLASH], slice_from(&joined, slash_count as isize)]);
            }
        }

        // The parts between backslashes (empty ones skipped).
        let mut parts: Vec<U16> = Vec::new();
        let mut part: U16 = Vec::new();
        let mut i = 0;
        while i < joined.len() {
            if joined[i] == BACKSLASH {
                if !part.is_empty() {
                    parts.push(std::mem::take(&mut part));
                }
                part.clear();
                while i + 1 < joined.len() && joined[i + 1] == BACKSLASH {
                    i += 1;
                }
            } else {
                part.push(joined[i]);
            }
            i += 1;
        }
        if !part.is_empty() {
            parts.push(part);
        }
        for p in &parts {
            let colon_index = index_of(p, COLON, 0);
            if colon_index != -1 && is_windows_reserved_name(env, p, colon_index)? {
                return Some(joined.iter().map(|&c| if c == SLASH { BACKSLASH } else { c }).collect());
            }
        }
        normalize(env, &joined)
    }

    /// `path.win32.relative(from, to)`. None: not exact (as `resolve`, and a
    /// path outside ASCII with no case tables).
    pub fn relative(env: &PathEnv, from: &[u16], to: &[u16]) -> Option<U16> {
        if from == to {
            return Some(Vec::new());
        }
        let from_orig = resolve(env, &[from])?;
        let to_orig = resolve(env, &[to])?;
        if from_orig == to_orig {
            return Some(Vec::new());
        }
        let from = lower(env, &from_orig)?;
        let to = lower(env, &to_orig)?;
        if from == to {
            return Some(Vec::new());
        }

        if from_orig.len() != from.len() || to_orig.len() != to.len() {
            let mut from_split: Vec<&[u16]> = from_orig.split(|&c| c == BACKSLASH).collect();
            let mut to_split: Vec<&[u16]> = to_orig.split(|&c| c == BACKSLASH).collect();
            if from_split.last().is_some_and(|l| l.is_empty()) {
                from_split.pop();
            }
            if to_split.last().is_some_and(|l| l.is_empty()) {
                to_split.pop();
            }
            let from_len = from_split.len();
            let to_len = to_split.len();
            let length = if from_len < to_len { from_len } else { to_len };
            let mut i = 0;
            while i < length {
                if lower(env, from_split[i])? != lower(env, to_split[i])? {
                    break;
                }
                i += 1;
            }
            if i == 0 {
                return Some(to_orig);
            } else if i == length {
                if to_len > length {
                    return Some(to_split[i..].join(&BACKSLASH));
                }
                if from_len > length {
                    let mut out = Vec::new();
                    for _ in 0..(from_len - 1 - i) {
                        out.extend_from_slice(&[DOT, DOT, BACKSLASH]);
                    }
                    out.extend_from_slice(&[DOT, DOT]);
                    return Some(out);
                }
                return Some(Vec::new());
            }
            let mut out = Vec::new();
            for _ in 0..(from_len - i) {
                out.extend_from_slice(&[DOT, DOT, BACKSLASH]);
            }
            out.extend(to_split[i..].join(&BACKSLASH));
            return Some(out);
        }

        let mut from_start: isize = 0;
        while (from_start as usize) < from.len() && cc(&from, from_start) == BACKSLASH as i32 {
            from_start += 1;
        }
        let mut from_end = from.len() as isize;
        while from_end - 1 > from_start && cc(&from, from_end - 1) == BACKSLASH as i32 {
            from_end -= 1;
        }
        let from_len = from_end - from_start;

        let mut to_start: isize = 0;
        while (to_start as usize) < to.len() && cc(&to, to_start) == BACKSLASH as i32 {
            to_start += 1;
        }
        let mut to_end = to.len() as isize;
        while to_end - 1 > to_start && cc(&to, to_end - 1) == BACKSLASH as i32 {
            to_end -= 1;
        }
        let to_len = to_end - to_start;

        let length = if from_len < to_len { from_len } else { to_len };
        let mut last_common_sep: isize = -1;
        let mut i: isize = 0;
        while i < length {
            let from_code = cc(&from, from_start + i);
            if from_code != cc(&to, to_start + i) {
                break;
            } else if from_code == BACKSLASH as i32 {
                last_common_sep = i;
            }
            i += 1;
        }

        if i != length {
            if last_common_sep == -1 {
                return Some(to_orig);
            }
        } else {
            if to_len > length {
                if cc(&to, to_start + i) == BACKSLASH as i32 {
                    return Some(slice_from(&to_orig, to_start + i + 1).to_vec());
                }
                if i == 2 {
                    return Some(slice_from(&to_orig, to_start + i).to_vec());
                }
            }
            if from_len > length {
                if cc(&from, from_start + i) == BACKSLASH as i32 {
                    last_common_sep = i;
                } else if i == 2 {
                    last_common_sep = 3;
                }
            }
            if last_common_sep == -1 {
                last_common_sep = 0;
            }
        }

        let mut out: U16 = Vec::new();
        let mut i = from_start + last_common_sep + 1;
        while i <= from_end {
            if i == from_end || cc(&from, i) == BACKSLASH as i32 {
                if out.is_empty() {
                    out.extend_from_slice(&[DOT, DOT]);
                } else {
                    out.extend_from_slice(&[BACKSLASH, DOT, DOT]);
                }
            }
            i += 1;
        }

        to_start += last_common_sep;

        if !out.is_empty() {
            return Some(cat(&[&out, slice(&to_orig, to_start, to_end)]));
        }
        if cc(&to_orig, to_start) == BACKSLASH as i32 {
            to_start += 1;
        }
        Some(slice(&to_orig, to_start, to_end).to_vec())
    }

    /// `path.win32.dirname(path)`.
    pub fn dirname(path: &[u16]) -> U16 {
        let len = path.len() as isize;
        if len == 0 {
            return vec![DOT];
        }
        let mut root_end: isize = -1;
        let mut offset: isize = 0;
        let code = cc(path, 0);

        if len == 1 {
            return if is_path_separator(code) { path.to_vec() } else { vec![DOT] };
        }

        if is_path_separator(code) {
            root_end = 1;
            offset = 1;
            if is_path_separator(cc(path, 1)) {
                let mut j: isize = 2;
                let mut last = j;
                while j < len && !is_path_separator(cc(path, j)) {
                    j += 1;
                }
                if j < len && j != last {
                    last = j;
                    while j < len && is_path_separator(cc(path, j)) {
                        j += 1;
                    }
                    if j < len && j != last {
                        last = j;
                        while j < len && !is_path_separator(cc(path, j)) {
                            j += 1;
                        }
                        if j == len {
                            return path.to_vec();
                        }
                        if j != last {
                            root_end = j + 1;
                            offset = j + 1;
                        }
                    }
                }
            }
        } else if is_windows_device_root(code) && cc(path, 1) == COLON as i32 {
            root_end = if len > 2 && is_path_separator(cc(path, 2)) { 3 } else { 2 };
            offset = root_end;
        }

        let mut end: isize = -1;
        let mut matched_slash = true;
        let mut i = len - 1;
        while i >= offset {
            if is_path_separator(cc(path, i)) {
                if !matched_slash {
                    end = i;
                    break;
                }
            } else {
                matched_slash = false;
            }
            i -= 1;
        }

        if end == -1 {
            if root_end == -1 {
                return vec![DOT];
            }
            end = root_end;
        }
        slice(path, 0, end).to_vec()
    }

    /// `path.win32.basename(path, suffix)`.
    pub fn basename(path: &[u16], suffix: Option<&[u16]>) -> U16 {
        let mut start: isize = 0;
        let mut end: isize = -1;
        let mut matched_slash = true;

        if path.len() >= 2 && is_windows_device_root(cc(path, 0)) && cc(path, 1) == COLON as i32 {
            start = 2;
        }

        if let Some(suffix) = suffix.filter(|s| !s.is_empty() && s.len() <= path.len()) {
            if suffix == path {
                return Vec::new();
            }
            let mut ext_idx = suffix.len() as isize - 1;
            let mut first_non_slash_end: isize = -1;
            let mut i = path.len() as isize - 1;
            while i >= start {
                let code = cc(path, i);
                if is_path_separator(code) {
                    if !matched_slash {
                        start = i + 1;
                        break;
                    }
                } else {
                    if first_non_slash_end == -1 {
                        matched_slash = false;
                        first_non_slash_end = i + 1;
                    }
                    if ext_idx >= 0 {
                        if code == cc(suffix, ext_idx) {
                            ext_idx -= 1;
                            if ext_idx == -1 {
                                end = i;
                            }
                        } else {
                            ext_idx = -1;
                            end = first_non_slash_end;
                        }
                    }
                }
                i -= 1;
            }
            if start == end {
                end = first_non_slash_end;
            } else if end == -1 {
                end = path.len() as isize;
            }
            return slice(path, start, end).to_vec();
        }
        let mut i = path.len() as isize - 1;
        while i >= start {
            if is_path_separator(cc(path, i)) {
                if !matched_slash {
                    start = i + 1;
                    break;
                }
            } else if end == -1 {
                matched_slash = false;
                end = i + 1;
            }
            i -= 1;
        }
        if end == -1 {
            return Vec::new();
        }
        slice(path, start, end).to_vec()
    }
}

/// A bare `path.x` in the reference: the platform's flavour
/// ([`PathEnv::is_windows`]). Every function answers `None` where its win32
/// form is not exact (posix never is not).
pub mod bare {
    use super::*;

    pub fn flavour(env: &PathEnv) -> Flavour {
        if env.is_windows { Flavour::Win32 } else { Flavour::Posix }
    }
    /// `path.sep`.
    pub fn sep(env: &PathEnv) -> &'static str {
        if env.is_windows { win32::SEP } else { posix::SEP }
    }
    pub fn resolve(env: &PathEnv, args: &[&[u16]]) -> Option<U16> {
        if env.is_windows { win32::resolve(env, args) } else { posix::resolve(env, args) }
    }
    pub fn normalize(env: &PathEnv, path: &[u16]) -> Option<U16> {
        if env.is_windows { win32::normalize(env, path) } else { Some(posix::normalize(path)) }
    }
    pub fn is_absolute(env: &PathEnv, path: &[u16]) -> bool {
        if env.is_windows { win32::is_absolute(path) } else { posix::is_absolute(path) }
    }
    pub fn join(env: &PathEnv, args: &[&[u16]]) -> Option<U16> {
        if env.is_windows { win32::join(env, args) } else { Some(posix::join(args)) }
    }
    pub fn relative(env: &PathEnv, from: &[u16], to: &[u16]) -> Option<U16> {
        if env.is_windows { win32::relative(env, from, to) } else { posix::relative(env, from, to) }
    }
    pub fn dirname(env: &PathEnv, path: &[u16]) -> U16 {
        if env.is_windows { win32::dirname(path) } else { posix::dirname(path) }
    }
    pub fn basename(env: &PathEnv, path: &[u16], suffix: Option<&[u16]>) -> U16 {
        if env.is_windows { win32::basename(path, suffix) } else { posix::basename(path, suffix) }
    }
}

/// Test support (`debugJsPath`): one function of one flavour on a JSON list of
/// argument lists, each answer as JSON (`null` for not exact). `cwd` and the
/// drive working directories are given (`drives`: `[[device, value], …]`,
/// matched as `process.env` keys on the platform given: case-insensitively on
/// Windows), with the platform and the case tables of the Unicode version
/// given (`""`: the running one; `"none"`: none held).
pub fn debug_run(flavour: &str, func: &str, cases_json: &str, cwd: &str, drives_json: &str, is_windows: bool, unicode: &str) -> Result<String, String> {
    use crate::jsjson::{parse_str, Value as JsonU};
    let cases = parse_str(cases_json)?;
    let drives_v = parse_str(drives_json)?;
    let drives: Vec<(U16, Option<U16>)> = match &drives_v {
        JsonU::Arr(items) => items
            .iter()
            .map(|p| match p {
                JsonU::Arr(kv) if kv.len() == 2 => Ok((kv[0].units().ok_or("a device that is not a string")?, kv[1].units())),
                _ => Err("a drive that is not a pair".to_string()),
            })
            .collect::<Result<_, String>>()?,
        _ => return Err("drives that are not a list".into()),
    };
    let cwd_units: U16 = parse_str(cwd)?.units().ok_or("a cwd that is not a string")?;
    let cwd_fn = || Some(cwd_units.clone());
    let drive_fn = |device: &[u16]| -> Option<Option<U16>> {
        let key: U16 = std::iter::once(b'=' as u16).chain(device.iter().copied()).collect();
        for (k, v) in &drives {
            let kk: U16 = std::iter::once(b'=' as u16).chain(k.iter().copied()).collect();
            let same = if is_windows {
                // Windows keys are matched case-insensitively (ASCII here: a device is a letter and a colon or a UNC root).
                kk.len() == key.len() && kk.iter().zip(key.iter()).all(|(a, b)| ascii_fold(*a) == ascii_fold(*b))
            } else {
                kk == key
            };
            if same {
                return Some(v.clone());
            }
        }
        Some(None)
    };
    let tables = match unicode {
        "" => crate::jsunicode::runtime(),
        "none" => None,
        v => Some(crate::jsunicode::tables_for(v).ok_or("a Unicode version not held")?),
    };
    let env = PathEnv { is_windows, cwd: &cwd_fn, drive_cwd: &drive_fn, tables };
    let JsonU::Arr(cases) = &cases else { return Err("cases that are not a list".into()) };
    let mut out = String::from("[");
    for (n, case) in cases.iter().enumerate() {
        let JsonU::Arr(args) = case else { return Err("a case that is not a list".into()) };
        let args: Vec<Option<U16>> = args.iter().map(JsonU::units).collect();
        if args.iter().any(Option::is_none) {
            return Err("an argument that is not a string".into());
        }
        let args: Vec<U16> = args.into_iter().map(Option::unwrap).collect();
        let refs: Vec<&[u16]> = args.iter().map(Vec::as_slice).collect();
        let a = |i: usize| refs.get(i).copied().unwrap_or(&[]);
        let s = |v: U16| Some(json_units(&v));
        let answer: Option<String> = match (flavour, func) {
            ("posix", "join") => s(posix::join(&refs)),
            ("posix", "resolve") => posix::resolve(&env, &refs).map(|v| json_units(&v)),
            ("posix", "relative") => posix::relative(&env, a(0), a(1)).map(|v| json_units(&v)),
            ("posix", "normalize") => s(posix::normalize(a(0))),
            ("posix", "isAbsolute") => Some(posix::is_absolute(a(0)).to_string()),
            ("posix", "dirname") => s(posix::dirname(a(0))),
            ("posix", "basename") => s(posix::basename(a(0), refs.get(1).copied())),
            ("win32", "join") => win32::join(&env, &refs).map(|v| json_units(&v)),
            ("win32", "resolve") => win32::resolve(&env, &refs).map(|v| json_units(&v)),
            ("win32", "relative") => win32::relative(&env, a(0), a(1)).map(|v| json_units(&v)),
            ("win32", "normalize") => win32::normalize(&env, a(0)).map(|v| json_units(&v)),
            ("win32", "isAbsolute") => Some(win32::is_absolute(a(0)).to_string()),
            ("win32", "dirname") => s(win32::dirname(a(0))),
            ("win32", "basename") => s(win32::basename(a(0), refs.get(1).copied())),
            ("posix", "sep") => Some(json_units(&u(posix::SEP))),
            ("win32", "sep") => Some(json_units(&u(win32::SEP))),
            _ => return Err(format!("no function {flavour}.{func}")),
        };
        if n > 0 {
            out.push(',');
        }
        out.push_str(answer.as_deref().unwrap_or("null"));
    }
    out.push(']');
    Ok(out)
}

fn ascii_fold(c: u16) -> u16 {
    if (0x61..=0x7A).contains(&c) { c - 32 } else { c }
}

/// A string of units as `JSON.stringify` writes it (a lone surrogate as `\uXXXX`).
pub fn json_units(s: &[u16]) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in char::decode_utf16(s.iter().copied()) {
        match c {
            Ok('"') => out.push_str("\\\""),
            Ok('\\') => out.push_str("\\\\"),
            Ok('\n') => out.push_str("\\n"),
            Ok('\r') => out.push_str("\\r"),
            Ok('\t') => out.push_str("\\t"),
            Ok('\u{8}') => out.push_str("\\b"),
            Ok('\u{c}') => out.push_str("\\f"),
            Ok(c) if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            Ok(c) => out.push(c),
            Err(e) => out.push_str(&format!("\\u{:04x}", e.unpaired_surrogate())),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_basenames_match_both_node_path_flavors() {
        assert_eq!(basename_posix("src/a/B.svelte"), "B.svelte");
        assert_eq!(basename_posix("B.svelte/"), "B.svelte");
        assert_eq!(basename_posix("/"), "");
        assert_eq!(basename_posix("a\\b.svelte"), "a\\b.svelte");
        assert_eq!(basename_win32("C:\\a\\b.svelte"), "b.svelte");
        assert_eq!(basename_win32("C:x"), "x");
        assert_eq!(basename_win32("a/b\\"), "b");
    }

    fn s(v: &[u16]) -> String {
        String::from_utf16_lossy(v)
    }

    fn env_at<'a>(cwd: &'a dyn Fn() -> Option<U16>, drive: &'a dyn Fn(&[u16]) -> Option<Option<U16>>, is_windows: bool) -> PathEnv<'a> {
        PathEnv { is_windows, cwd, drive_cwd: drive, tables: None }
    }

    #[test]
    fn written_cases() {
        let cwd = || Some(u("/home/x"));
        let none = |_: &[u16]| Some(None);
        let e = env_at(&cwd, &none, false);
        assert_eq!(s(&posix::join(&[&u("a"), &u("../b"), &u("./c/")])), "b/c/");
        assert_eq!(s(&posix::resolve(&e, &[&u("a"), &u("..")]).unwrap()), "/home/x");
        assert_eq!(s(&posix::relative(&e, &u("/a/b"), &u("/a/c/d")).unwrap()), "../c/d");
        assert_eq!(s(&posix::relative(&e, &u("x"), &u("/home")).unwrap()), "../..");
        assert_eq!(s(&posix::dirname(&u("//a"))), "//");
        assert_eq!(s(&posix::dirname(&u("/a/b/"))), "/a");
        assert_eq!(s(&posix::basename(&u("a/b.vue"), Some(&u(".vue")))), "b");
        assert_eq!(s(&posix::basename(&u(".vue"), Some(&u(".vue")))), "");
        assert_eq!(s(&posix::normalize(&u("./"))), "./");
        let wcwd = || Some(u("C:\\Users\\x"));
        let we = env_at(&wcwd, &none, true);
        assert_eq!(s(&win32::join(&we, &[&u("//server"), &u("share")]).unwrap()), "\\\\server\\share\\");
        assert_eq!(s(&win32::resolve(&we, &[&u("D:a")]).unwrap()), "D:\\a");
        assert_eq!(s(&win32::relative(&we, &u("C:\\Foo\\bar"), &u("c:\\foo\\BAZ")).unwrap()), "..\\BAZ");
        assert_eq!(s(&win32::normalize(&we, &u("CONx")).unwrap()), ".\\CONx");
        assert_eq!(s(&win32::normalize(&we, &u("a:b")).unwrap()), "a:b");
        assert_eq!(s(&win32::dirname(&u("C:a"))), "C:");
        assert!(win32::is_absolute(&u("C:/")));
        assert!(!win32::is_absolute(&u("C:")));
    }

    #[test]
    fn case_mapping_outside_ascii_is_not_exact_without_tables() {
        let cwd = || Some(u("C:\\"));
        let none = |_: &[u16]| Some(None);
        let we = env_at(&cwd, &none, true);
        assert_eq!(win32::relative(&we, &u("C:\\É"), &u("C:\\a")), None);
        assert_eq!(win32::normalize(&we, &u("ı:x")), None);
        assert!(win32::normalize(&we, &u("a/b")).is_some());
    }
}
