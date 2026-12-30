import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { Analysis, Binding, Site, Unit } from './types';
import { declaration, evaluate, isActive } from './template';
import { connectExtensions } from './extensions';
import { connectReactivity } from './reactivity';

// Keep lexical identifiers separate from the instance's public surface.
// The same name can refer to different functions in f(), this.f() and a template.
interface Script {
  owner?: string;
  dependencies: string[];
  locals: Map<string, string>;
  exports: Map<string, string>;
  defaults: Map<string, string>;
  wrappers: Map<string, { owner: string; mixins?: number[] }>;
  injected?: { unit: Unit; mixins: number[] };
  reexports: Array<{ path: string; name?: string; alias?: string }>;
  objects: Map<string, string>;
  writes: Set<string>;
  exposedAt: Map<string, Site>;
  ranges: Array<{ start: number; end: number; key: string }>;
  exposure: Map<string, string>;
  composables: Map<string, Map<string, string>>;
  destructured: Map<string, { factory: string; member: string }>;
  optionRoots: Set<number>;
  topLevel: Set<string>;
  setupRoots: Set<number>;
  props: Set<string>;
  deferred: boolean;
}

const scripts = new WeakMap<Unit, Script>();

export function moduleInfo(unit: Unit) {
  return scripts.get(unit);
}

const functions = new Set(['function_declaration', 'arrow_function', 'function_expression', 'method_definition']);
const constructors = /^(?:create)?(Page|App|Component)$/;
const pageHooks = new Set(['onLoad', 'onShow', 'onHide', 'onReady', 'onUnload', 'onResize', 'onPageScroll',
  'onPullDownRefresh', 'onReachBottom', 'onTabItemTap', 'onShareAppMessage', 'onRouteDone', 'onAddToFavorites',
  'onShareTimeline', 'onSaveExitState']);
const hooks: Record<string, Set<string>> = {
  Page: new Set([...pageHooks, 'serverPrefetch']),
  App: new Set(['onLaunch', 'onShow', 'onHide', 'onError', 'onPageNotFound', 'onUnhandledRejection',
    'onThemeChange', 'onSSRAppCreated', 'onAppInit']),
  Component: new Set(['created', 'attached', 'ready', 'moved', 'error', 'detached', 'pageShow', 'pageHide']),
};
const composition = new Set([...pageHooks, 'onMounted', 'onUnmount', 'onUnmounted', 'onBeforeMount',
  'onBeforeUnmount', 'onUpdated', 'onBeforeUpdate', 'onPageShow', 'onPageHide', 'onPageResize',
  'onLaunch', 'onServerPrefetch']);

function site(unit: Unit, node: SyntaxNode): Site {
  const { row, column } = node.startPosition;
  return { path: unit.scriptPath ?? unit.path, line: row + 1, column };
}

function field(node: SyntaxNode | undefined | null, name: string): SyntaxNode | undefined {
  return node?.childForFieldName(name) ?? undefined;
}

function unwrap(n?: SyntaxNode | null): SyntaxNode | undefined {
  while (n && ['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression'].includes(n.type)) {
    n = n.firstNamedChild;
  }
  return n ?? undefined;
}

function items(n?: SyntaxNode | null): SyntaxNode[] {
  return n?.namedChildren.filter(x => x.type !== 'comment') ?? [];
}

function keyOf(n: SyntaxNode): string | undefined {
  const key = field(n, 'key') ?? field(n, 'name') ?? n;
  if (key.type === 'string') return key.text.slice(1, -1);
  if (['property_identifier', 'identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern'].includes(key.type)) {
    return key.text;
  }
  return undefined;
}

function typeOnly(node: SyntaxNode) {
  return node.children.some(child => child.type === 'type');
}

function readImports(ctx: Analysis, unit: Unit, statement: SyntaxNode): void {
  const spec = field(statement, 'source')?.text.slice(1, -1);
  if (!spec || typeOnly(statement)) return;
  const resolved = ctx.resolve(unit.scriptPath ?? unit.path, spec, 'script');
  if (resolved) scripts.get(unit)!.dependencies.push(resolved);
  const path = resolved ?? spec;
  if (/\.d\.[cm]?ts$/.test(path)) return;
  for (const part of items(items(statement).find(c => c.type === 'import_clause'))) {
    if (part.type === 'identifier') unit.imports.set(part.text, { path, name: 'default' });
    if (part.type === 'namespace_import' && part.lastNamedChild) unit.imports.set(part.lastNamedChild.text, { path, name: '*' });
    if (part.type !== 'named_imports') continue;
    for (const binding of items(part)) {
      if (typeOnly(binding)) continue;
      const name = field(binding, 'name')?.text;
      if (name) unit.imports.set(field(binding, 'alias')?.text ?? name, { path, name });
    }
  }
}

