use std::path::PathBuf;

/// Every C file of the kernel is compiled with `char` signed, as the
/// WebAssembly build the TypeScript reference runs is (`char` is signed in
/// wasm). Where `char` is unsigned by the platform's ABI (AArch64 and 32-bit
/// ARM Linux, Android and the BSDs; PowerPC, s390x, RISC-V), a scanner that
/// keeps a character in a `char` and compares it with the lexer's full
/// character reads some texts differently: Ruby's heredoc word with a Latin-1
/// letter closed natively on Linux ARM64 and never in the reference
/// (docs/design/kernel-error-trees.md, "Signed characters").
///
/// Every `cc::Build` of this file comes from here. MSVC's `char` is signed and
/// it rejects `-fsigned-char`, as it does the `-W` flags of the blocks below.
/// Warnings are asked for explicitly because the cc crate leaves out its
/// default `-Wall -Wextra` whenever a `CFLAGS` variable is set, and
/// `.cargo/config.toml` sets one for the targets it lists.
fn c_build() -> cc::Build {
    let mut b = cc::Build::new();
    b.warnings(true);
    b.extra_warnings(true);
    b.flag_if_supported("-fsigned-char");
    b
}

/// The grammar crates and tree-sitter's own C are compiled by their own build
/// scripts, which see nothing of this file: only the environment the cc crate
/// reads (`CFLAGS_<target>`, `CFLAGS_<target with underscores>`,
/// `TARGET_CFLAGS` or `HOST_CFLAGS`, `CFLAGS`; it joins all that are set),
/// which `codegraph-kernel/.cargo/config.toml` fills with `-fsigned-char`.
/// Ask the C compiler, with exactly that environment and nothing of
/// `c_build`'s, whether `char` is signed, and refuse to build a kernel whose C
/// would read a file differently from the reference. On a target whose `char`
/// is signed by its ABI (x86, x86-64, Apple, Windows) this needs nothing.
fn require_signed_char() {
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let probe = out_dir.join("cg_char_sign_probe.c");
    std::fs::write(
        &probe,
        "#if defined(__CHAR_UNSIGNED__) || defined(_CHAR_UNSIGNED)\n\
         codegraph_char_is_unsigned\n\
         #else\n\
         codegraph_char_is_signed\n\
         #endif\n",
    )
    .expect("write the char-sign probe");
    // Quietly first: MSVC writes the name of the file it preprocesses to stderr, and cc forwards a
    // compiler's stderr as a cargo warning, one on every Windows build. `cargo_warnings(false)`
    // stops only that forwarding (it adds or removes no flag). Should the probe fail, it runs
    // once more with the forwarding on, so the compiler's own words reach the build log.
    let expanded = match cc::Build::new().file(&probe).cargo_warnings(false).try_expand() {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(_) => match cc::Build::new().file(&probe).try_expand() {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(e) => panic!("codegraph-kernel: could not ask the C compiler whether `char` is signed: {e}"),
        },
    };
    if expanded.contains("codegraph_char_is_signed") {
        return;
    }
    let target = std::env::var("TARGET").unwrap_or_default();
    let target_u = target.replace(['-', '.'], "_");
    panic!(
        "\n\ncodegraph-kernel: the C of this build would have an unsigned `char` (target {target}).\n\
         Every C file of the kernel must be compiled with a signed `char`, as the WebAssembly build\n\
         the reference runs is; with an unsigned one a grammar scanner reads some files differently.\n\
         The grammar crates take their C flags from the environment alone. Build with\n\
         `bash scripts/build-kernel.sh`, or run cargo from inside codegraph-kernel/ so that it reads\n\
         codegraph-kernel/.cargo/config.toml (which sets the flag for the release targets), or set\n\
         \n    CFLAGS_{target_u}=-fsigned-char\n\n\
         and take any -funsigned-char out of CFLAGS, TARGET_CFLAGS, HOST_CFLAGS and CFLAGS_{target}.\n"
    );
}

