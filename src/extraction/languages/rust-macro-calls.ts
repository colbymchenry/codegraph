/**
 * Calls and variant paths written in the arguments of Rust's expression
 * macros (#3251): `format!("{}", label())`, `assert_eq!(count(), 3)`,
 * `vec![false; size()]`, `write!(f, "{}", self.code.as_str())`,
 * `json!({"k": v()})`, `matches!(self, Code::Bad | Code::Good)`. Tree-sitter
 * leaves a macro's arguments as a flat `token_tree`, so the body walker never
 * sees them. For the macros whose arguments are plain Rust expressions this
 * reads the tokens back into the shapes the call extractor names — a bare
 * call, a path call, a method call and its receiver chain — and a variant
 * path's receiver, each at the place the call extractor would put it: where
 * its expression starts.
 *
 * Another macro of another file or crate (`debug!`, `ready!`, `select!`, one
 * the project declares elsewhere) may take plain code or a syntax of its own,
 * which the call alone doesn't say. Its calls are read, and nothing else. A
 * macro that writes code down rather than runs it is left alone, and so is one
 * called with braces (`html! { … }`, `lazy_static! { … }`), which is how a
 * syntax of its own is mostly written, but for `select!`.
 *
 * The functions those arguments pass as values are read too (#3484), at the
 * places the value capture has in plain code (function-ref.ts): a call's arguments
 * (`items.iter().filter_map(row)`), a struct literal's fields (`Route {
 * handler: index }`), an array's elements, and the elements of `vec!`
 * itself. A value is a name alone or a path alone (`Self::counts`), and goes
 * through the same gate and resolution as one the syntax tree shows.
 *
 * A macro the file declares with `macro_rules!` is read like the listed ones
 * when its own rules say its arguments are Rust code
 * (rustDeclaredExpressionMacros).
 *
 * Mirrored byte-for-byte by the native kernel's `rust_macro_arg_refs` and
 * `rust_declared_expression_macros` (codegraph-kernel/src/rustlang.rs) —
 * change both.
 */

import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getChildByField, getNodeText } from '../tree-sitter-helpers';
import { NAME_STOPLIST } from '../function-ref';

/** Macros whose arguments are Rust expressions: std's formatting, assertion and collection macros, and serde_json's `json!`. */
export const RUST_EXPRESSION_MACROS: ReadonlySet<string> = new Set([
  'format', 'format_args', 'print', 'println', 'eprint', 'eprintln', 'write', 'writeln', 'panic',
  'assert', 'assert_eq', 'assert_ne', 'debug_assert', 'debug_assert_eq', 'debug_assert_ne',
  'vec', 'matches', 'dbg', 'todo', 'unimplemented', 'unreachable', 'json',
]);

/** Macros whose arguments are code written down, not run. */
export const RUST_QUOTING_MACROS: ReadonlySet<string> = new Set(['quote', 'quote_spanned', 'parse_quote', 'parse_quote_spanned', 'stringify']);

/** Macros whose arguments are written in braces and are code. */
const CODE_IN_BRACES: ReadonlySet<string> = new Set(['select']);

/** Words a token tree writes as an `identifier` that are Rust keywords: never a name to call or a path's head. */
const KEYWORDS: ReadonlySet<string> = new Set([
  'as', 'async', 'await', 'box', 'break', 'const', 'continue', 'dyn', 'else', 'enum', 'extern', 'false', 'fn', 'for',
  'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'static', 'struct',
  'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while', 'yield',
]);

/**
 * Contextual keywords a token tree writes as tokens of their own, which name
 * items as an identifier does: `Default::default()`, `a.union(b)`, `gen()`.
 */
const CONTEXTUAL_NAMES: ReadonlySet<string> = new Set(['default', 'union', 'gen']);

/** Whether `t` is a name: an identifier that is no keyword, or a contextual keyword's token. */
function isName(t: SyntaxNode | undefined, source: string): boolean {
  if (!t) return false;
  return t.type === 'identifier' ? !KEYWORDS.has(getNodeText(t, source)) : CONTEXTUAL_NAMES.has(t.type);
}

/** Literal tokens: a method called on one names nothing (the call extractor's literal receivers). */
const LITERALS: ReadonlySet<string> = new Set([
  'string_literal', 'raw_string_literal', 'char_literal', 'integer_literal', 'float_literal', 'boolean_literal',
]);

