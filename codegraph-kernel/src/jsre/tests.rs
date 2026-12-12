//! Rust tests of the interface. The expectations were computed in Node
//! (V8 12.4), never written from a reading of the specification; the
//! generated proof against V8 is `__tests__/kernel-jsre.test.ts`.

use super::*;

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

fn spans(re: &JsRegex, s: &str) -> Vec<(usize, usize)> {
    let t = JsText::from_str(s);
    re.match_all(&t, 0).unwrap().iter().map(|m| (m.start(), m.end())).collect()
}

fn both(source: &str, flags: &str) -> [JsRegex; 2] {
    [JsRegex::with_tier(source, flags, Tier::Translated).unwrap(), JsRegex::with_tier(source, flags, Tier::Fallback).unwrap()]
}

#[test]
fn tiers_and_refusals() {
    assert_eq!(JsRegex::new(r"\bfoo\s+(\w+)", "g").unwrap().tier(), Tier::Translated);
    for (s, f, why) in [
        (r"(?<=a)b", "", "a lookbehind"),
        (r"a(?=b)", "", "a lookahead"),
        (r"(a)\1", "", "a back reference"),
        (r"(?:|a)*", "", "a quantified body that can match the empty string"),
        (r"(?:(a)|b)+", "", "a capture that may not take part in every iteration of a quantifier"),
    ] {
        let re = JsRegex::new(s, f).unwrap();
        assert_eq!(re.tier(), Tier::Fallback, "/{s}/{f}");
        assert_eq!(re.refusal(), Some(why), "/{s}/{f}");
    }
    // No tier reads these exactly: tier 2's `i` is not JavaScript's (with
    // `u`, it folds by its own Unicode version).
    for (s, f) in [("é", "i"), (r"(a)\1", "i"), ("[^é]", "gi"), ("a", "iu")] {
        let e = JsRegex::new(s, f).err().unwrap();
        assert!(e.0.starts_with("no exact tier"), "/{s}/{f}: {e:?}");
        assert!(JsRegex::with_tier(s, f, Tier::Fallback).unwrap().inexact().is_some());
    }
    // `\p{…}` reads the handed-over version's tables; none in this binary.
    if crate::jsunicode::runtime().is_none() {
        assert!(JsRegex::new(r"\p{Lu}", "u").is_err());
    }
    assert_eq!(JsRegex::with_unicode(r"\p{Lu}", "u", None, "16.0").unwrap().tier(), Tier::Translated);
    assert!(JsRegex::new("a{2,1}", "").is_err());
    assert!(JsRegex::new("a", "gg").is_err());
    assert_eq!(JsRegex::new(r"(?<![\w$.])return\b", "g").unwrap().tier(), Tier::Hand);
}

/// `\s` is JavaScript's (U+FEFF in, U+0085 out); `.` stops at its four line
/// terminators; `\w` and `\b` are ASCII.
#[test]
fn classes_are_javascripts() {
    for re in both(r"\s", "g") {
        assert_eq!(spans(&re, "a\u{FEFF}\u{85}\u{2028}b"), vec![(1, 2), (3, 4)]);
    }
    for re in both(r".+", "g") {
        assert_eq!(spans(&re, "ab\u{2028}cd\re\u{85}"), vec![(0, 2), (3, 5), (6, 8)]);
    }
    for re in both(r"\b\w+\b", "g") {
        assert_eq!(spans(&re, "é$ab c_1"), vec![(2, 4), (5, 8)]);
    }
}

/// Without `u`, `.` and a negated class take one unit: half of a pair.
#[test]
fn units_without_u_code_points_with_it() {
    let s = "x\u{1F600}y";
    for re in both(r"[^x]", "g") {
        assert_eq!(spans(&re, s), vec![(1, 2), (2, 3), (3, 4)]);
    }
    for re in both(r"[^x]", "gu") {
        assert_eq!(spans(&re, s), vec![(1, 3), (3, 4)]);
    }
    for re in both(r"x.y", "") {
        assert_eq!(spans_once(&re, s), None);
    }
    for re in both(r"x.y", "u") {
        assert_eq!(spans_once(&re, s), Some((0, 4)));
    }
    // An empty match advances one unit without `u`, one code point with it.
    for re in both("", "g") {
        assert_eq!(spans(&re, "\u{1F600}").len(), 3);
    }
    for re in both("", "gu") {
        assert_eq!(spans(&re, "\u{1F600}").len(), 2);
    }
}

