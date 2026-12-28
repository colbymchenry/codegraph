import * as path from 'path';
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

/**
 * Per-context memo: the files a script sources (from its import nodes, since
 * resolution builds no edges until it finishes) and the source closure built
 * from them. Dropped with the resolver's other caches (clearBashCallMemos).
 */
interface BashCallMemos {
  sources: Map<string, string[]>;
  closures: Map<string, Set<string>>;
  /** `script\0name` to the function a call there means, so redefinitions stay linear. */
  calls: Map<string, Node | null>;
}
const BASH_CALL_MEMOS = new WeakMap<ResolutionContext, BashCallMemos>();

export function clearBashCallMemos(context: ResolutionContext): void {
  BASH_CALL_MEMOS.delete(context);
}

function getMemos(context: ResolutionContext): BashCallMemos {
  let memo = BASH_CALL_MEMOS.get(context);
  if (!memo) {
    memo = { sources: new Map(), closures: new Map(), calls: new Map() };
    BASH_CALL_MEMOS.set(context, memo);
  }
  return memo;
}

/** The project file `source spec` names from `fromFile`: that exact path, never a guess. */
function sourceTarget(spec: string, fromFile: string, context: ResolutionContext): string | null {
  const target = path.posix.join(path.posix.dirname(fromFile), spec);
  return !target.startsWith('../') && context.fileExists(target) ? target : null;
}

/** The indexed files one script sources directly. */
function sourcedFiles(filePath: string, context: ResolutionContext, memo: BashCallMemos): string[] {
  const cached = memo.sources.get(filePath);
  if (cached) return cached;
  const targets: string[] = [];
  for (const node of context.getNodesInFile(filePath)) {
    if (node.kind !== 'import' || node.language !== 'bash') continue;
    const target = sourceTarget(node.name, filePath, context);
    if (target) targets.push(target);
  }
  memo.sources.set(filePath, targets);
  return targets;
}

/** A script and every file it sources, transitively. */
function sourceClosure(filePath: string, context: ResolutionContext, memo: BashCallMemos): Set<string> {
  const cached = memo.closures.get(filePath);
  if (cached) return cached;
  const closure = new Set<string>([filePath]);
  const stack = [filePath];
  while (stack.length > 0) {
    const file = stack.pop()!;
    for (const target of sourcedFiles(file, context, memo)) {
      if (closure.has(target)) continue;
      closure.add(target);
      const known = memo.closures.get(target);
      if (known) {
        for (const f of known) closure.add(f);
      } else {
        stack.push(target);
      }
    }
  }
  memo.closures.set(filePath, closure);
  return closure;
}

/**
 * The function `name` means in `filePath`: the script's own last definition,
 * else the last one in the single sourced file (transitively) that has any.
 */
function calledFunction(
  name: string,
  filePath: string,
  context: ResolutionContext,
  memo: BashCallMemos
): Node | null {
  const key = `${filePath}\0${name}`;
  const cached = memo.calls.get(key);
  if (cached !== undefined) return cached;
  const closure = sourceClosure(filePath, context, memo);
  let candidates = context
    .getNodesByName(name)
    .filter((n) => n.language === 'bash' && n.kind === 'function' && closure.has(n.filePath));
  const local = candidates.filter((n) => n.filePath === filePath);
  if (local.length > 0) candidates = local;
  let target: Node | null = null;
  if (candidates.every((n) => n.filePath === candidates[0]!.filePath)) {
    for (const n of candidates) {
      if (!target || (n.startLine - target.startLine || n.startColumn - target.startColumn) > 0) target = n;
    }
  }
  memo.calls.set(key, target);
  return target;
}

/**
 * Every Bash import and call is answered here, so none falls through to a
 * strategy that would guess. A `source` path links the file node of that exact
 * path. A command word names a function of the same script or one it sources,
 * or nothing the project declares: never a namesake in another file.
 * Undefined for any other ref.
 */
export function matchBashRef(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null | undefined {
  if (ref.language !== 'bash') return undefined;
  if (ref.referenceKind === 'imports') {
    const file = sourceTarget(ref.referenceName, ref.filePath, context);
    const node = file ? context.getNodesInFile(file).find((n) => n.kind === 'file') : undefined;
    return node ? { original: ref, targetNodeId: node.id, confidence: 0.9, resolvedBy: 'import' } : null;
  }
  if (ref.referenceKind !== 'calls') return undefined;
  const target = calledFunction(ref.referenceName, ref.filePath, context, getMemos(context));
  if (!target) return null;
  return { original: ref, targetNodeId: target.id, confidence: 0.9, resolvedBy: 'exact-match' };
}