fn main() {
    napi_build::setup();
    require_signed_char();

    // Kotlin grammar — vendored C, compiled here instead of a crate dep: no
    // crates.io release carries this revision (tree-sitter-kotlin 0.3.8 also
    // pins `tree-sitter >= 0.21, < 0.23`; the kernel links 0.25), and
    // tree-sitter-kotlin-ng is a DIFFERENT grammar (renamed kinds —
    // extractor-breaking). Sources are fwcd/tree-sitter-kotlin commit
    // d6af96d2e23ef0a8ff5ab512864378cf08fba311's checked-in generated
    // artifacts, unpatched, the same ones the vendored wasm is built from
    // (docs/grammars/tree-sitter-kotlin.md):
    //   parser.c  d489e0ee02b320ffc1a67c55245b0e150317dfd80321678370c2a2145a0111f3
    //   scanner.c a3c22a33953365af2b6a9408fd7c3828d4c1e83fb95a4ce29a854410ee16e99b
    // Flags crib the commit's own bindings/rust/build.rs (c11: the scanner
    // has a _Static_assert, which MSVC accepts only from /std:c11).
    let mut c = c_build();
    c.std("c11");
    c.include("grammars/kotlin");
    c.file("grammars/kotlin/parser.c");
    c.file("grammars/kotlin/scanner.c");
    c.flag_if_supported("-Wno-unused-parameter");
    c.flag_if_supported("-Wno-unused-but-set-variable");
    c.flag_if_supported("-Wno-trigraphs");
    c.flag_if_supported("-utf-8"); // msvc
    c.compile("tree-sitter-kotlin");
    println!("cargo:rerun-if-changed=grammars/kotlin");

    // Lua grammar — vendored C (second vendored-grammar-C language): the
    // vendored wasm is tree-sitter-grammars/tree-sitter-lua v0.4.1 (tag
    // 816840c592), which is NOT on crates.io (only 0.1/0.2/0.5 exist; 0.5.0
    // adds Lua-5.5 `global` — a future bump with its own gate). Sources are
    // the v0.4.1 tag's checked-in generated artifacts, sha-recorded in the
    // lua-luau checklist §Grammar prep:
    //   parser.c  b34a362e43f0311f405721f3089e94f97f31da403b154d456d093e64609a4081
    //   scanner.c 35bbd630b5a7421d46d2e91185eeea09bf78565d44cb676b63ca20d0f1b54bbd
    let mut lua = c_build();
    lua.include("grammars/lua");
    lua.file("grammars/lua/parser.c");
    lua.file("grammars/lua/scanner.c");
    lua.flag_if_supported("-Wno-unused-parameter");
    lua.flag_if_supported("-Wno-unused-but-set-variable");
    lua.flag_if_supported("-Wno-trigraphs");
    lua.flag_if_supported("-utf-8"); // msvc
    lua.compile("tree-sitter-lua");
    println!("cargo:rerun-if-changed=grammars/lua");

    // Scala grammar — vendored C (third vendored-grammar-C language): the
    // vendored wasm is the tree-sitter/tree-sitter-scala v0.26.2 release asset,
    // and these sources are the same tag's checked-in generated artifacts
    // (#1823 — the previous master@0aca5d0a6f pin truncated an `extends`
    // clause after a parent with several argument lists):
    //   parser.c  9f6d03fa6c63d2d855b6f9e0368046a58568587eefc38b5e38bdb001e8ec68db
    //   scanner.c daed58e6cf61f5b034adf51029c566141da5fb181540b77c8a28654a26e4ddd7
    // parser.c is ~27 MB — the biggest grammar in the tree; expect a slow cc
    // step on clean builds.
    let mut scala = c_build();
    scala.include("grammars/scala");
    scala.file("grammars/scala/parser.c");
    scala.file("grammars/scala/scanner.c");
    scala.flag_if_supported("-Wno-unused-parameter");
    scala.flag_if_supported("-Wno-unused-but-set-variable");
    scala.flag_if_supported("-Wno-trigraphs");
    scala.flag_if_supported("-utf-8"); // msvc
    scala.compile("tree-sitter-scala");
    println!("cargo:rerun-if-changed=grammars/scala");

    // Dart grammar — vendored C (fourth vendored-grammar-C language). Sources
    // are UserNobody14/tree-sitter-dart master@0038280b774b (2026-10-18; Dart
    // 3.13 primary constructors, #3270), byte-identical to the commit's src/,
    // and src/extraction/wasm/tree-sitter-dart.wasm is built from the same
    // files (docs/grammars/tree-sitter-dart.md):
    //   parser.c  9570f47f9912a4b169f5d959f6db06859087eb95c3f1203e312a33c12da66309
    //   scanner.c 07a7b7818b175e9460523e705dd88d20f7b5141bac95c593d4426e6d52284996
    // crates.io tree-sitter-dart is the nielsenko FORK (different lineage) —
    // rejected. scanner.c is load-bearing: string-template char classes and
    // /** */ doc comments are external tokens.
    let mut dart = c_build();
    dart.include("grammars/dart");
    dart.file("grammars/dart/parser.c");
    dart.file("grammars/dart/scanner.c");
    dart.flag_if_supported("-Wno-unused-parameter");
    dart.flag_if_supported("-Wno-unused-but-set-variable");
    dart.flag_if_supported("-Wno-trigraphs");
    dart.flag_if_supported("-Wno-unused-function");
    dart.flag_if_supported("-utf-8"); // msvc
    dart.compile("tree-sitter-dart");
    println!("cargo:rerun-if-changed=grammars/dart");

    // Swift grammar — vendored C (fifth vendored-grammar-C language): the
    // crates.io tree-sitter-swift 0.7.4 tarball's src/ (#3212), the same
    // sources the vendored wasm is built from (swift checklist §Grammar prep),
    // with docs/grammars/tree-sitter-swift.patch applied. To scanner.c: its
    // out-of-memory report uses stdio, which a wasm parser lacks, and it
    // carries upstream's 0c5444e4 (in no release yet): a directive word at
    // the end of the input or before a NUL made the scanner read past the end
    // of the word's string; both are built from one scanner. And to two rules
    // of grammar.json, from which parser.c is generated: a backslash before a
    // carriage return is an escape, as one before a line feed is, and a regex
    // literal over several lines may open before one too. (0.7.4 also carries
    // the `1ULL << FAKE_TRY_BANG` fix the previous patch added for MSVC's
    // `try!`.)
    //   parser.c  1d332e60ec28e6b398db36e06bf05414061dfbbd3e981b33ff1edfd5159e3e08
    //   parser.c  88317a165007d85b979fa6856ca10696872fc6a9b891b894c5adc01ac8d64f4f (generated from the patched grammar.json)
    //   scanner.c b0abca0bb8d9e34da210ef0fac14f67c4fb40cb2625c4e51bd42ea80ac59d1b1
    //   scanner.c c4f30429af024fbb1f5641bf98c1dfcf1857f390a9699634e4d4baba80c222c5 (patched)
    // Flags crib the tarball's own bindings/rust/build.rs (c11). parser.c is
    // ~20 MB.
    let mut swift = c_build();
    swift.std("c11");
    swift.include("grammars/swift");
    swift.file("grammars/swift/parser.c");
    swift.file("grammars/swift/scanner.c");
    swift.flag_if_supported("-Wno-unused-parameter");
    swift.flag_if_supported("-Wno-unused-but-set-variable");
    swift.flag_if_supported("-Wno-trigraphs");
    swift.flag_if_supported("-utf-8"); // msvc
    swift.compile("tree-sitter-swift");
    println!("cargo:rerun-if-changed=grammars/swift");

    // C# grammar — vendored C. The crates.io tree-sitter-c-sharp 0.23.5
    // tarball (tag v0.23.5, cac6d5fb) with docs/grammars/tree-sitter-csharp.patch
    // on its grammar.js, regenerated: 0.23.5 takes only an lvalue after `*`, so
    // `*(p + 1)`, `*(int*)p` and `*p++ = x` are errors that can take the
    // whole class with them, and so is an assignment to a call (`F(x) = v`). src/extraction/wasm/tree-sitter-c_sharp.wasm is
    // built from the same files (docs/grammars/tree-sitter-csharp.md).
    // scanner.c is the tarball's, unchanged:
    //   parser.c  7640f8cb0db5c3c00856122a3e080ce556ee6335cf0e17c6392b0d9553d68a39
    //   scanner.c 00920daa0fdf3050d441475e8effe996b60ee8acc1bdbcbbc4c83d56a6987705
    // Flags crib the tarball's own bindings/rust/build.rs (c11). parser.c is
    // ~31 MB.
    let mut csharp = c_build();
    csharp.std("c11");
    csharp.include("grammars/csharp");
    csharp.file("grammars/csharp/parser.c");
    csharp.file("grammars/csharp/scanner.c");
    csharp.flag_if_supported("-Wno-unused-parameter");
    csharp.flag_if_supported("-Wno-unused-but-set-variable");
    csharp.flag_if_supported("-Wno-trigraphs");
    csharp.flag_if_supported("-utf-8"); // msvc
    csharp.compile("tree-sitter-c-sharp");
    println!("cargo:rerun-if-changed=grammars/csharp");

    // Ruby grammar — vendored C. The crates.io tree-sitter-ruby 0.23.1
    // tarball's src/ (tag v0.23.1, 71bd32fb76), with scanner.c based on
    // upstream commit ad907a69da0c8a4f7a943a7fe012712208da6dee ("scanner: fix
    // heredoc serialization buffer overflows", in no release yet): 0.23.1
    // stores an open heredoc's word length in one byte, so a word of 256
    // characters or more fails the scanner's assertion when its state is
    // restored, and the process aborts. Local changes match Unicode end words
    // and read nested heredocs before the enclosing body resumes. Plain quoted
    // markers preserve leading whitespace. Literal hashes do not hide the
    // following interpolation. Empty quoted markers close on blank lines.
    // Bounded lookahead verifies oversized standalone Unicode markers.
    // The patch is docs/grammars/tree-sitter-ruby.patch, and
    // src/extraction/wasm/tree-sitter-ruby.wasm is built from the same files
    // (docs/grammars/tree-sitter-ruby.md). parser.c and tree_sitter/ are the
    // tarball's, unchanged (ABI 14):
    //   parser.c  4ce468358b6f4e25a35c8cf6bc0eaf60665bc22d602f8c939323c2347255cd15
    //   scanner.c e7a6196d6e78bf4c6728502e924c867dee5d851c6253e43fcdb8ba169009bc58 (0.23.1's)
    //   scanner.c 88c1c036d5af7c22a1bc9cc5e50411d414ac9624afed676d42957c566ac4083d (ad907a69's)
    //   scanner.c 45a1a8aa17c01b98be4f02659e058707817d025775c6ad7b65f05f3b81ffa4cd (as vendored)
    // Flags crib the tarball's own bindings/rust/build.rs (c11,
    // -Wno-unused-value). parser.c is ~15 MB.
    let mut ruby = c_build();
    ruby.std("c11");
    ruby.include("grammars/ruby");
    ruby.file("grammars/ruby/parser.c");
    ruby.file("grammars/ruby/scanner.c");
    ruby.flag_if_supported("-Wno-unused-value");
    ruby.flag_if_supported("-Wno-unused-parameter");
    ruby.flag_if_supported("-Wno-unused-but-set-variable");
    ruby.flag_if_supported("-Wno-trigraphs");
    ruby.flag_if_supported("-utf-8"); // msvc
    ruby.compile("tree-sitter-ruby");
    println!("cargo:rerun-if-changed=grammars/ruby");

    // Nix grammar — vendored C. The vendored wasm is nix-community/
    // tree-sitter-nix @ 3d0173d903e6 REGENERATED with tree-sitter-cli 0.25.10
    // (ABI 15 — the commit's checked-in parser.c, and crates.io 0.3.0's, are
    // the ABI-13 generation). These are that regeneration: `tree-sitter
    // generate` on the commit's grammar.js + tree-sitter.json, with its
    // unmodified scanner (nix checklist §Grammar prep — table-identical to
    // the wasm, every nextState and lookahead set compared):
    //   parser.c  0f185844da0e8e033127ebaa625554994eab6ef5d1a9629dd41b579fb41a8792
    //   scanner.c 45e12521e8be62ea47525417c64d9372fa34e9e12bff643c430b8b3607be9d56
    let mut nix = c_build();
    nix.include("grammars/nix");
    nix.file("grammars/nix/parser.c");
    nix.file("grammars/nix/scanner.c");
    nix.flag_if_supported("-Wno-unused-parameter");
    nix.flag_if_supported("-Wno-unused-but-set-variable");
    nix.flag_if_supported("-Wno-trigraphs");
    nix.flag_if_supported("-utf-8"); // msvc
    nix.compile("tree-sitter-nix");
    println!("cargo:rerun-if-changed=grammars/nix");
    // VB.NET grammar — vendored C. govindbanura/tree-sitter-vbnet at
    // 538b7087bf80e86004531b392fe1186379c0a2b5 with
    // docs/grammars/tree-sitter-vbnet.patch applied (grammar.js edits + a new
    // external scanner); upstream checks in no generated sources, so parser.c
    // is `tree-sitter generate` output from tree-sitter-cli 0.25.10 (the `u`
    // regex flag needs >= 0.25). Built to wasm with emsdk 4.0.4, these exact
    // sources reproduce src/extraction/wasm/tree-sitter-vbnet.wasm byte for
    // byte (sha256 5a8aa2911e28…; docs/grammars/tree-sitter-vbnet.md):
    //   parser.c  d0c29e9a77416fb24e60c8e7f832d60b0cbbf7f40e375f179b119790b0ff0d78
    //   scanner.c 51a81d6616e6499bdce1ee58aacd7798b34623a098a3d7d5a89bd1d61c7842a5
    // parser.c is ~41 MB.
    let mut vbnet = c_build();
    vbnet.include("grammars/vbnet");
    vbnet.file("grammars/vbnet/parser.c");
    vbnet.file("grammars/vbnet/scanner.c");
    vbnet.flag_if_supported("-Wno-unused-parameter");
    vbnet.flag_if_supported("-Wno-unused-but-set-variable");
    vbnet.flag_if_supported("-Wno-trigraphs");
    vbnet.flag_if_supported("-utf-8"); // msvc
    vbnet.compile("tree-sitter-vbnet");
    println!("cargo:rerun-if-changed=grammars/vbnet");
    // Terraform grammar — vendored C (sixth vendored-grammar-C language): the
    // terraform dialect of tree-sitter-grammars/tree-sitter-hcl v1.2.0 (tag
    // fad991865fee927dd1de5e172fb3f08ac674d914). The shipped wasm is the npm
    // 1.2.0 tarball's tree-sitter-terraform.wasm, which upstream's release
    // built from the dialect regenerated at ABI 14; crates.io carries only
    // tree-sitter-hcl 1.1.0, HCL alone. parser.c is the tag's
    // dialects/terraform/grammar.js regenerated the same way
    // (tree-sitter-cli 0.25.10 `generate --abi 14`) — its tables are
    // identical to the tag's checked-in ABI-15 parser.c (176fe15a6cf1b395…);
    // scanner.c and tree_sitter/ are the tag's, unchanged (terraform
    // checklist §Grammar prep):
    //   parser.c  6382ff71a14a444556ba1384a79c9d44bb5b7cb3e9194e9479dd1ed41d215c51
    //   scanner.c 78490613b129dd9eb8de7ddc79a676479a9c35600790b4efa1523bc0cf25b956
    // The scanner is C. Flags crib the tag's bindings/rust/build.rs (c11).
    let mut terraform = c_build();
    terraform.std("c11");
    terraform.include("grammars/terraform");
    terraform.file("grammars/terraform/parser.c");
    terraform.file("grammars/terraform/scanner.c");
    terraform.flag_if_supported("-Wno-unused-parameter");
    terraform.flag_if_supported("-Wno-unused-but-set-variable");
    terraform.flag_if_supported("-Wno-trigraphs");
    terraform.flag_if_supported("-utf-8"); // msvc
    terraform.compile("tree-sitter-terraform");
    println!("cargo:rerun-if-changed=grammars/terraform");
    // Solidity grammar — vendored C. The shipped wasm is tree-sitter-wasms
    // 0.1.13's tree-sitter-solidity.wasm, whose package.json pins
    // JoranHonig/tree-sitter-solidity b239a95f94cfcc6e7b3e961bc73a28d55e214f02;
    // these are that commit's checked-in generated artifacts, byte-identical
    // to the upstream blobs (no scanner — the grammar has no external
    // tokens). ABI 14, 815 states, 512 node kinds, 33 fields: table-identical
    // to the wasm (solidity checklist §Grammar). No crates.io release carries
    // this revision (1.2.2+ are later and differ in their tables).
    //   parser.c             f247baf0dd98d45efe90220a6d49a0c6b2dcedbf2d642bb4169d44bf91e8ef03
    //   tree_sitter/parser.h 8e819abdeba5866bf1aaf6e7b97522241c903d94a18395c6a75ed02984270ee8
    let mut solidity = c_build();
    solidity.include("grammars/solidity");
    solidity.file("grammars/solidity/parser.c");
    solidity.flag_if_supported("-Wno-unused-parameter");
    solidity.flag_if_supported("-Wno-unused-but-set-variable");
    solidity.flag_if_supported("-Wno-trigraphs");
    solidity.flag_if_supported("-utf-8"); // msvc
    solidity.compile("tree-sitter-solidity");
    println!("cargo:rerun-if-changed=grammars/solidity");

    // Objective-C grammar — vendored C. The wasm the fallback loads is
    // tree-sitter-wasms 0.1.13's, built by tree-sitter-cli 0.20.8 from the
    // npm package tree-sitter-objc 2.1.0 (its pnpm lockfile; amaanq/
    // tree-sitter-objc dea2b2d6a125). crates.io's tree-sitter-objc 2.1.0
    // ships the same parser.c but pins `tree-sitter ~0.20.10`, so these are
    // that release's checked-in src/ (no scanner), table-identical to the
    // wasm (objc checklist §Grammar prep):
    //   parser.c  5e49451fb32c3b8668750762ce9a2b5ccc2c09115ebb0a1b1872ab3922a8dfb7
    //   parser.h  83a7aebb8067b898fa0975e4c627148ec2407617865b42edc91537f6bf651591
    // parser.c is ~43 MB, the biggest grammar here: a clean build's cc step is slow.
    let mut objc = c_build();
    objc.include("grammars/objc");
    objc.file("grammars/objc/parser.c");
    objc.flag_if_supported("-Wno-unused-parameter");
    objc.flag_if_supported("-Wno-unused-but-set-variable");
    objc.flag_if_supported("-Wno-trigraphs");
    objc.flag_if_supported("-utf-8"); // msvc
    objc.compile("tree-sitter-objc");
    println!("cargo:rerun-if-changed=grammars/objc");

    // COBOL grammar — vendored C. yutaro-sakamoto/tree-sitter-cobol at
    // e99dbdc3d800d5fa2796476efd60af91f6b43d93 with
    // docs/grammars/tree-sitter-cobol.patch applied (grammar.js + scanner.c);
    // parser.c is `tree-sitter generate --abi 14` output from tree-sitter-cli
    // 0.25.10 (the shipped wasm's generation is ABI 14). Its tables are
    // identical to the shipped src/extraction/wasm/tree-sitter-cobol.wasm:
    // every nextState and lookahead set of 9,362 states, 1,178 node kinds,
    // 112 fields (cobol checklist §Grammar provenance):
    //   parser.c  b36ffd31113eb1092e55f4997da493ad471680ad7cfb28825b20a98798df1776
    //   scanner.c 04a7feb8eaee7381f14dde24fd45ee798ad79f2ecc0807328897bc17d7df311b (the patch's)
    //   scanner.c bb59d0e86f9dabf862495d8860cc29654e0ee28e5131878ad133dc950811f373 (as vendored)
    // The vendored scanner.c differs from the patch's in two native-only ways
    // (docs/grammars/tree-sitter-cobol.md, "Native build"): its iswspace /
    // towlower / towupper answer from cg_wctype.h, tables taken from the
    // runtime the shipped wasm runs in (a native C library classifies
    // non-ASCII characters differently), and its two variable-length arrays
    // (which MSVC lacks) have a fixed bound. parser.c is ~40 MB.
    let mut cobol = c_build();
    cobol.include("grammars/cobol");
    cobol.file("grammars/cobol/parser.c");
    cobol.file("grammars/cobol/scanner.c");
    cobol.flag_if_supported("-Wno-unused-parameter");
    cobol.flag_if_supported("-Wno-unused-but-set-variable");
    cobol.flag_if_supported("-Wno-trigraphs");
    cobol.flag_if_supported("-utf-8"); // msvc
    cobol.compile("tree-sitter-cobol");
    println!("cargo:rerun-if-changed=grammars/cobol");

    // CFML grammars (cfscript, cfquery) — vendored C. cfmleditor/
    // tree-sitter-cfml at tag v0.26.46 (0e5d3c34a9219d5a4cad466f83aa3ca3cc3f0a70)
    // with docs/grammars/tree-sitter-cfml.patch applied to the cfquery scanner:
    // the bytes src/extraction/wasm/tree-sitter-cfscript.wasm and
    // tree-sitter-cfquery.wasm are built from (docs/grammars/tree-sitter-cfml.md).
    // The layout is upstream's, so cfquery/src/scanner.c's
    // `#include "../../common/scanner.h"` resolves as it does there. The crate
    // tree-sitter-cfml builds the unpatched scanners and cannot be patched,
    // hence the vendoring.
    //   cfscript/src/parser.c  edcbffa53d87ab4a885406a40de00e2a66aa65b1720711142027ea34beea7c8a (upstream's)
    //   cfscript/src/scanner.c 4a550bdc7cedf2f4f487314f83f52cacec4b1017a50492ebe87cb850c4543f0b (upstream's)
    //   cfquery/src/parser.c   f3f323d93763df6f361bf9c9ba9f9bb16dbe3cf2b36a893b66d1a5bf03cf3aa9 (upstream's)
    //   cfquery/src/scanner.c  95a1baf363785e205e9b3198bbbdba56b3bac766ae08aa2856b7e964b6cb9280 (patched)
    //   common/scanner.h       03d59ea0b8891effe7b29d9f9c913338a21ae377687da437dd00e3b18f91bbc7 (upstream's)
    //   common/tag.h           2a68876866d9e73ddbc0d921572e1f23e1784ea3c002f72d1c56f0fc5e5a2753 (upstream's)
    // The tag grammar (cfml), which only the CFML document reader parses with
    // (src/doc/cfml.rs), is the same tag's cfml/src unpatched (the patch
    // touches the cfquery scanner only): the bytes
    // src/extraction/wasm/tree-sitter-cfml.wasm is built from. Upstream's
    // cfml/src/tag.c only includes common/tag.h and is not compiled.
    //   cfml/src/parser.c      144307659e8f88f89dc2ee4f54ebea2c3100fc4048244d80875af2b8d9ba79ad (upstream's)
    //   cfml/src/scanner.c     d908e93380b7c692fd7e7b972961e582f238cc717330f001c3d4d9b40979853e (upstream's)
    // The scanners are compiled through cg_cfscript_scanner.c /
    // cg_cfquery_scanner.c / cg_cfml_scanner.c, which include cg_wctype.h and then the scanner
    // unchanged: the wide-character functions the scanners call answer from
    // tables taken from the wasm runtime (web-tree-sitter 0.25.10's musl), not
    // from the platform's C library, which classifies non-ASCII characters
    // differently (MSVC's 16-bit wint_t, its U+00A0 space, letters and digits
    // of every script). Flags crib the crate's bindings/rust/build.rs.
    for (lang, scanner) in [
        ("cfscript", "grammars/cfml/cg_cfscript_scanner.c"),
        ("cfquery", "grammars/cfml/cg_cfquery_scanner.c"),
        ("cfml", "grammars/cfml/cg_cfml_scanner.c"),
    ] {
        let mut cf = c_build();
        cf.include(format!("grammars/cfml/{lang}/src"));
        cf.file(format!("grammars/cfml/{lang}/src/parser.c"));
        cf.file(scanner);
        cf.flag_if_supported("-std=c11");
        cf.flag_if_supported("-Wno-unused-parameter");
        cf.flag_if_supported("-Wno-unused-value");
        cf.flag_if_supported("-Wno-unused-function");
        cf.flag_if_supported("-Wno-implicit-fallthrough");
        cf.flag_if_supported("-utf-8"); // msvc
        cf.compile(&format!("tree-sitter-{lang}"));
    }
    println!("cargo:rerun-if-changed=grammars/cfml");

    // Windows: a failed C assertion in this addon (the tree-sitter runtime's
    // and the grammars' are live: no NDEBUG) prints to stderr and ends the
    // process. Without this the CRT the addon links (the dynamic UCRT; node.exe
    // carries its own static CRT, so it never tells this one it is a console
    // program) opens a modal "Assertion failed!" dialog, and an indexer or MCP
    // server blocks behind a window nobody sees. src/crt_error_mode.c, called
    // once from the module's init (lib.rs).
    if std::env::var("CARGO_CFG_WINDOWS").is_ok() {
        c_build().file("src/crt_error_mode.c").compile("cg-crt-error-mode");
        println!("cargo:rerun-if-changed=src/crt_error_mode.c");
    }
}
