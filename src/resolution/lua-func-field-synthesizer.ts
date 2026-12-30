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
 * receiver channel: direct assignments, one hop of field-to-field copy, and
 * callback parameters wired at call sites (via fnRef).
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

function normalizeIdent(s: string): string {
  return s.replace(/\s+/g, '');
}

function siteLine(site: string): number {
  const n = Number(site.slice(site.lastIndexOf(':') + 1));
  return Number.isFinite(n) ? n : 0;
}

function matchingBracket(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (--depth === 0) return i;
    }
  }
  return -1;
}

function listItems(text: string, open: number, close: number): Array<{ text: string; start: number }> {
  const items: Array<{ text: string; start: number }> = [];
  let depth = 0;
  let start = open + 1;
  const push = (end: number): void => {
    const raw = text.slice(start, end);
    const t = raw.trim();
    if (t) items.push({ text: t, start: start + raw.length - raw.trimStart().length });
  };
  for (let i = open + 1; i < close; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      push(i);
      start = i + 1;
    }
  }
  push(close);
  return items;
}

/** The `argIndex` argument text at `callee(...)` or `obj.callee {…}` on one source line. */
function callArgText(line: string, callee: string, argIndex: number): string | null {
  const paren = new RegExp(String.raw`(?:\.\s*|\b)${callee}\s*\(`);
  const m = paren.exec(line);
  if (m) {
    const open = m.index + m[0].length - 1;
    const close = matchingBracket(line, open);
    if (close < 0) return null;
    return listItems(line, open, close)[argIndex]?.text ?? null;
  }
  if (argIndex !== 0) return null;
  const brace = new RegExp(String.raw`(?:\.\s*|\b)${callee}\s*\{`);
  const bm = brace.exec(line);
  if (!bm) return null;
  const open = bm.index + bm[0].length - 1;
  const close = matchingBracket(line, open);
  if (close < 0) return null;
  return line.slice(open, close + 1);
}

