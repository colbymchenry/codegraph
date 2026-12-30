import type { Node as Ast } from 'web-tree-sitter';
import { declaration, isActive } from './template';
import type { Analysis, Binding, Unit, Site, Relation } from './types';

type Range = { key: string; start: number; end: number };
interface Scope {
  locals: Map<string, string>;
  props: Set<string>;
  propAliases: Map<string, string>;
  ranges: Range[];
  optionRoots: Set<number>;
  setupRoots: Set<number>;
  api(name: string): string | undefined;
  shadowed(node: Ast, name: string, start: number): boolean;
}

const field = (n: Ast | undefined | null, key: string) => n?.childForFieldName(key) ?? undefined;
const items = (n?: Ast | null) => n?.namedChildren.filter(c => c.type !== 'comment') ?? [];
const fn = (node?: Ast) => !!node && ['method_definition', 'arrow_function', 'function_expression', 'function_declaration'].includes(node.type);
const literal = (n?: Ast) => n?.type === 'string' && !n.text.includes('\\') ? n.text.slice(1, -1) : undefined;
function keyOf(n: Ast) {
  const key = field(n, 'key') ?? field(n, 'name') ?? n;
  return literal(key) ?? (/^[\w$]+$/.test(key.text) ? key.text : undefined);
}
function callback(o: Ast | undefined, name: string) {
  const item = items(o).find(n => keyOf(n) === name && !/^(get|set)\s/.test(n.text));
  return field(item, 'value') ?? item;
}

function written(node: Ast): boolean {
  while (node.parent && ['parenthesized_expression', 'pair_pattern', 'object_pattern', 'array_pattern'].includes(node.parent.type)) {
    node = node.parent;
  }
  const parent = node.parent;
  return !!parent && (parent.type === 'update_expression' ||
    (parent.type === 'unary_expression' && parent.firstChild?.text === 'delete') ||
    (['assignment_expression', 'augmented_assignment_expression'].includes(parent.type) && !!field(parent, 'left')?.equals(node)));
}

function runtimeRead(node: Ast, start: number) {
  for (let p = node.parent; p && p.startIndex >= start; p = p.parent) {
    if (['type_query', 'type_annotation', 'class_body'].includes(p.type)) return false;
    if (p.startIndex === start && p.type === 'arrow_function' && field(node, 'object')?.type === 'this' &&
      p.parent?.type === 'pair') return false;
  }
  return true;
}

function suspended(statement: Ast) {
  return statement.descendantsOfType('await_expression').some(awaited => {
    for (let p = awaited.parent; p && p.startIndex >= statement.startIndex; p = p.parent) if (fn(p)) return false;
    return true;
  });
}

function watchOptions(config?: Ast) {
  const result: Record<string, boolean | string | number> = {};
  if (config?.type === 'object') for (const item of items(config)) {
    const key = keyOf(item);
    const val = field(item, 'value');
    if (!key || !val || !['deep', 'immediate', 'flush', 'sync', 'once'].includes(key)) continue;
    if (val.type === 'true' || val.type === 'false') result[key] = val.type === 'true';
    if (val.type === 'string' && literal(val)) result[key] = literal(val)!;
    if (val.type === 'number') result[key] = Number(val.text);
  }
  return result;
}

