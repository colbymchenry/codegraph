//! codegraph-kernel — native extraction kernel (napi-rs).
//!
//! Replaces ONLY the parse+extract walk inside the parse workers, behind the
//! existing `ExtractionResult` contract. Input `(filePath, content, language)`
//! per file; output flat typed buffers — one boundary crossing per file.
//! Everything downstream (resolution, synthesis, frameworks, MCP) is
//! untouched and consumes the decoded result exactly as before.
//!
//! Calls are synchronous by design: the existing `ParseWorkerPool` workers
//! already parallelize per-file, so each worker thread drives its own kernel
//! call (do NOT rebuild the pool on the Rust side — see the migration plan §3).
//!
//! Per-language extraction lives in a dedicated walker module (tsjs/ for
//! typescript/tsx/javascript/jsx) that mirrors the TS extractor for behavioral
//! parity — verified by scripts/kernel-parity.mjs and the §5 gate.

#![deny(clippy::all)]

/// First statement of every recursive walker function (see stack.rs, #1581):
/// once the stack pointer is inside the red zone, stop descending — the
/// latched flag makes `stack::run_guarded` discard the walk and defer the
/// file to wasm. `Default::default()` covers every walker return type in use
/// (`()`, `bool`, `Option<_>`, `String`); a hook returning `false` just sends
/// its caller down the generic child walk, whose own guard returns at once.
macro_rules! stack_guard {
    () => {
        if $crate::stack::exhausted() {
            return ::core::default::Default::default();
        }
    };
}

mod buffers;
mod ccpp;
mod chain_text;
mod cfnptr;
mod commonjs;
mod csharp;
mod dart;
mod docstring;
mod ids;
mod go;
mod java;
mod jstext;
// The interface the resolution ports will use; until they land, only the
// tests and the debug entries call most of it.
#[allow(dead_code)]
#[macro_use]
mod jsre;
#[allow(dead_code)]
mod jsstring;
mod jsunicode_canon;
mod jsunicode_tables;
mod jsunicode;
// Node's `path` and `JSON.parse` on UTF-16 units (resolveImportPath, RES-3).
mod jsjson;
// Every function of both flavours, for the ports that follow; not all are called yet.
#[allow(dead_code)]
mod jspath;
mod kotlin;
mod langs;
mod lua;
mod panic_guard;
mod parse_budget;
mod php;
mod preparse;
#[cfg(target_os = "macos")]
mod process_birth;
mod resolve;
mod rlang;
mod ruby;
mod rustlang;
mod scala;
mod stack;
mod swift;
mod textutil;
mod tree;
mod python;
mod tsjs;
mod nix;
mod vbnet;
mod written;
mod terraform;
mod solidity;
mod erlang;
mod objc;
mod pascal;
mod cobol;
mod cfscript;
mod doc;
#[cfg(test)]
mod timing;

use napi::bindgen_prelude::*;
use napi_derive::napi;

/// Optional OS birth identity used to distinguish owners of a reused PID.
#[cfg(target_os = "macos")]
#[napi]
pub fn process_birth_identity(pid: i32) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    process_birth::identity(pid)
}

// Windows: a failed C assertion (tree-sitter's runtime, a grammar's scanner)
// prints to stderr and ends the process instead of opening a modal dialog
// nobody sees (src/crt_error_mode.c says why). Set once, when the addon loads.
#[cfg(windows)]
extern "C" {
    fn cg_crt_errors_to_stderr();
}

#[cfg(windows)]
#[napi_derive::module_init]
fn crt_errors_to_stderr() {
    unsafe { cg_crt_errors_to_stderr() }
}

/// Bytes handed to JavaScript as a Buffer whose memory V8 owns: a copy, made
/// with `napi_create_buffer_copy`, where napi's `Buffer` made from a `Vec`
/// lends the Vec to V8 as an external buffer.
///
/// An external buffer is freed through a deleter that V8 may run on one of
/// its background threads (the concurrent ArrayBuffer sweeper), and Node's
/// deleter then posts the free callback to the buffer's environment with
/// `SetImmediateThreadsafe`. While a worker's environment is torn down,
/// Node closes the async handle that call signals before it marks the handle
/// unusable, so a buffer of the worker swept in between signals a closing
/// handle, and libuv ends the process (`Assertion failed: !(handle->flags &
/// UV_HANDLE_CLOSING)`, exit 0xC0000409 on Windows). The parse workers make
/// five buffers a file and are ended on recycle and when the parse ends; a
/// buffer V8 owns has no deleter, so none of them can take that path.
pub struct OwnedBuffer(Vec<u8>);

impl From<Vec<u8>> for OwnedBuffer {
    fn from(bytes: Vec<u8>) -> Self {
        OwnedBuffer(bytes)
    }
}

impl std::ops::Deref for OwnedBuffer {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        &self.0
    }
}

impl TypeName for OwnedBuffer {
    fn type_name() -> &'static str {
        "Vec<u8>"
    }
    fn value_type() -> ValueType {
        ValueType::Object
    }
}

impl ToNapiValue for OwnedBuffer {
    unsafe fn to_napi_value(env: napi::sys::napi_env, val: Self) -> Result<napi::sys::napi_value> {
        let mut out = std::ptr::null_mut();
        let status = if val.0.is_empty() {
            unsafe { napi::sys::napi_create_buffer(env, 0, std::ptr::null_mut(), &mut out) }
        } else {
            unsafe {
                napi::sys::napi_create_buffer_copy(env, val.0.len(), val.0.as_ptr().cast(), std::ptr::null_mut(), &mut out)
            }
        };
        napi::check_status!(status, "Failed to create a Buffer")?;
        Ok(out)
    }
}

impl FromNapiValue for OwnedBuffer {
    unsafe fn from_napi_value(env: napi::sys::napi_env, napi_val: napi::sys::napi_value) -> Result<Self> {
        let mut data = std::ptr::null_mut();
        let mut len = 0usize;
        napi::check_status!(
            unsafe { napi::sys::napi_get_buffer_info(env, napi_val, &mut data, &mut len) },
            "Expected a Buffer value"
        )?;
        if len == 0 || data.is_null() {
            return Ok(OwnedBuffer(Vec::new()));
        }
        Ok(OwnedBuffer(unsafe { std::slice::from_raw_parts(data as *const u8, len) }.to_vec()))
    }
}

impl ValidateNapiValue for OwnedBuffer {
    unsafe fn validate(env: napi::sys::napi_env, napi_val: napi::sys::napi_value) -> Result<napi::sys::napi_value> {
        let mut is_buffer = false;
        napi::check_status!(
            unsafe { napi::sys::napi_is_buffer(env, napi_val, &mut is_buffer) },
            "Failed to validate a Buffer"
        )?;
        if !is_buffer {
            return Err(Error::new(Status::InvalidArg, "Expected a Buffer value".to_owned()));
        }
        Ok(std::ptr::null_mut())
    }
}

/// The five flat tables for one file. See buffers.rs for the byte layout;
/// `src/extraction/kernel/layout.ts` is the TS mirror.
#[napi(object)]
pub struct ExtractBuffers {
    pub meta: OwnedBuffer,
    pub nodes: OwnedBuffer,
    pub edges: OwnedBuffer,
    pub refs: OwnedBuffer,
    pub arena: OwnedBuffer,
}

/// Wire-contract description — the TS loader verifies this against
/// src/types.ts before routing anything to the kernel, so an out-of-date
/// `.node` degrades to the wasm path instead of mis-decoding.
#[napi(object)]
pub struct ContractInfo {
    pub abi_version: u32,
    pub kernel_version: String,
    pub node_kinds: Vec<String>,
    pub edge_kinds: Vec<String>,
    /// Languages this binary can extract (routing is still TS-side policy).
    pub languages: Vec<String>,
    /// The document kinds this binary reads whole (`doc/mod.rs`, read by
    /// `extract_document`): template formats, apart from the languages, so a
    /// loader that knows none keeps every template file on the TypeScript path.
    pub documents: Vec<String>,
    /// The language ids a reference row's language byte indexes
    /// (`buffers::REF_LANGUAGE_IDS`, from 2): checked equal to the loader's.
    pub ref_languages: Vec<String>,
    /// The language ids whose `preParse` hook this binary applies itself
    /// (`preparse::PRE_PARSE`): for these the route hands
    /// `extract_file_as_written` the file's text as written, and for any
    /// other it applies the hook in TypeScript and hands `extract_file` the
    /// text it wrote, as before. Absent on a binary built before the hooks,
    /// which the route then hoists for every language.
    pub pre_parse: Vec<String>,
    /// The language ids whose whole file's CommonJS references
    /// (`commonJsRequireRefs`) this binary writes itself
    /// (`commonjs::COMMON_JS`): `extract_file_as_written` appends them to the
    /// walker's rows when its caller asks (its sixth argument), read from the
    /// text the reference reads them from, and the route reads none beside the
    /// tables for such a file. `extract_file`
    /// writes none: its `content` is the text a hook wrote, and it cannot
    /// know the text as written the reference reads a JavaScript file's
    /// references from, so for a file the route hoists (a binary that lists
    /// none, a language not listed) the route reads them as before. Absent on
    /// a binary built before this, which the route then treats so.
    pub common_js_requires: Vec<String>,
    /// The language ids whose methods a file's own macros define
    /// (`appendCppMacroMethods`, `cpp-macro-methods.ts`) this binary mints
    /// itself (`preparse::cpp_macro_methods`): `extract_file_as_written`
    /// appends them to the walker's rows when its caller asks (its seventh
    /// argument), and the route then does not run the TypeScript pass on that
    /// result. `extract_file` mints none. Absent on a binary built before
    /// this, for which the route runs the TypeScript pass as before.
    pub cpp_macro_methods: Vec<String>,
    /// The resolution functions this binary answers (`resolve::RESOLVE`), by
    /// the TypeScript reference's name, in the order `resolve_run` numbers
    /// them. Absent on a binary built before resolution, for which the route
    /// runs every reference function itself.
    pub resolve: Vec<String>,
    /// The members of `ResolutionContext` in the order the kernel numbers
    /// them in its callbacks (`resolve::context::MEMBERS`): the route checks
    /// them equal to its own table and routes nothing when they differ.
    pub resolve_members: Vec<String>,
    /// The TypeScript functions not ported yet that a ported one calls
    /// (`resolve::context::HELPERS`), numbered from `HELPER_BASE` in the callbacks.
    pub resolve_helpers: Vec<String>,
}

/// Grammar identity for the grammar-source-parity gate: the wasm grammar and
/// the native grammar must expose identical node-kind/field tables, or
/// kernel-vs-fallback routing would be non-deterministic.
#[napi(object)]
pub struct GrammarInfo {
    pub abi_version: u32,
    pub node_kind_count: u32,
    pub field_count: u32,
    pub node_kinds: Vec<String>,
    pub field_names: Vec<String>,
}

#[napi]
pub fn contract_info() -> ContractInfo {
    ContractInfo {
        abi_version: buffers::KERNEL_ABI_VERSION as u32,
        kernel_version: env!("CARGO_PKG_VERSION").to_string(),
        node_kinds: buffers::NODE_KINDS.iter().map(|s| s.to_string()).collect(),
        edge_kinds: buffers::EDGE_KINDS.iter().map(|s| s.to_string()).collect(),
        languages: langs::LANGUAGES.iter().map(|s| s.to_string()).collect(),
        documents: doc::DOCUMENTS.iter().map(|s| s.to_string()).collect(),
        ref_languages: buffers::REF_LANGUAGE_IDS.iter().map(|s| s.to_string()).collect(),
        pre_parse: preparse::PRE_PARSE.iter().map(|s| s.to_string()).collect(),
        common_js_requires: commonjs::COMMON_JS.iter().map(|s| s.to_string()).collect(),
        cpp_macro_methods: vec!["cpp".to_string()],
        resolve: resolve::RESOLVE.iter().map(|s| s.to_string()).collect(),
        resolve_members: resolve::context::MEMBERS.iter().map(|s| s.to_string()).collect(),
        resolve_helpers: resolve::context::HELPERS.iter().map(|s| s.to_string()).collect(),
    }
}

#[napi]
pub fn grammar_info(language: String) -> Option<GrammarInfo> {
    let lang = langs::grammar_for(&language)?;
    let node_kind_count = lang.node_kind_count();
    let field_count = lang.field_count();
    let node_kinds = (0..node_kind_count)
        .map(|i| lang.node_kind_for_id(i as u16).unwrap_or("").to_string())
        .collect();
    // Field ids are 1-based in tree-sitter.
    let field_names = (1..=field_count)
        .map(|i| lang.field_name_for_id(i as u16).unwrap_or("").to_string())
        .collect();
    Some(GrammarInfo {
        abi_version: lang.abi_version() as u32,
        node_kind_count: node_kind_count as u32,
        field_count: field_count as u32,
        node_kinds,
        field_names,
    })
}

