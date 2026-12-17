/**
 * Replaying a branch's commits onto a new base, in graph terms.
 *
 * `git rebase` applies the commits one at a time and stops when the text will
 * not apply. It cannot tell that commit 3 now calls something the new base
 * removed. Each commit is checked as a cherry-pick onto "the new base plus the
 * commits already replayed", so what an earlier commit introduced is there for
 * the next one. Pure over snapshots; the git side is `rebase-run.ts`.
 */
import { analyzeCherryPickTwice, verdictOf, type CherryPickAnalysis, type CherryPickVerdict } from './cherry-pick';
import { applyDiff, type GraphSnapshot } from './graph-diff';
import type { MergedTree } from './merged-tree';

export interface ReplayInput {
  sha: string;
  subject: string;
  /** Graph of the commit's parent and of the commit itself. */
  parent: GraphSnapshot;
  commit: GraphSnapshot;
  /** Index the tree the rebase has after this commit, or null when git can't make it. */
  look?: () => Promise<MergedTree | null>;
}

export interface ReplayStep {
  sha: string;
  subject: string;
  verdict: CherryPickVerdict;
  analysis: CherryPickAnalysis;
}

export interface ReplayResult {
  steps: ReplayStep[];
  /** First commit that would not replay cleanly, or null. */
  firstBreaking: ReplayStep | null;
}

export async function replayCommits(onto: GraphSnapshot, commits: readonly ReplayInput[]): Promise<ReplayResult> {
  const steps: ReplayStep[] = [];
  let effective = onto;
  for (const c of commits) {
    const look = c.look ?? (async () => null);
    const { analysis, merged } = await analyzeCherryPickTwice(c.parent, c.commit, effective, look);
    steps.push({ sha: c.sha, subject: c.subject, verdict: verdictOf(analysis, null), analysis });
    // The tree itself where it was indexed: it has the change where the new base
    // keeps that code, not at the path the commit was written for.
    effective = merged ? merged.snapshot : applyDiff(effective, analysis.change);
  }
  return { steps, firstBreaking: steps.find((s) => s.verdict !== 'safe') ?? null };
}
