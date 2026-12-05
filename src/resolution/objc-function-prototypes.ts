/** Keep indexed Objective-C prototypes from hiding their existing implementations. */
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';
import { stripCommentsForRegex } from './strip-comments';

const NATIVE_FUNCTIONS = new Set(['c', 'cpp', 'objc', 'swift']);
interface Memo {
  targets: Map<string, string>;
  pools: WeakMap<Node[], Node[]>;
  definitions: Map<string, Node[]>;
  lines: Map<string, string[]>;
}
const MEMO = new WeakMap<ResolutionContext, Memo>();
export function clearObjcPrototypeMemos(context: ResolutionContext): void {
  MEMO.delete(context);
}

function isPrototype(node: Node): boolean {
  return node.kind === 'function' && node.language === 'objc' && !!node.signature?.endsWith(';');
}

function memoFor(context: ResolutionContext): Memo {
  let memo = MEMO.get(context);
  if (!memo) MEMO.set(context, memo = {
    targets: new Map(), definitions: new Map(), lines: new Map(), pools: new WeakMap(),
  });
  return memo;
}

/** Swift's cross-file lookup must not see a declaration as a competing definition.
 * C/C++/Objective-C retain their import/scope selection, then redirect at the
 * common resolver seam; pruning before that can change visibility decisions.
 */
export function withoutImplementedObjcPrototypes(
  nodes: Node[], ref: UnresolvedRef, context: ResolutionContext,
): Node[] {
  if (ref.language !== 'swift') return nodes;
  const memo = memoFor(context);
  let pool = memo.pools.get(nodes);
  if (!pool) {
    pool = nodes.some(isPrototype)
      ? nodes.filter(node => !isPrototype(node) || implementationOf(node, context, memo) === node.id)
      : nodes;
    memo.pools.set(nodes, pool);
  }
  return pool;
}

export function preferObjcFunctionImplementation(
  resolved: ResolvedRef | null,
  ref: UnresolvedRef,
  context: ResolutionContext,
): ResolvedRef | null {
  if (!resolved || (ref.referenceKind !== 'calls' && ref.referenceKind !== 'references' &&
      ref.referenceKind !== 'function_ref') || !NATIVE_FUNCTIONS.has(ref.language)) return resolved;
  const prototype = context.getNodeById?.(resolved.targetNodeId);
  if (!prototype || !isPrototype(prototype)) return resolved;
  return { ...resolved, targetNodeId: implementationOf(prototype, context, memoFor(context)) };
}

function implementationOf(prototype: Node, context: ResolutionContext, memo: Memo): string {
  const previous = memo.targets.get(prototype.id);
  if (previous !== undefined) return previous;

  // Several headers may repeat one declaration. Filter out those prototypes
  // once per qualified name, rather than once for each of those headers.
  let definitions = memo.definitions.get(prototype.qualifiedName);
  if (!definitions) {
    definitions = context.getNodesByName(prototype.name).filter(candidate =>
      candidate.kind === 'function' && candidate.qualifiedName === prototype.qualifiedName &&
      NATIVE_FUNCTIONS.has(candidate.language) && !isPrototype(candidate));
    memo.definitions.set(prototype.qualifiedName, definitions);
  }
  const implementations = definitions.filter(candidate => {
    if (candidate.filePath === prototype.filePath) return true;
    if (prototype.isStatic) return false;
    // Objective-C keeps the AST storage specifier, including attributes and
    // multiline declarations. C/C++ still need the existing source check.
    if (candidate.language === 'objc') return !candidate.isStatic;
    let lines = memo.lines.get(candidate.filePath);
    if (!lines) {
      lines = context.getFileLines?.(candidate.filePath) ?? context.readFile(candidate.filePath)?.split(/\r?\n/) ?? [];
      memo.lines.set(candidate.filePath, lines);
    }
    if (candidate.language === 'swift') {
      // Only an explicit C export implements a C-linkage declaration; an
      // unrelated Swift function of that name must remain a separate API.
      const head = lines.slice(candidate.startLine - 1, Math.min(candidate.endLine, candidate.startLine + 7))
        .map(line => line.slice(0, 512)).join('\n');
      const exported = /@_cdecl\s*\(\s*"([A-Za-z_]\w*)"\s*\)/
        .exec(stripCommentsForRegex(head, 'swift'))?.[1];
      return exported === prototype.name;
    }
    // The AST range starts at the definition's storage/type specifier.
    // An unrelated preceding static variable must not hide this function.
    // Bound the fallback: a minified C/C++ file may put every definition on
    // one line. Inspect this definition's prefix, never that whole line or
    // another function's body/storage class.
    const column = candidate.startColumn ?? 0;
    const head = (lines[candidate.startLine - 1] ?? '').slice(column, column + 512).split('{', 1)[0]!;
    return !/(^|[\s;}])static\s/.test(head);
  });
  // C-linkage declarations name external symbols even when their definitions
  // do not include the header (or the declaration is in another .m file).
  // Keep existing definitions reachable; never guess between several of them.
  const own = implementations.filter(candidate => candidate.filePath === prototype.filePath);
  const choices = own.length ? own : implementations;
  const target = choices.length === 1 ? choices[0]!.id : prototype.id;
  memo.targets.set(prototype.id, target);
  return target;
}
