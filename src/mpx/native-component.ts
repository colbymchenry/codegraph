import type { Node as Ast } from 'web-tree-sitter';
import { moduleInfo } from './script';
import { declaration, field, literal, templateSites, templateTags } from './template';
import type { Analysis, Site, Unit } from './types';

type Import = { request: string; exported: string };
type Registration = Import & Site & { tag: string };
type Target = Site & { label: string };
const items = (n?: Ast | null) => n?.namedChildren.filter(c => c.type !== 'comment') ?? [];
const location = (path: string, node: Ast) => ({
  path, line: node.startPosition.row + 1, column: node.startPosition.column,
});

// Keep the original request: resolving a normal script import loses the
// distinction between a shared .rn file and a missing platform override.
function imports(root: Ast) {
  const result = new Map<string, Import | null>();
  for (const stmt of items(root)) {
    if (stmt.type !== 'import_statement' || /^import\s+type\b/.test(stmt.text)) continue;
    const request = literal(field(stmt, 'source'));
    if (!request) continue;
    for (const child of items(items(stmt).find(n => n.type === 'import_clause'))) {
      for (const part of child.type === 'named_imports' ? items(child) : [child]) {
        if (/^type\s/.test(part.text)) continue;
        const exported = part.type === 'identifier' ? 'default' : part.type === 'namespace_import' ? '*' : field(part, 'name')?.text;
        const local = field(part, 'alias')?.text ?? part.lastNamedChild?.text ?? part.text;
        if (exported) result.set(local, result.has(local) ? null : { request, exported });
      }
    }
  }
  return result;
}

function registrations(ctx: Analysis, unit: Unit, root: Ast) {
  const script = moduleInfo(unit);
  if (!script) return [];
  const options: Ast[] = [];
  for (const stmt of items(root)) {
    const call = stmt.type === 'expression_statement' ? stmt.firstNamedChild : field(stmt, 'value');
    if (call?.type !== 'call_expression') continue;
    const args = items(field(call, 'arguments'));
    const obj = args[0];
    if (!obj || obj.type !== 'object') continue;
    if (script.optionRoots.has(obj.startIndex) || (unit.setup && args.length === 1
      && field(call, 'function')?.text === 'defineOptions' && !unit.imports.has('defineOptions')
      && !declaration(call, 'defineOptions'))) options.push(obj);
  }
  if (options.length !== 1) return [];
  const byName = imports(root);
  const path = unit.scriptPath ?? unit.path;
  const result = new Map<string, Registration | null>();
  for (const entry of items(options[0]).reverse()) {
    const key = field(entry, 'key') ?? field(entry, 'name') ?? entry;
    if (key.type === 'computed_property_name') {
      const hook = byName.get(key.firstNamedChild?.text ?? '');
      if (hook?.request === '@mpxjs/core' && hook.exported === 'REACTHOOKSEXEC') continue;
      return [];
    }
    if (entry.type === 'spread_element') return [];
    if ((literal(key) ?? key.text) !== 'components') continue;
    const table = field(entry, 'value');
    if (table?.type !== 'object') return [];
    for (const prop of items(table)) {
      const name = field(prop, 'key') ?? prop;
      if (!/^(string|property_identifier|shorthand_property_identifier)$/.test(name.type)) return [];
      const tag = literal(name) ?? name.text;
      const value = field(prop, 'value') ?? prop;
      const base = field(value, 'object')?.text ?? value.text;
      const imp = byName.get(base);
      const exported = imp?.exported === '*' ? field(value, 'property')?.text : base === value.text && imp?.exported;
      const point = { ...location(path, name), tag };
      if (result.has(tag)) {
        ctx.issue('ambiguous_rn_component', point);
        result.set(tag, null);
      } else if (imp && exported && !script.writes.has(base) && !script.writes.has(value.text)) {
        result.set(tag, { ...point, request: imp.request, exported });
      } else result.set(tag, null);
    }
    break;
  }
  return [...result.values()].filter((r): r is Registration => !!r);
}

