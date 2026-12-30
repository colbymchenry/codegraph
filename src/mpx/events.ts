import type { Node as Ast } from 'web-tree-sitter';
import { mpxListeners } from '../extraction/mpx-extractor';
import { moduleInfo } from './script';
import type { Analysis, Site, Unit } from './types';
import {
  connectSlots, connectTemplate, declaration, evaluate, expression, field, isActive, literal, platformTags,
  templateSites, templateTags, type Models, type TemplateInvocation, type TemplateTag,
} from './template';

export { isActive, templateTags } from './template';

interface Argument {
  name: string;
  offset: number;
  call: boolean;
}

function parseHandler(value: string): { name: string; offset: number; args?: Argument[] } | undefined {
  const head = /^(\s*)([a-zA-Z_$][\w$]*)\s*/.exec(value);
  if (!head) return;
  const handler = { name: head[2]!, offset: head[1]!.length };
  if (head[0] === value) return handler;
  if (value[head[0].length] !== '(' || !value.trimEnd().endsWith(')')) return;
  // A template method may itself be a JS keyword (delete). Parse the
  // argument list with a neutral callee in exactly the same columns.
  const source = 'f'.repeat(head[0].length) + value.slice(head[0].length);
  return expression(source, root => {
    if (root.type !== 'call_expression' || field(root, 'function')?.type !== 'identifier') return;
    const args: Argument[] = [];
    const stack = field(root, 'arguments')?.namedChildren.slice().reverse() ?? [];
    while (stack.length) {
      const node = stack.pop()!;
      if (/^(arrow_function|function_expression|method_definition|class|generator_function)$/.test(node.type)) continue;
      if (node.type === 'identifier' || node.type === 'shorthand_property_identifier') {
        let direct = node;
        while (direct.parent?.type === 'parenthesized_expression') direct = direct.parent;
        args.push({ name: node.text, offset: node.startIndex, call: !!field(direct.parent, 'function')?.equals(direct) });
      } else {
        for (let i = node.namedChildCount - 1; i >= 0; i--) stack.push(node.namedChild(i)!);
      }
    }
    return { ...handler, args };
  });
}

interface Listener {
  unit: Unit;
  usage: string;
  name: string;
  key: string;
  site: Site;
  emitted?: string;
}

type Channels = Map<Unit, Map<string, Listener[]>>;

function method(ctx: Analysis, unit: Unit, name: string) {
  const key = unit.members.get(name);
  const binding = key && ctx.bindings.get(key);
  return binding && /^(function|method|action|lifecycle|handler)$/.test(binding.kind) ? key : undefined;
}

function collector(ctx: Analysis, unit: Unit, channels: Channels) {
  const localSite = templateSites(unit);
  let index = 0;
  return (tag: TemplateTag, invocation?: TemplateInvocation) => {
    if (tag.invalid) return;
    const at = invocation?.at ?? localSite;
    const usage = invocation && tag.child ? invocation.usage + ':site:' + tag.offset : tag.usage;
    for (const { attr, event, binding: prefix, proxy, ambiguous } of mpxListeners(tag.attrs, a => a.name)) {
      const handler = parseHandler(attr.value);
      if (!handler || tag.locals.has(handler.name) || handler.name === '$event') {
        ctx.issue('dynamic_handler', at(attr.offset));
        continue;
      }
      const site = { ...at(attr.offset + handler.offset), parentUsage: invocation?.usage };
      const target = method(ctx, unit, handler.name);
      // Only the invoking page can supply a handler. A shared definition
      // cannot borrow a method from another page that imports the same file.
      if (invocation && !target) {
        ctx.issue('unbound_handler', site);
        continue;
      }
      // Preserve the source ordinals of later handlers, even across conflicts.
      const name = '@' + event + ':' + index++;
      if (ambiguous) {
        ctx.issue('ambiguous_listener', site);
        continue;
      }
      const key = ctx.bind(unit, name, 'event', site);
      const binding = ctx.bindings.get(key)!;
      const componentKey = tag.extension ?? tag.child?.members.get('$component');
      const componentKind = tag.extension ? 'extension' : componentKey ? 'custom'
        : platformTags.has(tag.name) && !/^(block|component|slot)$/.test(tag.name) ? 'platform' : 'unknown';
      const extensionEvent = tag.extension && /^(scroll|scrolltolower|refresherrefresh|itemexposure)$/.test(event);
      Object.assign(binding, { componentKey, componentKind, tag: tag.name, extensionEvent: extensionEvent || undefined,
        requires: extensionEvent && event === 'itemexposure' ? 'enable-item-exposure' : undefined });
      binding.binding = prefix;
      binding.proxy = proxy;
      binding.inline = !!handler.args;
      if (invocation) {
        binding.usage = invocation.usage;
        ctx.link(invocation.caller, key, 'template_event', site, invocation.usage);
      }
      if (tag.child && usage) {
        binding.usage = usage;
        const events = channels.get(tag.child) ?? new Map<string, Listener[]>();
        const list = events.get(event) ?? [];
        list.push({ unit, usage, name, key, site });
        events.set(event, list);
        channels.set(tag.child, events);
      }
      if (target) ctx.link(key, target, 'binds', site, invocation?.usage);
      else ctx.issue('unbound_handler', site);
      for (const arg of handler.args ?? []) {
        if (arg.name === '$event' || tag.locals.has(arg.name)) continue;
        const point = at(attr.offset + arg.offset);
        const dest = arg.call ? method(ctx, unit, arg.name)
          : invocation ? invocation.lookup(arg.name) : unit.members.get(arg.name);
        if (dest) ctx.link(key, dest, arg.call ? 'calls' : 'reads', point, arg.call ? undefined : invocation?.usage);
        else if (arg.call) ctx.issue('unbound_argument_call', point);
        else if (invocation) ctx.issue('unresolved_template_argument', point);
      }
    }
  };
}