/// One struct node's extent for the cFnPtr sweep (mirror of the TS caller's
/// `{ id, startLine, endLine }`, with `endLine ?? startLine` applied TS-side).
#[napi(object)]
pub struct CfnptrStructIn {
    pub id: String,
    pub start_line: u32,
    pub end_line: u32,
}

#[napi(object)]
pub struct CfnptrFileIn {
    /// RAW file text, exactly as the resolver's readFile returned it.
    pub text: String,
    pub structs: Vec<CfnptrStructIn>,
}

#[napi(object)]
pub struct CfnptrField {
    pub name: String,
    pub index: u32,
    pub ptr: bool,
    #[napi(js_name = "type")]
    pub ty: String,
}

#[napi(object)]
pub struct CfnptrStructOut {
    pub id: String,
    pub parsed: bool,
    pub fields: Vec<CfnptrField>,
}

/// The cFnPtr extraction-sweep facts for one file — see cfnptr.rs (and the
/// TS synthesizer's `FileFacts`) for field semantics.
#[napi(object)]
pub struct CfnptrFacts {
    pub fn_ptr_typedefs: Vec<String>,
    pub fn_type_typedefs: Vec<String>,
    pub structs: Vec<CfnptrStructOut>,
    pub inline_ptr: bool,
    pub inline_types: Vec<String>,
    pub inline_tags: Vec<String>,
    pub init_tokens: Vec<String>,
    pub array_elems: Vec<String>,
    pub alias_names: Vec<String>,
    pub d_pairs: Vec<String>,
    pub dispatch_fields: Vec<String>,
    pub array_dispatch_names: Vec<String>,
    pub includes: Vec<String>,
}

/// Batched cFnPtr extraction sweep (task #5 step 2): one call scans a batch
/// of files and returns their collected facts, amortizing the NAPI boundary.
/// Feature-detected by the TS loader — absent on older binaries, where the
/// synthesizer keeps its JS sweep.
///
/// A panic in the scan comes back as a thrown error (`panic_guard`) instead of
/// ending the process; the synthesizer (c-fnptr-synthesizer.ts) then warns once
/// and takes its JS sweep over every file.
#[napi]
pub fn cfnptr_scan_files(files: Vec<CfnptrFileIn>) -> Result<Vec<CfnptrFacts>> {
    panic_guard::catch(|| Ok(cfnptr_scan(files))).map_err(Error::from_reason)
}

fn cfnptr_scan(files: Vec<CfnptrFileIn>) -> Vec<CfnptrFacts> {
    files
        .into_iter()
        .map(|f| {
            let structs: Vec<cfnptr::StructExtent> = f
                .structs
                .into_iter()
                .map(|s| cfnptr::StructExtent { id: s.id, start_line: s.start_line, end_line: s.end_line })
                .collect();
            let facts = cfnptr::scan_file(&f.text, &structs);
            CfnptrFacts {
                fn_ptr_typedefs: facts.fn_ptr_typedefs,
                fn_type_typedefs: facts.fn_type_typedefs,
                structs: facts
                    .structs
                    .into_iter()
                    .map(|s| CfnptrStructOut {
                        id: s.id,
                        parsed: s.parsed,
                        fields: s
                            .fields
                            .into_iter()
                            .map(|fl| CfnptrField { name: fl.name, index: fl.index, ptr: fl.ptr, ty: fl.ty })
                            .collect(),
                    })
                    .collect(),
                inline_ptr: facts.inline_ptr,
                inline_types: facts.inline_types,
                inline_tags: facts.inline_tags,
                init_tokens: facts.init_tokens,
                array_elems: facts.array_elems,
                alias_names: facts.alias_names,
                d_pairs: facts.d_pairs,
                dispatch_fields: facts.dispatch_fields,
                array_dispatch_names: facts.array_dispatch_names,
                includes: facts.includes,
            }
        })
        .collect()
}

/// Debug/differential hook: the native `stripCommentsForRegex(text, 'c')`.
/// Exists so the strip differential oracle can pin the Rust stripper against
/// the TS reference directly.
#[napi]
pub fn cfnptr_strip_c(text: String) -> String {
    String::from_utf8_lossy(&cfnptr::strip_c(text.as_bytes())).into_owned()
}

/// `source_as_written`: the file's text before the language's preParse, passed
/// only when preParse changed it. Only the Pascal walker reads it (its
/// signatures read the source as written, `signatureAsWritten`); with it
/// absent every language extracts exactly as before.
#[napi]
pub fn extract_file(
    file_path: String,
    content: String,
    language: String,
    parse_budget_ms: Option<u32>,
    source_as_written: Option<String>,
) -> Result<ExtractBuffers> {
    // The whole walk runs under the stack guard (stack.rs, #1581): a file
    // nested deeply enough to overflow this thread's stack comes back as a
    // `defer:` error — the TS side's routine "take the wasm path" signal —
    // instead of a SIGSEGV that kills the entire indexer process. And its
    // parse is cancelled past `parse_budget_ms` (parse_budget.rs, #3274), a
    // `timeout:` error, instead of a thread that spins until the process dies.
    // The same guard holds the arena to a budget set by the source's length
    // (stack.rs): a long nested chain whose callee names grow with the square
    // of its depth defers instead of asking for more memory than there is.
    // And a panic anywhere in the walk is this file's error, not the end of
    // the process (panic_guard.rs).
    // A document (a template format) is read by `extract_document`, not here.
    let out = guarded(parse_budget_ms, content.len(), || match language.as_str() {
        "java" => java::extract(&file_path, &content),
        "python" => python::extract(&file_path, &content),
        "go" => go::extract(&file_path, &content),
        "c" | "cpp" => ccpp::extract(&file_path, &content, &language),
        "rust" => rustlang::extract(&file_path, &content),
        "csharp" => csharp::extract(&file_path, &content),
        "ruby" => ruby::extract(&file_path, &content),
        "php" => php::extract(&file_path, &content),
        "swift" => swift::extract(&file_path, &content),
        "kotlin" => kotlin::extract(&file_path, &content),
        "r" => rlang::extract(&file_path, &content),
        "lua" | "luau" => lua::extract(&file_path, &content, &language),
        "scala" => scala::extract(&file_path, &content),
        "dart" => dart::extract(&file_path, &content),
        "nix" => nix::extract(&file_path, &content),
        "vbnet" => vbnet::extract(&file_path, &content),
        "terraform" => terraform::extract(&file_path, &content),
        "arkts" => tsjs::extract(&file_path, &content, &language),
        "solidity" => solidity::extract(&file_path, &content),
        "erlang" => erlang::extract(&file_path, &content),
        "objc" => objc::extract(&file_path, &content),
        "pascal" => pascal::extract(&file_path, &content, source_as_written.as_deref()),
        "cobol" => cobol::extract(&file_path, &content),
        "cfscript" | "cfquery" => cfscript::extract(&file_path, &content, &language),
        _ => tsjs::extract(&file_path, &content, &language),
    })
    .map_err(Error::from_reason)?;
    Ok(ExtractBuffers {
        meta: out.meta.into(),
        nodes: out.nodes.into(),
        edges: out.edges.into(),
        refs: out.refs.into(),
        arena: out.arena.into(),
    })
}

/// Extract a file from its text AS WRITTEN: the kernel applies the
/// language's `preParse` hook itself (`preparse::apply`) and reads the text it
/// writes, as `TreeSitterExtractor.extract` does, reading a re-export's
/// statement from the text as written where TypeScript's hook says so
/// (`reExportAsWritten`), and every text from the text as written where
/// JavaScript's does (`readAsWritten`: the tree of the text it wrote). Only
/// for a language of `contract_info().pre_parse`: any other language is an
/// error (not a `defer:`), since the kernel cannot
/// know what that language's hook would write. `extract_file` keeps its
/// meaning: its `content` is the text the grammar parses, a hook already
/// applied by the caller. The same five buffers, under the same guards, the
/// arena's budget and the parse budget set by the text the hook wrote, as
/// `extract_file` given that text sets them; a panic in the hook is this
/// file's error.
///
/// `parse_budget_base_ms`: the base the route scales a file's parse budget
/// from (`resolveParseTimeoutMs`). Given, the budget is scaled here by the
/// length of the text the hook wrote, as the reference scales it
/// (`indexParseBudgetMs(parsed.length)`): C's hook can change the text's
/// length, and the step of the budget at every 100,000 units then falls
/// where the reference's does. A `timeout:` names the budget the parse ran
/// under. Absent (an older route), `parse_budget_ms` is used as it is.
///
/// `write_common_js_requires`: when the caller asks (for a language of
/// `contract_info().common_js_requires`) the buffers end with the file's
/// CommonJS references (`commonJsRequireRefs`), which `extract_file` never
/// writes. They are written on request, not by default: an older route calls
/// this export with four arguments and appends those references itself, so an
/// old call shape must keep meaning what it meant (with the rows by default it
/// would store each reference twice).
///
/// `mint_cpp_macro_methods`: when the caller asks (for a language of
/// `contract_info().cpp_macro_methods`) the buffers end with the methods the
/// file's own macros define (`appendCppMacroMethods`), node rows after the
/// walker's and their `contains` edges after its edges, which
/// `extract_file` never writes. On request, not by default, for the same
/// reason: an older route, and a caller reading a part of a file (an
/// Objective-C++ file's C++, which the reference never gives the pass), call
/// with fewer arguments.
#[napi]
pub fn extract_file_as_written(
    file_path: String,
    content: String,
    language: String,
    parse_budget_ms: Option<u32>,
    parse_budget_base_ms: Option<u32>,
    write_common_js_requires: Option<bool>,
    mint_cpp_macro_methods: Option<bool>,
) -> Result<ExtractBuffers> {
    let out = extract_as_written(
        &file_path,
        &content,
        &language,
        parse_budget_ms,
        parse_budget_base_ms,
        write_common_js_requires == Some(true),
        mint_cpp_macro_methods == Some(true),
    )
    .map_err(Error::from_reason)?;
    Ok(ExtractBuffers {
        meta: out.meta.into(),
        nodes: out.nodes.into(),
        edges: out.edges.into(),
        refs: out.refs.into(),
        arena: out.arena.into(),
    })
}

/// `resolveParseBudgetMs(baseMs, contentLength)` (parse-budget.ts): the base,
/// and 10,000 ms more for each whole 100,000 units, held to the larger of
/// the base and 20,000 ms.
pub fn scaled_parse_budget_ms(base_ms: u32, content_length: usize) -> u32 {
    let steps = (content_length / 100_000) as u64;
    let scaled = u64::from(base_ms) + steps * 10_000;
    scaled.min(u64::from(base_ms.max(20_000))) as u32
}

/// A text's length in UTF-16 code units (`string.length`).
fn utf16_len(text: &str) -> usize {
    if text.is_ascii() {
        text.len()
    } else {
        text.chars().map(char::len_utf16).sum()
    }
}

/// Test support: `scaled_parse_budget_ms`, to pin it against the route's
/// `resolveParseBudgetMs`.
#[napi]
pub fn debug_scaled_parse_budget(base_ms: u32, content_length: u32) -> u32 {
    scaled_parse_budget_ms(base_ms, content_length as usize)
}

/// [`extract_file_as_written`]'s work, the buffers as bytes: the hook, the
/// walk under the budget of the text the hook wrote, and the CommonJS
/// references when `write_requires` (the caller asked), and the methods a C++
/// file's own macros define when `mint_macro_methods` (the caller asked).
fn extract_as_written(
    file_path: &str,
    content: &str,
    language: &str,
    parse_budget_ms: Option<u32>,
    parse_budget_base_ms: Option<u32>,
    write_requires: bool,
    mint_macro_methods: bool,
) -> std::result::Result<buffers::EmitOut, String> {
    let prepared = panic_guard::catch(|| preparse::apply(language, file_path, content))?;
    let text = prepared.text.as_deref().unwrap_or(content);
    let written = prepared.re_exports_as_written.then_some(content);
    // A hook can change the text's length (VB.NET and COBOL make it longer; C's can make it
    // shorter or longer, by two faults of the reference): the parse runs under the budget the
    // reference gives the text the hook wrote, which a timeout's message names. A route that
    // passes the budget's base has it scaled by that text's length, the reference's own rule
    // (`scaled_parse_budget_ms`); for a route that passes none, the budget it passed is moved
    // by the steps the text gained (`preparse::rewritten_budget`).
    let budget = match parse_budget_base_ms {
        Some(base) => Some(scaled_parse_budget_ms(base, utf16_len(text))),
        None => preparse::rewritten_budget(parse_budget_ms, content, prepared.text.as_deref()),
    };
    let walk = || match language {
        "csharp" => csharp::extract(file_path, text),
        "kotlin" => kotlin::extract(file_path, text),
        // Signatures read the text as written (`signatureAsWritten`) where the hook changed it.
        "pascal" => pascal::extract(file_path, text, prepared.text.is_some().then_some(content)),
        "php" => php::extract(file_path, text),
        "swift" => swift::extract(file_path, text),
        "vbnet" => vbnet::extract(file_path, text),
        "cobol" => cobol::extract(file_path, text),
        "c" => ccpp::extract(file_path, text, "c"),
        // `readAsWritten`: the tree of the text the hook wrote, every text read from the file's own.
        "javascript" | "jsx" => tsjs::extract_as_written(file_path, text, content, language),
        "cpp" => ccpp::extract(file_path, text, "cpp"),
        "objc" => objc::extract(file_path, text),
        _ => tsjs::extract_with(file_path, text, language, written),
    };
    // The file's CommonJS references after the walker's rows (`commonjs`),
    // under the same guards, read from `this.source` as the reference reads
    // them: the text as written for a language that reads as written, the
    // text the hook wrote for any other.
    let requires = if preparse::reads_as_written(language) { content } else { text };
    guarded(budget, text.len(), || {
        let mut out = walk()?;
        if write_requires {
            commonjs::append_file_requires(&mut out, requires, language);
        }
        // The methods a C++ file's own macros define (`appendCppMacroMethods`),
        // after the walker's rows: read from the text as written, the scopes
        // from the text the hook wrote, as the reference reads them.
        if mint_macro_methods && language == "cpp" {
            preparse::cpp_macro_methods::append(&mut out, file_path, content, text)?;
        }
        Ok(out)
    })
}

