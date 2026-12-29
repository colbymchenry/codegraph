import type { Node as Ast } from 'web-tree-sitter';
import type { Analysis, Site, Unit } from './types';
import { declaration, evaluate, field, isActive, literal } from './template';

interface Options {
  owner?: string;
  dependencies: string[];
  injected?: { unit: Unit; mixins: number[] };
  optionRoots: Set<number>;
  setupRoots: Set<number>;
  ranges: Array<{ key: string }>;
}
interface Service {
  name?: string;
  local: string;
  site: Site;
  uncertain: boolean;
  fallback?: boolean;
  key?: string;
}
interface Member {
  name: string;
  kind: string;
  site: Site;
  end: number;
  calls: Array<{ name: string; site: Site }>;
}
interface Layer {
  site: Site;
  name?: string;
  origin?: Site;
  stage: number;
  types: string[];
  members: Member[];
}
interface Host {
  app: Unit;
  hooks: Map<string, Site>;
  layers: Layer[];
  scope: Set<string>;
}
interface Facts {
  provides: Map<string, Service[]>;
  injects: Map<Unit, Service[]>;
  hosts: Host[];
  forced: Set<string>;
  debug: boolean | null;
}
const facts = new WeakMap<Analysis, Facts>();
const children = (node: Ast | null) => node?.namedChildren.filter((n): n is Ast => !!n && n.type !== 'comment') ?? [];
const site = (unit: Unit, node: Ast): Site => ({
  path: unit.scriptPath ?? unit.path, line: node.startPosition.row + 1, column: node.startPosition.column,
});
const key = (node: Ast) => {
  const n = field(node, 'key') ?? field(node, 'name') ?? node;
  return literal(n) ?? (/^[\w$]+$/.test(n.text) ? n.text : undefined);
};
const value = (node: Ast) => field(node, 'value') ?? node;
const prop = (node: Ast | null, name: string) => children(node).find(n => key(n) === name);
const component = (unit: Unit) => unit.members.get('$component')!;
const callable = (node: Ast | null): boolean => {
  if (!node) return false;
  if (node.type === 'identifier') {
    const decl = declaration(node, node.text);
    if (!decl) return false;
    node = value(decl);
  }
  return /^(function_declaration|function_expression|arrow_function|method_definition)$/.test(node.type)
    && !/^(get|set)\s/.test(node.text);
};

function api(unit: Unit, node: Ast | null) {
  if (!node) return;
  const ref = field(node, 'object') ?? node;
  const origin = unit.imports.get(ref.text);
  if (!origin || origin.path !== '@mpxjs/core' || declaration(ref, ref.text)) return;
  if (node.type === 'identifier') return origin.name;
  if (['*', 'default'].includes(origin.name)) return field(node, 'property')?.text;
  return;
}

// A module import is executed unconditionally. A call inside an uninvoked
// function or under an unresolved guard cannot install a definite extension.
function context(ctx: Analysis, node: Ast, setup?: Set<number>): 'active' | 'uncertain' | undefined {
  let uncertain = false;
  for (let n = node; n.parent; n = n.parent) {
    const p = n.parent;
    if (setup?.has(p.startIndex)) break;
    if (setup && p.type === 'program') return;
    if (/^(function_expression|function_declaration|method_definition|arrow_function)$/.test(p.type)) return;
    if (p.type === 'statement_block') {
      for (const prev of children(p)) {
        if (prev.startIndex >= n.startIndex) break;
        if (['return_statement', 'throw_statement'].includes(prev.type)) return;
        if (prev.type === 'if_statement' && prev.descendantsOfType(['return_statement', 'throw_statement']).length) uncertain = true;
      }
    }
    if (/^(catch_clause|try_statement|for_statement|while_statement|switch_case)$/.test(p.type)) uncertain = true;
    const guard = field(p, 'condition') ?? (p.type === 'binary_expression' && field(p, 'right')?.equals(n) ? field(p, 'left') : null);
    if (guard && !guard.equals(n)) {
      const result = evaluate(guard, ctx.profile);
      if (result === undefined || typeof result === 'symbol') uncertain = true;
    }
  }
  if (!isActive(ctx, node) && !uncertain) return;
  return uncertain ? 'uncertain' : 'active';
}

