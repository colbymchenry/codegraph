/**
 * Lua / Luau table-field callback dispatch (#3943).
 *
 * A Lua table can store a function in a field — `w.on_click = callback` in a
 * constructor, `callbacks.k = options.k` in a module initializer, or
 * `init { k = fn }` at the call site — and invoke it later as `t.k()`.
 * Extraction records the wiring (`references` / `fnRef`) but not the indirect
 * call, so flows stop at `w.on_click()` with no callee.
 *
 * Links each call through `recv.field()` to the functions registered for that
 * `(file, receiver name, field)` channel: direct assignments, one hop of
 * field-to-field copy, and callback parameters wired at call sites (via fnRef).
 */

import type { Edge, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';
import { enclosingFn, lineAt } from './synth-utils';

const IDENT = String.raw`[A-Za-z_]\w*`;
/** `x.field(` — invoke through a table field. */
const FIELD_CALL_RE = new RegExp(String.raw`(?<![\w.])(${IDENT})\s*\.\s*(${IDENT})\s*\(`, 'g');
/** `x.field = v` — store into a table field (not `==`). */
const FIELD_ASSIGN_RE = new RegExp(String.raw`(?<![\w.])(${IDENT})\s*\.\s*(${IDENT})\s*=(?!=)`, 'g');
/** `other.field` copy source / plain name. */
const PLAIN_VALUE_RE = new RegExp(String.raw`^${IDENT}(?:\s*\.\s*${IDENT})?$`);

interface FieldValue {
  target: Node;
  site: string;
}

interface Dispatch {
  fn: Node;
  line: number;
  channel: string;
  field: string;
}

function channelKey(file: string, receiver: string, field: string): string {
  return `${file}\0${receiver}\0${field}`;
}

function normalizeIdent(s: string): string {
  return s.replace(/\s+/g, '');
}

/** Parameters of a Lua function/method: `function f(a, b)` or `function T.m(a)`. */
function paramNames(fn: Node, ctx: ResolutionContext): string[] {
  const content = ctx.readFile(fn.filePath);
  if (!content) return [];
  const lines = content.split('\n').slice((fn.startLine ?? 1) - 1, fn.endLine ?? fn.startLine);
  const head = lines.join('\n').slice(0, 400);
  const m = /function\s+[\w.:]*\s*\(([^)]*)\)/.exec(head);
  if (!m) return [];
  return m[1]!
    .split(',')
    .map((p) => p.trim().split(/\s+/)[0]!)
    .filter((n) => n && /^[A-Za-z_]\w*$/.test(n));
}

