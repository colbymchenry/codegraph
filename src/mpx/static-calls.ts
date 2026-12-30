import type { Node } from 'web-tree-sitter';
import type { Analysis, Site, Unit } from './types';
import { scriptTarget } from './script';
import { evaluate } from './template';

export interface RequestEvidence {
  requestSite?: Site;
  requestInstance?: string;
  response?: Site;
  responsePath?: string[];
  originalUrl?: string;
  originalMethod?: string;
  proxyUnknown?: boolean;
  proxySteps?: Site[];
  tokenSite?: Site;
  mockEnv?: string;
  mockSite?: Site;
  phase?: string;
  route?: string;
  navigationSite?: Site;
  queryKeys?: string[];
  dynamicQueryKeys?: string[];
  queryIncomplete?: boolean;
  queryReads?: Record<string, Site>;
}

// Only project the fields that decide the request or navigation. No headers, payload,
// token values or callback bodies are copied into the graph.
const fields = ['url', 'method', 'cancelToken'] as const;
type Field = typeof fields[number];
export type Options = Partial<Record<Field, string | undefined>>;
export type Value = string | Options | null | undefined;
export type Expression = (args: Value[]) => Value;
export interface Call {
  unit: Unit;
  site: Site;
  owner: string;
  args: Expression[];
  response?: Site;
  forwarded?: boolean;
  responseWrites?: { key: string; site: Site; path: string[] }[];
}
export const functions = ['function_declaration', 'function_expression', 'method_definition', 'arrow_function'];
export const field = (node: Node, key: string) => node.childForFieldName(key);
export const children = (node: Node | null) => node?.namedChildren.filter(n => n.type !== 'comment') ?? [];
export const argsOf = (call: Node) => children(field(call, 'arguments'));
export const prop = (node: Node) => field(node, 'property')?.text;
export const marker = (site: Site) => site.path + ':' + site.line + ':' + site.column;

export function unwrap(n: Node): Node {
  while (['parenthesized_expression', 'as_expression', 'non_null_expression', 'satisfies_expression'].includes(n.type) && n.firstNamedChild) {
    n = n.firstNamedChild;
  }
  return n;
}

export function string(n: Node | null): string | undefined {
  if (!n || !['string', 'template_string'].includes(n.type) || /\\|\$\{/.test(n.text)) return;
  return n.text.slice(1, -1);
}

export function member(object: Node | null, key: string): Node | null {
  if (object?.type !== 'object') return null;
  const entries = children(object).filter(e => {
    const k = field(e, 'key') ?? field(e, 'name');
    return (k && (string(k) ?? k.text) === key) || e.text === key;
  });
  return entries.length === 1 ? field(entries[0]!, 'value') ?? entries[0]! : null;
}

export function merge(left: Options, right: Value): Options {
  if (right === null) return left; // absent optional argument
  if (typeof right === 'object') return { ...left, ...right };
  return { url: undefined, method: undefined, cancelToken: undefined };
}

// Resolve const declarations and parameters in their lexical scopes. A
// destructuring pattern, mutable local or shadowing declaration stops lookup.
function scope(root: Node) {
  const names = new Map<number, Map<string, Node>>();
  const writes = new Map<string, number>();
  const declare = (scope: Node, pattern: Node | null, node: Node) => {
    if (!pattern) return;
    const map = names.get(scope.id) ?? new Map<string, Node>();
    for (const n of [pattern, ...pattern.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])]) {
      if (['identifier', 'shorthand_property_identifier_pattern'].includes(n.type)) map.set(n.text, node);
    }
    names.set(scope.id, map);
  };
  for (const d of root.descendantsOfType([...functions, 'variable_declarator', 'for_in_statement', 'catch_clause'])) {
    if (d.type === 'variable_declarator' || d.type === 'function_declaration') {
      let block = d.parent;
      while (block && !['statement_block', 'program', 'for_statement', 'switch_body'].includes(block.type)) block = block.parent;
      if (block) declare(block, field(d, 'name'), d);
    }
    if (d.type === 'for_in_statement') declare(d, field(d, 'left'), d);
    if (field(d, 'parameter')) declare(d, field(d, 'parameter'), d);
    for (const param of children(field(d, 'parameters'))) declare(d, field(param, 'pattern') ?? param, param);
  }
  // A callee can be checked for mutation, aliasing and import identity.
  // Keep resolutions local to this tree, including unresolved globals.
  const lookups = new Map<number, Node | undefined>();
  function lookup(n: Node): Node | undefined {
    if (lookups.has(n.id)) return lookups.get(n.id);
    const name = n.text;
    let found: Node | undefined;
    for (let p = n.parent; p; p = p.parent) {
      found = names.get(p.id)?.get(name);
      if (found) break;
    }
    lookups.set(n.id, found);
    return found;
  }
  function identity(n: Node, depth = 0): string {
    n = unwrap(n);
    if (depth > 10) return '?';
    if (n.type === 'member_expression') return identity(field(n, 'object')!, depth + 1) + '.' + prop(n);
    const d = lookup(n);
    const v = d && field(d, 'value');
    if (d?.type === 'variable_declarator' && v && ['identifier', 'member_expression'].includes(v.type)) return identity(v, depth + 1);
    return d ? String(d.id) : n.text;
  }
  for (const n of root.descendantsOfType(['assignment_expression', 'augmented_assignment_expression', 'update_expression', 'call_expression'])) {
    const changed = n.type === 'call_expression'
      ? (/^Object\.(?:assign|defineProperty|defineProperties)$/.test(field(n, 'function')?.text ?? '') ? argsOf(n)[0] : null)
      : field(n, 'left') ?? field(n, 'argument');
    if (changed) {
      const key = identity(changed.type === 'subscript_expression' ? field(changed, 'object')! : changed);
      writes.set(key, Math.min(writes.get(key) ?? Infinity, n.startIndex));
    }
  }
  function changed(n: Node, whole = false, before = Infinity) {
    if (!writes.size) return false;
    const key = identity(n);
    for (const [name, offset] of writes) {
      if (offset >= before) continue;
      if (name === key || key.startsWith(name + '.') || (whole && name.startsWith(key + '.'))) return true;
    }
    return false;
  }
  return { lookup, changed, identity };
}

