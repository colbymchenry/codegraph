import { posix as path } from 'path';
import type { Node } from 'web-tree-sitter';
import { exportedObject } from './build';
import { configuration, type Value } from './config';
import { moduleInfo, scriptOwner, scriptTarget } from './script';
import { argsOf, children, field, functions, member, prop, staticCalls, string } from './static-calls';
import { exportedStoreAction } from './store';
import { expression, isActive, templateSites } from './template';
import type { Analysis, Site, Unit } from './types';

interface Access {
  request: string;
  module?: string;
  exported: string;
  load: Site;
  callback: Site;
  assignment?: Site;
}

// Explicit local names mask export-star, even when the local is not an
// action. A barrel with multiple possible origins supplies no target.
function resolveExport(ctx: Analysis, from: Unit, ref: Access, action?: string): string | undefined {
  if (!ref.module) return;
  const queue = [{ path: ref.module, name: ref.exported }];
  const seen = new Set<string>(), results = new Set<string>();
  for (const next of queue) {
    const key = next.path + '#' + next.name;
    if (seen.has(key)) continue;
    seen.add(key);
    const unit = ctx.child(from, next.path);
    if (!unit) return;
    const mod = moduleInfo(unit);
    if (!mod) return;
    const local = action ? exportedStoreAction(ctx, next.path, next.name, action) : scriptTarget(unit, next.name, 'named');
    if (local) results.add(local);
    else if (mod.exports.has(next.name)) return;
    else {
      const exact = mod.reexports.filter(r => r.alias === next.name);
      const refs = exact.length ? exact : mod.reexports.filter(r => !r.name && next.name !== 'default');
      for (const r of refs) queue.push({ path: r.path, name: r.name ?? next.name });
    }
  }
  return results.size === 1 ? [...results][0] : undefined;
}

function asyncLoads(ctx: Analysis, unit: Unit, root: Node, delayed: Map<string, Access | null>) {
  const { lookup, changed, at, calls } = staticCalls(ctx, unit, root);
  for (const load of calls) {
    const fn = field(load, 'function');
    if (fn?.type !== 'member_expression' || prop(fn) !== 'async') continue;
    const receiver = field(fn, 'object');
    if (receiver?.text !== 'require' || lookup(receiver) || unit.imports.has('require') || changed(fn) || !isActive(ctx, load)) continue;
    const request = string(argsOf(load)[0] ?? null);
    const then = load.parent;
    const invoke = then?.parent;
    if (!request) {
      ctx.issue('dynamic_async_request', at(load));
      continue;
    }
    const cb = invoke?.type === 'call_expression' && then && prop(then) === 'then' ? argsOf(invoke)[0] : undefined;
    if (argsOf(load).length !== 1 || !cb || !functions.includes(cb.type)) {
      ctx.issue('unsupported_async_callback', at(load));
      continue;
    }
    const argument = field(cb, 'parameter') ?? children(field(cb, 'parameters'))[0];
    if (!argument) continue;
    const pattern = field(argument, 'pattern') ?? argument;
    const module = ctx.resolve(unit.scriptPath ?? unit.path, request, 'script');
    const owner = scriptOwner(ctx, unit, load) ?? unit.members.get('$component');
    const named = new Map<string, string>();
    if (pattern.type === 'object_pattern') {
      for (const item of children(pattern)) {
        const local = field(item, 'value') ?? item;
        const name = field(item, 'key') ?? item;
        if (/^[\w$]+$/.test(local.text)) named.set(local.text, string(name) ?? name.text);
      }
    }
    for (const use of cb.descendantsOfType(['call_expression', 'assignment_expression'])) {
      const assignment = use.type === 'assignment_expression';
      const target = field(use, assignment ? 'right' : 'function');
      if (!target || !isActive(ctx, use)) continue;
      const base = field(target, 'object') ?? target;
      // A single bare arrow parameter is declared by the arrow itself.
      const parameter = field(cb, 'parameter') ? cb : argument;
      if (base.type !== 'identifier' || !lookup(base)?.equals(parameter) || changed(target)) continue;
      const exported = base.equals(target) ? named.get(base.text) : pattern.type === 'identifier' && base.text === pattern.text ? prop(target) : undefined;
      if (!exported) continue;
      const ref: Access = { request, module, exported, load: at(load), callback: at(cb) };
      if (assignment) {
        const lhs = field(use, 'left');
        if (lhs?.type !== 'identifier' || lookup(lhs)?.parent?.parent?.type !== 'program') continue;
        ref.assignment = at(use);
        for (const [alias, local] of moduleInfo(unit)?.exports ?? []) {
          if (local !== lhs.text) continue;
          const key = unit.path + '#' + alias;
          delayed.set(key, delayed.has(key) ? null : ref);
        }
      } else if (owner) {
        const dest = resolveExport(ctx, unit, ref);
        const evidence = { ...at(use), ...ref, deferred: true, candidate: true };
        if (dest) ctx.link(owner, dest, 'async_candidate', evidence);
        else ctx.issue('unresolved_async_export', evidence);
      }
    }
  }
}

