/**
 * The Vert.x event bus — a call whose receiver is an address.
 *
 * `vertx.eventBus().publish("orders.created", body)` runs whatever was
 * registered with `eventBus.consumer("orders.created", handler)`, in another
 * verticle, another module, or — through the SockJS bridge — in a browser that
 * wrote `eb.registerHandler("orders.created", …)`. Nothing but the address
 * joins the two, so the address is the evidence: this pass reads it on both
 * sides and draws the hop the bus makes, from the function that sends to the
 * handler that receives.
 *
 * Real projects seldom write the two literals next to the bus:
 *
 * - **The address is composed.** `Topics.orderChanged(id)` returns
 *   `"order." + id + ".changed"`, and the page subscribes to
 *   `` `order.${id}.changed` ``. An address is read through constants, locals,
 *   concatenations, templates, conditionals and one-`return` helpers; what the
 *   source does not say is a hole, and both sides read `order.*.changed`.
 * - **The bus is wrapped.** `Events.push(address, body)` hands its own
 *   parameter to the bus. A function that does is a wrapper, whatever its name,
 *   and its callers are the sites, read through the graph's resolved calls — so
 *   is a function that hands its parameter to a wrapper, a few levels deep.
 *
 * Silent beats wrong: an address that starts with a hole (`prefix + ".done"`,
 * one read from a config or a database) names nothing and links nothing, two
 * addresses pair only when they read the same, an address on more sites than
 * {@link FANOUT_CAP} is too generic to be a flow, production code is never
 * linked onto a consumer a test registers, and modules that each hold both ends
 * of an address are programs of their own, not each other's (see `closedModules`).
 */

