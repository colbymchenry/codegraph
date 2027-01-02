/**
 * A Rust function passed as a value inside a macro's arguments,
 * `json!({ "rows": items.iter().filter_map(row).collect::<Vec<_>>() })`, is
 * referenced as it is outside one (#3484).
 *
 * Tree-sitter leaves a macro's arguments as a flat token tree, so the walk
 * that captures function values (#756) never saw them: the calls in an
 * expression macro's arguments were read back from the tokens (#3251), the
 * values were not. They are read at the places plain code has them: a call's
 * arguments, a struct literal's fields, an array's elements, and the elements
 * of `vec!` itself. A value is a name alone or a path alone (#3254).
 *
 * A macro the file declares with `macro_rules!` is read as well when its own
 * rules say its arguments are Rust code: fragments matched as `expr`,
 * `literal`, `block` or `stmt`, and `tt` fragments the rule writes back as
 * code (`$($t)*` in the expansion, or in the arguments of an expression
 * macro such as `eprintln!`). Before, such a macro was not read at all, its
 * calls included. A macro that drops its tokens, hands them to another macro
 * or matches an identifier is left alone, and so is one declared elsewhere.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const MAIN = `// Text that is not ASCII, ahead of the declarations the reader looks up by offset: é ✓ 🚀
use serde_json::json;

mod checks {
    pub fn positive(v: &u64) -> bool {
        *v > 0
    }
}

struct Graph {
    nodes: Vec<u64>,
}

impl Graph {
    fn counts(&self) -> usize {
        self.nodes.len()
    }

    fn total(graphs: &[Graph]) -> usize {
        assert!(graphs.iter().map(Self::counts).sum::<usize>() < 100);
        0
    }
}

struct Route {
    path: &'static str,
    handler: fn(),
}

struct Item {
    count: usize,
    name: String,
}

struct Marker;

fn row(v: &u64) -> Option<String> {
    Some(v.to_string())
}

fn pred(v: &u64) -> bool {
    *v > 0
}

fn label(v: &u64) -> String {
    v.to_string()
}

fn on_a() {}

fn on_b() {}

fn register(f: fn()) -> usize {
    f();
    1
}

fn takes(_m: Marker) -> usize {
    1
}

fn shout(s: &str) -> String {
    s.to_uppercase()
}

fn double(n: usize) -> usize {
    n * 2
}

// Functions named as the locals, parameters and fields below are.
fn name() -> String {
    String::new()
}

fn count() -> usize {
    0
}

macro_rules! wrap {
    ($($t:tt)*) => { $($t)* };
}

macro_rules! check {
    ($e:expr) => {
        if !$e {
            return false;
        }
    };
    ($e:expr, $($arg:tt)+) => {
        if !$e {
            eprintln!($($arg)+);
            return false;
        }
    };
}

macro_rules! stringly {
    ($($t:tt)*) => { stringify!($($t)*) };
}

macro_rules! dropped {
    ($($t:tt)*) => {};
}

macro_rules! keyed {
    ($key:ident => $($t:tt)*) => { $($t)* };
}

macro_rules! count_tts {
    () => { 0usize };
    ($head:tt $($tail:tt)*) => { 1usize + count_tts!($($tail)*) };
}

// ---- the issue ----

fn plain(items: Vec<u64>) -> Vec<String> {
    items.iter().filter_map(row).collect()
}

fn in_macro(items: Vec<u64>) -> Vec<String> {
    wrap!(items.iter().filter_map(row).collect())
}

fn in_json(items: Vec<u64>) -> serde_json::Value {
    json!({ "rows": items.iter().filter_map(row).collect::<Vec<_>>() })
}

// ---- expression macros ----

fn in_assert(items: &[u64]) {
    assert!(items.iter().all(pred));
}

fn in_assert_eq(items: &[u64]) {
    assert_eq!(items.iter().map(label).count(), 3, "count of {}", items.len());
}

fn in_format(items: &[u64]) -> String {
    format!("{:?}", items.iter().map(label).collect::<Vec<_>>())
}

fn in_vec() -> Vec<fn()> {
    vec![on_a, on_b]
}

fn in_vec_repeat() -> Vec<fn()> {
    vec![on_a; 3]
}

fn length_is_no_value() -> Vec<u8> {
    #[allow(non_upper_case_globals)]
    const count: usize = 3;
    vec![0u8; count]
}

fn in_array() -> usize {
    dbg!([on_a, on_b].len())
}

fn in_struct_literal() -> Vec<Route> {
    vec![Route { path: "/", handler: on_a }, Route { path: "/b", handler: on_b }]
}

fn in_function_call() -> usize {
    dbg!(register(on_a))
}

fn in_nested_macro(items: &[u64]) {
    println!("{}", format!("{:?}", items.iter().map(label).collect::<Vec<_>>()));
}

fn through_path(items: &[u64]) -> bool {
    assert!(items.iter().all(checks::positive));
    true
}

fn through_path_plain(items: &[u64]) -> bool {
    items.iter().all(checks::positive)
}

fn twice(items: &[u64]) -> bool {
    assert!(items.iter().all(pred) && items.iter().any(pred));
    true
}

fn called_not_passed(items: &[u64]) {
    println!("{}", items.iter().filter(|v| pred(v)).count());
}

// ---- no function value ----

fn variable_in_format(name: &str) -> String {
    format!("{} {name}", name)
}

fn parameter_as_argument(name: &str) -> String {
    format!("{}", shout(name))
}

fn local_as_argument() -> String {
    let count = 3;
    format!("{}", double(count))
}

fn field_in_format(item: &Item) -> String {
    format!("{} {}", item.name, item.count)
}

fn field_as_argument(item: &Item) -> String {
    format!("{}", double(item.count))
}

fn closure_parameter(items: &[usize]) -> Vec<usize> {
    dbg!(items.iter().map(|count| double(*count)).collect::<Vec<_>>());
    vec![items.iter().map(|&count| double(count)).sum()]
}

fn condition_binding(items: &[Option<usize>]) -> bool {
    assert!(items.iter().all(|it| if let Some(count) = it { *count > 0 } else { true }));
    true
}

fn arm_binding(v: Option<usize>) -> usize {
    dbg!(match v { Some(count) => count, None => 0 })
}

fn struct_pattern(item: &Item) -> bool {
    assert!({ let Item { count: name, .. } = item; *name > 0 });
    true
}

fn slice_pattern(pair: [usize; 2]) -> usize {
    dbg!({ let [count, _] = pair; count })
}

fn in_matches(v: Option<usize>) -> bool {
    matches!(v, Some(count) if count > 0)
}

fn binding_then_value(items: &[Option<usize>]) -> usize {
    assert!(items.iter().all(|it| if let Some(count) = it { *count > 0 } else { true }));
    measure(count)
}

fn measure(f: fn() -> usize) -> usize {
    f()
}

fn type_as_argument() -> usize {
    dbg!(takes(Marker))
}

// ---- macros the file declares ----

fn call_in_wrap() -> usize {
    wrap!(count())
}

fn value_in_check(items: &[u64]) -> bool {
    check!(items.iter().all(pred));
    true
}

fn value_in_check_message(items: &[u64]) -> bool {
    check!(!items.is_empty(), "{}", items.iter().map(label).count());
    true
}

fn through_crate_path(items: &[u64]) -> bool {
    crate::check!(items.iter().all(pred));
    true
}

fn nested_in_declared(items: &[u64]) -> bool {
    wrap!(assert!(items.iter().all(pred)));
    true
}

// ---- macros left alone ----

fn not_code(items: &[u64]) -> &'static str {
    stringly!(items.iter().all(pred))
}

fn drops_its_tokens(items: &[u64]) {
    dropped!(items.iter().all(pred));
}

fn names_an_identifier() -> usize {
    keyed!(on_a => register(on_b))
}

fn muncher() -> usize {
    count_tts!(pred label register(on_a))
}

fn another_crates_wrap(items: &[u64]) -> bool {
    other::wrap!(items.iter().all(pred))
}

async fn in_join(items: Vec<u64>) {
    let _ = tokio::join!(async { register(on_a) }, async { items.iter().all(pred) });
}

async fn in_select(rx: &mut Receiver) {
    tokio::select! {
        v = rx.recv() => { register(on_a); let _ = v.iter().all(pred); }
    }
}

fn markup() -> Html {
    html! { <button onclick={on_a} title={label}>{ register(on_b) }</button> }
}

fn nested_markup() {
    println!("{:?}", html! { <a href={label} onclick={register(on_a)} /> });
}

fn main() {}
`;

describe.each(['default', 'wasm'])('Rust: a function passed as a value inside a macro (%s)', (backend) => {
  let root = '';
  let cg: CodeGraph | undefined;
  let kernel: string | undefined;

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-macro-function-values-'));
    const files: Record<string, string> = {
      'Cargo.toml': '[package]\nname = "repro_fnval"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nserde_json = "1"\ntokio = "1"\n',
      'src/main.rs': MAIN,
    };
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  /** `kind target` for each call and reference out of the function or method `name`, sorted. */
  function outOf(name: string): string[] {
    const from = [...cg!.getNodesByKind('function'), ...cg!.getNodesByKind('method')].find((n) => n.name === name);
    expect(from, name).toBeDefined();
    return cg!
      .getOutgoingEdges(from!.id)
      .filter((e) => e.kind === 'calls' || e.kind === 'references')
      .map((e) => `${e.kind} ${cg!.getNode(e.target)!.qualifiedName}`)
      .sort();
  }

  /** The functions `name` refers to as values. */
  function values(name: string): string[] {
    return outOf(name).filter((e) => e.startsWith('references ')).map((e) => e.slice('references '.length));
  }

  describe('the issue', () => {
    it('references the function in plain code, as before', () => {
      expect(values('plain')).toEqual(['row']);
    });

    it('references it inside a macro the file declares to hand its tokens back', () => {
      expect(values('in_macro')).toEqual(['row']);
    });

    it('references it inside json!, the shape the report came from', () => {
      expect(values('in_json')).toEqual(['row']);
    });
  });

  describe('expression macros', () => {
    it('reads a method call\'s argument in assert!, assert_eq! and format!', () => {
      expect(values('in_assert')).toEqual(['pred']);
      expect(values('in_assert_eq')).toEqual(['label']);
      expect(values('in_format')).toEqual(['label']);
    });

    it('reads the elements of vec!, repeated or listed, and of an array', () => {
      expect(values('in_vec')).toEqual(['on_a', 'on_b']);
      expect(values('in_vec_repeat')).toEqual(['on_a']);
      // What follows the `;` is the list's length, never a function.
      expect(outOf('length_is_no_value')).toEqual([]);
      expect(values('in_array')).toEqual(['on_a', 'on_b']);
    });

    it('reads a struct literal\'s fields', () => {
      // `Route` is the type the function returns.
      expect(values('in_struct_literal')).toEqual(['Route', 'on_a', 'on_b']);
    });

    it('reads a function call\'s argument, beside the call itself', () => {
      expect(outOf('in_function_call')).toEqual(['calls register', 'references on_a']);
    });

    it('reads an expression macro inside another', () => {
      expect(values('in_nested_macro')).toEqual(['label']);
    });

    it('reads a function passed through its path', () => {
      expect(values('through_path')).toEqual(values('through_path_plain'));
      expect(values('through_path')).toEqual(['positive']);
      // `Graph` is the parameter's type.
      expect(values('total')).toEqual(['Graph', 'Graph::counts']);
    });

    it('keeps one reference for a function passed twice', () => {
      expect(values('twice')).toEqual(['pred']);
    });

    it('leaves a call a call', () => {
      expect(outOf('called_not_passed')).toEqual(['calls pred']);
    });
  });

  describe('what is no function value', () => {
    it('a variable formatted, by position or by name', () => {
      expect(outOf('variable_in_format')).toEqual([]);
    });

    it('a parameter or a local handed to a call', () => {
      expect(outOf('parameter_as_argument')).toEqual(['calls shout']);
      expect(outOf('local_as_argument')).toEqual(['calls double']);
    });

    it('a field, formatted or handed to a call', () => {
      // `Item` is the parameter's type.
      expect(outOf('field_in_format')).toEqual(['references Item']);
      expect(outOf('field_as_argument')).toEqual(['calls double', 'references Item']);
    });

    it('a closure\'s parameter', () => {
      expect(outOf('closure_parameter')).toEqual(['calls double', 'calls double']);
    });

    it('a name a pattern binds: in a condition, a match arm, a struct or a slice pattern', () => {
      expect(values('condition_binding')).toEqual([]);
      expect(values('arm_binding')).toEqual([]);
      expect(values('struct_pattern')).toEqual(['Item']);
      expect(values('slice_pattern')).toEqual([]);
    });

    it('but a value plain code passes after such a binding is still found', () => {
      expect(outOf('binding_then_value')).toEqual(['calls measure', 'references count']);
    });

    it('a binding in the pattern of matches!', () => {
      expect(outOf('in_matches')).toEqual([]);
    });

    it('a type', () => {
      expect(outOf('type_as_argument')).toEqual(['calls takes']);
    });
  });

  describe('a macro the file declares', () => {
    it('has its calls read when it hands its tokens back', () => {
      expect(outOf('call_in_wrap')).toEqual(['calls count']);
    });

    it('has an argument it matches as an expression read', () => {
      expect(values('value_in_check')).toEqual(['pred']);
    });

    it('has the tokens it passes on to eprintln! read', () => {
      expect(values('value_in_check_message')).toEqual(['label']);
    });

    it('is read through crate::', () => {
      expect(values('through_crate_path')).toEqual(['pred']);
    });

    it('has an expression macro in its arguments read', () => {
      expect(values('nested_in_declared')).toEqual(['pred']);
    });
  });

  describe('a macro that is left alone', () => {
    it('one that turns its tokens into text', () => {
      expect(outOf('not_code')).toEqual([]);
    });

    it('one that drops its tokens, whatever they are', () => {
      expect(outOf('drops_its_tokens')).toEqual([]);
    });

    it('one that matches an identifier, which may name anything, but for the call it writes out', () => {
      expect(outOf('names_an_identifier')).toEqual(['calls register']);
    });

    it('one that hands its tokens to itself', () => {
      expect(outOf('muncher')).toEqual([]);
    });

    it('another crate\'s macro of a declared macro\'s name', () => {
      expect(outOf('another_crates_wrap')).toEqual([]);
    });

    it('a macro declared elsewhere, join! and select!, but for the calls in its code', () => {
      expect(outOf('in_join')).toEqual(['calls register']);
      expect(outOf('in_select')).toEqual(['calls register']);
    });

    it('markup, alone or inside an expression macro', () => {
      expect(outOf('markup')).toEqual([]);
      expect(outOf('nested_markup')).toEqual([]);
    });
  });
});