const IDENT = /^[A-Za-z_]\w*$/;
const FIELD = /^(?:[A-Za-z_]\w*|\d+)$/;
const TYPE_NAME = /^[A-Z][A-Za-z0-9_]*$/;
/** The most links a receiver chain is kept with, as the call extractor keeps it. */
const MAX_LINKS = 16;

/**
 * One reference a macro's arguments make: its name, kind, and the token it is
 * placed at. A `function_ref` is a candidate function value, with the place
 * it was written in (`mode`), still to pass the file's gate.
 */
export interface RustMacroRef {
  name: string;
  kind: 'calls' | 'references' | 'function_ref';
  at: SyntaxNode;
  mode?: 'args' | 'list' | 'value';
}

/** The macros a file declares, and whether their arguments are Rust code (rustDeclaredExpressionMacros). */
export type DeclaredMacros = ReadonlyMap<string, boolean>;

const NO_MACROS: DeclaredMacros = new Map();

type Expr =
  | { k: 'lit' }
  | { k: 'name'; name: string }
  | { k: 'self' }
  | { k: 'path'; text: string }
  | { k: 'call'; callee: Expr }
  | { k: 'field'; base: Expr; name: string }
  | { k: 'method'; base: Expr; name: string }
  | { k: 'other' };

/** The receiver chain of `e` as the call extractor keeps it (rustReceiverChain), or null. */
function receiverChain(e: Expr): string | null {
  const links: string[] = [];
  let cur: Expr = e;
  while (links.length <= MAX_LINKS) {
    if (cur.k === 'self' || cur.k === 'name') {
      const root = cur.k === 'self' ? 'self' : cur.name;
      if (links.length === 0 || !IDENT.test(root)) return null;
      return [root, ...links.reverse()].join('.');
    }
    if (cur.k === 'method') {
      if (!IDENT.test(cur.name)) return null;
      links.push(`${cur.name}()`);
      cur = cur.base;
    } else if (cur.k === 'field') {
      if (!FIELD.test(cur.name)) return null;
      links.push(cur.name);
      cur = cur.base;
    } else {
      return null;
    }
  }
  return null;
}

/** The name the call extractor gives `<base>.<method>(…)`; null for none (a literal's). */
function methodCallName(base: Expr, method: string): string | null {
  switch (base.k) {
    case 'lit': return null;
    case 'name': return base.name === 'this' || base.name === 'cls' || base.name === 'super' ? method : `${base.name}.${method}`;
    case 'self': return `self.${method}`;
    case 'field':
      if (base.base.k === 'self' && IDENT.test(base.name)) return `self.${base.name}.${method}`;
      break;
    case 'call':
      if (base.callee.k === 'path') return `${base.callee.text}().${method}`;
      break;
    case 'method':
      break;
    default:
      return method;
  }
  const chain = receiverChain(base);
  return chain === null ? method : `${chain}.${method}`;
}

/**
 * The references the arguments of `macro`, a `macro_invocation`, make: all of
 * them for one of RUST_EXPRESSION_MACROS, or one of `declared`, the file's own
 * that take code, written bare or through `crate::` or `self::`; none for the
 * file's others and for RUST_QUOTING_MACROS; the calls alone for any other.
 */
export function rustMacroArgRefs(macro: SyntaxNode, source: string, declared: DeclaredMacros = NO_MACROS): RustMacroRef[] {
  const out: RustMacroRef[] = [];
  const nameNode = macro.namedChild(0);
  const tree = macro.namedChildren.find((c: SyntaxNode) => c.type === 'token_tree');
  if (!nameNode || !tree) return out;
  const segments = getNodeText(nameNode, source).split('::').map((s) => s.trim());
  readMacro(tree, segments, isOwnMacroPath(segments), source, declared, out);
  return out;
}

/**
 * Read the macro a path names, `own` when the path can name one the file
 * declares: that one's rules say whether its arguments are code.
 */
function readMacro(tree: SyntaxNode, segments: readonly string[], own: boolean, source: string, declared: DeclaredMacros, out: RustMacroRef[]): void {
  const name = segments[segments.length - 1]!;
  const isCode = own ? declared.get(name) : undefined;
  if (RUST_EXPRESSION_MACROS.has(name) || isCode) scanMacro(tree, name, source, declared, out);
  else if (isCode === undefined && !RUST_QUOTING_MACROS.has(name) && (delimiter(tree) !== '{' || CODE_IN_BRACES.has(name))) {
    const read: RustMacroRef[] = [];
    scanGroup(tree, false, false, source, declared, read);
    for (const r of read) if (r.kind === 'calls') out.push(r);
  }
}

