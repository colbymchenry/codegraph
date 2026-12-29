import type { Node as SyntaxNode, Tree } from 'web-tree-sitter';
import { recordMissing } from './build';
import { configuration, text as scalar } from './config';
import { getParser } from '../extraction/grammars';
import { makeLineAt } from '../resolution/synth-utils';
import type { Analysis, MpxProfile, Relation, Site, Unit } from './types';

type Ast = SyntaxNode;
export const field = (node: Ast | null, name: string) => node?.childForFieldName(name) ?? null;
export const literal = (node: Ast | null) => node?.type === 'string' && !node.text.includes('\\')
  ? node.text.slice(1, -1) : undefined;

export function expression<T>(text: string, visit: (node: Ast) => T): T | undefined {
  const tree = getParser('javascript')?.parse(text);
  if (!tree) return;
  try {
    const root = tree.rootNode;
    const statement = root.firstNamedChild;
    if (!root.hasError && root.namedChildCount === 1 && statement?.type === 'expression_statement'
      && statement.firstNamedChild) return visit(statement.firstNamedChild);
    return;
  } finally {
    tree.delete();
  }
}

// A runtime condition permits either arm. A missing build define cannot be
// used to claim a runtime relation. Keep these two cases separate.
const missing = Symbol('missing define');
type Value = string | number | boolean | undefined | typeof missing;

// A node id is local to a tree. Do not share lexical scopes between
// re-parses, profiles or different uses of an external script.
const declarations = new WeakMap<Tree, Map<number, Map<string, Ast>>>();

export function declaration(node: Ast, name: string): Ast | undefined {
  let scopes = declarations.get(node.tree);
  if (!scopes) declarations.set(node.tree, scopes = new Map());
  for (let scope = node.parent; scope; scope = scope.parent) {
    let names = scopes.get(scope.id);
    if (!names) {
      const table = new Map<string, Ast>();
      scopes.set(scope.id, table);
      names = table;
      const add = (key: string, decl: Ast) => { if (!table.has(key)) table.set(key, decl); };
      const params = field(scope, 'parameters') ?? field(scope, 'parameter');
      if (params) {
        add(params.text, params);
        for (const part of params.descendantsOfType('identifier')) add(part.text, params);
      }
      if (scope.type === 'statement_block' || scope.type === 'program') {
        for (const statement of scope.namedChildren) {
          const id = field(statement, 'name');
          if (id) add(id.text, statement);
          if (statement.type !== 'lexical_declaration' && statement.type !== 'variable_declaration') continue;
          for (const decl of statement.namedChildren) {
            const binding = field(decl, 'name');
            if (!binding) continue;
            add(binding.text, decl);
            for (const part of binding.descendantsOfType(['shorthand_property_identifier_pattern', 'identifier'])) add(part.text, decl);
          }
        }
      }
    }
    const match = names.get(name);
    if (match) return match;
  }
  return;
}

export function evaluate(node: Ast | null, profile: MpxProfile, locals?: Set<string>, depth = 0, unknown?: (name: string) => void): Value {
  if (!node || depth > 24) return;
  const read = (n: Ast | null) => evaluate(n, profile, locals, depth + 1, unknown);
  switch (node.type) {
    case 'true': return true;
    case 'false': return false;
    case 'string': return literal(node);
    case 'number': return Number(node.text);
    case 'parenthesized_expression': return read(node.firstNamedChild);
    case 'identifier': {
      const name = node.text;
      if (locals?.has(name)) return;
      const decl = locals ? undefined : declaration(node, name);
      if (decl) {
        if (decl.type !== 'variable_declarator' || decl.parent?.firstChild?.text !== 'const'
          || decl.endIndex > node.startIndex || field(decl, 'name')?.text !== name) return;
        return read(field(decl, 'value'));
      }
      if (name === '__mpx_mode__') return profile.mode ?? 'wx';
      if (name === '__mpx_env__') return profile.env ?? 'test';
      if (profile.defines && Object.hasOwn(profile.defines, name)) return profile.defines[name];
      if (/^__\w+__$/.test(name)) { unknown?.(name); return missing; }
      return;
    }
    case 'unary_expression': {
      if (node.firstChild?.type !== '!') return;
      const arg = read(field(node, 'argument'));
      return arg === missing || arg === undefined ? arg : !arg;
    }
    case 'binary_expression': {
      const op = field(node, 'operator')?.text;
      const a = read(field(node, 'left'));
      if (a === missing) return missing;
      // Logical expressions return the selected operand, including in comparisons.
      if (a !== undefined && ((op === '&&' && !a) || (op === '||' && a))) return a;
      const b = read(field(node, 'right'));
      if (b === missing) return missing;
      if (a === undefined || b === undefined) return;
      if (op === '&&' || op === '||') return b;
      if (op === '===' || (op === '==' && typeof a === typeof b)) return a === b;
      if (op === '!==' || (op === '!=' && typeof a === typeof b)) return a !== b;
    }
  }
  return;
}

const scriptTrees = new WeakMap<Tree, Unit>();
export function registerScriptTree(tree: Tree, unit: Unit) {
  scriptTrees.set(tree, unit);
}