fn spans_once(re: &JsRegex, s: &str) -> Option<(usize, usize)> {
    let t = JsText::from_str(s);
    let mut li = 0;
    re.exec(&t, &mut li).map(|m| (m.start(), m.end()))
}

/// A lone surrogate is held without loss: a unit of its own.
#[test]
fn lone_surrogates() {
    let u = vec![0x61, 0xD800, 0x62, 0xDC00];
    let t = JsText::from_units(&u);
    for re in both(r"[\uD800-\uDBFF]", "g") {
        let m: Vec<_> = re.match_all(&t, 0).unwrap().iter().map(|m| m.start()).collect();
        assert_eq!(m, vec![1]);
    }
    // With `u` the text has no code-point view: tier 2 reads it.
    let re = JsRegex::with_tier(r".", "gu", Tier::Translated).unwrap();
    assert_eq!(re.match_all(&t, 0).unwrap().len(), 4);
}

/// `i` without `u`: ASCII letters in their two cases, and nothing else.
#[test]
fn ignore_case_without_u() {
    for re in both("k", "gi") {
        assert_eq!(spans(&re, "kK\u{212A}"), vec![(0, 1), (1, 2)]);
    }
    for re in both("[^s]", "gi") {
        assert_eq!(spans(&re, "sS\u{17F}x"), vec![(2, 3), (3, 4)]);
    }
}

/// `^` and `$` under `m`: a text with `\r` or U+2028 goes to tier 2.
#[test]
fn line_anchors() {
    for re in both("^$", "gm") {
        assert_eq!(spans(&re, "a\r\nb\n\nc"), vec![(2, 2), (5, 5)]);
        assert_eq!(spans(&re, "a\n\nb\u{2029}\u{2029}"), vec![(2, 2), (5, 5), (6, 6)]);
    }
    for re in both("^a$", "") {
        assert_eq!(spans_once(&re, "a\n"), None);
    }
}

#[test]
fn last_index_with_g_and_y() {
    for re in both("a", "y") {
        let t = JsText::from_str("aab");
        let mut li = 0;
        assert!(re.exec(&t, &mut li).is_some());
        assert_eq!(li, 1);
        assert!(re.exec(&t, &mut li).is_some());
        assert_eq!(li, 2);
        assert!(re.exec(&t, &mut li).is_none());
        assert_eq!(li, 0);
    }
    for re in both("b", "g") {
        let t = JsText::from_str("aab");
        let mut li = 5;
        assert!(re.exec(&t, &mut li).is_none());
        assert_eq!(li, 0);
    }
    // Under `u` an index inside a pair stands for the pair.
    for re in both(".", "gu") {
        let t = JsText::from_str("\u{1F600}x");
        let mut li = 1;
        let m = re.exec(&t, &mut li).unwrap();
        assert_eq!((m.start(), li), (0, 2));
    }
}

#[test]
fn replace_and_substitution() {
    for re in both(r"(a)(b)?", "g") {
        let t = JsText::from_str("xaby a");
        let tpl = units("[$&|$1|$2|$`|$'|$$|$0|$01|$10|$3|$<n>]");
        let out = re.replace(&t, Replacement::Template(JsStr::Units(&tpl)), &mut 0);
        assert_eq!(
            out.to_string_lossy(),
            "x[ab|a|b|x|y a|$|$0|a|a0|$3|$<n>]y [a|a||xaby ||$|$0|a|a0|$3|$<n>]"
        );
        let mut f = |m: &Match, _: JsStr<'_>| {
            let mut s = JsString::new();
            s.push_str(&format!("<{}>", m.start()));
            s
        };
        let out = re.replace(&t, Replacement::Func(&mut f), &mut 0);
        assert_eq!(out.to_string_lossy(), "x<1>y <5>");
    }
    let re = JsRegex::new(r"(?<w>a)", "g").unwrap();
    let tpl = units("[$<w>$<x>$<w]");
    let out = re.replace(&JsText::from_str("ba"), Replacement::Template(JsStr::Units(&tpl)), &mut 0);
    assert_eq!(out.to_string_lossy(), "b[a$<w]");
    assert!(JsRegex::new("a", "").unwrap().replace_all(&JsText::from_str("a"), Replacement::Template(JsStr::Ascii(b"")), &mut 0).is_err());
}

