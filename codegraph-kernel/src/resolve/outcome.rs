//! What a ported function is given (the reference) and what it answers (the
//! outcome), and the packed record an outcome crosses back in
//! (`src/resolution/kernel-route.ts`, `decodeOutcome`, is the other half).
//!
//! Record (little-endian; `str` is a u32 byte length then UTF-8, a length of
//! `NONE` meaning `undefined`):
//!
//! ```text
//! u8  tag: 0 undefined (not mine), 1 null (stop: no edge), 2 false, 3 true,
//!          4 a ResolvedRef, 5 defer (the kernel cannot answer exactly; the
//!          route runs the reference), then for a defer: str reason, and nothing else
//! for a ResolvedRef:
//!   f64 confidence
//!   u8  resolvedBy (RESOLVED_BY index)
//!   u8  edgeKind: 0xFF absent, else EDGE_KINDS index
//!   u8  byName: 0 absent, 1 false, 2 true
//!   u8  pad
//!   str targetNodeId
//!   u32 metadata pair count (NONE: no `metadata` key), then per pair:
//!       str key, str value as JSON text (NONE: the value `undefined`)
//!   u32 alsoTargets count (NONE: no `alsoTargets` key), then per target:
//!       str targetNodeId, then a metadata block as above
//! then (every tag but defer) the writes the function made to the reference
//! object, which the route applies to the caller's own object:
//!   u32 count, then per write: str field, str value as JSON text
//! ```
//!
//! `original` never crosses: a ResolvedRef's `original` is always the
//! reference the function was called with, and the route puts the caller's
//! own object there (identity matters: `persistDeferredReferences` matches
//! by it).

#[cfg(test)]
use super::json;
use super::json::Json;
use crate::buffers::{EDGE_KINDS, NONE};

/// `UnresolvedRef` (src/resolution/types.ts), as handed over by `resolveBegin`.
#[derive(Clone, Debug, PartialEq)]
pub struct Ref {
    pub from_node_id: String,
    pub reference_name: String,
    pub reference_kind: String,
    /// JavaScript numbers: the reference indexes and slices with them as they are.
    pub line: f64,
    pub column: f64,
    pub file_path: String,
    pub language: String,
    pub candidates: Option<Vec<String>>,
    pub row_id: Option<f64>,
    pub name_tail: Option<String>,
}

impl Ref {
    pub fn new(from_node_id: &str, reference_name: &str, reference_kind: &str, line: f64, column: f64, file_path: &str, language: &str) -> Ref {
        Ref {
            from_node_id: from_node_id.into(),
            reference_name: reference_name.into(),
            reference_kind: reference_kind.into(),
            line,
            column,
            file_path: file_path.into(),
            language: language.into(),
            candidates: None,
            row_id: None,
            name_tail: None,
        }
    }
}

/// `ResolvedRef['resolvedBy']`, in the order the record numbers them.
pub const RESOLVED_BY: [&str; 8] =
    ["exact-match", "import", "qualified-name", "framework", "fuzzy", "instance-method", "file-path", "function-ref"];

/// Metadata as ordered (key, value) pairs; a value of `None` is `undefined`.
pub type Metadata = Vec<(String, Option<Json>)>;

#[derive(Clone, Debug, PartialEq)]
pub struct AlsoTarget {
    pub target_node_id: String,
    pub metadata: Option<Metadata>,
}

/// `ResolvedRef` without `original` (always the reference given).
#[derive(Clone, Debug, PartialEq)]
pub struct Resolved {
    pub target_node_id: String,
    pub confidence: f64,
    pub resolved_by: &'static str,
    pub edge_kind: Option<&'static str>,
    pub metadata: Option<Metadata>,
    pub by_name: Option<bool>,
    pub also_targets: Option<Vec<AlsoTarget>>,
}

impl Resolved {
    pub fn new(target_node_id: &str, confidence: f64, resolved_by: &'static str) -> Resolved {
        Resolved { target_node_id: target_node_id.into(), confidence, resolved_by, edge_kind: None, metadata: None, by_name: None, also_targets: None }
    }
}

/// A ported function's answer.
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    /// `undefined`: not mine, the next strategy runs.
    NotMine,
    /// `null`: no edge, and no other strategy may guess one.
    Stop,
    Bool(bool),
    Resolved(Resolved),
    /// The kernel cannot answer this call exactly (a value it cannot read, a
    /// callback that failed): the route answers it with the reference.
    Defer(String),
}

fn put_u32(b: &mut Vec<u8>, v: u32) {
    b.extend_from_slice(&v.to_le_bytes());
}

fn put_str(b: &mut Vec<u8>, s: &str) {
    put_u32(b, s.len() as u32);
    b.extend_from_slice(s.as_bytes());
}

fn put_metadata(b: &mut Vec<u8>, m: &Option<Metadata>) {
    match m {
        None => put_u32(b, NONE),
        Some(pairs) => {
            put_u32(b, pairs.len() as u32);
            for (k, v) in pairs {
                put_str(b, k);
                match v {
                    None => put_u32(b, NONE),
                    Some(v) => put_str(b, &v.to_text()),
                }
            }
        }
    }
}

