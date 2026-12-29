import { posix as path } from 'path';
import { createHash } from 'crypto';
import type { Node } from 'web-tree-sitter';
import { sfcMarkupElements } from '../extraction/sfc-script';
import { configuration, text, type Value } from './config';
import { scriptOwner } from './script';
import { argsOf, children, field, member, staticCalls, string } from './static-calls';
import { isActive, templateSites, templateTags } from './template';
import type { Analysis, Site, Unit } from './types';

const dialects = new Map([
  ['wx', ['wxml', 'wxss']], ['tt', ['ttml', 'ttss']], ['ali', ['axml', 'acss']],
  ['qq', ['qml', 'qss']], ['swan', ['swan', 'css']],
]);
const appFile = /(?:^|\/)app\.(?:mpx|[jt]s)$/;
const webpack = /(?:^|\/)webpack(?:\.[\w-]+)*\.[cm]?js$/;
const image = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|woff2?|ttf|otf|eot)(?:\?|$)/i;
const first = (file: string): Site => ({ path: file, line: 1, column: 0 });
const at = (file: string, node: Node): Site => ({ path: file, line: node.startPosition.row + 1, column: node.startPosition.column });
const inside = (dir: string, file: string) => !/^(?:\.\.(?:\/|$)|\/)/.test(path.relative(dir, file));

function local(dir: string, file?: string): string | undefined {
  if (!file || /^\/|[:\\\0]/.test(file)) return;
  const out = path.join(dir, file);
  return inside(dir, out) ? out : undefined;
}

// Auxiliary bindings do not enroll additional executable modules.
function auxiliary(file: string, source = ''): Unit {
  return { path: file, source, script: source, template: '', config: source, configJS: false, mount: '',
    members: new Map(), imports: new Map(), components: new Map() };
}

function data(ctx: Analysis, file: string): Value | undefined {
  const source = ctx.sources.get(file);
  return source && source.trim() ? configuration(ctx, auxiliary(file, source)) : undefined;
}

function target(ctx: Analysis, file: string): string {
  const unit = ctx.units.get(file);
  return unit?.members.get('$component') ?? ctx.bind(unit ?? auxiliary(file), '$file', 'file', first(file));
}

function nearest(ctx: Analysis, file: string, name: string): string | undefined {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, name);
    if (ctx.sources.has(candidate)) return candidate;
    if (dir === '.' || dir === '/') return;
  }
}

function boundary(ctx: Analysis, file: string): string {
  return path.dirname(nearest(ctx, file, 'package.json') ?? 'package.json');
}

interface Conversion {
  source?: string;
  transform?: boolean;
  forcePage?: boolean;
  disabled?: boolean;
  style?: string;
}
const conversion = new WeakMap<Unit, Conversion>();

function key(node: Node): string | undefined {
  const k = field(node, 'key');
  return k?.type === 'property_identifier' ? k.text : string(k);
}

// Accept only literal path fragments and Node's unmodified path helper.
function paths(root: Node, file: string) {
  const names = new Set<string>();
  const helpers = new Map<string, Node>();
  const writes = root.descendantsOfType('assignment_expression').map(n => field(n, 'left')?.text);
  for (const stmt of children(root)) {
    if (stmt.type === 'function_declaration') helpers.set(field(stmt, 'name')!.text, stmt);
    if (stmt.type !== 'lexical_declaration' || stmt.firstChild?.type !== 'const') continue;
    for (const decl of children(stmt)) {
      const value = field(decl, 'value');
      if (value?.type !== 'call_expression' || field(value, 'function')?.text !== 'require') continue;
      if (['path', 'node:path'].includes(string(argsOf(value)[0] ?? null) ?? '')) names.add(field(decl, 'name')!.text);
    }
  }
  function resolve(node: Node | null, param?: string, value?: string): string | undefined {
    if (!node) return;
    if (node.type !== 'call_expression') return string(node);
    const fn = field(node, 'function')!;
    const args = argsOf(node);
    if (writes.includes(fn.text)) return;
    const helper = helpers.get(fn.text);
    if (!param && helper && args.length === 1) {
      const body = children(field(helper, 'body'));
      const params = children(field(helper, 'parameters'));
      if (body.length === 1 && body[0]?.type === 'return_statement' && params.length === 1 && string(args[0]!)) {
        return resolve(children(body[0])[0] ?? null, params[0]!.text, string(args[0]!));
      }
    }
    const receiver = field(fn, 'object')?.text;
    if (!receiver || !names.has(receiver) || writes.includes(receiver) || !['join', 'resolve'].includes(field(fn, 'property')!.text)) return;
    if (args[0]?.text !== '__dirname') return;
    const parts = args.slice(1).map(arg => param && arg.text === param ? value : string(arg));
    if (parts.some(part => !part || part.startsWith('/'))) return;
    return path.join(path.dirname(file), ...parts as string[]);
  }
  return resolve;
}

