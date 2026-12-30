import { coalesceCallSites } from '../graph/call-sites';
import type { QueryBuilder } from '../db/queries';
import { generateNodeId } from '../extraction/tree-sitter-helpers';
import { localHttpRouteMatcher, TIER_CLIENT_TO_SERVER } from '../resolution/tier-synthesizer';
import type { Edge, Node } from '../types';
import type { Project } from './project';
import type { Binding, Relation } from './types';

function nodeKind(kind: Binding['kind']): Node['kind'] | undefined {
  switch (kind) {
    case 'component':
    case 'function':
    case 'route':
    case 'field': return kind;
    case 'data': return 'field';
    case 'ref':
    case 'shallowRef':
    case 'customRef':
    case 'toRef':
    case 'reactive':
    case 'shallowReactive': return 'variable';
    case 'state':
    case 'registration':
    case 'properties':
    case 'computed': return 'property';
    case 'method':
    case 'lifecycle':
    case 'action':
    case 'mutation':
    case 'getter':
    case 'handler': return 'method';
    default: return undefined;
  }
}

function componentOf(key: string): string {
  return key.slice(0, key.indexOf('#')) + '#$component';
}

export function publishMpxGraph(q: QueryBuilder, projects: Project[], replaced?: ReadonlySet<string>) {
  q.clearFrameworkLinks('mpx', replaced);
  const files = new Map<string, ReturnType<typeof indexFile>>();
  const instances = new Map<string, number>();
  const candidates = new Map<string, { edge: Edge; owners: Set<string> }>();
  const created = new Map<string, { node: Node; parent: string }>();
  let matchRequest: ReturnType<typeof localHttpRouteMatcher> | undefined;

  // Binding each method by scanning all its siblings makes a large page
  // quadratic. Keep overloads together and disambiguate by source below.
  function indexFile(path: string) {
    const nodes = q.getNodesByFile(path);
    const byName = new Map<string, Node[]>();
    for (const node of nodes) {
      const group = byName.get(node.name);
      if (group) group.push(node);
      else byName.set(node.name, [node]);
    }
    const file = nodes.find(n => n.kind === 'file');
    const component = nodes.find(n => n.kind === 'component' && n.startLine === 1);
    return { nodes, byName, file, component };
  }

  function nodesFor(path: string) {
    let nodes = files.get(path);
    if (!nodes) files.set(path, nodes = indexFile(path));
    return nodes;
  }

  function resolve(project: Project, b: Binding): Node | undefined {
    if (b.kind === 'request') {
      const request = /^([A-Z]+) (\/[^?#]*)/.exec(b.name);
      if (!request) return;
      matchRequest ??= localHttpRouteMatcher(q);
      return matchRequest(request[1]!, request[2]!);
    }
    const kind = nodeKind(b.kind);
    if (!kind) return;
    let symbols = nodesFor(b.path);
    // JSON side inputs have no file node. Anchor their declarations at
    // the selected src attribute and keep the actual JSON site on the edge.
    // An indexed config module (e.g. pages.js) owns its declarations.
    let external = false;
    if ((b.kind === 'registration' || kind === 'route') && !symbols.file) {
      const unit = project.units.get(b.key.split('#')[0]!);
      if (unit?.configSite && unit.configPath === b.path) {
        b = { ...b, ...unit.configSite, endLine: unit.configSite.line };
        symbols = nodesFor(b.path);
        external = true;
      }
    }
    const { file, component } = symbols;
    if (!file) return;
    if (kind === 'component' && component) return component;
    // A composable return is scoped to its factory. Match the extractor's
    // qualified name; a same-named helper in a sibling factory is unrelated.
    if (kind === 'function' && b.name.includes('.')) {
      const qualifiedName = b.name.replace(/\.@?/, '::');
      const nested = symbols.nodes.filter(n => n.qualifiedName === qualifiedName && n.startLine === b.line &&
        (n.kind === 'function' || n.kind === 'method'));
      return nested.length === 1 ? nested[0] : undefined;
    }
    const registration = b.kind === 'registration';
    const name = kind === 'component' ? file.name.replace(/\.[^.]+$/, '')
      : b.lifecycle?.registration === 'composition' ? b.lifecycle.trigger
      : b.name.replace(/^(?:usingComponents\.|@(?:instance|field|hook):)/, '');
    const prefix = b.path + '::usingComponents::';
    const matches = (symbols.byName.get(name) ?? []).filter(n => n.startLine === b.line &&
      n.qualifiedName.startsWith(prefix) === registration &&
      (n.kind === kind || (kind === 'variable' && n.kind === 'constant') ||
        ((kind === 'method' || kind === 'function') && /^(function|method|variable|constant|property)$/.test(n.kind))));
    const exact = matches.filter(n => n.startColumn === b.column);
    if (exact.length === 1) return exact[0];
    const sameKind = matches.filter(n => n.kind === kind);
    if (sameKind.length === 1) return sameKind[0];
    if (matches.length > 1) return;
    const declaration = kind === 'function' || kind === 'variable';
    if (matches.length && (declaration || b.kind === 'action' || b.kind === 'mutation')) return matches[0];

    // External scripts, mapped store members and framework callbacks may
    // have no standalone declaration in the language extractor.
    if (declaration || name.startsWith('@')) return;
    const qualifiedName = (registration ? prefix : b.path + (kind === 'route' ? '::pages::' : '::')) + name;
    const id = generateNodeId(b.path, kind, qualifiedName + '@' + b.column, b.line);
    const node: Node = { id, kind, name, qualifiedName,
      language: file.language, filePath: b.path, startLine: b.line, endLine: b.endLine ?? b.line,
      startColumn: b.column, endColumn: b.column + (external ? 'src'.length : name.length), updatedAt: file.updatedAt };
    if (b.specifier) {
      node.signature = b.specifier;
      if (!external) node.endColumn = b.column + b.specifier.length + 2;
    }
    created.set(id, { node, parent: component?.id ?? file.id });
    return node;
  }

  // Resolve within one build and mount first. A shared physical declaration
  // may only expose a hop that every instance of that declaration supports.
  for (const [scope, project] of projects.entries()) {
    const ids = new Map<string, Node>();
    const owners = new Map<string, Set<string>>();
    for (const b of project.bindings.values()) {
      // A standalone JS file can be parsed again as a component's script.
      // Only the inclusion supplies a template instance.
      if (/^(method|lifecycle|data|properties|computed)$/.test(b.kind) &&
          !project.bindings.has(componentOf(b.key))) continue;
      const node = resolve(project, b);
      if (!node) continue;
      ids.set(b.key, node);
      if (!owners.has(node.id)) owners.set(node.id, new Set());
      if (/\.mpx(?:\?mpx-root=[^#]*)?#/.test(b.key)) owners.get(node.id)!.add(b.key);
    }
    for (const [id, keys] of owners) {
      instances.set(id, (instances.get(id) ?? 0) + Math.max(1, keys.size));
    }
    const listeners = new Map<string, Relation>();
    const handlers = new Map<string, Relation>();
    const emits: Relation[] = [];
    const callers = new Map<string, Relation[]>();
    const triggers: Relation[] = [];
    const callbacks = new Map<string, Relation[]>();
    function connect(from: string, to: string, site: Relation, registration = site, kind: Edge['kind'] = 'calls') {
      if (project.bindings.get(from)?.kind === 'event') from = componentOf(from);
      const source = ids.get(from);
      const target = ids.get(to);
      if (!source || !target || source.id === target.id) return;
      const metadata: Record<string, unknown> = {
        framework: 'mpx', via: site.kind, registeredAt: registration.path + ':' + registration.line,
      };
      if (site.path !== source.filePath) metadata.sourceFile = site.path;
      if (site.tag) metadata.tag = site.tag;
      if (site.asyncRoot) metadata.asyncRoot = site.asyncRoot;
      if (site.condition) metadata.condition = site.condition;
      if (registration.kind === 'binds') {
        const binding = project.bindings.get(registration.src)!;
        metadata.event = binding.name.slice(1).split(':')[0];
        metadata.binding = binding.binding;
      }
      const destination = project.bindings.get(to);
      if (destination?.kind === 'request') {
        const [method, href] = destination.name.replace(/[?#].*$/, '').split(' ');
        Object.assign(metadata, { channel: 'http', tier: TIER_CLIENT_TO_SERVER, method, href,
          registeredAt: target.filePath + ':' + target.startLine });
      }
      const edge: Edge = { source: source.id, target: target.id, kind, line: site.line, column: site.column,
        provenance: 'heuristic', metadata };
      const key = JSON.stringify(edge);
      if (!candidates.has(key)) candidates.set(key, { edge, owners: new Set() });
      const local = owners.get(source.id)!;
      if (!local.size || local.has(from)) candidates.get(key)!.owners.add(scope + ':' + (local.size ? from : source.id));
    }
    for (const e of project.edges) {
      if (e.candidate || e.reason || e.proxyUnknown) continue;
      switch (e.kind) {
        case 'emits': emits.push(e); break;
        case 'listens': listeners.set(e.src, e); break;
        case 'binds':
          handlers.set(e.src, e);
          connect(e.src, e.dst, e);
          break;
        case 'registers':
          if (project.bindings.get(e.dst)?.kind === 'lifecycle') connect(e.src, e.dst, e);
          break;
        case 'uses':
          connect(e.src, e.dst, e);
          if (e.registration) connect(e.src, e.registration, e, e, 'references');
          break;
        case 'may_trigger': triggers.push(e); break;
        case 'calls':
          if (project.bindings.get(e.src)?.kind === 'watcher') {
            const list = callbacks.get(e.src) ?? [];
            list.push(e);
            callbacks.set(e.src, list);
            break;
          }
          if (e.usage || componentOf(e.src) === componentOf(e.dst)) {
            const list = callers.get(e.dst) ?? [];
            list.push(e);
            callers.set(e.dst, list);
          }
          connect(e.src, e.dst, e);
          break;
        case 'initializes':
        case 'routes_to': connect(e.src, e.dst, e); break;
        case 'navigates': connect(e.src, e.dst, e, e, 'navigates'); break;
        case 'component':
        case 'placeholder':
        case 'async_component':
        case 'passes':
        case 'model':
        case 'reads':
        case 'writes': connect(e.src, e.dst, e, e, 'references'); break;
      }
    }
    // A value may trigger its watcher. Keep that dependency without
    // representing it as an unconditional call or exposing a synthetic name.
    for (const trigger of triggers) {
      for (const handler of callbacks.get(trigger.dst) ?? []) {
        connect(trigger.src, handler.dst, trigger, handler, 'references');
      }
    }
    // Other occurrences of a tag with no listener do not invalidate a
    // unique handler. Distinct listeners on selected instances must not
    // turn into a fan-out from their shared method.
    const events = new Map<string, { emit: Relation; handler: Relation }[]>();
    for (const emit of emits) {
      const listener = listeners.get(emit.dst);
      const handler = listener && handlers.get(listener.dst);
      if (!handler || listener.usage !== emit.usage) continue;
      const key = JSON.stringify([emit.src, emit.path, emit.line, emit.column]);
      const group = events.get(key) ?? [];
      group.push({ emit, handler });
      events.set(key, group);
    }
    for (const group of events.values()) {
      // A selected child can delegate to another instance method before
      // emitting. Walk local callers back to the selection, once per method
      // even in a cycle. Never cross a second component boundary.
      const methods = new Set([group[0]!.emit.src]);
      const calls: Relation[] = [];
      for (const method of methods) {
        for (const call of callers.get(method) ?? []) {
          if (call.usage) calls.push(call);
          else methods.add(call.src);
        }
      }
      // Without an explicit instance call, separate parents are independent
      // consumers of the event. Keep conflicting siblings ambiguous.
      const independent = !calls.length &&
        new Set(group.map(g => componentOf(g.handler.src))).size === group.length;
      const shared = independent || (new Set(group.map(g => g.handler.dst)).size === 1 &&
        calls.every(call => group.some(g => g.emit.usage === call.usage)));
      for (const { emit, handler } of group) {
        if (shared) connect(emit.src, handler.dst, emit, handler);
        else for (const call of calls) {
          if (call.usage === emit.usage) connect(call.src, handler.dst, { ...call, kind: 'emits' }, handler);
        }
      }
    }
  }
  for (const { node, parent } of created.values()) {
    q.insertNode(node);
    q.insertEdge({ source: parent, target: node.id, kind: 'contains', provenance: 'heuristic', metadata: { framework: 'mpx' } });
  }
  // The native unique index includes line and column. Two calls to the
  // same handler at different sites are independently navigable.
  const accepted: Edge[] = [];
  for (const { edge, owners } of candidates.values()) {
    if (owners.size === instances.get(edge.source)) accepted.push(edge);
  }
  for (const edge of coalesceCallSites(accepted)) q.insertEdge(edge);
}
