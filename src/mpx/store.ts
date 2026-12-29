import type { Node as Ast } from 'web-tree-sitter';
import type { Analysis, Site, Unit } from './types';
import { addStoreLocal, addStoreRange, moduleInfo, scriptOwner, scriptTarget } from './script';
import { declaration, field, isActive, literal } from './template';

type Section = 'actions' | 'mutations' | 'state' | 'getters';
const sections = { actions: 'action', mutations: 'mutation', state: 'state', getters: 'getter' } as const;
const maps = new Map<string, Section>([
  ['mapActions', 'actions'], ['mapMutations', 'mutations'],
  ['mapState', 'state'], ['mapGetters', 'getters'],
  ['mapStateToRefs', 'state'], ['mapGettersToRefs', 'getters'],
]);
interface Store {
  pinia: boolean;
  withThis: boolean;
  members: Map<string, string | null>;
  deps: Map<string, string>;
  stateDeps: Map<string, string>;
  pending: Array<{ src: string; section: Section; target: string; site: Site; write: boolean }>;
  unqualified: Map<string, string | null>;
  overridden: Set<string>;
}

function at(unit: Unit, node: Ast): Site {
  return { path: unit.scriptPath ?? unit.path, line: node.startPosition.row + 1, column: node.startPosition.column };
}

function prop(node: Ast): string | undefined {
  const key = field(node, 'key') ?? field(node, 'name') ?? node;
  return literal(key) ?? (/^[\w$]+$/.test(key.text) ? key.text : undefined);
}

function unwrap(node: Ast): Ast {
  while (['parenthesized_expression', 'as_expression', 'satisfies_expression'].includes(node.type) && node.firstNamedChild) {
    node = node.firstNamedChild;
  }
  return node;
}

function args(call: Ast): Ast[] {
  return field(call, 'arguments')?.namedChildren.filter(n => n.type !== 'comment') ?? [];
}

function declarations(root: Ast): Ast[] {
  return root.namedChildren.flatMap(stmt => {
    const decl = field(stmt, 'declaration') ?? stmt;
    return decl.type === 'lexical_declaration' ? decl.namedChildren : [decl];
  });
}

function exposedObject(fn: Ast): Ast | undefined {
  const body = field(fn, 'body');
  if (!body) return;
  if (body.type !== 'statement_block') return unwrap(body);
  const returns = body.namedChildren.filter(n => n.type === 'return_statement');
  const expr = returns.length === 1 && returns[0]!.firstNamedChild;
  return expr ? unwrap(expr) : undefined;
}

function imported(unit: Unit, name: string): string | undefined {
  const ref = unit.imports.get(name);
  return ref && ref.path + '#' + (ref.name || 'default');
}

function register(map: Map<string, string | null>, name: string, value: string): void {
  map.set(name, map.has(name) && map.get(name) !== value ? null : value);
}

// Keep the declared name searchable when bind disambiguates factories.
function bindMember(ctx: Analysis, unit: Unit, label: string, section: Section, node: Ast): string {
  const id = ctx.bind(unit, label, sections[section], at(unit, node), node.endPosition.row + 1);
  ctx.bindings.get(id)!.name = label.replace(/^@state:/, '');
  return id;
}

// Follow object literals through local constants, imported defaults and static
// spreads. Keep an AST only while its own parser callback is alive.
function object(ctx: Analysis, unit: Unit, value: Ast,
  visit: (unit: Unit, member: Ast) => void, seen = new Set<string>()): void {
  const id = unit.path + ':' + value.startIndex;
  if (seen.has(id) || seen.size >= 128) return;
  seen.add(id);
  const node = unwrap(value);
  if (node.type === 'object') {
    for (const member of node.namedChildren) {
      if (member.type === 'spread_element' && member.firstNamedChild) {
        object(ctx, unit, member.firstNamedChild, visit, seen);
      } else if (member.type !== 'comment') visit(unit, member);
    }
  } else if (node.type === 'call_expression' &&
    /^create(?:Actions|Mutations|Getters|State)(?:WithThis)?$/.test(field(node, 'function')?.text ?? '')) {
    const arg = args(node)[0];
    if (arg) object(ctx, unit, arg, visit, seen);
  } else if (node.type === 'identifier' || node.type === 'shorthand_property_identifier') {
    const ref = unit.imports.get(node.text);
    const target = ref && ctx.child(unit, ref.path);
    const follow = (file: Unit, root: Ast, name: string): void => {
      const decl = declarations(root).find(d => name === 'default'
        ? d.type === 'export_statement' && d.children.some(c => c.type === 'default')
        : field(d, 'name')?.text === name);
      const next = decl && field(decl, 'value');
      if (next) object(ctx, file, next, visit, seen);
    };
    if (target) ctx.parse(target, root => follow(target, root, ref.name || 'default'));
    else if (!ref) follow(unit, node.tree.rootNode, node.text);
  }
}