#[test]
fn split_shapes() {
    let pieces = |re: &JsRegex, s: &str, lim: Option<u32>| -> Vec<Option<String>> {
        let t = JsText::from_str(s);
        re.split(&t, lim).into_iter().map(|p| p.map(|(a, b)| t.js().to_string_lossy(a, b))).collect()
    };
    let o = |v: &[Option<&str>]| v.iter().map(|x| x.map(String::from)).collect::<Vec<_>>();
    for re in both(r",(\s)?", "") {
        assert_eq!(pieces(&re, "a, b,c", None), o(&[Some("a"), Some(" "), Some("b"), None, Some("c")]));
        assert_eq!(pieces(&re, "a, b,c", Some(2)), o(&[Some("a"), Some(" ")]));
        assert_eq!(pieces(&re, "", None), o(&[Some("")]));
    }
    for re in both("", "") {
        assert_eq!(pieces(&re, "ab", None), o(&[Some("a"), Some("b")]));
        assert_eq!(pieces(&re, "", None), o(&[]));
    }
}

#[test]
fn search_and_match() {
    for re in both("b+", "g") {
        let t = JsText::from_str("abbcb");
        assert_eq!(re.search(&t), 1);
        let mut li = 3;
        let m = re.str_match(&t, &mut li).unwrap();
        assert_eq!(m.iter().map(|m| (m.start(), m.end())).collect::<Vec<_>>(), vec![(1, 3), (4, 5)]);
        assert_eq!(li, 0);
    }
    for re in both("b", "y") {
        assert_eq!(re.search(&JsText::from_str("ab")), -1);
    }
}

/// Every view converts offsets by a table: a 4 MB text with non-ASCII
/// characters throughout and many matches takes linear time.
#[test]
fn many_matches_on_a_large_non_ascii_text() {
    let line = "é αβγ foo_bar(x) — 😀\n";
    let s = line.repeat(4_000_000 / line.len());
    let re = JsRegex::new(r"\w+", "g").unwrap();
    let t = JsText::from_str(&s);
    let n = re.match_all(&t, 0).unwrap().len();
    // V8: two per line (`foo_bar`, `x`).
    assert_eq!(n, 2 * (4_000_000 / line.len()));
}

#[test]
fn hand_matchers_agree_with_regress() {
    let mut rng = sample::Rng::new(7);
    let vocab: &[&str] = &["return", "function", " ", ".", "$", "x", "_", "é", "\n", "returns", "(", "😀"];
    for &(source, flags) in hand::REGISTERED {
        let hand = JsRegex::new(source, flags).unwrap();
        let reg = JsRegex::with_tier(source, flags, Tier::Fallback).unwrap();
        for _ in 0..3000 {
            let n = rng.below(12);
            let s: String = (0..n).map(|_| vocab[rng.below(vocab.len() as u64) as usize]).collect();
            let t = JsText::from_str(&s);
            assert_eq!(hand.match_all(&t, 0), reg.match_all(&t, 0), "/{source}/{flags} on {s:?}");
            for start in 0..=t.len() {
                assert_eq!(hand.find_at(&t, start, true), reg.find_at(&t, start, true), "sticky at {start} on {s:?}");
            }
        }
    }
}


/// `jsre!` compiles a pattern once, at its first use.
#[test]
fn the_static_is_compiled_once() {
    let first = crate::jsre!(r"\bimport\s+(\w+)", "g") as *const JsRegex;
    let mut seen = Vec::new();
    for _ in 0..3 {
        let re = crate::jsre!(r"\bimport\s+(\w+)", "g");
        seen.push(re as *const JsRegex);
        let t = JsText::from_str("import a; import b");
        let names: Vec<_> = re.match_all(&t, 0).unwrap().iter().map(|m| m.get(1).unwrap()).collect();
        assert_eq!(names, vec![(7, 8), (17, 18)]);
    }
    // Each call site has a static of its own; a loop runs one site.
    assert!(seen.windows(2).all(|w| w[0] == w[1]));
    let _ = first;
}