/// Test support: `language`'s `preParse` hook alone on `text` at
/// `file_path`, as `extract_file_as_written` applies it: the text the kernel
/// would parse, `null` for the text as it is, or the hook's error (a
/// `defer:`, or a language this binary applies no hook for).
#[napi]
pub fn debug_pre_parse(language: String, file_path: String, text: String) -> Result<Option<String>> {
    let prepared = panic_guard::catch(|| preparse::apply(&language, &file_path, &text)).map_err(Error::from_reason)?;
    Ok(prepared.text)
}

/// Test support: the milliseconds one application of `language`'s hook to
/// `text` takes inside the kernel (`preparse::apply`, the conversions to and
/// from code units included, the crossing of N-API not), the least of
/// `repeat` runs: the speed of the hook alone.
#[napi]
pub fn debug_pre_parse_time(language: String, file_path: String, text: String, repeat: u32) -> Result<f64> {
    panic_guard::catch(|| {
        let mut best = f64::INFINITY;
        for _ in 0..repeat.max(1) {
            let t0 = std::time::Instant::now();
            let out = preparse::apply(&language, &file_path, &text)?;
            std::hint::black_box(&out.text);
            best = best.min(t0.elapsed().as_secs_f64() * 1000.0);
        }
        Ok(best)
    })
    .map_err(Error::from_reason)
}

/// Test support: the milliseconds one pass of C's hook takes alone
/// (`preparse::c::time_step`), the least of `repeat` runs: the speed of a
/// pass against its TypeScript function. `cpp_macro_methods`: the C++
/// macro-method pass alone, its first test included, `arg` the path, a NUL
/// and the text C++'s hook wrote.
#[napi]
pub fn debug_pre_parse_step_time(name: String, text: String, arg: String, repeat: u32) -> Result<f64> {
    // The C++ macro-method pass alone (`arg` the path, then a NUL and the text
    // C++'s hook wrote): the milliseconds and the methods it mints.
    if name == "cpp_macro_methods" {
        return panic_guard::catch(|| {
            let (path, parsed) = arg.split_once('\0').unwrap_or((arg.as_str(), text.as_str()));
            preparse::cpp_macro_methods::time(path, &text, parsed, repeat).map(|t| t[0])
        })
        .map_err(Error::from_reason);
    }
    // C++'s own passes by C++'s, the rest (C's, and what C++ shares with C) by C's.
    if preparse::cpp::STEPS.contains(&name.as_str()) {
        return panic_guard::catch(|| preparse::cpp::time_step(&name, &text, &arg, repeat)).map_err(Error::from_reason);
    }
    panic_guard::catch(|| preparse::c::time_step(&name, &text, &arg, repeat)).map_err(Error::from_reason)
}

/// Test support: the milliseconds the kernel's pass over a whole file's
/// CommonJS references takes (`commonjs::append_file_requires` without its
/// buffers: the first test, the conversion to code units, the comment
/// stripper and the scan), the least of `repeat` runs, and how many it found:
/// the speed of the pass alone, against `commonJsRequireRefs`.
#[napi]
pub fn debug_common_js_requires_time(language: String, text: String, repeat: u32) -> Result<Vec<f64>> {
    panic_guard::catch(|| {
        let mut best = f64::INFINITY;
        let mut found = 0;
        for _ in 0..repeat.max(1) {
            let t0 = std::time::Instant::now();
            let refs = if commonjs::COMMON_JS.contains(&language.as_str()) && commonjs::may_require(&text) {
                commonjs::require_refs(&preparse::units_of(&text))
            } else {
                Vec::new()
            };
            std::hint::black_box(&refs);
            best = best.min(t0.elapsed().as_secs_f64() * 1000.0);
            found = refs.len();
        }
        Ok(vec![best, found as f64])
    })
    .map_err(Error::from_reason)
}

/// Test support: one named function of a hook alone (`preparse::debug_step`):
/// `name` the reference function's in snake case (`blank_flow_syntax`,
/// `blank_export_type_star`, `blanks_export_type_star`,
/// `blank_variance_annotations`, `has_flow_pragma`, the hints,
/// `blank_csharp_preprocessor_directives`, `may_change`), `arg` its second
/// argument (a path). A text as a JSON string, a test as `true` / `false`.
/// Pascal's functions by their names too (`preparse::pascal::debug_step`).
/// PHP, Swift, VB.NET and COBOL: `php_code_only`,
/// `php_brace_offsets_as_brackets`, `join_swift_composition_continuations`,
/// `composition_head` and `composition_continuation` (on one line),
/// `ensure_trailing_newline`, `cobol_deciding_line` (and `_bytes`: the line
/// and its indent, or null), `terminate_sql_includes`.
/// JavaScript's: `rename_reserved_jsx_names`, `reserved_jsx_name_spans`
/// (`null` when the reading stopped), `may_hold_jsx`, `ends_on_value` (`arg`
/// `from to carried`), `read_jsx_name` (`arg` the offset), and the first two
/// on the bytes of an all-ASCII text (`_bytes`).
/// The C++ macro-method pass's functions (`preparse::cpp_macro_methods::STEPS`),
/// `cpp_macro_methods` among them: `cppMacroMethods` on the nodes `arg` names.
#[napi]
pub fn debug_pre_parse_step(name: String, text: String, arg: String) -> Result<String> {
    panic_guard::catch(|| preparse::debug_step(&name, &text, &arg)).map_err(Error::from_reason)
}

/// Read a whole document (doc/mod.rs): a file of a template format, named by
/// its kind (`contract_info().documents`), with the file's language, the tag
/// the caller decodes the result with (`svelte` for a Svelte component; a
/// kind and a language are two things: a Delphi form is kind `dfm` in a
/// `pascal` file). The same five buffers as `extract_file`, under the same
/// guards, the whole document at once: the markup scan, every part's walk and
/// the fold. A document the kernel cannot be sure to read as the reference
/// does is a `defer:` error, and the format's TypeScript extractor reads it.
#[napi]
pub fn extract_document(
    file_path: String,
    content: String,
    kind: String,
    language: String,
    parse_budget_ms: Option<u32>,
) -> Result<ExtractBuffers> {
    let out = guarded(parse_budget_ms, content.len(), || doc::extract(&file_path, &content, &kind, &language))
        .map_err(Error::from_reason)?;
    Ok(ExtractBuffers {
        meta: out.meta.into(),
        nodes: out.nodes.into(),
        edges: out.edges.into(),
        refs: out.refs.into(),
        arena: out.arena.into(),
    })
}

/// One extraction as `extract_file` runs it: under the panic guard, the
/// parse deadline, the stack guard and the arena budget.
fn guarded<T>(
    parse_budget_ms: Option<u32>,
    source_len: usize,
    f: impl FnOnce() -> std::result::Result<T, String>,
) -> std::result::Result<T, String> {
    panic_guard::catch(|| parse_budget::with_budget(parse_budget_ms, || stack::run_guarded(source_len, f)))
}

/// Test support: one part of a document read alone (`doc/parts.rs`), as
/// `new TreeSitterExtractor(filePath, content, language).extract()` returns
/// it, under `extract_file`'s guards: the same five buffers, or the `defer:`
/// error that would defer the document holding it.
#[napi]
pub fn debug_part(file_path: String, content: String, language: String, parse_budget_ms: Option<u32>) -> Result<ExtractBuffers> {
    let out = guarded(parse_budget_ms, content.len(), || doc::extract_part(&file_path, &content, &language))
        .map_err(Error::from_reason)?;
    Ok(ExtractBuffers {
        meta: out.meta.into(),
        nodes: out.nodes.into(),
        edges: out.edges.into(),
        refs: out.refs.into(),
        arena: out.arena.into(),
    })
}

/// Test support: one scanner of a document's text as JSON (`doc::debug`):
/// `op` names the function of `src/extraction/sfc-script.ts` (or a part's
/// hook test) it ports, `arg` its second argument (for the hook test, the
/// part's language, a newline, and the document's path).
#[napi]
pub fn debug_document(op: String, content: String, arg: String) -> Result<String> {
    panic_guard::catch(|| doc::debug(&op, &content, &arg)).map_err(Error::from_reason)
}

/// Test support: an Objective-C++ file read as a document of kind `objcpp`
/// (`doc/objcpp.rs`) with each of its reads answered by the next of `reads`,
/// in order, whatever text the read is given: the merge alone, given its
/// reads' results, under `extract_file`'s guards.
#[napi]
pub fn debug_objcpp_reads(file_path: String, content: String, reads: Vec<ExtractBuffers>) -> Result<ExtractBuffers> {
    let reads = reads
        .into_iter()
        .map(|b| buffers::EmitOut { meta: b.meta.to_vec(), nodes: b.nodes.to_vec(), edges: b.edges.to_vec(), refs: b.refs.to_vec(), arena: b.arena.to_vec() })
        .collect();
    let out = guarded(None, content.len(), || doc::objcpp::debug_reads(&file_path, &content, reads)).map_err(Error::from_reason)?;
    Ok(ExtractBuffers {
        meta: out.meta.into(),
        nodes: out.nodes.into(),
        edges: out.edges.into(),
        refs: out.refs.into(),
        arena: out.arena.into(),
    })
}

/// Test support: a panic raised inside a document's read (after its scan,
/// its parts and its fold have run on `content` as a Svelte component), under
/// `extract_file`'s guards, so a test can show a document's panic is that
/// file's error and the next file is read.
#[napi]
pub fn debug_document_panic(content: String, parse_budget_ms: Option<u32>) -> Result<()> {
    guarded(parse_budget_ms, content.len(), || -> std::result::Result<(), String> {
        doc::extract("panic.svelte", &content, "svelte", "svelte")?;
        panic!("a panic inside a document")
    })
    .map_err(Error::from_reason)
}

/// Test support: a real panic (`kind` 0 to 3, see `panic_guard::provoke`)
/// raised inside the same guards `extract_file` runs a walker under, so a
/// test can show the process lives and the next file extracts.
#[napi]
pub fn debug_panic(kind: u32, parse_budget_ms: Option<u32>) -> Result<()> {
    guarded(parse_budget_ms, 0, || panic_guard::provoke(kind)).map_err(Error::from_reason)
}

/// Test support: the native tree of `content` (`tree::dump`'s format, which
/// is web-tree-sitter's cursor's), parsed as `encoding` "utf8" or "utf16"
/// (read through the walkers' node wrapper), "utf16-raw" (columns straight
/// from tree-sitter), or "policy": the way `extract_file` parses it (the
/// language's policy; a tree that would defer comes back as the `defer:` error).
#[napi]
pub fn debug_tree(language: String, content: String, encoding: String, parse_budget_ms: Option<u32>) -> Result<String> {
    let grammar = langs::grammar_for(&language).ok_or_else(|| Error::from_reason(format!("no grammar for {language}")))?;
    guarded(parse_budget_ms, content.len(), || {
        let mut parser = tree::Parser::new();
        parser.set_language(&grammar).map_err(|e| e.to_string())?;
        let tree = match encoding.as_str() {
            "utf8" => tree::parse_utf8(&mut parser, &content)?,
            "utf16" | "utf16-raw" => tree::reparse_utf16(&mut parser, &content)?,
            "policy" => tree::parse(&mut parser, &content, &language)?,
            other => return Err(format!("unknown encoding {other}")),
        };
        Ok(tree::dump(&tree, &content, encoding == "utf16-raw"))
    })
    .map_err(Error::from_reason)
}