// The AST is borrowed for this pass only. All evidence stored in the graph
// consists of original positions and keys, never parser nodes.
export function connectReactivity(ctx: Analysis, unit: Unit, root: Ast, calls: Ast[], scope: Scope) {
  if (!unit.setup && !scope.optionRoots.size && !unit.script.includes('computed')) return;
  const at = (n: Ast): Site => ({ path: unit.scriptPath ?? unit.path,
    line: n.startPosition.row + 1, column: n.startPosition.column });
  const named = (name: string, kind: Binding['kind'], node: Ast) => ctx.bind(unit, name, kind, at(node), node.endPosition.row + 1);
  const mark = (key: string, body: Ast) => scope.ranges.push({ key, start: body.startIndex, end: body.endIndex });
  const link = (src: string, dst: string, kind: Relation['kind'], node: Ast, attrs?: Partial<Relation>) => {
    const edge = ctx.link(src, dst, kind, at(node));
    if (attrs) Object.assign(edge, attrs);
  };
  const owner = (node: Ast) => scope.ranges.filter(r => r.start <= node.startIndex && r.end >= node.endIndex)
    .reduce<Range | undefined>((best, r) => !best || best.start < r.start ? r : best, undefined);
  const properties = new Map<string, Map<string, Ast>>();
  const setters = new Set<number>();
  const accessor = (src: Range): Partial<Relation> | undefined => ctx.bindings.get(src.key)?.kind === 'computed'
    ? { accessor: setters.has(src.start) ? 'set' : 'get' } : undefined;
  const scopes = new Map<number, string>();
  const running = new Map<number, string>();
  let implicit: string | undefined;
  function currentScope(call: Ast): string | undefined {
    for (let p = call.parent; p; p = p.parent) {
      if (p.type === 'statement_block' && items(p).some(st => st.endIndex < call.startIndex &&
        suspended(st))) return;
      if (fn(p)) {
        if (running.has(p.startIndex)) return running.get(p.startIndex);
        if (!scope.setupRoots.has(p.startIndex)) return;
        break;
      }
      if (p.type === 'program' && !unit.setup) return;
    }
    return implicit ??= named('@setup', 'effect_scope', root);
  }

  function reactiveField(name: string, prop: string) {
    const decl = properties.get(name)?.get(prop);
    if (!decl) return;
    const local = name + '.' + prop;
    if (!scope.locals.has(local)) scope.locals.set(local, named(local, 'field', decl));
    return scope.locals.get(local);
  }

  function access(n: Ast) {
    const obj = field(n, 'object')?.text;
    const key = field(n, 'property')?.text ?? literal(field(n, 'index'));
    if (!obj || !key) return;
    if (obj === 'this' || obj === 'this.data' || scope.props.has(obj)) return unit.members.get(key);
    if (key === 'value') return scope.locals.get(obj);
    return reactiveField(obj, key);
  }

  function computed(key: string, object?: Ast) {
    if (object?.type !== 'object') return;
    for (const name of ['get', 'set']) {
      const body = callback(object, name);
      if (!body || !fn(body)) continue;
      mark(key, body);
      if (name === 'set') setters.add(body.startIndex);
    }
  }

  function watcher(api: string, registration: string, node: Ast, source?: Ast, handler?: Ast, options?: Ast, path?: string) {
    const effect = api.endsWith('Effect');
    const key = named('@watch:' + node.startIndex, 'watcher', node);
    if (handler?.type === 'object') {
      options = handler;
      handler = callback(options, 'handler');
    }
    ctx.bindings.get(key)!.watcher = { registration, source: effect ? 'effect' : 'explicit', api, options: watchOptions(options) };
    if (handler && fn(handler)) mark(key, handler);
    else if (handler) {
      const name = literal(handler) ?? handler.text;
      const target = registration === 'composition' ? scope.locals.get(name) : unit.members.get(name.replace(/^this\./, ''));
      if (target) link(key, target, 'calls', handler, { deferred: true });
    }
    const seen = new Set<string>();
    const add = (target: string | undefined | null, n: Ast) => {
      if (!target || seen.has(target)) return;
      seen.add(target);
      link(target, key, 'may_trigger', n);
    };
    if (path) add(unit.members.get(path.split('.')[0]!), node);
    if (source) {
      const cutoff = effect ? source.descendantsOfType('await_expression')[0]?.endIndex ?? Infinity : Infinity;
      for (const arg of source.type === 'array' ? items(source) : [source]) {
        if (arg.type === 'identifier' && !scope.shadowed(arg, arg.text, 0)) add(scope.locals.get(arg.text), arg);
        for (const member of arg.descendantsOfType('member_expression')) {
          if (member.endIndex > cutoff || written(member)) continue;
          const obj = field(member, 'object')?.text;
          if (!obj || scope.shadowed(member, obj, obj === 'this' ? arg.startIndex : 0)) continue;
          let nested = false;
          for (let p = member.parent; p && p.startIndex > arg.startIndex; p = p.parent) if (fn(p)) nested = true;
          if (!nested) add(access(member), member);
        }
      }
    }
    if (!seen.size) ctx.issue('unresolved_watch_source', at(node));
    return key;
  }

  for (const obj of scope.optionRoots.size ? root.descendantsOfType('object') : []) {
    if (!scope.optionRoots.has(obj.startIndex)) continue;
    for (const item of items(callback(obj, 'computed'))) {
      const key = unit.members.get(keyOf(item) ?? '');
      if (key) computed(key, field(item, 'value'));
    }
    for (const item of items(callback(obj, 'watch'))) {
      const path = keyOf(item);
      if (!path || /^(get|set)\s/.test(item.text)) continue;
      watcher('watch', 'options', item, undefined, field(item, 'value') ?? item, undefined, path);
    }
  }

  function instance(call: Ast, api: string, args: Ast[]) {
    const src = owner(call);
    if (!src || scope.shadowed(call, 'this', src.start) || unit.members.has(api)) return;
    const [first, second] = args;
    if (api === '$watch') {
      const key = watcher(api, 'instance', call, first, second, args[2], literal(first));
      link(src.key, key, 'registers', call, { api });
      return;
    }
    const update = (fieldPath?: string) => {
      const target = fieldPath && unit.members.get(fieldPath.split(/[.\[]/)[0]!);
      if (target) link(src.key, target, api === '$delete' ? 'deletes' : 'writes', call, { api, fieldPath });
      else ctx.issue('unresolved_update_target', at(call));
    };
    if (api === '$set' || api === '$delete') {
      const base = /^this(?:\.([\w$.]+))?$/.exec(first?.text ?? '');
      const prop = literal(second);
      update(base && prop ? (base[1] ? base[1] + '.' : '') + prop : undefined);
      return;
    }
    if (first?.type === 'object') for (const item of items(first)) update(keyOf(item));
    const cb = api === '$nextTick' ? first : second;
    if (!cb) return;
    const key = named('@callback:' + call.startIndex, 'callback', cb);
    link(src.key, key, 'schedules', call, { api });
    if (cb.type === 'arrow_function') mark(key, cb);
    else if (cb.type === 'member_expression' && field(cb, 'object')?.text === 'this') {
      const method = unit.members.get(field(cb, 'property')!.text);
      if (method) link(key, method, 'calls', cb, { deferred: true });
    }
  }

  for (const call of calls) {
    const callee = field(call, 'function');
    if (!callee || !['member_expression', 'identifier'].includes(callee.type)) continue;
    const receiver = field(callee, 'object')?.text;
    const member = field(callee, 'property')?.text;
    const api = scope.api(callee.text);
    const scopeAction = receiver && member && ['run', 'pause', 'resume', 'stop'].includes(member)
      ? scopes.get(declaration(call, receiver)?.startIndex ?? -1) : undefined;
    if (!api && receiver !== 'this' && !scopeAction) continue;
    if (!isActive(ctx, call)) continue;
    const args = items(field(call, 'arguments'));
    const [first, second] = args;
    const decl = call.parent?.type === 'variable_declarator' ? field(call.parent, 'name') : undefined;
    const name = decl?.type === 'identifier' ? decl.text : undefined;
    if (receiver === 'this' && member && /^\$(set|delete|watch|forceUpdate|nextTick)$|^setData$/.test(member)) {
      instance(call, member, args);
    } else if (member && scopeAction && receiver && !scope.shadowed(call, receiver,
      (declaration(call, receiver)?.startIndex ?? 0) + 1)) {
      const target = scopeAction;
      if (member === 'run' && first && fn(first)) running.set(first.startIndex, target);
      link(named('@' + member + ':' + call.startIndex, 'scope_action', call), target, 'scope_action', call, { api: member });
    } else if (api && !declaration(call, receiver ?? callee.text) && !scope.shadowed(call, receiver ?? callee.text, 0)) {
      if ((api === 'reactive' || api === 'shallowReactive') && name && first?.type === 'object') {
        const fields = new Map<string, Ast>();
        for (const item of items(first)) if (keyOf(item)) fields.set(keyOf(item)!, item);
        properties.set(name, fields);
      } else if (api === 'toRefs' || api === 'toRef') {
        const alias = (local?: Ast, prop?: string) => {
          if (!first || !local || !prop) return;
          const target = reactiveField(first.text, prop);
          if (!target) return;
          const key = scope.locals.get(local.text) ?? named(local.text, 'ref', local);
          scope.locals.set(local.text, key);
          link(key, target, 'reads', local);
        };
        if (api === 'toRef') alias(decl, literal(second));
        else for (const item of items(decl)) alias(field(item, 'value') ?? item, keyOf(item));
      } else if (api === 'unref' && first) {
        const target = scope.locals.get(first.text);
        const src = owner(call);
        if (src && target && !scope.shadowed(call, first.text, src.start)) link(src.key, target, 'reads', first, accessor(src));
      } else if (api === 'computed' && name && decl) {
        const key = scope.locals.get(name) ?? named(name, 'computed', decl);
        computed(key, first);
        const parent = currentScope(call);
        if (parent) link(parent, key, 'contains_effect', call);
      } else if (api === 'watch' || /^watch(Post|Sync)?Effect$/.test(api)) {
        const key = watcher(api, 'composition', call, first, api === 'watch' ? second : first, api === 'watch' ? args[2] : second);
        const parent = currentScope(call);
        if (parent) link(parent, key, 'contains_effect', call);
      } else if (api === 'effectScope' && name && decl) {
        const key = named(name, 'effect_scope', decl);
        scopes.set(call.parent!.startIndex, key);
        if (first && !['true', 'false'].includes(first.type)) ctx.issue('unknown_scope_parent', at(call));
        else if (first?.type !== 'true') {
          const parent = currentScope(call);
          if (parent) link(parent, key, 'contains_effect', call);
        }
      } else if (api === 'getCurrentScope' || api === 'onScopeDispose') {
        const parent = currentScope(call);
        if (!parent) { ctx.issue('unknown_disposal_scope', at(call)); continue; }
        const key = named('@' + api + ':' + call.startIndex, api === 'getCurrentScope' ? 'scope_action' : 'cleanup', call);
        if (api === 'getCurrentScope') link(key, parent, 'scope_action', call, { api });
        else {
          link(parent, key, 'disposes', call);
          if (first && fn(first)) mark(key, first);
          else if (first && scope.locals.has(first.text)) link(key, scope.locals.get(first.text)!, 'calls', first);
        }
      }
    }
  }

  if (scope.propAliases.size) for (const node of root.descendantsOfType('identifier')) {
    const prop = scope.propAliases.get(node.text);
    if (!prop) continue;
    const target = unit.members.get(prop);
    const src = owner(node);
    if (!target || !src || !runtimeRead(node, src.start) || scope.shadowed(node, node.text, src.start) || written(node) || !isActive(ctx, node)) continue;
    link(src.key, target, 'reads', node, accessor(src));
  }
  for (const node of root.descendantsOfType(['member_expression', 'subscript_expression'])) {
    const object = field(node, 'object')?.text;
    if (!object || (object !== 'this' && object !== 'this.data' && !properties.has(object) && !scope.props.has(object) && field(node, 'property')?.text !== 'value')) continue;
    if (field(node.parent, 'function')?.equals(node) ||
      (node.text === 'this.data' && field(node.parent, 'object')?.equals(node))) continue;
    const src = owner(node);
    if (!src || !runtimeRead(node, src.start) || scope.shadowed(node, object, ctx.bindings.get(src.key)?.kind === 'watcher' && object !== 'this' ? 0 : src.start)) continue;
    const target = access(node);
    if (!target || target === src.key || !isActive(ctx, node)) continue;
    const write = written(node);
    if (!write && setters.has(src.start)) continue;
    link(src.key, target, write ? 'writes' : 'reads', node, accessor(src));
    if (write && ['update_expression', 'augmented_assignment_expression'].includes(node.parent?.type ?? '')) {
      link(src.key, target, 'reads', node, accessor(src));
    }
  }
}