function aliases(pattern: Ast, visit: (local: string, name: string) => void): void {
  for (const entry of pattern.namedChildren) {
    const source = prop(entry);
    const local = field(entry, 'value') ?? entry;
    if (source && /^[\w$]+$/.test(local.text)) visit(local.text, source);
  }
}

function isShadowed(site: Ast, name: string, boundary: Ast): boolean {
  for (let parent = site.parent; parent && !parent.equals(boundary); parent = parent.parent) {
    if (name === 'this' && ['function_expression', 'function_declaration', 'method_definition'].includes(parent.type)) return true;
    const params = field(parent, 'parameters') ?? field(parent, 'parameter');
    if (params && (params.text === name || params.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])
      .some(p => p.text === name))) return true;
    if (parent.type === 'statement_block' && declarations(parent).some(d => field(d, 'name')?.text === name)) return true;
  }
  return false;
}

function commandSite(unit: Unit, call: Ast, boundary?: Ast): Site {
  const site: Site & { candidate?: string; deferred?: boolean } = at(unit, call);
  const param = args(call)[0];
  if (param?.type === 'object' && param.namedChildren.every(n => n.type === 'pair' || n.type === 'comment')) {
    const type = param.namedChildren.filter(n => prop(n) === 'type');
    if (type.length === 1) site.candidate = literal(field(type[0]!, 'value'));
  }
  for (let p = call.parent; boundary && p && !p.equals(boundary); p = p.parent) {
    if (p.type === 'arguments' && /\.(?:then|catch|finally)$/.test(field(p.parent, 'function')?.text ?? '')) site.deferred = true;
  }
  return site;
}

// Record accesses until all modules and explicit deps have been collected.
function inspectBody(ctx: Analysis, store: Store, unit: Unit, fn: Ast, src: string, section: Section, prefix: string): void {
  const body = field(fn, 'body');
  if (!body) return;
  const names = new Map<string, string>();
  if (store.withThis || store.pinia) names.set('this', '');
  else {
    const roles = section === 'actions' ? [''] : ['state', 'getters', 'rootState', 'rootGetters'];
    field(fn, 'parameters')?.namedChildren.forEach((p, i) => {
      const arg = field(p, 'pattern') ?? p;
      if (arg.type === 'object_pattern' && section === 'actions') aliases(arg, (local, name) => names.set(local, name));
      else if (roles[i] !== undefined) names.set(arg.text, roles[i]);
    });
  }
  for (const decl of declarations(body)) {
    const pattern = field(decl, 'name');
    if (pattern?.type === 'object_pattern' && names.get(field(decl, 'value')?.text ?? '') === '') {
      aliases(pattern, (local, name) => names.set(local, name));
    }
  }
  const changed = assignments(body);
  for (const n of body.descendantsOfType(['call_expression', 'member_expression'])) {
    const call = n.type === 'call_expression';
    const expr = call ? field(n, 'function') : n;
    if (!expr || !/^[\w$]+(?:\.[\w$]+)*$/.test(expr.text)) continue;
    const [receiver, ...path] = expr.text.split('.');
    const base = names.get(receiver!);
    if (base === undefined || changed.has(receiver!) || (call && changed.has(expr.text)) || isShadowed(n, receiver!, body) || !isActive(ctx, n)) continue;
    if (base) path.unshift(base);
    const [op, ...rest] = path;
    const site = call ? commandSite(unit, n, body) : at(unit, n);
    if (call && (op === 'commit' || op === 'dispatch') && !rest.length) {
      const target = literal(args(n)[0] ?? null) ?? '';
      store.pending.push({ src, section: op === 'commit' ? 'mutations' : 'actions', target, site, write: false });
    } else if (op && store.pinia && !rest.length && receiver === 'this') {
      store.pending.push({ src, section: call ? 'actions' : 'state', target: op, site, write: isWrite(n) });
    } else if (!call && op && /^(?:state|getters|rootState|rootGetters)$/.test(op) && rest.length) {
      if (n.parent?.type === 'member_expression' && !isWrite(n)) continue;
      const key = (op.startsWith('root') ? '' : prefix) + rest.join('.');
      store.pending.push({ src, section: op.toLowerCase().endsWith('state') ? 'state' : 'getters',
        target: key, site, write: isWrite(n) });
    }
  }
}