export async function luaFuncFieldEdges(
  queries: QueryBuilder,
  ctx: ResolutionContext,
  onYield: MaybeYield,
  maxPerChannel: number,
): Promise<Edge[]> {
  const luaFiles = ctx.getAllFiles().filter((f) => f.endsWith('.lua') || f.endsWith('.luau'));
  if (luaFiles.length === 0) return [];

  const direct = new Map<string, FieldValue[]>();
  const copies = new Map<string, Array<{ from: string; label: string }>>();

  const fnRefsMemo = new Map<string, Edge[]>();
  const fnRefsOf = (ownerId: string): Edge[] => {
    const hit = fnRefsMemo.get(ownerId);
    if (hit) return hit;
    const edges = queries.getOutgoingEdges(ownerId, ['references']).filter((e) => e.metadata?.fnRef === true);
    fnRefsMemo.set(ownerId, edges);
    return edges;
  };

  const recordFn = (channel: string, target: Node, site: string): void => {
    const list = direct.get(channel) ?? [];
    if (list.some((v) => v.target.id === target.id)) return;
    list.push({ target, site });
    direct.set(channel, list);
  };

  const recordCopy = (into: string, from: string, label: string): void => {
    if (into === from) return;
    const list = copies.get(into) ?? [];
    if (!list.some((c) => c.from === from)) list.push({ from, label });
    copies.set(into, list);
  };

  const callsMemo = new Map<string, Edge[]>();
  const incomingCalls = (fnId: string): Edge[] => {
    const hit = callsMemo.get(fnId);
    if (hit) return hit;
    const edges = queries.getIncomingEdges(fnId, ['calls']);
    callsMemo.set(fnId, edges);
    return edges;
  };

  const valuesFromCallerLine = (caller: Node, line: number): Node[] => {
    const out: Node[] = [];
    for (const r of fnRefsOf(caller.id).filter((e) => e.line === line)) {
      const t = queries.getNodeById(r.target);
      if (t && (t.kind === 'function' || t.kind === 'method')) out.push(t);
    }
    return out;
  };

  /** Fn refs at every call site that passes `param` (any argument position). */
  const paramWiring = (fn: Node, param: string): FieldValue[] => {
    if (!paramNames(fn, ctx).includes(param)) return [];
    const values: FieldValue[] = [];
    for (const call of incomingCalls(fn.id)) {
      if (!call.line) continue;
      const caller = queries.getNodeById(call.source);
      if (!caller) continue;
      for (const t of valuesFromCallerLine(caller, call.line)) {
        values.push({ target: t, site: `${caller.filePath}:${call.line}` });
      }
    }
    return values;
  };

  /** Fn refs wired into `param.field` at call sites — `init { k = fn }` shape. */
  const paramFieldWiring = (fn: Node, param: string, _field: string): FieldValue[] =>
    paramWiring(fn, param);

  const dispatches: Dispatch[] = [];
  let scanned = 0;

  for (const file of luaFiles) {
    if ((++scanned & 31) === 0) await onYield();
    const raw = ctx.readFile(file);
    if (!raw) continue;
    const nodes = ctx.getNodesInFile(file);

    FIELD_CALL_RE.lastIndex = 0;
    for (let m = FIELD_CALL_RE.exec(raw); m; m = FIELD_CALL_RE.exec(raw)) {
      const recv = normalizeIdent(m[1]!);
      const field = normalizeIdent(m[2]!);
      const line = lineAt(raw, m.index);
      const fn = enclosingFn(nodes, line);
      if (!fn || (fn.language !== 'lua' && fn.language !== 'luau')) continue;
      dispatches.push({
        fn,
        line,
        channel: channelKey(file, recv, field),
        field: `${recv}.${field}`,
      });
    }

    FIELD_ASSIGN_RE.lastIndex = 0;
    for (let m = FIELD_ASSIGN_RE.exec(raw); m; m = FIELD_ASSIGN_RE.exec(raw)) {
      const recv = normalizeIdent(m[1]!);
      const field = normalizeIdent(m[2]!);
      const assignEnd = m.index + m[0].length;
      const nl = raw.indexOf('\n', assignEnd);
      const rest = raw.slice(assignEnd, nl === -1 ? raw.length : nl);
      const value = rest.trimStart().split(/[\s,;]/)[0] ?? '';
      const line = lineAt(raw, assignEnd);
      const fn = enclosingFn(nodes, line);
      if (!fn || (fn.language !== 'lua' && fn.language !== 'luau')) continue;
      const into = channelKey(file, recv, field);
      const v = normalizeIdent(value);
      if (!PLAIN_VALUE_RE.test(v)) continue;
      const dot = v.indexOf('.');
      if (dot >= 0) {
        const srcRecv = v.slice(0, dot);
        const srcField = v.slice(dot + 1);
        const from = channelKey(file, srcRecv, srcField);
        recordCopy(into, from, v);
        for (const w of paramFieldWiring(fn, srcRecv, srcField)) recordFn(from, w.target, w.site);
        continue;
      }
      for (const r of fnRefsOf(fn.id).filter((e) => e.line === line && normalizeIdent(String(e.metadata?.refName ?? '')) === v)) {
        const t = queries.getNodeById(r.target);
        if (t && (t.kind === 'function' || t.kind === 'method')) recordFn(into, t, `${file}:${line}`);
      }
      for (const w of paramWiring(fn, v)) recordFn(into, w.target, w.site);
    }
  }

  if (dispatches.length === 0) return [];

  const valuesMemo = new Map<string, FieldValue[]>();
  const valuesOf = (channel: string): FieldValue[] => {
    let out = valuesMemo.get(channel);
    if (out) return out;
    const byTarget = new Map<string, FieldValue>();
    const add = (v: FieldValue): void => {
      if (!byTarget.has(v.target.id)) byTarget.set(v.target.id, v);
    };
    for (const v of direct.get(channel) ?? []) add(v);
    for (const c of copies.get(channel) ?? []) {
      for (const v of valuesOf(c.from)) add(v);
    }
    out = [...byTarget.values()].slice(0, maxPerChannel);
    valuesMemo.set(channel, out);
    return out;
  };

  const edges: Edge[] = [];
  const seen = new Set<string>();
  for (const d of dispatches) {
    for (const v of valuesOf(d.channel)) {
      if (v.target.id === d.fn.id) continue;
      const key = `${d.fn.id}>${v.target.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({
        source: d.fn.id,
        target: v.target.id,
        kind: 'calls',
        line: d.line,
        provenance: 'heuristic',
        metadata: {
          synthesizedBy: 'lua-func-field',
          field: d.field,
          registeredAt: v.site,
        },
      });
    }
  }
  return edges;
}