function buildSwitch(ctx: Analysis, node: Ast, depth = 0): boolean {
  if (depth > 16) return false;
  return node.descendantsOfType('identifier').some(id => {
    const decl = declaration(id, id.text);
    if (!decl) return /^__\w+__$/.test(id.text) || Object.hasOwn(ctx.profile.defines ?? {}, id.text);
    const init = field(decl, 'value');
    return decl.type === 'variable_declarator' && decl.parent?.firstChild?.text === 'const' && !!init
      && decl.endIndex < node.startIndex && buildSwitch(ctx, init, depth + 1);
  });
}

export function isActive(ctx: Analysis, node: Ast): boolean {
  // A parent lookup crosses the WASM boundary. Keep it once per level.
  let parent = node.parent;
  for (let child = node; parent; child = parent, parent = child.parent) {
    let condition: Ast | null = null;
    let positive = true;
    if (parent.type === 'switch_statement') {
      condition = field(parent, 'value');
      if (!condition || condition.equals(child) || !buildSwitch(ctx, condition)) continue;
    } else if (parent.type === 'if_statement' || parent.type === 'ternary_expression') {
      condition = field(parent, 'condition');
      if (condition?.equals(child)) continue;
      positive = !!field(parent, 'consequence')?.equals(child);
    } else if (parent.type === 'binary_expression' && field(parent, 'right')?.equals(child)) {
      const op = field(parent, 'operator')?.text;
      if (op !== '&&' && op !== '||') continue;
      condition = field(parent, 'left');
      positive = op === '&&';
    }
    if (!condition) continue;
    const value = evaluate(condition, ctx.profile, undefined, 0, name => recordMissing(ctx, name));
    if (value === missing || parent.type === 'switch_statement') {
      const unit = scriptTrees.get(node.tree);
      const { row, column } = condition.startPosition;
      if (unit) ctx.issue('unknown_build_condition', { path: unit.scriptPath ?? unit.path, line: row + 1, column });
      return false;
    }
    if (value !== undefined && !!value !== positive) return false;
  }
  return true;
}

interface Attribute {
  name: string;
  value: string;
  offset: number;
}

export interface TemplateTag {
  name: string;
  attrs: Attribute[];
  offset: number;
  locals: Set<string>;
  outer: Set<string>;
  usage?: string;
  child?: Unit;
  extension?: string;
  parent?: TemplateTag;
  definition?: TemplateTag;
  raw?: string;
  candidates?: string[];
  invalid?: string;
  content?: number;
}

const extensions = new WeakMap<Unit, Map<string, string>>();
export const platformTags = new Set(`view scroll-view swiper swiper-item movable-area movable-view cover-view cover-image
  text rich-text icon progress button checkbox checkbox-group editor form input label picker picker-view
  picker-view-column radio radio-group slider switch textarea navigator audio camera image live-player
  live-pusher video map canvas web-view ad block component slot`.split(/\s+/));

export function registerExtension(ctx: Analysis, unit: Unit, tag: string, spec: string | undefined, site: Site) {
  if (!spec || !/^@mpxjs\/webpack-plugin\/lib\/runtime\/components\/extends\/section-list(?:\.mpx)?(?:\?.*)?$/.test(spec)) return false;
  if (!/^(ios|android|harmony)$/.test(ctx.profile.mode ?? '')) {
    ctx.issue('unsupported_extension_mode', site);
    return true;
  }
  const metadata = { ...site, component: 'section-list', request: spec, mode: ctx.profile.mode, tag };
  const key = ctx.bind(unit, '@extension:' + tag, 'extension_component', metadata);
  const table = extensions.get(unit) ?? new Map();
  table.set(tag, key);
  extensions.set(unit, table);
  const owner = unit.members.get('$component');
  if (owner) ctx.link(owner, key, 'registers', site);
  return true;
}

function extensionSlots(tag: TemplateTag) {
  return tag.attrs.filter(a => /^generic:(recycle-item|section-header|section-footer|list-header|list-footer)$/.test(a.name));
}

function selected(guard: string, profile: MpxProfile): boolean {
  return guard.replace(/^\(|\)$/g, '').split('|').some(branch => {
    const [mode, ...envs] = branch.replace(/^_/, '').split(':');
    return (!mode || mode === (profile.mode ?? 'wx')) && (!envs.length || envs.includes(profile.env ?? 'test'));
  });
}

