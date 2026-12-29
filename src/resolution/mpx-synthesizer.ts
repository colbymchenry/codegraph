import { posix as path } from 'path';
import type { QueryBuilder } from '../db/queries';
import type { Edge } from '../types';
import type { MaybeYield } from './cooperative-yield';
import { applyAliases } from './path-aliases';
import type { ResolutionContext } from './types';

// Local declarations survive a missing target. Rejoin against the indexed
// file set after additions, removals and alias changes, never by basename.
export async function mpxEdges(queries: QueryBuilder, ctx: ResolutionContext, yieldToLoop: MaybeYield): Promise<Edge[]> {
  const files = new Set(ctx.getAllFiles().filter(f => f.endsWith('.mpx')));
  const variants = new Set<string>();
  for (const file of files) {
    const base = file.replace(/\.(?:wx|ali|swan|qq|tt|dd|web|ios|android|harmony)\.mpx$/, '.mpx');
    if (base !== file) variants.add(base);
  }
  const edges: Edge[] = [];
  for (const file of files) {
    await yieldToLoop();
    const nodes = ctx.getNodesInFile(file);
    const owner = nodes.find(n => n.kind === 'component' && n.startLine === 1);
    if (!owner) continue;
    const uses = queries.getOutgoingEdges(owner.id, ['references']);
    for (const node of nodes) {
      const route = node.kind === 'route';
      if (!route && !(node.kind === 'property' && node.qualifiedName.startsWith(file + '::usingComponents::'))) continue;
      const spec = node.signature;
      if (!spec || /[?#:]/.test(spec)) continue;
      const local = spec.startsWith('./') || spec.startsWith('../') || (route && !spec.startsWith('@'));
      const aliases = local ? null : ctx.getNearestAliases?.(file) ?? ctx.getProjectAliases?.();
      const bases = local ? [path.join(path.dirname(file), spec)]
        : aliases ? applyAliases(spec, aliases, ctx.getProjectRoot()) : [];
      const candidates = bases.flatMap(base => base.endsWith('.mpx') ? [base] : [base + '.mpx', base + '/index.mpx']);
      if (candidates.some(f => variants.has(f))) continue;
      const targets = [...new Set(candidates.filter(f => files.has(f)))];
      if (targets.length !== 1) continue;
      const target = ctx.getNodesInFile(targets[0]!).find(n => n.kind === 'component' && n.startLine === 1);
      if (!target || target.id === owner.id) continue;
      const metadata = { synthesizedBy: route ? 'mpx-page' : 'mpx-registration', registeredAt: file + ':' + node.startLine };
      edges.push({ source: node.id, target: target.id, kind: route ? 'calls' : 'references', metadata,
        line: node.startLine, column: node.startColumn, provenance: 'heuristic' });
      if (route) continue;
      const use = uses.find(e => e.target === node.id);
      if (use) edges.push({ source: owner.id, target: target.id, kind: 'calls', line: use.line, column: use.column,
        metadata: { ...metadata, synthesizedBy: 'mpx-template', tag: node.name }, provenance: 'heuristic' });
    }
  }
  return edges;
}
