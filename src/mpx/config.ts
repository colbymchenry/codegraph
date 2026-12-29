import type { Node } from 'web-tree-sitter';
import { registerExtension, scopeDependencies, templateTags } from './template';
import type { Analysis, Site, Unit } from './types';

type Scalar = string | boolean | number | null;
export interface Value {
  site: Site;
  scalar?: Scalar;
  fields?: Map<string, Value>;
  items?: Value[];
  factory?: (arg: Value | undefined) => Value;
  // Unknown keys in a spread can replace earlier entries even after the
  // spread has passed through another local variable.
  partial?: boolean;
}
type Scope = Map<string, Value>;

function parts(node: Node): Node[] {
  return node.namedChildren.filter(n => n.type !== 'comment');
}

export function text(value?: Value): string | undefined {
  return typeof value?.scalar === 'string' ? value.scalar : undefined;
}

function merge(target: Value, source: Value): void {
  if (!target.fields || target === source) return;
  if (!source.fields || source.partial) {
    target.fields.clear();
    target.partial = true;
  }
  for (const [key, value] of source.fields ?? []) target.fields.set(key, value);
}

function singleStatement(node: Node): Node | undefined {
  if (node.type !== 'statement_block') return node;
  const statements = parts(node);
  return statements.length === 1 ? statements[0] : undefined;
}

function simpleAppend(node: Node): boolean {
  const call = node.type === 'expression_statement' && parts(node)[0];
  if (!call || call.type !== 'call_expression') return false;
  const method = call.childForFieldName('function');
  return method?.type === 'member_expression' && method.childForFieldName('property')?.text === 'push'
    && method.childForFieldName('object')?.type === 'identifier'
    && parts(call.childForFieldName('arguments')!).every(arg => arg.type === 'string');
}

function commonItems(left: Value, right: Value): Value[] {
  const known = new Set(right.items?.map(text).filter(Boolean));
  return left.items?.filter(item => known.has(text(item))) ?? [];
}

/** Evaluate only config data. Modules are read from the snapshot, never loaded by Node. */
const configs = new WeakMap<Unit, Value | undefined>();

export function configuration(ctx: Analysis, unit: Unit): Value | undefined {
  if (!configs.has(unit)) configs.set(unit, evaluateConfig(ctx, unit));
  return configs.get(unit);
}

