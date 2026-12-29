import { posix as path } from 'path';
import type { Node } from 'web-tree-sitter';
import { argsOf, children, condition, field, functions, marker, member, prop, staticCalls, string, unwrap } from './static-calls';
import { templateSites, templateTags, type TemplateTag } from './template';
import type { Analysis, Binding, Relation, Site, Unit } from './types';

export function isTestPath(file: string): boolean {
  return /\.[cm]?[jt]sx?$/i.test(file) &&
    /(?:^|\/)(?:tests?|__tests__|testing|specs?|e2e)\/|\.(?:test|spec|e2e)\.[^.]+$/i.test(file);
}

function isolated(file: string, script: string): Unit {
  return { path: file, script, source: script, template: '', config: '', configJS: false, mount: '',
    members: new Map(), imports: new Map(), components: new Map() };
}

function imported(root: Node): Map<string, string> {
  const result = new Map<string, string>();
  for (const statement of children(root)) {
    if (statement.type !== 'import_statement') continue;
    const clause = children(statement).find(n => n.type === 'import_clause');
    for (const item of children(clause ?? null)) {
      if (item.type === 'identifier') result.set(item.text, string(field(statement, 'source')) ?? '');
      else for (const spec of children(item)) {
        const name = field(spec, 'alias') ?? field(spec, 'name') ?? spec;
        result.set(name.text, '');
      }
    }
  }
  return result;
}

// Match events by the position of the handler value within its exact tag.
// Counting just elements with bindings would silently resolve duplicate IDs.
function listeners(events: Binding[], unit: Unit, tag: TemplateTag, action: string) {
  const at = templateSites(unit);
  return events.filter(b => b.name.startsWith('@' + action + ':') &&
    tag.attrs.some(attr => {
      const start = at(attr.offset), end = at(attr.offset + attr.value.length);
      return start.path === b.path && (start.line < b.line || start.line === b.line && start.column <= b.column)
        && (end.line > b.line || end.line === b.line && end.column > b.column);
    }));
}

function componentOutput(ctx: Analysis, page: Unit, output: string) {
  const maps = ['outputMap.json', 'dist/wx/outputMap.json', 'build/wx/outputMap.json'].filter(f => ctx.sources.has(f));
  if (maps.length !== 1) return;
  try {
    const entries = JSON.parse(ctx.sources.get(maps[0]!)!).outputPathMap;
    const sources = Object.keys(entries).filter(source => entries[source] === output);
    if (sources.length !== 1) return;
    const uses = templateTags(ctx, page).filter(tag => tag.child?.path === sources[0]);
    return uses.length === 1 ? uses[0]!.child : undefined;
  } catch { return; }
}

type Value = { kind: 'sdk'; pkg: string } | { kind: 'driver' } |
  { kind: 'component' | 'render'; unit: Unit } |
  { kind: 'page' | 'element'; unit: Unit; route: string; selector?: string };
type State = Map<string, Value | undefined>;
const simulate = '@mpxjs/miniprogram-simulate';
const drivers = new Set(['@mpxjs/e2e', 'miniprogram-automator']);