/// Test support: set (`policy` "defer", "ascii" or "all") or clear (absent)
/// the error-tree policy of `language` for extractions on the calling thread
/// only, so a test can exercise a policy no language ships with. Returns the
/// policy in force afterwards.
#[napi]
pub fn debug_set_error_tree_policy(language: String, policy: Option<String>) -> Result<String> {
    let p = match policy.as_deref() {
        None => None,
        Some("defer") => Some(tree::Policy::Defer),
        Some("ascii") => Some(tree::Policy::Ascii),
        Some("all") => Some(tree::Policy::All),
        Some(other) => return Err(Error::from_reason(format!("unknown policy {other}"))),
    };
    tree::set_policy_override(&language, p);
    Ok(debug_error_tree_policy(language))
}

/// Test support: set (`first` "utf8" or "utf16") or clear (absent) the first
/// parse of `language` (`tree::first_parse_for`: under policy `All`, UTF-8
/// first or UTF-16 only) for extractions on the calling thread only, so a
/// test or a benchmark runs either on one build. Returns the first parse in
/// force afterwards.
#[napi]
pub fn debug_set_first_parse(language: String, first: Option<String>) -> Result<String> {
    let f = match first.as_deref() {
        None => None,
        Some("utf8") => Some(tree::FirstParse::Utf8),
        Some("utf16") => Some(tree::FirstParse::Utf16),
        Some(other) => return Err(Error::from_reason(format!("unknown first parse {other}"))),
    };
    tree::set_first_parse_override(&language, f);
    Ok(debug_first_parse(language))
}

/// Test support: the first parse of `language` on the calling thread ("utf8"
/// or "utf16"; only a language on policy `All` makes a UTF-16 one first).
#[napi]
pub fn debug_first_parse(language: String) -> String {
    match tree::first_parse_for(&language) {
        tree::FirstParse::Utf8 => "utf8",
        tree::FirstParse::Utf16 => "utf16",
    }
    .to_string()
}

/// Test support: the error-tree policy of `language` on the calling thread
/// ("defer", "ascii" or "all").
#[napi]
pub fn debug_error_tree_policy(language: String) -> String {
    match tree::policy_for(&language) {
        tree::Policy::Defer => "defer",
        tree::Policy::Ascii => "ascii",
        tree::Policy::All => "all",
    }
    .to_string()
}

/// A new session or view id, unique in the process (`resolve::js_context::new_id`).
#[napi]
pub fn resolve_new_id() -> u32 {
    resolve::js_context::new_id()
}

/// Hand over the reference the next `resolve_run` calls of a session are for
/// (`resolveOne`'s, or the one a routed function was called with): once per
/// reference, not per function. `session` is an id `resolve_new_id` gave.
/// Returns the hand-over's serial, which each `resolve_run` names; the
/// reference stays the session's current one until the next `resolve_begin`.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn resolve_begin(
    session: u32,
    from_node_id: String,
    reference_name: String,
    reference_kind: String,
    line: f64,
    column: f64,
    file_path: String,
    language: String,
    candidates: Option<Vec<String>>,
    row_id: Option<f64>,
    name_tail: Option<String>,
) -> u32 {
    let r = resolve::outcome::Ref {
        from_node_id,
        reference_name,
        reference_kind,
        line,
        column,
        file_path,
        language,
        candidates,
        row_id,
        name_tail,
    };
    resolve::js_context::with_session(session, |s| {
        let serial = s.current.as_ref().map_or(1, |c| c.0.wrapping_add(1));
        s.current = Some((serial, std::rc::Rc::new(r)));
        serial
    })
}

/// Run the ported function `RESOLVE[id]` for the session's current reference,
/// the hand-over `serial` (else a defer: the session's reference is another's,
/// or the thread no longer holds it), reading the graph through `host` (the
/// route's callback into the context the reference would read: `view` is the
/// id of that context object, `text_view` the id its text members are kept
/// under, `presence` the bit set of the members it has). `keeps`: whether the
/// session keeps answers (a resolver's) or is answered by callbacks alone.
/// `epoch` and `generation` are the resolver's: an answer the kernel kept is
/// never used past either (see `resolve::js_context`). The answer is the
/// record of `resolve::outcome`; a defer when the kernel cannot answer
/// exactly. A panic is an error.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn resolve_run(
    env: Env,
    session: u32,
    serial: u32,
    keeps: bool,
    view: u32,
    text_view: u32,
    epoch: u32,
    generation: u32,
    presence: f64,
    id: u32,
    host: resolve::js_context::HostFn<'_>,
) -> Result<OwnedBuffer> {
    if keeps {
        resolve::js_context::enter(session, epoch, generation);
    }
    let current = resolve::js_context::with_session(session, |s| s.current.as_ref().filter(|c| c.0 == serial).map(|c| c.1.clone()));
    let Some(current) = current else {
        return Ok(resolve::outcome::encode(&resolve::outcome::Outcome::Defer("the session holds no such hand-over".into()), &[]).into());
    };
    let ctx = resolve::js_context::JsContext::new(&env, &host, session, keeps, view, text_view, presence as u64, current.clone());
    // The import memos' journal (import_path.rs `Journal`): a run that defers
    // or fails stores nothing (the reference, asked next, reads and notes for itself).
    if keeps {
        resolve::js_context::memo_mark(session);
    }
    let outcome = resolve::guarded_run(id, &current, &ctx);
    let outcome = match (outcome, ctx.deferred()) {
        (Err(e), _) => {
            if keeps {
                resolve::js_context::memo_rollback(session, view);
            }
            return Err(Error::from_reason(e));
        }
        (Ok(_), Some(why)) => resolve::outcome::Outcome::Defer(why),
        (Ok(o), None) => o,
    };
    if keeps {
        if matches!(outcome, resolve::outcome::Outcome::Defer(_)) {
            resolve::js_context::memo_rollback(session, view);
            // The seam gates' memos of the view too (resolveSwiftTypePathCall fills them).
            resolve::js_context::seam_rollback(session, view);
        } else {
            resolve::js_context::memo_commit(session);
        }
    }
    let mut record = resolve::outcome::encode(&outcome, &[]);
    // The effects a port returned (a ported caller of resolveImportPath's
    // `noteModuleConfigFile`), after the writes, only when there are some: a
    // u32 count, each a member's index (u8) and its argument (u32 + UTF-8).
    let effects = ctx.effects.borrow();
    if !effects.is_empty() && !matches!(outcome, resolve::outcome::Outcome::Defer(_)) {
        record.extend_from_slice(&(effects.len() as u32).to_le_bytes());
        for (m, arg) in effects.iter() {
            record.push(*m as u8);
            record.extend_from_slice(&(arg.len() as u32).to_le_bytes());
            record.extend_from_slice(arg.as_bytes());
        }
    }
    Ok(record.into())
}

/// Run the string-form function `RESOLVE[id]` (`resolve::STRING_FORM`: a
/// function of up to three strings and a context that answers a string or
/// null) on `a`, `b`, `c`, reading the graph through `host` as `resolve_run`
/// does (no reference is handed over). The answer's record is
/// `resolve::encode_strings`: a string, null or a defer, then the effects the
/// port returned for the route to perform (on) or compare (check).
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn resolve_run_strings(
    env: Env,
    session: u32,
    keeps: bool,
    view: u32,
    text_view: u32,
    epoch: u32,
    generation: u32,
    presence: f64,
    id: u32,
    a: String,
    b: String,
    c: String,
    host: resolve::js_context::HostFn<'_>,
) -> Result<OwnedBuffer> {
    if keeps {
        resolve::js_context::enter(session, epoch, generation);
    }
    let current = std::rc::Rc::new(resolve::outcome::Ref::new("", "", "calls", 1.0, 0.0, "", "unknown"));
    let ctx = resolve::js_context::JsContext::new(&env, &host, session, keeps, view, text_view, presence as u64, current);
    if keeps {
        resolve::js_context::memo_mark(session);
    }
    let outcome = resolve::guarded_run_strings(id, &a, &b, &c, &ctx);
    let outcome = match (outcome, ctx.deferred()) {
        (Err(e), _) => {
            if keeps {
                resolve::js_context::memo_rollback(session, view);
            }
            return Err(Error::from_reason(e));
        }
        (Ok(_), Some(why)) => resolve::StringOutcome::Defer(why),
        (Ok(o), None) => o,
    };
    if keeps {
        if matches!(outcome, resolve::StringOutcome::Defer(_)) {
            resolve::js_context::memo_rollback(session, view);
        } else {
            resolve::js_context::memo_commit(session);
        }
    }
    let effects = ctx.effects.borrow();
    Ok(resolve::encode_strings(&outcome, &effects).into())
}

// ---------------------------------------------------------------------------
// The gate form: a function of the result another step resolved
// ---------------------------------------------------------------------------

/// Run the gate `RESOLVE[id]` (`resolve::GATE_FORM`) on the result the route
/// hands over (`target_node_id`, `confidence`, `resolved_by`: what a gate
/// reads of it) for the session's current reference, the hand-over `serial`,
/// reading the graph through `host` as `resolve_run` does. The answer is the
/// record of `resolve::seam_gates::encode_gate` (keep, null, retarget or a
/// defer), then the effects the port returned, as `resolve_run`'s record ends.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn resolve_run_gate(
    env: Env,
    session: u32,
    serial: u32,
    keeps: bool,
    view: u32,
    text_view: u32,
    epoch: u32,
    generation: u32,
    presence: f64,
    id: u32,
    target_node_id: String,
    confidence: f64,
    resolved_by: String,
    host: resolve::js_context::HostFn<'_>,
) -> Result<OwnedBuffer> {
    use resolve::seam_gates::{encode_gate, GateInput, GateOutcome};
    if keeps {
        resolve::js_context::enter(session, epoch, generation);
    }
    let current = resolve::js_context::with_session(session, |s| s.current.as_ref().filter(|c| c.0 == serial).map(|c| c.1.clone()));
    let Some(current) = current else {
        return Ok(encode_gate(&GateOutcome::Defer("the session holds no such hand-over".into())).into());
    };
    let ctx = resolve::js_context::JsContext::new(&env, &host, session, keeps, view, text_view, presence as u64, current.clone());
    if keeps {
        resolve::js_context::memo_mark(session);
    }
    let input = GateInput { target_node_id, confidence, resolved_by };
    let outcome = resolve::guarded_run_gate(id, &input, &current, &ctx);
    let outcome = match (outcome, ctx.deferred()) {
        (Err(e), _) => {
            if keeps {
                resolve::js_context::memo_rollback(session, view);
                resolve::js_context::seam_rollback(session, view);
            }
            return Err(Error::from_reason(e));
        }
        (Ok(_), Some(why)) => GateOutcome::Defer(why),
        (Ok(o), None) => o,
    };
    let deferred = matches!(outcome, GateOutcome::Defer(_));
    if keeps {
        if deferred {
            resolve::js_context::memo_rollback(session, view);
            resolve::js_context::seam_rollback(session, view);
        } else {
            resolve::js_context::memo_commit(session);
        }
    }
    let mut record = encode_gate(&outcome);
    let effects = ctx.effects.borrow();
    if !effects.is_empty() && !deferred {
        record.extend_from_slice(&(effects.len() as u32).to_le_bytes());
        for (m, arg) in effects.iter() {
            record.push(*m as u8);
            record.extend_from_slice(&(arg.len() as u32).to_le_bytes());
            record.extend_from_slice(arg.as_bytes());
        }
    }
    Ok(record.into())
}

/// The reference dropped one gate module's memos of a context object
/// (`clearTypeParameterMemos`, `clearPythonOverloadMemos`,
/// `clearSwiftTypeVisibility`; `mask` the `seam_gates::DROP_*` bits): the
/// kernel's of that view go too.
#[napi]
pub fn resolve_drop_seam_memos(session: u32, view: u32, mask: u32) {
    resolve::js_context::drop_seam_memos(session, view, mask);
}

/// The resolver let go of every view of a session but its own context: their seam memos go.
#[napi]
pub fn resolve_drop_seam_memos_except(session: u32, keep_view: u32) {
    resolve::js_context::drop_seam_memos_except(session, keep_view);
}

/// Test support: the entries of each view's seam memos, as JSON `[[view, [typeParameters, python, swift]], …]`.
#[napi]
pub fn debug_resolve_seam_memo_sizes(session: u32) -> String {
    let parts: Vec<String> = resolve::js_context::seam_memo_sizes(session).iter().map(|(v, s)| format!("[{v},[{},{},{}]]", s[0], s[1], s[2])).collect();
    format!("[{}]", parts.join(","))
}