function deferredEvents(ctx: Analysis, delayed: Map<string, Access | null>) {
  if (!delayed.size) return;
  const bound = new Set(ctx.edges.filter(e => e.kind === 'binds').map(e => e.src));
  for (const event of ctx.bindings.values()) {
    if (event.kind !== 'event' || bound.has(event.key)) continue;
    const unit = ctx.units.get(event.key.split('#')[0]!);
    if (!unit) continue;
    const script = moduleInfo(unit);
    const line = unit.template.split('\n')[event.line - 1];
    const name = line && /^[\w$]+/.exec(line.slice(event.column))?.[0];
    const local = name && script?.exposure.get(name);
    const origin = local && script?.destructured.get(local);
    if (!origin) continue;
    const imp = unit.imports.get(origin.factory);
    const ref = imp && delayed.get(imp.path + '#' + imp.name);
    if (!ref) continue;
    const dst = resolveExport(ctx, unit, ref, origin.member);
    const site = { path: event.path, line: event.line, column: event.column, src: event.key, ...ref, deferred: true, candidate: true };
    if (dst) ctx.link(event.key, dst, 'async_candidate', site);
    else ctx.issue('unresolved_async_export', site);
  }
}

interface Messages {
  locale?: string;
  fallback?: string;
  dictionary?: Value;
  source: Unit;
  local: boolean;
}

function readMessages(ctx: Analysis, source: Unit, options: Node, global?: Messages): Messages | undefined {
  const local = !!global || source.path.endsWith('.mpx');
  const locale = string(member(options, 'locale')) ?? global?.locale;
  const fallback = string(member(options, 'fallbackLocale')) ?? global?.fallback;
  const inline = member(options, 'messages');
  const location = member(options, 'messagesPath');
  if (options.type !== 'object' || children(options).some(n => n.type === 'spread_element')) return;
  // Without its own resource this composer shares the global locale.
  if (!inline && !location) return global;
  let resource: string | undefined;
  let dictionary: Value | undefined;
  if (inline?.type === 'object') {
    const prefix = source.script.slice(0, inline.startIndex).replace(/[^\n]/g, ' ');
    dictionary = configuration(ctx, { ...source, config: prefix + inline.text, configJS: false });
  } else if (inline) {
    const binding = source.imports.get(inline.text);
    if (binding?.name === 'default') resource = binding.path;
  } else if (location) {
    let request = string(location);
    const fn = field(location, 'function');
    if (fn?.type === 'member_expression' && ['join', 'resolve'].includes(prop(fn) ?? '')) {
      const args = argsOf(location);
      const base = field(fn, 'object')?.text;
      const origin = base && exportedObject(location.tree.rootNode)?.modules.get(base);
      if ((origin === 'path' || origin === 'node:path') && args.length === 2 && args[0]?.text === '__dirname') {
        request = string(args[1]!);
      }
    }
    if (request && !/^\/|\\|:/.test(request)) resource = ctx.resolve(source.path, './' + request, 'script');
  }
  if (resource) {
    const contents = ctx.sources.get(resource);
    if (contents !== undefined) {
      source = ctx.child(source, resource) ?? { ...source, path: resource, source: contents, script: contents };
      dictionary = configuration(ctx, { ...source, config: contents, configJS: !/\.json5?$/.test(resource) });
    }
  }
  if (!dictionary?.fields) {
    const node = inline ?? location!;
    ctx.issue('unresolved_i18n_messages', { path: source.path, line: node.startPosition.row + 1, column: node.startPosition.column });
    return;
  }
  return { locale, fallback, dictionary, source, local };
}