function conversionFor(ctx: Analysis, unit: Unit, options: Node | null, resolve: ReturnType<typeof paths>, requested?: string): Conversion {
  const mode = ctx.profile.mode ?? 'wx';
  const global = member(options, 'srcMode');
  if (global && !string(global)) return {};
  const original = string(global) ?? ctx.profile.build?.srcMode ?? mode;
  const result: Conversion = { source: requested ?? original };
  function matches(input: Node | null): boolean | undefined {
    if (!input) return false;
    if (input.type === 'array') {
      const flags = children(input).map(matches);
      return flags.includes(true) ? true : flags.includes(undefined) ? undefined : false;
    }
    if (input.type === 'arrow_function' && field(input, 'body')?.type === 'true') return true;
    // Only a literal suffix is admissible. Never execute a project regex.
    if (input.type === 'regex') {
      const raw = /^\/([\w/.-]+)\\\.(js|ts)\$\/$/.exec(input.text);
      return raw ? unit.path.endsWith(raw[1] + '.' + raw[2]) : undefined;
    }
    const literal = resolve(input);
    return literal ? unit.path.includes(literal) : undefined;
  }
  function applies(rule: Node): boolean | undefined {
    if (rule.type !== 'object') return;
    const included = member(rule, 'include') ? matches(member(rule, 'include')) : true;
    const excluded = matches(member(rule, 'exclude'));
    if (excluded || included === false) return false;
    return included && excluded === false ? true : undefined;
  }
  const rules = member(options, 'srcModeRules');
  const legacy = member(options, 'modeRules');
  if (!requested && rules && legacy) return {};
  if (!requested && (rules || legacy)) {
    if ((rules ?? legacy)!.type !== 'object') return {};
    for (const pair of children(rules ?? legacy)) {
      if (key(pair) !== mode) continue;
      const rule = field(pair, 'value');
      const match = rule && applies(rule);
      if (match == null) return {};
      if (match) result.source = key(pair);
    }
  }
  if (!result.source || ![mode, 'wx'].includes(result.source)) return {};
  const transform = member(options, 'transMpxRules');
  result.transform = original !== mode && result.source !== mode && (transform ? applies(transform) : true);
  if (result.transform === undefined) return {};
  for (const name of ['forceUsePageCtor', 'forceDisableProxyCtor']) {
    const flag = member(options, name);
    if (flag && !['true', 'false'].includes(flag.type)) return {};
  }
  result.forcePage = member(options, 'forceUsePageCtor')?.type === 'true';
  result.disabled = member(options, 'forceDisableProxyCtor')?.type === 'true';
  return result;
}