function frameworkName(unit: Unit, callee: string): string | undefined {
  const [name, prop, more] = callee.split('.');
  const imp = unit.imports.get(name!);
  if (!imp || imp.path !== '@mpxjs/core' || more) return undefined;
  if (!prop) return imp.name;
  return imp.name === 'default' || imp.name === '*' ? prop : undefined;
}

function returned(fn: SyntaxNode): SyntaxNode | undefined {
  const body = field(fn, 'body');
  if (body?.type !== 'statement_block') return unwrap(body);
  const returns = items(body).filter(n => n.type === 'return_statement');
  return returns.length === 1 ? unwrap(returns[0]!.firstNamedChild) : undefined;
}

function declarations(statements: SyntaxNode[]): Array<{ name: SyntaxNode; value: SyntaxNode; exported: boolean }> {
  const out: Array<{ name: SyntaxNode; value: SyntaxNode; exported: boolean }> = [];
  for (const s of statements) {
    const decl = field(s, 'declaration') ?? s;
    for (const n of decl.type === 'function_declaration' ? [decl] : items(decl).filter(x => x.type === 'variable_declarator')) {
      const name = field(n, 'name');
      const value = n === decl ? n : unwrap(field(n, 'value'));
      if (name && value) out.push({ name, value, exported: decl !== s });
    }
  }
  return out;
}

function aliases(object?: SyntaxNode): Map<string, string> {
  const result = new Map<string, string>();
  if (object?.type !== 'object' && object?.type !== 'object_pattern') return result;
  for (const prop of items(object)) {
    const key = keyOf(prop);
    if (!key || result.has(key)) return new Map();
    const value = unwrap(field(prop, 'value')) ?? prop;
    if (['identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern'].includes(value.type)) {
      result.set(key, value.text);
    }
  }
  return result;
}

function publish(unit: Unit, name: string, key: string) {
  const current = unit.members.get(name);
  unit.members.set(name, current === undefined || current === key ? key : null);
}

function bind(ctx: Analysis, unit: Unit, name: string, kind: Binding['kind'], at: SyntaxNode, body = at): string {
  const key = ctx.bind(unit, name, kind, site(unit, at), body.endPosition.row + 1);
  if (functions.has(body.type)) scripts.get(unit)!.ranges.push({ start: body.startIndex, end: body.endIndex, key });
  return key;
}

function lifecycle(ctx: Analysis, unit: Unit, name: string, at: SyntaxNode, body: SyntaxNode,
  owner: string, registration: string, trigger: string): string {
  const component = unit.members.get('$component');
  const key = bind(ctx, unit, name, 'lifecycle', at, body);
  ctx.bindings.get(key)!.lifecycle = { owner, registration, trigger };
  if (component) ctx.link(component, key, 'registers', site(unit, at));
  return key;
}

function expose(ctx: Analysis, unit: Unit, object?: SyntaxNode): void {
  if (object?.type !== 'object' || items(object).some(p => !keyOf(p))) return;
  const script = scripts.get(unit)!;
  for (const [name, local] of aliases(object)) script.exposure.set(name, local);
  for (const p of items(object)) {
    const name = keyOf(p)!;
    script.exposedAt.set(name, site(unit, p));
    const body = unwrap(field(p, 'value')) ?? p;
    if (body.type === 'member_expression') {
      const receiver = field(body, 'object')?.text;
      const member = field(body, 'property')?.text;
      const factory = receiver && script.objects.get(receiver);
      if (factory && member && !script.writes.has(body.text) && !script.writes.has(receiver!)) {
        script.destructured.set(body.text, { factory, member });
        script.exposure.set(name, body.text);
      }
    }
    if (functions.has(body.type) && !/^(get|set)\s/.test(body.text)) publish(unit, name, bind(ctx, unit, name, 'method', p, body));
  }
}

