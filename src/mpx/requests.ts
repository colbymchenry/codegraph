import type { Node } from 'web-tree-sitter';
import type { Analysis, Site, Unit } from './types';
import { scriptOwner, scriptTarget } from './script';
import { isActive } from './template';
import { staticCalls, condition, argsOf, argumentsFor, children, field, functions, marker, member, prop, string, unwrap,
  type Expression, type Call } from './static-calls';

interface Request extends Call {
  instance: string;
  options: Expression;
  useHooks: boolean;
}
interface Registration {
  unit: Unit;
  site: Site;
  instance: string;
  owner?: string;
  op: string;
  rules: ProxyRule[];
}
interface ProxyRule {
  test: Record<string, string>;
  proxy: Record<string, string>;
  waterfall: boolean;
  site: Site;
}
interface Mock {
  registration: string;
  unit: Unit;
  site: Site;
  url: string;
  response?: string;
}
interface Facts {
  requests: Request[];
  incoming: Map<string, Call[]>;
  registrations: Registration[];
  mocks: Mock[];
  cancellations: Map<string, {owner: string; site: Site}[]>;
  tokens: Map<string, Site>;
  active: Map<string, Map<Unit, Site>>;
}

function scan(ctx: Analysis, unit: Unit, root: Node, facts: Facts) {
  const { calls, lookup, at, constant, expression, imported, token, changed, recordCaller } = staticCalls(ctx, unit, root);
  function activate(key: string, site: Site) {
    if (!facts.active.has(key)) facts.active.set(key, new Map());
    facts.active.get(key)!.set(unit, site);
  }
  const isCore = (n: Node | null) => imported(n, '@mpxjs/core', 'default');
  const fetchImport = (n: Node | null, name: string) => imported(n, '@mpxjs/fetch', name);
  function client(node: Node, depth = 0): string | undefined {
    if (depth > 8) return;
    const n = unwrap(node);
    if (n.type === 'identifier') {
      const value = constant(n);
      return value ? client(value, depth + 1) : undefined;
    }
    if (prop(n) === 'xfetch' && isCore(field(n, 'object'))) return 'global';
    if (n.text === 'this.$xfetch' && unit.path.endsWith('.mpx')) return 'global';
    if (n.type !== 'call_expression' && n.type !== 'new_expression') return;
    const ctor = field(n, 'function') ?? field(n, 'constructor');
    if (!ctor || changed(ctor)) return;
    const use = fetchImport(ctor, 'useFetch') || (prop(ctor) === 'useFetch' && fetchImport(field(ctor, 'object'), 'default'));
    if (use && argsOf(n).length === 0) return 'global';
    if (use || (n.type === 'new_expression' && fetchImport(ctor, 'XFetch')) ||
      (prop(ctor) === 'create' && client(field(ctor, 'object')!, depth + 1))) return unit.path + '?' + unit.mount + ':' + n.startIndex;
    return;
  }

  if (/(?:^|\/)app\.mpx$/.test(unit.path)) {
    for (const statement of children(root)) {
      if (statement.type !== 'import_statement' || children(statement).some(n => n.type === 'import_clause')) continue;
      const spec = string(field(statement, 'source'));
      const dest = spec && ctx.resolve(unit.scriptPath ?? unit.path, spec);
      if (dest) activate(dest + '#side-effect', at(statement));
    }
  }
  for (const n of root.descendantsOfType('new_expression')) {
    const ctor = field(n, 'constructor');
    const name = n.parent && field(n.parent, 'name');
    if (name && fetchImport(ctor, 'CancelToken')) facts.tokens.set(token(name), at(n));
  }

  // Index direct field assignments by the declaration read on the right.
  // A shadow with the same name must never consume an earlier response.
  const writes = new Map<number, NonNullable<Call['responseWrites']>>();
  if (unit.path.endsWith('.mpx')) for (const assignment of root.descendantsOfType('assignment_expression')) {
    const left = field(assignment, 'left');
    let value = field(assignment, 'right');
    if (!left || !value || !/^this\.(?:data\.)?[\w$]+$/.test(left.text)) continue;
    const key = unit.members.get(prop(left)!);
    if (!key || !['field', 'data'].includes(ctx.bindings.get(key)?.kind ?? '')) continue;
    const path: string[] = [];
    while (value && prop(value)) {
      path.unshift(prop(value)!);
      value = field(value, 'object');
    }
    if (!value || value.type !== 'identifier' || changed(value, true, assignment.startIndex)) continue;
    const declaration = lookup(value);
    if (declaration?.type !== 'variable_declarator' || declaration.endIndex > assignment.startIndex) continue;
    const pattern = field(declaration, 'name');
    if (pattern?.type === 'object_pattern') {
      if (!children(pattern).some(n => n.type === 'shorthand_property_identifier_pattern' && n.text === value!.text)) continue;
      path.unshift(value.text);
    } else if (pattern?.type !== 'identifier') continue;
    const entries = writes.get(declaration.id) ?? [];
    entries.push({ key, path, site: at(left) });
    writes.set(declaration.id, entries);
  }
  for (const call of calls) {
    const callee = field(call, 'function');
    if (!callee || callee.hasError || changed(callee)) continue;
    const receiver = field(callee, 'object');
    const op = prop(callee);
    const args = argsOf(call);
    const owner = scriptOwner(ctx, unit, call);
    const site = at(call);
    let fn: Node | undefined;
    for (let p = call.parent; p; p = p.parent) {
      if (!functions.includes(p.type)) continue;
      if (fn && scriptOwner(ctx, unit, p) !== owner) break;
      fn = p;
    }
    const guard = condition(ctx, call);
    if (guard === false || !isActive(ctx, call)) continue;

    if (op === 'exec' && receiver && owner) {
      const key = token(receiver);
      const entries = facts.cancellations.get(key) ?? [];
      entries.push({ owner, site });
      facts.cancellations.set(key, entries);
    }
    const phase = op === 'use' && receiver && ['request', 'response'].includes(prop(receiver) ?? '') &&
      field(receiver, 'object') && prop(field(receiver, 'object')!) === 'interceptors' ? prop(receiver) : undefined;
    if (phase || (op && /^(?:set|append|prepend|clear)Proxy$/.test(op))) {
      const recv = phase ? field(field(receiver!, 'object')!, 'object') : receiver;
      const instance = recv && client(recv);
      if (!instance) continue;
      const rules = phase || op === 'clearProxy' ? [] : proxyRules(args[0], at);
      facts.registrations.push({ unit, owner, site, instance, op: phase ?? (guard && rules ? op! : 'unknown'), rules: rules ?? [] });
      continue;
    }
    if ((call.parent?.type === 'variable_declarator') && args[0]?.type === 'object') {
      const proxy = member(args[0], 'proxy');
      const instance = proxy && client(call);
      if (proxy && instance) {
        const rules = proxyRules(proxy, at);
        facts.registrations.push({ unit, owner, site, instance, op: rules ? 'setProxy' : 'unknown', rules: rules ?? [] });
      }
    }
    if (imported(callee, '@mpxjs/mock', 'default')) {
      if (guard === undefined || args[0]?.type !== 'array') { ctx.issue('unknown_mock_registration', site); continue; }
      for (const item of children(args[0])) {
        const url = string(member(item, 'url'));
        const rule = member(item, 'rule');
        if (!url || !rule) { ctx.issue('unknown_mock_registration', at(item)); continue; }
        const response = unit.imports.get(rule.text)?.path;
        const registration = !fn ? unit.path + '#side-effect'
          : fn.parent?.type === 'export_statement' && fn.parent.children.some(n => n.type === 'default')
            ? unit.path + '#default' : owner;
        if (registration) facts.mocks.push({ unit, site: at(item), url, response, registration });
      }
      continue;
    }
    const target = callee.type === 'identifier' && !lookup(callee) ? unit.imports.get(callee.text) : undefined;
    if (!fn && target && /(?:^|\/)app\.mpx$/.test(unit.path)) {
      if (guard) {
        const other = ctx.units.get(target.path);
        if (other) activate(scriptTarget(other, target.name, 'named') ?? target.path + '#' + target.name, site);
      }
      else ctx.issue('unknown_mock_registration', site);
    }
    if (!owner) continue;
    const instance = op === 'fetch' && receiver ? client(receiver) : op === 'request' && isCore(receiver) ? 'global' : undefined;
    const entry: Call = { unit, owner, site, args: [], response: responseSite(call, at) };
    let parent = call.parent;
    while (parent && ['await_expression', 'parenthesized_expression', 'as_expression'].includes(parent.type)) parent = parent.parent;
    if (parent?.type === 'variable_declarator' && field(parent, 'value')?.type === 'await_expression') {
      entry.responseWrites = writes.get(parent.id);
    }
    if (fn && (parent?.type === 'return_statement' || parent?.id === fn.id && fn.type === 'arrow_function')) {
      const body = field(fn, 'body');
      entry.forwarded = !!body && (body.type !== 'statement_block' ||
        children(body).length === 1 && body.firstNamedChild?.id === parent.id);
    }
    if (instance) {
      facts.requests.push({ ...entry, instance, options: expression(args[0], fn), useHooks: op === 'fetch' });
    } else {
      recordCaller(callee, entry, facts.incoming, fn);
    }
  }
}