// A JSX value in an object, conditional test or nested callback does not
// establish that the component itself can return JSX.
function renders(value: Ast, deps: ReturnType<typeof imports>) {
  if (value.type === 'call_expression') {
    const fn = field(value, 'function');
    const dep = deps.get(field(fn, 'object')?.text ?? fn?.text ?? '');
    const name = dep?.exported === '*' || dep?.exported === 'default' ? field(fn, 'property')?.text : dep?.exported;
    const inner = items(field(value, 'arguments'))[0];
    if (dep?.request !== 'react' || !/^(memo|forwardRef)$/.test(name ?? '') || !inner) return false;
    value = inner;
  }
  if (value.type === 'class_declaration') {
    const method = items(field(value, 'body')).find(m => m.type === 'method_definition'
      && field(m, 'name')?.text === 'render' && !/^(get|set|static)\s/.test(m.text));
    if (!method) return false;
    value = method;
  }
  const functions = /^(function_declaration|function_expression|method_definition|arrow_function)$/;
  const body = field(value, 'body');
  if (!functions.test(value.type) || !body || value.hasError) return false;
  const pending = body.type === 'statement_block' ? [body] : [];
  const results = pending.length ? [] : [body];
  while (pending.length) {
    const n = pending.pop()!;
    if (n.type === 'return_statement') results.push(...items(n));
    else if (!functions.test(n.type) && !/^(class|class_declaration|generator_function)/.test(n.type)) pending.push(...items(n));
  }
  while (results.length) {
    const n = results.pop()!;
    if (n.type === 'jsx_element' || n.type === 'jsx_self_closing_element') return true;
    if (/^(parenthesized_expression|as_expression|satisfies_expression|non_null_expression)$/.test(n.type)) {
      if (n.firstNamedChild) results.push(n.firstNamedChild);
    } else if (n.type === 'ternary_expression') {
      results.push(field(n, 'consequence')!, field(n, 'alternative')!);
    } else if (n.type === 'binary_expression') {
      const op = field(n, 'operator')?.text;
      if (op === '||' || op === '??') results.push(field(n, 'left')!);
      if (op === '&&' || op === '||' || op === '??') results.push(field(n, 'right')!);
    } else if (n.type === 'sequence_expression' && n.lastNamedChild) results.push(n.lastNamedChild);
  }
  return false;
}

function moduleExports(path: string, root: Ast) {
  const locals = new Map<string, Target | null>();
  const names = new Map<string, string | Import | null>();
  const stars: string[] = [];
  const deps = imports(root);
  const publish = (name: string, target: string | Import) => names.set(name, names.has(name) ? null : target);
  for (const stmt of items(root)) {
    const exposing = stmt.type === 'export_statement';
    if (exposing && /^export\s+type\b/.test(stmt.text)) continue;
    const request = literal(field(stmt, 'source'));
    if (exposing && request && stmt.children.some(c => c.type === '*')) stars.push(request);
    if (exposing) for (const spec of items(items(stmt).find(n => n.type === 'export_clause'))) {
      const name = field(spec, 'name')?.text;
      if (name && !/^type\s/.test(spec.text)) publish(field(spec, 'alias')?.text ?? name,
        request ? { request, exported: name } : name);
    }
    const defaulted = exposing && stmt.children.some(c => c.type === 'default');
    const obj = exposing ? field(stmt, 'declaration') ?? field(stmt, 'value') : stmt;
    if (!obj) continue;
    if (defaulted && obj.type === 'identifier') { publish('default', obj.text); continue; }
    const vars = /^(lexical_declaration|variable_declaration)$/.test(obj.type);
    for (const entry of vars ? items(obj) : [obj]) {
      const id = field(entry, 'name');
      if (!id && !defaulted) continue;
      const label = id?.text ?? 'default';
      const value = vars ? field(entry, 'value') : entry;
      locals.set(label, !locals.has(label) && value && renders(value, deps)
        ? { ...location(path, id ?? entry), label } : null);
      if (exposing) publish(defaulted ? 'default' : label, label);
    }
  }
  for (const write of root.descendantsOfType(['assignment_expression', 'augmented_assignment_expression', 'update_expression'])) {
    const lhs = field(write, 'left') ?? field(write, 'argument');
    if (lhs) locals.set(lhs.text, null);
  }
  return { names, locals, stars };
}