function globalMessages(ctx: Analysis, file: string): Messages | undefined {
  const candidates: Messages[] = [];
  for (const name of ['webpack.config.js', 'webpack.config.cjs', 'vue.config.js', 'mpx.config.js']) {
    const unit = ctx.units.get(path.join(file, name));
    if (!unit?.script.includes('i18n')) continue;
    ctx.parse(unit, root => {
      const parsed = exportedObject(root);
      if (!parsed) return;
      const { config, fields, plugins, resolve } = parsed;
      const plugin = fields(fields(fields(config).get('pluginOptions')).get('mpx')).get('plugin');
      const options: Node[] = plugin ? [plugin] : [];
      for (const instance of children(fields(config).get('plugins') ?? null)) {
        if (instance.type !== 'new_expression' || !plugins.has(field(instance, 'constructor')?.text ?? '')) continue;
        const arg = argsOf(instance)[0];
        if (arg) options.push(arg);
      }
      for (const settings of options) {
        const obj = fields(settings).get('i18n');
        if (!obj) continue;
        const result = readMessages(ctx, unit, resolve(obj));
        if (result) candidates.push(result);
      }
    });
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

function translate(ctx: Analysis, messages: Messages, owner: string, call: Node, site: Site) {
  const argument = argsOf(call)[0];
  const name = string(argument ?? null);
  if (!name) {
    const diagnostic = { ...site, expression: argument?.text };
    ctx.issue('i18n_reference', diagnostic);
    return;
  }
  const dictionary = messages.dictionary?.fields;
  const locale = messages.locale ?? (dictionary?.size === 1 ? [...dictionary.keys()][0] : undefined);
  if (!locale) return;
  for (const language of new Set([locale, messages.fallback])) {
    if (!language) continue;
    let value = dictionary?.get(language);
    value = value?.fields?.get(name) ?? name.split('.').reduce<Value | undefined>((node, key) => node?.fields?.get(key), value);
    if (typeof value?.scalar !== 'string') continue;
    const key = ctx.bind(messages.source, '@translation:' + language + ':' + name, 'translation', value.site);
    ctx.bindings.get(key)!.name = name;
    const evidence = { ...site, locale: language, fallback: language !== locale, scope: messages.local ? 'local' : 'global' };
    ctx.link(owner, key, 'translates', evidence);
    return;
  }
  ctx.issue('unresolved_i18n_key', site);
}

function translations(ctx: Analysis, unit: Unit, root: Node, global?: Messages) {
  const component = unit.members.get('$component');
  if (!component) return;
  const { calls, lookup, changed, at } = staticCalls(ctx, unit, root);
  const access = new Map<string, { decl: Node; messages: Messages }>();
  const builtIn = unit.members.has('$t') ? undefined : global;
  for (const call of calls) {
    const fn = field(call, 'function');
    if (!fn || !isActive(ctx, call)) continue;
    const base = field(fn, 'object') ?? fn;
    const ref = unit.imports.get(base.text);
    if (ref && ref.path === '@mpxjs/core' && !lookup(base) && !changed(fn) &&
        (ref.name === 'useI18n' || (ref.name === 'default' && prop(fn) === 'useI18n'))) {
      const decl = call.parent;
      if (decl?.type !== 'variable_declarator') continue;
      const pattern = field(decl, 'name');
      const options = argsOf(call)[0];
      const messages = options ? readMessages(ctx, unit, options, global) : global;
      if (!pattern || !messages) continue;
      if (pattern.type === 'identifier') access.set(pattern.text + '.t', { decl, messages });
      else for (const alias of children(pattern)) {
        if ((field(alias, 'key') ?? alias).text === 't') access.set((field(alias, 'value') ?? alias).text, { decl, messages });
      }
    }
    const local = access.get(fn.text);
    const messages = fn.text === 'this.$t' ? builtIn : local && lookup(base)?.equals(local.decl) ? local.messages : undefined;
    if (messages && !changed(fn)) translate(ctx, messages, scriptOwner(ctx, unit, call) ?? component, call, at(call));
  }
  const exposed = moduleInfo(unit)?.exposure.get('t') === 't' ? access.get('t')?.messages : undefined;
  const point = templateSites(unit);
  for (const match of unit.template.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    const text = match[1]!;
    if (!/\bt\s*\(/.test(text)) continue;
    expression(text, node => {
      const calls = node.type === 'call_expression' ? [node] : node.descendantsOfType('call_expression');
      for (const call of calls) {
        const fn = field(call, 'function')?.text;
        const messages = fn === '$t' ? builtIn : fn === 't' ? exposed : undefined;
        if (messages) translate(ctx, messages, component, call, point(match.index + 2 + call.startIndex));
      }
    });
  }
}

export function connectModules(ctx: Analysis): void {
  const delayed = new Map<string, Access | null>();
  const catalogs = new Map<string, Messages | undefined>();
  for (const unit of ctx.units.values()) {
    const async = /\brequire\s*\.\s*async\b/.test(unit.script);
    const i18n = unit.members.has('$component') && (/useI18n|\$t\s*\(/.test(unit.script) || /\$t\s*\(/.test(unit.template));
    if (!async && !i18n) continue;
    let dir = path.dirname(unit.path);
    while (dir !== '.' && !ctx.sources.has(path.join(dir, 'package.json'))) dir = path.dirname(dir);
    if (i18n && !catalogs.has(dir)) catalogs.set(dir, globalMessages(ctx, dir));
    ctx.parse(unit.script.trim() ? unit : { ...unit, script: ';' }, root => {
      if (async) asyncLoads(ctx, unit, root, delayed);
      if (i18n) translations(ctx, unit, root, catalogs.get(dir));
    });
  }
  deferredEvents(ctx, delayed);
}