/// `regex-syntax` negates a class holding both U+D7FF and U+E000 wrongly
/// (`[^\x{3001}-\x{D7FF}\x{E000}-\x{FEFE}]` matched U+D7FF): the
/// translator writes every set as the positive class of its view
/// characters, never `[^…]`.
#[test]
fn negated_sets_around_the_surrogate_block() {
    for re in both(r"[^\S]", "g") {
        assert_eq!(spans(&re, "\u{D7FF}\n\u{E000}"), vec![(1, 2)]);
    }
    for re in both(r"[^\S]", "gu") {
        assert_eq!(spans(&re, "\u{D7FF}\n\u{E000}"), vec![(1, 2)]);
    }
    assert!(!JsRegex::with_tier(r"[^\S]", "g", Tier::Translated).unwrap().translated().unwrap().contains("[^"));
}

/// Under `u`, `exec` from inside a pair steps back to its lead (the
/// specification's reading of `lastIndex` there). The exception REPRODUCES
/// V8 12.4, not the specification: a lone astral character, without `i` or
/// `y`, which V8 searches as a plain string and does not step back for
/// (`/😀/gu` finds the next one). V8 13.6 steps back there too; the profile
/// says which (`engine::Profile::lone_astral_atom_steps_back`), and the tests
/// here run under 12.4's.
#[test]
fn step_back_inside_a_pair() {
    let t = JsText::from_str("\u{1F600}x\u{1F600}");
    for (src, flags, want) in [("\u{1F600}", "gu", 3), ("(?:\u{1F600})", "gu", 0), ("\u{1F600}", "giu", 0), ("\u{1F600}x", "gu", 0)] {
        // `i` with `u` has no exact tier; its stepping is still V8's in tier 2.
        let re = JsRegex::new(src, flags).or_else(|_| JsRegex::with_tier(src, flags, Tier::Fallback)).unwrap();
        let mut li = 1;
        assert_eq!(re.exec(&t, &mut li).map(|m| m.start()), Some(want), "/{src}/{flags}");
    }
}

/// `\p{…}` is read from the given Unicode version's tables, so the layer's
/// two property patterns are translated; a version with no table, a property
/// the tables do not hold, and `i` with `u` have no exact tier.
#[test]
fn property_escapes_follow_the_unicode_version() {
    for (s, f) in [(r"^\p{Lu}", "u"), (r"^[\p{L}\p{Nd}_]*", "u"), (r"\P{L}+", "gu")] {
        assert_eq!(JsRegex::with_unicode(s, f, None, "16.0").unwrap().tier(), Tier::Translated, "/{s}/{f}");
        let e = JsRegex::with_unicode(s, f, None, "99.0").err().unwrap();
        assert!(e.0.starts_with("no exact tier"), "/{s}/{f} under 99.0: {e:?}");
    }
    for (s, f) in [(r"\p{L}[\W.]", "iu"), (r"\p{L}[c\u0131\W.]", "gimu"), (r"\p{Script=Greek}", "u"), (r"(?<n>a)", "v")] {
        let e = JsRegex::with_unicode(s, f, None, "16.0").err().unwrap_or_else(|| panic!("/{s}/{f} kept a tier"));
        assert!(e.0.starts_with("no exact tier"), "/{s}/{f}: {e:?}");
    }
    // A letter Unicode 17 added: a letter there, not in 16.
    let t = JsText::from_str("\u{10940}");
    let l16 = JsRegex::with_unicode(r"\p{L}", "u", None, "16.0").unwrap();
    let l17 = JsRegex::with_unicode(r"\p{L}", "u", None, "17.0").unwrap();
    assert!(!l16.find_at(&t, 0, false).is_some() && l17.find_at(&t, 0, false).is_some());
}

/// `jsre_try!` answers None where `JsRegex::new` has no exact tier.
#[test]
fn the_fallible_static() {
    assert!(crate::jsre_try!(r"\w+", "g").is_some());
    assert!(crate::jsre_try!("k", "iu").is_none());
}

