/**
 * The merge analysis of two commits: build the graphs, compare them, and take a
 * second look at what may only have moved. Behind `codegraph diff <a> <b>` and
 * each branch of `--sweep`.
 */
import { mergedTree, renamedFiles } from '../sync/git-refs';
import type { GraphSnapshot } from './graph-diff';
import { analyzeMerge, mayOnlyHaveMoved, type MergeAnalysis } from './merge-conflicts';

export interface MergeRun {
  analysis: MergeAnalysis;
  /** Whether git's own merge stops on a conflict; null when it can't be told. */
  textualConflict: boolean | null;
}

export async function runMerge(
  repoRoot: string,
  shas: { base: string; a: string; b: string },
  /** Snapshot of a commit or a tree, so a sweep can share them between branches. */
  snapshot: (sha: string) => Promise<GraphSnapshot>,
): Promise<MergeRun> {
  const base = await snapshot(shas.base);
  const a = await snapshot(shas.a);
  const b = await snapshot(shas.b);
  const merge = mergedTree(repoRoot, shas.a, shas.b);
  let analysis = analyzeMerge(base, a, b);
  // One more tree to index, so only when it could change the answer. Where git
  // stops on a conflict there is no merged tree to look at.
  if (merge.tree && mayOnlyHaveMoved(analysis, a, b)) {
    const renames = {
      a: renamedFiles(repoRoot, shas.base, shas.a),
      b: renamedFiles(repoRoot, shas.base, shas.b),
    };
    analysis = analyzeMerge(base, a, b, { snapshot: await snapshot(merge.tree), renames });
  }
  return { analysis, textualConflict: merge.conflict };
}