function evaluateConfig(ctx: Analysis, unit: Unit): Value | undefined {
  const modules = new Map<string, Value>();
  const macros = new Map(Object.entries({
    ...ctx.profile.defines, __mpx_mode__: ctx.profile.mode ?? 'wx', __mpx_env__: ctx.profile.env ?? 'test',
  }));
  let budget = 30000;
  let depth = 0;
  const incomplete = new Error('partial_config');

  function load(file: Unit, inline: boolean): Value {
    if (!inline) (unit.configInputs ??= new Set()).add(file.path);
    const cached = modules.get(file.path);
    if (cached) return cached;
    // Bound recursive module reads while the caller's parser tree is live.
    if (modules.size >= 16) throw incomplete;
    const unknown = { site: { path: file.path, line: 1, column: 0 } };
    modules.set(file.path, unknown);
    const json = inline ? !unit.configJS && !/^\s*(?:module\.exports\s*=|export\s+default|(?:const|let|var)\s)/.test(file.config)
      : file.path.endsWith('.json');
    const prefix = json ? 'export default ' : '';
    const script = prefix + (inline ? file.config : file.script);
    const input = { ...file, path: 'config.js', script };
    const scope: Scope = new Map();
    let exported: Value = unknown;

    function site(n: Node): Site {
      const { row, column } = n.startPosition;
      return { path: file.path, line: row + 1, column: row ? column : column - prefix.length };
    }

    function declare(pattern: Node, value: Value, env: Scope): void {
      if (pattern.type === 'assignment_pattern') pattern = pattern.childForFieldName('left')!;
      if (pattern.type === 'identifier') env.set(pattern.text, value);
      else if (pattern.type === 'object_pattern') {
        for (const field of parts(pattern)) {
          const key = field.childForFieldName('key')?.text ?? field.text;
          env.set(field.childForFieldName('value')?.text ?? key, value.fields?.get(key) ?? { site: site(field) });
        }
      } else throw incomplete;
    }

    // A required module's tree is released when parse returns. Retain only
    // its declaration coordinates and lexical values across module boundaries.
    function factory(n: Node, env: Scope): Value {
      const { startIndex, type } = n;
      const at = site(n);
      return { site: at, factory(arg) {
        let result: Value = { site: at };
        ctx.parse(input, root => {
          const fn = root.descendantsOfType(type).find(child => child.startIndex === startIndex);
          if (!fn) return;
          const local = new Map(env);
          const params = fn.childForFieldName('parameters');
          const param = params ? parts(params)[0] : fn.childForFieldName('parameter');
          if (params && parts(params).length > 1) throw incomplete;
          if (param) declare(param, arg ?? { site: at }, local);
          const body = fn.childForFieldName('body')!;
          result = body.type === 'statement_block' ? run(body, local) ?? result : read(body, local);
        });
        return result;
      }};
    }

    function read(n: Node, env: Scope): Value {
      if (--budget < 0 || ++depth > 80) throw incomplete;
      try {
        return expression(n, env);
      } finally {
        depth--;
      }
    }

    function expression(n: Node, env: Scope): Value {
      const at = site(n);
      const unknown = { site: at };
      const evaluate = (child: Node) => read(child, env);
      const field = (name: string) => evaluate(n.childForFieldName(name)!);
      switch (n.type) {
        case 'true': case 'false': return { site: at, scalar: n.type === 'true' };
        case 'number': return { site: at, scalar: Number(n.text) };
        case 'null': return { site: at, scalar: null };
        case 'string': return n.text.includes('\\') ? unknown : { site: at, scalar: n.text.slice(1, -1) };
        case 'template_string': {
          let scalar = '';
          for (const part of parts(n)) {
            if (part.type === 'string_fragment') scalar += part.text;
            else if (part.type === 'template_substitution') {
              const value = evaluate(parts(part)[0]!).scalar;
              if (value === undefined) return unknown;
              scalar += String(value);
            } else return unknown;
          }
          return { site: at, scalar };
        }
        case 'parenthesized_expression': return evaluate(parts(n)[0]!);
        case 'identifier': case 'shorthand_property_identifier':
          return env.get(n.text) ?? { site: at, scalar: macros.get(n.text) };
        case 'function_expression': case 'arrow_function': return factory(n, env);
        case 'member_expression': return field('object').fields?.get(n.childForFieldName('property')!.text) ?? unknown;
        case 'object': {
          const result: Value = { site: at, fields: new Map() };
          const explicit = new Set<string>();
          for (const item of parts(n)) {
            if (item.type === 'spread_element') {
              merge(result, evaluate(parts(item)[0]!));
              continue;
            }
            const key = item.childForFieldName('key') ?? item;
            const name = key.type === 'property_identifier' || key.type === 'shorthand_property_identifier'
              ? key.text : key.type === 'string' ? text(evaluate(key)) : undefined;
            if (!name) {
              merge(result, unknown);
              continue;
            }
            const value = evaluate(item.childForFieldName('value') ?? item);
            result.fields!.set(name, explicit.has(name) ? unknown : value);
            explicit.add(name);
          }
          return result;
        }
        case 'array': {
          const items: Value[] = [];
          for (const child of parts(n)) {
            if (child.type === 'spread_element') {
              const list = evaluate(parts(child)[0]!).items;
              if (!list) ctx.issue('partial_config', site(child));
              else for (const item of list) items.push(item);
            } else items.push(evaluate(child));
            if (items.length > 30000) throw incomplete;
          }
          return { site: at, items };
        }
        case 'unary_expression': {
          const arg = field('argument');
          const op = n.firstChild?.text;
          if (op === 'typeof' && arg.factory) return { site: at, scalar: 'function' };
          if (op === 'typeof' && arg.fields) return { site: at, scalar: 'object' };
          if (op === '!' && arg.scalar !== undefined) return { site: at, scalar: !arg.scalar };
          return unknown;
        }
        case 'binary_expression': {
          const op = n.childForFieldName('operator')?.text;
          const left = field('left').scalar;
          if (left === undefined) {
            if (n.descendantsOfType(['assignment_expression', 'call_expression']).length) throw incomplete;
            return unknown;
          }
          if (op === '&&' || op === '||') return Boolean(left) === (op === '&&') ? field('right') : { site: at, scalar: left };
          const right = field('right').scalar;
          if (right === undefined) return unknown;
          if (op === '===' || op === '!==') return { site: at, scalar: (left === right) === (op === '===') };
          if (op === '+' && typeof left === 'string') return { site: at, scalar: left + String(right) };
          return unknown;
        }
        case 'ternary_expression': {
          const condition = field('condition').scalar;
          if (condition !== undefined) return field(condition ? 'consequence' : 'alternative');
          ctx.issue('partial_config', at);
          if (n.descendantsOfType(['call_expression', 'assignment_expression']).length) throw incomplete;
          const a = field('consequence'), b = field('alternative');
          return a.items && b.items ? { site: at, items: commonItems(a, b) } : unknown;
        }
        case 'call_expression': {
          const callee = n.childForFieldName('function')!;
          const args = parts(n.childForFieldName('arguments')!).map(evaluate);
          if (callee.text === 'require' && !env.has('require')) {
            const spec = text(args[0]);
            const path = spec && ctx.resolve(file.path, spec, 'script');
            const dep = path && ctx.units.get(path);
            return dep ? load(dep, false) : unknown;
          }
          if (callee.text === 'Object.assign' && !env.has('Object') && args[0]?.fields) {
            for (const source of args.slice(1)) merge(args[0], source);
            return args[0];
          }
          if (callee.type === 'member_expression' && callee.childForFieldName('property')?.text === 'push') {
            const dest = evaluate(callee.childForFieldName('object')!);
            if (dest.items) {
              for (const arg of args) dest.items.push(arg);
              return { site: at, scalar: dest.items.length };
            }
          }
          const fn = evaluate(callee).factory;
          if (fn) return fn(args[0]);
          if (args.some(a => a.fields || a.items) || callee.type === 'member_expression') throw incomplete;
          return unknown;
        }
        case 'assignment_expression': {
          const target = n.childForFieldName('left')!;
          const value = field('right');
          if (target.text === 'module.exports' && !env.has('module')) exported = value;
          else if (target.type === 'identifier' && env.has(target.text)) env.set(target.text, value);
          else if (target.type === 'member_expression' || target.type === 'subscript_expression') {
            const parent = evaluate(target.childForFieldName('object')!);
            if (!parent.fields) throw incomplete;
            const property = target.childForFieldName('property')?.text
              ?? text(evaluate(target.childForFieldName('index')!));
            if (property) parent.fields.set(property, value);
            else merge(parent, unknown);
          } else throw incomplete;
          return value;
        }
        default: return unknown;
      }
    }

    function sequence(nodes: Node[], env: Scope): Value | undefined {
      for (const [i, stmt] of nodes.entries()) {
        // An optional early return followed by another return contributes
        // only the paths both branches have in common.
        if (stmt.type === 'if_statement' && !stmt.childForFieldName('alternative')
          && i === nodes.length - 2 && nodes[i + 1]?.type === 'return_statement') {
          const then = singleStatement(stmt.childForFieldName('consequence')!);
          if (then?.type === 'return_statement') {
            const condition = read(stmt.childForFieldName('condition')!, env).scalar;
            const next = nodes[i + 1]!;
            if (condition !== undefined) return run(condition ? then : next, env);
            ctx.issue('partial_config', site(stmt));
            if ([then, next].some(r => r.descendantsOfType(['call_expression', 'assignment_expression']).length)) throw incomplete;
            const left = run(then, env), right = run(next, env);
            if (!left?.items || !right?.items) throw incomplete;
            return { site: site(stmt), items: commonItems(left, right) };
          }
        }
        const result = run(stmt, env);
        if (result) return result;
      }
      return undefined;
    }

    function run(n: Node, env: Scope): Value | undefined {
      if (--budget < 0 || ++depth > 80) throw incomplete;
      try {
        return statement(n, env);
      } finally {
        depth--;
      }
    }

    function statement(n: Node, env: Scope): Value | undefined {
      switch (n.type) {
        case 'program': case 'else_clause': return sequence(parts(n), env);
        case 'statement_block': {
          const local = new Map(env);
          const names = new Set<string>();
          for (const stmt of parts(n)) {
            if (stmt.type !== 'lexical_declaration') continue;
            for (const decl of parts(stmt)) {
              const pattern = decl.childForFieldName('name')!;
              if (pattern.type !== 'identifier') throw incomplete;
              names.add(pattern.text);
              local.set(pattern.text, { site: site(pattern) });
            }
          }
          const result = sequence(parts(n), local);
          for (const key of env.keys()) if (!names.has(key)) env.set(key, local.get(key)!);
          return result;
        }
        case 'lexical_declaration': case 'variable_declaration':
          for (const decl of parts(n)) {
            const value = decl.childForFieldName('value');
            declare(decl.childForFieldName('name')!, value ? read(value, env) : { site: site(decl) }, env);
          }
          break;
        case 'function_declaration':
          env.set(n.childForFieldName('name')!.text, factory(n, env));
          break;
        case 'expression_statement': {
          const expr = parts(n)[0]!;
          if (!['assignment_expression', 'call_expression', 'string'].includes(expr.type)) throw incomplete;
          read(expr, env);
          break;
        }
        case 'if_statement': {
          const condition = read(n.childForFieldName('condition')!, env).scalar;
          if (condition === undefined) {
            ctx.issue('partial_config', site(n));
            // A conditional append doesn't invalidate earlier array members.
            const then = singleStatement(n.childForFieldName('consequence')!);
            if (!then || n.childForFieldName('alternative') || !simpleAppend(then)) throw incomplete;
          } else {
            const branch = n.childForFieldName(condition ? 'consequence' : 'alternative');
            if (branch) return run(branch, env);
          }
          break;
        }
        case 'export_statement':
          if (!n.childForFieldName('value')) throw incomplete;
          exported = read(n.childForFieldName('value')!, env);
          break;
        case 'return_statement': return parts(n)[0] ? read(parts(n)[0]!, env) : { site: site(n) };
        case 'empty_statement': break;
        default: throw incomplete;
      }
      return undefined;
    }

    ctx.parse(input, root => {
      if (root.hasError) throw incomplete;
      run(root, scope);
    });
    modules.set(file.path, exported);
    return exported;
  }

  try {
    return load(unit.configPath ? { ...unit, path: unit.configPath } : unit, true);
  } catch (error) {
    if (error !== incomplete) throw error;
    return undefined;
  }
}