/// V8 12.4's interpreter and its compiled code can disagree on a positive
/// lookahead inside a quantifier (measured with `--regexp-interpret-all`
/// against `--regexp-tier-up-ticks=0`): no exact tier, at any count or
/// depth; a negative lookahead or a lookbehind keeps its tier.
#[test]
fn shapes_v8_answers_two_ways() {
    for (s, f) in [
        (r"(?:(?=a)ax)+\t ", ""),
        (r"((?=a)ax)+\t ", ""),
        (r"(?:(?=a)a{1){1,}((?:\t) )", "s"),
        (r"(?:(?=a)ax){0,5}\t ", ""),
        (r"((?=a)ax){0,5}\t ", "y"),
        (r"(?:(?=a)ax|b){1,5}\t ", ""),
        (r"(?:(?:(?=a)ax){1,3})+\t ", ""),
        (r"(?:(?=a)ax){1,3}\t ", ""),
        (r"(?:x(?=a)ax)?", ""),
    ] {
        let e = JsRegex::new(s, f).err().unwrap_or_else(|| panic!("/{s}/{f} kept a tier"));
        assert!(e.0.starts_with("no exact tier"), "/{s}/{f}: {e:?}");
    }
    for (s, f) in [(r"(?:(?!b)ax)+\t ", ""), (r"(?:(?<=x|^)ax)+\t ", ""), (r"(?=a)(?:ax)+\t ", "")] {
        assert!(JsRegex::new(s, f).is_ok(), "/{s}/{f}");
    }
}

/// V8 under `u` reads a raw astral character right after a reference to a
/// group not opened yet as its trail unit alone (`/\1😀()/u` matches a lone
/// `\ude00` and not `a😀`): no exact tier. Written any other way it is read
/// right and keeps its tier.
#[test]
fn forward_reference_before_a_raw_astral_character() {
    for (s, f) in [("\\1\u{1F600}()", "u"), ("()\\2\u{1F600}()", "u"), ("\\1\u{1F600}+()", "gu"), ("(?:\\1\u{1F600})()", "u")] {
        let e = JsRegex::new(s, f).err().unwrap_or_else(|| panic!("/{s}/{f} kept a tier"));
        assert!(e.0.starts_with("no exact tier"), "/{s}/{f}: {e:?}");
    }
    for (s, f) in [("\\1a\u{1F600}()", "u"), ("\\1\\u{1F600}()", "u"), ("\\1[\u{1F600}]()", "u"), ("()\\1\u{1F600}", "u"), ("\\1\u{1F600}()", "")] {
        assert!(JsRegex::new(s, f).is_ok(), "/{s}/{f}");
    }
}

/// The V8 gate: under a V8 version the proof has not run under, no pattern
/// has an exact tier (whatever its shape); under 12.4 it keeps its tier.
#[test]
fn the_v8_gate() {
    for (s, f) in [(r"\w+", "g"), (r"(?<=a)b", ""), (r"(?<![\w$.])return\b", "g")] {
        assert!(JsRegex::with_runtime(s, f, None, None, "12.4.254.21-node.33").is_ok(), "/{s}/{f} under 12.4");
        assert!(JsRegex::with_runtime(s, f, None, None, "13.6.233.17-node.58").is_ok(), "/{s}/{f} under 13.6");
        for v in ["13.5.1", "14.0.1", "12.5.0"] {
            let e = JsRegex::with_runtime(s, f, None, None, v).err().unwrap();
            assert!(e.0.starts_with("no exact tier"), "/{s}/{f} under {v}: {e:?}");
        }
    }
}