/// The record of `outcome`, with the writes made to the reference.
pub fn encode(outcome: &Outcome, ref_writes: &[(String, Json)]) -> Vec<u8> {
    let mut b = Vec::with_capacity(64);
    match outcome {
        Outcome::NotMine => b.push(0),
        Outcome::Stop => b.push(1),
        Outcome::Bool(false) => b.push(2),
        Outcome::Bool(true) => b.push(3),
        Outcome::Defer(reason) => {
            b.push(5);
            put_str(&mut b, reason);
            return b;
        }
        Outcome::Resolved(r) => {
            b.push(4);
            b.extend_from_slice(&r.confidence.to_le_bytes());
            b.push(RESOLVED_BY.iter().position(|x| *x == r.resolved_by).expect("a resolvedBy of the table") as u8);
            b.push(match r.edge_kind {
                None => 0xFF,
                Some(k) => EDGE_KINDS.iter().position(|x| *x == k).expect("an edge kind of the table") as u8,
            });
            b.push(match r.by_name {
                None => 0,
                Some(false) => 1,
                Some(true) => 2,
            });
            b.push(0);
            put_str(&mut b, &r.target_node_id);
            put_metadata(&mut b, &r.metadata);
            match &r.also_targets {
                None => put_u32(&mut b, NONE),
                Some(list) => {
                    put_u32(&mut b, list.len() as u32);
                    for t in list {
                        put_str(&mut b, &t.target_node_id);
                        put_metadata(&mut b, &t.metadata);
                    }
                }
            }
        }
    }
    put_u32(&mut b, ref_writes.len() as u32);
    for (field, value) in ref_writes {
        put_str(&mut b, field);
        put_str(&mut b, &value.to_text());
    }
    b
}

/// Test support: the outcome of a record (the inverse of [`encode`]).
#[cfg(test)]
pub fn decode(b: &[u8]) -> (Outcome, Vec<(String, Json)>) {
    struct R<'a>(&'a [u8], usize);
    impl R<'_> {
        fn u8(&mut self) -> u8 {
            self.1 += 1;
            self.0[self.1 - 1]
        }
        fn u32(&mut self) -> u32 {
            self.1 += 4;
            u32::from_le_bytes(self.0[self.1 - 4..self.1].try_into().unwrap())
        }
        fn str(&mut self) -> Option<String> {
            let n = self.u32();
            if n == NONE {
                return None;
            }
            self.1 += n as usize;
            Some(String::from_utf8(self.0[self.1 - n as usize..self.1].to_vec()).unwrap())
        }
        fn meta(&mut self) -> Option<Metadata> {
            let n = self.u32();
            if n == NONE {
                return None;
            }
            Some((0..n).map(|_| (self.str().unwrap(), self.str().map(|t| json::parse(&t).unwrap()))).collect())
        }
    }
    let mut r = R(b, 0);
    let outcome = match r.u8() {
        0 => Outcome::NotMine,
        1 => Outcome::Stop,
        2 => Outcome::Bool(false),
        3 => Outcome::Bool(true),
        5 => return (Outcome::Defer(r.str().unwrap()), Vec::new()),
        _ => {
            r.1 += 8;
            let confidence = f64::from_le_bytes(b[1..9].try_into().unwrap());
            let resolved_by = RESOLVED_BY[r.u8() as usize];
            let ek = r.u8();
            let bn = r.u8();
            r.u8();
            let target_node_id = r.str().unwrap();
            let metadata = r.meta();
            let n = r.u32();
            let also_targets = if n == NONE {
                None
            } else {
                Some((0..n).map(|_| AlsoTarget { target_node_id: r.str().unwrap(), metadata: r.meta() }).collect())
            };
            Outcome::Resolved(Resolved {
                target_node_id,
                confidence,
                resolved_by,
                edge_kind: if ek == 0xFF { None } else { Some(EDGE_KINDS[ek as usize]) },
                metadata,
                by_name: match bn {
                    0 => None,
                    1 => Some(false),
                    _ => Some(true),
                },
                also_targets,
            })
        }
    };
    let n = r.u32();
    let writes = (0..n).map(|_| (r.str().unwrap(), json::parse(&r.str().unwrap()).unwrap())).collect();
    (outcome, writes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_outcome_round_trips() {
        let mut full = Resolved::new("method:1", 0.9, "instance-method");
        full.edge_kind = Some("navigates");
        full.by_name = Some(false);
        full.metadata = Some(vec![("z".into(), Some(Json::Str("a".into()))), ("a".into(), None), ("n".into(), Some(Json::Num(2.0)))]);
        full.also_targets = Some(vec![AlsoTarget { target_node_id: "x".into(), metadata: None }, AlsoTarget { target_node_id: "y".into(), metadata: Some(vec![]) }]);
        for o in [Outcome::NotMine, Outcome::Stop, Outcome::Bool(true), Outcome::Bool(false), Outcome::Resolved(Resolved::new("f", 0.95, "file-path")), Outcome::Resolved(full)] {
            let writes = vec![("nameTail".to_string(), Json::Str("x".into()))];
            assert_eq!(decode(&encode(&o, &writes)), (o.clone(), writes));
            assert_eq!(decode(&encode(&o, &[])), (o, vec![]));
        }
        assert_eq!(decode(&encode(&Outcome::Defer("why".into()), &[])).0, Outcome::Defer("why".into()));
    }

    /// The metadata's key order is the record's order: it is what the edge's JSON stores.
    #[test]
    fn metadata_keeps_its_order() {
        let mut r = Resolved::new("t", 0.5, "framework");
        r.metadata = Some(vec![("b".into(), Some(Json::Bool(true))), ("a".into(), Some(Json::Null))]);
        let (o, _) = decode(&encode(&Outcome::Resolved(r.clone()), &[]));
        let Outcome::Resolved(back) = o else { panic!() };
        assert_eq!(back.metadata.unwrap().iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(), ["b", "a"]);
    }
}
