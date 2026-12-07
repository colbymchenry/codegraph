import type { Edge } from '../../types';

/** Only string conditions are part of the indexed-edge contract. */
export function edgeCondition(edge: Edge): string | undefined {
  const value = edge.metadata?.condition;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Do not let control characters in indexed metadata alter a text response. */
export function formatCondition(condition: string): string {
  return JSON.stringify(condition).slice(1, -1);
}

/** Name conditional sites without concealing any unconditional sites. */
export function describeConditions(edges: readonly Edge[]): string {
  const sites = new Set<string>();
  let unconditional = false;
  for (const edge of edges) {
    const condition = edgeCondition(edge);
    if (condition === undefined) {
      unconditional = true;
      continue;
    }
    sites.add(`${edge.line ? `line ${edge.line}: ` : ''}when ${formatCondition(condition)}`);
  }
  if (sites.size === 0) return '';
  return [...sites, ...(unconditional ? ['other sites unconditional'] : [])].join('; ');
}