/// What differs between the V8 profiles, each measured (12.4 on Node 22.22,
/// 13.6 on Node 24.22.1).
#[test]
fn v8_profiles() {
    const V12: &str = "12.4.254.21-node.33";
    const V13: &str = "13.6.233.17-node.58";
    // A lone astral atom from inside a pair: 12.4 does not step back, 13.6 does.
    let t = JsText::from_str("\u{1F600}\u{1F600}\u{1F600}");
    for (v, want) in [(V12, 2), (V13, 0)] {
        for tier in [Tier::Translated, Tier::Fallback] {
            let re = JsRegex::with_runtime("\u{1F600}", "gu", Some(tier), None, v).unwrap();
            let mut li = 1;
            assert_eq!(re.exec(&t, &mut li).map(|m| m.start()), Some(want), "V8 {v} {tier:?}");
        }
    }
    // Every other form steps back under both (measured: y, gy, a class, a group, a quantified atom, `.`).
    for (s, f) in [("\u{1F600}", "yu"), ("[\u{1F600}]", "gu"), ("(?:\u{1F600})", "gu"), ("\u{1F600}+", "gu"), (".", "gu")] {
        for v in [V12, V13] {
            let re = JsRegex::with_runtime(s, f, None, None, v).unwrap();
            let mut li = 1;
            assert_eq!(re.exec(&t, &mut li).map(|m| m.start()), Some(0), "/{s}/{f} under {v}");
        }
    }
    // Modifiers and a group name used twice: a SyntaxError in 12.4, read by 13.6 (no exact tier in the kernel).
    for (s, f) in [("(?i:a)", ""), ("(?-i:a)", ""), ("(?i-m:a)", ""), ("(?<a>x)|(?<a>y)", "")] {
        let e12 = JsRegex::with_runtime(s, f, None, None, V12).err().unwrap();
        assert!(e12.0.starts_with("Invalid regular expression"), "/{s}/{f} under 12.4: {e12:?}");
        let e13 = JsRegex::with_runtime(s, f, None, None, V13).err().unwrap();
        assert!(e13.0.starts_with("no exact tier"), "/{s}/{f} under 13.6: {e13:?}");
    }
    // A flag group V8 13.6 also rejects is still a SyntaxError there.
    assert!(JsRegex::with_runtime("(?z:a)", "", None, None, V13).err().unwrap().0.starts_with("Invalid regular expression"));
}

/// A braced count that is not fixed, inside a quantifier that repeats: tier 2
/// differs from V8 (`/-((\s{2,3})+.){2}/` on `-     h`, found under Node 24's
/// fuzz and the same under 12.4), so no exact tier.
#[test]
fn braced_counts_inside_repeats() {
    // Refused by the translator (a lookbehind): tier 2 would be the tier, and it is not exact.
    let e = JsRegex::new(r"-((?<=)(\s{2,3})+.){2}", "").err().unwrap_or_else(|| panic!("kept a tier"));
    assert!(e.0.starts_with("no exact tier"), "{e:?}");
    // The translator reads the plain shape (tier 1); tier 2 beside it is marked not exact.
    let re = JsRegex::new(r"-((\s{2,3})+.){2}", "").unwrap();
    assert_eq!(re.tier(), Tier::Translated);
    assert!(JsRegex::with_tier(r"-((\s{2,3})+.){2}", "", Tier::Fallback).unwrap().inexact().is_some());
}

/// Searches over one text cost about linearly as the text grows: the text is read as ASCII once, not on every
/// search (a search per match of a text of N matches was N times the text's length before). Each size is timed
/// as the least of three runs over the same searches; the count of matches is checked against a byte count.
#[test]
fn searches_over_one_text_grow_linearly() {
    let re = JsRegex::new("[{}]", "g").unwrap();
    let mut times: Vec<f64> = Vec::new();
    for lines in [500usize, 2000, 8000, 32000] {
        let source = "fn f() { x { y } }\n".repeat(lines);
        let want = source.bytes().filter(|&b| b == b'{' || b == b'}').count();
        let t = JsText::from_str(&source);
        let mut best = f64::MAX;
        for _ in 0..3 {
            let t0 = std::time::Instant::now();
            let mut found = 0usize;
            let mut from = 0usize;
            while let Some(m) = re.find_at(&t, from, false) {
                found += 1;
                from = m.get(0).unwrap().1;
            }
            best = best.min(t0.elapsed().as_secs_f64() * 1000.0);
            assert_eq!(found, want, "matches of a text of {lines} lines");
        }
        println!("JSRE-GROWTH lines={lines} matches={want} ms={best:.3}");
        times.push(best);
    }
    for k in 1..times.len() {
        let prev = times[k - 1].max(1.0);
        assert!(times[k] < 8.0 * prev, "each step under 8 times the last (ms per size: {times:?})");
    }
}