function assignments(root: Ast): Set<string> {
  const result = new Set<string>();
  for (const expr of root.descendantsOfType('assignment_expression')) {
    const left = field(expr, 'left');
    if (left) result.add(left.text);
  }
  return result;
}

function isWrite(n: Ast): boolean {
  const parent = n.parent;
  if (parent?.type === 'member_expression' && parent.parent?.type === 'call_expression' &&
    field(parent, 'property')?.text === 'forEach') {
    const callback = args(parent.parent)[0];
    if (!callback) return false;
    const parameter = field(callback, 'parameter') ?? field(callback, 'parameters')?.firstNamedChild;
    const item = parameter && (field(parameter, 'pattern') ?? parameter);
    if (item?.type !== 'identifier' || assignments(callback).has(item.text)) return false;
    return callback.descendantsOfType(['assignment_expression', 'augmented_assignment_expression', 'update_expression'])
      .some(write => {
        const target = field(write, 'left') ?? field(write, 'argument');
        return target?.type === 'member_expression' && field(target, 'object')?.text === item.text &&
          !isShadowed(write, item.text, callback);
      });
  }
  if (parent?.type === 'member_expression' && parent.parent?.type === 'call_expression' &&
    /^(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin)$/.test(field(parent, 'property')?.text ?? '')) return true;
  return !!parent && (parent.type === 'update_expression' ||
    (parent.type.endsWith('assignment_expression') && !!field(parent, 'left')?.equals(n)));
}

// Preflight the full module tree before registering any method ranges or
// bindings. Count uses (a shared definition can expand at many mounts).
function withinModuleLimit(ctx: Analysis, unit: Unit, options: Ast): boolean {
  let count = 0;
  function check(owner: Unit, value: Ast): void {
    if (++count > 128) return;
    object(ctx, owner, value, (file, item) => {
      if (prop(item) !== 'modules') return;
      object(ctx, file, field(item, 'value') ?? item, (child, member) => {
        if (count <= 128 && prop(member)) check(child, field(member, 'value') ?? member);
      });
    });
  }
  check(unit, options);
  return count <= 128;
}

function collect(ctx: Analysis, store: Store, unit: Unit, options: Ast, prefix = ''): void {
  object(ctx, unit, options, (file, item) => {
    const name = prop(item);
    const value = field(item, 'value') ?? item;
    if (name === 'modules' || name === 'deps') {
      object(ctx, file, value, (owner, member) => {
        const child = prop(member);
        if (!child) return;
        const def = field(member, 'value') ?? member;
        if (name === 'modules') collect(ctx, store, owner, def, prefix + child + '.');
        else {
          const dep = imported(owner, def.text);
          if (dep) {
            store.deps.set(child, dep);
            store.stateDeps.set(prefix + child, dep);
          }
        }
      });
      return;
    }
    if (!name || !Object.hasOwn(sections, name)) return;
    const section = name as Section;
    const container = section === 'state' ? exposedObject(value) ?? value : value;
    object(ctx, file, container, (owner, member) => {
      const key = prop(member);
      if (!key) return;
      const fn = field(member, 'value') ?? member;
      if (section !== 'state' && !field(fn, 'body')) return;
      const label = section === 'state' ? '@state:' + prefix + key : key;
      const id = bindMember(ctx, owner, label, section, member);
      register(store.members, section + ':' + prefix + key, id);
      if (prefix && section !== 'state') store.unqualified.set(section + ':' + key, id);
      if (section !== 'state') {
        addStoreRange(owner, id, fn);
        inspectBody(ctx, store, owner, fn, id, section, prefix);
      }
    });
  });
}

