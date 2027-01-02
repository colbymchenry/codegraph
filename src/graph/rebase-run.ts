/**
 * `codegraph diff --rebase`: resolve the refs, build the graphs for the new
 * base, the branch and each of its commits, and replay them.
 */
import {
  commitOfTree,
  commitsBetween,
  mergeBase,
  mergedTree,
  parentOf,
  renamedFiles,
  resolveRef,
  subjectOf,
} from '../sync/git-refs';
import type { GraphSnapshot } from './graph-diff';
import type { SemanticConflict } from './merge-conflicts';
import { runMerge } from './merge-run';
import { snapshotOfCommit } from './ref-graph';
import { replayCommits, type ReplayInput, type ReplayResult } from './rebase';

export type RebaseStatus = 'nothing-to-rebase' | 'fast-forward' | 'safe' | 'breaks-at-commit' | 'no-common-history';

export interface RebaseResult extends ReplayResult {
  /**
   * Conflicts in the final result (new base vs whole branch, from their
   * merge-base). Empty when a later commit repairs what an earlier one broke.
   */
  endConflicts: SemanticConflict[];
}

export interface RebaseReport {
  branch: string;
  branchSha: string;
  onto: string;
  ontoSha: string;
  baseSha: string | null;
  status: RebaseStatus;
  /** Commits replayed / on the branch beyond `limit`. */
  replayed: number;
  notReplayed: number;
  /** Whole-branch textual merge with the new base, as a hint where git will stop. */
  textualConflict: boolean | null;
  result: RebaseResult | null;
}

export async function runRebase(
  repoRoot: string,
  branch: string,
  onto: string,
  options: { limit?: number; onProgress?: (message: string) => void } = {},
): Promise<RebaseReport> {
  const branchSha = resolveRef(repoRoot, branch);
  if (!branchSha) throw new Error(`Cannot resolve ${branch} to a commit`);
  const ontoSha = resolveRef(repoRoot, onto);
  if (!ontoSha) throw new Error(`Cannot resolve ${onto} to a commit`);
  const head = { branch, branchSha, onto, ontoSha, replayed: 0, notReplayed: 0, textualConflict: null, result: null };

  const baseSha = mergeBase(repoRoot, ontoSha, branchSha);
  if (!baseSha) return { ...head, baseSha: null, status: 'no-common-history' };
  if (baseSha === branchSha) return { ...head, baseSha, status: 'nothing-to-rebase' };

  const all = commitsBetween(repoRoot, baseSha, branchSha, true);
  const limit = options.limit ?? 20;
  const chosen = all.slice(0, limit);

  // The branch sits directly on the new base: the rebase moves nothing.
  if (baseSha === ontoSha) {
    return { ...head, baseSha, status: 'fast-forward', replayed: 0, notReplayed: 0, textualConflict: false };
  }

  // One commit's graph is the next one's parent, so each is read once.
  const memo = new Map<string, Promise<GraphSnapshot>>();
  const snapshot = (sha: string): Promise<GraphSnapshot> => {
    let p = memo.get(sha);
    if (!p) memo.set(sha, (p = snapshotOfCommit(repoRoot, sha, options.onProgress)));
    return p;
  };
  const { analysis: whole, textualConflict } = await runMerge(
    repoRoot,
    { base: baseSha, a: ontoSha, b: branchSha },
    snapshot,
  );

  const inputs: ReplayInput[] = [];
  // What each commit lands on: the new base, then that with the commits before
  // it. Null from the first one git can't apply by itself.
  let tip: string | null = ontoSha;
  for (const sha of chosen) {
    const parentSha = parentOf(repoRoot, sha);
    if (!parentSha) continue;
    const landsOn: string | null = tip;
    const tree: string | null = landsOn ? mergedTree(repoRoot, landsOn, sha, parentSha).tree : null;
    inputs.push({
      sha,
      subject: subjectOf(repoRoot, sha),
      parent: await snapshot(parentSha),
      commit: await snapshot(sha),
      look: async () =>
        landsOn && tree
          ? {
              snapshot: await snapshot(tree),
              renames: { a: renamedFiles(repoRoot, parentSha, sha), b: renamedFiles(repoRoot, parentSha, landsOn) },
            }
          : null,
    });
    tip = landsOn && tree ? commitOfTree(repoRoot, tree, landsOn) : null;
  }
  const replay = await replayCommits(await snapshot(ontoSha), inputs);
  const result: RebaseResult = { ...replay, endConflicts: whole.conflicts };
  return {
    ...head,
    baseSha,
    status: result.firstBreaking ? 'breaks-at-commit' : 'safe',
    replayed: inputs.length,
    notReplayed: all.length - chosen.length,
    textualConflict,
    result,
  };
}