export function nativeSource(ctx: Analysis, issuer: string, request: string): string | undefined {
  const mode = ctx.profile.mode;
  if (!mode || !/^(ios|android|harmony)$/.test(mode)) return;
  if (!/^(\.\.?\/|@?\/)/.test(request)) return;
  const resolved = ctx.resolve(issuer, request);
  if (resolved && /\.(android|harmony|ios)\.[jt]sx?$/.test(resolved)) {
    return resolved.includes('.' + mode + '.') || resolved.includes('.ios.') ? resolved : undefined;
  }
  // Android and Harmony prefer an iOS implementation over the common RN
  // module when there is no exact platform match.
  if (mode !== 'ios') {
    const ext = /\.[jt]sx?$/.exec(request)?.[0];
    const stem = ext ? request.slice(0, -ext.length) : request;
    for (const base of ext ? [stem] : [stem, stem + '/index']) {
      for (const suffix of ext ? [ext] : ['.ts', '.js', '.tsx', '.jsx']) {
        const target = ctx.resolve(issuer, base + '.ios' + suffix);
        if (target?.endsWith('.ios' + suffix)) return target;
      }
    }
  }
  return resolved && /\.[cm]?[jt]sx?$/.test(resolved) ? resolved : undefined;
}

export function connectNativeComponents(ctx: Analysis): void {
  const platform = ctx.profile.mode;
  if (!platform || !/^(ios|android|harmony)$/.test(platform)) return;
  const cache = new Map<string, ReturnType<typeof moduleExports>>();
  const auxiliary = new Map<string, Unit>();
  function module(path: string) {
    let unit = ctx.units.get(path) ?? auxiliary.get(path);
    if (!unit) {
      const source = ctx.sources.get(path)!;
      unit = { path, source, script: source, config: '', configJS: false, template: '', mount: '',
        imports: new Map(), members: new Map(), components: new Map() };
      auxiliary.set(path, unit);
    }
    return unit;
  }
  function resolve(entry: Registration) {
    const queue = [entry];
    const seen = new Set<string>();
    const targets = new Map<string, Target>();
    for (const { path, request, exported } of queue) {
      const source = nativeSource(ctx, path, request);
      if (!source || queue.length > 64) return;
      const id = source + '#' + exported;
      if (seen.has(id)) continue;
      seen.add(id);
      if (!cache.has(source)) ctx.parse(module(source), root => cache.set(source, moduleExports(source, root)));
      const info = cache.get(source);
      if (!info) return;
      const name = info.names.get(exported);
      if (typeof name === 'string') {
        const target = info.locals.get(name);
        if (!target) return;
        targets.set(source + '#' + name, target);
      } else if (name) queue.push({ ...entry, ...name, path: source });
      else if (name === null) return;
      else if (exported !== 'default') for (const star of info.stars) queue.push({ ...entry, request: star, exported, path: source });
    }
    return targets.size === 1 ? targets.values().next().value : undefined;
  }
  for (const unit of ctx.units.values()) {
    const owner = unit.members.get('$component');
    if (!owner || !unit.script.includes('components')) continue;
    let entries: Registration[] = [];
    ctx.parse(unit, root => { entries = registrations(ctx, unit, root); });
    if (!entries.length) continue;
    const tags = templateTags(ctx, unit);
    const at = templateSites(unit);
    for (const entry of entries) {
      const { request, exported, tag } = entry;
      if (unit.components.has(tag) || tags.some(t => t.name === tag && t.extension)) {
        ctx.issue('ambiguous_rn_component', entry);
        continue;
      }
      let key: string;
      let fallback = false;
      if (request === 'react-native' && !['default', '*'].includes(exported)) {
        key = ctx.bind(unit, '@rn_builtin:' + exported, 'rn_builtin', entry);
        ctx.bindings.get(key)!.name = exported;
      } else {
        const target = resolve(entry);
        if (!target) { ctx.issue('unresolved_rn_component', entry); continue; }
        fallback = platform !== 'ios' && /\.ios\.[jt]sx?$/.test(target.path);
        key = ctx.bind(module(target.path), '@rn:' + target.label, 'rn_component', target);
        ctx.bindings.get(key)!.name = target.label;
      }
      const evidence = { ...entry, platform, fallback, fallbackPlatform: fallback ? 'ios' : undefined };
      ctx.link(owner, key, 'component', evidence);
      for (const t of tags) {
        if (t.name !== tag || t.invalid) continue;
        ctx.link(owner, key, 'uses', { ...evidence, ...at(t.offset) }, owner + ':rn:' + t.offset);
      }
    }
  }
}