function tableFieldRhs(tableText: string, field: string): string | null {
  const t = tableText.trim();
  if (!t.startsWith('{')) return null;
  const close = matchingBracket(t, 0);
  if (close < 0) return null;
  const keyRe = new RegExp(String.raw`^(${IDENT})\s*=\s*(.+)$`);
  for (const item of listItems(t, 0, close)) {
    const km = keyRe.exec(item.text);
    if (km && km[1] === field) return km[2]!.trim();
  }
  return null;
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

function localDeclaredInFn(raw: string, recv: string, line: number, fn: Node): boolean {
  const lines = raw.split('\n');
  const re = new RegExp(String.raw`^\s*local\s+${recv}\b`);
  for (let at = line - 1; at >= (fn.startLine ?? 1); at--) {
    if (re.test(lines[at - 1] ?? '')) return true;
  }
  return false;
}

function returnsBinding(fn: Node, recv: string, ctx: ResolutionContext): boolean {
  const content = ctx.readFile(fn.filePath);
  if (!content) return false;
  const lines = content.split('\n').slice((fn.startLine ?? 1) - 1, fn.endLine ?? fn.startLine);
  const body = lines.join('\n');
  return new RegExp(String.raw`return\s+${recv}\b`).test(body);
}

/** Scope keys for `recv.field` at `line` inside `ownerFn` (may alias chunk scope for returned locals). */
function recvFieldChannels(
  file: string,
  recv: string,
  field: string,
  line: number,
  ownerFn: Node,
  raw: string,
  ctx: ResolutionContext,
): string[] {
  const suffix = `\0${recv}\0${field}`;
  const chunk = `chunk\0${file}${suffix}`;
  if (paramNames(ownerFn, ctx).includes(recv)) return [chunk];
  if (localDeclaredInFn(raw, recv, line, ownerFn)) {
    const scoped = `${ownerFn.id}${suffix}`;
    return returnsBinding(ownerFn, recv, ctx) ? [scoped, chunk] : [scoped];
  }
  return [chunk];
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
    const existing = list.find((v) => v.target.id === target.id);
    if (existing) {
      if (siteLine(site) > siteLine(existing.site)) existing.site = site;
      return;
    }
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

  const fnRefTargets = (caller: Node, line: number, refName: string): Node[] => {
    const want = normalizeIdent(refName);
    const out: Node[] = [];
    for (const r of fnRefsOf(caller.id).filter(
      (e) => e.line === line && normalizeIdent(String(e.metadata?.refName ?? '')) === want,
    )) {
      const t = queries.getNodeById(r.target);
      if (t && (t.kind === 'function' || t.kind === 'method')) out.push(t);
    }
    return out;
  };

  /** Fn refs from callers that pass `param` in that parameter slot only. */
  const paramWiring = (fn: Node, param: string): FieldValue[] => {
    const argIndex = paramNames(fn, ctx).indexOf(param);
    if (argIndex < 0) return [];
    const values: FieldValue[] = [];
    for (const call of incomingCalls(fn.id)) {
      if (!call.line) continue;
      const caller = queries.getNodeById(call.source);
      if (!caller) continue;
      const content = ctx.readFile(caller.filePath);
      if (!content) continue;
      const lineText = content.split('\n')[call.line - 1] ?? '';
      const arg = callArgText(lineText, fn.name, argIndex);
      if (!arg) continue;
      const ident = normalizeIdent(arg);
      if (!new RegExp(String.raw`^${IDENT}$`).test(ident)) continue;
      for (const t of fnRefTargets(caller, call.line, ident)) {
        values.push({ target: t, site: `${caller.filePath}:${call.line}` });
      }
    }
    return values;
  };

  /** Fn refs wired into `param.field` at call sites — `bind { ok = fn }` shape. */
  const paramFieldWiring = (fn: Node, param: string, field: string): FieldValue[] => {
    const argIndex = paramNames(fn, ctx).indexOf(param);
    if (argIndex < 0) return [];
    const values: FieldValue[] = [];
    for (const call of incomingCalls(fn.id)) {
      if (!call.line) continue;
      const caller = queries.getNodeById(call.source);
      if (!caller) continue;
      const content = ctx.readFile(caller.filePath);
      if (!content) continue;
      const lineText = content.split('\n')[call.line - 1] ?? '';
      const arg = callArgText(lineText, fn.name, argIndex);
      if (!arg) continue;
      let refName: string | null = null;
      const trimmed = arg.trim();
      if (trimmed.startsWith('{')) refName = tableFieldRhs(trimmed, field);
      else if (normalizeIdent(trimmed) === `${param}.${field}`) continue;
      if (!refName) continue;
      const ident = normalizeIdent(refName);
      if (!new RegExp(String.raw`^${IDENT}$`).test(ident)) continue;
      for (const t of fnRefTargets(caller, call.line, ident)) {
        values.push({ target: t, site: `${caller.filePath}:${call.line}` });
      }
    }
    return values;
  };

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
      for (const channel of recvFieldChannels(file, recv, field, line, fn, raw, ctx)) {
        dispatches.push({ fn, line, channel, field: `${recv}.${field}` });
      }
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
      const intoChannels = recvFieldChannels(file, recv, field, line, fn, raw, ctx);
      const v = normalizeIdent(value);
      if (!PLAIN_VALUE_RE.test(v)) continue;
      const dot = v.indexOf('.');
      if (dot >= 0) {
        const srcRecv = v.slice(0, dot);
        const srcField = v.slice(dot + 1);
        for (const into of intoChannels) {
          const fromChannels = recvFieldChannels(file, srcRecv, srcField, line, fn, raw, ctx);
          for (const from of fromChannels) {
            recordCopy(into, from, v);
            for (const w of paramFieldWiring(fn, srcRecv, srcField)) recordFn(from, w.target, w.site);
          }
        }
        continue;
      }
      for (const into of intoChannels) {
        for (const r of fnRefsOf(fn.id).filter((e) => e.line === line && normalizeIdent(String(e.metadata?.refName ?? '')) === v)) {
          const t = queries.getNodeById(r.target);
          if (t && (t.kind === 'function' || t.kind === 'method')) recordFn(into, t, `${file}:${line}`);
        }
        for (const w of paramWiring(fn, v)) recordFn(into, w.target, w.site);
      }
    }
  }

  if (dispatches.length === 0) return [];

  const valuesMemo = new Map<string, FieldValue[]>();
  const valuesOf = (channel: string): FieldValue[] => {
    let out = valuesMemo.get(channel);
    if (out) return out;
    const byTarget = new Map<string, FieldValue>();
    const add = (v: FieldValue): void => {
      const had = byTarget.get(v.target.id);
      if (!had || siteLine(v.site) > siteLine(had.site)) byTarget.set(v.target.id, v);
    };
    const directVals = direct.get(channel) ?? [];
    if (directVals.length > 0) {
      const chunkScoped = channel.startsWith('chunk\0');
      if (chunkScoped) {
        for (const v of directVals) add(v);
      } else {
        const maxLine = Math.max(...directVals.map((v) => siteLine(v.site)));
        for (const v of directVals) {
          if (siteLine(v.site) === maxLine) add(v);
        }
      }
    }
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
      const key = `${d.fn.id}>${v.target.id}>${d.channel}`;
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