/** Register only statically known destinations. Keep registrations distinct
 * from the template's actual uses and from a preload hint. */
export function readConfig(ctx: Analysis, unit: Unit): void {
  if (!unit.config.trim()) return;
  const config = configuration(ctx, unit);
  const fallback = { path: unit.configPath ?? unit.path, line: 1, column: 0 };
  if (!config?.fields) {
    ctx.issue('partial_config', config?.site ?? fallback);
    return;
  }
  const owner = unit.members.get('$component');
  const resolve = (spec: string, role: 'page' | 'component') =>
    ctx.resolve(unit.configPath ?? unit.path, spec.split('?')[0]!, role);
  const destination = (path: string) => ctx.child(unit, path)?.members.get('$component');
  function requestFlags(src: string, spec: string, at: Site): void {
    const params = new URLSearchParams(spec.split('?')[1]);
    for (const flag of ['async', 'isStyle', 'fallback', 'useLocal', 'resolve']) {
      if (!params.has(flag)) continue;
      const name = src.slice(src.indexOf('#') + 1) + '?' + flag;
      ctx.link(src, ctx.bind(unit, name, 'request_flag', at), 'request_flag', at);
    }
  }
  const components = config.fields.get('usingComponents');
  const placeholders = config.fields.get('componentPlaceholder')?.fields;
  if (config.partial || components?.partial || (components && !components.fields)) {
    ctx.issue('partial_config', components?.site ?? config.site);
  }
  for (const [tag, value] of components?.fields ?? []) {
    const spec = text(value);
    if (registerExtension(ctx, unit, tag, spec, value.site)) continue;
    if (spec?.startsWith('plugin://') && unit.components.has(tag)) continue;
    const path = spec && resolve(spec, 'component');
    if (!path) {
      ctx.issue(spec ? 'unresolved_component' : 'partial_config', value.site);
      continue;
    }
    unit.components.set(tag, path);
    const registration = ctx.bind(unit, 'usingComponents.' + tag, 'registration', value.site);
    if (owner) ctx.link(owner, registration, 'registers', value.site);
    const target = destination(path);
    const request = new URLSearchParams(spec.split('?')[1]);
    const asyncLoad = allowsPlaceholders(ctx) && (placeholders?.has(tag) || request.has('root') || request.has('async'));
    if (target) ctx.link(registration, target, asyncLoad ? 'async_component' : 'component', value.site);
    requestFlags(registration, spec, value.site);
  }

  const packages = new Map<string, string>();
  const ambiguous = new Set<string>();
  const mounts = new Map<string, { file: string; root: string; site: Site; independent: boolean }>();
  for (const entry of config.fields.get('packages')?.items ?? []) {
    const spec = text(entry);
    const query = new URLSearchParams(spec?.split('?')[1]);
    const root = query.get('root') ?? '';
    const file = spec && (spec.split('?')[0]!.endsWith('.json')
      ? ctx.resolve(unit.configPath ?? unit.path, spec, 'asset') : resolve(spec, 'page'));
    if (!file || query.getAll('root').length > 1 || /(^|\/)\.\.($|\/)|^\//.test(root)) {
      ctx.issue('unresolved_package', entry.site);
      continue;
    }
    const independent = !!root && ctx.profile.mode !== 'ali' && query.has('independent') && query.get('independent') !== 'false';
    const key = root || '@' + file;
    const prior = mounts.get(key);
    if (prior && (prior.file !== file || prior.independent !== independent)) ambiguous.add(key);
    mounts.set(key, { file, root, site: entry.site, independent });
  }
  for (const [key, { root, file, site, independent }] of mounts) {
    if (ambiguous.has(key)) { ctx.issue('ambiguous_package_scope', site); continue; }
    if (root) packages.set(root, file);
    const pkg = ctx.bind(unit, 'packages.' + key, 'package', site);
    if (owner) ctx.link(owner, pkg, 'registers', site);
    if (owner && independent) ctx.link(owner, pkg, 'independent', site);
    const target = ctx.child(unit, file, root)?.members.get('$component');
    if (target) {
      ctx.link(pkg, target, 'mounts', site);
      ctx.edges.at(-1)!.root = root;
    }
  }
  unit.packages = packages;

  const tabBar = config.fields.get('tabBar');
  if (owner && /(?:^|\/)app\.(?:mpx|js|ts)$/.test(unit.path) && (ctx.profile.mode ?? 'wx') === 'wx') {
    const custom = tabBar?.fields?.get('custom');
    if (custom?.scalar === true) {
      const target = resolve('./custom-tab-bar/index', 'component');
      const key = target && destination(target);
      if (key) ctx.link(owner, key, 'custom_tab', custom.site);
      else ctx.issue('unresolved_custom_tab', custom.site);
    }
    for (const [lib, value] of config.fields.get('useExtendedLib')?.fields ?? []) {
      if (value.scalar === true) ctx.link(owner, ctx.bind(unit, '@lib:' + lib, 'extended_lib', value.site), 'extended_lib', value.site);
    }
  }
  const tabs = tabBar?.fields?.get('list')?.items;
  const tabPages = new Set(tabs?.map(item => text(item.fields?.get('pagePath'))?.replace(/^\//, '')));
  function pages(list?: Value, root = '', independent = false): void {
    if (list && !list.items) ctx.issue('partial_config', list.site);
    for (const entry of list?.items ?? []) {
      const spec = text(entry) ?? text(entry.fields?.get('src'));
      const path = spec && resolve(root ? './' + root + '/' + spec : spec, 'page');
      if (!spec || !path) {
        ctx.issue(spec ? 'unresolved_page' : 'partial_config', entry.site);
        continue;
      }
      const logical = text(entry.fields?.get('path')) ?? spec.split('?')[0]!;
      const name = '/' + [unit.mount, root, logical.replace(/^\.?\//, '').replace(/\.mpx$/, '')].filter(Boolean).join('/');
      const route = ctx.bind(unit, name, 'route', entry.site);
      if (owner) ctx.link(owner, route, 'registers', entry.site);
      const target = destination(path);
      if (target) {
        ctx.link(route, target, 'routes_to', entry.site);
        const preload = config?.fields?.get('preloadRule')?.fields?.get(name.slice(1))?.fields;
        const names = preload?.get('packages')?.items?.map(text);
        const network = text(preload?.get('network'));
        if (names?.length && names.every((n): n is string => !!n)) {
          ctx.edges.at(-1)!.preload = { network, packages: names };
        }
      }
      const query = new URLSearchParams(spec.split('?')[1]);
      const chunk = query.get('async');
      if (target && chunk !== null && /^[\w.-]*$/.test(chunk)) {
        Object.assign(ctx.edges.at(-1)!, { loader: { async: chunk || true }, loaderMode: 'web' });
      }
      if (owner && independent) {
        ctx.link(owner, route, 'independent', entry.site);
        const binding = ctx.bindings.get(route);
        if (binding) binding.independent = true;
      }
      if (owner && tabBar) {
        if (tabPages.has(name.slice(1))) ctx.link(owner, route, 'tab', tabBar.site);
        else if (!tabs || tabPages.has(undefined)) ctx.link(owner, route, 'unknown_tab', tabBar.site);
      }
      requestFlags(route, spec, entry.site);
    }
  }
  pages(config.fields.get('pages'));
  for (const pkg of (config.fields.get('subPackages') ?? config.fields.get('subpackages'))?.items ?? []) {
    const root = text(pkg.fields?.get('root'));
    const flag = pkg.fields?.get('independent');
    if (flag && typeof flag.scalar !== 'boolean') ctx.issue('ambiguous_package_scope', flag.site);
    if (root) pages(pkg.fields?.get('pages'), root, !!flag && flag.scalar !== false);
    else ctx.issue('partial_config', pkg.site);
  }
}

const allowsPlaceholders = (ctx: Analysis) => ['wx', 'ali', 'web', 'ios', 'android'].includes(ctx.profile.mode ?? 'wx');
interface Registration {
  host?: Unit;
  inherited: Set<string>;
}
interface Discovery {
  // A physical source may be reached both as an independent package and as
  // an ordinary package. The final components must be chosen per instance.
  hosts: Map<string, Map<string, Unit | null>>;
  provisional: Map<string, Set<string>>;
}

const discoveries = new WeakMap<Analysis, Discovery>();
const registrations = new WeakMap<Unit, Registration>();

function inherit(ctx: Analysis, unit: Unit, host?: Unit): Set<string> {
  const inherited = new Set<string>();
  if (!host || unit === host) return inherited;
  const config = unit.config ? configuration(ctx, unit) : undefined;
  const fields = config?.fields;
  const local = fields?.get('usingComponents');
  // An unknown local registration can shadow a global one.
  if ((unit.config && !fields) || (config?.partial && !local) || local?.partial || (local && !local.fields)) return inherited;
  for (const [tag, path] of host.components) {
    if (unit.components.has(tag) || local?.fields?.has(tag) || fields?.get('componentGenerics')?.fields?.has(tag)) continue;
    unit.components.set(tag, path);
    inherited.add(tag);
  }
  return inherited;
}

function placeholderPath(unit: Unit, tag: string, alias: string) {
  const file = unit.components.get(alias);
  return file && file !== unit.components.get(tag) ? file : undefined;
}

/** Discover reachable globals before entry filtering. This pass never
 * decides visibility for a particular mount until the instances exist. */
export function prepareRegistrations(ctx: Analysis): void {
  const isolated = new Set(ctx.edges.filter(e => e.kind === 'independent').map(e => e.dst));
  const deps = new Map<string, { file: string; root?: string; isolated: boolean }[]>();
  const packages = new Set<string>();
  const plugins = new Set(ctx.edges.filter(e => e.kind === 'plugin_dependency').map(e => e.dst.split('#')[0]!));
  for (const edge of ctx.edges) {
    if (edge.kind !== 'routes_to' && edge.kind !== 'mounts' && edge.kind !== 'custom_tab') continue;
    const src = edge.src.split('#')[0]!;
    const dst = edge.dst.split('#')[0]!;
    if (!deps.has(src)) deps.set(src, []);
    if (edge.kind === 'mounts') packages.add(dst);
    deps.get(src)!.push({ file: dst, root: edge.root, isolated: isolated.has(edge.src) });
  }
  const state: Discovery = { hosts: new Map(), provisional: new Map() };
  discoveries.set(ctx, state);
  const apps = [...ctx.units.values()].filter(u => !packages.has(u.path) &&
    (ctx.profile.entry ? u.path === ctx.profile.entry : /(?:^|\/)app\.(?:mpx|[jt]s)$/.test(u.path)));
  for (const app of apps) {
    if (!app.components.size) continue;
    const queue = [{ file: app.path, root: '', isolated: false }];
    const seen = new Set<string>();
    for (const { file, root, isolated } of queue) {
      const unit = ctx.units.get(file);
      const key = JSON.stringify([file, root, isolated]);
      if (!unit || seen.has(key)) continue;
      seen.add(key);
      if (!state.hosts.has(file)) state.hosts.set(file, new Map());
      const values = state.hosts.get(file)!;
      const host = isolated ? null : app;
      values.set(root, values.has(root) && values.get(root) !== host ? null : host);
      if (!isolated && !state.provisional.has(file)) state.provisional.set(file, inherit(ctx, unit, app));
      for (const dep of deps.get(file) ?? []) {
        queue.push({ file: dep.file, root: dep.root ?? root, isolated: dep.isolated || (dep.root === undefined && isolated) });
      }
      for (const child of scopeDependencies(ctx, unit)) {
        queue.push({ file: child, root, isolated: isolated || plugins.has(child) });
      }
    }
  }

  if (!allowsPlaceholders(ctx)) return;
  for (const unit of ctx.units.values()) {
    if (!unit.config || !unit.template) continue;
    const owner = unit.members.get('$component');
    const aliases = configuration(ctx, unit)?.fields?.get('componentPlaceholder')?.fields;
    if (!owner || !aliases) continue;
    const used = new Set(templateTags(ctx, unit).map(tag => tag.name));
    for (const [tag, value] of aliases) {
      const alias = text(value);
      if (!alias || !used.has(tag) || !unit.components.has(tag)) continue;
      const path = placeholderPath(unit, tag, alias);
      const target = path && ctx.units.get(path)?.members.get('$component');
      if (target) ctx.link(owner, target, 'placeholder_dependency', value.site);
    }
  }
}

export function registrationDependencies(ctx: Analysis, unit: Unit, mount: string): string[] {
  const state = discoveries.get(ctx);
  const globals = state?.provisional.get(unit.path);
  if (!globals?.size || state?.hosts.get(unit.path)?.get(mount)) return scopeDependencies(ctx, unit);
  const components = new Map(unit.components);
  for (const tag of globals) components.delete(tag);
  return scopeDependencies(ctx, { ...unit, components });
}

export function applyRegistrations(ctx: Analysis): void {
  const state = discoveries.get(ctx);
  if (!state) return;
  for (const unit of ctx.units.values()) {
    for (const tag of state.provisional.get(unit.path) ?? []) unit.components.delete(tag);
    const host = state.hosts.get(unit.path)?.get(unit.mount) ?? undefined;
    registrations.set(unit, { host, inherited: inherit(ctx, unit, host) });
  }
  discoveries.delete(ctx);
}

/** A placeholder is a loading alternative, never a receiver of the actual
 * component's callbacks. Record it only at an active component use. */
export function annotateUses(ctx: Analysis): void {
  if (!allowsPlaceholders(ctx)) return;
  const owners = new Map<string, Unit>();
  for (const unit of ctx.units.values()) {
    const key = unit.members.get('$component');
    if (key) owners.set(key, unit);
  }
  for (const edge of ctx.edges) {
    if (edge.kind !== 'uses' || !edge.tag) continue;
    const unit = owners.get(edge.src);
    if (!unit) continue;
    const tag = edge.tag;
    const registration = registrations.get(unit);
    const source = registration?.inherited.has(tag) ? registration.host : unit;
    const fields = source?.config ? configuration(ctx, source)?.fields : undefined;
    const request = text(fields?.get('usingComponents')?.fields?.get(tag));
    if (!request) continue;
    const roots = new URLSearchParams(request.split('?')[1]).getAll('root');
    const local = unit.config ? configuration(ctx, unit)?.fields : undefined;
    const placeholder = local?.get('componentPlaceholder')?.fields?.get(tag)
      ?? fields?.get('componentPlaceholder')?.fields?.get(tag);
    if (roots.length === 1 && roots[0]) edge.asyncRoot = roots[0];
    if (placeholder || edge.asyncRoot) edge.condition = 'loaded';
    if (!placeholder) continue;
    const alias = text(placeholder);
    if (!alias) { ctx.issue('unresolved_placeholder', placeholder.site); continue; }
    const path = placeholderPath(unit, tag, alias);
    const dst = path && ctx.child(unit, path)?.members.get('$component');
    edge.placeholder = { ...placeholder.site, tag: alias, condition: 'loading', dst: dst || undefined };
    if (!dst && !['view', 'text'].includes(alias)) ctx.issue('unresolved_placeholder', placeholder.site);
    const key = ctx.bind(unit, 'componentPlaceholder.' + tag + '.' + alias, 'placeholder', placeholder.site);
    ctx.link(edge.src, key, 'placeholder', placeholder.site);
    if (dst) ctx.link(key, dst, 'component', placeholder.site);
  }
}