const scriptSite = (unit: Unit, node: Ast): Site => ({
  path: unit.scriptPath ?? unit.path,
  line: node.startPosition.row + 1,
  column: node.startPosition.column,
});

function emitterAliases(root: Ast): Map<string, Ast> {
  const aliases = new Map<string, Ast>();
  for (const stmt of root.namedChildren) {
    if (stmt.firstChild?.type !== 'const') continue;
    for (const decl of stmt.namedChildren) {
      const key = field(decl, 'name');
      const value = field(decl, 'value');
      if (!key || field(value, 'function')?.text !== 'useContext' || declaration(decl, 'useContext')) continue;
      if (key.type === 'identifier') aliases.set(key.text + '.triggerEvent', decl);
      if (key.type !== 'object_pattern') continue;
      for (const prop of key.namedChildren) {
        if (prop.text === 'triggerEvent') aliases.set(prop.text, decl);
        if (field(prop, 'key')?.text === 'triggerEvent' && field(prop, 'value')?.type === 'identifier') {
          aliases.set(field(prop, 'value')!.text, decl);
        }
      }
    }
  }
  return aliases;
}

const bindsThis = /^(method_definition|function_declaration|function_expression|generator_function|generator_function_declaration)$/;

function emit(ctx: Analysis, unit: Unit, call: Ast, owner: { key: string; start: number }, events: Map<string, Listener[]> | undefined, aliases: Map<string, Ast>, models: Models) {
  const src = owner.key;
  const fn = field(call, 'function')!.text;
  if (fn === 'this.triggerEvent') {
    if (ctx.bindings.get(src)?.kind === 'function') {
      ctx.issue('unknown_receiver', scriptSite(unit, call));
      return;
    }
  } else {
    const decl = aliases.get(fn);
    if (!decl || !declaration(call, fn.split('.')[0]!)?.equals(decl)) return;
  }
  // A normal callback introduces its own this. An arrow passed to an
  // unshadowed timer keeps the instance and runs later.
  let deferred = false;
  for (let n = call.parent; n; n = n.parent) {
    if (bindsThis.test(n.type)) {
      if (fn === 'this.triggerEvent' && n.startIndex !== owner.start) return;
      break;
    }
    if (n.type !== 'arrow_function') continue;
    if (n.parent?.type === 'arguments') {
      const target = field(n.parent.parent, 'function')?.text;
      if (target === 'setTimeout' || target === 'setInterval') {
        if (declaration(n, target) || unit.imports.has(target)) return;
        deferred = true;
      }
    } else if (fn === 'this.triggerEvent') return;
  }
  const evidence = { ...scriptSite(unit, call), deferred: deferred || undefined };
  const arg = field(call, 'arguments')?.firstNamedChild;
  const name = arg && evaluate(arg, ctx.profile);
  if (typeof name !== 'string') {
    ctx.issue('dynamic_event', scriptSite(unit, call));
    return;
  }
  for (const model of models.get(unit)?.get(name) ?? []) {
    const point = { ...evidence, modelSite: model.site, model: model.site.model, expression: model.site.expression };
    ctx.link(model.field, src, 'model', point, model.site.usage);
  }
  for (const listener of events?.get(name) ?? []) {
    if (!listener.emitted) {
      listener.emitted = ctx.bind(listener.unit, listener.name + ':emitted', 'emitted', listener.site);
      ctx.bindings.get(listener.emitted)!.usage = listener.usage;
      ctx.link(listener.emitted, listener.key, 'listens', listener.site, listener.usage);
    }
    ctx.link(src, listener.emitted, 'emits', evidence, listener.usage);
  }
}

interface Selection {
  receiver: Ast;
  attr: string;
  name: string;
  api: string;
  async: boolean;
  list: boolean;
}