// Accept only a helper whose entire effect is appending a static array to
// options.mixins. In particular, a later reassignment invalidates the proof.
function appendedMixins(statement: SyntaxNode, parameter: string): number[] | undefined {
  const call = statement.firstNamedChild;
  if (statement.type !== 'expression_statement' || call?.type !== 'call_expression') return;
  const target = field(call, 'function');
  if (target?.type !== 'identifier') return;
  const args = items(field(call, 'arguments'));
  const initial = args[1];
  if (args.length !== 2 || args[0]?.text !== parameter || initial?.type !== 'array') return;
  const helper = declaration(call, target.text);
  if (helper?.type !== 'function_declaration') return;
  const params = items(field(helper, 'parameters')).map(n => (field(n, 'pattern') ?? n).text);
  const [options, list] = params;
  if (params.length !== 2 || !options || !list) return;
  const steps = items(field(helper, 'body'));
  const append = steps[0]?.firstNamedChild;
  const condition = steps[1];
  if (steps.length !== 2 || append?.type !== 'call_expression' || field(append, 'function')?.text !== list + '.push'
    || condition?.type !== 'if_statement') return;
  const inputs = items(field(append, 'arguments'));
  const extra = inputs[0]?.firstNamedChild;
  if (inputs.length !== 1 || inputs[0]?.type !== 'spread_element' || extra?.type !== 'array') return;
  const member = options + '.mixins';
  const compact = (node?: SyntaxNode) => node?.text.replace(/\s+/g, '');
  const chain = field(condition, 'alternative')?.lastNamedChild;
  const expression = (node?: SyntaxNode) => {
    const body = items(field(node, 'consequence'));
    return body.length === 1 && body[0]?.type === 'expression_statement' ? compact(body[0].firstNamedChild ?? undefined) : undefined;
  };
  if (compact(field(condition, 'condition')) !== '(!' + member + ')' || expression(condition) !== member + '=' + list
    || chain?.type !== 'if_statement' || field(chain, 'alternative') || declaration(chain, 'Array')
    || compact(field(chain, 'condition')) !== '(Array.isArray(' + member + '))'
    || expression(chain) !== member + '.push(...' + list + ')') return;
  return [initial.startIndex, extra.startIndex];
}

function wrapper(unit: Unit, fn: SyntaxNode) {
  const body = field(fn, 'body');
  const call = returned(fn);
  if (call?.type !== 'call_expression') return;
  const first = items(field(fn, 'parameters'))[0] ?? field(fn, 'parameter');
  const param = field(first, 'pattern') ?? first;
  if (param?.type !== 'identifier' || items(field(call, 'arguments'))[0]?.text !== param.text) return;
  const target = field(call, 'function')?.text ?? '';
  if (scripts.get(unit)?.writes.has(target) || param.text === target.split('.')[0]) return;
  const owner = constructors.exec(frameworkName(unit, target) ?? '')?.[1];
  if (!owner) return;
  const statements = items(body);
  if (body?.type !== 'statement_block' || statements.length === 1) return { owner };
  if (statements.length !== 2) return;
  const mixins = appendedMixins(statements[0]!, param.text);
  return mixins ? { owner, mixins } : undefined;
}

function dataMembers(ctx: Analysis, unit: Unit, obj: SyntaxNode | undefined, kind: 'data' | 'properties' | 'computed') {
  if (!obj || !['object', 'object_type', 'interface_body'].includes(obj.type)) return;
  for (const item of items(obj)) {
    const name = keyOf(item);
    if (!name || (item.type === 'method_definition' && /^(get|set)\s/.test(item.text))) continue;
    const body = unwrap(field(item, 'value')) ?? item;
    publish(unit, name, bind(ctx, unit, name, kind, item, body));
  }
}

const reactiveBindings = ['computed', 'ref', 'shallowRef', 'reactive', 'shallowReactive', 'customRef', 'toRef'] as const;

function isReactiveBinding(name: string): name is typeof reactiveBindings[number] {
  return reactiveBindings.some(kind => kind === name);
}