function tests(ctx: Analysis, unit: Unit, root: Node, events: Map<string, Binding[]>, routes: Relation[]) {
  const { at, lookup } = staticCalls(ctx, unit, root);
  const imports = imported(root);
  const mocks = new Set<string>();
  const component = (spec: string) => {
    const file = spec.startsWith('<rootDir>/') ? spec.slice(10) : ctx.resolve(unit.path, spec, 'component');
    return file && ctx.units.get(file)?.members.has('$component') ? ctx.units.get(file) : undefined;
  };
  const global = (node: Node) => !lookup(node) && !imports.has(node.text);
  const sdk = (pkg: string): Value | undefined => !mocks.has(pkg) && (pkg === simulate || drivers.has(pkg))
    ? { kind: 'sdk', pkg } : undefined;
  const suite = () => ctx.bind(unit, '@suite', 'test_suite', { path: unit.path, line: 1, column: 0 });
  for (const call of root.descendantsOfType('call_expression')) {
    const fn = field(call, 'function');
    if (!fn || fn.text !== 'jest.mock' || !global(field(fn, 'object')!)) continue;
    const spec = string(argsOf(call)[0] ?? null);
    if (!spec) continue;
    const target = component(spec);
    mocks.add(target?.path ?? spec);
    if (target) ctx.edges.push({ ...at(call), src: suite(), dst: target.members.get('$component')!, kind: 'test_mock', candidate: true });
  }
  function reference(spec: string, node: Node): Value | undefined {
    const target = component(spec);
    if (!target) return;
    ctx.edges.push({ ...at(node), src: suite(), dst: target.members.get('$component')!, kind: 'test_reference', candidate: true });
    return mocks.has(target.path) ? undefined : { kind: 'component', unit: target };
  }

  // Each case receives a copy of the suite's setup bindings. No callbacks
  // are executed. Only direct statements and literal arguments are evidence.
  function block(body: Node, state: State, test?: { name: string; node: Node }) {
    const emit = (node: Node, dst: string, kind: string, extra?: Partial<Relation>) => {
      if (!test) return;
      const src = ctx.bind(unit, test.name, kind.startsWith('e2e_') ? 'e2e_case' : 'test_case', at(test.node));
      ctx.edges.push({ ...at(node), src, dst, kind, candidate: true, ...extra });
    };
    function value(expr: Node | null, depth = 0): Value | undefined {
      if (!expr || depth > 20) return;
      const node = unwrap(expr);
      const read = (n?: Node | null) => value(n ?? null, depth + 1);
      if (node.type === 'await_expression') return read(node.firstNamedChild);
      if (node.type === 'identifier') return state.get(node.text);
      if (node.type === 'member_expression') {
        const target = read(field(node, 'object'));
        return target?.kind === 'render' ? target : undefined;
      }
      if (node.type === 'assignment_expression' || node.type === 'variable_declarator') {
        const left = field(node, 'left') ?? field(node, 'name');
        const result = read(field(node, 'right') ?? field(node, 'value'));
        if (left?.type === 'identifier') state.set(left.text, result);
        else if (left) state.delete(left.text.split(/[.[]/)[0]!);
        return;
      }
      if (node.type !== 'call_expression') return;
      const fn = field(node, 'function');
      if (!fn) return;
      const args = argsOf(node);
      const arg = string(args[0] ?? null) ?? '';
      if (fn.text === 'require' && global(fn)) return sdk(arg) ?? reference(arg, node);
      if (fn.text === 'expect' && global(fn)) {
        const target = read(args[0]);
        if (target?.kind === 'render' && prop(node.parent ?? node)?.startsWith('to'))
          emit(node, target.unit.members.get('$component')!, 'test_assert');
        return;
      }
      const receiver = read(field(fn, 'object'));
      const op = prop(fn);
      if (!receiver || !op) return;
      if (receiver.kind === 'sdk') {
        if (receiver.pkg === simulate) {
          if (op === 'loadMpx') return reference(arg, node);
          if (op !== 'render') return;
          const target = read(args[0]);
          if (target?.kind !== 'component') return;
          emit(node, target.unit.members.get('$component')!, 'test_render');
          return { kind: 'render', unit: target.unit };
        }
        if (op === 'connect' || op === 'launch') return { kind: 'driver' };
      }
      if (receiver.kind === 'render' && op === 'attach') emit(node, receiver.unit.members.get('$component')!, 'test_mount');
      if (receiver.kind === 'driver' && /^(navigateBack|reLaunch|navigateTo|redirectTo|switchTab)$/.test(op)) {
        for (const [name, entry] of state) if (entry?.kind === 'page' || entry?.kind === 'element') state.delete(name);
        if (op === 'navigateBack' || !arg) return;
        const route = arg.split(/[?#]/)[0]!.replace(/^\//, '');
        const targets = routes.filter(r => ctx.bindings.get(r.src)?.name === '/' + route);
        if (targets.length !== 1) return;
        const dst = targets[0]!.dst;
        const page = ctx.units.get(dst.split('#')[0]!);
        if (!page) return;
        emit(node, dst, 'e2e_page', { route });
        return { kind: 'page', unit: page, route };
      }
      if (receiver.kind === 'page' && op === '$' && arg) {
        const page = args.length === 1 ? receiver.unit : componentOutput(ctx, receiver.unit, string(args[1] ?? null) ?? '');
        if (page) return { kind: 'element', unit: page, route: receiver.route, selector: args.length === 1 ? arg : '.' + arg };
      }
      if (receiver.kind !== 'element' || !/^(tap|longpress|input|touchstart|touchmove|touchend|trigger)$/.test(op)) return;
      const { unit: page, route, selector } = receiver;
      const matches = templateTags(ctx, page).filter(tag => tag.name === selector || tag.attrs.some(a =>
        !a.value.includes('{{') && (a.name === 'id' && '#' + a.value === selector ||
          a.name === 'class' && a.value.split(/\s+/).some(c => '.' + c === selector))));
      if (matches.length > 1) ctx.issue('ambiguous_e2e_selector', at(node));
      if (matches.length !== 1 || matches[0]!.locals.size) return;
      const action = op === 'trigger' ? arg : op;
      const targets = listeners(events.get(page.members.get('$component')!) ?? [], page, matches[0]!, action);
      if (targets.length === 1) emit(node, targets[0]!.key, 'e2e_event', { route, selector, action });
      return;
    }
    const callbacks: { op: string; fn: Node; call: Node }[] = [];
    for (const stmt of body.type === 'program' || body.type === 'statement_block' ? children(body) : [body]) {
      if (stmt.type === 'import_statement') {
        const name = children(stmt).find(n => n.type === 'import_clause')?.firstNamedChild;
        if (name?.type === 'identifier') {
          const spec = imports.get(name.text)!;
          state.set(name.text, sdk(spec) ?? reference(spec, stmt));
        }
      } else if (stmt.type === 'lexical_declaration' || stmt.type === 'variable_declaration') {
        for (const decl of children(stmt)) value(decl);
      } else if (stmt.type === 'try_statement') {
        const attempt = new Map(state), fallback = new Map(state);
        block(field(stmt, 'body')!, attempt);
        const handler = field(stmt, 'handler');
        if (handler) block(field(handler, 'body')!, fallback);
        for (const name of new Set([...attempt.keys(), ...fallback.keys()])) {
          state.set(name, attempt.get(name)?.kind === 'driver' && fallback.get(name)?.kind === 'driver'
            ? attempt.get(name) : attempt.get(name) === fallback.get(name) ? attempt.get(name) : undefined);
        }
      } else {
        const call = stmt.type === 'expression_statement' ? stmt.firstNamedChild : stmt;
        if (!call) continue;
        const fn = field(call, 'function');
        if (!test && fn && /^(describe|beforeAll|beforeEach|it|test)$/.test(fn.text) && global(fn)) {
          const callback = argsOf(call).find(a => functions.includes(a.type));
          if (callback) callbacks.push({ op: fn.text, fn: callback, call });
        } else value(call);
      }
    }
    for (const type of ['beforeAll', 'beforeEach', 'describe', 'it', 'test']) {
      for (const { op, fn, call } of callbacks) {
        if (type !== op) continue;
        const nested = op.startsWith('before') ? state : new Map(state);
        const params = field(fn, 'parameters') ?? field(fn, 'parameter');
        for (const p of params?.descendantsOfType('identifier') ?? []) nested.delete(p.text);
        if (params?.type === 'identifier') nested.delete(params.text);
        const name = string(argsOf(call)[0] ?? null);
        if ((op === 'it' || op === 'test') && !name) continue;
        const inner = field(fn, 'body');
        if (inner) block(inner, nested, op === 'it' || op === 'test' ? { name: name!, node: call } : undefined);
      }
    }
  }
  block(root, new Map());
}

function local(ctx: Analysis, origin: string, src: string) {
  const file = src.trim().split(/[?#]/)[0]!;
  if (!file || /[:\\]|\{\{|^\/\//.test(file)) return;
  let base = path.dirname(origin);
  if (file.startsWith('/')) {
    while (!ctx.sources.has(path.join(base, 'package.json'))) {
      if (base === path.dirname(base)) return;
      base = path.dirname(base);
    }
  }
  const target = path.join(base, file.startsWith('/') ? path.normalize(file) : file);
  return !target.startsWith('../') && ctx.sources.has(target) ? target : undefined;
}

const native: Record<string, string> = { wx: 'wx.miniProgram', ali: 'my', qq: 'qq.miniProgram', tt: 'tt.miniProgram', swan: 'swan.webView' };
const rn = (mode: string) => ['ios', 'android', 'harmony'].includes(mode);
interface Sender { api: string; channel?: string; site: Site }

function senders(ctx: Analysis, document: string): Sender[] {
  const mode = ctx.profile.mode ?? 'wx';
  const html = ctx.sources.get(document)!;
  const found: Sender[] = [];
  for (const match of html.matchAll(/<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (match[1] === undefined) continue;
    const type = /\btype\s*=\s*["']([^"']+)["']/i.exec(match[1])?.[1];
    if (type && !/^(module|(?:text|application)\/javascript)$/.test(type)) continue;
    const src = /(?:^|\s)src\s*=\s*["']([^"']*)["']/i.exec(match[1])?.[1];
    const target = src === undefined ? document : local(ctx, document, src);
    if (!target || isTestPath(target)) continue;
    const script = src === undefined
      ? html.slice(0, match.index + match[0].indexOf('>') + 1).replace(/[^\n]/g, ' ') + match[2]!
      : ctx.sources.get(target)!;
    const unit = isolated(target, script);
    ctx.parse(unit, root => {
      const imports = imported(root);
      const { at, lookup, changed, calls } = staticCalls(ctx, unit, root);
      for (const call of calls) {
        const fn = field(call, 'function');
        if (!fn || !['invoke', 'postMessage'].includes(prop(fn) ?? '') || changed(fn) || condition(ctx, call) === false) continue;
        let base = fn;
        while (field(base, 'object')) base = field(base, 'object')!;
        if (lookup(base)) continue;
        const api = fn.text;
        const first = argsOf(call)[0] ?? null;
        let channel: string | undefined;
        if (imports.get(base.text) === '@mpxjs/webview-bridge' && field(fn, 'object')?.id === base.id) {
          channel = prop(fn) === 'invoke' ? string(first) : 'postMessage';
        } else if (imports.has(base.text)) continue;
        else if (native[mode] && api === native[mode] + '.postMessage') channel = 'postMessage';
        else {
          let payload = first;
          if (rn(mode) && /^(?:window\.)?ReactNativeWebView\.postMessage$/.test(api)) {
            if (!first || field(first, 'function')?.text !== 'JSON.stringify' || imports.has('JSON') ||
                lookup(field(field(first, 'function')!, 'object')!)) continue;
            payload = argsOf(first)[0] ?? null;
          } else if (mode !== 'web' || api !== 'window.parent.postMessage') continue;
          if (!payload || children(payload).some(n => n.type !== 'pair') || member(payload, 'clientUid')) continue;
          channel = string(member(payload, 'type'));
          if (!channel) continue;
        }
        found.push({ site: at(call), channel, api });
      }
    });
  }
  return found;
}

// Only a platform config written through the actual Mpx default import
// declares host methods. A later write to one method invalidates that method.
function hostHandlers(ctx: Analysis, unit: Unit) {
  const result: Map<string, Site>[] = [];
  const mode = ctx.profile.mode ?? 'wx';
  const platform = mode === 'web' ? 'webConfig' : rn(mode) ? 'rnConfig' : undefined;
  if (!platform || !unit.script.includes('webviewConfig')) return result;
  ctx.parse(unit, root => {
    const { at, imported } = staticCalls(ctx, unit, root);
    const writes = root.descendantsOfType('assignment_expression').filter(n => condition(ctx, n) !== false);
    for (const write of writes) {
      const left = field(write, 'left');
      if (!left) continue;
      let head = left;
      while (field(head, 'object')) head = field(head, 'object')!;
      if (left.text !== head.text + '.config.' + platform + '.webviewConfig' || !imported(head, '@mpxjs/core', 'default')) continue;
      const methods = new Map<string, Site>();
      result.push(methods);
      const implementations = member(field(write, 'right'), 'apiImplementations');
      if (!condition(ctx, write) || implementations?.type !== 'object' ||
          children(implementations).some(n => n.type === 'spread_element')) continue;
      for (const item of children(implementations)) {
        const key = field(item, 'key') ?? field(item, 'name');
        if (!key || !functions.includes((field(item, 'value') ?? item).type)) continue;
        const name = string(key) ?? key.text;
        if (!/^[\w$-]+$/.test(name) || !member(implementations, name) ||
          /^(navigateTo|redirectTo|navigateBack|switchTab|reLaunch|setTitle|getEnv)$/.test(name)) continue;
        const target = left.text + '.apiImplementations.' + name;
        if (writes.some(other => {
          const lhs = field(other, 'left')?.text;
          return other.id !== write.id && lhs && (target === lhs || target.startsWith(lhs + '.') || lhs.startsWith(left.text + '.apiImplementations['));
        })) continue;
        methods.set(name, at(key));
      }
    }
  });
  return result;
}

export function connectScenarios(ctx: Analysis): void {
  const routes = ctx.edges.filter(e => e.kind === 'routes_to');
  const events = new Map<string, Binding[]>();
  for (const b of ctx.bindings.values()) if (b.kind === 'event') {
    const key = b.key.slice(0, b.key.lastIndexOf('#')) + '#$component';
    if (!events.has(key)) events.set(key, []);
    events.get(key)!.push(b);
  }
  if ((ctx.profile.mode ?? 'wx') === 'wx') for (const [file, script] of ctx.sources) {
    if (!isTestPath(file) || !/mpxjs\/(?:miniprogram-simulate|e2e)|miniprogram-automator|\.mpx\b/.test(script)) continue;
    const unit = isolated(file, script);
    ctx.parse(unit, root => tests(ctx, unit, root, events, routes));
  }
  const cache = new Map<string, Sender[]>();
  for (const unit of ctx.units.values()) {
    if (!unit.template.includes('web-view') || unit.components.has('web-view')) continue;
    const component = unit.members.get('$component')!;
    const hosts = new Set([unit]);
    for (const route of routes) {
      if (route.dst !== component) continue;
      const host = ctx.units.get(route.src.split('#')[0]!);
      if (host) hosts.add(host);
    }
    const handlers = [...hosts].flatMap(host => hostHandlers(ctx, host).map(methods => ({ host, methods })));
    for (const tag of templateTags(ctx, unit)) {
      if (tag.name !== 'web-view' || tag.attrs.some(a => a.name === 'mpxTagName')) continue;
      const attrs = tag.attrs.filter(a => a.name === 'src');
      const source = attrs.length === 1 ? attrs[0]!.value : '';
      const site = templateSites(unit)(tag.offset);
      const container = component + ':' + marker(site);
      const document = local(ctx, site.path, source);
      const receivers = listeners(events.get(component) ?? [], unit, tag, 'message');
      for (const receiver of receivers) {
        receiver.container = container;
        receiver.bridgeSource = !source || source.includes('{{') ? 'dynamic'
          : /^(?:\/\/|[a-z][\w+.-]*:)/i.test(source.trim()) ? 'external' : document ? 'local' : 'unresolved';
      }
      if (!document || !/\.html?$/i.test(document)) continue;
      if (!cache.has(document)) cache.set(document, senders(ctx, document));
      for (const [i, sender] of cache.get(document)!.entries()) {
        const { api, channel, site: location } = sender;
        const src = ctx.bind(unit, '@bridge:' + tag.offset + ':' + i + ':' + (channel ?? '?'), 'bridge_sender', location);
        Object.assign(ctx.bindings.get(src)!, { document, container });
        let dst: string | undefined;
        if (channel === 'postMessage') {
          if (receivers.length === 1 && (!api.endsWith('.invoke') || ctx.profile.mode === 'web' || rn(ctx.profile.mode ?? '')))
            dst = receivers[0]!.key;
        } else if (channel && handlers.length === 1) {
          const { host, methods } = handlers[0]!;
          const impl = methods.get(channel);
          if (impl) dst = ctx.bind(host, '@bridge_handler:' + channel, 'bridge_handler', impl);
        }
        if (dst) ctx.edges.push({ ...location, src, dst, kind: 'bridges', deferred: true, api, channel, container, document, page: unit.path });
        else ctx.issue('unresolved_bridge', location);
      }
    }
  }
}