function setup(ctx: Analysis, store: Store, unit: Unit, fn: Ast): void {
  const body = field(fn, 'body');
  const visible = exposedObject(fn);
  if (!body || visible?.type !== 'object') return;
  const locals = declarations(body);
  const fields = new Map<string, string>();
  const actions: [string, Ast][] = [];
  const methods = new Map<string, string>();
  for (const item of visible.namedChildren) {
    const name = prop(item);
    if (!name) continue;
    const source = field(item, 'value') ?? item;
    const decl = locals.find(d => field(d, 'name')?.text === source.text) ?? source;
    const value = field(decl, 'value') ?? decl;
    const action = !!field(value, 'body');
    const id = bindMember(ctx, unit, action ? name : '@state:' + name, action ? 'actions' : 'state', decl);
    register(store.members, (action ? 'actions:' : 'state:') + name, id);
    if (action) {
      addStoreRange(unit, id, value);
      actions.push([id, value]);
      methods.set(source.text, id);
    } else {
      fields.set(source.text, id);
      if (field(value, 'function')?.text === 'computed') actions.push([id, value]);
    }
  }
  for (const [id, action] of actions) {
    for (const call of action.descendantsOfType('call_expression')) {
      const name = field(call, 'function')?.text;
      const target = name && methods.get(name);
      if (target && !isShadowed(call, name, action) && isActive(ctx, call)) ctx.link(id, target, 'calls', at(unit, call));
    }
    for (const node of action.descendantsOfType('member_expression')) {
      const receiver = field(node, 'object')?.text;
      const target = receiver && fields.get(receiver);
      if (target && field(node, 'property')?.text === 'value' && !isShadowed(node, receiver, action)) {
        ctx.link(id, target, isWrite(node) ? 'writes' : 'reads', at(unit, node));
      }
    }
  }
}

function resolve(stores: Map<string, Store>, store: Store, section: Section, key: string): string | undefined {
  const parts = key.split('.');
  let name = '';
  for (const part of parts) {
    name = name ? name + '.' + part : part;
    const member = section + ':' + name;
    if (section === 'state' && store.members.has(member)) return store.members.get(member) ?? undefined;
    const dep = (section === 'state' ? store.stateDeps : store.deps).get(name);
    if (dep && !store.members.has(member)) {
      const next = stores.get(dep);
      if (!next) return;
      store = next;
      name = '';
    }
  }
  const member = section + ':' + name;
  return (store.unqualified.has(member) ? store.unqualified : store.members).get(member) ?? undefined;
}