function setup(ctx: Analysis, unit: Unit, statements: SyntaxNode[], top: boolean): void {
  const script = scripts.get(unit)!;
  const decls = declarations(statements);
  const names = new Set(decls.map(d => d.name.text));
  const macros: SyntaxNode[] = [];
  const propertyVariables = script.props;
  const exposures: SyntaxNode[] = [];
  for (const { name, value } of decls) {
    let macro = value;
    if (top && field(value, 'function')?.text === 'withDefaults' && !names.has('withDefaults') && !unit.imports.has('withDefaults')) {
      macro = unwrap(items(field(value, 'arguments'))[0]) ?? value;
    }
    if (macro.type === 'call_expression') macros.push(macro);
    const fn = field(macro, 'function')?.text;
    if (name.type === 'identifier' && fn) {
      script.objects.set(name.text, fn);
      if (fn === 'defineProps' && !names.has(fn) && !unit.imports.has(fn) && !script.writes.has(name.text)) {
        propertyVariables.add(name.text);
      }
    }
    if (name.type === 'object_pattern') {
      for (const [member, local] of aliases(name)) {
        if (fn === 'defineProps' || propertyVariables.has(value.text)) {
          script.destructured.set(local, { factory: 'defineProps', member });
        } else if (fn) script.destructured.set(local, { factory: fn, member });
      }
    }
    if (name.type !== 'identifier' || script.locals.has(name.text)) continue;
    const role = fn && !declaration(value, fn.split('.')[0]!) && frameworkName(unit, fn);
    if (functions.has(value.type)) script.locals.set(name.text, bind(ctx, unit, name.text, 'function', name, value));
    else if (role && isReactiveBinding(role)) {
      const getter = items(field(value, 'arguments'))[0];
      const body = role === 'computed' && getter && functions.has(getter.type) ? getter : value;
      script.locals.set(name.text, bind(ctx, unit, name.text, role, name, body));
    }
  }
  // A build branch can register a hook at setup time. A nested function
  // merely containing the same call is not a registration.
  function registrations(st: SyntaxNode) {
    if (['if_statement', 'else_clause', 'statement_block'].includes(st.type)) {
      for (const child of items(st)) registrations(child);
      return;
    }
    const call = st.type === 'expression_statement' ? st.firstNamedChild : null;
    if (call?.type !== 'call_expression') return;
    const callee = field(call, 'function')?.text ?? '';
    const hook = frameworkName(unit, callee);
    const arg = unwrap(items(field(call, 'arguments'))[0]);
    if (hook && composition.has(hook) && arg && !declaration(call, callee.split('.')[0]!) && isActive(ctx, call)) {
      const owner = pageHooks.has(hook) ? 'page' : hook === 'onLaunch' ? 'app' : 'component';
      const id = script.locals.has(hook) ? '@hook:' + hook : hook;
      const key = lifecycle(ctx, unit, id, call, arg, owner, 'composition', hook);
      const handler = script.locals.get(arg.text);
      if (handler && arg.type === 'identifier') {
        ctx.link(key, handler, 'calls', site(unit, arg)).deferred = true;
      } else if (!functions.has(arg.type)) ctx.issue('unresolved_callback', site(unit, call));
    }
    if (!statements.includes(st)) return;
    if (top && callee === 'defineExpose' && !names.has(callee) && !unit.imports.has(callee)) exposures.push(call);
    if (top && callee === 'defineProps') macros.push(call);
    if (top && callee === 'defineOptions' && arg?.type === 'object' && !names.has(callee) && !unit.imports.has(callee)) {
      const properties = items(arg).find(property => keyOf(property) === 'properties');
      dataMembers(ctx, unit, field(properties, 'value'), 'properties');
    }
  }
  for (const st of statements) registrations(st);
  if (!names.has('defineProps') && !unit.imports.has('defineProps')) {
    for (const macro of macros) {
      if (field(macro, 'function')?.text !== 'defineProps') continue;
      const type = items(field(macro, 'type_arguments'))[0];
      const local = type && statements.find(n => ['type_alias_declaration', 'interface_declaration'].includes(n.type) && field(n, 'name')?.text === type.text);
      const props = local ? field(local, 'value') ?? field(local, 'body') : type ?? items(field(macro, 'arguments'))[0];
      dataMembers(ctx, unit, props, 'properties');
    }
  }
  if (exposures.length === 1) expose(ctx, unit, unwrap(items(field(exposures[0], 'arguments'))[0]));
}