/// Test support: the gate `RESOLVE[id]` on a context given as data, for a
/// list of calls on that one context (its memos kept from one to the next, as
/// one context object keeps them): `calls` is `[[reference, result], …]`, a
/// result `{"targetNodeId", "confidence", "resolvedBy"}`. The answers as JSON:
/// `{"keep":true}`, `null`, `{"targetNodeId", ["confidence"], ["resolvedBy"]}` or `{"defer": why}`.
#[napi]
pub fn debug_resolve_gate_on_data(id: u32, calls: String, context: String) -> Result<String> {
    use resolve::json::Json;
    use resolve::seam_gates::GateOutcome;
    let run = || -> std::result::Result<String, String> {
        let ctx = resolve::data_context::DataContext::from_json(&resolve::json::parse(&context)?)?;
        let calls = resolve::json::parse(&calls)?;
        let mut out = Vec::new();
        for call in calls.as_arr().ok_or("calls: a list")? {
            let c = call.as_arr().ok_or("a call: a list")?;
            let r = resolve::data_context::ref_from_json(&c[0])?;
            let j = &c[1];
            let input = resolve::seam_gates::GateInput {
                target_node_id: j.get("targetNodeId").and_then(Json::as_str).ok_or("no targetNodeId")?.to_string(),
                confidence: j.get("confidence").and_then(Json::as_f64).ok_or("no confidence")?,
                resolved_by: j.get("resolvedBy").and_then(Json::as_str).ok_or("no resolvedBy")?.to_string(),
            };
            out.push(match resolve::guarded_run_gate(id, &input, &r, &ctx)? {
                GateOutcome::Keep => "{\"keep\":true}".to_string(),
                GateOutcome::Null => "null".to_string(),
                GateOutcome::Defer(why) => format!("{{\"defer\":{}}}", Json::Str(why).to_text()),
                GateOutcome::Retarget { target_node_id, confidence, resolved_by } => {
                    let mut f = vec![format!("\"targetNodeId\":{}", Json::Str(target_node_id).to_text())];
                    if let Some(c) = confidence {
                        f.push(format!("\"confidence\":{}", resolve::json::number_text(c)));
                    }
                    if let Some(b) = resolved_by {
                        f.push(format!("\"resolvedBy\":\"{b}\""));
                    }
                    format!("{{{}}}", f.join(","))
                }
            });
        }
        Ok(format!("[{}]", out.join(",")))
    };
    panic_guard::catch(run).map_err(Error::from_reason)
}

/// Test support: the seam gates' leaves on a context given as data, one
/// context for every node (its memos live across them): `name` is
/// `swiftExtendedConformances` (a list of names), `isSwiftExtension` (a
/// boolean) or `typeParametersInScope` (the names in the order first seen);
/// `ids` a JSON list of node ids. An id the context does not know answers null.
#[napi]
pub fn debug_resolve_leaf_on_data(name: String, ids: String, context: String) -> Result<String> {
    use resolve::context::Context;
    use resolve::json::Json;
    use resolve::strip::json_units;
    let run = || -> std::result::Result<String, String> {
        let ctx = resolve::data_context::DataContext::from_json(&resolve::json::parse(&context)?)?;
        let ids = resolve::json::parse(&ids)?;
        let mut out = Vec::new();
        for id in ids.as_arr().ok_or("ids: a list")? {
            let id = id.as_str().ok_or("an id: a string")?;
            let Some(Some(node)) = ctx.get_node_by_id(id) else {
                out.push("null".to_string());
                continue;
            };
            out.push(match name.as_str() {
                "swiftExtendedConformances" => {
                    let names = resolve::swift_type_visibility::swift_extended_conformances(&node, &ctx);
                    format!("[{}]", names.iter().map(|n| Json::Str(n.clone()).to_text()).collect::<Vec<_>>().join(","))
                }
                "isSwiftExtension" => resolve::swift_type_visibility::is_swift_extension(&node, &ctx).to_string(),
                "typeParametersInScope" => {
                    let names = resolve::type_parameters::type_parameters_in_scope(&node, &ctx);
                    format!("[{}]", names.iter().map(|n| json_units(n)).collect::<Vec<_>>().join(","))
                }
                other => return Err(format!("no leaf {other}")),
            });
        }
        Ok(format!("[{}]", out.join(",")))
    };
    panic_guard::catch(run).map_err(Error::from_reason)
}

/// Test support: how often each branch of the seam gates answered on this
/// thread, as JSON `{"function:branch": n}` (`reset`: start again).
#[napi]
pub fn debug_resolve_seam_branches(reset: bool) -> String {
    resolve::seam_gates::branch_counts(reset)
}

/// Count the seam gates' branches on the calling thread from now (`on`), or stop
/// (off by default: the proof and the counts file ask for it).
#[napi]
pub fn resolve_seam_branch_counting(on: bool) {
    resolve::seam_gates::set_branch_counting(on);
}

/// Test support: a new override filter (`overrideFilter(context)`, override_parameters.rs), its id.
#[napi]
pub fn debug_resolve_override_filter_new() -> u32 {
    resolve::override_parameters::debug_filter_new()
}

/// Test support: one call of a filter, reading through `host` (a context no
/// resolver made: nothing kept but the filter's own maps). `nodes` is a packed
/// list (`writeNodes`): the base, then the methods. The answer: the places of
/// the methods kept, as JSON.
#[napi]
pub fn debug_resolve_override_filter_call(env: Env, id: u32, presence: f64, nodes: Buffer, host: resolve::js_context::HostFn<'_>) -> Result<String> {
    let list = resolve::node::decode_nodes(&nodes).map_err(Error::from_reason)?;
    let current = std::rc::Rc::new(resolve::outcome::Ref::new("", "", "calls", 1.0, 0.0, "", "unknown"));
    let ctx = resolve::js_context::JsContext::new(&env, &host, 0, false, 0, 0, presence as u64, current);
    let out = panic_guard::catch(|| resolve::override_parameters::debug_filter_call(id, &ctx, &list)).map_err(Error::from_reason)?;
    if let Some(why) = ctx.deferred() {
        return Err(Error::from_reason(format!("deferred: {why}")));
    }
    Ok(format!("[{}]", out.iter().map(|k| k.to_string()).collect::<Vec<_>>().join(",")))
}

/// Test support: drop a filter; how many entries its maps held, `[types, scopes]`.
#[napi]
pub fn debug_resolve_override_filter_drop(id: u32) -> Vec<u32> {
    let [a, b] = resolve::override_parameters::debug_filter_drop(id);
    vec![a as u32, b as u32]
}

/// Test support: one filter on a context given as data, for a list of calls
/// (`[[baseId, [methodId, …]], …]`, nodes by id): the places kept per call, as JSON.
#[napi]
pub fn debug_resolve_override_filter_on_data(context: String, calls: String) -> Result<String> {
    let run = || -> std::result::Result<String, String> {
        let ctx = resolve::data_context::DataContext::from_json(&resolve::json::parse(&context)?)?;
        let calls = resolve::json::parse(&calls)?;
        let by_id: std::collections::HashMap<&str, &std::rc::Rc<resolve::node::Node>> = ctx.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        let mut filter = resolve::override_parameters::OverrideFilter::new();
        let mut out = Vec::new();
        for call in calls.as_arr().ok_or("calls: a list")? {
            let c = call.as_arr().ok_or("a call: a list")?;
            let base = by_id.get(c[0].as_str().ok_or("a base id")?).ok_or("an unknown base")?;
            let methods: Vec<std::rc::Rc<resolve::node::Node>> = c[1]
                .as_arr()
                .ok_or("methods: a list")?
                .iter()
                .map(|m| m.as_str().and_then(|id| by_id.get(id)).map(|n| (*n).clone()).ok_or_else(|| "an unknown method".to_string()))
                .collect::<std::result::Result<_, _>>()?;
            let kept = filter.call(&ctx, base, &methods);
            out.push(format!("[{}]", kept.iter().map(|k| k.to_string()).collect::<Vec<_>>().join(",")));
        }
        Ok(format!("[{}]", out.join(",")))
    };
    panic_guard::catch(run).map_err(Error::from_reason)
}

/// Run the JSON-form function `RESOLVE[id]` (`resolve::JSON_FORM`, the rest of the import resolver) with
/// `args` (the JSON list of its arguments past the reference and the context),
/// reading the graph through `host` as `resolve_run` does. `serial` names the
/// hand-over of the session's current reference for a function of a reference
/// (`resolve_run`'s rule: another one, or none held, defers); 0 for a function
/// of none, which runs on a probe reference. The record is
/// `resolve::encode_json`: the answer's JSON, `undefined` or a defer, then the
/// effects the port returned.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn resolve_run_json(
    env: Env,
    session: u32,
    serial: u32,
    keeps: bool,
    view: u32,
    text_view: u32,
    epoch: u32,
    generation: u32,
    presence: f64,
    id: u32,
    args: String,
    host: resolve::js_context::HostFn<'_>,
) -> Result<OwnedBuffer> {
    if keeps {
        resolve::js_context::enter(session, epoch, generation);
    }
    let current = if serial == 0 {
        Some(std::rc::Rc::new(resolve::outcome::Ref::new("", "", "calls", 1.0, 0.0, "", "unknown")))
    } else {
        resolve::js_context::with_session(session, |s| s.current.as_ref().filter(|c| c.0 == serial).map(|c| c.1.clone()))
    };
    let Some(current) = current else {
        return Ok(resolve::encode_json(&resolve::JsonOutcome::Defer("the session holds no such hand-over".into()), &[]).into());
    };
    let args = match resolve::json::parse(&args) {
        Ok(a) => a,
        Err(e) => return Ok(resolve::encode_json(&resolve::JsonOutcome::Defer(format!("arguments that are no JSON: {e}")), &[]).into()),
    };
    let ctx = resolve::js_context::JsContext::new(&env, &host, session, keeps, view, text_view, presence as u64, current.clone());
    if keeps {
        resolve::js_context::memo_mark(session);
    }
    let outcome = resolve::guarded_run_json(id, &current, &args, &ctx);
    let outcome = match (outcome, ctx.deferred()) {
        (Err(e), _) => {
            if keeps {
                resolve::js_context::memo_rollback(session, view);
            }
            return Err(Error::from_reason(e));
        }
        (Ok(_), Some(why)) => resolve::JsonOutcome::Defer(why),
        (Ok(o), None) => o,
    };
    if keeps {
        if matches!(outcome, resolve::JsonOutcome::Defer(_)) {
            resolve::js_context::memo_rollback(session, view);
        } else {
            resolve::js_context::memo_commit(session);
        }
    }
    let effects = ctx.effects.borrow();
    Ok(resolve::encode_json(&outcome, &effects).into())
}

/// Test support: the rest of the import resolver's branch counts since the last read, as a JSON object
/// (read and reset; empty unless `CODEGRAPH_KERNEL_RESOLVE_BRANCHES=1`).
#[napi]
pub fn debug_resolve_rest_branches() -> String {
    resolve::import_rest::take_branches()
}

/// The reference dropped the import resolver's memos of a context object
/// (`clearImportResolverMemos`): the kernel's of that view (`view`) go too.
#[napi]
pub fn resolve_drop_import_memos(session: u32, view: u32) {
    resolve::js_context::drop_import_memos(session, view);
}

/// The resolver dropped every view of a session but its own context
/// (`clearCaches`): the import memos of those views go (`keep_view` 0: none kept).
#[napi]
pub fn resolve_drop_import_memos_except(session: u32, keep_view: u32) {
    resolve::js_context::drop_import_memos_except(session, keep_view);
}

// ---- pascal-scope.ts ----

/// The reference dropped the Pascal scope's memos of a context object
/// (`clearPascalScopeMemos`): the kernel's of that view (`view`) go too.
#[napi]
pub fn resolve_drop_pascal_memos(session: u32, view: u32) {
    resolve::js_context::drop_pascal_memos(session, view);
}

/// A Pascal call of a view deferred (`handOverPascal` in kernel-route.ts): the
/// view is marked so its later calls defer, and with `export` its
/// `nestedInScope` and `subjectTypes` entries come back as JSON for the
/// reference's memos of that context object to adopt.
#[napi]
pub fn resolve_pascal_hand_over(session: u32, view: u32, export: bool) -> String {
    resolve::js_context::pascal_hand_over(session, view, export)
}

/// The resolver dropped every view of a session but its own context
/// (`clearCaches`, `releaseKernelViews`): their Pascal memos go (`keep_view` 0: none kept).
#[napi]
pub fn resolve_drop_pascal_memos_except(session: u32, keep_view: u32) {
    resolve::js_context::drop_pascal_memos_except(session, keep_view);
}

/// Test support: per view of a session, the entries its Pascal memos hold, as `[[view, entries], …]`.
#[napi]
pub fn debug_resolve_pascal_memos(session: u32) -> String {
    let v = resolve::js_context::pascal_memo_sizes(session);
    format!("[{}]", v.iter().map(|(a, b)| format!("[{a},{b}]")).collect::<Vec<_>>().join(","))
}