function loadStores(ctx: Analysis): Map<string, Store> {
  const stores = new Map<string, Store>();
  for (const unit of ctx.units.values()) {
    if (!/\b(?:createStore(?:WithThis)?|defineStore)\b/.test(unit.script)) continue;
    ctx.parse(unit, root => {
      const changed = assignments(root);
      for (const decl of declarations(root)) {
        const value = field(decl, 'value');
        if (value?.type !== 'call_expression') continue;
        const ref = unit.imports.get(field(value, 'function')?.text ?? '');
        if (!ref || !['@mpxjs/core', '@mpxjs/pinia', 'pinia'].includes(ref.path)) continue;
        const factory = ref.name;
        if (!/^(?:createStore(?:WithThis)?|defineStore)$/.test(factory)) continue;
        const pinia = factory === 'defineStore';
        const options = args(value)[pinia ? 1 : 0];
        if (!options) continue;
        const store: Store = { pinia, withThis: factory === 'createStoreWithThis',
          members: new Map(), deps: new Map(), stateDeps: new Map(), pending: [], unqualified: new Map(), overridden: new Set() };
        if (pinia && field(options, 'body')) setup(ctx, store, unit, options);
        else if (!withinModuleLimit(ctx, unit, options)) {
          ctx.issue('store_module_limit', at(unit, value));
          continue;
        } else collect(ctx, store, unit, options);
        const name = field(decl, 'name')?.text ?? 'default';
        if (changed.has(name)) continue;
        for (const lhs of changed) if (lhs.startsWith(name + '.')) store.overridden.add(lhs.slice(name.length + 1));
        stores.set(unit.path + '#local:' + name, store);
        const stmt = decl.type === 'export_statement' ? decl : decl.parent?.parent;
        if (stmt?.type === 'export_statement') stores.set(unit.path + '#' + name, store);
        for (const exported of root.namedChildren) {
          if (exported.type !== 'export_statement') continue;
          if (field(exported, 'value')?.text === name) stores.set(unit.path + '#default', store);
          for (const spec of exported.descendantsOfType('export_specifier')) {
            if (field(spec, 'name')?.text === name) {
              stores.set(unit.path + '#' + (field(spec, 'alias')?.text ?? name), store);
            }
          }
        }
      }
    });
  }
  return stores;
}

function mapMembers(ctx: Analysis, stores: Map<string, Store>, unit: Unit, store: Store,
  call: Ast, operation: string, section: Section): void {
  const params = args(call);
  const shape = params.at(-1);
  const namespace = params.length > 1 ? literal(params[0] ?? null) : '';
  if (!shape || namespace === undefined || !['array', 'object'].includes(shape.type)) return;
  const refs = operation.endsWith('ToRefs');
  const names = new Map<string, string>();
  if (refs) {
    const decl = call.parent;
    const pattern = decl && field(decl, 'name');
    if (pattern?.type !== 'object_pattern') return;
    aliases(pattern, (local, source) => names.set(source, local));
  } else {
    const container = call.parent?.parent?.parent;
    if (call.parent?.type !== 'spread_element' || !container || !['computed', 'methods'].includes(prop(container) ?? '')) return;
  }
  for (const item of shape.namedChildren) {
    if (item.type === 'comment') continue;
    const key = literal(field(item, 'value') ?? item);
    const alias = prop(item);
    const name = refs && alias ? names.get(alias) : alias;
    const site = at(unit, item);
    if (!name || !key) continue;
    const target = resolve(stores, store, section, namespace ? namespace + '.' + key : key);
    if (!target) {
      ctx.issue('unresolved_store_mapping', site);
      continue;
    }
    const command = section === 'actions' || section === 'mutations';
    if (refs) {
      localMember(ctx, unit, name, target, site);
      continue;
    }
    const src = ctx.bind(unit, command ? name : '@field:' + name, command ? 'method' : 'field', site);
    register(unit.members, name, src);
    if (unit.members.get(name) === src) ctx.link(src, target, command ? 'calls' : 'reads', site);
  }
}

function localMember(ctx: Analysis, unit: Unit, name: string, target: string, site: Site) {
  const script = moduleInfo(unit);
  const exposed = script && [...script.exposure].find(([, local]) => local === name);
  if (exposed && !script?.writes.has(name)) {
    const command = ctx.bindings.get(target)?.kind === 'action';
    const key = ctx.bind(unit, command ? exposed[0] : '@field:' + exposed[0], command ? 'handler' : 'field', site);
    ctx.link(key, target, command ? 'calls' : 'reads', site);
    target = key;
  }
  addStoreLocal(unit, name, target);
}

interface Instance {
  id: string;
  store: Store;
  extensions: Map<string, string>;
}

