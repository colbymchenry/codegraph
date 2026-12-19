//! Grammar registry: codegraph `Language` string → native tree-sitter grammar.
//!
//! Mirrors the wasm side's `WASM_GRAMMAR_FILES` mapping (src/extraction/
//! grammars.ts): `tsx` and `jsx` reuse another language's grammar exactly the
//! way the wasm map does. The kernel-grammar-parity test asserts each entry is
//! built from the SAME grammar revision as the vendored wasm — bump the crate
//! and the wasm together.
//!
//! (R1 shipped a generic `.scm`-query emitter here; R2 replaced it with the
//! bespoke per-language walker — see tsjs/ and the migration plan §3a — because
//! extraction parity needs logic queries can't express. New languages add a
//! grammar entry + a walker module.)

use tree_sitter::Language;

// Vendored kotlin grammar (build.rs-compiled C — no usable crate exists;
// see grammars/kotlin and the kotlin checklist §Grammar prep).
extern "C" {
    fn tree_sitter_kotlin() -> *const ();
}
// Vendored lua grammar (build.rs-compiled C — the wasm's v0.4.1 revision is
// not on crates.io; see grammars/lua and the lua-luau checklist).
extern "C" {
    fn tree_sitter_lua() -> *const ();
}
// Vendored scala grammar (build.rs-compiled C — the wasm and these sources are
// the v0.26.2 release; see grammars/scala and the scala checklist).
extern "C" {
    fn tree_sitter_scala() -> *const ();
}
// Vendored dart grammar (build.rs-compiled C — UserNobody14 0038280; the
// crates.io crate is a different-lineage fork; see grammars/dart).
extern "C" {
    fn tree_sitter_dart() -> *const ();
}
// Vendored swift grammar (build.rs-compiled C — crate 0.7.4's src/ with the
// scanner patch the wasm needs; see grammars/swift and
// docs/grammars/tree-sitter-swift.md).
extern "C" {
    fn tree_sitter_swift() -> *const ();
}
// Vendored ruby grammar (build.rs-compiled C — crate 0.23.1's src/ with
// upstream's heredoc-word scanner fix ad907a69, which no release carries yet;
// see grammars/ruby and docs/grammars/tree-sitter-ruby.md).
extern "C" {
    fn tree_sitter_ruby() -> *const ();
}
// Vendored nix grammar (build.rs-compiled C — 3d0173d regenerated at ABI 15,
// the generation the vendored wasm was built from; see grammars/nix and the
// nix checklist).
extern "C" {
    fn tree_sitter_nix() -> *const ();
}
// Vendored vbnet grammar (build.rs-compiled C — govindbanura@538b708 plus
// docs/grammars/tree-sitter-vbnet.patch, regenerated; the shipped wasm
// rebuilds byte-identical from the same sources; see grammars/vbnet).
extern "C" {
    fn tree_sitter_vbnet() -> *const ();
}
// Vendored terraform grammar (build.rs-compiled C — tree-sitter-hcl v1.2.0's
// terraform dialect; see grammars/terraform and the terraform checklist).
extern "C" {
    fn tree_sitter_terraform() -> *const ();
}
// Vendored solidity grammar (build.rs-compiled C — JoranHonig b239a95f, the
// revision tree-sitter-wasms 0.1.13 pins; see grammars/solidity).
extern "C" {
    fn tree_sitter_solidity() -> *const ();
}
// Vendored GDScript grammar (build.rs-compiled C — PrestonKnopp 8ecb27e, the
// sources the shipped wasm is a straight compile of; see grammars/gdscript and
// docs/grammars/tree-sitter-gdscript.md).
extern "C" {
    fn tree_sitter_gdscript() -> *const ();
}
// Vendored objc grammar (build.rs-compiled C — tree-sitter-objc 2.1.0's
// parser.c, the wasm's revision; the 2.1.0 crate pins tree-sitter 0.20; see
// grammars/objc and the objc checklist).
extern "C" {
    fn tree_sitter_objc() -> *const ();
}
// Vendored COBOL grammar (build.rs-compiled C — yutaro-sakamoto e99dbdc3 plus
// docs/grammars/tree-sitter-cobol.patch, regenerated at ABI 14; table-identical
// to the shipped wasm; see grammars/cobol and the cobol checklist). The C
// symbol keeps upstream's grammar name, COBOL.
extern "C" {
    fn tree_sitter_COBOL() -> *const ();
}
// Vendored CFML grammars (build.rs-compiled C — cfmleditor v0.26.29 plus
// docs/grammars/tree-sitter-cfml.patch, the sources the shipped
// tree-sitter-cfscript.wasm and tree-sitter-cfquery.wasm are built from; see
// grammars/cfml and the cfml checklist).
extern "C" {
    fn tree_sitter_cfscript() -> *const ();
    fn tree_sitter_cfquery() -> *const ();
}
// The CFML tag grammar (cfmleditor v0.26.46, unpatched, vendored C compiled in
// build.rs): a grammar and not a walker language. Only the CFML document
// reader parses with it (doc/cfml.rs), so it is not in LANGUAGES.
extern "C" {
    fn tree_sitter_cfml() -> *const ();
}

