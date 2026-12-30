/**
 * How a caller's call sites read, wherever callers are listed: `codegraph
 * callers`, codegraph_callers and the trail of codegraph_node (#2909). Each
 * site is a line to edit when the symbol changes, so the list says them all,
 * up to a cap that keeps one busy caller from crowding out the rest.
 */
import type { Edge, Node } from '../types';

/** The lines `edges` sit on, ascending, once each. An edge with no line adds none. */
export function callSiteLines(edges: readonly Edge[]): number[] {
  const lines = new Set<number>();
  for (const edge of edges) {
    if (typeof edge.line === 'number' && edge.line > 0) lines.add(edge.line);
  }
  return [...lines].sort((a, b) => a - b);
}

/** `9, 10, 14`, or past `max` lines `9, 10, 14, +7 more`. */
export function formatCallSiteLines(lines: readonly number[], max: number): string {
  const shown = lines.slice(0, max).join(', ');
  return lines.length > max ? `${shown}, +${lines.length - max} more` : shown;
}

/** An external template can supply the call while its component owns the symbol. */
export function externalCallSiteFile(edge: Edge): string | undefined {
  const source = edge.metadata?.sourceFile;
  return typeof source === 'string' && source ? source : undefined;
}

export function callSiteFiles(edges: readonly Edge[], callerPath: (edge: Edge) => string) {
  if (!edges.some(externalCallSiteFile)) return;
  const files = new Map<string, Edge[]>();
  for (const edge of edges) {
    if (!edge.line || edge.line <= 0) continue;
    const file = externalCallSiteFile(edge) ?? callerPath(edge);
    const sites = files.get(file);
    if (sites) sites.push(edge);
    else files.set(file, [edge]);
  }
  return [...files].map(([filePath, sites]) => ({ filePath, lines: callSiteLines(sites) }));
}

/** Keep the per-caller cap across files and each line with its own path. */
export function formatCallerLocation(node: Node, edges: readonly Edge[], max: number): string {
  const files = callSiteFiles(edges, () => node.filePath);
  if (!files?.length) {
    const lines = callSiteLines(edges);
    if (lines.length) return `${node.filePath}:${formatCallSiteLines(lines, max)}`;
    return node.filePath + (node.startLine ? `:${node.startLine}` : '');
  }
  const shown: string[] = [];
  for (const { filePath, lines } of files) {
    if (max > 0) shown.push(`${filePath}:${lines.slice(0, max).join(', ')}`);
    max -= lines.length;
  }
  if (max < 0) shown.push(`+${-max} more`);
  return shown.join(', ');
}

/**
 * `rows` with the ones that aren't test code first, each half in its own
 * order. Callers come back in id order, so a symbol called mostly from tests
 * can fill a capped list with tests while the callers that run in production
 * sit past the cap, and an agent reads the page as the whole answer.
 */
export function nonTestFirst<T>(rows: readonly T[], isTest: (row: T) => boolean): T[] {
  const tests: T[] = [];
  const rest: T[] = [];
  for (const row of rows) (isTest(row) ? tests : rest).push(row);
  return [...rest, ...tests];
}