function responseSite(call: Node, at: (n: Node) => Site): Site | undefined {
  let parent = call.parent;
  let awaited = false;
  while (parent && ['await_expression', 'parenthesized_expression', 'as_expression'].includes(parent.type)) {
    if (parent.type === 'await_expression') awaited = true;
    parent = parent.parent;
  }
  if (!parent) return;
  if (parent.type === 'arguments' && awaited && parent.parent && field(parent.parent, 'function')?.text === 'await') {
    parent = parent.parent.parent;
    if (!parent) return;
  }
  if (parent.type === 'variable_declarator' || parent.type === 'assignment_expression') {
    return at(field(parent, 'name') ?? field(parent, 'left') ?? parent);
  }
  if (prop(parent) === 'then' && parent.parent) return at(argsOf(parent.parent)[0] ?? parent);
  if (awaited && prop(parent)) return at(field(parent, 'property')!);
  const success = member(argsOf(call)[0] ?? null, 'success');
  return success ? at(success) : undefined;
}

function proxyRules(input: Node | undefined, at: (n: Node) => Site): ProxyRule[] | undefined {
  if (!input) return;
  const rules: ProxyRule[] = [];
  for (const item of input.type === 'array' ? children(input) : [input]) {
    const rule: ProxyRule = { test: {}, proxy: {}, waterfall: false, site: at(item) };
    if (item.type !== 'object' || children(item).some(n => n.type !== 'pair')) return;
    for (const part of ['test', 'proxy'] as const) {
      const object = member(item, part);
      if (object?.type !== 'object') return;
      for (const pair of children(object)) {
        const name = field(pair, 'key');
        const key = string(name) ?? name?.text;
        const value = string(field(pair, 'value'));
        if (!key || value === undefined || !(part === 'test' ? ['url', 'host', 'method', 'path'] : ['url', 'method']).includes(key)) return;
        rule[part][key] = value;
      }
    }
    const waterfall = member(item, 'waterfall');
    if (waterfall && !['true', 'false'].includes(waterfall.type)) return;
    rule.waterfall = waterfall?.type === 'true';
    rules.push(rule);
  }
  return rules;
}