function prepareNative(ctx: Analysis) {
  const groups = new Map<string, Unit[]>();
  const requests = new Map<string, Set<string>>();
  for (const unit of ctx.units.values()) {
    const sfc = unit.path.endsWith('.mpx');
    const file = nearest(ctx, unit.path, 'vue.config.js') ?? '';
    if (sfc) {
      if (!unit.source.includes('src-mode') && !ctx.profile.build?.srcMode &&
          !/srcMode|modeRules|transMpxRules|forceUsePageCtor|forceDisableProxyCtor/.test(ctx.sources.get(file) ?? '')) continue;
    } else {
      if (!/\.[jt]s$/.test(unit.path)) continue;
      const json = unit.path.replace(/\.[jt]s$/, '.json');
      if (!ctx.sources.has(json) || !/\b(?:Page|Component|App)\s*\(/.test(unit.script)) continue;
      unit.configPath = json;
      unit.config = ctx.sources.get(json)!;
    }
    if (!groups.has(file)) groups.set(file, []);
    groups.get(file)!.push(unit);
  }
  if (!groups.size) return;
  for (const unit of ctx.units.values()) {
    if (!unit.config) continue;
    const config = configuration(ctx, unit)?.fields;
    for (const entry of [...(config?.get('pages')?.items ?? []), ...(config?.get('usingComponents')?.fields?.values() ?? [])]) {
      const spec = text(entry) ?? text(entry.fields?.get('src'));
      if (!spec) continue;
      const file = ctx.resolve(unit.configPath ?? unit.path, spec, 'script');
      if (!file) continue;
      const modes = new URLSearchParams(spec.split('?')[1]).getAll('srcMode');
      if (!requests.has(file)) requests.set(file, new Set());
      for (const name of modes.length ? modes : ['']) requests.get(file)!.add(name);
    }
  }
  for (const [file, units] of groups) {
    function select(root?: Node) {
      const plugin = member(member(member(exportObject(root), 'pluginOptions'), 'mpx'), 'plugin');
      const resolve = root ? paths(root, file) : () => undefined;
      for (const unit of units) {
        const modes = requests.get(unit.path);
        const sfc = unit.path.endsWith('.mpx');
        let requested = modes?.values().next().value;
        if (sfc && !requested && unit.source.includes('src-mode')) {
          const block = sfcMarkupElements(unit.source, 'svelte').find(b => b.tag === 'script' && b.content && unit.script.endsWith(b.content));
          const mode = /(?:^|\s)src-mode\s*=\s*['"]([^'"]+)/.exec(block?.attrs ?? '')?.[1];
          if (mode === ctx.profile.mode) requested = mode;
        }
        const rule = modes && modes.size > 1 ? {} : conversionFor(ctx, unit, plugin, resolve, requested || undefined);
        if (sfc && rule.source) {
          conversion.set(unit, rule);
          continue;
        }
        const suffixes = rule.source && dialects.get(rule.source);
        if (!suffixes) {
          ctx.issue('unresolved_conversion', first(unit.path));
          continue;
        }
        const sibling = (ext: string) => ctx.resolve(unit.path, './' + path.basename(unit.path).replace(/\.[jt]s$/, '.' + ext), 'asset');
        const template = sibling(suffixes[0]!);
        if (!template && !appFile.test(unit.path)) {
          ctx.issue('incomplete_native_group', first(unit.path));
          continue;
        }
        rule.style = sibling(suffixes[1]!);
        conversion.set(unit, rule);
        unit.templatePath = template;
        unit.template = template ? ctx.sources.get(template)! : '';
        unit.members.set('$component', ctx.bind(unit, '$component', 'component', first(unit.path)));
      }
    }
    if (file) ctx.parse(auxiliary(file, ctx.sources.get(file)), select);
    else select();
  }
}

function exportObject(root?: Node): Node | null {
  if (!root) return null;
  const assignments = root.descendantsOfType('assignment_expression')
    .filter(node => field(node, 'left')?.text === 'module.exports' && node.parent?.parent?.type === 'program');
  return assignments.length === 1 ? field(assignments[0]!, 'right') : null;
}

interface PublicEntry {
  manifest: Unit;
  name: string;
  role: string;
  file: string;
  site: Site;
}
interface Plugin {
  host: string;
  dir: string;
  aliases: Set<string>;
  entries: Map<string, PublicEntry>;
}

function plugins(ctx: Analysis): Plugin[] {
  const result: Plugin[] = [];
  for (const [file] of ctx.sources) {
    if (path.basename(file) !== 'project.config.json') continue;
    const project = data(ctx, file)?.fields;
    const appid = text(project?.get('appid'));
    const dir = local(path.dirname(file), text(project?.get('pluginRoot')));
    const host = local(path.dirname(file), text(project?.get('miniprogramRoot')));
    if (!appid || !dir || !host || dir === host) continue;
    const manifest = path.join(dir, 'plugin.json');
    const fields = data(ctx, manifest)?.fields;
    if (!fields) {
      ctx.issue(ctx.sources.has(manifest) ? 'unsupported_plugin_manifest' : 'missing_plugin_manifest', project!.get('pluginRoot')!.site);
      continue;
    }
    const aliases = new Set<string>();
    const app = ctx.units.get(path.join(host, 'app.mpx')) ?? ctx.units.get(path.join(host, 'app.js'));
    if (app) {
      for (const [name, info] of configuration(ctx, app)?.fields?.get('plugins')?.fields ?? []) {
        if (text(info.fields?.get('provider')) === appid && text(info.fields?.get('version')) === 'dev') aliases.add(name);
        else ctx.issue('unsupported_plugins', info.site);
      }
    }
    const entries = new Map<string, PublicEntry>();
    const owner = auxiliary(manifest);
    function add(role: 'component' | 'page' | 'main', name: string, value: Value) {
      const spec = text(value);
      const dest = spec && ctx.resolve(manifest, spec.startsWith('.') ? spec : './' + spec, role === 'main' ? 'script' : role);
      if (dest && inside(dir!, dest) && ctx.units.has(dest)) {
        entries.set(role + ':' + name, { manifest: owner, name, role, file: dest, site: value.site });
      }
    }
    for (const [name, value] of fields.get('publicComponents')?.fields ?? []) add('component', name, value);
    for (const [name, value] of fields.get('pages')?.fields ?? []) add('page', name, value);
    const main = fields.get('main');
    if (main) add('main', 'main', main);
    if (!entries.size) ctx.issue('unsupported_plugin_manifest', first(manifest));
    result.push({ host, dir, aliases, entries });
  }
  return result;
}

function pluginKey(ctx: Analysis, entry: PublicEntry): string {
  return ctx.bind(entry.manifest, '@plugin:' + entry.role + ':' + entry.name, 'plugin', entry.site);
}

function connectPlugins(ctx: Analysis, preparing: boolean) {
  const known = plugins(ctx);
  if (!known.length) return;
  if (!preparing) {
    for (const plugin of known) {
      for (const entry of plugin.entries.values()) {
        ctx.link(pluginKey(ctx, entry), target(ctx, entry.file), 'exports', entry.site);
      }
    }
  }
  for (const unit of ctx.units.values()) {
    const candidates = known.filter(p => inside(p.host, unit.path) && !inside(p.dir, unit.path));
    const plugin = candidates.length === 1 ? candidates[0] : undefined;
    if (!plugin) continue;
    const owner = unit.members.get('$component');
    function use(alias: string, role: string, name: string, site: Site, src?: string | null) {
      const entry = plugin?.aliases.has(alias) && plugin.entries.get(role + ':' + name);
      if (!entry) {
        if (!preparing) ctx.issue('unresolved_plugin_entry', site);
        return;
      }
      if (preparing && owner) ctx.link(owner, target(ctx, entry.file), 'plugin_dependency', site);
      if (!preparing && src) {
        ctx.link(src, pluginKey(ctx, entry), 'plugin', site);
        const relation = ctx.edges.at(-1)!;
        relation.alias = alias;
        relation.role = role;
      }
      return entry.file;
    }
    if (unit.config) {
      for (const [tag, value] of configuration(ctx, unit)?.fields?.get('usingComponents')?.fields ?? []) {
        const match = /^plugin:\/\/([^/]+)\/([^/?]+)$/.exec(text(value) ?? '');
        if (!match) continue;
        const file = use(match[1]!, 'component', match[2]!, value.site, owner);
        if (file) unit.components.set(tag, file);
      }
    }
    if (!/requirePlugin|plugin:\/\//.test(unit.script)) continue;
    ctx.parse(unit, root => {
      const { calls, changed, lookup, at } = staticCalls(ctx, unit, root);
      for (const call of calls) {
        const fn = field(call, 'function')!;
        if (changed(fn) || !isActive(ctx, call)) continue;
        const src = scriptOwner(ctx, unit, call) ?? owner ?? target(ctx, unit.path);
        const arg = argsOf(call)[0] ?? null;
        if (fn.text === 'requirePlugin' && !lookup(fn) && !unit.imports.has('requirePlugin')) {
          const alias = string(arg);
          if (alias) use(alias, 'main', 'main', at(call), src);
        } else if (/^wx\.(?:navigateTo|redirectTo)$/.test(fn.text) && !lookup(field(fn, 'object')!) && !unit.imports.has('wx')) {
          const match = /^plugin:\/\/([^/]+)\/([^/?]+)(?:\?|$)/.exec(string(member(arg, 'url')) ?? '');
          if (match) use(match[1]!, 'page', match[2]!, at(call), src);
        }
      }
    });
  }
}

function extensions(ctx: Analysis, unit: Unit, owner: string) {
  const workers = unit.config && configuration(ctx, unit)?.fields?.get('workers');
  if (workers && appFile.test(unit.path)) {
    const dir = local(path.dirname(unit.path), text(workers) ?? text(workers.fields?.get('path')));
    let found = false;
    if (dir) for (const file of ctx.sources.keys()) {
      if (!inside(dir, file) || !/\.[cm]?[jt]s$/.test(file)) continue;
      found = true;
      ctx.link(owner, target(ctx, file), 'worker', workers.site);
    }
    if (!found) ctx.issue(dir ? 'missing_worker_entry' : 'unresolved_worker_path', workers.site);
  }
  if (!unit.script.includes('callFunction')) return;
  const project = nearest(ctx, unit.path, 'project.config.json');
  const dir = project && local(path.dirname(project), text(data(ctx, project)?.fields?.get('cloudfunctionRoot')));
  ctx.parse(unit, root => {
    const { calls, lookup, at, changed } = staticCalls(ctx, unit, root);
    for (const call of calls) {
      const fn = field(call, 'function')!;
      if (fn.text !== 'wx.cloud.callFunction' || changed(fn) || !isActive(ctx, call) || unit.imports.has('wx')) continue;
      if (lookup(field(field(fn, 'object')!, 'object')!)) continue;
      const arg = argsOf(call)[0] ?? null;
      const name = string(member(arg, 'name'));
      if (!name || !/^[\w-]+$/.test(name) || children(arg).some(n => n.type === 'spread_element')) {
        ctx.issue('dynamic_cloud_name', at(call));
        continue;
      }
      const key = ctx.bind(unit, '@cloud:' + name, 'cloud', at(call));
      ctx.link(scriptOwner(ctx, unit, call) ?? owner, key, 'cloud', at(call));
      if (!dir) continue;
      const root = path.join(dir, name);
      const main = data(ctx, path.join(root, 'package.json'))?.fields?.get('main');
      const file = local(root, main ? text(main) : 'index.js');
      if (file && ctx.sources.has(file)) ctx.link(key, target(ctx, file), 'implements', at(call));
    }
  });
}

export function addAsset(ctx: Analysis, spec: string | undefined, site: Site, src: string) {
  if (!spec || !image.test(spec) || /[{}:]/.test(spec)) return;
  const file = ctx.resolve(site.path, spec, 'asset');
  if (!file) return;
  const params = new URLSearchParams(spec.split('?')[1]);
  const loader: Record<string, boolean> = {};
  for (const name of ['isStyle', 'useLocal', 'fallback']) {
    const value = params.get(name);
    if (value === null) continue;
    if (!['', 'true', 'false'].includes(value) || params.getAll(name).length !== 1) {
      ctx.issue('unknown_loader_flag', site);
      continue;
    }
    loader[name] = value !== 'false';
  }
  ctx.link(src, target(ctx, file), 'asset', site);
  if (Object.keys(loader).length) Object.assign(ctx.edges.at(-1)!, { loader });
}

function resources(ctx: Analysis, unit: Unit, owner: string) {
  if (unit.template.includes('src')) {
    const location = templateSites(unit);
    for (const tag of templateTags(ctx, unit)) {
      for (const attr of tag.attrs) if (attr.name === 'src') addAsset(ctx, attr.value, location(attr.offset), owner);
    }
  }
  const css = conversion.get(unit)?.style;
  if (css) {
    ctx.link(owner, target(ctx, css), 'style', first(css));
  }
  if (!/\.(?:png|jpe?g|gif|webp|svg|avif|bmp|ico|woff2?|ttf|otf|eot)\b/i.test(unit.script)) return;
  ctx.parse(unit, root => {
    const { calls, at, changed, lookup } = staticCalls(ctx, unit, root);
    for (const stmt of children(root)) {
      if (stmt.type === 'import_statement') addAsset(ctx, string(field(stmt, 'source')), at(stmt), owner);
    }
    for (const call of calls) {
      const fn = field(call, 'function')!;
      if (fn.text === 'require' && !changed(fn) && !lookup(fn) && !unit.imports.has('require') && isActive(ctx, call)) {
        addAsset(ctx, string(argsOf(call)[0] ?? null), at(call), scriptOwner(ctx, unit, call) ?? owner);
      }
    }
  });
}

function constructors(ctx: Analysis, unit: Unit, owner: string) {
  const rule = conversion.get(unit);
  if (!rule) return;
  if (unit.templatePath) ctx.link(owner, target(ctx, unit.templatePath), 'template', first(unit.templatePath));
  ctx.parse(unit, root => {
    const { calls, lookup, changed, at } = staticCalls(ctx, unit, root);
    const found: { name: string; site: Site }[] = [];
    for (const call of calls) {
      const fn = field(call, 'function')!;
      if (call.parent?.parent?.type !== 'program' || changed(fn) || lookup(fn)) continue;
      const imp = unit.imports.get(fn.text);
      const name = imp && imp.path === '@mpxjs/core' ? imp.name : !imp ? fn.text : '';
      if (/^(?:create)?(?:Page|Component|App)$/.test(name)) found.push({ name, site: at(fn) });
    }
    if (found.length > 1) ctx.issue('unresolved_conversion', found[0]!.site);
    if (found.length !== 1) return;
    const { name, site } = found[0]!;
    const ctor = name.replace(/^create/, '');
    const helper = name !== ctor || (rule.transform && !rule.disabled) ? 'create' + ctor : undefined;
    const targetConstructor = helper && ctor === 'Page' && !rule.forcePage && ctx.profile.mode !== 'ali' ? 'Component' : ctor;
    const id = ctx.bind(unit, '@constructor:' + name, 'constructor', site);
    Object.assign(ctx.bindings.get(id)!, { role: ctor.toLowerCase(), sourceMode: rule.source, helper, targetConstructor });
    ctx.link(owner, id, 'constructor', site);
  });
}

function exportsFrom(ctx: Analysis, file: string, source: string) {
  const unit = auxiliary(file, source);
  ctx.parse(unit, root => {
    let exported = exportObject(root);
    if (exported?.type === 'call_expression') {
      const fn = field(exported, 'function')!;
      const { lookup, changed } = staticCalls(ctx, unit, root);
      const declaration = lookup(fn);
      const init = declaration && field(declaration, 'value');
      if (changed(fn) || init?.type !== 'call_expression' || field(init, 'function')?.text !== 'require'
        || string(argsOf(init)[0] ?? null) !== 'webpack-merge') return;
      exported = argsOf(exported).at(-1) ?? null;
    }
    const entry = member(exported, 'entry');
    if (entry?.type !== 'object') return;
    const resolve = paths(root, file);
    const dir = boundary(ctx, file);
    if (children(entry).some(pair => !key(pair))) {
      ctx.issue('unresolved_export_entry', at(file, entry));
      return;
    }
    for (const pair of children(entry)) {
      const name = key(pair)!;
      const value = member(entry, name);
      const request = resolve(value);
      const flags = new URLSearchParams(request?.split('?')[1]);
      const site = at(file, pair);
      if (!request || flags.has('isPage') === flags.has('isComponent')) {
        if (!request || flags.has('isPage')) ctx.issue('unresolved_export_entry', site);
        continue;
      }
      const role = flags.has('isPage') ? 'page' : 'component';
      const raw = request.split('?')[0]!;
      const dest = value?.type === 'call_expression' ? raw : path.join(dir, raw);
      if (!dest.endsWith('.mpx') || boundary(ctx, dest) !== dir || !inside(dir, dest) || !ctx.units.has(dest)) continue;
      const id = ctx.bind(unit, '@export:' + role + ':' + name, 'export', site);
      Object.assign(ctx.bindings.get(id)!, { role });
      ctx.link(id, target(ctx, dest), 'exports', site);
    }
  });
}

function sizeReport(ctx: Analysis, app: Unit, owner: string) {
  const root = boundary(ctx, app.path);
  const mode = ctx.profile.mode ?? 'wx';
  const vue = path.join(root, 'vue.config.js');
  const source = ctx.sources.get(vue);
  const options: Record<string, boolean> = {};
  let output = local(root, 'dist/' + mode);
  let filename: string | undefined;
  let optimizeSize: boolean | undefined;
  if (source) ctx.parse(auxiliary(vue, source), tree => {
    const exported = exportObject(tree);
    const plugin = member(member(member(exported, 'pluginOptions'), 'mpx'), 'plugin');
    const optimize = member(plugin, 'optimizeSize');
    if (optimize?.type === 'true' || optimize?.type === 'false') optimizeSize = optimize.type === 'true';
    const optimization = member(member(exported, 'configureWebpack'), 'optimization');
    for (const pair of children(optimization)) {
      const value = field(pair, 'value');
      const name = key(pair);
      if (name && (value?.type === 'true' || value?.type === 'false')) options[name] = value.type === 'true';
    }
    const out = member(exported, 'outputDir');
    if (out) output = local(root, string(out));
    for (const decl of tree.descendantsOfType('variable_declarator')) {
      const init = field(decl, 'value');
      if (init?.type !== 'call_expression' || field(init, 'function')?.text !== 'require'
        || string(argsOf(init)[0] ?? null) !== '@mpxjs/size-report') continue;
      for (const instance of tree.descendantsOfType('new_expression')) {
        if (field(instance, 'constructor')?.text !== field(decl, 'name')?.text) continue;
        const option = member(argsOf(instance)[0] ?? null, 'filename');
        if (option) filename = string(option) ?? '';
      }
    }
  });
  if (!output || filename === '') {
    ctx.issue('unresolved_size_report', first(vue));
    return;
  }
  const reports = [path.join(output, filename ?? 'report.json')];
  if (!filename && output === path.join(root, 'dist', mode)) reports.push(path.join(root, 'dist/report.json'));
  if (reports.some(report => !inside(root, report))) {
    ctx.issue('unresolved_size_report', first(vue));
    return;
  }
  const matches = reports.filter(report => ctx.sources.has(report));
  if (!matches.length) return;
  const file = matches[0]!;
  if (matches.length > 1) {
    ctx.issue('unresolved_size_report', first(vue));
    return;
  }
  const report = data(ctx, file);
  const summary = report?.fields?.get('sizeSummary')?.fields;
  const sizes = summary?.get('sizeInfo')?.fields;
  const total = summary?.get('totalSize');
  const valid = (v: Value) => /^\d+(?:\.\d+)?(?:[KMG]i?)?B$/.test(text(v) ?? '');
  const assets = new Map<string, string[]>();
  function invalid() { ctx.issue('invalid_size_report', first(file)); }
  if (!sizes?.size || [...sizes.values()].some(v => !valid(v)) || (total && !valid(total))) return invalid();
  for (const item of report?.fields?.get('assetsSizeInfo')?.fields?.get('assets')?.items ?? []) {
    const fileName = text(item.fields?.get('name'));
    const pkg = text(item.fields?.get('packageName'));
    const size = item.fields?.get('size');
    if (!pkg || !fileName || !local('.', fileName) || !sizes.has(pkg) || (size && !valid(size))) return invalid();
    if (!assets.has(pkg)) assets.set(pkg, []);
    assets.get(pkg)!.push(fileName);
  }
  const manifest = data(ctx, path.join(root, 'package.json'))?.fields;
  const pluginVersion = text(manifest?.get('devDependencies')?.fields?.get('@mpxjs/size-report'))
    ?? text(manifest?.get('dependencies')?.fields?.get('@mpxjs/size-report'));
  const reportVersion = 'sha256:' + createHash('sha256').update(ctx.sources.get(file)!).digest('hex');
  const unit = auxiliary(file);
  for (const [pkg, value] of sizes) {
    const id = ctx.bind(unit, pkg, 'size_package', value.site);
    Object.assign(ctx.bindings.get(id)!, { reportedSize: text(value), reportVersion, assetPaths: assets.get(pkg),
      optimizeSize, optimization: options, totalSize: text(total), pluginVersion });
    ctx.link(owner, id, 'size_report', value.site);
  }
}

/** Before entry selection, native templates and plugin aliases participate
 * in exactly the same component lookups as inline SFC blocks. */
export function prepareAssets(ctx: Analysis): void {
  prepareNative(ctx);
  // A subpackage can itself be a JSON registration file. Only follow
  // declared package inputs, not every JSON file in the workspace.
  for (const unit of ctx.units.values()) {
    if (!unit.config || !unit.config.includes('packages')) continue;
    for (const entry of configuration(ctx, unit)?.fields?.get('packages')?.items ?? []) {
      const request = text(entry);
      if (!request || !/\.json(?:\?|$)/.test(request)) continue;
      const file = ctx.resolve(unit.configPath ?? unit.path, request, 'asset');
      if (!file || ctx.units.has(file)) continue;
      const group = auxiliary(file, ctx.sources.get(file));
      group.script = '';
      group.members.set('$component', ctx.bind(group, '$component', 'component', first(file)));
      ctx.units.set(file, group);
    }
  }
  connectPlugins(ctx, true);
}

export function connectAssets(ctx: Analysis): void {
  connectPlugins(ctx, false);
  for (const unit of ctx.units.values()) {
    const owner = unit.members.get('$component');
    if (!owner) continue;
    constructors(ctx, unit, owner);
    resources(ctx, unit, owner);
    if ((ctx.profile.mode ?? 'wx') === 'wx') extensions(ctx, unit, owner);
    if (appFile.test(unit.path) && !unit.mount) sizeReport(ctx, unit, owner);
  }
  for (const [file, source] of ctx.sources) {
    if (webpack.test(file) && /isPage|isComponent/.test(source)) exportsFrom(ctx, file, source);
  }
}