// Walk the active markup once. Hide interpolations from the tag scanner,
// then take attribute values from the original for expression offsets.
export function scan(ctx: Analysis, unit: Unit): TemplateTag[] {
  const text = unit.template;
  const visible = text.replace(/<!--[\s\S]*?(?:-->|$)/g, s => ' '.repeat(s.length));
  const masked = visible.replace(/\{\{[\s\S]*?\}\}/g, s => ' '.repeat(s.length));
  const tags: TemplateTag[] = [];
  const stack: { active: boolean; taken: boolean; locals: Set<string>; tag?: TemplateTag; definition?: TemplateTag }[] = [{ active: true, taken: false, locals: new Set<string>() }];
  let usage = 0;
  let cursor = 0;
  function content(end: number) {
    const scope = stack[stack.length - 1]!;
    const body = visible.slice(cursor, end);
    if (scope.active && (body.includes('{{') || (body.trim() && (scope.tag?.child || scope.tag?.name === 'slot')))) {
      tags.push({ name: '', attrs: [{ name: '', value: body, offset: cursor }], offset: cursor,
        parent: scope.tag, definition: scope.definition, locals: scope.locals, outer: scope.locals });
    }
  }
  for (const tag of masked.matchAll(/<(\/?)([\w-]+)((?:[^<>"']|"[^"]*"|'[^']*')*)>/g)) {
    content(tag.index);
    cursor = tag.index + tag[0].length;
    if (tag[1]) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const parent = stack[stack.length - 1]!;
    let active = parent.active;
    let locals = parent.locals;
    const attrs: Attribute[] = [];
    let name = tag[2]!;
    let entry: TemplateTag | undefined;
    if (active) {
      const guards: string[] = [];
      for (const match of tag[3]!.matchAll(/([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
        const raw = match[1]!;
        if (raw.startsWith('@')) { guards.push(raw.slice(1)); continue; }
        const guard = raw.indexOf('@');
        if (guard >= 0 && !selected(raw.slice(guard + 1), ctx.profile)) continue;
        const length = (match[2] ?? match[3] ?? match[4] ?? '').length;
        const offset = tag.index + 1 + name.length + match.index + match[0].length - length
          - Number(match[2] !== undefined || match[3] !== undefined);
        attrs.push({ name: guard < 0 ? raw : raw.slice(0, guard), value: text.slice(offset, offset + length), offset });
      }
      active = !guards.length || guards.some(g => selected(g, ctx.profile));
      const attr = (key: string) => attrs.find(a => a.name === key)?.value;
      if (attr('wx:for') !== undefined) {
        locals = new Set(locals).add(attr('wx:for-item') ?? 'item').add(attr('wx:for-index') ?? 'index');
      }
      const test = attr('wx:if') ?? attr('wx:elif');
      const otherwise = attr('wx:else') !== undefined;
      if (active && attr('wx:elif') === undefined && !otherwise) parent.taken = false;
      if (active && (test !== undefined || otherwise)) {
        const value = otherwise || expression(test!.trim().replace(/^\{\{|\}\}$/g, ''), n => evaluate(n, ctx.profile, locals, 0, name => {
          recordMissing(ctx, name);
          ctx.issue('unknown_build_condition', templateSites(unit)(tag.index));
        }));
        active = !parent.taken && value !== missing && (value === undefined || !!value);
        // An unresolved build switch rules out claiming any remaining arm.
        if (value === missing || value) parent.taken = true;
      }
      if (active) {
        const replacement = attrs.filter(a => a.name === 'mpxTagName');
        if (replacement.length) name = replacement.length === 1 ? replacement[0]!.value : '';
        entry = { name, attrs, offset: tag.index + 1, locals, outer: parent.locals, parent: parent.tag,
          definition: parent.definition, content: cursor };
        if (replacement.length) {
          entry.raw = tag[2];
          if (!/^[\w-]+$/.test(name)) entry.invalid = 'dynamic_tag_name';
        }
        if (name === 'component') {
          const range = attr('range');
          const valid = !range?.includes('{{') && attrs.filter(a => a.name === 'range').length <= 1;
          const allowed = range === undefined || !valid ? undefined : new Set(range.split(',').map(n => n.trim()));
          name = attrs.filter(a => a.name === 'is').length === 1 ? attr('is')! : '';
          if (!valid || !name || name.includes('{{')) {
            entry.candidates = [...unit.components.keys()].filter(k => !allowed || allowed.has(k)).sort();
            entry.invalid = valid ? 'dynamic_component_candidates' : 'invalid_component_range';
          } else if (!unit.components.has(name) || (allowed && !allowed.has(name))) entry.invalid = 'unresolved_component_is';
          entry.name = name;
        }
        const path = !entry.invalid && !generics(ctx, unit)?.has(name) && unit.components.get(name);
        if (path) entry.child = ctx.child(unit, path);
        entry.extension = extensions.get(unit)?.get(name);
        if (entry.raw && !entry.child && !entry.invalid && !entry.extension && !platformTags.has(name)) {
          entry.invalid = 'unsupported_platform_tag';
        }
        if (entry.child || entry.extension) entry.usage = unit.path + '?' + unit.mount + '#site:' + usage++;
        tags.push(entry);
      }
    }
    if (!tag[0].endsWith('/>')) {
      stack.push({ active: active && !/^(wxs|sjs|script|style|import-sjs|filter|qs|qjs|jds|dds|ks)$/.test(name),
        taken: false, locals, tag: entry, definition: name === 'template' && attrs.some(a => a.name === 'name') ? entry : parent.definition });
    }
  }
  content(visible.length);
  return tags;
}

export function templateTags(ctx: Analysis, unit: Unit) {
  return scan(ctx, unit).filter(tag => !tag.definition);
}

const attrValue = (tag: TemplateTag, name: string) => tag.attrs.find(a => a.name === name)?.value;
const generics = (ctx: Analysis, unit: Unit) => unit.config
  ? configuration(ctx, unit)?.fields?.get('componentGenerics')?.fields : undefined;

function implementations(ctx: Analysis, unit: Unit, use: TemplateTag) {
  const via = use.child!;
  const slots = generics(ctx, via);
  if (!slots?.size) return [];
  const sites = templateTags(ctx, via);
  const result = [];
  for (const [slot, declaration] of slots) {
    const overrides = use.attrs.filter(a => a.name === 'generic:' + slot);
    const ref = scalar(declaration.fields?.get('default'));
    const location = overrides.length ? templateSites(unit)(overrides[0]!.offset) : declaration.site;
    const local = overrides.length === 1 ? overrides[0]!.value : '';
    const path = overrides.length
      ? configuration(ctx, unit)?.fields?.get('usingComponents')?.fields?.has(local) && unit.components.get(local)
      : ref && ctx.resolve(location.path, ref, 'component');
    for (const site of sites) {
      if (site.name !== slot) continue;
      result.push({ path, point: { ...location, via: via.members.get('$component'), slot,
        default: !overrides.length, genericSite: templateSites(via)(site.offset) } });
    }
  }
  return result;
}

export function scopeDependencies(ctx: Analysis, unit: Unit): string[] {
  if (!unit.template) return [];
  const paths = new Set<string>();
  for (const tag of templateTags(ctx, unit)) {
    for (const name of tag.candidates ?? []) {
      const target = unit.components.get(name);
      if (target) paths.add(target);
    }
    if (tag.extension) {
      for (const a of extensionSlots(tag)) {
        const target = unit.components.get(a.value);
        if (target) paths.add(target);
      }
    }
    if (!tag.child) continue;
    paths.add(tag.child.path);
    for (const { path } of implementations(ctx, unit, tag)) if (path) paths.add(path);
  }
  return [...paths];
}

export function templateSites(unit: Unit) {
  const line = makeLineAt(unit.template, 1);
  return (offset: number): Site => ({
    path: unit.templatePath ?? unit.path, line: line(offset),
    column: offset - unit.template.lastIndexOf('\n', offset - 1) - 1,
  });
}

// A loop keeps the parent field as its source. An item with the same
// spelling as a page field belongs to the nearest loop, never the page.
type LoopList = NonNullable<Relation['loops']>;
interface LoopScope {
  source: LoopList;
  loop: LoopList[number];
}

type TemplateEvidence = Omit<Relation, 'src' | 'dst' | 'kind'>;
export interface Model {
  field: string;
  site: TemplateEvidence;
}
export type Models = Map<Unit, Map<string, Model[]>>;

export function classNames(root: Ast) {
  const names = new Set<string>();
  let incomplete = false;
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    switch (n.type) {
      case 'array': case 'object': case 'parenthesized_expression':
        for (const child of n.namedChildren) stack.push(child);
        break;
      case 'ternary_expression':
        stack.push(field(n, 'consequence')!, field(n, 'alternative')!);
        break;
      case 'pair': stack.push(field(n, 'key')!); break;
      case 'property_identifier': case 'shorthand_property_identifier': names.add(n.text); break;
      case 'string':
        for (const s of literal(n)?.split(/\s+/) ?? []) if (s) names.add(s);
        break;
      case 'null': case 'false': case 'comment': break;
      default: incomplete = true;
    }
  }
  return { classCandidates: [...names].sort(), classIncomplete: incomplete };
}

const directPath = /^\{\{\s*(([a-zA-Z_$][\w$]*)(?:\.[a-zA-Z_$][\w$]*|\[\d+\])*)\s*\}\}$/;
const propName = (name: string) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const modelAttr = /^wx:model(?:-|$)/;

function dataKey(ctx: Analysis, unit: Unit, name: string) {
  const key = unit.members.get(name);
  if (!key) return;
  const binding = ctx.bindings.get(key);
  if (!binding || /^(function|method|action|lifecycle|handler|component)$/.test(binding.kind)) return;
  return key;
}

function props(ctx: Analysis, unit: Unit, owner: string, tag: TemplateTag, at: (offset: number) => Site, models: Models) {
  const attr = (key: string, fallback: string) => tag.attrs.find(a => a.name === key)?.value ?? fallback;
  const model = {
    event: attr('wx:model-event', 'input'), prop: attr('wx:model-prop', 'value'),
    valuePath: attr('wx:model-value-path', 'value'), filter: attr('wx:model-filter', ''),
  };
  const seen = new Set<string>();
  let conflict = false;
  const byProp = new Map<string, Attribute[]>();
  for (const a of tag.attrs) {
    if (modelAttr.test(a.name)) {
      if (seen.has(a.name)) conflict = true;
      seen.add(a.name);
    }
    if (a.name !== 'wx:model' && (!tag.child || a.name.includes(':') || /^(?:bind|catch)/.test(a.name))) continue;
    const prop = propName(a.name === 'wx:model' ? model.prop : a.name);
    const group = byProp.get(prop) ?? [];
    group.push(a);
    byProp.set(prop, group);
  }
  for (const [prop, group] of byProp) {
    const a = group[0]!;
    const isModel = a.name === 'wx:model';
    if (group.length > 1 || (isModel && conflict)) {
      ctx.issue('ambiguous_prop', at(a.offset));
      continue;
    }
    const target = directPath.exec(a.value);
    const src = target && !tag.locals.has(target[2]!) && dataKey(ctx, unit, target[2]!);
    if (!src || !target || (isModel && Object.values(model).some(v => v.includes('{{')))) {
      if (isModel) ctx.issue('unresolved_model', at(a.offset));
      continue;
    }
    const point: TemplateEvidence = { ...at(a.offset), expression: target[1], prop, usage: tag.usage };
    if (isModel) {
      point.model = model;
      ctx.link(owner, src, 'writes', point, tag.usage);
    }
    if (!tag.child || !tag.usage) continue;
    const dst = tag.child.members.get(prop);
    if (!dst || ctx.bindings.get(dst)?.kind !== 'properties') continue;
    ctx.link(dst, src, 'passes', point, tag.usage);
    if (!isModel) continue;
    const channels = models.get(tag.child) ?? new Map<string, Model[]>();
    const subscribers = channels.get(model.event) ?? [];
    subscribers.push({ field: src, site: point });
    channels.set(model.event, subscribers);
    models.set(tag.child, channels);
  }
}

export interface TemplateInvocation {
  caller: string;
  usage: string;
  lookup: Lookup;
  at: (offset: number) => Site;
}

export function connectTemplate(ctx: Analysis, unit: Unit, tags: TemplateTag[], models: Models,
  onEvent: (tag: TemplateTag, invocation: TemplateInvocation) => void) {
  const owner = unit.members.get('$component');
  if (!owner) return;
  const at = templateSites(unit);
  expandTemplates(ctx, unit, owner, tags, onEvent);
  const modules = templateScripts(ctx, unit, owner, tags);
  const scopes = new Map<Set<string>, Map<string, LoopScope>>();
  for (const tag of tags) {
    let container = tag.parent;
    while (container && !container.child && container.name !== 'slot') container = container.parent;
    const projected = container?.name === 'slot' || !!container?.child?.template.includes('<slot');
    const outer = scopes.get(tag.outer);
    const attr = (key: string) => tag.attrs.find(a => a.name === key)?.value;
    const each = tag.attrs.find(a => a.name === 'wx:for');
    let loops: LoopList | undefined;
    if (each) {
      const path = directPath.exec(each.value);
      const item = attr('wx:for-item') ?? 'item';
      const index = attr('wx:for-index') ?? 'index';
      const loop: LoopList[number] = {
        ...at(each.offset), source: path?.[1] ?? each.value, item, index, key: attr('wx:key') ?? '', uses: [],
      };
      loops = (path && outer?.get(path[2]!)?.source) || [];
      loops.push(loop);
      const scope = new Map(outer);
      for (const name of [item, index]) scope.set(name, { loop, source: loops });
      scopes.set(tag.locals, scope);
    }
    for (const a of tag.attrs) {
      if (projected || (tag.name === 'template' && a.name === 'data')) continue;
      if (!a.value.includes('{{') || /^(capture-)?(bind|catch)/.test(a.name)) continue;
      const local = a === each ? outer : scopes.get(tag.locals);
      const directive = a.name.startsWith('wx:') ? a.name : undefined;
      for (const m of a.value.matchAll(/\{\{([\s\S]*?)\}\}(?!\})/g)) {
        const body = m[1]!;
        expression('(' + body + ')', root => {
          const classes = directive === 'wx:class' ? classNames(root) : undefined;
          const stack = [root];
          while (stack.length) {
            const n = stack.pop()!;
            if (/^(arrow_function|function_expression|method_definition|class|generator_function)$/.test(n.type)) continue;
            if (n.type === 'identifier' || n.type === 'shorthand_property_identifier') {
              if (n.parent?.type === 'assignment_expression' && field(n.parent, 'left')?.equals(n)) continue;
              const point = at(a.offset + m.index + 1 + n.startIndex);
              const localBinding = local?.get(n.text);
              if (localBinding) {
                localBinding.loop.uses.push({ ...point, name: n.text, directive });
                continue;
              }
              const module = modules.get(n.text);
              if (module) {
                const prop = field(n.parent, 'property');
                if (prop && field(n.parent?.parent ?? null, 'function')?.equals(n.parent!)) {
                  const dst = module.get(prop.text);
                  const site = at(a.offset + m.index + 1 + prop.startIndex);
                  if (dst) ctx.link(owner, dst, 'wxs_call', site);
                  else ctx.issue('unresolved_wxs_export', site);
                }
                continue;
              }
              const dst = dataKey(ctx, unit, n.text);
              if (!dst) continue;
              const site: TemplateEvidence = { ...point, ...classes, directive, expression: body.trim(),
                loops: a === each ? loops : undefined };
              ctx.link(owner, dst, 'reads', site);
            } else {
              for (let i = n.namedChildCount - 1; i >= 0; i--) stack.push(n.namedChild(i)!);
            }
          }
        });
      }
    }
    const point = { ...at(tag.offset), candidates: tag.candidates, tag: tag.name, originalTag: tag.raw };
    if (tag.invalid) {
      ctx.issue(tag.invalid, point);
      for (const name of tag.candidates ?? []) {
        const target = ctx.child(unit, unit.components.get(name)!)?.members.get('$component');
        const candidate = { ...point, tag: name, candidate: true };
        if (target) ctx.link(owner, target, 'component_candidate', candidate);
      }
      continue;
    }
    if (tag.extension) {
      ctx.link(owner, tag.extension, 'uses', point, tag.usage);
      const slots = extensionSlots(tag);
      for (const a of slots) {
        const path = unit.components.get(a.value);
        const target = path && ctx.child(unit, path)?.members.get('$component');
        const site = { ...at(a.offset), via: tag.extension, slot: a.name.slice(8), default: false };
        if (target && slots.filter(s => s.name === a.name).length === 1) ctx.link(owner, target, 'generic', site, tag.usage);
        else ctx.issue('unresolved_generic', site);
      }
    }
    if (tag.child) {
      const component = tag.child.members.get('$component');
      if (component) ctx.link(owner, component, 'uses', point, tag.usage);
      for (const impl of implementations(ctx, unit, tag)) {
        const dst = impl.path && ctx.child(unit, impl.path)?.members.get('$component');
        if (dst) ctx.link(owner, dst, 'generic', impl.point, tag.usage);
        else ctx.issue('unresolved_generic', impl.point);
      }
    }
    if (tag.raw && !tag.child && !/^(input|textarea|switch|slider|picker|checkbox|radio)$/.test(tag.name)) continue;
    if (tag.name && !tag.name.includes('{{') && (tag.child || attr('wx:model') !== undefined)) {
      props(ctx, unit, owner, tag, at, models);
    }
  }
}

// Each invocation owns its reads, even when several callers share one
// physical definition. Only explicit arguments enter a named template.
type Lookup = (name: string) => string | undefined;
function argumentsFor(ctx: Analysis, tag: TemplateTag, at: (offset: number) => Site, lookup: Lookup,
  owner: string, usage: string): Lookup {
  const data = tag.attrs.find(a => a.name === 'data');
  if (!data) return () => undefined;
  const args = new Map<string, string | undefined>();
  const links: [string, Site][] = [];
  const body = /^\{\{([\s\S]*)\}\}$/.exec(data.value)?.[1];
  const valid = body && expression('({' + body + '})', n => {
    const object = n.firstNamedChild;
    if (object?.type !== 'object') return false;
    for (const term of object.namedChildren) {
      const value = field(term, 'value') ?? (term.type === 'spread_element' ? term.firstNamedChild : term);
      const name = term.type === 'spread_element' ? '*' : (field(term, 'key') ?? term).text;
      if (!value || !/^[\w$]+(?:\.[\w$]+)*$/.test(value.text) || args.has(name)
        || !/^(pair|shorthand_property_identifier|spread_element)$/.test(term.type)) return false;
      const root = value.text.split('.')[0]!;
      const dst = tag.locals.has(root) ? undefined : lookup(root);
      args.set(name, dst);
      if (dst) links.push([dst, at(data.offset + value.startIndex)]);
    }
    return true;
  });
  if (!valid) {
    ctx.issue('dynamic_template_data', at(data.offset));
    return () => undefined;
  }
  for (const [dst, point] of links) ctx.link(owner, dst, 'template_argument', point, usage);
  return name => args.get(args.has(name) ? name : '*');
}

function references(tag: TemplateTag, read: (name: string, offset: number, member?: string) => void) {
  for (const a of tag.attrs) {
    if (/^(capture-)?(bind|catch)/.test(a.name) || (tag.name === 'template' && a.name === 'data')) continue;
    for (const m of a.value.matchAll(/\{\{([\s\S]*?)\}\}(?!\})/g)) {
      expression('(' + m[1] + ')', n => {
        for (const id of n.descendantsOfType(['identifier', 'shorthand_property_identifier'])) {
          if ((a.name === 'wx:for' ? tag.outer : tag.locals).has(id.text)) continue;
          read(id.text, a.offset + m.index + 1 + id.startIndex, field(id.parent, 'property')?.text);
        }
      });
    }
  }
}

function expandTemplates(ctx: Analysis, unit: Unit, owner: string, top: TemplateTag[],
  onEvent: (tag: TemplateTag, invocation: TemplateInvocation) => void) {
  if (!top.some(t => /^(template|import|include)$/.test(t.name))) return;
  const docs = new Map<string, { tags: TemplateTag[]; at: (offset: number) => Site }>();
  const main = unit.templatePath ?? unit.path;
  function document(path: string) {
    if (!docs.has(path)) {
      const source = path === main ? unit : { ...unit, template: ctx.sources.get(path)!, templatePath: path };
      docs.set(path, { tags: scan(ctx, source), at: templateSites(source) });
    }
    return docs.get(path)!;
  }
  let count = 0;
  const active = new Set<string>();
  function visit(path: string, caller: string, lookup: Lookup, definition?: TemplateTag, parentUsage?: string) {
    const { tags, at } = document(path);
    const identity = path + ':' + (definition?.offset ?? 'include');
    if (active.has(identity)) return ctx.issue('template_cycle', at(definition?.offset ?? 0));
    active.add(identity);
    const definitions = new Map<string, { path: string; tag: TemplateTag } | null>();
    function declare(file: string) {
      for (const tag of document(file).tags) {
        const name = tag.name === 'template' && !tag.definition && attrValue(tag, 'name');
        if (name) definitions.set(name, definitions.has(name) ? null : { path: file, tag });
      }
    }
    declare(path);
    for (const t of tags) {
      if (t.definition || t.name !== 'import') continue;
      const src = ctx.resolve(path, attrValue(t, 'src') ?? '', 'asset');
      if (!src) { ctx.issue('missing_template_import', at(t.offset)); continue; }
      declare(src);
      if (!definition) ctx.link(caller, ctx.bind(unit, '@import:' + src, 'template_file',
        document(src).at(0)), 'includes', at(t.offset));
    }
    for (const t of tags) {
      if (t.definition !== definition) continue;
      if (parentUsage) {
        if (t.attrs.some(a => /^(capture-)?(bind|catch)/.test(a.name))) {
          onEvent(t, { caller, usage: parentUsage, lookup, at });
        }
        references(t, (name, offset) => {
          const dst = lookup(name);
          if (dst) ctx.link(caller, dst, 'reads', at(offset), parentUsage);
        });
      }
      if (t.name !== 'include' && !(t.name === 'template' && attrValue(t, 'is') !== undefined)) continue;
      if (++count > 512 || active.size >= 64) {
        if (count <= 513) ctx.issue('template_expansion_limit', at(t.offset));
        break;
      }
      const point = { ...at(t.offset), parentUsage };
      const usage = owner + ':template:' + count;
      if (t.name === 'include') {
        const target = ctx.resolve(path, attrValue(t, 'src') ?? '', 'asset');
        if (!target) { ctx.issue('missing_template_include', point); continue; }
        const key = ctx.bind(unit, '@include:' + count, 'template_file', document(target).at(0));
        ctx.link(caller, key, 'includes', point, usage);
        visit(target, key, name => t.locals.has(name) ? undefined : lookup(name), undefined, usage);
      } else {
        const name = attrValue(t, 'is')!;
        const target = definitions.get(name);
        if (!target) {
          ctx.issue(name.includes('{{') ? 'dynamic_template_call' : 'unresolved_template_call', point);
          continue;
        }
        const site = document(target.path).at(target.tag.offset);
        const key = ctx.bind(unit, '@template:' + name + ':' + count, 'template_instance', site);
        const declared = ctx.bind(unit, '@template:' + target.path + ':' + name, 'template', site);
        ctx.link(caller, key, 'template_call', point, usage);
        ctx.link(key, declared, 'template_definition', site, usage);
        visit(target.path, key, argumentsFor(ctx, t, at, lookup, key, usage), target.tag, usage);
      }
    }
    active.delete(identity);
  }
  visit(main, owner, name => dataKey(ctx, unit, name));
}

// A projected node reads parent fields. Fallback content reads the child,
// and scoped slot arguments are resolved only through properties of the slot.
export function connectSlots(ctx: Analysis, all: Map<Unit, TemplateTag[]>) {
  const children = new Map<TemplateTag, TemplateTag[]>();
  for (const tags of all.values()) {
    for (const tag of tags) {
      if (!tag.parent) continue;
      const group = children.get(tag.parent) ?? [];
      group.push(tag);
      children.set(tag.parent, group);
    }
  }
  for (const [unit, tags] of all) {
    const owner = unit.members.get('$component');
    if (!owner) continue;
    const at = templateSites(unit);
    for (const use of tags) {
      if (!use.child || !use.usage) continue;
      const child = use.child;
      const childAt = templateSites(child);
      for (const slot of all.get(child) ?? []) {
        if (slot.name !== 'slot') continue;
        const name = attrValue(slot, 'name') || 'default';
        if (name.includes('{{')) { ctx.issue('dynamic_slot', childAt(slot.offset)); continue; }
        const content = (children.get(use) ?? []).filter(t => (attrValue(t, 'slot') || 'default') === name);
        const conditional = content.length && content.every(t => t.attrs.some(a => /^wx:(if|elif|for)$/.test(a.name)));
        function project(roots: TemplateTag[], fallback: boolean) {
          const kind = fallback ? 'fallback' : 'projects';
          const point = fallback ? childAt : at;
          const source = fallback ? child : unit;
          const dst = ctx.bind(unit, '@slot:' + use.offset + ':' + slot.offset + ':' + kind, 'slot', point(roots[0]?.offset ?? slot.offset));
          const site = { ...at(use.offset), slot: name, slotSite: childAt(slot.offset),
            candidate: Boolean(conditional || roots.some(t => attrValue(t, 'slot-scope'))) || undefined };
          ctx.link(owner!, dst, kind, site, use.usage);
          for (const root of roots) {
            const scoped = attrValue(root, 'slot-scope');
            const aliases = new Map<string, string>();
            if (scoped?.startsWith('{')) {
              for (const part of scoped.slice(1, -1).split(',')) {
                const [prop, local] = part.trim().split(/\s*:\s*/);
                if (prop) aliases.set(local ?? prop, prop);
              }
            }
            const pending = [root];
            for (const t of pending) {
              references(t, (id, offset, member) => {
                const parameter = aliases.has(id) || id === scoped;
                const prop = aliases.get(id) ?? member;
                const key = parameter && directPath.exec(attrValue(slot, prop ?? '') ?? '')?.[2];
                const target = parameter ? key && dataKey(ctx, child, key) : dataKey(ctx, source, id);
                const evidence = { ...point(offset), slotParameter: parameter ? id : undefined, slotProp: parameter ? prop : undefined };
                if (target) ctx.link(dst, target, 'reads', evidence, use.usage);
                else if (parameter) ctx.issue('unresolved_slot_parameter', evidence);
              });
              if (!t.child) pending.push(...children.get(t) ?? []);
            }
          }
        }
        if (content.length) project(content, false);
        if (!content.length || conditional) project(children.get(slot) ?? [], true);
      }
    }
  }
}

const platformScript: Record<string, string> = {
  ali: 'import-sjs', swan: 'import-sjs', qq: 'qs', tt: 'sjs', qa: 'qjs', jd: 'jds', dd: 'dds', ks: 'ks',
};

// Only direct, unmodified exports are callable. A write through an alias
// invalidates the object even if the assignment appears in another branch.
function scriptExports(code: string): Map<string, number> | undefined {
  const tree = getParser('javascript')?.parse(code);
  if (!tree) return;
  try {
    const root = tree.rootNode;
    if (root.hasError) return;
    const functions = new Map<string, number>();
    const aliases = new Set(['module.exports', 'exports', 'module']);
    const declarations = root.descendantsOfType(['variable_declarator', 'assignment_expression']);
    for (const d of declarations) {
      const name = field(d, 'name') ?? field(d, 'left');
      const value = field(d, 'value') ?? field(d, 'right');
      if (name?.type !== 'identifier') continue;
      if (/^(module|exports)$/.test(name.text)) return;
      if (value && aliases.has(value.text)) aliases.add(name.text);
      if (value && /^(function_expression|arrow_function)$/.test(value.type)
        && d.parent?.parent?.type === 'program') functions.set(name.text, name.startIndex);
    }
    for (const assignment of root.descendantsOfType(['assignment_expression', 'augmented_assignment_expression','update_expression'])) {
      const lhs = field(assignment, 'left') ?? field(assignment, 'argument');
      if (!lhs) continue;
      const receiver = field(lhs, 'object')?.text;
      if (!receiver || !aliases.has(receiver)) continue;
      if ((receiver !== 'module.exports' && receiver !== 'module' && receiver !== 'exports')
        || lhs.type !== 'member_expression' || assignment.parent?.parent?.type !== 'program'
        || assignment.type !== 'assignment_expression') return;
    }
    const exported = new Map<string, number>();
    const callable = (n: Ast) => /^(arrow_function|function_expression|method_definition)$/.test(n.type)
      ? n.startIndex : functions.get(n.text);
    for (const stmt of root.namedChildren) {
      const item = stmt.type === 'export_statement' ? field(stmt, 'declaration') : stmt;
      const name = field(item, 'name');
      if (item?.type === 'function_declaration' && name) {
        functions.set(name.text, name.startIndex);
        if (stmt !== item) exported.set(name.text, name.startIndex);
      }
    }
    for (const stmt of root.namedChildren) {
      const assign = stmt.type === 'expression_statement' ? stmt.firstNamedChild : null;
      const left = field(assign, 'left')?.text;
      const value = stmt.type === 'export_statement' ? field(stmt, 'value') : field(assign, 'right');
      if (!value) continue;
      if (left === 'module.exports' || stmt.type === 'export_statement') {
        exported.clear();
        if (value.type !== 'object') continue;
        for (const term of value.namedChildren) {
          if (term.type === 'comment') continue;
          const key = field(term, 'key') ?? field(term, 'name') ?? term;
          if (!/^(property_identifier|shorthand_property_identifier|string)$/.test(key.type)) return;
          const name = literal(key) ?? key.text;
          const pos = callable(field(term, 'value') ?? term);
          if (pos === undefined) exported.delete(name);
          else exported.set(name, pos);
        }
      } else {
        const prop = /^(?:module\.)?exports\.([\w$]+)$/.exec(left ?? '')?.[1];
        if (!prop) continue;
        const pos = callable(value);
        if (pos === undefined) exported.delete(prop);
        else exported.set(prop, pos);
      }
    }
    for (const decl of declarations) {
      const left = field(decl, 'left')?.text;
      if (left && functions.has(left)) return;
    }
    return exported;
  } finally { tree.delete(); }
}

function templateScripts(ctx: Analysis, unit: Unit, owner: string, tags: TemplateTag[]) {
  const modules = new Map<string, Map<string, string>>();
  const platform = platformScript[ctx.profile.mode ?? 'wx'];
  const script = (t: TemplateTag) => t.name === 'wxs' || t.name === 'filter' || t.name === platform;
  const declarations = tags.filter(script).map(tag => ({ tag, source: unit }));
  if (/<(?:wxs|filter|import-sjs|sjs|qs|qjs|jds|dds|ks)\b/.test(unit.source)) {
    const source = { ...unit, templatePath: unit.path, template: unit.source.replace(
      /<(script|style|json)\b[^>]*>[\s\S]*?<\/\1\s*>/g, s => s.replace(/[^\n]/g, ' ')) };
    for (const tag of scan(ctx, source)) if (!tag.parent && script(tag)) declarations.push({ tag, source });
  }
  for (const { tag, source } of declarations) {
    const attr = (name: string) => attrValue(tag, name);
    if ((attr('mode') && attr('mode') !== ctx.profile.mode) || (attr('env') && attr('env') !== ctx.profile.env)) continue;
    const name = attr('module') ?? attr('name') ?? '';
    const loc = templateSites(source)(tag.offset);
    if (!/^[a-zA-Z_$][\w$]*$/.test(name)) { ctx.issue('invalid_wxs_module', loc); continue; }
    const duplicate = modules.has(name);
    const bindings = new Map<string, string>();
    modules.set(name, bindings);
    if (duplicate) { ctx.issue('ambiguous_wxs_module', loc); continue; }
    const request = attr('src') ?? attr('from');
    const ext = tag.name === 'import-sjs' ? 'sjs' : tag.name;
    const path = request === undefined ? loc.path : ctx.resolve(loc.path, request, 'asset')
      ?? ctx.resolve(loc.path, request + '.' + ext, 'asset');
    if (!path) { ctx.issue('missing_wxs_module', loc); continue; }
    const start = request === undefined ? tag.content! : 0;
    const text = request === undefined ? source.template : ctx.sources.get(path)!;
    const end = request === undefined ? text.indexOf('</' + tag.name, start) : text.length;
    const at = templateSites({ ...unit, template: text, templatePath: path });
    const key = ctx.bind(unit, '@wxs:' + name, 'wxs_module', at(start));
    ctx.link(owner, key, 'wxs', loc);
    const exported = end >= start && scriptExports(text.slice(start, end));
    if (!exported) { ctx.issue('unsupported_wxs_exports', loc); continue; }
    for (const [prop, offset] of exported) {
      bindings.set(prop, ctx.bind(unit, '@wxs:' + name + ':' + prop, 'wxs_function', at(start + offset)));
    }
  }
  return modules;
}