function options(ctx: Analysis, unit: Unit, obj: SyntaxNode, owner: string): void {
  const script = scripts.get(unit)!;
  script.owner = owner.toLowerCase();
  script.optionRoots.add(obj.startIndex);
  function visit(group: string, object: SyntaxNode) {
    for (const item of items(object)) {
      const name = keyOf(item);
      if (!name) continue;
      const body = unwrap(field(item, 'value')) ?? item;
      if (!group && name === 'externalClasses' && body.type === 'array') {
        for (const entry of items(body)) {
          if (entry.type !== 'string' || !/^['"][\w-]+['"]$/.test(entry.text)) continue;
          const external = entry.text.slice(1, -1);
          const id = ctx.bind(unit, '@external:' + external, 'external_class', site(unit, entry));
          ctx.bindings.get(id)!.name = external;
        }
        continue;
      }
      if (!group && (name === 'data' || name === 'properties' || name === 'computed')) {
        dataMembers(ctx, unit, functions.has(body.type) ? returned(body) : body, name);
        continue;
      }
      if (!group && ['methods', 'watch', 'observers', 'lifetimes', 'pageLifetimes'].includes(name) && body.type === 'object') {
        visit(name, body);
        continue;
      }
      const hook = ((!group || group === 'lifetimes') && hooks[owner]?.has(name))
        || (owner === 'Component' && group === 'pageLifetimes' && ['show', 'hide', 'resize'].includes(name));
      const reference = hook && ['identifier', 'shorthand_property_identifier'].includes(body.type)
        ? script.locals.get(body.text) : undefined;
      if ((!functions.has(body.type) && !reference) || /^(?:get|set)\s/.test(body.text)) continue;
      if (!group && owner !== 'App' && ['renderTracked', 'renderTriggered', 'provide'].includes(name)) continue;
      if (!group && name === 'setup') {
        const first = items(field(body, 'parameters'))[0];
        const props = field(first, 'pattern') ?? first;
        if (props?.type === 'identifier' && !script.writes.has(props.text)) script.props.add(props.text);
        for (const [member, local] of aliases(props)) {
          script.destructured.set(local, { factory: 'defineProps', member });
        }
        script.setupRoots.add(body.startIndex);
        setup(ctx, unit, items(field(body, 'body')), false);
        const conditional = items(field(body, 'body')).some(st => st.type !== 'return_statement' &&
          st.type === 'if_statement' && st.descendantsOfType('return_statement').length > 0);
        if (!conditional) expose(ctx, unit, returned(body));
        continue;
      }
      if (group === 'watch') continue; // Handled with explicit and effect watchers.
      if (group === 'observers') {
        bind(ctx, unit, '@' + group + ':' + name, group, item, body);
        continue;
      }
      const keyName = script.locals.has(name) ? '@instance:' + name : name;
      const key = hook ? lifecycle(ctx, unit, keyName, item, body, owner.toLowerCase(), group || 'options', name)
        : bind(ctx, unit, keyName, 'method', item, body);
      if (reference) ctx.link(key, reference, 'calls', site(unit, item));
      if (!group) script.topLevel.add(name);
      if (unit.members.has(name)) unit.members.set(name, null);
      else publish(unit, name, key);
    }
  }
  visit('', obj);
}

function constructorCalls(ctx: Analysis, unit: Unit, statements: SyntaxNode[], deferred: boolean) {
  const script = scripts.get(unit)!;
  const factories: { name: string; options: SyntaxNode; injected?: Script['injected'] }[] = [];
  for (const st of statements) {
    const call = st.type === 'expression_statement' ? st.firstNamedChild : field(st, 'value');
    if (call?.type !== 'call_expression') continue;
    const arg = unwrap(items(field(call, 'arguments'))[0]);
    if (arg?.type !== 'object') continue;
    const fn = field(call, 'function')?.text ?? '';
    const imp = unit.imports.get(fn);
    // SFCs can use an implicit factory. A lexical binding (including
    // destructuring) or a write to that name rules out a global constructor.
    const global = !imp && constructors.test(fn) && (unit.path.endsWith('.mpx') || !fn.startsWith('create'))
      && !script.writes.has(fn) && !declaration(call, fn);
    const ctor = constructors.exec(global ? fn : frameworkName(unit, fn) ?? '')?.[1];
    let source = unit;
    let factory = script.wrappers.get(fn);
    if (!ctor && !factory && imp && imp.path !== '@mpxjs/core') {
      if (!deferred) { script.deferred = true; continue; }
      const target = ctx.child(unit, imp.path);
      const other = target && scripts.get(target);
      if (target && other) {
        factory = other.wrappers.get(other.exports.get(imp.name) ?? '');
        source = target;
      }
    }
    const name = ctor ?? factory?.owner;
    const injected = factory?.mixins ? { unit: source, mixins: factory.mixins } : undefined;
    if (name) factories.push({ name, options: arg, injected });
  }
  if (script.deferred && !deferred) return;
  if (factories.length === 1) {
    if (!unit.members.has('$component') && !unit.path.endsWith('.mpx')) {
      const call = factories[0]!.options.parent;
      const fn = field(call?.parent, 'function')?.text;
      if (fn && constructors.test(frameworkName(unit, fn) ?? '')) {
        unit.members.set('$component', bind(ctx, unit, '$component', 'component', factories[0]!.options));
      }
    }
    script.injected = factories[0]!.injected;
    options(ctx, unit, factories[0]!.options, factories[0]!.name);
  }
}

// Follow only an unambiguous, statically chosen object return. Nested factory
// members cannot bind to same-named functions from another factory.
function returnedMethods(ctx: Analysis, unit: Unit, factory: string, fn: SyntaxNode): Map<string, string> {
  const members = new Map<string, string>();
  const body = field(fn, 'body');
  let result = returned(fn);
  if (body?.type === 'statement_block') {
    for (const st of items(body)) {
      if (st.type === 'return_statement') break;
      if (st.type !== 'if_statement' || !st.descendantsOfType('return_statement').length) continue;
      const value = evaluate(field(st, 'condition') ?? null, ctx.profile);
      if (typeof value !== 'boolean' || field(st, 'alternative')) return members;
      if (!value) continue;
      const branch = field(st, 'consequence');
      const ret = branch?.type === 'statement_block' ? items(branch)[0] : branch;
      if (ret?.type !== 'return_statement') return members;
      result = unwrap(ret.firstNamedChild);
      break;
    }
  }
  if (result?.type !== 'object') return members;
  const names = items(result).map(keyOf);
  if (names.includes(undefined) || new Set(names).size !== names.length) return members;
  for (const method of items(result)) {
    const member = keyOf(method)!;
    const value = unwrap(field(method, 'value')) ?? method;
    if (functions.has(value.type) && !/^(get|set)\s/.test(value.text)) {
      members.set(member, bind(ctx, unit, factory + '.@' + member, 'function', method, value));
    }
  }
  const returns = aliases(result);
  for (const nested of declarations(items(body))) {
    if (!functions.has(nested.value.type) || scripts.get(unit)!.writes.has(nested.name.text)) continue;
    for (const [member, origin] of returns) {
      if (nested.name.text === origin) members.set(member, bind(ctx, unit, factory + '.' + origin, 'function', nested.name, nested.value));
    }
  }
  return members;
}

function exportedMethod(ctx: Analysis, source: Unit, path: string, name: string, member: string): string | undefined {
  const queue = [{ path, name }];
  const seen = new Set<string>();
  const origins = new Set<string>();
  for (let i = 0; i < queue.length; i++) {
    const next = queue[i]!;
    if (seen.has(next.path + '#' + next.name)) continue;
    seen.add(next.path + '#' + next.name);
    const unit = ctx.child(source, next.path);
    const script = unit && scripts.get(unit);
    if (!script) continue;
    const local = script.exports.get(next.name);
    if (local) {
      const origin = script.composables.get(local)?.get(member);
      if (!origin) return;
      origins.add(origin);
      continue;
    }
    for (const ref of script.reexports) {
      if (!ref.name && next.name !== 'default') queue.push({ path: ref.path, name: next.name });
      if (ref.name && ref.alias === next.name) queue.push({ path: ref.path, name: ref.name });
    }
  }
  return origins.size === 1 ? origins.values().next().value : undefined;
}

export function readScript(ctx: Analysis, unit: Unit): void {
  if (!unit.script || /\.d\.[cm]?ts$/.test(unit.path)) return;
  const script: Script = {
    dependencies: [], reexports: [], objects: new Map(), writes: new Set(), exposedAt: new Map(),
    locals: new Map(), exports: new Map(), defaults: new Map(), wrappers: new Map(), ranges: [],
    exposure: new Map(), composables: new Map(), destructured: new Map(), optionRoots: new Set(), topLevel: new Set(), setupRoots: new Set(), props: new Set(), deferred: false,
  };
  scripts.set(unit, script);
  ctx.parse(unit, root => {
    const statements = items(root);
    for (const node of root.descendantsOfType('assignment_expression')) {
      const lhs = field(node, 'left');
      if (lhs && (lhs.type === 'identifier' || lhs.type === 'member_expression')) script.writes.add(lhs.text);
    }
    for (const st of statements) if (st.type === 'import_statement') readImports(ctx, unit, st);
    for (const { name, value, exported } of declarations(statements)) {
      if (name.type !== 'identifier' || !functions.has(value.type)) continue;
      const local = name.text;
      const key = bind(ctx, unit, local, 'function', name, value);
      script.locals.set(local, key);
      if (exported && !/^export\s+default\b/.test(value.parent?.text ?? '')) script.exports.set(local, local);
      const factory = wrapper(unit, value);
      if (factory) script.wrappers.set(local, factory);
      const members = returnedMethods(ctx, unit, local, value);
      if (members.size) script.composables.set(local, members);
    }
    for (const st of statements) {
      if (st.type !== 'export_statement' || typeOnly(st)) continue;
      const specifier = field(st, 'source')?.text.slice(1, -1);
      if (specifier) {
        const path = ctx.resolve(unit.scriptPath ?? unit.path, specifier, 'script');
        if (!path) continue;
        if (st.children.some(c => c.type === '*')) script.reexports.push({ path });
        for (const spec of items(items(st).find(n => n.type === 'export_clause'))) {
          const name = field(spec, 'name')?.text;
          if (name && !typeOnly(spec)) script.reexports.push({ path, name, alias: field(spec, 'alias')?.text ?? name });
        }
        continue;
      }
      const value = field(st, 'value');
      if (value?.type === 'object') script.defaults = aliases(value);
      if (value?.type === 'identifier') script.exports.set('default', value.text);
      const decl = field(st, 'declaration');
      if (decl && /^export\s+default\b/.test(st.text) && field(decl, 'name')) script.exports.set('default', field(decl, 'name')!.text);
      for (const spec of items(items(st).find(n => n.type === 'export_clause'))) {
        const name = field(spec, 'name')?.text;
        if (name && !typeOnly(spec)) script.exports.set(field(spec, 'alias')?.text ?? name, name);
      }
    }
    if (!unit.path.endsWith('.mpx')) {
      for (const [name, local] of script.exports) {
        const key = script.locals.get(local);
        if (key) publish(unit, name, key);
      }
    }
    if (unit.setup) setup(ctx, unit, statements, true);
    else constructorCalls(ctx, unit, statements, false);
  });
}

export function optionMember(unit: Unit, name: string): string | undefined {
  return scripts.get(unit)?.topLevel.has(name) ? unit.members.get(name) ?? undefined : undefined;
}

export function addStoreLocal(unit: Unit, name: string, key: string): void {
  scripts.get(unit)?.locals.set(name, key);
}

export function addStoreRange(unit: Unit, key: string, body: SyntaxNode): void {
  scripts.get(unit)?.ranges.push({ key, start: body.startIndex, end: body.endIndex });
}

export function scriptTarget(unit: Unit, name: string, access: 'local' | 'default' | 'named'): string | undefined {
  const script = scripts.get(unit);
  if (!script) return;
  const local = access === 'local' ? name : (access === 'default' ? script.defaults : script.exports).get(name);
  return local ? script.locals.get(local) : undefined;
}

function containing(script: Script, node: SyntaxNode) {
  return script.ranges.find(r => r.start <= node.startIndex && node.endIndex <= r.end);
}

export function scriptOwner(_ctx: Analysis, unit: Unit, node: SyntaxNode): string | undefined {
  const script = scripts.get(unit);
  return script && containing(script, node)?.key;
}

function importedTarget(ctx: Analysis, unit: Unit, name: string, member?: string): string | undefined {
  const imp = unit.imports.get(name);
  if (!imp) return;
  const target = ctx.child(unit, imp.path);
  if (!target) return;
  if (!member) return scriptTarget(target, imp.name, 'named');
  if (imp.name === 'default') return scriptTarget(target, member, 'default');
  return imp.name === '*' ? scriptTarget(target, member, 'named') : undefined;
}

function connectExposures(ctx: Analysis, unit: Unit, script: Script): void {
  for (const [name, { factory, member }] of script.destructured) {
    if (factory === 'defineProps') {
      const property = unit.members.get(member);
      if (property) script.locals.set(name, property);
      continue;
    }
    const imp = unit.imports.get(factory);
    if (!imp) continue;
    const key = exportedMethod(ctx, unit, imp.path, imp.name, member);
    if (key) script.locals.set(name, key);
  }
  for (const [name, local] of script.exposure) {
    if (script.writes.has(local)) continue;
    const key = script.locals.get(local) ?? importedTarget(ctx, unit, local);
    if (!key) continue;
    const at = script.exposedAt.get(name);
    if (at && script.destructured.has(local) && ctx.bindings.get(key)?.kind === 'function') {
      const alias = ctx.bind(unit, name, 'handler', at);
      publish(unit, name, alias);
      ctx.link(alias, key, 'calls', at);
    } else publish(unit, name, key);
  }
}

// Cache lexical scope names per tree. A parameter, local binding or catch
// variable must never fall through to an import or an outer setup function.
function shadowCheck(script: Script) {
  const names = new Map<number, Set<string>>();
  function collect(n: SyntaxNode) {
    const set = new Set<string>();
    function pattern(p?: SyntaxNode) {
      if (!p) return;
      if (p.type === 'identifier' || p.type === 'shorthand_property_identifier_pattern') set.add(p.text);
      else if (p.type === 'pair_pattern') pattern(field(p, 'value'));
      else if (p.type === 'required_parameter' || p.type === 'optional_parameter') pattern(field(p, 'pattern'));
      else if (p.type === 'assignment_pattern') pattern(field(p, 'left'));
      else for (const child of items(p)) pattern(child);
    }
    if (n.type === 'statement_block') {
      for (const st of items(n)) {
        if (st.type === 'function_declaration') pattern(field(st, 'name'));
        if (st.type === 'lexical_declaration' || st.type === 'variable_declaration') {
          for (const d of items(st)) pattern(field(d, 'name'));
        }
      }
    } else if (n.type === 'for_in_statement') {
      if (n.children.some(c => ['let', 'const', 'var'].includes(c.type))) pattern(field(n, 'left'));
    } else {
      pattern(field(n, 'parameters') ?? field(n, 'parameter'));
      if (n.type === 'function_expression') pattern(field(n, 'name'));
    }
    names.set(n.id, set);
    return set;
  }
  return (node: SyntaxNode, identifier: string, start: number): boolean => {
    for (let p = node.parent; p && p.startIndex >= start; p = p.parent) {
      if (identifier === 'this') {
        if (functions.has(p.type) && p.type !== 'arrow_function' && p.startIndex > start) return true;
      } else if (p.type === 'statement_block' && p.parent && script.setupRoots.has(p.parent.startIndex)) {
        // These bindings are the very setup locals we are resolving.
        continue;
      } else if ((functions.has(p.type) || p.type === 'statement_block' || p.type === 'catch_clause' || p.type === 'for_in_statement') &&
        (names.get(p.id) ?? collect(p)).has(identifier)) return true;
    }
    return false;
  };
}

function connectBody(ctx: Analysis, unit: Unit, script: Script, root: SyntaxNode) {
  const shadowed = shadowCheck(script);
  const calls = root.descendantsOfType('call_expression');
  connectReactivity(ctx, unit, root, calls, {
    locals: script.locals, optionRoots: script.optionRoots, setupRoots: script.setupRoots,
    props: script.props, propAliases: new Map([...script.destructured]
      .filter(([name, origin]) => origin.factory === 'defineProps' && !script.writes.has(name))
      .map(([name, origin]) => [name, origin.member])),
    ranges: script.ranges, api: name => frameworkName(unit, name), shadowed,
  });
  connectExposures(ctx, unit, script);
  // Innermost callable wins, even on a line shared with its parent.
  script.ranges.sort((a, b) => (a.end - a.start) - (b.end - b.start));
  for (const node of calls) {
    const expr = field(node, 'function');
    if (!expr) continue;
    const member = expr.type === 'member_expression' ? field(expr, 'property')?.text : undefined;
    const receiver = member ? field(expr, 'object') : expr;
    if (!receiver || (receiver.type !== 'identifier' && receiver.type !== 'this')) continue;
    const name = receiver.text;
    let target: string | undefined;
    if (name === 'this' && member) {
      target = unit.members.get(member) ?? undefined;
    } else {
      target = (!member && script.locals.get(name)) || importedTarget(ctx, unit, name, member);
    }
    if (!target) continue;
    const owner = containing(script, node);
    if (!owner || shadowed(node, name, owner.start) || !isActive(ctx, node)) continue;
    // A callback handed to a foreign or overridden scheduler has no
    // proven caller. Verified scheduler callbacks own a separate range.
    let unknownCallback = false;
    for (let parent = node.parent; parent && parent.startIndex > owner.start; parent = parent.parent) {
      if (parent.type !== 'arguments') continue;
      const fn = field(parent.parent, 'function');
      if (/^(?:\$nextTick|\$forceUpdate|\$watch|setData)$/.test(field(fn, 'property')?.text ?? '') &&
        items(parent).some(arg => functions.has(arg.type) && arg.startIndex <= node.startIndex && arg.endIndex >= node.endIndex)) {
        unknownCallback = true;
        break;
      }
    }
    if (unknownCallback) continue;
    const binding = ctx.bindings.get(owner.key);
    const edge = ctx.link(owner.key, target, 'calls', site(unit, node));
    if (binding?.kind === 'callback' || binding?.kind === 'watcher' || binding?.lifecycle?.registration === 'composition') {
      edge.deferred = true;
    }
  }
}

export function connectScripts(ctx: Analysis): void {
  for (const unit of ctx.units.values()) {
    const script = scripts.get(unit);
    if (!script) continue;
    if (script.deferred) ctx.parse(unit, root => constructorCalls(ctx, unit, items(root), true));
  }
  connectExtensions(ctx, scripts, hooks);
  for (const unit of ctx.units.values()) {
    const script = scripts.get(unit);
    if (!script) continue;
    if (script.ranges.length || unit.setup || script.optionRoots.size) {
      ctx.parse(unit, root => connectBody(ctx, unit, script, root));
    }
  }
}