// Only a plugin registered on this explicit container before the first
// factory call can supply an extension. Reusing the factory keeps that set.
function piniaInstances(ctx: Analysis, unit: Unit, root: Ast,
  local: (name: string) => Store | undefined, changed: Set<string>): Map<string, Instance> {
  const instances = new Map<string, Instance>();
  const containers = new Map<string, Map<Store, Map<string, string>>>();
  const declarationsHere = declarations(root);
  for (const decl of declarationsHere) {
    const pattern = field(decl, 'name');
    const value = field(decl, 'value');
    if (!pattern || !value) continue;
    const expr = unwrap(value);
    const callee = field(expr, 'function')?.text;
    if (pattern.type === 'identifier' && callee && !changed.has(pattern.text)) {
      const ref = unit.imports.get(callee);
      if (ref?.name === 'createPinia' && ['@mpxjs/pinia', 'pinia'].includes(ref.path)) {
        containers.set(pattern.text, new Map());
        continue;
      }
      const store = local(callee);
      if (!store?.pinia) continue;
      const id = ctx.bind(unit, '@store:' + pattern.text, 'store_instance', at(unit, pattern));
      const binding = ctx.bindings.get(id)!;
      binding.factory = callee;
      binding.name = pattern.text;
      const container = args(expr)[0]?.text;
      const cache = container && containers.get(container);
      const extensions = new Map<string, string>();
      if (container && cache && !cache.has(store)) {
        for (const stmt of root.namedChildren) {
          if (stmt.startIndex >= decl.startIndex) break;
          const call = stmt.type === 'expression_statement' && stmt.firstNamedChild;
          if (!call || field(call, 'function')?.text !== container + '.use') continue;
          const plugin = args(call)[0];
          if (!plugin) continue;
          const fn = declarationsHere.find(d => field(d, 'name')?.text === plugin.text) ?? plugin;
          const exposed = exposedObject(field(fn, 'value') ?? fn);
          if (exposed?.type !== 'object') continue;
          for (const method of exposed.namedChildren) {
            const name = prop(method);
            const body = field(method, 'value') ?? method;
            if (!name || !field(body, 'body') || store.members.has('actions:' + name) || store.members.has('state:' + name)) continue;
            const key = ctx.bind(unit, '@plugin:' + container + ':' + name, 'function', at(unit, method), method.endPosition.row + 1);
            addStoreRange(unit, key, body);
            extensions.set(name, key);
          }
        }
        cache.set(store, extensions);
      }
      const active = cache && cache.get(store) || extensions;
      instances.set(pattern.text, { id, store, extensions: active });
      for (const target of active.values()) ctx.link(id, target, 'extends_store', at(unit, pattern));
    } else if (pattern.type === 'object_pattern') {
      const refs = callee && unit.imports.get(callee);
      const obj = refs && refs.name === 'storeToRefs' && ['@mpxjs/pinia', 'pinia'].includes(refs.path)
        ? args(expr)[0] : expr;
      const instance = obj && instances.get(obj.text);
      if (!instance) continue;
      aliases(pattern, (name, key) => {
        const target = instance.store.members.get('state:' + key) ??
          (!callee ? instance.store.members.get('actions:' + key) ?? instance.extensions.get(key) : undefined);
        if (target && !changed.has(name)) localMember(ctx, unit, name, target, at(unit, pattern));
      });
    }
  }
  return instances;
}

function subscribe(ctx: Analysis, unit: Unit, instance: Instance, call: Ast, api: string): void {
  const callback = args(call)[0];
  if (!callback) return;
  const target = callback.type === 'identifier' ? scriptTarget(unit, callback.text, 'local') : undefined;
  if (!target && !field(callback, 'body')) return;
  const site = { ...at(unit, call), api, deferred: true };
  const key = ctx.bind(unit, '@' + api + ':' + call.startIndex, 'callback', site, callback.endPosition.row + 1);
  ctx.link(instance.id, key, 'subscribes', site);
  const invocation = { ...at(unit, callback), deferred: true };
  if (target) ctx.link(key, target, 'calls', invocation);
  else addStoreRange(unit, key, callback);
}