import type { Edge, Language, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';
import { blankStringContents, stripCommentsForRegex } from './strip-comments';
import { resolveImportPath } from './import-resolver';
import { isTestPath } from '../search/query-utils';
import { enclosingFn, enclosingValue, makeLineAt } from './synth-utils';
import { TIER_CLIENT_TO_SERVER, TIER_SERVER_TO_CLIENT } from './tier-synthesizer';
import { nodesNamed } from './nodes-around';
import { escapeRegExp } from '../utils';

const JAVA_FILE = /\.java$/;
const JS_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
/** What makes a folder a module of its own. */
const BUILD_FILES = ['pom.xml', 'build.gradle', 'build.gradle.kts', 'package.json'];

/** The SockJS bridge clients, under the names they were published as. */
const CLIENT_MODULE = String.raw`(?:vertx3?-eventbus(?:-client)?|@vertx/eventbus-bridge-client(?:\.js)?)`;
const CLIENT_MODULE_RE = new RegExp(String.raw`['"]${CLIENT_MODULE}['"]`);

/** What an address holds where the source does not say. */
const HOLE = '*';

/** An address with more senders, or more consumers, than this is too generic to read as a flow. */
const FANOUT_CAP = 24;
/** How many wrappers may stand between a site and the bus. */
const MAX_WRAPPER_DEPTH = 5;
/** How far an address is chased through constants, locals and helpers. */
const MAX_ADDRESS_DEPTH = 6;
/** A conditional's branches, multiplied out: past this the address is not one a reader could name. */
const MAX_ADDRESSES = 8;
/** An expression, and the body of a one-`return` helper, is a few lines. Longer is generated code, and reading it at each site would cost its length squared. */
const MAX_LOOK_BACK = 20_000;
const MAX_HELPER = 2_000;
/** How far past where the graph puts a call its name can stand: `a.b()\n  .c()\n  .push(`. */
const MAX_CALLEE = 1_000;
/** Parsed texts kept at once. */
const TEXTS_KEPT = 128;

type Role = 'send' | 'consume';

/** A literal that could be an address, or the start of one: `"orders.created"`, `` `order.${id}.changed` ``. */
const ADDRESS_LITERAL = /[(=:,?+]\s*(["'`])[A-Za-z_][\w-]*[.:/][^"'`\s]*\1/;

/**
 * Files this pass reads as input; a sync that changes one draws the links again. A wrapper's caller, and a
 * file of address helpers, need not name the bus at all: what they hold is an address.
 */
export function hasVertxEventBusPattern(filePath: string, content: string): boolean {
  if (!JAVA_FILE.test(filePath) && !JS_FILE.test(filePath)) return false;
  return /event-?bus|vertx/i.test(content) || ADDRESS_LITERAL.test(content) || /\breturn\s+["'`][A-Za-z_][\w-]*[.:/]/.test(content);
}

// =============================================================================
// Reading source
// =============================================================================

interface Text {
  file: string;
  java: boolean;
  /** Without comments. Offsets are the file's own, here and in `blank`. */
  code: string;
  /** `code` with the contents of its strings blanked: what brackets and commas are counted on. */
  blank: string;
  lineAt: (index: number) => number;
  /** Offset of the start of a 1-based line. */
  lineStart: (line: number) => number;
  /** By a variable's name: where the file declares one, in order, and which are an EventBus. */
  buses: Map<string, { at: number[]; bus: boolean[]; field: boolean }>;
}

const CLOSER: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

/** Index of the bracket closing the one at `open`; -1 if none. */
function closeBracket(blank: string, open: number): number {
  const stack = [CLOSER[blank[open]!]!];
  for (let i = open + 1; i < blank.length; i++) {
    const c = blank[i]!;
    if (CLOSER[c]) stack.push(CLOSER[c]!);
    else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

type Span = readonly [start: number, end: number];

/** `[start, end)` cut at each depth-0 `separator`; a `<…>` hides none, so callers split what holds no generics. */
function splitSpan(blank: string, [start, end]: Span, separator: string): Span[] {
  const spans: Span[] = [];
  let from = start;
  for (let i = start; i < end; i++) {
    const c = blank[i]!;
    if (CLOSER[c]) {
      const close = closeBracket(blank, i);
      if (close < 0 || close >= end) break;
      i = close;
    } else if (c === separator) {
      spans.push([from, i]);
      from = i + 1;
    }
  }
  spans.push([from, end]);
  return spans;
}

/** The arguments of the call whose `(` is at `open`. */
function argumentsAt(blank: string, open: number): Span[] {
  const close = closeBracket(blank, open);
  if (close < 0 || blank.slice(open + 1, close).trim() === '') return [];
  return splitSpan(blank, [open + 1, close], ',');
}

/** A component file's scripts, everything around them blanked: markup has quotes and brackets of its own. */
function scriptsOf(content: string): string {
  const blank = (text: string): string => text.replace(/[^\r\n]/g, ' ');
  let read = '';
  let from = 0;
  for (const m of content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const start = m.index + m[0].indexOf('>') + 1;
    read += blank(content.slice(from, start)) + m[1]!;
    from = start + m[1]!.length;
  }
  return read + blank(content.slice(from));
}

function trimmed(text: string, [start, end]: Span): Span {
  while (start < end && /\s/.test(text[start]!)) start++;
  while (end > start && /\s/.test(text[end - 1]!)) end--;
  return [start, end];
}

/** The end of the expression starting at `at`: the first depth-0 `;` or `,`, a closing bracket, or a line a statement ends on. */
function expressionEnd(text: Text, at: number): number {
  const { blank } = text;
  for (let i = at; i < blank.length; i++) {
    const c = blank[i]!;
    if (CLOSER[c]) {
      const close = closeBracket(blank, i);
      if (close < 0) return blank.length;
      i = close;
    } else if (c === ';' || c === ',' || c === ')' || c === ']' || c === '}') {
      return i;
    } else if (c === '\n' && !text.java) {
      // No semicolon: the expression goes on only where an operator joins the lines.
      const before = blank.slice(at, i).trimEnd();
      if (before !== '' && !/[+?:=(,&|]$/.test(before) && !/^\s*[+?:.&|]/.test(blank.slice(i + 1, i + 200))) return i;
    }
  }
  return blank.length;
}

/** The names of a function's parameters, in order, read off its signature. */
function parameterNames(node: Node, java: boolean): string[] {
  const signature = node.signature;
  const open = signature?.indexOf('(') ?? -1;
  if (!signature || open < 0) return [];
  const close = closeBracket(signature, open);
  if (close < 0) return [];
  const names: string[] = [];
  let from = open + 1;
  let depth = 0;
  for (let i = from; i <= close; i++) {
    const c = signature[i]!;
    if (i < close && /[<([{]/.test(c)) depth++;
    else if (i < close && (/[)\]}]/.test(c) || (c === '>' && signature[i - 1] !== '='))) depth--;
    else if (i === close || (c === ',' && depth === 0)) {
      const written = signature.slice(from, i).trim();
      from = i + 1;
      if (written === '') continue;
      // Java writes the name last, TypeScript first; a destructured parameter keeps its place and no name.
      names.push((java ? /([A-Za-z_$][\w$]*)$/ : /^(?:\.\.\.)?([A-Za-z_$][\w$]*)/).exec(written)?.[1] ?? '');
    }
  }
  return names;
}

// =============================================================================
// The pass
// =============================================================================

/** Where an expression is read: its text, the function around it, and what is known of that function's parameters. */
interface Scope {
  text: Text;
  fn: Node | null;
  bound?: ReadonlyMap<string, readonly string[]>;
}

interface Site {
  role: Role;
  /** The function that sends, or the handler that receives. */
  node: Node;
  file: string;
  line: number;
}

interface Wrapper {
  node: Node;
  role: Role;
  addressAt: number;
  /** For a consumer: which parameter is the handler; -1 when the wrapper has its own. */
  handlerAt: number;
  depth: number;
}

class BusReader {
  private readonly texts = new Map<string, Text | null>();
  readonly sites = new Map<string, Site[]>();
  private readonly wrappers: Wrapper[] = [];
  private readonly knownWrappers = new Set<string>();
  private readonly readCalls = new Set<string>();

  constructor(
    private readonly queries: QueryBuilder,
    private readonly ctx: ResolutionContext,
  ) {}

  text(file: string): Text | null {
    const known = this.texts.get(file);
    if (known !== undefined) return known;
    if (this.texts.size >= TEXTS_KEPT) this.texts.clear();
    const java = JAVA_FILE.test(file);
    const read = java || JS_FILE.test(file) ? this.ctx.readFile(file) : null;
    const content = read !== null && /\.(?:vue|svelte)$/.test(file) ? scriptsOf(read) : read;
    let text: Text | null = null;
    if (content !== null) {
      const code = stripCommentsForRegex(content, java ? 'java' : 'typescript');
      let starts: number[] | null = null;
      text = {
        file,
        java,
        code,
        blank: blankStringContents(code),
        lineAt: makeLineAt(code, 1),
        lineStart: (line) => {
          if (!starts) {
            starts = [0];
            for (let i = code.indexOf('\n'); i !== -1; i = code.indexOf('\n', i + 1)) starts.push(i + 1);
          }
          return starts[line - 1] ?? code.length;
        },
        buses: new Map(),
      };
    }
    this.texts.set(file, text);
    return text;
  }

  // ---------------------------------------------------------------------------
  // Sites
  // ---------------------------------------------------------------------------

  /** `bus.publish(…)`, `vertx.eventBus().<T>request(…)`, `eventBus.consumer(…)` in a Java file, RxJava's bindings included. */
  scanJava(text: Text): void {
    const { blank } = text;
    const importsVertx = /\bio\.vertx\b/.test(blank);
    const call = /(?:\beventBus\s*\(\s*\)|\b([A-Za-z_$][\w$]*))\s*\.\s*(?:<[^()]*>\s*)?(publish|send|request|rxSend|rxRequest|consumer|localConsumer)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = call.exec(blank))) {
      const fn = this.functionAt(text, m.index);
      if (!fn) continue;
      // Guava and greenrobot have an EventBus too: a variable of that type is Vert.x's where Vert.x is imported.
      if (m[1] !== undefined && !(importsVertx && this.isJavaBus(text, m[1], m.index, fn))) continue;
      const open = m.index + m[0].length - 1;
      const role: Role = m[2] === 'consumer' || m[2] === 'localConsumer' ? 'consume' : 'send';
      const args = argumentsAt(blank, open);
      if (args.length === 0) continue;
      let handler = role === 'consume' ? args[1] : undefined;
      if (role === 'consume' && !handler) {
        // `consumer(address).handler(this::on)`, the older spelling.
        const chained = /^\s*\.\s*handler\s*\(/.exec(blank.slice(closeBracket(blank, open) + 1, closeBracket(blank, open) + 80));
        if (chained) handler = argumentsAt(blank, closeBracket(blank, open) + chained[0].length)[0];
      }
      this.addSite(role, { text, fn }, args[0]!, handler, m.index, 0);
    }
  }

  /** `eb.registerHandler(…)`, `eb.send(…)`, `eb.publish(…)` where `eb` is the bridge client's EventBus. */
  scanClient(text: Text): void {
    const { code, blank } = text;
    const constructors = new Set<string>();
    const module = String.raw`['"]${CLIENT_MODULE}['"]`;
    for (const re of [
      new RegExp(String.raw`\bimport\s+(?:type\s+)?(?:\*\s*as\s+)?([A-Za-z_$][\w$]*)[^;'"]*?\bfrom\s*${module}`, 'g'),
      new RegExp(String.raw`\bdefault\s*(?::|as)\s*([A-Za-z_$][\w$]*)[^;'"]*?(?:\bfrom|\bimport\s*\(|\brequire\s*\()\s*${module}`, 'g'),
      new RegExp(String.raw`\bimport\s*\{[^}'"]*?\b(EventBus)\b(?!\s+as\b)[^}'"]*\}\s*from\s*${module}`, 'g'),
      new RegExp(String.raw`\b([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+import|require)\s*\(\s*${module}`, 'g'),
    ]) {
      for (const found of code.matchAll(re)) constructors.add(found[1]!);
    }
    if (constructors.size === 0) return;
    const type = `(?:${[...constructors].map(escapeRegExp).join('|')})`;
    const buses = new Set<string>();
    for (const re of [
      new RegExp(String.raw`\b([A-Za-z_$][\w$]*)\s*(?::[^=;,()]*)?=\s*new\s+${type}\b`, 'g'),
      new RegExp(String.raw`\b([A-Za-z_$][\w$]*)\s*[?!]?\s*:\s*${type}\b`, 'g'),
    ]) {
      for (const found of blank.matchAll(re)) buses.add(found[1]!);
    }
    if (buses.size === 0) return;
    const call = new RegExp(
      String.raw`\b(?:${[...buses].map(escapeRegExp).join('|')})\s*[?!]?\.\s*(registerHandler|send|publish)\s*(?:<[^()]*>\s*)?\(`, 'g');
    let m: RegExpExecArray | null;
    while ((m = call.exec(blank))) {
      const fn = this.functionAt(text, m.index);
      if (!fn) continue;
      const args = argumentsAt(blank, m.index + m[0].length - 1);
      if (args.length === 0) continue;
      const role: Role = m[1] === 'registerHandler' ? 'consume' : 'send';
      // The headers before the handler are optional.
      this.addSite(role, { text, fn }, args[0]!, role === 'consume' && args.length > 1 ? args[args.length - 1] : undefined, m.index, 0);
    }
  }

  /** Follow every wrapper found so far to its callers, and the wrappers among those to theirs. */
  async followWrappers(onYield: MaybeYield): Promise<void> {
    for (let i = 0; i < this.wrappers.length; i++) {
      await onYield();
      const wrapper = this.wrappers[i]!;
      const name = new RegExp(String.raw`\b${escapeRegExp(wrapper.node.name)}\s*(?:<[^()]*>\s*)?\(`, 'g');
      for (const edge of this.queries.getIncomingEdges(wrapper.node.id, ['calls'])) {
        if (edge.provenance === 'heuristic' || !edge.line) continue;
        const fn = this.queries.getNodeById(edge.source);
        const text = fn && this.text(fn.filePath);
        if (!fn || !text) continue;
        // The edge says where the call's expression starts; the name can be further down a chain.
        const line = text.lineStart(edge.line);
        let from = line + (edge.column ?? 0);
        name.lastIndex = 0;
        let m = name.exec(text.blank.slice(from, from + MAX_CALLEE));
        if (!m && from !== line) {
          from = line;
          name.lastIndex = 0;
          m = name.exec(text.blank.slice(from, from + MAX_CALLEE));
        }
        if (!m) continue;
        const at = from + m.index;
        const key = `${wrapper.role}:${text.file}:${at}`;
        if (this.readCalls.has(key)) continue;
        this.readCalls.add(key);
        const args = argumentsAt(text.blank, at + m[0].length - 1);
        const address = args[wrapper.addressAt];
        if (!address) continue;
        this.addSite(wrapper.role, { text, fn }, address, args[wrapper.handlerAt], at, wrapper.depth + 1);
      }
    }
  }

  private addSite(role: Role, scope: Scope, address: Span, handler: Span | undefined, at: number, depth: number): void {
    const { text } = scope;
    const fn = scope.fn!;
    const [start, end] = trimmed(text.code, address);
    const parameters = parameterNames(fn, text.java);
    const addressAt = parameters.indexOf(text.code.slice(start, end));
    if (addressAt >= 0) {
      const key = `${role}:${fn.id}:${addressAt}`;
      if (depth >= MAX_WRAPPER_DEPTH || this.knownWrappers.has(key)) return;
      this.knownWrappers.add(key);
      // `consumer(address, guarded(address, handler))`: the parameter handed on, itself or wrapped again.
      const handed = handler ? text.blank.slice(handler[0], handler[1]) : '';
      const handlerAt = parameters.findIndex((p, i) => i !== addressAt && p !== '' && new RegExp(String.raw`(?<![\w$.])${escapeRegExp(p)}(?![\w$])`).test(handed));
      this.wrappers.push({ node: fn, role, addressAt, handlerAt, depth });
      return;
    }
    const site: Site = {
      role,
      node: (role === 'consume' && handler && this.handlerNode(scope, handler)) || fn,
      file: text.file,
      line: text.lineAt(at),
    };
    for (const read of new Set(this.address(scope, [start, end], 0) ?? [])) {
      // Named by its first letters on, or by nothing: `*.done` is any address there is.
      if (!/^[A-Za-z_][^*]*[\w$.:/-]/.test(read)) continue;
      const known = this.sites.get(read);
      if (known) known.push(site);
      else this.sites.set(read, [site]);
    }
  }

  /** The method a handler argument names (`this::onMessage`, `this.onMessage`, `onMessage`); null for a lambda, which is its registrar's own code. */
  private handlerNode({ text, fn }: Scope, span: Span): Node | null {
    const written = text.code.slice(...trimmed(text.code, span));
    const m = text.java
      ? /^(this|[A-Z][\w$]*)\s*::\s*([A-Za-z_$][\w$]*)$/.exec(written)
      : /^(?:(this)\s*\.\s*)?([A-Za-z_$][\w$]*)(?:\s*\.\s*bind\s*\(\s*this\s*\))?$/.exec(written);
    if (!m) return null;
    const [, owner, name] = m;
    if (owner !== undefined && owner !== 'this') return this.member(owner, name!, ['method']);
    const near = nodesNamed(this.ctx, text.file, name!).filter((n) => n.name === name && (n.kind === 'method' || n.kind === 'function'));
    const own = owner === 'this' && fn ? near.filter((n) => ownerOf(n) === ownerOf(fn)) : near;
    return own.length === 1 ? own[0]! : null;
  }

  private functionAt(text: Text, index: number): Node | null {
    const nodes = this.ctx.getNodesInFile(text.file);
    const line = text.lineAt(index);
    return enclosingFn(nodes, line) ?? enclosingValue(nodes, line);
  }

  /** Whether `name`, used at `at`, is a variable of type EventBus: the nearest declaration in the function decides, else the file's fields. */
  private isJavaBus(text: Text, name: string, at: number, fn: Node): boolean {
    let declared = text.buses.get(name);
    if (!declared) {
      declared = { at: [], bus: [], field: false };
      const nodes = this.ctx.getNodesInFile(text.file);
      const declaration = new RegExp(String.raw`\b([A-Za-z_$][\w$.]*)(?:\s*<[^;=(){}]*>)?\s+${escapeRegExp(name)}\s*(?=[;=,):])(?:=\s*([^;]*))?`, 'g');
      for (const m of text.blank.matchAll(declaration)) {
        const type = m[1]!;
        if (type === 'return' || type === 'throw' || type === 'new' || type === 'else') continue;
        const bus = /(?:^|\.)EventBus$/.test(type) || (type === 'var' && /\beventBus\s*\(\s*\)\s*$/.test(m[2] ?? ''));
        declared.at.push(m.index);
        declared.bus.push(bus);
        if (bus && !enclosingFn(nodes, text.lineAt(m.index))) declared.field = true;
      }
      text.buses.set(name, declared);
    }
    let low = 0;
    let high = declared.at.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (declared.at[middle]! < at) low = middle + 1;
      else high = middle;
    }
    return low > 0 && declared.at[low - 1]! >= text.lineStart(fn.startLine) ? declared.bus[low - 1]! : declared.field;
  }

  // ---------------------------------------------------------------------------
  // Addresses
  // ---------------------------------------------------------------------------

  /** Every address the expression can hold, with a hole for each part the source does not say; null when it says nothing at all. */
  private address(scope: Scope, span: Span, depth: number): string[] | null {
    const { code, blank, java } = scope.text;
    const [start, end] = trimmed(code, span);
    if (start >= end || depth > MAX_ADDRESS_DEPTH) return null;

    if (blank[start] === '(' && closeBracket(blank, start) === end - 1) return this.address(scope, [start + 1, end - 1], depth);

    // `live ? channel(id) : null`
    const conditional = splitSpan(blank, [start, end], '?');
    if (conditional.length === 2 && blank[conditional[1]![0]] !== '.') {
      const branches = splitSpan(blank, conditional[1]!, ':');
      if (branches.length !== 2) return null;
      const read = branches.flatMap((b) => this.address(scope, b, depth + 1) ?? []);
      return read.length > 0 && read.length <= MAX_ADDRESSES ? read : null;
    }

    const terms = splitSpan(blank, [start, end], '+');
    if (terms.length > 1) {
      let read = [''];
      for (const term of terms) {
        const parts = this.address(scope, term, depth + 1) ?? [HOLE];
        read = read.flatMap((left) => parts.map((right) => left + right));
        if (read.length > MAX_ADDRESSES) return null;
      }
      return read.map(oneHole);
    }

    const quote = code[start]!;
    if (quote === '"' || quote === "'" || quote === '`') {
      const literal = code.slice(start + 1, end - 1);
      if (code[end - 1] !== quote || literal.includes('\\')) return null;
      return quote === '`' ? this.template(scope, start + 1, end - 1, depth) : [literal];
    }

    const path = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*/.exec(code.slice(start, end));
    if (!path) return null;
    const names = path[0].split('.').map((part) => part.trim());
    const after = start + path[0].length;
    if (after === end) return this.named(scope, names, start, depth);
    if (blank[after] === '(' && closeBracket(blank, after) === end - 1) {
      const args = argumentsAt(blank, after);
      if (java && names.join('.') === 'String.format') {
        const format = args[0] && this.address(scope, args[0], depth + 1);
        return format ? format.map((f) => oneHole(f.replace(/%[-\d.]*[a-zA-Z]/g, HOLE))) : null;
      }
      return this.helper(scope, names, args, depth);
    }
    return null;
  }

  /** The text of a template literal, each `${…}` read as an expression of its own. */
  private template(scope: Scope, start: number, end: number, depth: number): string[] | null {
    const { code } = scope.text;
    let read = [''];
    for (let i = start; i < end; i++) {
      if (code[i] !== '$' || code[i + 1] !== '{') {
        read = read.map((r) => r + code[i]!);
        continue;
      }
      // The interpolation is code, and blanked with the string around it: its brackets are counted here.
      let close = i + 2;
      for (let open = 1; close < end; close++) {
        if (code[close] === '{') open++;
        else if (code[close] === '}' && --open === 0) break;
      }
      const inner = code.slice(i + 2, close).trim();
      const parts = /^[A-Za-z_$][\w$.]*$/.test(inner) ? (this.named(scope, inner.split('.'), i, depth + 1) ?? [HOLE]) : [HOLE];
      read = read.flatMap((left) => parts.map((right) => left + right));
      if (read.length > MAX_ADDRESSES) return null;
      i = close;
    }
    return read.map(oneHole);
  }

  /** What a name holds: a bound parameter, a local, or a constant. */
  private named(scope: Scope, names: string[], at: number, depth: number): string[] | null {
    if (depth > MAX_ADDRESS_DEPTH) return null;
    const name = names[names.length - 1]!;
    if (names.length === 1 && scope.fn) {
      const bound = scope.bound?.get(name);
      if (bound) return [...bound];
      if (parameterNames(scope.fn, scope.text.java).includes(name)) return null;
      const local = this.local(scope, name, at, depth);
      if (local !== undefined) return local;
    }
    return this.agreed(this.constants(scope, names), (n) => {
      const text = this.text(n.filePath);
      if (!text) return null;
      const from = text.lineStart(n.startLine);
      const m = new RegExp(String.raw`(?<![\w$.])${escapeRegExp(name)}\s*(?::[^=;,(){}]*(?==))?[=:](?![=>])`).exec(text.blank.slice(from, Math.min(text.lineStart(n.endLine + 1), from + MAX_HELPER)));
      if (!m) return null;
      // One that can be assigned again holds what it was given last, which its declaration does not say.
      const declared = text.blank.slice(from, from + m.index);
      if (text.java ? n.kind !== 'constant' && !/\bfinal\b/.test(declared) : /\b(?:let|var)\b/.test(declared)) return null;
      const value = from + m.index + m[0].length;
      return this.address({ text, fn: null }, [value, expressionEnd(text, value)], depth + 1);
    });
  }

  /**
   * What a local holds at `at`: its one initializer, or, declared bare, each value a branch gives it
   * (`String address; if (own) address = …; else address = …;`). Undefined when the function declares no
   * such local; null when it can't be told: one initialized and assigned again holds either, and the text
   * does not say which.
   */
  private local(scope: Scope, name: string, at: number, depth: number): string[] | null | undefined {
    const { text, fn } = scope;
    const from = text.lineStart(fn!.startLine);
    if (at - from > MAX_LOOK_BACK) return null;
    const before = text.blank.slice(from, at);
    const word = escapeRegExp(name);
    const declaration = text.java
      ? new RegExp(String.raw`\b(?:String|var)\s+${word}\s*([=;:,)])`, 'g')
      : new RegExp(String.raw`\b(?:const|let|var)\s+${word}\s*(?::[^=;\n]*)?([=;\n])`, 'g');
    const declared = [...before.matchAll(declaration)];
    if (declared.length === 0) return undefined;
    const last = declared[declared.length - 1]!;
    if (last[1] !== '=' && last[1] !== ';' && last[1] !== '\n') return null;
    const written = last.index + last[0].length;
    const assigned = [...before.slice(written).matchAll(new RegExp(String.raw`(?<![\w$.])${word}\s*(\+?)=(?![=>])`, 'g'))];
    if (assigned.some((m) => m[1] === '+')) return null;
    if ((last[1] === '=') === (assigned.length > 0)) return null;
    const values = last[1] === '=' ? [from + written] : assigned.map((m) => from + written + m.index + m[0].length);
    const read: string[] = [];
    for (const value of values) read.push(...(this.address(scope, [value, expressionEnd(text, value)], depth + 1) ?? []));
    return read.length > 0 && read.length <= MAX_ADDRESSES ? read : null;
  }

  /** What a helper returns, its parameters standing for the arguments given: `Topics.orderChanged(id)`. */
  private helper(scope: Scope, names: string[], args: Span[], depth: number): string[] | null {
    const name = names[names.length - 1]!;
    let declared: Node[];
    if (names.length > 1 && names[names.length - 2] !== 'this') {
      const owner = names[names.length - 2]!;
      declared = this.ctx.getNodesByName(name).filter((n) => n.kind === 'method' && ownerOf(n) === owner);
    } else {
      const near = nodesNamed(this.ctx, scope.text.file, name).filter((n) => n.name === name && (n.kind === 'method' || n.kind === 'function'));
      const imported = near.length > 0 ? null : scope.text.java ? this.staticImport(scope.text, name) : this.importedFile(scope.text.file, name);
      declared = near.length > 0 || !imported ? near
        : scope.text.java
          ? this.ctx.getNodesByName(name).filter((n) => n.kind === 'method' && ownerOf(n) === imported)
          : nodesNamed(this.ctx, imported, name).filter((n) => n.name === name && n.kind === 'function');
    }
    const given = args.map((arg) => this.address(scope, arg, depth + 1) ?? [HOLE]);
    return this.agreed(declared, (n) => {
      const text = this.text(n.filePath);
      if (!text) return null;
      const parameters = parameterNames(n, text.java);
      if (parameters.length !== args.length) return null;
      const from = text.lineStart(n.startLine);
      const to = text.lineStart(n.endLine + 1);
      if (to - from > MAX_HELPER) return null;
      const body = text.blank.slice(from, to);
      const returns = [...body.matchAll(/\breturn\b/g)];
      let value: number;
      if (returns.length === 1) value = from + returns[0]!.index + 'return'.length;
      else {
        // `(id) => `orders.${id}``
        const arrow = returns.length === 0 && !text.java ? /=>\s*(?!\s|\{)/.exec(body) : null;
        if (!arrow) return null;
        value = from + arrow.index + arrow[0].length;
      }
      const bound = new Map(parameters.map((p, i) => [p, given[i]!] as const));
      return this.address({ text, fn: n, bound }, [value, expressionEnd(text, value)], depth + 1);
    });
  }

  /** The declarations a constant's name can mean where it is written. */
  private constants({ text, fn }: Scope, names: string[]): Node[] {
    const name = names[names.length - 1]!;
    const isConstant = (n: Node): boolean => n.name === name && (n.kind === 'constant' || n.kind === 'field' || n.kind === 'variable' || n.kind === 'property' || n.kind === 'enum_member');
    const owner = names.length > 1 ? names[names.length - 2]! : null;
    if (owner !== null && owner !== 'this') {
      const from = text.java ? null : this.importedFile(text.file, owner);
      return from
        ? nodesNamed(this.ctx, from, name).filter(isConstant)
        : this.ctx.getNodesByName(name).filter((n) => isConstant(n) && ownerOf(n) === owner);
    }
    const near = nodesNamed(this.ctx, text.file, name).filter(isConstant);
    const own = fn ? near.filter((n) => ownerOf(n) === ownerOf(fn)) : [];
    if (own.length > 0) return own;
    if (near.length > 0) return near;
    if (text.java) {
      const from = this.staticImport(text, name);
      return from ? this.ctx.getNodesByName(name).filter((n) => isConstant(n) && ownerOf(n) === from) : [];
    }
    const from = this.importedFile(text.file, name);
    return from ? nodesNamed(this.ctx, from, name).filter(isConstant) : [];
  }

  /** The class `import static a.b.Topics.NAME;` takes a bare name from. */
  private staticImport(text: Text, name: string): string | null {
    return new RegExp(String.raw`\bimport\s+static\s+(?:[\w$]+\.)*([\w$]+)\.${escapeRegExp(name)}\s*;`).exec(text.blank)?.[1] ?? null;
  }

  private importedFile(file: string, local: string): string | null {
    const language: Language = file.endsWith('.vue') ? 'vue' : file.endsWith('.svelte') ? 'svelte' : /\.tsx$/.test(file) ? 'tsx' : /\.[cm]?ts$/.test(file) ? 'typescript' : file.endsWith('.jsx') ? 'jsx' : 'javascript';
    const binding = this.ctx.getImportMappings(file, language).find((m) => m.localName === local);
    return binding ? resolveImportPath(binding.source, file, language, this.ctx) : null;
  }

  private member(owner: string, name: string, kinds: ReadonlyArray<Node['kind']>): Node | null {
    const found = this.ctx.getNodesByName(name).filter((n) => kinds.includes(n.kind) && ownerOf(n) === owner);
    return found.length === 1 ? found[0]! : null;
  }

  /** The one answer every declaration gives; null when there is none, or they disagree. */
  private agreed(declared: Node[], read: (n: Node) => string[] | null): string[] | null {
    if (declared.length === 0 || declared.length > MAX_ADDRESSES) return null;
    let answer: string[] | null = null;
    for (const n of declared) {
      const one = read(n);
      if (!one || (answer && answer.join('\n') !== one.join('\n'))) return null;
      answer = one;
    }
    return answer;
  }
}

/** Two unknown parts side by side are one. */
function oneHole(address: string): string {
  return address.replace(/\*{2,}/g, HOLE);
}

/** The simple name of the type a member is declared in: `a.b::Topics::orderChanged` → `Topics`. */
function ownerOf(n: Node): string | null {
  const parts = n.qualifiedName.split('::');
  return parts.length > 1 ? parts[parts.length - 2]! : null;
}

/** The folder of the nearest build file: the module `file` belongs to. */
function moduleReader(ctx: ResolutionContext): (file: string) => string {
  const known = new Map<string, string>();
  const of = (folder: string): string => {
    let module = known.get(folder);
    if (module === undefined) {
      module = folder === '' || BUILD_FILES.some((name) => ctx.fileExists(`${folder}/${name}`)) ? folder : of(folder.slice(0, Math.max(0, folder.lastIndexOf('/'))));
      known.set(folder, module);
    }
    return module;
  };
  return (file) => of(file.slice(0, Math.max(0, file.lastIndexOf('/'))));
}

/**
 * The modules whose own Java code both sends to the address and consumes it. Two of them are two programs that
 * happen to use the same name (`news-feed`, in each of a repository's examples), and nothing in the source says
 * one's message reaches the other: each then keeps to itself.
 */
function closedModules(senders: Site[], consumers: Site[], moduleOf: (file: string) => string): Set<string> {
  const own = (sites: Site[]): Set<string> => new Set(sites.filter((s) => JAVA_FILE.test(s.file) && !isTestPath(s.file)).map((s) => moduleOf(s.file)));
  const consuming = own(consumers);
  return new Set([...own(senders)].filter((module) => consuming.has(module)));
}

export async function vertxEventBusEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const reader = new BusReader(queries, ctx);
  let scanned = 0;
  for (const file of ctx.getAllFiles()) {
    if ((++scanned & 15) === 0) await onYield();
    const java = JAVA_FILE.test(file);
    if (!java && !JS_FILE.test(file)) continue;
    const content = ctx.readFile(file);
    if (!content || !(java ? /\bEventBus\b|\beventBus\s*\(/.test(content) : CLIENT_MODULE_RE.test(content))) continue;
    const text = reader.text(file);
    if (!text) continue;
    if (java) reader.scanJava(text);
    else reader.scanClient(text);
  }
  await reader.followWrappers(onYield);

  const edges: Edge[] = [];
  const seen = new Set<string>();
  const moduleOf = moduleReader(ctx);
  for (const [address, sites] of reader.sites) {
    let senders = sites.filter((s) => s.role === 'send');
    // Tests that send to an address don't make it generic.
    if (senders.length > FANOUT_CAP) senders = senders.filter((s) => !isTestPath(s.file));
    const consumers = sites.filter((s) => s.role === 'consume');
    if (senders.length === 0 || consumers.length === 0 || senders.length > FANOUT_CAP || consumers.length > FANOUT_CAP) continue;
    const separate = closedModules(senders, consumers, moduleOf).size > 1;
    for (const s of senders) for (const c of consumers) {
      if (s.node.id === c.node.id) continue;
      // A test's own consumer answers that test alone.
      if (isTestPath(c.file) && s.file !== c.file) continue;
      if (separate && moduleOf(s.file) !== moduleOf(c.file)) continue;
      const key = `${s.node.id}>${c.node.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const fromServer = JAVA_FILE.test(s.file);
      const tier = fromServer === JAVA_FILE.test(c.file) ? undefined : fromServer ? TIER_SERVER_TO_CLIENT : TIER_CLIENT_TO_SERVER;
      edges.push({
        source: s.node.id,
        target: c.node.id,
        kind: 'calls',
        line: s.line,
        provenance: 'heuristic',
        metadata: { synthesizedBy: 'vertx-event-bus', event: address, registeredAt: `${c.file}:${c.line}`, ...(tier && { tier }) },
      });
    }
  }
  return edges;
}
