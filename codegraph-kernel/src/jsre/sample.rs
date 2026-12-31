//! Texts for the proof: strings generated from a pattern's tree (most of
//! which the pattern matches, the rest near misses), and the pattern's own
//! vocabulary (its literals, its classes' members and their neighbours).
//! Only the tests and the sweeps use these; V8 is the judge of every text.

use super::parse::{parse, Flags, Node, Ranges};

/// A small deterministic generator (xorshift64*).
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Rng {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    pub fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    pub fn below(&mut self, n: u64) -> u64 {
        if n == 0 {
            0
        } else {
            self.next() % n
        }
    }
}

/// Characters that stand at an edge of JavaScript's semantics.
const EDGE: &[u32] = &[
    0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0x85, 0xA0, 0x1680, 0x180E, 0x2000, 0x200A, 0x200B, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000,
    0xFEFF, 0xE9, 0xC9, 0xDF, 0x3A3, 0x3C3, 0x3C2, 0x212A, 0x17F, 0x130, 0x131, 0x24, 0x5F, 0x2E, 0x2D, 0x30, 0x39, 0x41, 0x5A, 0x61,
    0x7A, 0x6B, 0x4B, 0x73, 0x53, 0x1F600, 0xD83D, 0xDE00, 0x00,
];

fn push_char(out: &mut Vec<u16>, c: u32, unicode: bool) {
    if unicode {
        if let Some(ch) = char::from_u32(c) {
            let mut b = [0u16; 2];
            out.extend_from_slice(ch.encode_utf16(&mut b));
        } else {
            out.push(c as u16); // a lone surrogate
        }
    } else if c > 0xFFFF {
        let mut b = [0u16; 2];
        out.extend_from_slice(char::from_u32(c).unwrap().encode_utf16(&mut b));
    } else {
        out.push(c as u16);
    }
}

fn pick_in(rng: &mut Rng, set: &Ranges) -> Option<u32> {
    if set.0.is_empty() {
        return None;
    }
    let (lo, hi) = set.0[rng.below(set.0.len() as u64) as usize];
    Some(lo + rng.below(u64::from(hi - lo) + 1) as u32)
}

struct Gen<'a> {
    rng: &'a mut Rng,
    unicode: bool,
    ignore_case: bool,
    caps: Vec<Option<Vec<u16>>>,
}

impl<'a> Gen<'a> {
    fn any_char(&mut self) -> u32 {
        if self.rng.below(3) == 0 {
            EDGE[self.rng.below(EDGE.len() as u64) as usize]
        } else {
            0x20 + self.rng.below(0x5F) as u32
        }
    }

    fn node(&mut self, n: &Node, out: &mut Vec<u16>, depth: u32) {
        match n {
            Node::Empty | Node::Start | Node::End | Node::WordBoundary | Node::NotWordBoundary => {
                if matches!(n, Node::Start | Node::End) && self.rng.below(4) == 0 {
                    out.push(0x0A);
                }
            }
            Node::Char(c) => {
                let mut c = *c;
                if self.ignore_case && c < 0x80 && (c as u8).is_ascii_alphabetic() && self.rng.below(2) == 0 {
                    c ^= 0x20;
                }
                push_char(out, c, self.unicode);
            }
            Node::Set { set, negated } => {
                let c = if *negated {
                    let mut c = self.any_char();
                    for _ in 0..8 {
                        if !set.contains(c) {
                            break;
                        }
                        c = self.any_char();
                    }
                    c
                } else {
                    pick_in(self.rng, set).unwrap_or(0x78)
                };
                push_char(out, c, self.unicode);
            }
            Node::Dot => {
                let c = self.any_char();
                push_char(out, c, self.unicode);
            }
            Node::Alt(v) => {
                let k = self.rng.below(v.len() as u64) as usize;
                self.node(&v[k], out, depth + 1);
            }
            Node::Concat(v) => {
                for c in v {
                    self.node(c, out, depth + 1);
                }
            }
            Node::Group(b, i) => {
                let start = out.len();
                self.node(b, out, depth + 1);
                if let Some(i) = i {
                    let i = *i as usize;
                    if self.caps.len() <= i {
                        self.caps.resize(i + 1, None);
                    }
                    self.caps[i] = Some(out[start..].to_vec());
                }
            }
            Node::Repeat { body, min, max, .. } => {
                let hi = max.unwrap_or(min.saturating_add(3)).min(min.saturating_add(3)).min(40);
                let lo = (*min).min(40);
                let n = if depth > 12 { lo } else { lo + self.rng.below(u64::from(hi.saturating_sub(lo)) + 1) as u32 };
                for _ in 0..n {
                    self.node(body, out, depth + 1);
                }
            }
            Node::Look { negative, body, .. } => {
                if !negative && self.rng.below(2) == 0 {
                    self.node(body, out, depth + 1);
                }
            }
            Node::BackRef(i) => {
                if let Some(Some(c)) = self.caps.get(*i as usize) {
                    out.extend_from_slice(&c.clone());
                }
            }
            Node::NamedBackRef(_) => {}
        }
    }
}

/// `count` strings generated from the pattern (empty when the parser does
/// not read it).
pub fn samples(source: &str, flags: &str, seed: u64, count: usize) -> Vec<Vec<u16>> {
    let Ok(f) = Flags::parse(flags) else { return Vec::new() };
    let Ok(p) = parse(source, &f) else { return Vec::new() };
    let mut rng = Rng::new(seed);
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        let mut g = Gen { rng: &mut rng, unicode: f.unicode, ignore_case: f.ignore_case, caps: Vec::new() };
        let mut s = Vec::new();
        g.node(&p.root, &mut s, 0);
        out.push(s);
    }
    out
}

/// The pattern's vocabulary: each literal run, each class's members at its
/// edges and their neighbours, as short strings.
pub fn vocabulary(source: &str, flags: &str) -> Vec<Vec<u16>> {
    let Ok(f) = Flags::parse(flags) else { return Vec::new() };
    let Ok(p) = parse(source, &f) else { return Vec::new() };
    let mut out: Vec<Vec<u16>> = Vec::new();
    let mut run: Vec<u16> = Vec::new();
    fn walk(n: &Node, out: &mut Vec<Vec<u16>>, run: &mut Vec<u16>, u: bool) {
        match n {
            Node::Char(c) => push_char(run, *c, u),
            Node::Concat(v) => {
                for c in v {
                    walk(c, out, run, u);
                }
            }
            other => {
                if !run.is_empty() {
                    out.push(std::mem::take(run));
                }
                match other {
                    Node::Set { set, .. } => {
                        for &(lo, hi) in set.0.iter().take(24) {
                            for c in [lo.saturating_sub(1), lo, hi, hi + 1] {
                                let mut s = Vec::new();
                                push_char(&mut s, c.min(0x10FFFF), u);
                                out.push(s);
                            }
                        }
                    }
                    Node::Alt(v) => {
                        for c in v {
                            walk(c, out, run, u);
                            if !run.is_empty() {
                                out.push(std::mem::take(run));
                            }
                        }
                    }
                    Node::Group(b, _) | Node::Repeat { body: b, .. } | Node::Look { body: b, .. } => {
                        walk(b, out, run, u);
                        if !run.is_empty() {
                            out.push(std::mem::take(run));
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    walk(&p.root, &mut out, &mut run, f.unicode);
    if !run.is_empty() {
        out.push(run);
    }
    out.sort();
    out.dedup();
    out
}