function consumers(ctx: Analysis, stores: Map<string, Store>, unit: Unit, root: Ast): void {
  const local = (name: string): Store | undefined => stores.get(imported(unit, name) ?? unit.path + '#local:' + name);
  const changed = assignments(root);
  const instances = piniaInstances(ctx, unit, root, local, changed);
  const possibleInstances = new Set(instances.keys());
  for (const decl of root.descendantsOfType('variable_declarator')) {
    const callee = field(field(decl, 'value'), 'function')?.text;
    const name = field(decl, 'name');
    if (callee && name?.type === 'identifier' && local(callee)?.pinia) possibleInstances.add(name.text);
  }
  for (const call of root.descendantsOfType('call_expression')) {
    const fn = field(call, 'function');
    if (fn?.type !== 'member_expression') continue;
    const receiver = field(fn, 'object');
    const op = field(fn, 'property')?.text;
    if (receiver?.type !== 'identifier' || !op) continue;
    if (!possibleInstances.has(receiver.text) && !local(receiver.text)) continue;
    let instance = instances.get(receiver.text);
    if (isShadowed(call, receiver.text, root)) {
      // Pinia instances can be block-local. Resolve each use to its own
      // declaration, never to a like-named top-level instance.
      const decl = declaration(call, receiver.text);
      const value = field(decl ?? null, 'value');
      const factory = field(value, 'function')?.text;
      if (!decl || !factory || decl.startIndex >= call.startIndex || isShadowed(decl, factory, root)) continue;
      const scoped = local(factory);
      if (!scoped?.pinia) continue;
      const id = ctx.bind(unit, '@store:' + receiver.text + ':' + decl.startIndex, 'store_instance', at(unit, decl));
      const binding = ctx.bindings.get(id)!;
      binding.factory = factory;
      binding.name = receiver.text;
      instance = { id, store: scoped, extensions: new Map() };
    }
    const store = instance?.store ?? local(receiver.text);
    if (!store || changed.has(receiver.text) || changed.has(fn.text) || store.overridden.has(op) ||
      !isActive(ctx, call)) continue;
    const section = maps.get(op);
    if (section && !store.pinia) {
      mapMembers(ctx, stores, unit, store, call, op, section);
      continue;
    }
    if (instance && (op === '$subscribe' || op === '$onAction')) {
      subscribe(ctx, unit, instance, call, op);
      continue;
    }
    if (store.pinia ? !instance : op !== 'commit' && op !== 'dispatch') continue;
    const site = instance ? { ...at(unit, call), storeInstance: instance.id } : commandSite(unit, call);
    const owner = scriptOwner(ctx, unit, call);
    if (!owner) continue;
    const target = store.pinia ? op : literal(args(call)[0] ?? null);
    const dst = target && (instance?.extensions.get(op) ?? resolve(stores, store, op === 'commit' ? 'mutations' : 'actions', target));
    if (dst) ctx.link(owner, dst, 'calls', site);
    else if (!store.pinia) ctx.issue('unresolved_store_' + op, site);
  }
}

// A deferred loader can name a Pinia factory, but must not expose its
// actions as synchronous members. Share only the verified return surface.
const publications = new WeakMap<Analysis, Map<string, Store>>();
export function exportedStoreAction(ctx: Analysis, path: string, factory: string, member: string) {
  const store = publications.get(ctx)?.get(path + '#' + factory);
  return store?.pinia ? store.members.get('actions:' + member) ?? undefined : undefined;
}

export function connectStores(ctx: Analysis): void {
  const stores = loadStores(ctx);
  publications.set(ctx, stores);
  if (!stores.size) return;
  for (const store of new Set(stores.values())) {
    for (const { src, section, target, site, write } of store.pending) {
      const dst = resolve(stores, store, section, target);
      const command = section === 'actions' || section === 'mutations';
      if (dst) ctx.link(src, dst, command ? 'calls' : write ? 'writes' : 'reads', site);
      else if (command) ctx.issue(section === 'actions' ? 'unresolved_store_dispatch' : 'unresolved_store_commit', site);
      else if (!store.pinia) ctx.issue('unresolved_store_' + section, site);
    }
  }
  for (const unit of ctx.units.values()) {
    if ([...unit.imports.values()].some(ref => stores.has(ref.path + '#' + (ref.name || 'default'))) ||
        /\bcreateStore(?:WithThis)?\b/.test(unit.script)) {
      ctx.parse(unit, root => consumers(ctx, stores, unit, root));
    }
  }
}