// Match each step on the original request. Waterfall edits accumulate only
// in the output. Unknown operations leave the original call visible.
function applyRules(regs: Registration[], url: string, method: string) {
  let rules: ProxyRule[] = [];
  let unknown = false;
  for (const reg of regs) {
    if (reg.op === 'unknown') unknown = true;
    else if (reg.op === 'setProxy' || reg.op === 'clearProxy') { rules = [...reg.rules]; unknown = false; }
    else if (reg.op === 'appendProxy') rules.push(...reg.rules);
    else if (reg.op === 'prependProxy') rules = reg.rules.concat(rules);
  }
  const steps: Site[] = [];
  const output = { url, method, steps, unknown };
  if (unknown) return output;
  const host = /^https?:\/\/([^/]+)/.exec(url)?.[1];
  const path = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
  for (const { test, proxy, waterfall, site } of rules) {
    if ((test.method && test.method.toUpperCase() !== method) || (test.host && test.host !== host) ||
      (test.path && test.path !== path)) continue;
    const params = new Map<string, string>();
    if (test.url) {
      const parts = url.split('/');
      const pattern = test.url.split('/');
      if (parts.length !== pattern.length || !pattern.every((segment, i) => {
        if (!segment.startsWith(':')) return segment === parts[i];
        params.set(segment.slice(1), parts[i]!);
        return true;
      })) continue;
    }
    if (proxy.url) output.url = proxy.url.replace(/\$(\w+)/g, (full, key) => params.get(key) ?? full);
    if (proxy.method) output.method = proxy.method.toUpperCase();
    steps.push(site);
    if (!waterfall) break;
  }
  return output;
}

function scopedKey(site: Site, prefix: string) {
  return '@' + prefix + ':' + site.line + ':' + site.column;
}

