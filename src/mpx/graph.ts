import type { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { generateNodeId } from '../extraction/tree-sitter-helpers';
import type { Edge, Node } from '../types';
import type { Binding, Relation } from './types';

// A template or profile edit can change a call between two untouched scripts.
// Replace only the rows this pass owns, including on a failed publication.
export function clearMpxGraph(db: SqliteDatabase, q: QueryBuilder) {
  db.exec(`DELETE FROM edges WHERE provenance='heuristic' AND metadata LIKE '{"framework":"mpx"%';
    DELETE FROM nodes WHERE id GLOB 'mpx:*';`);
  q.clearCache();
}

export function publishMpxGraph(db: SqliteDatabase, q: QueryBuilder) {
  clearMpxGraph(db, q);
  const files = new Map<string, Node[]>();
  const instances = new Map<string, number>();
  const candidates = new Map<string, { edge: Edge; owners: Set<string> }>();
  const created = new Map<string, Node>();
  function resolve(b: Binding): Node | undefined {
    if (!/^(component|method|function|lifecycle|action|mutation|getter|request|route|handler|state)$/.test(b.kind)) return;
    let nodes = files.get(b.path);
    if (!nodes) files.set(b.path, nodes = q.getNodesByFile(b.path));
    if (b.kind === 'component') return nodes.find(n => n.kind === 'component' && n.startLine === 1);
    const name = b.kind === 'request' ? b.name.replace(/[?#].*$/, '').replace(/https?:\/\/[^/]+/i, '') : b.name;
    const matches = nodes.filter(n => n.name === name && n.startLine === b.line &&
      !n.qualifiedName.startsWith(b.path + '::usingComponents::') &&
      (b.kind === 'route' ? n.kind === 'route' : b.kind !== 'request' && /^(function|method|variable|constant|property)$/.test(n.kind)));
    if (matches.length) return matches.length === 1 ? matches[0] : undefined;

    // Script blocks with src=, store members and framework callbacks may have
    // no standalone declaration in the JS/TS extractor. Keep their real site.
    if (b.kind === 'function' || (b.kind === 'method' && b.path.endsWith('.mpx'))) return;
    const file = nodes.find(n => n.kind === 'file');
    if (!file) return;
    const kind = b.kind === 'request' || b.kind === 'route' ? 'route' : b.kind === 'state' ? 'property' : 'method';
    const id = 'mpx:' + generateNodeId(b.path, kind, name + '@' + b.column, b.line);
    const node: Node = { id, kind, name, qualifiedName: b.path + '::' + name,
      language: file.language, filePath: b.path, startLine: b.line, endLine: b.endLine ?? b.line,
      startColumn: b.column, endColumn: b.column + name.length, updatedAt: file.updatedAt };
    created.set(id, node);
    return node;
  }

  // Resolve within one build and mount first. A shared physical declaration
  // may only expose a hop that every instance of that declaration supports.
  for (const { scope } of db.prepare('SELECT scope FROM mpx_profiles').all()) {
    const ids = new Map<string, string>();
    const hooks = new Set<string>();
    const owners = new Map<string, Set<string>>();
    for (const row of db.prepare('SELECT payload FROM mpx_bindings WHERE scope=?').iterate(scope)) {
      const b: Binding = JSON.parse(row.payload);
      const node = resolve(b);
      if (!node) continue;
      ids.set(b.key, node.id);
      if (b.kind === 'lifecycle') hooks.add(b.key);
      // An external script is parsed both on its own and for each SFC
      // that includes it. Only the latter represent component instances.
      if (!owners.has(node.id)) owners.set(node.id, new Set());
      if (/\.mpx(?:\?mpx-root=[^#]*)?#/.test(b.key)) owners.get(node.id)!.add(b.key);
    }
    for (const [id, keys] of owners) {
      instances.set(id, (instances.get(id) ?? 0) + Math.max(1, keys.size));
    }
    const listeners = new Map<string, Relation>();
    const handlers = new Map<string, Relation>();
    const emits: Relation[] = [];
    const uses = new Map<string, number>();
    const selections = new Map<string, Relation[]>();
    function connect(from: string, to: string, site: Relation, registration = site, kind: Edge['kind'] = 'calls') {
      const source = ids.get(from);
      const target = ids.get(to);
      if (!source || !target || source === target) return;
      const edge: Edge = { source, target, kind, line: site.line, column: site.column, provenance: 'heuristic',
        metadata: { framework: 'mpx', via: site.kind, registeredAt: registration.path + ':' + registration.line } };
      const key = JSON.stringify(edge);
      if (!candidates.has(key)) candidates.set(key, { edge, owners: new Set() });
      const local = owners.get(source)!;
      if (!local.size || local.has(from)) candidates.get(key)!.owners.add(scope + ':' + (local.size ? from : source));
    }
    for (const row of db.prepare('SELECT payload FROM mpx_edges WHERE scope=?').iterate(scope)) {
      const e: Relation = JSON.parse(row.payload);
      if (e.candidate || e.reason) continue;
      switch (e.kind) {
        case 'emits': emits.push(e); break;
        case 'listens': listeners.set(e.src, e); break;
        case 'binds':
          handlers.set(e.src, e);
          connect(e.src.split('#')[0] + '#$component', e.dst, e);
          break;
        case 'registers':
          if (hooks.has(e.dst)) connect(e.src, e.dst, e);
          break;
        case 'uses':
          uses.set(e.dst, (uses.get(e.dst) ?? 0) + 1);
          break;
        case 'calls':
          if (e.usage) {
            const list = selections.get(e.dst) ?? [];
            list.push(e);
            selections.set(e.dst, list);
          }
          connect(e.src, e.dst, e);
          break;
        case 'initializes':
        case 'routes_to': connect(e.src, e.dst, e); break;
        case 'navigates': connect(e.src, e.dst, e, e, 'navigates'); break;
        case 'reads':
        case 'writes': connect(e.src, e.dst, e, e, 'references'); break;
      }
    }
    for (const emit of emits) {
      const listener = listeners.get(emit.dst);
      const handler = listener && handlers.get(listener.dst);
      if (!handler || listener.usage !== emit.usage) continue;
      const component = emit.src.split('#')[0] + '#$component';
      if ((uses.get(component) ?? 0) <= 1) {
        connect(emit.src, handler.dst, emit, handler);
        continue;
      }
      // A shared method cannot carry the selected instance through another
      // graph hop. Join the selection directly to its own listener instead.
      for (const call of selections.get(emit.src) ?? []) {
        if (call.usage === emit.usage) connect(call.src, handler.dst, { ...call, kind: 'emits' }, handler);
      }
    }
  }
  for (const node of created.values()) {
    q.insertNode(node);
    q.insertEdge({ source: 'file:' + node.filePath, target: node.id, kind: 'contains' });
  }
  const existing = new Map<string, Set<string>>();
  for (const { edge, owners } of candidates.values()) {
    if (owners.size !== instances.get(edge.source)) continue;
    let seen = existing.get(edge.source);
    if (!seen) existing.set(edge.source, seen = new Set(q.getOutgoingEdges(edge.source).map(e => e.kind + ':' + e.target)));
    const key = edge.kind + ':' + edge.target;
    if (seen.has(key)) continue;
    seen.add(key);
    q.insertEdge(edge);
  }
}