/** Whether a macro's path names one the file itself declares: `wrap`, `crate::wrap`, `self::wrap`. */
function isOwnMacroPath(segments: readonly string[]): boolean {
  return segments.length === 1 || (segments.length === 2 && (segments[0] === 'crate' || segments[0] === 'self'));
}

/** Read the arguments of the macro `name`: `vec!`'s are a list of values, `matches!`'s a value and a pattern. */
function scanMacro(tree: SyntaxNode, name: string, source: string, declared: DeclaredMacros, out: RustMacroRef[]): void {
  if (name === 'vec') captureValues(groupTokens(tree), 'list', source, out);
  scanGroup(tree, name === 'matches', false, source, declared, out);
}

/**
 * The function values among a call's arguments or a list's elements: each
 * entry between commas that is a name alone or a path alone. A list ends at
 * the `;` of `[f; 3]`: what follows is its length, which no function is.
 */
function captureValues(tokens: readonly SyntaxNode[], mode: 'args' | 'list', source: string, out: RustMacroRef[]): void {
  let from = 0;
  for (let i = 0; i <= tokens.length; i++) {
    const ty = i < tokens.length ? tokens[i]!.type : ',';
    const length = mode === 'list' && ty === ';';
    if (ty !== ',' && !length) continue;
    captureValue(tokens, from, i, mode, source, out);
    if (length) break;
    from = i + 1;
  }
}

/**
 * The function values a struct literal's fields are given: each `field:
 * value` entry whose value is a name alone or a path alone.
 */
function captureFieldValues(tokens: readonly SyntaxNode[], source: string, out: RustMacroRef[]): void {
  let from = 0;
  for (let i = 0; i <= tokens.length; i++) {
    if (i < tokens.length && tokens[i]!.type !== ',') continue;
    const field = tokens[from];
    if (i - from >= 3 && tokens[from + 1]!.type === ':' && field && (isName(field, source) || field.type === 'integer_literal')) {
      captureValue(tokens, from + 2, i, 'value', source, out);
    }
    from = i + 1;
  }
}

/**
 * `tokens[from..to)` as a function value, when it is one the value capture
 * takes in plain code: an identifier alone, or a path alone whose last
 * segment is written like a function's and none of whose segments is generic
 * (normalizeSpecial's `scoped_identifier`), placed at that last segment.
 */
