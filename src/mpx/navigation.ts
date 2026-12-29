import { posix as path } from 'path';
import { optionMember, scriptOwner } from './script';
import { isActive } from './template';
import { argsOf, argumentsFor, children, field, functions, marker, prop, staticCalls, string,
  type Call, type Expression, type RequestEvidence } from './static-calls';
import type { Analysis, Binding, Site, Unit } from './types';
import type { Node } from 'web-tree-sitter';

interface Page {
  app: Unit;
  path: string;
  component: string;
  route: Binding;
  output?: boolean;
  ambiguous?: boolean;
}
interface Jump extends Call {
  operation: string;
  value: Expression;
}

// Only a registered source page can gain an additional output route. A
// second build map, another mode or another mount is not evidence of a URL.
function outputs(ctx: Analysis, pages: Page[]) {
  const maps = ['outputMap.json', ...['dist', 'build'].map(dir => dir + '/' + (ctx.profile.mode ?? 'wx') + '/outputMap.json')]
    .filter(f => ctx.sources.has(f));
  if (!maps.length) return;
  const file = maps[0]!;
  const site = { path: file, line: 1, column: 0 };
  if (maps.length > 1) { ctx.issue('ambiguous_output_map', site); return; }
  const content = ctx.sources.get(file)!;
  let entries: unknown;
  try { entries = JSON.parse(content)?.outputPathMap; }
  catch { ctx.issue('invalid_output_map', site); return; }
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) { ctx.issue('invalid_output_map', site); return; }
  for (const [source, value] of Object.entries(entries)) {
    if (typeof value !== 'string' || !value || /[:?#\\]|(?:^|\/)\.\.(?:\/|$)/.test(value)) continue;
    const matches = pages.filter(p => !p.output && p.path === source);
    if (!matches.length) continue;
    if (matches.length > 1 || matches[0]!.ambiguous) { ctx.issue('ambiguous_output_source', site); continue; }
    const page = matches[0]!;
    const url = '/' + value.replace(/^\//, '');
    if (page.route.name === url) continue;
    const offset = Math.max(0, content.indexOf(JSON.stringify(source)));
    const location = { path: file, line: content.slice(0, offset).split('\n').length, column: offset - content.lastIndexOf('\n', offset) - 1 };
    const key = ctx.bind(page.app, url, 'route', location);
    ctx.link(key, page.component, 'routes_to', location);
    pages.push({ ...page, route: ctx.bindings.get(key)!, output: true });
  }
}

// The path must be literal. Query values, including secrets, are never
// materialized in the returned evidence. A NUL marks an unknown interpolation.
function queryInfo(text: string): RequestEvidence {
  const keys = new Set<string>(), dynamic = new Set<string>();
  let incomplete = false;
  for (const part of text.split('&')) {
    if (!part) continue;
    const key = part.split('=')[0]!;
    if (!key || key.includes('\0')) { incomplete = true; continue; }
    keys.add(key);
    if (part.includes('\0')) dynamic.add(key);
  }
  return { queryKeys: [...keys].sort(), dynamicQueryKeys: [...dynamic].sort(), queryIncomplete: incomplete };
}

function loadReads(ctx: Analysis, unit: Unit, hook: Binding): Record<string, Site> {
  const reads: Record<string, Site> = Object.create(null);
  ctx.parse(unit, root => {
    const { at, lookup } = staticCalls(ctx, unit, root);
    for (const fn of root.descendantsOfType(functions)) {
      if (scriptOwner(ctx, unit, fn) !== hook.key) continue;
      const param = field(fn, 'parameter') ?? children(field(fn, 'parameters'))[0];
      if (!param) continue;
      const pattern = field(param, 'pattern') ?? param;
      if (pattern.type === 'object_pattern') {
        for (const item of children(pattern)) {
          const key = field(item, 'key') ?? item;
          if (['property_identifier', 'shorthand_property_identifier_pattern'].includes(key.type)) reads[key.text] = at(key);
        }
      } else {
        for (const read of fn.descendantsOfType('member_expression')) {
          const obj = field(read, 'object');
          const key = prop(read);
          if (obj && key && lookup(obj)?.id === param.id && obj.text === pattern.text && !reads[key]) reads[key] = at(read);
        }
      }
      return;
    }
  });
  return reads;
}

function resolveImports(ctx: Analysis, unit: Unit, root: Node, app: Unit | undefined, pages: Page[]) {
  const result = new Map<string, string>();
  for (const statement of children(root)) {
    if (statement.type !== 'import_statement') continue;
    const spec = string(field(statement, 'source'));
    const local = children(children(statement).find(c => c.type === 'import_clause') ?? null).find(c => c.type === 'identifier');
    if (!spec || !local || !new URLSearchParams(spec.split('?')[1]).has('resolve')) continue;
    const site = { path: unit.scriptPath ?? unit.path, line: statement.startPosition.row + 1, column: statement.startPosition.column };
    const file = ctx.resolve(site.path, spec, 'page');
    const candidates = pages.filter(p => p.app === app && p.path === file);
    const logical = candidates.filter(p => !p.output);
    if (logical.length !== 1 || logical[0]!.ambiguous) {
      ctx.issue(logical.length ? 'ambiguous_resolve' : 'unresolved_resolve', site);
      continue;
    }
    const target = candidates.find(p => p.output) ?? logical[0]!;
    result.set(local.text, target.route.name);
    const src = unit.members.get('$component') ?? ctx.bind(unit, '@module', 'module', site);
    ctx.edges.push({ ...site, src, dst: target.route.key, kind: 'resolves', route: target.route.name });
  }
  return result;
}

function gather(ctx: Analysis, unit: Unit, root: Node, app: Unit | undefined, pages: Page[], jumps: Jump[], incoming: Map<string, Call[]>) {
  const resolved = resolveImports(ctx, unit, root, app, pages);
  const { at, calls, changed, lookup, recordCaller, expression, imported } = staticCalls(ctx, unit, root, resolved);
  for (const call of calls) {
    const callee = field(call, 'function');
    if (!callee || callee.hasError) continue;
    const owner = scriptOwner(ctx, unit, call);
    if (!owner || !isActive(ctx, call) || changed(callee)) continue;
    let fn: Node | undefined;
    for (let p = call.parent; p; p = p.parent) if (functions.includes(p.type)) { fn = p; break; }
    const receiver = field(callee, 'object');
    const operation = prop(callee);
    const entry: Call = { unit, site: at(call), owner, args: [] };
    if (!receiver || !operation || !/^(?:navigateTo|redirectTo|reLaunch|switchTab|navigateBack)$/.test(operation)) {
      recordCaller(callee, entry, incoming, fn);
      continue;
    }
    if (!imported(receiver, '@mpxjs/core', 'default') &&
      (!/^(wx|my|tt|swan|qq|dd)$/.test(receiver.text) || lookup(receiver) || unit.imports.has(receiver.text))) continue;
    if (operation === 'navigateBack') { ctx.issue('dynamic_navigation', entry.site); continue; }
    jumps.push({ ...entry, operation, value: expression(argsOf(call)[0], fn) });
  }
}

export function connectNavigation(ctx: Analysis): void {
  const apps = [...ctx.units.values()].filter(u => /(?:^|\/)app\.mpx$/.test(u.path));
  const mounted = new Set(apps.flatMap(u => [...(u.packages?.values() ?? [])]));
  const roots = apps.filter(a => !mounted.has(a.path)).sort((a, b) => b.path.length - a.path.length);
  const appFor = (unit: Unit) => roots.find(a => unit.path.startsWith(a.path.slice(0, -7)));
  const tabs = new Set(ctx.edges.filter(e => e.kind === 'tab').map(e => e.dst));
  const unknownTabs = new Set(ctx.edges.filter(e => e.kind === 'unknown_tab').map(e => e.dst));
  const pages: Page[] = [];
  for (const edge of ctx.edges) {
    if (edge.kind !== 'routes_to') continue;
    const route = ctx.bindings.get(edge.src);
    const binding = ctx.bindings.get(edge.dst);
    const owner = ctx.units.get(edge.src.split('#')[0]!);
    const app = owner && appFor(owner);
    if (route && binding && app) {
      // A single source can occur twice in the same application's packages.
      // The scan may have only one physical unit for both mounts.
      const mounts = [...(app.packages?.values() ?? [])].filter(file => file === owner?.path);
      pages.push({ app, path: binding.path, component: edge.dst, route, ambiguous: mounts.length > 1 && !owner?.mount });
    }
  }
  // A registered page can be written with createComponent. Only its
  // top-level onLoad is a page hook, never methods.onLoad or a getter.
  for (const page of pages) {
    const unit = ctx.units.get(page.component.split('#')[0]!);
    const key = unit && optionMember(unit, 'onLoad');
    const method = key && ctx.bindings.get(key);
    if (method && method.kind === 'method') {
      method.kind = 'lifecycle';
      method.lifecycle = { owner: 'page', registration: 'options', trigger: 'onLoad' };
      ctx.link(page.component, method.key, 'registers', { path: method.path, line: method.line, column: method.column });
    }
  }
  outputs(ctx, pages);
  const incoming = new Map<string, Call[]>();
  const jumps: Jump[] = [];
  const sources = new Set<string>();
  for (const u of ctx.units.values()) {
    if (/\b(?:navigateTo|redirectTo|reLaunch|switchTab|navigateBack)\b|[?&]resolve\b/.test(u.script)) sources.add(u.path);
  }
  for (let i = 0; i < 4; i++) {
    const add = [...ctx.units.values()].filter(u => !sources.has(u.path) && [...u.imports.values()].some(dep => sources.has(dep.path)));
    if (!add.length) break;
    for (const u of add) sources.add(u.path);
  }
  for (const unit of ctx.units.values()) if (sources.has(unit.path)) {
    ctx.parse(unit, root => gather(ctx, unit, root, appFor(unit), pages, jumps, incoming));
  }
  const hooks = [...ctx.bindings.values()].filter(n => n.lifecycle?.trigger === 'onLoad');
  const cache = new Map<string, Record<string, Site>>();
  for (const jump of jumps) {
    let remaining = 1024;
    function visit(chain: Call[]) {
      const { owner, unit, site } = chain.at(-1) ?? jump;
      const opts = jump.value(argumentsFor(chain));
      const url = typeof opts === 'object' && opts?.url;
      const [literal, query] = url ? url.split('?') : [];
      if (!literal || literal.includes('\0') || !unit.members.has('$component')) {
        const callers = incoming.get(owner);
        if (callers?.length) {
          if (chain.length >= 4 || remaining < callers.length) { ctx.issue('navigation_forwarding_limit', site); return; }
          remaining -= callers.length;
          for (const caller of callers) visit([...chain, caller]);
        } else ctx.issue('dynamic_navigation', site);
        return;
      }
      const app = appFor(unit);
      const active = pages.filter(p => p.app === app);
      const current = active.filter(p => !p.output && p.component === unit.members.get('$component'));
      const name = literal.startsWith('/') ? literal : current.length === 1 ?
        path.join(path.dirname(current[0]!.route.name), literal) : undefined;
      const candidates = active.filter(p => p.route.name === name);
      const dest = candidates[0];
      if (!dest || dest.ambiguous || candidates.length !== 1) { ctx.issue('unresolved_navigation', site); return; }
      const tab = jump.operation === 'switchTab';
      if (tab && !tabs.has(dest.route.key)) {
        ctx.issue(unknownTabs.has(dest.route.key) ? 'unresolved_tab_navigation' : 'invalid_tab_navigation', site);
        return;
      }
      const details = { ...queryInfo(query ?? ''), route: name, navigationSite: jump.site, deferred: true };
      const usage = marker(site);
      ctx.link(owner, dest.component, 'navigates', site, usage);
      Object.assign(ctx.edges.at(-1)!, details);
      if (tab) return;
      const target = ctx.units.get(dest.component.split('#')[0]!);
      if (!target) return;
      for (const hook of hooks) {
        if (hook.key.split('#')[0] !== dest.component.split('#')[0]) continue;
        const reads = cache.get(hook.key) ?? loadReads(ctx, target, hook);
        cache.set(hook.key, reads);
        const queryReads = Object.fromEntries(Object.entries(reads).filter(([name]) => details.queryKeys?.includes(name)));
        ctx.link(owner, hook.key, 'initializes', site, usage);
        Object.assign(ctx.edges.at(-1)!, details, { queryReads });
      }
    }
    visit([]);
  }
}