/// Languages this kernel binary can extract (reported by contractInfo;
/// TS-side routing policy decides what actually routes).
pub const LANGUAGES: [&str; 32] = [
    "typescript", "tsx", "javascript", "jsx", "java", "python", "go", "c", "cpp", "rust",
    "csharp", "ruby", "php", "swift", "kotlin", "r", "lua", "luau", "scala", "dart",
    "nix",
    "vbnet",
    "terraform",
    "arkts",
    "solidity",
    "erlang",
    "objc",
    "pascal",
    "cobol",
    "cfscript",
    "cfquery",
    "gdscript",
];

pub fn grammar_for(language: &str) -> Option<Language> {
    match language {
        "typescript" => Some(tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()),
        "tsx" => Some(tree_sitter_typescript::LANGUAGE_TSX.into()),
        "javascript" | "jsx" => Some(tree_sitter_javascript::LANGUAGE.into()),
        "java" => Some(tree_sitter_java::LANGUAGE.into()),
        "python" => Some(tree_sitter_python::LANGUAGE.into()),
        "go" => Some(tree_sitter_go::LANGUAGE.into()),
        // `.metal`/`.cu`/`.cuh` map to language 'cpp' at detectLanguage, so the
        // dialects ride this grammar too (their blanking pre-passes stay
        // TS-side — the route point applies preParse before the kernel call).
        "c" => Some(tree_sitter_c::LANGUAGE.into()),
        "cpp" => Some(tree_sitter_cpp::LANGUAGE.into()),
        // R7b: v0.24.2, sha-matched with the vendored wasm (grammars.ts).
        "rust" => Some(tree_sitter_rust::LANGUAGE.into()),
        // R7b: 0.23.5, table-identical to the vendored ABI-15 wasm (#717;
        // verified against the crates.io tarball — csharp checklist header).
        "csharp" => Some(tree_sitter_c_sharp::LANGUAGE.into()),
        // R7b: crate v0.23.1's src/ with upstream's scanner fix ad907a69,
        // compiled in build.rs; the vendored wasm is built from the same
        // files (grammars.ts). The tag's parser.c is still ABI 14.
        "ruby" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_ruby) }.into())
        }
        // R7b: v0.24.2, the full HTML-interleaving variant — LANGUAGE_PHP,
        // NEVER LANGUAGE_PHP_ONLY (which errors on leading HTML).
        "php" => Some(tree_sitter_php::LANGUAGE_PHP.into()),
        // R7b: crate 0.7.4's src/ (#3212), the sources the vendored wasm is
        // built from (table identity by construction; see grammars.ts),
        // compiled in build.rs with the same scanner patch.
        "swift" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_swift) }.into())
        }
        // R7b: fwcd main@d6af96d (#3410), vendored C compiled in build.rs
        // (no crate carries it).
        "kotlin" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_kotlin) }.into())
        }
        // R7b batch 4: crate =1.2.0, sha-identical to the r-lib v1.2.0 tag
        // the vendored wasm was built from (r checklist §Grammar prep).
        "r" => Some(tree_sitter_r::LANGUAGE.into()),
        // R7b batch 4: v0.4.1 vendored C compiled in build.rs (revision not
        // on crates.io — the wasm is the v0.4.1 tag, table-identical).
        "lua" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_lua) }.into())
        }
        // R7b batch 4: crate =1.2.0, sha-identical to the v1.2.0 tag the
        // vendored wasm was built from (lua-luau checklist §Grammar prep).
        "luau" => Some(tree_sitter_luau::LANGUAGE.into()),
        // R7b batch 4: vendored C compiled in build.rs, now the v0.26.2
        // release (#1823), kept byte-identical with the vendored wasm.
        "scala" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_scala) }.into())
        }
        // UserNobody14 0038280 vendored C compiled in build.rs, the sources
        // the vendored wasm is built from (#3270).
        "dart" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_dart) }.into())
        }
        // nix-community 3d0173d regenerated at ABI 15 (tree-sitter-cli
        // 0.25.10), vendored C compiled in build.rs — the parser.c the
        // vendored wasm was built from (nix checklist §Grammar prep).
        "nix" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_nix) }.into())
        }
        // govindbanura 538b708 + this repo's patch, generated with
        // tree-sitter-cli 0.25.10, vendored C compiled in build.rs — the
        // sources the shipped wasm rebuilds byte-identical from.
        "vbnet" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_vbnet) }.into())
        }
        // tree-sitter-hcl v1.2.0's terraform dialect, vendored C compiled in
        // build.rs: no crate carries the dialect (crates.io tree-sitter-hcl
        // is 1.1.0 and HCL-only). parser.c is the tag's grammar regenerated
        // at ABI 14, as upstream's npm release built the shipped wasm.
        "terraform" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_terraform) }.into())
        }
        // crate =0.2.0: the sources of the npm 0.2.0 release the shipped wasm
        // is the artifact of (parser.c bbee17f3…, scanner.c 07d8c0ab…; tables
        // identical to the wasm's — arkts checklist §Grammar provenance).
        "arkts" => Some(tree_sitter_arkts::LANGUAGE.into()),
        // JoranHonig b239a95f vendored C compiled in build.rs, the revision
        // the shipped tree-sitter-wasms wasm pins (table-identical).
        "solidity" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_solidity) }.into())
        }
        // Milestone 1 (Rust port): crate =0.19.0, sha-identical to the
        // WhatsApp/tree-sitter-erlang 0.19 tag the vendored wasm was built
        // from (erlang checklist §Grammar prep).
        "erlang" => Some(tree_sitter_erlang::LANGUAGE.into()),
        // tree-sitter-objc 2.1.0's parser.c (ABI 14) compiled in build.rs, the
        // revision tree-sitter-wasms 0.1.13 built its wasm from.
        "objc" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_objc) }.into())
        }
        // crate =0.10.2: its parser.c is Isopod/tree-sitter-pascal 042119e's,
        // the revision the vendored wasm was built from (table-identical).
        "pascal" => Some(tree_sitter_pascal::LANGUAGE.into()),
        // yutaro-sakamoto e99dbdc3 + this repo's patch, generated at ABI 14 by
        // tree-sitter-cli 0.25.10, vendored C compiled in build.rs —
        // table-identical to the shipped wasm (cobol checklist).
        "cobol" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_COBOL) }.into())
        }
        // cfmleditor v0.26.29 + this repo's scanner patch, vendored C compiled
        // in build.rs — the sources the shipped wasm files are built from.
        "cfscript" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_cfscript) }.into())
        }
        "cfquery" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_cfquery) }.into())
        }
        // PrestonKnopp 8ecb27e vendored C compiled in build.rs: upstream's
        // checked-in parser.c and scanner.c, which the shipped wasm is built
        // from unchanged (docs/grammars/tree-sitter-gdscript.md).
        "gdscript" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_gdscript) }.into())
        }
        // The tag grammar: grammar_info and debug_tree take it; extract_file
        // does not (it is not in LANGUAGES), the CFML document reader does.
        "cfml" => {
            Some(unsafe { tree_sitter_language::LanguageFn::from_raw(tree_sitter_cfml) }.into())
        }
        _ => None,
    }
}