// The returned expressions retain only literal values and parameter indices.
// Trees may be discarded before the caller graph has been collected.
export function staticCalls(ctx: Analysis, unit: Unit, root: Node, resolves?: Map<string, string>) {
  const { lookup, changed, identity } = scope(root);
  const path = unit.scriptPath ?? unit.path;
  const at = (n: Node): Site => ({ path, line: n.startPosition.row + 1, column: n.startPosition.column });
  const imported = (n: Node | null, pkg: string, name: string) => {
    if (!n || n.type !== 'identifier' || lookup(n)) return false;
    const item = unit.imports.get(n.text);
    return item?.path === pkg && item.name === name;
  };
  const token = (n: Node) => unit.path + '?' + unit.mount + '#' + identity(n);
  const calls = root.descendantsOfType('call_expression');
  const escaped = new Map<string, number>();
  for (const call of calls) {
    // Passing an options object to any other operation can replace its URL.
    const fn = field(call, 'function');
    if (!fn || ['fetch', 'request', 'navigateTo', 'redirectTo', 'switchTab', 'reLaunch'].includes(prop(fn) ?? '')) continue;
    for (const arg of argsOf(call)) {
      const n = unwrap(arg);
      if (n.type === 'identifier') {
        const key = identity(n);
        escaped.set(key, Math.min(escaped.get(key) ?? Infinity, call.endIndex));
      }
    }
  }

  function expression(node: Node | undefined, fn: Node | undefined, depth = 0): Expression {
    if (!node || depth > 12 || node.hasError) return () => undefined;
    const n = unwrap(node);
    const next = (v?: Node | null) => expression(v ?? undefined, fn, depth + 1);
    if (n.type === 'string') {
      const value = string(n);
      return () => value;
    }
    if (n.type === 'template_string' || (n.type === 'binary_expression' && field(n, 'operator')?.text === '+')) {
      const parts = children(n).map((part): Expression => {
        if (part.type === 'string_fragment') {
          const value = part.text;
          return () => value;
        }
        return next(part.type === 'template_substitution' ? part.firstNamedChild : part);
      });
      return args => {
        const values = parts.map(part => part(args));
        if (values.every(v => typeof v === 'string')) return values.join('');
        if (resolves && values.every(v => v == null || typeof v === 'string')) {
          return values.map(v => v ?? '\0').join('');
        }
        return;
      };
    }
    if (n.type === 'identifier' || n.type === 'shorthand_property_identifier') {
      const d = lookup(n);
      if (changed(n, true)) return () => undefined;
      if (!d) {
        const resolved = resolves?.get(n.text);
        return () => resolved;
      }
      if (d.type === 'variable_declarator' && d.parent?.firstChild?.text === 'const' && field(d, 'name')?.type === 'identifier') {
        const value = field(d, 'value');
        if (value?.type === 'object' && (escaped.get(identity(n)) ?? Infinity) <= n.startIndex) return () => undefined;
        return next(value);
      }
      const index = fn ? children(field(fn, 'parameters')).filter(p => !/^this\s*:/.test(p.text)).findIndex(p => p.id === d.id) : -1;
      if (index < 0 || (escaped.get(identity(n)) ?? Infinity) <= n.startIndex) return () => undefined;
      return args => !args.length ? undefined : index >= args.length ? null : args[index];
    }
    if (n.type === 'ternary_expression') {
      const test = field(n, 'condition');
      const selected = evaluate(test, ctx.profile);
      if (selected !== undefined && typeof selected !== 'symbol')
        return next(field(n, selected ? 'consequence' : 'alternative'));
      const a = next(field(n, 'consequence'));
      const b = next(field(n, 'alternative'));
      return args => {
        const x = a(args), y = b(args);
        if (x === y) return x;
        if (!x || !y || typeof x !== 'object' || typeof y !== 'object') return;
        const out: Options = {};
        for (const key of fields) if (key in x || key in y) out[key] = x[key] === y[key] ? x[key] : undefined;
        return out;
      };
    }
    if (n.type !== 'object') return () => undefined;
    const parts: Expression[] = [];
    for (const item of children(n)) {
      if (item.type === 'spread_element') { parts.push(next(item.firstNamedChild)); continue; }
      const keyNode = field(item, 'key') ?? field(item, 'name') ?? item;
      if (keyNode.type === 'computed_property_name') { parts.push(() => undefined); continue; }
      const key = (string(keyNode) ?? keyNode.text) as Field;
      if (!fields.includes(key)) continue;
      const value = field(item, 'value') ?? item;
      if (key === 'cancelToken' && prop(value) === 'token') {
        const ref = token(field(value, 'object')!);
        parts.push(() => ({ cancelToken: ref }));
      } else {
        const evaluate = next(value);
        parts.push(args => {
          const result = evaluate(args);
          return { [key]: typeof result === 'string' ? result : undefined };
        });
      }
    }
    return args => parts.reduce<Options>((result, part) => merge(result, part(args)), {});
  }

  function constant(n: Node): Node | undefined {
    const d = lookup(n);
    if (d?.type !== 'variable_declarator' || d.parent?.firstChild?.text !== 'const' ||
      field(d, 'name')?.type !== 'identifier' || d.startIndex > n.startIndex) return;
    return field(d, 'value') ?? undefined;
  }


  function recordCaller(callee: Node, entry: Call, incoming: Map<string, Call[]>, fn?: Node) {
    const receiver = field(callee, 'object');
    const name = receiver && receiver.type === 'identifier' && !lookup(receiver) ? unit.imports.get(receiver.text) : undefined;
    const binding = callee.type === 'identifier' ? lookup(callee) : undefined;
    if (binding && (!['variable_declarator', 'function_declaration'].includes(binding.type) ||
        binding.parent?.type === 'statement_block' || binding.parent?.parent?.type === 'statement_block')) return;
    const target = callee.type === 'identifier' && !binding ? unit.imports.get(callee.text) : undefined;
    const module = target ?? name;
    const dest = module ? ctx.child(unit, module.path) : unit;
    if (!dest || (receiver && !name)) return;
    const local = name ? prop(callee) : target?.name ?? callee.text;
    if (!local || !/^[\w$]+$/.test(local)) return;
    const called = scriptTarget(dest, local, name?.name === 'default' ? 'default' : module ? 'named' : 'local');
    if (!called || called === entry.owner) return;
    const entries = incoming.get(called) ?? [];
    entry.args = argsOf(callee.parent!).map(arg => expression(arg, fn));
    entries.push(entry);
    incoming.set(called, entries);
  }
  return { calls, lookup, at, constant, expression, imported, token, changed, recordCaller };
}

export function argumentsFor(chain: Call[]): Value[] {
  let parameters: Value[] = [];
  for (let i = chain.length - 1; i >= 0; i--) {
    parameters = chain[i]!.args.map(expr => expr(parameters));
  }
  return parameters;
}

export function condition(ctx: Analysis, call: Node): boolean | undefined {
  let result: boolean | undefined = true;
  for (let n = call.parent; n; n = n.parent) {
    let test: Node | null;
    let inverse = false;
    if (n.type === 'if_statement' || n.type === 'ternary_expression') {
      test = field(n, 'condition');
      inverse = (field(n, 'alternative')?.startIndex ?? Infinity) <= call.startIndex;
    } else if (n.type === 'binary_expression' && ['&&', '||'].includes(field(n, 'operator')?.text ?? '') &&
      (field(n, 'right')?.startIndex ?? Infinity) <= call.startIndex) {
      test = field(n, 'left');
      inverse = field(n, 'operator')?.text === '||';
    } else continue;
    const value = evaluate(test, ctx.profile);
    const ok = value === undefined || typeof value === 'symbol' ? undefined : !!value;
    if (ok === undefined) result = undefined;
    else if (ok === inverse) return false;
  }
  return result;
}
