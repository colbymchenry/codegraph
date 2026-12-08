/**
 * Circular imports between files, read by more than one surface: the
 * `codegraph cycles` command (through `CodeGraph.findCircularDependencies`) and
 * the viewer's map.
 */

export interface FileImportPair {
  source: string;
  target: string;
  conditions?: string[];
  hasUnconditional?: boolean;
}

/**
 * A strongly connected group. Absence of `conditions` identifies an
 * unconditional SCC; its presence identifies an SCC that needs conditional-only
 * imports in the union graph. Bounded condition labels are examples from inside
 * the SCC, not a claim that all are required or can coexist.
 */
export interface FileCycleGroup {
  files: string[];
  conditions?: string[];
  conditionsTruncated?: boolean;
}

/**
 * The strongly connected components of a file import graph, each with more than
 * one file: groups of files that all reach each other through imports. A group
 * is not a path. Two files that import each other are a group of two, and a
 * 400-file knot is one group of 400, whatever the number of distinct loops that
 * run through it, which depends on the order they are walked in.
 *
 * Computes the union of conditional and unconditional imports; this does not
 * guarantee that all conditions coexist. Files are sorted inside a group and
 * groups by size, then first file, so two runs over one index print the same report.
 */
export function findFileCycles(pairs: ReadonlyArray<FileImportPair>): string[][] {
  const adjacency = new Map<string, string[]>();
  for (const pair of pairs) {
    let out = adjacency.get(pair.source);
    if (!out) adjacency.set(pair.source, (out = []));
    out.push(pair.target);
  }
  // Deterministic iteration: SQLite's DISTINCT ordering is not a contract.
  const nodes = [...new Set([...adjacency.keys(), ...[...adjacency.values()].flat()])].sort();
  for (const list of adjacency.values()) list.sort();

  return tarjan(nodes, (id) => adjacency.get(id) ?? [])
    .filter((component) => component.length > 1)
    .map((component) => component.slice().sort())
    .sort((a, b) => a.length - b.length || (a[0] ?? '').localeCompare(b[0] ?? ''));
}

/** Find union-graph SCCs and distinguish those supported unconditionally. */
export function findFileCycleGroups(pairs: ReadonlyArray<FileImportPair>): FileCycleGroup[] {
  const unionCycles = findFileCycles(pairs);
  if (unionCycles.length === 0) return [];

  const isUnconditional = (pair: FileImportPair): boolean =>
    pair.hasUnconditional ?? !pair.conditions?.length;
  const unconditionalPairs = pairs.filter(isUnconditional);
  if (unconditionalPairs.length === pairs.length) {
    return unionCycles.map((files) => ({ files }));
  }

  const unconditionalCycles = findFileCycles(unconditionalPairs);
  const unconditionalSizes = new Map(unconditionalCycles.map((files) => [files[0]!, files.length]));
  const groups: FileCycleGroup[] = unconditionalCycles.map((files) => ({ files }));
  const pending: Array<{ files: string[]; labels: Set<string>; truncated: boolean }> = [];
  const componentOf = new Map<string, number>();
  for (const files of unionCycles) {
    if (unconditionalSizes.get(files[0]!) === files.length) continue;
    const index = pending.length;
    pending.push({ files, labels: new Set(), truncated: false });
    for (const file of files) componentOf.set(file, index);
  }
  if (pending.length === 0) return groups;

  const unconditionalTargets = new Map<string, Set<string>>();
  for (const pair of unconditionalPairs) {
    const index = componentOf.get(pair.source);
    if (index === undefined || componentOf.get(pair.target) !== index) continue;
    let targets = unconditionalTargets.get(pair.source);
    if (!targets) unconditionalTargets.set(pair.source, (targets = new Set()));
    targets.add(pair.target);
  }
  for (const pair of pairs) {
    if (isUnconditional(pair)) continue;
    const index = componentOf.get(pair.source);
    if (index === undefined || componentOf.get(pair.target) !== index ||
        unconditionalTargets.get(pair.source)?.has(pair.target)) continue;
    const entry = pending[index]!;
    for (const condition of pair.conditions ?? []) {
      if (condition.length > 120) entry.truncated = true;
      const label = condition.length > 120 ? `${condition.slice(0, 119)}…` : condition;
      if (entry.labels.has(label)) continue;
      if (entry.labels.size < 10) {
        entry.labels.add(label);
      } else {
        entry.truncated = true;
        let largest = '';
        for (const existing of entry.labels) if (existing > largest) largest = existing;
        if (label < largest) {
          entry.labels.delete(largest);
          entry.labels.add(label);
        }
      }
    }
  }

  for (const entry of pending) {
    groups.push({
      files: entry.files,
      conditions: [...entry.labels].sort(),
      ...(entry.truncated ? { conditionsTruncated: true } : {}),
    });
  }
  return groups.sort((a, b) => a.files.length - b.files.length ||
    (a.files[0] ?? '').localeCompare(b.files[0] ?? ''));
}

/** Tarjan's strongly connected components, iterative so a deep graph cannot blow the stack. */
function tarjan(nodes: readonly string[], edgesOf: (id: string) => readonly string[]): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  let counter = 0;

  for (const start of nodes) {
    if (index.has(start)) continue;
    const work: Array<{ id: string; edges: readonly string[]; at: number }> = [
      { id: start, edges: edgesOf(start), at: 0 },
    ];
    index.set(start, counter);
    low.set(start, counter);
    counter += 1;
    stack.push(start);
    onStack.add(start);

    while (work.length > 0) {
      const frame = work[work.length - 1];
      if (frame === undefined) break;
      if (frame.at < frame.edges.length) {
        const next = frame.edges[frame.at]!;
        frame.at += 1;
        if (!index.has(next)) {
          index.set(next, counter);
          low.set(next, counter);
          counter += 1;
          stack.push(next);
          onStack.add(next);
          work.push({ id: next, edges: edgesOf(next), at: 0 });
        } else if (onStack.has(next)) {
          low.set(frame.id, Math.min(low.get(frame.id) ?? 0, index.get(next) ?? 0));
        }
        continue;
      }
      work.pop();
      if (low.get(frame.id) === index.get(frame.id)) {
        const component: string[] = [];
        for (;;) {
          const popped = stack.pop();
          if (popped === undefined) break;
          onStack.delete(popped);
          component.push(popped);
          if (popped === frame.id) break;
        }
        out.push(component);
      }
      const parent = work[work.length - 1];
      if (parent) low.set(parent.id, Math.min(low.get(parent.id) ?? 0, low.get(frame.id) ?? 0));
    }
  }
  return out;
}