function publish(ctx: Analysis, facts: Facts) {
  const endpoints = new Map<string, string>();
  const hooks = new Map<Registration, string>();
  const apps = [...ctx.units.values()].filter(u => /(?:^|\/)app\.mpx$/.test(u.path));
  // Follow each registered page's imports. A utility also reached by an
  // unregistered page or another app cannot inherit a unique set of hooks.
  const host = new Map<Unit, Unit | null>();
  const routes = new Map<string, Unit>();
  const independent = new Set(ctx.edges.filter(e => e.kind === 'independent').map(e => e.dst));
  for (const edge of ctx.edges) if (edge.kind === 'routes_to' && !independent.has(edge.src)) {
    const app = apps.find(a => edge.src.startsWith(a.path + '#'));
    if (app) routes.set(edge.dst, app);
  }
  const queue: [Unit, Unit | null][] = [];
  for (const unit of ctx.units.values()) {
    if (!unit.path.endsWith('.mpx')) continue;
    const component = unit.members.get('$component') ?? '';
    const app = apps.includes(unit) ? unit : routes.get(component);
    queue.push([unit, app ?? null]);
  }
  for (let i = 0; i < queue.length; i++) {
    const [unit, app] = queue[i]!;
    if (host.has(unit) && (!host.get(unit) || host.get(unit) === app)) continue;
    const assigned = host.has(unit) ? null : app;
    host.set(unit, assigned);
    for (const dep of unit.imports.values()) {
      const target = ctx.child(unit, dep.path);
      if (target && !target.path.endsWith('.mpx')) queue.push([target, assigned]);
    }
  }
  for (const reg of facts.registrations) {
    if (!['request', 'response'].includes(reg.op)) continue;
    const key = ctx.bind(reg.unit, scopedKey(reg.site, reg.op + '_hook'), 'request_hook', reg.site);
    hooks.set(reg, key);
    if (reg.owner) for (const [installer, site] of facts.active.get(reg.owner) ?? []) {
      const app = installer.members.get('$component');
      if (app) ctx.link(app, key, 'registers_hook', site);
    }
  }

  for (const root of facts.requests) {
    let remaining = 1024;
    function visit(chain: Call[]) {
      const current = chain.at(-1) ?? root;
      const parameters = argumentsFor(chain);
      const evaluated = root.options(parameters);
      const opts = typeof evaluated === 'object' ? evaluated : undefined;
      if (!opts?.url || !opts.method) {
        const callers = facts.incoming.get(current.owner);
        if (callers?.length) {
          if (chain.length >= 4 || remaining < callers.length) { ctx.issue('request_forwarding_limit', current.site); return; }
          remaining -= callers.length;
          for (const caller of callers) visit([...chain, caller]);
        } else ctx.issue(opts?.url ? 'unknown_request_method' : 'dynamic_request_url', current.site);
        return;
      }
      const { unit, site, owner } = current;
      const app = host.get(unit);
      const rules = root.useHooks ? facts.registrations.filter(r => {
        if (r.instance !== root.instance) return false;
        if (r.unit === root.unit) return (!r.owner || r.owner === root.owner) && (r.site.line < root.site.line || r.site.line === root.site.line && r.site.column < root.site.column);
        if (!app || r.instance !== 'global') return false;
        return r.unit === app || !!(r.owner && facts.active.get(r.owner)?.has(app));
      }) : [];
      const usage = marker(site);
      const result = applyRules(rules, opts.url, opts.method.toUpperCase());
      if (result.unknown) ctx.issue('unknown_request_proxy', site);
      const label = result.method + ' ' + result.url;
      const mock = !result.unknown && app && facts.mocks.filter(m =>
        m.url === result.url.split('?')[0] && (m.unit === app && m.registration === m.unit.path + '#side-effect' ||
          facts.active.get(m.registration)?.has(app))).at(-1);
      let key: string;
      if (mock) {
        key = ctx.bind(mock.unit, scopedKey(mock.site, 'mock'), 'mock', mock.site);
        if (mock.response) {
          const response = ctx.sources?.has(mock.response) ? mock.response : ctx.resolve(mock.unit.path, mock.response, 'asset');
          if (response) {
            const target = ctx.bind(mock.unit, '@mock_response:' + response, 'mock_response', { path: response, line: 1, column: 0 });
            ctx.link(key, target, 'mock_response', mock.site);
          }
        }
      } else {
        const group = /^https?:\/\/[^/?#]+/i.exec(result.url)?.[0] ?? root.instance;
        const name = 'request:' + encodeURIComponent(group) + ':' + encodeURIComponent(label);
        const id = (app?.path ?? '') + '#' + name;
        key = endpoints.get(id) ?? ctx.bind(root.unit, name, 'request', root.site);
        endpoints.set(id, key);
      }
      ctx.bindings.get(key)!.name = label;
      ctx.link(owner, key, mock ? 'mocks' : 'calls', site, usage);
      const evidence = { requestInstance: root.instance, requestSite: root.site };
      Object.assign(ctx.edges.at(-1)!, evidence, { response: root.response,
        proxySteps: result.steps.length ? result.steps : undefined,
        mockSite: mock ? mock.site : undefined, mockEnv: mock ? ctx.profile.env : undefined,
        proxyUnknown: result.unknown || undefined, deferred: true },
        result.steps.length || mock ? { originalUrl: opts.url, originalMethod: opts.method.toUpperCase() } : {});
      for (const reg of rules) {
        const hook = hooks.get(reg);
        if (hook) {
          ctx.link(owner, hook, 'intercepts', reg.site, usage);
          Object.assign(ctx.edges.at(-1)!, evidence, { phase: reg.op, deferred: true });
        }
      }
      for (const step of result.steps) {
        const rule = rules.find(r => r.rules.some(p => p.site === step))!;
        const proxy = ctx.bind(rule.unit, scopedKey(step, 'proxy'), 'request_proxy', step);
        ctx.link(owner, proxy, 'rewrites', step, usage);
      }
      if (opts.cancelToken && facts.tokens.has(opts.cancelToken)) {
        const created = facts.tokens.get(opts.cancelToken)!;
        const token = ctx.bind(root.unit, scopedKey(created, 'token'), 'cancel_token', created);
        const cancellation = { ...evidence, tokenSite: created, usage, deferred: true };
        ctx.edges.push({ ...root.site, ...cancellation, src: token, dst: key, kind: 'targets' });
        for (const stop of facts.cancellations.get(opts.cancelToken) ?? [])
          ctx.edges.push({ ...stop.site, ...cancellation, src: stop.owner, dst: token, kind: 'cancels' });
      }
      function responses(source: Call, depth: number) {
        for (const write of source.responseWrites ?? []) {
          ctx.edges.push({ ...write.site, src: write.key, dst: key, kind: 'receives', usage, responsePath: write.path });
        }
        if (!source.forwarded || depth >= 4) return;
        const next = chain[depth] ? [chain[depth]!] : facts.incoming.get(source.owner) ?? [];
        for (const item of next) {
          if (--remaining < 0) return;
          responses(item, depth + 1);
        }
      }
      responses(root, 0);
      const returned = chain.length && [root, ...chain.slice(0, -1)].every(c => c.forwarded);
      for (const source of returned ? [root, current] : [root]) {
        if (!source.response) continue;
        const name = scopedKey(source.response, 'response') + ':' + encodeURIComponent(usage);
        const response = ctx.bind(source.unit, name, 'response', source.response);
        ctx.link(response, key, 'response_from', source.response, usage);
        ctx.link(owner, response, 'response', source.response, usage);
      }
    }
    visit([]);
  }
}

/** Bind each proven call site to its own endpoint, never a shared wrapper
 * to every URL it could be called with. A query for one endpoint must not
 * bring back unrelated callers through a common request helper. */
export function connectRequests(ctx: Analysis): void {
  const facts: Facts = { requests: [], incoming: new Map(), registrations: [], mocks: [],
    cancellations: new Map(), tokens: new Map(), active: new Map() };
  const relevant = new Set<string>();
  // External SFC scripts have one instance per logical owner. The underlying
  // source is also a module only if another file actually imports it.
  const external = new Set<string>();
  for (const unit of ctx.units.values()) if (unit.scriptPath) external.add(unit.scriptPath);
  for (const unit of ctx.units.values()) {
    for (const dep of unit.imports.values()) external.delete(dep.path);
    if (unit.path.endsWith('app.mpx') || /\b(?:xfetch|XFetch|useFetch|createPost|createGet|request|interceptors|mock)\b/.test(unit.script)) relevant.add(unit.path);
  }
  for (let i = 0; i < 4; i++) {
    let more = false;
    for (const unit of ctx.units.values()) {
      if (!relevant.has(unit.path) && [...unit.imports.values()].some(imp => relevant.has(imp.path))) {
        relevant.add(unit.path);
        more = true;
      }
    }
    if (!more) break;
  }
  for (const unit of ctx.units.values()) {
    if (!external.has(unit.path) && relevant.has(unit.path)) ctx.parse(unit, root => scan(ctx, unit, root, facts));
  }
  publish(ctx, facts);
}