/// Proof support: the branches the Pascal port answered through on this
/// thread since the last call, as a JSON object (then reset).
#[napi]
pub fn debug_resolve_pascal_branches() -> String {
    resolve::pascal_scope::take_branches()
}

/// `gatePascalCall(result, ref, context)` in the kernel, for the session's
/// current reference (the hand-over `serial`), as `resolve_run` reads the
/// context: `result` is the result as the route writes it (no `original`).
/// The answer as JSON: `{"answer": "same" | null | {…result…} | {"defer": why},
/// "effects": [[member, arg], …]}`. A debug step beside the gate form's
/// `resolveRunGate` (the test file's and the replay's tool: the answer as
/// the reference writes it, the route's encoding aside).
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn debug_resolve_pascal_gate(
    env: Env,
    session: u32,
    serial: u32,
    keeps: bool,
    view: u32,
    text_view: u32,
    epoch: u32,
    generation: u32,
    presence: f64,
    result: String,
    host: resolve::js_context::HostFn<'_>,
) -> Result<String> {
    if keeps {
        resolve::js_context::enter(session, epoch, generation);
    }
    let current = resolve::js_context::with_session(session, |s| s.current.as_ref().filter(|c| c.0 == serial).map(|c| c.1.clone()));
    let Some(current) = current else {
        return Ok("{\"answer\":{\"defer\":\"the session holds no such hand-over\"},\"effects\":[]}".into());
    };
    let ctx = resolve::js_context::JsContext::new(&env, &host, session, keeps, view, text_view, presence as u64, current.clone());
    let out = crate::panic_guard::catch(|| crate::stack::run_guarded(0, || Ok(resolve::pascal_steps::gate_run(&current, &ctx, &result))))
        .map_err(Error::from_reason)?;
    let out = match ctx.deferred() {
        Some(why) => Err(why),
        None => out,
    };
    let effects = if out.is_ok() { ctx.effects.borrow().clone() } else { Vec::new() };
    Ok(resolve::pascal_steps::gate_json(&out, &effects))
}

/// Check mode, before the reference's run of a routed function: a journal
/// frame opens on the session's import memos (import_path.rs `Journal`).
#[napi]
pub fn resolve_check_begin(session: u32) {
    resolve::js_context::memo_mark(session);
}

/// Check mode, after the reference's run: the `importPathMemos` entries it
/// made are taken out, so the kernel's run sees the memo as it was before.
#[napi]
pub fn resolve_check_swap(session: u32) {
    resolve::js_context::check_swap(session);
}

/// Check mode, after the kernel's run: the entries taken out come back where
/// the kernel made none when it deferred or failed (`keep_reference`), else go.
#[napi]
pub fn resolve_check_end(session: u32, keep_reference: bool) {
    resolve::js_context::check_end(session, keep_reference);
}

/// Test support: `resolveViaImport`'s memos of a session, `[views holding any, entries]`.
#[napi]
pub fn debug_resolve_via_memo_size(session: u32) -> Vec<f64> {
    let (v, e) = resolve::js_context::via_memo_size(session);
    vec![v as f64, e as f64]
}

/// Test support: the keys of `resolveViaImport`'s keyed memos per view of a
/// session, as JSON `[[view, [key, …]], …]` (a key's NUL as `\u0000`).
#[napi]
pub fn debug_resolve_via_memo_keys(session: u32) -> String {
    use resolve::json::Json;
    Json::Arr(
        resolve::js_context::via_memo_keys(session)
            .into_iter()
            .map(|(v, keys)| Json::Arr(vec![Json::Num(v as f64), Json::Arr(keys.into_iter().map(Json::Str).collect())]))
            .collect(),
    )
    .to_text()
}

/// Test support: what a run that defers or fails does to a view's memos
/// (`memo_rollback`: its frame's import-path entries out, its `ViaMemos` dropped).
#[napi]
pub fn debug_resolve_memo_rollback(session: u32, view: u32) {
    resolve::js_context::memo_rollback(session, view);
}

/// Test support: a session's import memos, `[views, keys, bytes]`.
#[napi]
pub fn debug_resolve_import_memo_size(session: u32) -> Vec<f64> {
    let (v, k, b) = resolve::js_context::import_memo_size(session);
    vec![v as f64, k as f64, b as f64]
}

/// Test support: how many views of a session hold the import resolver's memos.
#[napi]
pub fn debug_resolve_import_memo_views(session: u32) -> u32 {
    resolve::js_context::import_memo_views(session) as u32
}

/// Test support: what a ported caller reaches for `context.resolveModuleFile`
/// (`resolve::import_path::resolve_module_file`), run as `resolve_run_strings`
/// runs: `{"answer": …, "direct": bool, "hostCalls": n, "effects": [[member, arg], …]}`
/// (`direct`: the port answered without calling the member).
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn debug_resolve_module_file_via_port(
    env: Env,
    session: u32,
    keeps: bool,
    view: u32,
    text_view: u32,
    epoch: u32,
    generation: u32,
    presence: f64,
    a: String,
    b: String,
    c: String,
    host: resolve::js_context::HostFn<'_>,
) -> Result<String> {
    if keeps {
        resolve::js_context::enter(session, epoch, generation);
    }
    let current = std::rc::Rc::new(resolve::outcome::Ref::new("", "", "calls", 1.0, 0.0, "", "unknown"));
    let ctx = resolve::js_context::JsContext::new(&env, &host, session, keeps, view, text_view, presence as u64, current);
    let before = ctx.calls.get();
    let answer = panic_guard::catch(|| Ok(resolve::import_path::resolve_module_file(&ctx, &a, &b, &c))).map_err(Error::from_reason)?;
    if let Some(why) = ctx.deferred() {
        return Err(Error::from_reason(format!("deferred: {why}")));
    }
    let q = |s: &str| String::from_utf16_lossy(&jsstring::json_stringify(&s.encode_utf16().collect::<Vec<u16>>()));
    let answer = match answer {
        None => "\"absent\"".to_string(),
        Some(None) => "null".into(),
        Some(Some(s)) => q(&s),
    };
    let effects: Vec<String> = ctx.effects.borrow().iter().map(|(m, arg)| format!("[{},{}]", q(m.name()), q(arg))).collect();
    // The member's own call is one host call; a direct answer makes none of it.
    let host_calls = ctx.calls.get() - before;
    Ok(format!(
        "{{\"answer\":{answer},\"hostCalls\":{host_calls},\"effects\":[{}],\"calledMember\":{}}}",
        effects.join(","),
        ctx.called_member(resolve::context::Member::ResolveModuleFile)
    ))
}

/// Test support: `resolveImportPath` on a context given as data
/// (`resolve::data_context`), one call after another on the same context (its
/// memos kept between them). `calls`: a JSON list of `[importPath, fromFile,
/// language]`; the answers a JSON list of `{"answer": string | null | {"defer": why}, "effects": [path…]}`.
#[napi]
pub fn debug_resolve_import_path_on_data(context: String, calls: String) -> Result<String> {
    let run = || -> std::result::Result<String, String> {
        let ctx = resolve::data_context::DataContext::from_json(&resolve::json::parse(&context)?)?;
        let calls = resolve::json::parse(&calls)?;
        let calls = calls.as_arr().ok_or("calls that are not a list")?;
        let q = |s: &str| String::from_utf16_lossy(&jsstring::json_stringify(&s.encode_utf16().collect::<Vec<u16>>()));
        let mut out = Vec::with_capacity(calls.len());
        for call in calls {
            let args = call.strings().ok_or("a call that is not three strings")?;
            if args.len() != 3 {
                return Err("a call that is not three strings".into());
            }
            ctx.effects.borrow_mut().clear();
            if let Some(t) = ctx.trace.borrow_mut().as_mut() {
                t.clear();
            }
            let answer = match resolve::guarded_run_strings(resolve::RESOLVE.iter().position(|n| *n == "resolveImportPath").unwrap() as u32, &args[0], &args[1], &args[2], &ctx)? {
                resolve::StringOutcome::Str(s) => q(&s),
                resolve::StringOutcome::Null => "null".into(),
                resolve::StringOutcome::Defer(why) => format!("{{\"defer\":{}}}", q(&why)),
            };
            let effects: Vec<String> = ctx.effects.borrow().iter().map(|(_, a)| q(a)).collect();
            let trace = match ctx.trace.borrow().as_ref() {
                Some(t) => format!(",\"trace\":[{}]", t.iter().map(|x| q(x)).collect::<Vec<_>>().join(",")),
                None => String::new(),
            };
            out.push(format!("{{\"answer\":{answer},\"effects\":[{}]{trace}}}", effects.join(",")));
        }
        Ok(format!("[{}]", out.join(",")))
    };
    panic_guard::catch(run).map_err(Error::from_reason)
}

/// Test support: `resolveViaImport` on a context given as data
/// (`resolve::data_context`), one reference after another on the same context
/// (its memos kept between them). `refs`: a JSON list of references; the
/// answers a JSON list of `{"answer": null | {"targetNodeId", "confidence",
/// "resolvedBy"} | {"defer": why}, "effects": [path…], "trace": […]}` (the trace
/// with `"trace": true` in the context: every member and helper asked, in order).
#[napi]
pub fn debug_resolve_via_import_on_data(context: String, refs: String) -> Result<String> {
    let run = || -> std::result::Result<String, String> {
        let ctx = resolve::data_context::DataContext::from_json(&resolve::json::parse(&context)?)?;
        let refs = resolve::json::parse(&refs)?;
        let refs = refs.as_arr().ok_or("references that are not a list")?;
        let id = resolve::RESOLVE.iter().position(|n| *n == "resolveViaImport").unwrap() as u32;
        let q = |s: &str| String::from_utf16_lossy(&jsstring::json_stringify(&s.encode_utf16().collect::<Vec<u16>>()));
        let mut out = Vec::with_capacity(refs.len());
        for (i, r) in refs.iter().enumerate() {
            let r = resolve::data_context::ref_from_json(r)?;
            ctx.current_run.set(i);
            ctx.effects.borrow_mut().clear();
            if let Some(t) = ctx.trace.borrow_mut().as_mut() {
                t.clear();
            }
            let answer = match resolve::guarded_run(id, &r, &ctx)? {
                resolve::outcome::Outcome::Stop => "null".to_string(),
                resolve::outcome::Outcome::Resolved(res) => {
                    format!("{{\"targetNodeId\":{},\"confidence\":{},\"resolvedBy\":{}}}", q(&res.target_node_id), jsstring::number_to_string(res.confidence), q(res.resolved_by))
                }
                resolve::outcome::Outcome::Defer(why) => format!("{{\"defer\":{}}}", q(&why)),
                other => format!("{{\"defer\":{}}}", q(&format!("an unexpected outcome {other:?}"))),
            };
            let effects: Vec<String> = ctx.effects.borrow().iter().map(|(_, a)| q(a)).collect();
            let trace = match ctx.trace.borrow().as_ref() {
                Some(t) => format!(",\"trace\":[{}]", t.iter().map(|x| q(x)).collect::<Vec<_>>().join(",")),
                None => String::new(),
            };
            out.push(format!("{{\"answer\":{answer},\"effects\":[{}]{trace}}}", effects.join(",")));
        }
        Ok(format!("[{}]", out.join(",")))
    };
    panic_guard::catch(run).map_err(Error::from_reason)
}