function captureValue(tokens: readonly SyntaxNode[], from: number, to: number, mode: 'args' | 'list' | 'value', source: string, out: RustMacroRef[]): void {
  if (to - from === 1) {
    const t = tokens[from]!;
    if (!isName(t, source)) return;
    const name = getNodeText(t, source);
    if (name && !NAME_STOPLIST.has(name)) out.push({ name, kind: 'function_ref', at: t, mode });
    return;
  }
  if (to - from < 3 || (to - from) % 2 === 0) return;
  let text = '';
  for (let i = from; i < to; i++) {
    const t = tokens[i]!;
    if ((i - from) % 2 === 1) {
      if (t.type !== '::') return;
      text += '::';
    } else {
      if (i === to - 1 ? !isName(t, source) : !isSegment(t, source)) return;
      text += getNodeText(t, source);
    }
  }
  const last = tokens[to - 1]!;
  if (!/^(?:r#)?[a-z_]/.test(getNodeText(last, source)) || !/^[A-Za-z_][\w:#]*$/.test(text) || NAME_STOPLIST.has(text)) return;
  out.push({ name: text, kind: 'function_ref', at: last, mode });
}

/** A group's tokens, its delimiters left out. */
function groupTokens(group: SyntaxNode): SyntaxNode[] {
  const tokens: SyntaxNode[] = [];
  for (let i = 1; i < group.childCount - 1; i++) {
    const t = group.child(i);
    if (t) tokens.push(t);
  }
  return tokens;
}

/** The delimiter a group opens with: `(`, `[` or `{`. */
function delimiter(group: SyntaxNode): string {
  return group.child(0)?.type ?? '';
}

/**
 * Scan one group. `matchesArgs`: the group is `matches!`'s, whose arguments
 * after the first are a pattern (and its `if` guard an expression again).
 * `pattern`: the group is read as a pattern from its start.
 */
function scanGroup(group: SyntaxNode, matchesArgs: boolean, pattern: boolean, source: string, declared: DeclaredMacros, out: RustMacroRef[]): void {
  const tokens = groupTokens(group);
  let inPattern = pattern;
  let commaSeen = false;
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (matchesArgs && t.type === ',' && !commaSeen) {
      commaSeen = true;
      inPattern = true;
      i++;
      continue;
    }
    if (inPattern && t.type === 'if') {
      inPattern = false;
      i++;
      continue;
    }
    const next = parseChain(tokens, i, inPattern, source, declared, out);
    i = next > i ? next : i + 1;
  }
}

/** Whether `t` can start an expression the scan reads. */
function startsExpr(tokens: readonly SyntaxNode[], i: number, source: string): boolean {
  const t = tokens[i]!;
  switch (t.type) {
    case 'self': case 'crate': case 'super': case '::': case 'token_tree': return true;
    case 'primitive_type': return tokens[i + 1]?.type === '::';
    default: return isName(t, source) || LITERALS.has(t.type);
  }
}

/** Past a turbofish's `<…>` that starts at `i` (a `<`), or -1 when it doesn't close. */
function skipAngles(tokens: readonly SyntaxNode[], i: number): number {
  let depth = 0;
  for (let j = i; j < tokens.length; j++) {
    const ty = tokens[j]!.type;
    if (ty === '<') depth++;
    else if (ty === '<<') depth += 2;
    else if (ty === '>') depth--;
    else if (ty === '>>') depth -= 2;
    else if (ty === ';' || (ty === 'token_tree' && delimiter(tokens[j]!) === '{')) return -1;
    if (depth <= 0) return depth === 0 ? j + 1 : -1;
  }
  return -1;
}

/** A path segment token: a name, `self`, `super`, `crate`, a primitive type. */
function isSegment(t: SyntaxNode | undefined, source: string): boolean {
  if (!t) return false;
  return isName(t, source) || t.type === 'self' || t.type === 'super' || t.type === 'crate' || t.type === 'primitive_type';
}

/**
 * Read the expression that starts at `i` — a primary, then its calls, fields,
 * method calls, `?`, `.await` and indexes — emitting what it calls (or, in a
 * pattern, the variants it names). Returns the index past it.
 */
function parseChain(tokens: readonly SyntaxNode[], i: number, inPattern: boolean, source: string, declared: DeclaredMacros, out: RustMacroRef[]): number {
  if (!startsExpr(tokens, i, source)) return i;
  const start = tokens[i]!;
  let expr: Expr;
  // Each segment of a path, with the node it is written at.
  const segs: Array<{ text: string; node: SyntaxNode }> = [];
  if (LITERALS.has(start.type)) {
    expr = { k: 'lit' };
    i++;
  } else if (start.type === 'token_tree') {
    // An array's elements are values; a pattern's (`[first, rest]`) are not.
    if (!inPattern && delimiter(start) === '[') captureValues(groupTokens(start), 'list', source, out);
    scanGroup(start, false, inPattern, source, declared, out);
    expr = { k: 'other' };
    i++;
  } else {
    // A path: `a`, `a::b`, `::std::f`, `Vec::<u8>::new`, `u8::max`.
    const leading = start.type === '::';
    if (leading) i++;
    if (!isSegment(tokens[i], source)) return i;
    for (;;) {
      segs.push({ text: getNodeText(tokens[i]!, source), node: tokens[i]! });
      i++;
      if (tokens[i]?.type !== '::') break;
      if (tokens[i + 1]?.type === '<') {
        const past = skipAngles(tokens, i + 1);
        if (past < 0) break;
        i = past;
        if (tokens[i]?.type === '::' && isSegment(tokens[i + 1], source)) {
          i++;
          continue;
        }
        break;
      }
      if (!isSegment(tokens[i + 1], source)) break;
      i++;
    }
    // A macro of its own.
    if (tokens[i]?.type === '!' && tokens[i + 1]?.type === 'token_tree') {
      const path = segs.map((s) => s.text);
      readMacro(tokens[i + 1]!, path, !leading && isOwnMacroPath(path), source, declared, out);
      expr = { k: 'other' };
      i += 2;
    } else if (segs.length === 1 && !leading) {
      const only = segs[0]!.text;
      expr = only === 'self' ? { k: 'self' } : isName(start, source) ? { k: 'name', name: only } : { k: 'other' };
    } else {
      expr = { k: 'path', text: (leading ? '::' : '') + segs.map((s) => s.text).join('::') };
    }
  }
  // A path to a capitalized member that no call or struct literal follows
  // names a variant: its receiver, the segment before the member, is
  // referenced where it is written (the call extractor's static member ref).
  const variantRef = (): void => {
    if (segs.length < 2) return;
    const member = segs[segs.length - 1]!.text;
    const recv = segs[segs.length - 2]!;
    if (/^[A-Z]/.test(member) && recv.text !== 'Self' && TYPE_NAME.test(recv.text) && recv.node.type === 'identifier') {
      out.push({ name: recv.text, kind: 'references', at: recv.node });
    }
  };
  if (expr.k === 'path') {
    // In a pattern every variant path names its enum (`Mode::C(x)`,
    // `Mode::D { .. }`); in an expression a call's callee and a struct
    // literal's name are their own.
    const following = tokens[i];
    const struct = following?.type === 'token_tree' && delimiter(following) === '{';
    const called = following?.type === 'token_tree' && delimiter(following) === '(';
    if (inPattern || (!called && !struct)) variantRef();
  }
  for (;;) {
    const t = tokens[i];
    if (!t) break;
    if (t.type === 'token_tree' && delimiter(t) === '(') {
      // A call: of a name or a path; in a pattern, a tuple variant's fields.
      if (!inPattern) {
        if (expr.k === 'name') out.push({ name: expr.name, kind: 'calls', at: start });
        else if (expr.k === 'path') out.push({ name: expr.text, kind: 'calls', at: start });
        captureValues(groupTokens(t), 'args', source, out);
      }
      scanGroup(t, false, inPattern, source, declared, out);
      expr = { k: 'call', callee: expr };
      i++;
      continue;
    }
    if (t.type === 'token_tree' && delimiter(t) === '[') {
      scanGroup(t, false, false, source, declared, out);
      expr = { k: 'other' };
      i++;
      continue;
    }
    if (t.type === 'token_tree' && delimiter(t) === '{') {
      // A struct literal's (or pattern's) fields.
      if (!inPattern && (expr.k === 'name' || expr.k === 'path')) captureFieldValues(groupTokens(t), source, out);
      scanGroup(t, false, inPattern, source, declared, out);
      expr = { k: 'other' };
      i++;
      continue;
    }
    if (t.type === '?') {
      expr = { k: 'other' };
      i++;
      continue;
    }
    if (t.type !== '.') break;
    const n = tokens[i + 1];
    if (!n) break;
    if (n.type === 'await') {
      expr = { k: 'other' };
      i += 2;
      continue;
    }
    if (n.type === 'integer_literal') {
      expr = { k: 'field', base: expr, name: getNodeText(n, source) };
      i += 2;
      continue;
    }
    if (n.type !== 'identifier' && !CONTEXTUAL_NAMES.has(n.type)) break;
    const member = getNodeText(n, source);
    let j = i + 2;
    if (tokens[j]?.type === '::' && tokens[j + 1]?.type === '<') {
      const past = skipAngles(tokens, j + 1);
      if (past < 0) break;
      j = past;
    }
    const args = tokens[j];
    if (args?.type === 'token_tree' && delimiter(args) === '(') {
      if (!inPattern) {
        const name = methodCallName(expr, member);
        if (name !== null) out.push({ name, kind: 'calls', at: start });
        captureValues(groupTokens(args), 'args', source, out);
      }
      scanGroup(args, false, false, source, declared, out);
      expr = { k: 'method', base: expr, name: member };
      i = j + 1;
      continue;
    }
    expr = { k: 'field', base: expr, name: member };
    i = j;
  }
  return i;
}

/** Fragments rustc itself parses as Rust code where a macro is called. */
const CODE_FRAGMENTS: ReadonlySet<string> = new Set(['expr', 'expr_2021', 'literal', 'block', 'stmt']);

/**
 * The macros a file declares with `macro_rules!` whose arguments are Rust
 * code by their own rules, so that a call or a function value written in
 * them is read as in `format!` (#3484): `check!(items.iter().all(pred))`
 * under `macro_rules! check { ($e:expr) => { … } }`.
 *
 * Every rule of every `macro_rules!` of the name in the file must bind its
 * arguments only as `expr`, `literal`, `block` or `stmt` fragments, which
 * rustc parses as such where the macro is called, or as `tt` fragments the
 * rule writes back as code: in its expansion itself (`$($t)*`), or in the
 * arguments of an expression macro there (`eprintln!($($arg)+)`). A `tt` a
 * rule hands to any other macro (`stringify!`, the macro itself) or drops
 * (`($($t:tt)*) => {}`) may be anything, and so may an `ident`, a `ty` or a
 * `pat`: such a macro has a syntax of its own and is left alone.
 *
 * `root` is the file's tree. The declarations are found by their keyword in
 * the text, so a file with none costs one search.
 */
export function rustDeclaredExpressionMacros(root: SyntaxNode, source: string): DeclaredMacros {
  const verdict = new Map<string, boolean>();
  for (let at = source.indexOf('macro_rules!'); at !== -1; at = source.indexOf('macro_rules!', at + 1)) {
    const keyword = root.descendantForIndex(at, at + 1);
    const def = keyword?.type === 'macro_rules!' ? keyword.parent : null;
    if (!def || def.type !== 'macro_definition') continue;
    const nameNode = getChildByField(def, 'name');
    if (!nameNode) continue;
    const name = getNodeText(nameNode, source);
    verdict.set(name, verdict.get(name) !== false && declaresCodeArguments(def, source));
  }
  return verdict;
}

/** Whether every rule of a `macro_definition` takes Rust code (rustDeclaredExpressionMacros). */
function declaresCodeArguments(def: SyntaxNode, source: string): boolean {
  let rules = 0;
  for (const rule of def.namedChildren) {
    if (!rule || rule.type !== 'macro_rule') continue;
    const left = getChildByField(rule, 'left');
    const right = getChildByField(rule, 'right');
    if (!left || !right) return false;
    const tts = new Set<string>();
    if (!bindsCode(left, source, tts, 0)) return false;
    if (tts.size > 0) {
      const written = new Set<string>();
      if (!writesBackAsCode(right, tts, source, written, 0) || written.size < tts.size) return false;
    }
    rules++;
  }
  return rules > 0;
}

/** Whether a rule's matcher binds only code fragments; its `tt` bindings are collected into `tts`. */
function bindsCode(pattern: SyntaxNode, source: string, tts: Set<string>, depth: number): boolean {
  if (depth > 32) return false;
  for (let i = 0; i < pattern.childCount; i++) {
    const t = pattern.child(i);
    if (!t) continue;
    if (t.type === 'token_binding_pattern') {
      const name = getChildByField(t, 'name');
      const fragment = getChildByField(t, 'type');
      if (!name || !fragment) return false;
      const kind = getNodeText(fragment, source);
      if (kind === 'tt') tts.add(getNodeText(name, source));
      else if (!CODE_FRAGMENTS.has(kind)) return false;
    } else if (t.type === 'token_tree_pattern' || t.type === 'token_repetition_pattern') {
      if (!bindsCode(t, source, tts, depth + 1)) return false;
    } else if (t.type === 'metavariable') {
      // A binding with no fragment written: not one this reads.
      return false;
    }
  }
  return true;
}

/**
 * Whether a rule's expansion writes none of `tts` in the arguments of a macro
 * other than an expression macro. Those it writes as code go into `written`:
 * the rule writes each back as code when that holds them all.
 */
function writesBackAsCode(group: SyntaxNode, tts: ReadonlySet<string>, source: string, written: Set<string>, depth: number): boolean {
  if (depth > 32) return false;
  for (let i = 0; i < group.childCount; i++) {
    const t = group.child(i);
    if (!t) continue;
    if (t.type === 'metavariable') {
      const name = getNodeText(t, source);
      if (tts.has(name)) written.add(name);
    } else if (t.type === 'token_repetition') {
      if (!writesBackAsCode(t, tts, source, written, depth + 1)) return false;
    } else if (t.type === 'token_tree') {
      const bang = i >= 2 ? group.child(i - 1) : null;
      const invoked = bang?.type === '!' ? group.child(i - 2) : null;
      const other = invoked && (invoked.type === 'identifier' || CONTEXTUAL_NAMES.has(invoked.type)) &&
        !RUST_EXPRESSION_MACROS.has(getNodeText(invoked, source));
      if (other ? usesAny(t, tts, source, depth + 1) : !writesBackAsCode(t, tts, source, written, depth + 1)) return false;
    }
  }
  return true;
}

/** Whether any of the metavariables `tts` is written under `node`. */
function usesAny(node: SyntaxNode, tts: ReadonlySet<string>, source: string, depth: number): boolean {
  if (depth > 32) return true;
  for (let i = 0; i < node.childCount; i++) {
    const t = node.child(i);
    if (!t) continue;
    if (t.type === 'metavariable' ? tts.has(getNodeText(t, source)) : t.childCount > 0 && usesAny(t, tts, source, depth + 1)) return true;
  }
  return false;
}