function selection(node: Ast | null, depth = 0): Selection | undefined {
  if (!node || depth > 8) return;
  const inner = (n: Ast | null) => selection(n, depth + 1);
  const obj = field(node, 'object');
  if (obj?.text === 'this.$refs' || obj?.text === 'this.$asyncRefs') {
    const name = field(node, 'property')?.text ?? literal(field(node, 'index')) ?? '';
    return { receiver: node, attr: 'wx:ref', name, api: obj.text.slice(5), async: false, list: false };
  }
  if (node.type === 'identifier') {
    const decl = declaration(node, node.text);
    if (decl?.parent?.firstChild?.type !== 'const' || field(decl, 'name')?.text !== node.text || decl.endIndex > node.startIndex) return;
    return inner(field(decl, 'value'));
  }
  if (/^(parenthesized_expression|as_expression|non_null_expression)$/.test(node.type)) return inner(node.firstNamedChild);
  if (node.type === 'await_expression') {
    const result = inner(node.firstNamedChild);
    if (result) result.async = true;
    return result;
  }
  if (node.type === 'subscript_expression') {
    const result = inner(obj);
    if (!result) return;
    if (result.list || !/^\d+$/.test(field(node, 'index')?.text ?? '')) result.name = '';
    result.list = true;
    return result;
  }
  if (node.type === 'call_expression') {
    const fn = field(node, 'function')?.text;
    if (fn !== 'this.selectComponent' && fn !== 'this.selectAllComponents') return;
    const sel = literal(field(node, 'arguments')?.firstNamedChild ?? null) ?? '';
    return { receiver: node, attr: sel.startsWith('#') ? 'id' : 'class', name: /^[#.][\w-]+$/.test(sel) ? sel.slice(1) : '',
      api: fn.slice(5), async: false, list: false };
  }
  return;
}

function instanceRefs(ctx: Analysis, unit: Unit, tags: TemplateTag[]) {
  const at = templateSites(unit);
  const refs = new Map<string, TemplateTag[]>();
  const keys = new Map<string, string>();
  for (const tag of tags) {
    if (tag.invalid) continue;
    for (const attr of tag.attrs) {
      if (!/^(wx:ref|id|class)$/.test(attr.name) || attr.value.includes('{{')) continue;
      for (const name of new Set(attr.name === 'class' ? attr.value.split(/\s+/) : [attr.value])) {
        if (!name) continue;
        const id = attr.name + ':' + name;
        const items = refs.get(id) ?? [];
        items.push(tag);
        refs.set(id, items);
      }
    }
  }
  for (const [id, tags] of refs) {
    if (!id.startsWith('wx:ref:')) continue;
    const name = id.slice(7);
    const tag = tags[0]!;
    const site = at(tag.attrs.find(a => a.name === 'wx:ref' && a.value === name)!.offset);
    if (tags.length > 1) { ctx.issue('ambiguous_instance_ref', site); continue; }
    const key = ctx.bind(unit, '@ref:' + name, 'ref', site);
    keys.set(name, key);
    const target = tag.extension ?? (tag.child ?? unit).members.get('$component');
    if (target) ctx.link(key, target, 'ref', site, tag.usage);
  }
  return { refs, keys };
}

// A nested method or ordinary function has its own receiver. Arrows
// inherit the enclosing method's receiver, including in timer callbacks.
function instanceReceiver(ctx: Analysis, node: Ast, owner: { key: string; start: number }): boolean {
  if (ctx.bindings.get(owner.key)?.kind === 'function') return false;
  for (let n = node.parent; n && n.startIndex >= owner.start; n = n.parent) {
    if (bindsThis.test(n.type)) return n.startIndex === owner.start;
  }
  return false;
}

function instanceCalls(ctx: Analysis, unit: Unit, root: Ast, { refs, keys }: ReturnType<typeof instanceRefs>) {
  const at = templateSites(unit);
  const writes = new Map<TemplateTag, Set<string>>();
  for (const assignment of root.descendantsOfType(['assignment_expression', 'augmented_assignment_expression'])) {
    const left = field(assignment, 'left');
    const selected = selection(field(left, 'object'));
    if (!selected) continue;
    const owner = moduleInfo(unit)?.ranges.find(r => r.start <= assignment.startIndex && assignment.endIndex <= r.end);
    if (!owner || !instanceReceiver(ctx, selected.receiver, owner)) continue;
    for (const tag of refs.get(selected.attr + ':' + selected.name) ?? []) {
      const methods = writes.get(tag) ?? new Set<string>();
      methods.add(field(left, 'property')?.text ?? literal(field(left, 'index')) ?? '*');
      writes.set(tag, methods);
    }
  }

  return (call: Ast, owner: { key: string; start: number }) => {
    const fn = field(call, 'function');
    const obj = field(fn, 'object');
    if (!obj || obj.type === 'this') return;
    const selected = selection(obj);
    if (!selected || !instanceReceiver(ctx, selected.receiver, owner)) return;
    const src = owner.key;
    const perform = (node: Ast, name: string) => {
      const site = scriptSite(unit, node);
      const matches = refs.get(selected.attr + ':' + selected.name) ?? [];
      if (!selected.name || !name) return ctx.issue('dynamic_instance_selector', site);
      if (matches.length !== 1) return ctx.issue(matches.length ? 'ambiguous_instance_ref' : 'unresolved_instance_ref', site);
      const tag = matches[0]!;
      if (!tag.child) return ctx.issue('non_component_ref', site);
      if (selected.api === '$asyncRefs' && (ctx.profile.mode !== 'tt' || !selected.async)) return ctx.issue('unsupported_async_ref', site);
      if (ctx.profile.mode === 'tt' && !selected.async) return ctx.issue('async_instance_required', site);
      const many = selected.api === 'selectAllComponents' || (selected.attr === 'wx:ref' && tag.locals.size > 0);
      if (many !== selected.list) return ctx.issue('instance_list_mismatch', site);
      if (writes.get(tag)?.has(name) || writes.get(tag)?.has('*')) return ctx.issue('overridden_instance_method', site);
      const target = method(ctx, tag.child, name);
      if (!target) return ctx.issue('unresolved_instance_method', site);
      const key = selected.attr === 'wx:ref' && keys.get(selected.name);
      if (key) ctx.link(src, key, 'reads', site, tag.usage);
      const attr = tag.attrs.find(a => a.name === selected.attr && a.value.split(/\s+/).includes(selected.name));
      const point = { ...site, api: selected.api, deferred: selected.async || undefined,
        instanceRef: selected.name, listRef: many, refSite: at(attr?.offset ?? tag.offset) };
      ctx.link(src, target, 'calls', point, tag.usage);
    };
    const methodName = field(fn, 'property')?.text ?? literal(field(fn, 'index')) ?? '';
    if (methodName !== 'forEach' && !(selected.api === '$asyncRefs' && methodName === 'then')) return perform(call, methodName);
    selected.list = methodName === 'forEach';
    selected.async = methodName === 'then';
    const callback = field(call, 'arguments')?.firstNamedChild ?? null;
    const params = field(callback, 'parameter') ?? field(callback, 'parameters');
    const param = params?.type === 'identifier' ? params : params?.firstNamedChild;
    if (param?.type !== 'identifier' || !callback) return;
    for (const inner of callback.descendantsOfType('call_expression')) {
      const fn = field(inner, 'function');
      if (field(fn, 'object')?.text !== param.text || !declaration(inner, param.text)?.equals(params!)) continue;
      perform(inner, field(fn, 'property')?.text ?? '');
    }
  };
}

export function connectEvents(ctx: Analysis): void {
  const channels: Channels = new Map();
  const models: Models = new Map();
  const all = new Map<Unit, TemplateTag[]>();
  for (const unit of ctx.units.values()) {
    if (!unit.template) continue;
    const tags = templateTags(ctx, unit);
    all.set(unit, tags);
    const collect = collector(ctx, unit, channels);
    // Preserve the existing numbering of direct handlers as templates change.
    for (const tag of tags) collect(tag);
    connectTemplate(ctx, unit, tags, models, collect);
  }
  connectSlots(ctx, all);
  for (const unit of ctx.units.values()) {
    const events = channels.get(unit);
    const emits = (events || models.has(unit)) && unit.script.includes('triggerEvent');
    const refs = /\$refs|\$asyncRefs|select(?:All)?Components?/.test(unit.script);
    const instancesInTemplate = instanceRefs(ctx, unit, all.get(unit) ?? []);
    if (!emits && !refs) continue;
    ctx.parse(unit, root => {
      const aliases = unit.setup && !unit.imports.has('useContext') ? emitterAliases(root) : new Map<string, Ast>();
      for (const write of root.descendantsOfType(['assignment_expression', 'augmented_assignment_expression'])) {
        const left = field(write, 'left')?.text;
        if (left) aliases.delete(left);
      }
      const instances = refs ? instanceCalls(ctx, unit, root, instancesInTemplate) : undefined;
      for (const call of root.descendantsOfType('call_expression')) {
        const fn = field(call, 'function');
        if (!fn || (!instances && fn.text !== 'this.triggerEvent' && !aliases.has(fn.text))) continue;
        const owner = moduleInfo(unit)?.ranges.find(r => r.start <= call.startIndex && call.endIndex <= r.end);
        if (!owner || !isActive(ctx, call)) continue;
        if (emits) emit(ctx, unit, call, owner, events, aliases, models);
        instances?.(call, owner);
      }
    });
  }
}
