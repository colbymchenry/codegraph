/**
 * Will a commit still make sense when it is applied somewhere else?
 *
 * A cherry-pick replays one commit's change onto a branch that may lack what
 * the commit was written against. Git only checks that the text applies. This
 * checks the graph: does everything the commit starts to use, or edits, exist
 * on the target, in the shape the commit expects? Pure over snapshots, like
 * `graph-diff.ts`.
 */
import {
  dependentKeys,
  diffGraphs,
  parseEdgeKey,
  signatureStillFits,
  type Dependent,
  type GraphDiff,
  type GraphSnapshot,
  type SnapNode,
} from './graph-diff';
import { analyzeMerge, mayOnlyHaveMoved, type MergeAnalysis, type SemanticConflict } from './merge-conflicts';
import { dependencyCheck, keyAfterRename, type MergedTree } from './merged-tree';

export type MissingKind =
  | 'absent' // the commit uses a symbol the target does not have
  | 'contract-changed' // the target has it, but with a different signature than the commit saw
  | 'edits-absent'; // the commit edits a symbol the target does not have

export interface MissingDependency {
  kind: MissingKind;
  /** Symbol key on which the commit depends. */
  key: string;
  /** Symbol keys, in the commit, that use it. Empty for edits-absent. */
  usedBy: string[];
}

export interface CherryPickAnalysis {
  /** What the commit changes relative to its parent. */
  change: GraphDiff;
  missing: MissingDependency[];
  /** Conflicts that are not already explained by a missing dependency. */
  conflicts: SemanticConflict[];
  /** The commit (side a) and the target (side b) as a merge based on the parent. */
  merge: MergeAnalysis;
}

/**
 * `merged` is the tree the cherry-pick makes, when git applies it cleanly and
 * the caller has indexed it: what the target lacks is then missing only if the
 * commit's code doesn't reach it there. Its renames are `a` the commit's and
 * `b` the target's, since the parent.
 */
export function analyzeCherryPick(
  parent: GraphSnapshot,
  commit: GraphSnapshot,
  onto: GraphSnapshot,
  merged?: MergedTree,
): CherryPickAnalysis {
  const holds = merged ? dependencyCheck(commit, merged.snapshot, merged.renames.b) : null;
  const change = diffGraphs(parent, commit);
  const missing: MissingDependency[] = [];

  // Symbols the commit itself introduces travel with it, so only what it
  // reaches that already existed in its parent can be missing.
  const introduced = new Set(change.added.map((n) => n.key));
  const usedBy = new Map<string, Dependent[]>();
  for (const e of change.edgesAdded) {
    const { source, kind, target } = parseEdgeKey(e);
    if (introduced.has(target) || !parent.nodes.has(target)) continue;
    if (!onto.nodes.has(target) && holds?.(e)) continue;
    const list = usedBy.get(target) ?? [];
    list.push({ source, kind });
    usedBy.set(target, list);
  }
  for (const [key, uses] of usedBy) {
    const there = onto.nodes.get(key);
    const expected = parent.nodes.get(key)!;
    if (!there) {
      missing.push({ kind: 'absent', key, usedBy: dependentKeys(uses) });
    } else if (!sameContract(expected, there)) {
      // An import only needs the symbol to be there and exported.
      const exportChanged = there.shape.exported !== expected.shape.exported;
      if (!exportChanged && uses.every((u) => u.kind === 'imports')) continue;
      missing.push({ kind: 'contract-changed', key, usedBy: dependentKeys(uses) });
    }
  }
  for (const c of change.changed) {
    if (onto.nodes.has(c.key)) continue;
    // git made the edit in the file's new place.
    if (merged?.snapshot.nodes.has(keyAfterRename(c.key, merged.renames.b))) continue;
    missing.push({ kind: 'edits-absent', key: c.key, usedBy: [] });
  }
  missing.sort((a, b) => a.key.localeCompare(b.key) || a.kind.localeCompare(b.kind));

  // The target as "side b": it removing or re-contracting something the
  // commit starts using is the same finding as a missing dependency.
  const covered = new Set(missing.map((m) => m.key));
  const merge = analyzeMerge(parent, commit, onto, merged);
  const conflicts = merge.conflicts.filter(
    (c) => !(c.kind === 'broken-caller' && c.side === 'b') || !covered.has(c.key),
  );

  return { change, missing, conflicts, merge };
}

/**
 * The analysis, with a second look at what may only have moved. `look` indexes
 * the tree the cherry-pick makes (null when git can't make it), so it is called
 * only when that could change the answer; what it gave is returned too.
 */
export async function analyzeCherryPickTwice(
  parent: GraphSnapshot,
  commit: GraphSnapshot,
  onto: GraphSnapshot,
  look: () => Promise<MergedTree | null>,
): Promise<{ analysis: CherryPickAnalysis; merged: MergedTree | null }> {
  const analysis = analyzeCherryPick(parent, commit, onto);
  const unsure =
    analysis.missing.some((m) => m.kind === 'edits-absent') || mayOnlyHaveMoved(analysis.merge, commit, onto);
  const merged = unsure ? await look() : null;
  return { analysis: merged ? analyzeCherryPick(parent, commit, onto, merged) : analysis, merged };
}

/** Signature and visibility are the parts a caller depends on; the body is not. */
function sameContract(expected: SnapNode, actual: SnapNode): boolean {
  const rest = ({ body: _body, signature: _signature, ...contract }: Record<string, string>): string =>
    JSON.stringify(Object.entries(contract).sort(([a], [b]) => a.localeCompare(b)));
  return rest(expected.shape) === rest(actual.shape) && signatureStillFits(expected, actual);
}

export type CherryPickVerdict = 'safe' | 'missing-dependencies' | 'conflicts';

export function verdictOf(a: CherryPickAnalysis, textualConflict: boolean | null): CherryPickVerdict {
  if (a.conflicts.length > 0 || textualConflict) return 'conflicts';
  if (a.missing.length > 0) return 'missing-dependencies';
  return 'safe';
}
