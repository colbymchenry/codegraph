/** Keep indexed Objective-C prototypes from hiding their existing implementations. */
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

const C_FAMILY = new Set(['c', 'cpp', 'objc']);
interface Memo {
  targets: Map<string, string>;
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

export function preferObjcFunctionImplementation(
  resolved: ResolvedRef | null,
  ref: UnresolvedRef,
  context: ResolutionContext,
): ResolvedRef | null {
  if (!resolved || (ref.referenceKind !== 'calls' && ref.referenceKind !== 'references' &&
      ref.referenceKind !== 'function_ref') || !C_FAMILY.has(ref.language)) return resolved;
  const prototype = context.getNodeById?.(resolved.targetNodeId);
  if (!prototype || !isPrototype(prototype)) return resolved;
  let memo = MEMO.get(context);
  if (!memo) MEMO.set(context, memo = { targets: new Map(), definitions: new Map(), lines: new Map() });
  const previous = memo.targets.get(prototype.id);
  if (previous !== undefined) return { ...resolved, targetNodeId: previous };

  // Several headers may repeat one declaration. Filter out those prototypes
  // once per qualified name, rather than once for each of those headers.
  let definitions = memo.definitions.get(prototype.qualifiedName);
  if (!definitions) {
    definitions = context.getNodesByName(prototype.name).filter(candidate =>
      candidate.kind === 'function' && candidate.qualifiedName === prototype.qualifiedName &&
      C_FAMILY.has(candidate.language) && !isPrototype(candidate));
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
  return { ...resolved, targetNodeId: target };
}
