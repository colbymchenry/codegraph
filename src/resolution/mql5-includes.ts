/**
 * Which file an MQL5 `#include` names.
 *
 * MetaEditor finds a quoted path from the including file's own folder and an
 * angle-bracketed one under the terminal's `MQL5/Include`, on Windows, where
 * case is ignored: the standard library itself includes `RuleParser.mqh` for
 * its `ruleparser.mqh`. An index may hold one `Include` folder at its root,
 * `MQL5/Include` below it, or several copies of the tree; an included file is
 * looked for in the one nearest the file that includes it.
 *
 * The extractor has already written the path with `/` (languages/mql5.ts).
 */
import * as path from 'path';
import { isMql5File } from '../extraction/languages/mql5';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

/** Whether `ref` is an MQL5 file's `#include`. */
export function isMql5IncludeRef(ref: UnresolvedRef): boolean {
  return ref.language === 'cpp' && ref.referenceKind === 'imports' && isMql5File(ref.filePath);
}

/** How many leading folders two project paths share. */
function sharedFolders(a: string, b: string): number {
  const left = a.split('/');
  const right = b.split('/');
  let n = 0;
  while (n < left.length - 1 && n < right.length - 1 && left[n] === right[n]) n++;
  return n;
}

/** The indexed file an MQL5 `#include` names, or null for any other reference and a file the index lacks. */
export function resolveMql5Include(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  if (!isMql5IncludeRef(ref)) return null;
  const written = ref.referenceName.trim();
  const beside = path.posix.join(path.posix.dirname(ref.filePath), written).toLowerCase();
  const underInclude = path.posix.join('include', written).toLowerCase();
  const files = context.getNodesByLowerName(path.posix.basename(beside)).filter((n) => n.kind === 'file');

  let target = files.find((n) => n.filePath.toLowerCase() === beside);
  let confidence = 0.92;
  // A path that climbs out of `Include` is relative to its file or nothing.
  if (!target && underInclude.startsWith('include/')) {
    confidence = 0.9;
    let nearest = -1;
    for (const file of files) {
      const lower = file.filePath.toLowerCase();
      if (lower !== underInclude && !lower.endsWith(`/${underInclude}`)) continue;
      const shared = sharedFolders(file.filePath, ref.filePath);
      if (shared > nearest) {
        nearest = shared;
        target = file;
      }
    }
  }
  return target ? { original: ref, targetNodeId: target.id, confidence, resolvedBy: 'import' } : null;
}
