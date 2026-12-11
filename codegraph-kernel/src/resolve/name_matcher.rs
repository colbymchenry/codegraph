//! The name matcher's functions ported so far (src/resolution/name-matcher.ts),
//! statement for statement: the three `resolveViaImport` calls whose whole
//! closure is small and reaches nothing else of the name matcher
//! (`reExportSource`, `normalizeInferredTypeName`, `isPythonFromImportModule`).
//! The other thirteen it calls are host helpers (`Context::helper`, see
//! via_import.rs) until the name-matching packages port them.

use super::context::{Context, Member};
use super::js;
use super::outcome::Ref;
use crate::jstext::{is_space, is_word};

/// `reExportSource(name, ref, context)`: the module the file passes `name` on
/// from with `export { name } from './x'`, when exactly one statement does.
pub fn re_export_source(ctx: &dyn Context, name: &str, r: &Ref) -> Option<String> {
    let mut source: Option<String> = None;
    for rex in ctx.get_re_exports(&r.file_path, &r.language).unwrap_or_default().iter() {
        let super::context::ReExport::Named { original_name, source: s, .. } = rex else { continue };
        if original_name != name {
            continue;
        }
        if source.as_ref().is_some_and(|x| x != s) {
            return None;
        }
        source = Some(s.clone());
    }
    source
}

const NON_TYPE_RECEIVER_TOKENS: [&str; 16] =
    ["this", "self", "super", "new", "return", "await", "yield", "typeof", "null", "nil", "None", "true", "false", "True", "False", "undefined"];

/// `normalizeInferredTypeName(raw)`, on units (a captured type is text of a
/// file): `raw.replace(/<[^>]*>/g, '').replace(/[&*]/g, '').trim()`, then the
/// last nonempty piece of `split(/[.:]+/)`. `/<[^>]*>/g` takes each `<` with a
/// `>` after it, to that first `>`, left to right; a `<` with none after it,
/// and every `<` after it, stay.
pub fn normalize_inferred_type_name(raw: &[u16]) -> Option<Vec<u16>> {
    let mut no_args: Vec<u16> = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'<' as u16 {
            if let Some(k) = raw[i + 1..].iter().position(|&c| c == b'>' as u16) {
                i = i + 1 + k + 1;
                continue;
            }
            no_args.extend_from_slice(&raw[i..]);
            break;
        }
        no_args.push(raw[i]);
        i += 1;
    }
    let cleaned: Vec<u16> = no_args.into_iter().filter(|&c| c != b'&' as u16 && c != b'*' as u16).collect();
    let cleaned = crate::jstext::trim(&cleaned);
    let seg = cleaned.split(|&c| c == b'.' as u16 || c == b':' as u16).filter(|s| !s.is_empty()).last()?;
    if NON_TYPE_RECEIVER_TOKENS.iter().any(|t| seg.iter().copied().eq(t.encode_utf16())) {
        return None;
    }
    Some(seg.to_vec())
}

/// `/\\\s*$/`: the text's last unit that is no white space is a backslash.
fn continues(text: &[u16]) -> Option<usize> {
    let k = text.iter().rposition(|&c| !is_space(c))?;
    (text[k] == b'\\' as u16).then_some(k)
}

/// `isPythonFromImportModule(ref, context)`.
pub fn is_python_from_import_module(ctx: &dyn Context, r: &Ref) -> bool {
    if r.language != "python" || r.reference_kind != "imports" {
        return false;
    }
    // `context.getFileLines?.(f) ?? context.readFile(f)?.split(/\r?\n/)`
    let lines: Option<std::rc::Rc<Vec<Vec<u16>>>> = match ctx.get_file_lines(&r.file_path) {
        Some(Some(l)) => Some(l),
        _ => ctx.read_file(&r.file_path).map(|t| std::rc::Rc::new(super::js_super_calls::split_lines(&t))),
    };
    let Some(lines) = lines else { return false };
    let at = |k: f64| -> Option<&Vec<u16>> { js::index(lines.len(), k).map(|i| &lines[i]) };
    let Some(line) = at(r.line - 1.0) else { return false };
    let from: Vec<u16> = "from".encode_utf16().collect();
    if !js::starts_with_at(line, &from, r.column) {
        return false;
    }
    let mut text: Vec<u16> = js::slice(line, r.column + 4.0, None).to_vec();
    let mut next = r.line;
    while next < r.line + 3.0 {
        let Some(k) = continues(&text) else { break };
        text.truncate(k);
        text.push(b' ' as u16);
        if let Some(l) = at(next) {
            text.extend_from_slice(l);
        }
        next += 1.0;
    }
    let start = text.iter().position(|&c| !is_space(c)).unwrap_or(text.len());
    let name = &text[start..];
    let want: Vec<u16> = r.reference_name.encode_utf16().collect();
    if !(start > 0 && name.starts_with(&want)) {
        return false;
    }
    // /^\s+import\b/
    let after = &name[want.len()..];
    let ws = after.iter().position(|&c| !is_space(c)).unwrap_or(after.len());
    ws > 0 && crate::jstext::starts_with_ascii(after, ws, b"import") && after.get(ws + 6).is_none_or(|&c| !is_word(c))
}

/// Which members the three read (test support).
pub const READS: [Member; 3] = [Member::GetReExports, Member::GetFileLines, Member::ReadFile];

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    #[test]
    fn inferred_type_names() {
        assert_eq!(normalize_inferred_type_name(&u("Repository<User>")), Some(u("Repository")));
        assert_eq!(normalize_inferred_type_name(&u("ns::Foo*")), Some(u("Foo")));
        assert_eq!(normalize_inferred_type_name(&u("a.b.C")), Some(u("C")));
        assert_eq!(normalize_inferred_type_name(&u("this")), None);
        assert_eq!(normalize_inferred_type_name(&u("A<B<C>>")), Some(u("A>")));
        assert_eq!(normalize_inferred_type_name(&u("A<B")), Some(u("A<B")));
        assert_eq!(normalize_inferred_type_name(&u("::")), None);
    }
}
