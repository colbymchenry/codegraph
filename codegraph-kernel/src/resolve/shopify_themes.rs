//! `src/resolution/shopify-themes.ts`, statement for statement, with
//! `shopifyThemeRoot` (src/extraction/grammars.ts) and its two constants: a
//! Shopify theme's section and snippet references to that theme's own files.

use super::context::Context;
use super::outcome::{Outcome, Ref, Resolved};

/// `SHOPIFY_THEME_MARKERS`.
const SHOPIFY_THEME_MARKERS: [&str; 2] = ["layout/theme.liquid", "config/settings_schema.json"];
/// `SHOPIFY_THEME_FOLDERS = /^(assets|blocks|config|layout|locales|sections|snippets|templates)$/i`.
const SHOPIFY_THEME_FOLDERS: [&str; 8] = ["assets", "blocks", "config", "layout", "locales", "sections", "snippets", "templates"];

/// The `i` flag without `u` folds a unit to its upper case only where that
/// keeps it on its side of ASCII (`Canonicalize`): U+017F (long s) and U+212A
/// (Kelvin) do not match `s` and `k`, so only ASCII letters fold.
fn folder_matches(segment: &str) -> bool {
    SHOPIFY_THEME_FOLDERS.iter().any(|f| segment.len() == f.len() && segment.eq_ignore_ascii_case(f))
}

/// `shopifyThemeRoot(filePath, exists)`: the theme folder nearest the file
/// whose directory holds a marker; undefined (`None`) when none.
pub fn shopify_theme_root(file_path: &str, exists: impl Fn(&str) -> bool) -> Option<String> {
    let segments: Vec<&str> = file_path.split('/').collect();
    let mut i = segments.len() as isize - 2;
    while i >= 0 {
        let k = i as usize;
        i -= 1;
        if !folder_matches(segments[k]) {
            continue;
        }
        let theme_dir = segments[..k].join("/");
        if SHOPIFY_THEME_MARKERS.iter().any(|m| exists(&if theme_dir.is_empty() { m.to_string() } else { format!("{theme_dir}/{m}") })) {
            return Some(theme_dir);
        }
    }
    None
}

/// `matchShopifyThemeFile`.
pub fn match_shopify_theme_file(r: &Ref, context: &dyn Context) -> Outcome {
    // `/^(sections|snippets)\//`
    if r.language != "liquid" || !(r.reference_name.starts_with("sections/") || r.reference_name.starts_with("snippets/")) {
        return Outcome::NotMine;
    }
    let Some(theme) = shopify_theme_root(&r.file_path, |p| context.file_exists(p)) else { return Outcome::NotMine };
    let target = if theme.is_empty() { r.reference_name.clone() } else { format!("{theme}/{}", r.reference_name) };
    // `target.slice(target.lastIndexOf('/') + 1)`
    let base = &target[target.rfind('/').map_or(0, |k| k + 1)..];
    let nodes = context.get_nodes_by_name(base);
    let Some(file) = nodes.iter().find(|n| n.kind == "file" && n.file_path == target) else { return Outcome::Stop };
    Outcome::Resolved(Resolved::new(&file.id, if theme.is_empty() { 0.95 } else { 0.85 }, "file-path"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_roots() {
        let exists = |p: &str| p == "layout/theme.liquid" || p == "themes/a/config/settings_schema.json";
        assert_eq!(shopify_theme_root("sections/header.liquid", exists), Some(String::new()));
        assert_eq!(shopify_theme_root("themes/a/snippets/x.liquid", exists), Some("themes/a".into()));
        assert_eq!(shopify_theme_root("themes/b/snippets/x.liquid", exists), None);
        assert_eq!(shopify_theme_root("x.liquid", exists), None);
        assert_eq!(shopify_theme_root("SECTIONS/x.liquid", exists), Some(String::new()));
        assert_eq!(shopify_theme_root("\u{17F}ections/x.liquid", exists), None);
        assert!(!folder_matches("bloc\u{212A}s"));
        assert!(folder_matches("BLOCKS"));
    }
}
