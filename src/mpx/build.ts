import { posix as path } from 'path';
import type { Node } from 'web-tree-sitter';
import { getParser } from '../extraction/grammars';
import { argsOf, children, field, functions, string, unwrap } from './static-calls';
import type { Analysis, MpxProfile, Site } from './types';

type Origin = 'explicit' | 'inferred' | 'fallback';
export interface BuildEvidence {
  config?: string;
  conflicts?: string[];
  unresolved?: boolean;
  dynamic?: string[];
  missingDefines?: string[];
  srcMode?: string;
  webEntries?: (Site & { role: 'client' | 'server'; entry: string })[];
  sources: { mode: Origin; env: Origin; defines: Record<string, Origin> };
}
const configs = ['vue.config.js', 'webpack.config.js', 'webpack.config.cjs', 'build/webpack.base.conf.js', 'mpx.config.js'];

function empty(): BuildEvidence {
  return { sources: { mode: 'fallback', env: 'fallback', defines: {} } };
}

export function recordMissing(ctx: Analysis, name: string): void {
  const build = ctx.profile.build ??= empty();
  const missing = build.missingDefines ??= [];
  if (!missing.includes(name)) missing.push(name);
}

// These files are input data. Follow a single exported object and verified
// imports only, never load the config into Node or evaluate its callbacks.
export function exportedObject(root: Node) {
  const modules = new Map<string, string>();
  if (root.hasError) return;
  const plugins = new Set<string>(), wrappers = new Set<string>();
  const constants = new Map<string, Node>();
  const exported: Node[] = [];
  for (const statement of children(root)) {
    // A local require/module does not prove CommonJS module identity.
    if (['require', 'module'].includes(field(statement, 'name')?.text ?? '') ||
        children(statement).some(item => item.type === 'variable_declarator' &&
          ['require', 'module'].includes(field(item, 'name')?.text ?? ''))) return;
    if (statement.type === 'import_statement') {
      const module = string(field(statement, 'source'));
      const clause = children(statement).find(n => n.type === 'import_clause');
      if (module && clause?.firstNamedChild?.type === 'identifier') modules.set(clause.firstNamedChild.text, module);
      if (module === '@mpxjs/webpack-plugin' && clause?.firstNamedChild?.type === 'identifier')
        plugins.add(clause.firstNamedChild.text);
      if (module === '@vue/cli-service') for (const spec of clause?.descendantsOfType('import_specifier') ?? []) {
        if (field(spec, 'name')?.text === 'defineConfig') wrappers.add(field(spec, 'alias')?.text ?? 'defineConfig');
      }
    }
    if (statement.type === 'lexical_declaration' && statement.firstChild?.text === 'const') {
      for (const item of children(statement)) {
        const name = field(item, 'name'), value = field(item, 'value');
        if (!name || !value) continue;
        constants.set(name.text, value);
        if (value.type !== 'call_expression' || field(value, 'function')?.text !== 'require') continue;
        const module = string(argsOf(value)[0] ?? null);
        if (module && name.type === 'identifier') modules.set(name.text, module);
        if (module === '@mpxjs/webpack-plugin' && name.type === 'identifier') plugins.add(name.text);
        if (module === '@vue/cli-service' && name.type === 'object_pattern') {
          for (const key of children(name)) if ((field(key, 'key') ?? key).text === 'defineConfig')
            wrappers.add((field(key, 'value') ?? key).text);
        }
      }
    }
    const expr = statement.firstNamedChild;
    if (statement.type === 'expression_statement' && expr && field(expr, 'left')?.text === 'module.exports') {
      const value = field(expr, 'right');
      if (value) exported.push(value);
    }
    if (statement.type === 'export_statement' && statement.children.some(n => n.type === 'default')) {
      const value = field(statement, 'value');
      if (value) exported.push(value);
    }
  }
  if (exported.length !== 1 || modules.has('require') || modules.has('module')) return;
  const writes = new Set<string>();
  for (const node of root.descendantsOfType(['assignment_expression', 'augmented_assignment_expression', 'update_expression', 'call_expression'])) {
    const lhs = field(node, 'left') ?? field(node, 'argument');
    if (lhs && !(lhs.text === 'module.exports' && field(node, 'right')?.id === exported[0]!.id))
      writes.add(lhs.text.split(/[.[]/)[0]!);
    const callee = field(node, 'function')?.text ?? '';
    if (node.type === 'call_expression' && !wrappers.has(callee) && modules.get(callee) !== 'webpack-merge') {
      for (const arg of argsOf(node)) if (arg.type === 'identifier' || arg.type === 'member_expression')
        writes.add(arg.text.split('.')[0]!);
    }
  }
  // Writes to const aliases also invalidate their original configuration.
  for (const name of writes) {
    const alias = constants.get(name);
    if (alias?.type === 'identifier' || alias?.type === 'member_expression') writes.add(alias.text.split('.')[0]!);
  }
  if (writes.has('module') || [...modules.keys(), ...wrappers].some(name => writes.has(name))) return;
  let uncertain = false;
  function resolve(value: Node): Node {
    let current = unwrap(value);
    const seen = new Set<string>();
    while ((current.type === 'identifier' || current.type === 'shorthand_property_identifier') && constants.has(current.text)) {
      if (writes.has(current.text) || seen.has(current.text)) { uncertain = true; break; }
      seen.add(current.text);
      current = unwrap(constants.get(current.text)!);
    }
    return current;
  }
  function fields(value?: Node) {
    const result = new Map<string, Node>();
    if (!value) return result;
    const obj = resolve(value);
    if (obj.type !== 'object') { uncertain = true; return result; }
    for (const child of children(obj)) {
      const key = field(child, 'key') ?? field(child, 'name') ?? (child.type === 'shorthand_property_identifier' ? child : null);
      if (!key || key.type === 'computed_property_name') { uncertain = true; continue; }
      result.set(string(key) ?? key.text, field(child, 'value') ?? child);
    }
    return result;
  }
  let config = resolve(exported[0]!);
  if (config.type === 'call_expression' && wrappers.has(field(config, 'function')?.text ?? '') && argsOf(config).length === 1)
    config = resolve(argsOf(config)[0]!);
  if (functions.includes(config.type)) {
    const params = field(config, 'parameters') ?? field(config, 'parameter');
    if (params && [params, ...params.descendantsOfType('identifier')].some(n =>
        constants.has(n.text) || modules.has(n.text))) return;
    const body = field(config, 'body');
    if (!body) return;
    if (body.type !== 'statement_block') config = unwrap(body);
    else {
      const statements = children(body);
      const obj = statements[0]?.firstNamedChild;
      if (statements.length !== 1 || statements[0]?.type !== 'return_statement' || !obj) return;
      config = resolve(obj);
    }
  }
  return { config, modules, plugins, fields, resolve, uncertain: () => uncertain };
}

function inspect(root: Node, file: string, build: BuildEvidence): MpxProfile | undefined {
  const parsed = exportedObject(root);
  if (!parsed) return;
  const { config, fields, resolve, plugins, uncertain } = parsed;
  let webpack = fields(config);
  let options: Node | undefined;
  if (file.endsWith('vue.config.js')) {
    if (webpack.has('chainWebpack')) return;
    options = fields(fields(webpack.get('pluginOptions')).get('mpx')).get('plugin');
    const configure = webpack.get('configureWebpack');
    webpack = configure?.type === 'method_definition' && !children(field(configure, 'body')).length
      ? new Map() : fields(configure);
  } else if (file.endsWith('mpx.config.js')) options = fields(fields(webpack.get('pluginOptions')).get('mpx')).get('plugin') ?? config;
  const list = webpack.get('plugins');
  if (list) {
    const items = resolve(list);
    if (items.type !== 'array') return;
    for (const instance of children(items)) {
      if (instance.type !== 'new_expression') return;
      if (!plugins.has(field(instance, 'constructor')?.text ?? '')) continue;
      const args = argsOf(instance);
      if (args.length > 1 || options) return;
      options = args[0];
    }
  }
  const values = fields(options);
  const inferred: MpxProfile = {};
  const dynamic: string[] = [];
  for (const key of ['mode', 'env', 'srcMode'] as const) {
    const node = values.get(key);
    if (!node) continue;
    const value = string(resolve(node));
    if (!value || !/^[\w-]+$/.test(value)) dynamic.push(key);
    else if (key === 'srcMode') build.srcMode = value;
    else inferred[key] = value;
  }
  for (const [name, raw] of fields(values.get('defs'))) {
    if (!/^__\w+__$/.test(name) || name === '__mpx_mode__' || name === '__mpx_env__') continue;
    const node = resolve(raw);
    const value = node.type === 'true' || node.type === 'false' ? node.type === 'true'
      : node.type === 'number' && Number.isFinite(Number(node.text)) ? Number(node.text) : string(node);
    if (value === undefined) dynamic.push(name);
    else (inferred.defines ??= {})[name] = value;
  }
  if (uncertain()) { delete build.srcMode; return; }
  if (dynamic.length) build.dynamic = dynamic;
  return inferred;
}

export function inferBuild(sources: Map<string, string>, explicit?: MpxProfile): MpxProfile[] | undefined {
  let root = explicit?.entry ? path.dirname(explicit.entry) : '.';
  while (root !== path.dirname(root) && !sources.has(path.join(root, 'package.json')) &&
    !configs.some(file => sources.has(path.join(root, file)))) root = path.dirname(root);
  const files = configs.map(file => path.join(root, file)).filter(file => sources.has(file));
  if (!files.length && !explicit) return;
  const build = empty();
  let inferred: MpxProfile = {};
  if (files.length > 1) {
    build.conflicts = files;
    build.unresolved = true;
  } else if (files.length) {
    const file = files[0]!;
    build.config = file;
    const tree = getParser('javascript')?.parse(sources.get(file)!);
    try {
      const result = tree && inspect(tree.rootNode, file, build);
      if (!result) build.unresolved = true;
      else inferred = result;
    } finally {
      tree?.delete();
    }
  }
  const profile: MpxProfile = { ...explicit, build };
  for (const key of ['mode', 'env'] as const) {
    profile[key] = explicit?.[key] ?? inferred[key] ?? (key === 'mode' ? 'wx' : 'test');
    build.sources[key] = explicit?.[key] ? 'explicit' : inferred[key] ? 'inferred' : 'fallback';
  }
  if (inferred.defines || explicit?.defines) {
    profile.defines = { ...inferred.defines, ...explicit?.defines };
    for (const key of Object.keys(profile.defines))
      build.sources.defines[key] = Object.hasOwn(explicit?.defines ?? {}, key) ? 'explicit' : 'inferred';
  }
  return [profile];
}

type Render = 'server' | 'client';
const renderHooks: Record<string, Render | 'both'> = {
  onAppInit: 'both', onSSRAppCreated: 'server', serverPrefetch: 'server',
  onServerPrefetch: 'server', onMounted: 'client', onUpdated: 'client',
};

// A merge can supply the entry through either operand. Do not ignore an
// unknown operand, an earlier entry or a context that changes relative paths.
function renderEntries(root: Node) {
  const parsed = exportedObject(root);
  if (!parsed) return;
  const { config, modules, fields, resolve, uncertain } = parsed;
  const merge = config.type === 'call_expression' && modules.get(field(config, 'function')?.text ?? '') === 'webpack-merge';
  const roles = new Set<Render>();
  const entries = new Map<string, Node>();
  for (const obj of merge ? argsOf(config) : [config]) {
    const options = fields(obj);
    if (options.has('context')) return;
    const list = options.get('plugins');
    if (list) {
      const array = resolve(list);
      if (array.type !== 'array') return;
      for (const item of children(array)) {
        if (item.type !== 'new_expression') return;
        const pkg = modules.get(field(item, 'constructor')?.text ?? '');
        if (pkg === 'vue-server-renderer/client-plugin') roles.add('client');
        if (pkg === 'vue-server-renderer/server-plugin') roles.add('server');
      }
    }
    const entry = options.get('entry');
    if (!entry) continue;
    const value = resolve(entry);
    const names = value.type === 'object' ? fields(value) : new Map([['main', value]]);
    for (const [name, node] of names) {
      const target = resolve(node);
      if (entries.has(name) || !string(target)) return;
      entries.set(name, target);
    }
  }
  if (!entries.size || roles.size !== 1 || uncertain()) return;
  return { entries, role: [...roles][0]! };
}

export function connectWeb(ctx: Analysis): void {
  if (ctx.profile.mode !== 'web') return;
  const children = new Map<string, string[]>();
  for (const e of ctx.edges) {
    if (!['registers', 'routes_to', 'uses', 'mounts', 'custom_tab', 'generic'].includes(e.kind)) continue;
    if (!children.has(e.src)) children.set(e.src, []);
    children.get(e.src)!.push(e.dst);
  }
  const hooks = [...ctx.bindings.values()].filter(b => b.lifecycle && renderHooks[b.lifecycle.trigger]);
  for (const [file, source] of ctx.sources) {
    const match = /^(.*?)(?:build\/)?webpack\.(?:(client|server)\.(?:config|conf)\.js|config\.c?js)$/.exec(file);
    if (!match || !source.includes('vue-server-renderer/')) continue;
    const base = match[1]!;
    if (base && !base.endsWith('/')) continue;
    const tree = getParser('javascript')?.parse(source);
    try {
      const result = tree && renderEntries(tree.rootNode);
      if (!result) { ctx.issue('unresolved_web_entry', { path: file, line: 1, column: 0 }); continue; }
      const { entries, role } = result;
      for (const [name, node] of entries) {
        const site = { path: file, line: node.startPosition.row + 1, column: node.startPosition.column };
        const raw = string(node)!;
        const entry = raw.endsWith('.mpx') && !/^\/|[:\\]/.test(raw) && ctx.resolve(base + 'webpack.config.js', raw, 'page');
        if (!entry || !entry.startsWith(base)) { ctx.issue('unresolved_web_entry', site); continue; }
        if (ctx.profile.entry && ctx.profile.entry !== entry) continue;
        const app = ctx.units.get(entry);
        const component = app?.members.get('$component');
        if (!app || !component) continue;
        const key = ctx.bind(app, '@web:' + role + ':' + name, 'web_entry', site);
        ctx.bindings.get(key)!.role = role;
        const build = ctx.profile.build ??= empty();
        (build.webEntries ??= []).push({ ...site, entry, role });
        const reachable = new Set([component]);
        for (const parent of reachable) for (const child of children.get(parent) ?? []) reachable.add(child);
        for (const hook of hooks) {
          const side = renderHooks[hook.lifecycle!.trigger];
          if (side !== 'both' && side !== role) continue;
          if (!reachable.has(hook.key.split('#')[0] + '#$component')) continue;
          ctx.edges.push({ ...site, src: key, dst: hook.key, kind: 'render_hook', render: role, deferred: true });
        }
      }
    } finally {
      tree?.delete();
    }
  }
}