/// Test support (the rest of the import resolver): the functions of `import_rest.rs` and
/// `import_rest_python.rs` on a context given as data (`resolve::data_context`),
/// one call after another on the same context (its memos kept between them).
/// `calls`: a JSON list of `{"fn": name, "ref": reference | null, "args": [...]}`
/// (`args` as the route writes them). The answers: a JSON list of `{"answer":
/// …, "effects": [path…], "trace": […]}`; an answer is `{"undefined": true}`,
/// `null`, a boolean, `{"targetNodeId", "confidence", "resolvedBy"}` (a matcher's
/// result), the JSON-form value (a node as `{"node": id}`), or `{"defer": why}`.
/// The time of such calls, without the answers, is `debugResolveRestTime`'s.
#[napi]
pub fn debug_resolve_rest_on_data(context: String, calls: String) -> Result<String> {
    let run = || -> std::result::Result<String, String> {
        use resolve::json::Json;
        let ctx = resolve::data_context::DataContext::from_json(&resolve::json::parse(&context)?)?;
        let calls = resolve::json::parse(&calls)?;
        let calls = calls.as_arr().ok_or("calls that are not a list")?;
        let q = |s: &str| String::from_utf16_lossy(&jsstring::json_stringify(&s.encode_utf16().collect::<Vec<u16>>()));
        let probe = resolve::outcome::Ref::new("", "", "calls", 1.0, 0.0, "", "unknown");
        let mut out = Vec::with_capacity(calls.len());
        for (i, call) in calls.iter().enumerate() {
            let name = call.get("fn").and_then(Json::as_str).ok_or("a call with no fn")?;
            let r = match call.get("ref") {
                Some(Json::Null) | None => probe.clone(),
                Some(j) => resolve::data_context::ref_from_json(j)?,
            };
            let empty = Json::Arr(Vec::new());
            let args = call.get("args").unwrap_or(&empty);
            ctx.current_run.set(i);
            ctx.effects.borrow_mut().clear();
            if let Some(t) = ctx.trace.borrow_mut().as_mut() {
                t.clear();
            }
            let id = resolve::RESOLVE.iter().position(|n| *n == name).ok_or_else(|| format!("no function {name}"))? as u32;
            let answer = if resolve::JSON_FORM.contains(&name) {
                match resolve::guarded_run_json(id, &r, args, &ctx)? {
                    resolve::JsonOutcome::Value(None) => "{\"undefined\":true}".to_string(),
                    resolve::JsonOutcome::Value(Some(v)) => match (v.get("$node"), v.get("id").and_then(Json::as_str)) {
                        (Some(_), Some(id)) => format!("{{\"node\":{}}}", q(id)),
                        _ => v.to_text(),
                    },
                    resolve::JsonOutcome::Defer(why) => format!("{{\"defer\":{}}}", q(&why)),
                }
            } else {
                match resolve::guarded_run(id, &r, &ctx)? {
                    resolve::outcome::Outcome::NotMine => "{\"undefined\":true}".to_string(),
                    resolve::outcome::Outcome::Stop => "null".to_string(),
                    resolve::outcome::Outcome::Bool(b) => b.to_string(),
                    resolve::outcome::Outcome::Resolved(res) => {
                        format!("{{\"targetNodeId\":{},\"confidence\":{},\"resolvedBy\":{}}}", q(&res.target_node_id), jsstring::number_to_string(res.confidence), q(res.resolved_by))
                    }
                    resolve::outcome::Outcome::Defer(why) => format!("{{\"defer\":{}}}", q(&why)),
                }
            };
            let effects: Vec<String> = ctx.effects.borrow().iter().map(|(_, a)| q(a)).collect();
            let trace = match ctx.trace.borrow().as_ref() {
                Some(t) => format!(",\"trace\":[{}]", t.iter().map(|x| q(x)).collect::<Vec<_>>().join(",")),
                None => String::new(),
            };
            out.push(format!("{{\"answer\":{answer},\"effects\":[{}]{trace}}}", effects.join(",")));
        }
        Ok(format!("[{}]", out.join(",")))
    };
    panic_guard::catch(run).map_err(Error::from_reason)
}

/// Test support (the rest of the import resolver): the milliseconds the calls of `debugResolveRestOnData`
/// take on a context given as data, in order, the context read and the calls
/// parsed before the clock starts: `[ms, answers that are neither undefined nor null nor false]`.
#[napi]
pub fn debug_resolve_rest_time(context: String, calls: String) -> Result<Vec<f64>> {
    let run = || -> std::result::Result<Vec<f64>, String> {
        use resolve::json::Json;
        let ctx = resolve::data_context::DataContext::from_json(&resolve::json::parse(&context)?)?;
        let calls = resolve::json::parse(&calls)?;
        let probe = resolve::outcome::Ref::new("", "", "calls", 1.0, 0.0, "", "unknown");
        let mut parsed: Vec<(u32, bool, resolve::outcome::Ref, Json)> = Vec::new();
        for call in calls.as_arr().ok_or("calls that are not a list")? {
            let name = call.get("fn").and_then(Json::as_str).ok_or("a call with no fn")?;
            let id = resolve::RESOLVE.iter().position(|n| *n == name).ok_or_else(|| format!("no function {name}"))? as u32;
            let r = match call.get("ref") {
                Some(Json::Null) | None => probe.clone(),
                Some(j) => resolve::data_context::ref_from_json(j)?,
            };
            parsed.push((id, resolve::JSON_FORM.contains(&name), r, call.get("args").cloned().unwrap_or(Json::Arr(Vec::new()))));
        }
        let t0 = std::time::Instant::now();
        let mut found = 0.0;
        for (id, json_form, r, args) in &parsed {
            let some = if *json_form {
                matches!(resolve::guarded_run_json(*id, r, args, &ctx)?, resolve::JsonOutcome::Value(Some(ref v)) if *v != Json::Null && *v != Json::Bool(false))
            } else {
                matches!(resolve::guarded_run(*id, r, &ctx)?, resolve::outcome::Outcome::Resolved(_) | resolve::outcome::Outcome::Bool(true))
            };
            if some {
                found += 1.0;
            }
        }
        Ok(vec![t0.elapsed().as_secs_f64() * 1000.0, found])
    };
    panic_guard::catch(run).map_err(Error::from_reason)
}

/// Test support: the milliseconds `resolveViaImport` takes on a context given
/// as data for every reference in order (`refs` as for
/// `debugResolveViaImportOnData`), the context read and the references parsed
/// before the clock starts: `[ms, answers that resolved]`.
#[napi]
pub fn debug_resolve_via_import_time(context: String, refs: String) -> Result<Vec<f64>> {
    let run = || -> std::result::Result<Vec<f64>, String> {
        let ctx = resolve::data_context::DataContext::from_json(&resolve::json::parse(&context)?)?;
        let refs = resolve::json::parse(&refs)?;
        let refs: Vec<resolve::outcome::Ref> = refs.as_arr().ok_or("references that are not a list")?.iter().map(resolve::data_context::ref_from_json).collect::<std::result::Result<_, _>>()?;
        let id = resolve::RESOLVE.iter().position(|n| *n == "resolveViaImport").unwrap() as u32;
        let t0 = std::time::Instant::now();
        let mut found = 0.0;
        for r in &refs {
            if let resolve::outcome::Outcome::Resolved(_) = resolve::guarded_run(id, r, &ctx)? {
                found += 1.0;
            }
        }
        Ok(vec![t0.elapsed().as_secs_f64() * 1000.0, found])
    };
    panic_guard::catch(run).map_err(Error::from_reason)
}

/// Test support: the milliseconds `resolveImportPath` takes on a context given
/// as data for every call in order (`calls` as for
/// `debugResolveImportPathOnData`), the context read and the calls parsed
/// before the clock starts. Answers are counted (`[ms, non-null answers]`).
#[napi]
pub fn debug_resolve_import_path_time(context: String, calls: String) -> Result<Vec<f64>> {
    let run = || -> std::result::Result<Vec<f64>, String> {
        let ctx = resolve::data_context::DataContext::from_json(&resolve::json::parse(&context)?)?;
        let calls = resolve::json::parse(&calls)?;
        let calls: Vec<Vec<String>> = calls.as_arr().ok_or("calls that are not a list")?.iter().map(|c| c.strings().ok_or("a call that is not strings")).collect::<std::result::Result<_, _>>()?;
        let t0 = std::time::Instant::now();
        let mut found = 0.0;
        for c in &calls {
            if let Ok(Some(_)) = resolve::import_path::resolve_import_path(&ctx, &c[0], &c[1], &c[2]) {
                found += 1.0;
            }
        }
        Ok(vec![t0.elapsed().as_secs_f64() * 1000.0, found])
    };
    panic_guard::catch(run).map_err(Error::from_reason)
}

/// Test support: one function of Node's `path` (`jspath`), `flavour` `posix`
/// or `win32`, on each argument list of `cases` (a JSON list of lists, each
/// string as `JSON.stringify` writes it); `cwd` a JSON string, `drives` a JSON
/// list of `[device, value]` (the `process.env['=X:']` the platform holds),
/// `isWindows` the platform, `unicode` the case tables (`""` the running
/// version's, `"none"` none). The answers a JSON list (`null`: not exact).
#[napi]
pub fn debug_js_path(flavour: String, func: String, cases: String, cwd: String, drives: String, is_windows: bool, unicode: String) -> Result<String> {
    panic_guard::catch(|| jspath::debug_run(&flavour, &func, &cases, &cwd, &drives, is_windows, &unicode)).map_err(Error::from_reason)
}

/// Forget a session's state (its resolver is gone), freeing what it kept.
#[napi]
pub fn resolve_end_session(session: u32) {
    resolve::js_context::drop_session(session);
}

/// Move a session to `epoch` and `generation` now (the resolver cleared its
/// caches, or a batch stored edges), freeing at once what they end.
#[napi]
pub fn resolve_session_epoch(session: u32, epoch: u32, generation: u32) {
    resolve::js_context::enter(session, epoch, generation);
}

/// Test support: the bytes of the answers the calling thread's sessions keep.
#[napi]
pub fn debug_resolve_kept_bytes() -> f64 {
    resolve::js_context::kept_bytes() as f64
}

/// Test support: how many answers a session keeps, `[epoch-long, generation-long]`.
#[napi]
pub fn debug_resolve_session(session: u32) -> Vec<u32> {
    let (a, b) = resolve::js_context::session_sizes(session);
    vec![a as u32, b as u32]
}

/// Test support: `RESOLVE[id]` run on a context given as data (`resolve::data_context`),
/// with no callback: the reference and the context as JSON. The outcome's record.
#[napi]
pub fn debug_resolve_run_on_data(id: u32, reference: String, context: String) -> Result<OwnedBuffer> {
    let run = || -> std::result::Result<Vec<u8>, String> {
        let r = resolve::data_context::ref_from_json(&resolve::json::parse(&reference)?)?;
        let ctx = resolve::data_context::DataContext::from_json(&resolve::json::parse(&context)?)?;
        let outcome = resolve::guarded_run(id, &r, &ctx)?;
        Ok(resolve::outcome::encode(&outcome, &[]))
    };
    run().map(OwnedBuffer::from).map_err(Error::from_reason)
}

/// Test support: members of a context called by name through the callbacks
/// (`resolve::probe`): `calls` a JSON list of `{"m": member, "a": [args]}`, the
/// answers as JSON, each decoded by `JsContext` from what `host` returned. An
/// answer the kernel could not take is the error `deferred: <why>`.
#[napi]
pub fn debug_resolve_members(env: Env, presence: f64, calls: String, host: resolve::js_context::HostFn<'_>) -> Result<String> {
    let current = std::rc::Rc::new(resolve::outcome::Ref::new("", "", "calls", 1.0, 0.0, "", "unknown"));
    let ctx = resolve::js_context::JsContext::new(&env, &host, 0, false, 0, 0, presence as u64, current);
    let out = panic_guard::catch(|| resolve::probe::probe(&ctx, &calls)).map_err(Error::from_reason)?;
    match ctx.deferred() {
        Some(why) => Err(Error::from_reason(format!("deferred: {why}"))),
        None => Ok(out),
    }
}

/// Test support: one helper of a ported function alone (`resolve::debug_step`), as JSON.
#[napi]
pub fn debug_resolve_step(name: String, text: String, arg: String) -> Result<String> {
    panic_guard::catch(|| resolve::debug_step(&name, &text, &arg)).map_err(Error::from_reason)
}

/// Test support: one step of a ported module on data that is not a text
/// (`resolve::debug_step_on`): a packed node list as the route writes it
/// (`writeNodes`), import mappings as JSON, or a text as UTF-16 units. `arg`
/// holds the queries; the answers as the module's `debug_step` writes them.
#[napi]
pub fn debug_resolve_lookup(name: String, data: Buffer, arg: String) -> Result<String> {
    panic_guard::catch(|| resolve::debug_step_on(&name, &data, &arg)).map_err(Error::from_reason)
}

// ---------------------------------------------------------------------------
// JavaScript's regular expressions and string operations (src/jsre/,
// src/jsstring.rs; docs/design/kernel-js-semantics.md). Test support only:
// nothing in the route calls these.

/// UTF-16LE bytes as units (a lone surrogate kept).
fn le_units(b: &[u8]) -> Vec<u16> {
    b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect()
}

fn units_le(u: &[u16]) -> Buffer {
    let mut out = Vec::with_capacity(u.len() * 2);
    for &c in u {
        out.extend_from_slice(&c.to_le_bytes());
    }
    out.into()
}

fn jsre_tier(tier: &str) -> std::result::Result<Option<jsre::Tier>, String> {
    Ok(match tier {
        "auto" => None,
        "translated" => Some(jsre::Tier::Translated),
        "fallback" => Some(jsre::Tier::Fallback),
        "hand" => Some(jsre::Tier::Hand),
        other => return Err(format!("unknown tier {other}")),
    })
}

/// A pattern in a tier (None: the one `JsRegex::new` picks), with the
/// tables given, judged under V8 `v8` (None: the version handed over).
fn jsre_build(source: &str, flags: &str, tier: Option<jsre::Tier>, tables: Option<&jsunicode::Tables>, v8: Option<&str>) -> std::result::Result<jsre::JsRegex, jsre::CompileError> {
    match v8 {
        Some(v) => jsre::JsRegex::with_runtime(source, flags, tier, tables, v),
        None => jsre::JsRegex::with_tables(source, flags, tier, tables),
    }
}