function config(ctx: Analysis, data: Facts) {
  for (const unit of ctx.units.values()) {
    if (!/(^|\/)webpack\.config\.[cm]?[jt]s$/.test(unit.path)) continue;
    ctx.parse(unit, root => {
      for (const assign of root.descendantsOfType('assignment_expression')) {
        if (field(assign, 'left')?.text !== 'module.exports' || context(ctx, assign) !== 'active') continue;
        const obj = field(assign, 'right');
        const mode = literal(field(prop(obj, 'mode') ?? null, 'value'));
        data.debug = mode === 'production' ? false : mode === 'development' ? true : null;
        for (const plugin of field(prop(obj, 'plugins') ?? null, 'value')?.descendantsOfType('new_expression') ?? []) {
          const ctor = field(plugin, 'constructor');
          if (!ctor) continue;
          const decl = declaration(ctor, ctor.text);
          if (!/^require\(['"]@mpxjs\/webpack-plugin['"]\)$/.test(field(decl ?? null, 'value')?.text ?? '')
            && unit.imports.get(ctor.text)?.path !== '@mpxjs/webpack-plugin') continue;
          const opts = field(plugin, 'arguments')?.firstNamedChild ?? null;
          const rule = field(prop(opts, 'forceProxyEventRules') ?? null, 'value');
          if (prop(rule, 'exclude')) continue;
          for (const file of children(field(prop(rule, 'include') ?? null, 'value'))) {
            const path = literal(file);
            if (path) data.forced.add(path.replace(/^\.\//, ''));
          }
        }
      }
    });
  }
}

export function connectGlobalHooks(ctx: Analysis) {
  const data = facts.get(ctx);
  if (!data) return;
  connectInjection(ctx, data);
  for (const host of data.hosts) {
    const proxy = host.hooks.get('proxyEventHandler');
    const setData = host.hooks.get('setDataHandler');
    if (!proxy && !setData) continue;
    const writes = ctx.edges.filter(e => e.api === 'setData' && e.kind === 'writes');
    for (const b of ctx.bindings.values()) {
      if (!proxy || b.kind !== 'event' || !host.scope.has(b.key.split('#')[0]!)) continue;
      const reason = b.proxy ? 'modifier' : b.inline ? 'inline' : data.forced.has(b.path) ? 'rule' : undefined;
      if (reason) {
        ctx.link(b.key, host.app.path + '#proxyEventHandler', 'via_proxy', { path: b.path, line: b.line, column: b.column });
        ctx.edges.at(-1)!.reason = reason;
      }
    }
    if (setData) for (const e of writes) {
      if (host.scope.has(e.src.split('#')[0]!)) ctx.link(e.src, host.app.path + '#setDataHandler', 'set_data_hook',
        { path: e.path, line: e.line, column: e.column });
    }
  }
}

// Follow immutable declarations while the owning tree is live. A dynamic
// expression has no value here, even when another file exports its spelling.
function resolveValue<T>(ctx: Analysis, unit: Unit, expr: Ast, read: (u: Unit, n: Ast, name?: string) => T | undefined, depth = 0, name?: string): T | undefined {
  if (depth > 12) return;
  if (expr.type !== 'identifier') return read(unit, expr, name);
  const decl = declaration(expr, expr.text);
  if (decl) {
    const init = field(decl, 'value');
    if (init && decl.parent?.firstChild?.text === 'const') return resolveValue(ctx, unit, init, read, depth + 1, name ?? expr.text);
    return;
  }
  const ref = unit.imports.get(expr.text);
  if (!ref) return;
  // An explicit re-export has priority over star exports. Ambiguous stars
  // cannot be resolved by picking whichever module was parsed first.
  const pending = [ref];
  const seen = new Set<string>();
  const origins: T[] = [];
  for (const item of pending) {
    const id = item.path + '#' + item.name;
    if (seen.has(id)) continue;
    seen.add(id);
    const target = ctx.units.get(item.path);
    if (!target) continue;
    ctx.parse(target, root => {
      const stars: string[] = [];
      for (const exp of children(root).filter(n => n.type === 'export_statement')) {
        const source = literal(field(exp, 'source'));
        if (source) {
          const path = ctx.resolve(item.path, source, 'script');
          if (!path) continue;
          if (exp.children.some(c => c.type === '*') && item.name !== 'default') stars.push(path);
          const specs = children(children(exp).find(n => n.type === 'export_clause') ?? null);
          for (const spec of specs) {
            const from = field(spec, 'name')?.text;
            if (from && (field(spec, 'alias')?.text ?? from) === item.name) {
              pending.push({ path, name: from });
              return;
            }
          }
          continue;
        }
        const decl = field(exp, 'declaration');
        const init = item.name === 'default' ? field(exp, 'value') :
          decl?.firstChild?.text === 'const' && field(children(decl).find(n => field(n, 'name')?.text === item.name) ?? null, 'value');
        if (init) {
          const result = resolveValue(ctx, target, init, read, depth + 1, item.name);
          if (result !== undefined) origins.push(result);
          return;
        }
      }
      for (const path of stars) pending.push({ path, name: item.name });
    });
  }
  return origins.length === 1 ? origins[0] : undefined;
}

function mixins(ctx: Analysis, unit: Unit, expr: Ast, stage: number, types: string[], depth = 0): Layer[] {
  if (depth > 12) return [];
  if (expr.type === 'array') return children(expr).flatMap(n => mixins(ctx, unit, n, stage, types, depth + 1));
  const layers = resolveValue(ctx, unit, expr, (u, n, name) => {
    if (n.type === 'call_expression' && api(u, field(n, 'function')) === 'getMixin') {
      const arg = field(n, 'arguments')?.firstNamedChild;
      if (!arg) return;
      n = arg;
    }
    if (n.type !== 'object') return;
    const layer: Layer = { site: site(u, n), origin: site(unit, expr), stage, types, name, members: [] };
    const nested: Layer[] = [];
    for (const entry of children(n)) {
      const group = key(entry);
      if (group === 'mixins') {
        nested.push(...mixins(ctx, u, value(entry), stage, types, depth + 1));
        continue;
      }
      const grouped = group && ['methods', 'data', 'properties', 'computed', 'lifetimes'].includes(group);
      for (const item of grouped ? children(value(entry)) : [entry]) {
        const name = key(item);
        const body = value(item);
        const kind = grouped && group !== 'methods' && group !== 'lifetimes' ? group : grouped && group === 'methods' ? 'method' : 'option';
        if (!name || (['method', 'option'].includes(kind) && !callable(body))) continue;
        const member: Member = { name, kind, site: site(u, item), end: body.endPosition.row + 1, calls: [] };
        if (callable(body)) for (const call of body.descendantsOfType('call_expression')) {
          const fn = field(call, 'function');
          const method = field(fn, 'property')?.text;
          if (method && field(fn, 'object')?.type === 'this' && isActive(ctx, call)) member.calls.push({ name: method, site: site(u, call) });
        }
        layer.members.push(member);
      }
    }
    return [...nested, layer];
  });
  if (!layers) ctx.issue('unresolved_mixin', site(unit, expr));
  return layers ?? [];
}

function install(ctx: Analysis, unit: Unit, script: Options, layers: Layer[], hooks: Set<string>) {
  if (!layers.length) return;
  const winners = new Map<string, Member>();
  const methods = new Map<string, Member>();
  const order = new Map<string, number>();
  const owner = component(unit);
  const hook = (name: string, target: string, at: Site) => {
    const index = (order.get(name) ?? 0) + 1;
    order.set(name, index);
    ctx.link(owner, target, 'mixin_hook', at);
    ctx.edges.at(-1)!.priority = index;
  };
  const triggers = new Set(layers.flatMap(layer => layer.members.filter(m => m.kind === 'option' && hooks.has(m.name)).map(m => m.name)));
  // Stage zero comprises both local mixins and the instance, in that order.
  for (const layer of [...layers, null].sort((a, b) => (a?.stage ?? 0) - (b?.stage ?? 0))) {
    if (!layer) {
      for (const [name, target] of unit.members) {
        winners.delete(name);
        const b = target && ctx.bindings.get(target);
        if (b && b.lifecycle && triggers.has(name)) hook(name, b.key, { path: b.path, line: b.line, column: b.column });
      }
      continue;
    }
    const source = ctx.units.get(layer.site.path) ?? unit;
    const target = ctx.bind(source, layer.name ?? '@mixin:' + layer.site.line + '.' + layer.site.column, 'mixin', layer.site);
    ctx.link(owner, target, 'mixes', layer.origin ?? layer.site);
    ctx.edges.at(-1)!.stage = layer.stage;
    for (const m of layer.members) {
      if (m.kind !== 'option' || !hooks.has(m.name)) {
        winners.set(m.name, m);
        continue;
      }
      const name = '@mixin:' + m.name + ':' + (order.get(m.name) ?? 0);
      const id = ctx.bind(unit, name, 'lifecycle', m.site, m.end);
      ctx.bindings.get(id)!.lifecycle = { owner: script.owner!, registration: 'mixin', trigger: m.name };
      hook(m.name, id, m.site);
      methods.set(id, m);
    }
  }
  for (const [name, m] of winners) {
    const kind = m.kind === 'option' ? 'method' : m.kind;
    const prior = unit.members.get(name);
    const id = prior || ctx.bind(unit, name, kind, m.site, m.end);
    if (prior) {
      if (!prior.startsWith(owner.split('#')[0] + '#')) continue;
      script.ranges = script.ranges.filter(r => r.key !== prior);
      Object.assign(ctx.bindings.get(id)!, m.site, { kind, endLine: m.end });
    }
    unit.members.set(name, id);
    methods.set(id, m);
  }
  for (const [id, m] of methods) for (const call of m.calls) {
    const target = unit.members.get(call.name);
    if (target) ctx.link(id, target, 'calls', call.site);
  }
}

function moduleEffects(ctx: Analysis, host: Host, unit: Unit, scripts: WeakMap<Unit, Options>, seen: Set<string>) {
  const file = unit.scriptPath ?? unit.path;
  if (seen.has(file)) return;
  seen.add(file);
  for (const path of scripts.get(unit)?.dependencies ?? []) {
    const child = ctx.units.get(path);
    if (child && !child.path.endsWith('.mpx')) moduleEffects(ctx, host, child, scripts, seen);
  }
  if (!/config|mixin|injectMixins|implement|\.use\b/.test(unit.script)
    || ![...unit.imports.values()].some(ref => ref.path === '@mpxjs/core')) return;
  ctx.parse(unit, root => {
    function configRef(node: Ast | null) {
      return field(node, 'property')?.text === 'config' && ['default', '*'].includes(api(unit, field(node, 'object')) ?? '');
    }
    function register(n: Ast, name: string | undefined, body: Ast | null) {
      if (!name || !['proxyEventHandler', 'setDataHandler', 'errorHandler'].includes(name)) return;
      const state = context(ctx, n);
      if (!state) return;
      if (state === 'active' && callable(body)) host.hooks.set(name, site(unit, n));
      else {
        host.hooks.delete(name);
        if (state !== 'active' || (body && !['null', 'undefined'].includes(body.text))) ctx.issue('unknown_global_hook', site(unit, n));
      }
    }
    for (const n of root.descendantsOfType(['assignment_expression', 'unary_expression', 'call_expression'])) {
      if (n.type !== 'call_expression') {
        const left = field(n, 'left') ?? (n.firstChild?.text === 'delete' ? field(n, 'argument') : null);
        if (configRef(field(left, 'object'))) register(n, field(left, 'property')?.text ?? literal(field(left, 'index')), field(n, 'right'));
        continue;
      }
      const fn = field(n, 'function');
      const [arg, opts] = children(field(n, 'arguments'));
      if (!arg) continue;
      if (fn?.text === 'Object.assign' && configRef(arg)) {
        for (const item of children(opts ?? null)) register(n, key(item), value(item));
        continue;
      }
      const role = api(unit, fn);
      if (!role || !['mixin', 'injectMixins', 'use', 'implement'].includes(role)) continue;
      if (n.parent?.parent?.type === 'statement_block' && n.parent.parent.parent?.type === 'program') {
        ctx.issue('unresolved_global_extension', site(unit, n));
        continue;
      }
      const state = context(ctx, n);
      if (!state) continue;
      const at = site(unit, n);
      if (state === 'uncertain') { ctx.issue('unresolved_global_extension', at); continue; }
      if (role === 'use' || role === 'implement') {
        const modes = prop(opts ?? null, 'modes');
        if (modes && !children(value(modes)).some(item => literal(item) === (ctx.profile.mode ?? 'wx'))) continue;
        const target = ctx.bind(unit, '@' + role + ':' + n.startIndex, 'extension', at);
        ctx.link(component(host.app), target, 'extension', at);
        ctx.edges.at(-1)!.api = role;
        continue;
      }
      const st = prop(opts ?? null, 'stage');
      const stage = st ? Number(value(st).text) : -1;
      const types = prop(opts ?? null, 'types');
      const kinds = types ? (value(types).type === 'array' ? children(value(types)) : [value(types)]).map(n => literal(n) ?? '') : ['page','component'];
      if ((opts && (opts.type !== 'object' || children(opts).some(n => !key(n)))) || !Number.isFinite(stage) || kinds.includes('')) {
        ctx.issue('unresolved_global_extension', at);
        continue;
      }
      host.layers.push(...mixins(ctx, unit, arg, stage, kinds));
    }
  });
}

function declarations(ctx: Analysis, unit: Unit, script: Options, root: Ast, data: Facts, layers: Layer[]) {
  const owner = component(unit);
  function service(provide: boolean, n: Ast, name?: string, local = name ?? '?', uncertain = false, fallback = false) {
    const at = site(unit, n);
    if (!name) ctx.issue('dynamic_injection_key', at);
    const item: Service = { name, local, uncertain: uncertain || !name, fallback, site: at };
    if (provide) {
      const list = data.provides.get(owner) ?? [];
      item.key = ctx.bind(unit, '@provide:' + (name ?? '?') + ':' + list.length, 'provide', at);
      ctx.link(owner, item.key, 'provides', at);
      list.push(item);
      data.provides.set(owner, list);
    } else {
      const list = data.injects.get(unit) ?? [];
      list.push(item);
      data.injects.set(unit, list);
    }
  }
  function debug(name: string, at: Site) {
    const id = ctx.bind(unit, name, 'render_debug', at);
    ctx.bindings.get(id)!.enabled = data.debug;
    ctx.link(owner, id, 'render_debug', at);
  }
  for (const obj of root.descendantsOfType('object')) {
    if (!script.optionRoots.has(obj.startIndex)) continue;
    for (const item of children(obj)) {
      const name = key(item);
      const body = value(item);
      if (name === 'mixins') layers.push(...mixins(ctx, unit, body, 0, []));
      if (name === 'provide') {
        const source = body.type === 'object' ? body : children(field(body, 'body')).find(n => n.type === 'return_statement')?.firstNamedChild;
        if (source?.type === 'object') for (const p of children(source)) service(true, p, key(p));
      }
      if (name === 'inject') for (const entry of children(body)) {
        if (body.type === 'array') service(false, entry, literal(entry));
        else if (body.type === 'object') {
          const options = value(entry);
          const from = prop(options, 'from');
          const dynamic = children(options).some(n => n.type === 'spread_element');
          const token = dynamic ? undefined : from ? literal(value(from)) : literal(options) ?? key(entry);
          service(false, entry, token, key(entry), false, !!prop(options, 'default'));
        }
      }
      if (script.owner === 'app') continue;
      if ((name === 'renderTracked' || name === 'renderTriggered') && callable(body)) debug(name, site(unit, item));
      if (name === 'options') {
        const pattern = prop(body, 'shallowReactivePattern');
        if (pattern) {
          const at = site(unit, pattern);
          ctx.link(owner, ctx.bind(unit, 'shallowReactivePattern', 'shallow_pattern', at), 'shallow_pattern', at);
        }
      }
    }
  }
  if (!unit.setup && !script.setupRoots.size) return;
  for (const call of root.descendantsOfType('call_expression')) {
    const role = api(unit, field(call, 'function'));
    if (!role || !['provide', 'inject', 'onRenderTracked', 'onRenderTriggered'].includes(role)) continue;
    const state = context(ctx, call, unit.setup ? undefined : script.setupRoots);
    const arg = field(call, 'arguments')?.firstNamedChild;
    if (!state || !arg) continue;
    if (role === 'provide' || role === 'inject') {
      const name = resolveValue(ctx, unit, arg, (_u, n) => literal(n));
      service(role === 'provide', call, name, field(call.parent, 'name')?.text, state === 'uncertain', children(field(call, 'arguments')).length > 1);
    } else if (state === 'active' && callable(arg)) debug(role, site(unit, call));
  }
}

// Each actual tag is a distinct injection site. Stop on a definite provider,
// but retain ancestor candidates when a conditional provider might be absent.
function connectInjection(ctx: Analysis, data: Facts) {
  type Parent = { src: string; usage: string; next?: Parent };
  const parents = new Map<string, Parent[]>();
  for (const edge of ctx.edges) if ((edge.kind === 'uses' || edge.kind === 'generic') && edge.usage) {
    const list = parents.get(edge.dst) ?? [];
    const parent: Parent = { src: edge.src, usage: edge.usage };
    if (edge.kind === 'generic' && edge.via) {
      const location = edge.genericSite;
      const usage = location ? edge.via + ':' + location.line + '.' + location.column : edge.usage;
      list.push({ src: edge.via, usage, next: parent });
    } else list.push(parent);
    parents.set(edge.dst, list);
  }
  for (const [unit, list] of data.injects) {
    const owner = component(unit);
    let index = 0;
    for (const item of list) {
      let budget = 1024;
      const walk = (current: string, seen: Set<string>, usages: string[], uncertain: boolean, next?: Parent) => {
        if (--budget < 0 || seen.size > 48) {
          if (budget >= -1) ctx.issue('injection_path_limit', item.site);
          return;
        }
        const links = (next ? [next] : parents.get(current) ?? []).filter(p => !seen.has(p.src));
        const bind = () => {
          const id = ctx.bind(unit, '@inject:' + item.local + ':' + index++, 'inject', item.site);
          Object.assign(ctx.bindings.get(id)!, { local: item.local, default: item.fallback });
          ctx.link(owner, id, 'inject', item.site);
          return id;
        };
        if (!links.length && !usages.length) bind();
        for (const p of links) {
          const path = [...usages, p.usage];
          let maybe = uncertain;
          let found = false;
          for (const provider of [...(data.provides.get(p.src) ?? [])].reverse()) {
            if (item.name && provider.name && provider.name !== item.name) continue;
            const candidate = maybe || provider.uncertain;
            ctx.link(bind(), provider.key!, 'injects', item.site, path[0]);
            Object.assign(ctx.edges.at(-1)!, { candidate, usages: path });
            if (!provider.uncertain && item.name) { found = true; break; }
            maybe = true;
          }
          if (!found) {
            if (!p.next && !parents.has(p.src) && !maybe) bind();
            else walk(p.src, new Set([...seen, p.src]), path, maybe, p.next);
          }
        }
      };
      walk(owner, new Set([owner]), [], item.uncertain);
    }
  }
}

export function connectExtensions(ctx: Analysis, scripts: WeakMap<Unit, Options>, hooks: Record<string, Set<string>>) {
  const data: Facts = { provides: new Map(), injects: new Map(), hosts: [], forced: new Set(), debug: null };
  facts.set(ctx, data);
  config(ctx, data);
  const pages = new Set(ctx.edges.filter(e => e.kind === 'routes_to').map(e => e.dst));
  for (const unit of ctx.units.values()) {
    if (!component(unit) || scripts.get(unit)?.owner !== 'app' || (ctx.profile.entry && unit.path !== ctx.profile.entry)) continue;
    const host: Host = { app: unit, hooks: new Map(), layers: [], scope: new Set([unit.path]) };
    moduleEffects(ctx, host, unit, scripts, new Set());
    for (const [name, at] of host.hooks) ctx.link(component(unit), ctx.bind(unit, name, 'global_hook', at), 'global_hook', at);
    data.hosts.push(host);
  }
  for (const host of data.hosts) {
    for (const edge of ctx.edges) if (edge.kind === 'routes_to' && edge.src.startsWith(host.app.path + '#')) host.scope.add(edge.dst.split('#')[0]!);
    for (const path of host.scope) {
      const unit = ctx.units.get(path);
      if (!unit) continue;
      for (const file of unit.components.values()) {
        const child = ctx.child(unit, file);
        if (child && component(child)) host.scope.add(component(child).split('#')[0]!);
      }
    }
  }
  for (const [path, unit] of ctx.units) {
    const script = scripts.get(unit);
    if (!component(unit) || !script || script.owner === 'app') continue;
    const hosts = data.hosts.filter(host => host.scope.has(path));
    const owner = pages.has(component(unit)) ? 'page' : script.owner ?? 'component';
    const layers = hosts.length === 1 ? hosts[0]!.layers.filter(layer => layer.types.includes(owner)) : [];
    if (/mixins|provide|inject|[rR]enderTrack|[rR]enderTrigger|shallowReactivePattern/.test(unit.script)) {
      ctx.parse(unit, root => declarations(ctx, unit, script, root, data, layers));
    }
    const injection = script.injected;
    if (injection) ctx.parse(injection.unit, root => {
      const arrays = root.descendantsOfType('array');
      for (const offset of injection.mixins) {
        const array = arrays.find(n => n.startIndex === offset);
        if (array) layers.push(...mixins(ctx, injection.unit, array, 0, []));
      }
    });
    install(ctx, unit, script, layers, hooks[owner === 'page' ? 'Page' : 'Component']!);
  }
}