fn jsre_compile(source: &str, flags: &str, tier: &str, v8: Option<&str>) -> std::result::Result<jsre::JsRegex, String> {
    jsre_build(source, flags, jsre_tier(tier)?, jsunicode::runtime(), v8).map_err(|e| e.0)
}

fn js_regex_info(source: &str, flags: &str, tables: Option<&'static jsunicode::Tables>, v8: Option<&str>) -> std::result::Result<String, String> {
    let q = |s: &str| String::from_utf16_lossy(&jsstring::json_stringify(&s.encode_utf16().collect::<Vec<u16>>()));
    Ok(match jsre_build(source, flags, None, tables, v8) {
        Ok(re) => format!(
            "{{\"tier\":\"{}\",\"groups\":{},\"reason\":{},\"translated\":{},\"regressSource\":{},\"inexact\":{}}}",
            re.tier().name(),
            re.group_count(),
            re.refusal().map_or("null".into(), q),
            re.translated().map_or("null".into(), q),
            q(re.regress_source()),
            re.inexact().map_or("null".into(), q),
        ),
        Err(e) if e.0.starts_with("no exact tier") || e.0.starts_with("regress refused") => match jsre_build(source, flags, Some(jsre::Tier::Fallback), tables, v8) {
            Ok(re) => format!(
                "{{\"tier\":\"none\",\"groups\":{},\"reason\":{},\"inexact\":{}}}",
                re.group_count(),
                re.refusal().map_or("null".into(), q),
                q(re.inexact().unwrap_or(&e.0))
            ),
            Err(e2) => format!("{{\"tier\":\"none\",\"reason\":null,\"inexact\":{}}}", q(&format!("{}; {}", e.0, e2.0))),
        },
        Err(e) => format!("{{\"tier\":\"error\",\"error\":{}}}", q(&e.0)),
    })
}

/// Test support: what the kernel does with a pattern, as JSON: its tier
/// (`translated`, `fallback`, `hand`, or `error` with V8's message when the
/// source is no pattern, or `none` when no tier reads it exactly), the
/// translator's refusal, the translated pattern, tier 2's source. Read with
/// the running Unicode version's tables.
#[napi]
pub fn debug_js_regex_info(source: String, flags: String, v8: Option<String>) -> Result<String> {
    panic_guard::catch(|| js_regex_info(&source, &flags, jsunicode::runtime(), v8.as_deref())).map_err(Error::from_reason)
}

/// Test support: the same as a Node of Unicode `version` would have it read
/// (a version not held: no tables), without touching the process's version.
#[napi]
pub fn debug_js_regex_info_under(source: String, flags: String, version: String, v8: Option<String>) -> Result<String> {
    panic_guard::catch(|| js_regex_info(&source, &flags, jsunicode::tables_for(&version), v8.as_deref())).map_err(Error::from_reason)
}

/// Hand over the running `process.versions.v8`, once per process (the
/// loader does it with the Unicode version). True when the proof has run
/// under that V8 (by major.minor); false when it has not, and then no
/// pattern has an exact tier (`jsre::engine`).
#[napi]
pub fn set_v8_version(version: String) -> bool {
    jsre::engine::set_runtime(&version)
}

/// Test support: the V8 versions (major.minor) the proof has run under.
#[napi]
pub fn debug_js_v8_proven() -> Vec<String> {
    jsre::engine::V8_PROVEN.iter().map(|s| s.to_string()).collect()
}

/// Test support: the operations of `jsre::debug::run_one` on each text
/// (UTF-16LE), one serialized line per text, the pattern compiled in `tier`
/// (`auto` for the tier `JsRegex::new` picks).
#[napi]
pub fn debug_js_regex_run(source: String, flags: String, tier: String, texts: Vec<Buffer>, v8: Option<String>) -> Result<Vec<String>> {
    panic_guard::catch(|| {
        let re = jsre_compile(&source, &flags, &tier, v8.as_deref())?;
        Ok(texts
            .iter()
            .map(|b| {
                let u = le_units(b);
                let t = jsre::JsText::from_units(&u);
                jsre::debug::run_one(&re, &t)
            })
            .collect())
    })
    .map_err(Error::from_reason)
}

/// Test support: where each match starts in each text (UTF-16LE), as
/// `matchAll` finds them (the pattern needs `g`), in the tier
/// `JsRegex::new` picks.
#[napi]
pub fn debug_js_regex_match_starts(source: String, flags: String, texts: Vec<Buffer>, v8: Option<String>) -> Result<Vec<Vec<u32>>> {
    panic_guard::catch(|| {
        let re = jsre_compile(&source, &flags, "auto", v8.as_deref())?;
        texts
            .iter()
            .map(|b| {
                let u = le_units(b);
                let t = jsre::JsText::from_units(&u);
                re.match_all(&t, 0).map(|ms| ms.iter().map(|m| m.start() as u32).collect()).map_err(|e| e.0.to_string())
            })
            .collect()
    })
    .map_err(Error::from_reason)
}

/// Test support: texts generated from a pattern's tree and its vocabulary
/// (`jsre::sample`), as UTF-16LE.
#[napi]
pub fn debug_js_regex_texts(source: String, flags: String, seed: u32, count: u32) -> Vec<Buffer> {
    let mut out: Vec<Buffer> = jsre::sample::samples(&source, &flags, u64::from(seed), count as usize).iter().map(|u| units_le(u)).collect();
    out.extend(jsre::sample::vocabulary(&source, &flags).iter().map(|u| units_le(u)));
    out
}

/// Test support: the milliseconds of each of `repeat` runs of one operation
/// on a text (UTF-16LE) inside the kernel: `scan` (every match, as a `g`
/// loop or `matchAll` does; a pattern without `g` scans from each match's
/// end), `test` (once from 0), `replace` (the template `$&`).
#[napi]
pub fn debug_js_regex_time(source: String, flags: String, tier: String, text: Buffer, op: String, repeat: u32, v8: Option<String>) -> Result<Vec<f64>> {
    panic_guard::catch(|| {
        let re = jsre_compile(&source, &flags, &tier, v8.as_deref())?;
        let u = le_units(&text);
        let mut times = Vec::new();
        for _ in 0..repeat.max(1) {
            // The text's views are built inside the measured time, as they
            // would be for each new text.
            let t0 = std::time::Instant::now();
            let t = jsre::JsText::from_units(&u);
            let n = match op.as_str() {
                "scan" => {
                    let mut n = 0usize;
                    let mut at = 0usize;
                    while at <= t.len() {
                        let Some(m) = re.find_at(&t, at, false) else { break };
                        n += 1;
                        at = if m.end() == m.start() { m.end() + 1 } else { m.end() };
                    }
                    n
                }
                "test" => usize::from(re.find_at(&t, 0, false).is_some()),
                // Each line (split at `\n`) tested alone from 0, a text of
                // its own as the reference makes one for each line.
                "lines" => {
                    let mut n = 0usize;
                    let mut a = 0usize;
                    loop {
                        let b = u[a..].iter().position(|&c| c == 10).map_or(u.len(), |k| a + k);
                        let line = jsre::JsText::from_units(&u[a..b]);
                        n += usize::from(re.find_at(&line, 0, false).is_some());
                        if b == u.len() {
                            break;
                        }
                        a = b + 1;
                    }
                    n
                }
                "replace" => {
                    let mut li = 0;
                    re.replace(&t, jsre::Replacement::Template(jsre::JsStr::Ascii(b"$&")), &mut li).len()
                }
                other => return Err(format!("unknown op {other}")),
            };
            std::hint::black_box(n);
            times.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        Ok(times)
    })
    .map_err(Error::from_reason)
}

/// Hand over the running Node's Unicode version (`process.versions.unicode`)
/// before any pattern is compiled or case mapping asked for. True when the
/// kernel holds that version's tables; false when it does not, and then
/// everything that depends on the version is refused (`jsunicode`).
#[napi]
pub fn set_unicode_version(version: String) -> bool {
    jsunicode::set_runtime(&version)
}

/// Test support: Canonicalize (`i` without `u`) of every code unit under
/// `version`'s table, one number per unit; empty when no table is held for it.
#[napi]
pub fn debug_js_canonicalize(version: String) -> Vec<u32> {
    jsunicode::tables_for(&version).and_then(|t| t.canon_table()).map_or(Vec::new(), |c| c.iter().map(|&u| u32::from(u)).collect())
}

/// Test support: the culprits of `version` (the units the back-reference tier substitutes; see
/// `jsre::translate::subst_gate`), ascending; empty when none is held for it.
#[napi]
pub fn debug_js_culprits(version: String) -> Vec<u32> {
    jsunicode::tables_for(&version).map_or(Vec::new(), |t| t.culprits().iter().map(|&u| u32::from(u)).collect())
}

/// Test support: the versions held, and one version's tables as JSON
/// (`{"versions":[…],"props":{name:[[lo,hi],…]},"lower":{cp:str},"upper":{…},"space":[…]}`),
/// for comparing them with a Node of that version.
#[napi]
pub fn debug_js_unicode(version: String) -> String {
    let q = |s: &str| String::from_utf16_lossy(&jsstring::json_stringify(&s.encode_utf16().collect::<Vec<u16>>()));
    let mut out = format!("{{\"versions\":[{}]", jsunicode::versions().iter().map(|v| q(v)).collect::<Vec<_>>().join(","));
    if let Some(t) = jsunicode::tables_for(&version) {
        let rs = |r: &[(u32, u32)]| r.iter().map(|(a, b)| format!("[{a},{b}]")).collect::<Vec<_>>().join(",");
        out.push_str(",\"props\":{");
        out.push_str(&t.property_names().iter().map(|n| format!("{}:[{}]", q(n), rs(t.property(n).unwrap()))).collect::<Vec<_>>().join(","));
        out.push_str("},\"space\":[");
        out.push_str(&rs(t.space()));
        out.push(']');
        for (key, f) in [("lower", jsunicode::Tables::lower as fn(&jsunicode::Tables, u32) -> Option<&str>), ("upper", jsunicode::Tables::upper)] {
            let mut entries = Vec::new();
            for c in 0..=0x10FFFFu32 {
                if let Some(m) = f(t, c) {
                    entries.push(format!("\"{c}\":{}", q(m)));
                }
            }
            out.push_str(&format!(",\"{key}\":{{{}}}", entries.join(",")));
        }
    }
    out.push('}');
    out
}

/// Test support: one of JavaScript's string operations (`jsstring.rs`) on
/// UTF-16LE arguments; the answer serialized as `jsre::debug::ser` writes
/// it.
#[napi]
pub fn debug_js_string(op: String, args: Vec<Buffer>, nums: Vec<f64>) -> Result<String> {
    panic_guard::catch(|| {
        let a: Vec<Vec<u16>> = args.iter().map(|b| le_units(b)).collect();
        jsstring::debug_op(&op, &a, &nums, jsunicode::runtime())
    })
    .map_err(Error::from_reason)
}

/// Test support: a string operation as a Node of Unicode `version` would
/// answer it (a version not held: case mappings outside ASCII REFUSED),
/// without touching the process's version.
#[napi]
pub fn debug_js_string_under(op: String, args: Vec<Buffer>, nums: Vec<f64>, version: String) -> Result<String> {
    panic_guard::catch(|| {
        let a: Vec<Vec<u16>> = args.iter().map(|b| le_units(b)).collect();
        jsstring::debug_op(&op, &a, &nums, jsunicode::tables_for(&version))
    })
    .map_err(Error::from_reason)
}

#[cfg(test)]
mod as_written_tests {
    /// The CommonJS rows are written on request only: the old call shape (no
    /// sixth argument) writes none, as before them, so an older route that
    /// appends the references itself stores each once.
    #[test]
    fn the_requires_are_written_on_request() {
        let text = "const a = require('./a');\nexport interface E<out A> { f(): A; }\nconst b = require('../b');\n";
        for language in ["javascript", "jsx", "typescript", "tsx"] {
            let plain = super::extract_as_written("src/a.js", text, language, None, None, false, false).unwrap();
            let asked = super::extract_as_written("src/a.js", text, language, None, None, true, false).unwrap();
            let (p, _) = crate::doc::values::read(&plain);
            let (a, _) = crate::doc::values::read(&asked);
            assert!(p.refs.iter().all(|r| !r.file_path), "{language}: no CommonJS row unasked");
            let names: Vec<_> = a.refs[p.refs.len()..].iter().map(|r| r.name.clone()).collect();
            assert_eq!(names, ["./a", "../b"], "{language}");
            assert_eq!(&a.refs[..p.refs.len()], &p.refs[..], "{language}: the walker's rows first");
        }
        // A language with no CommonJS references writes none even when asked.
        let cs = super::extract_as_written("A.cs", "class A { }\n// require('./a')\n", "csharp", None, None, true, false).unwrap();
        assert!(crate::doc::values::read(&cs).0.refs.iter().all(|r| !r.file_path));
    }
}
