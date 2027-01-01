/**
 * An Objective-C++ file (`.mm`), read by two grammars.
 *
 * languages/objcpp.ts says which of the file's top-level declarations are
 * C++. Those are extracted with the C++ grammar and everything else with the
 * Objective-C grammar, each from the file with the other's parts blanked, and
 * the two results are one file's: the Objective-C pass's file node holds what
 * both found. A C++ item's symbols and references are C++'s (`language:
 * 'cpp'`), so `c->increment()` is resolved as C++ resolves it; the file is
 * still an Objective-C file.
 *
 * What a message send inside a C++ item calls is read by the Objective-C
 * grammar from the sends alone, and given to the C++ symbol each is written
 * in. Nothing else of that third pass is kept.
 *
 * The C++ pass is checked against the text before it is trusted. A function
 * the scan saw end at one `}` must be a function that ends there, and no
 * symbol may run past the item it starts in: an item that fails is one the
 * C++ grammar misread, usually for Objective-C syntax the rewrite didn't
 * cover, and it is handed back to the Objective-C grammar, which read it
 * before. If the second reading fails too the file is read as it always was.
 */

import type { ExtractionResult, Language, Node, UnresolvedReference } from '../types';
import { NestedIntervals } from './languages/cpp-brace-scopes';
import { splitObjcpp, withoutObjcppItems, type ObjcppParts } from './languages/objcpp';

type Run = (source: string, language: Language) => ExtractionResult;

/** Offsets of the file's line starts, for the offset of a 1-based line and a column. */
function lineStartsOf(source: string): number[] {
  const starts = [0];
  for (let k = source.indexOf('\n'); k >= 0; k = source.indexOf('\n', k + 1)) starts.push(k + 1);
  return starts;
}

/** The index of the last range starting at or before `offset`, or -1. */
function lastStartingBefore(starts: ArrayLike<number>, offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid]! <= offset) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/**
 * What the C++ pass made of each C++ item: `misread`, the items the grammar
 * misread, by their start (one whose symbols run past its end, and a function
 * body's item with no function that ends at its `}`), and `found`, how many
 * symbols each item gave. Null when the pass can't be used at all.
 */
function checkCppPass(
  cpp: ExtractionResult,
  parts: ObjcppParts,
  offsetOf: (line: number, column: number) => number
): { misread: Set<number>; found: Uint32Array } | null {
  if (cpp.errors.some((error) => error.severity === 'error')) return null;
  const items = parts.items;
  const itemStarts = items.map((item) => item.start);
  const hasFunction = new Uint8Array(items.length);
  const found = new Uint32Array(items.length);
  const misread = new Set<number>();
  for (const node of cpp.nodes) {
    if (node.kind === 'file') continue;
    const start = offsetOf(node.startLine, node.startColumn);
    const end = offsetOf(node.endLine, node.endColumn);
    const k = lastStartingBefore(itemStarts, start);
    if (k < 0 || start >= items[k]!.end) return null;
    const item = items[k]!;
    found[k]!++;
    if (end > item.end) misread.add(item.start);
    if (item.bodyEnd >= 0 && hasFunction[k] === 0 && (node.kind === 'function' || node.kind === 'method')) {
      hasFunction[k] = 1;
      if (end !== item.bodyEnd) misread.add(item.start);
    }
  }
  for (let k = 0; k < items.length; k++) {
    if (items[k]!.bodyEnd >= 0 && hasFunction[k] === 0) misread.add(items[k]!.start);
  }
  return { misread, found };
}

/**
 * Extract an Objective-C++ file. `run` extracts a source with one grammar, as
 * any file of that language is extracted. Null when the file has no C++ in it
 * or can't be split: the caller reads it as Objective-C.
 */
export function extractObjcpp(filePath: string, source: string, run: Run): ExtractionResult | null {
  const startTime = Date.now();
  let parts = splitObjcpp(source);
  if (!parts) return null;
  const lineStarts = lineStartsOf(source);
  const offsetOf = (line: number, column: number): number => (lineStarts[line - 1] ?? source.length) + column;

  let cpp = run(parts.cpp, 'cpp');
  let checked = checkCppPass(cpp, parts, offsetOf);
  if (checked === null) return null;
  if (checked.misread.size > 0) {
    parts = splitObjcpp(source, checked.misread);
    if (!parts) return null;
    cpp = run(parts.cpp, 'cpp');
    checked = checkCppPass(cpp, parts, offsetOf);
    if (checked === null || checked.misread.size > 0) return null;
  }

  const cppNodes: Node[] = [];
  // The C++ functions and methods by their extent, to find the one a message send is written in.
  const owners = new NestedIntervals<string>();
  for (const node of cpp.nodes) {
    if (node.kind === 'file') continue;
    cppNodes.push(node);
    if (node.kind === 'function' || node.kind === 'method') {
      owners.add(offsetOf(node.startLine, node.startColumn) - 1, offsetOf(node.endLine, node.endColumn), node.id);
    }
  }
  // Without C++ symbols the Objective-C fallback still needs its namespace
  // braces and other bare declarations. Blank only the reference prototypes
  // it would mistake for calls. Otherwise keep bare items with the C++ symbols.
  const kept = parts.items.filter((item, k) =>
    item.referencePrototype || (item.bare && cppNodes.length > 0) || checked!.found[k]! > 0);
  if (kept.length === 0) return null;
  const keptStarts = kept.map((item) => item.start);
  const inKept = (offset: number): boolean => {
    const k = lastStartingBefore(keptStarts, offset);
    return k >= 0 && offset < kept[k]!.end;
  };

  const objc = run(withoutObjcppItems(source, kept), 'objc');
  const fileId = `file:${filePath}`;

  const references: UnresolvedReference[] = objc.unresolvedReferences;
  for (const ref of cpp.unresolvedReferences) {
    if (!inKept(offsetOf(ref.line, ref.column))) continue;
    ref.language = 'cpp';
    ref.filePath = filePath;
    references.push(ref);
  }
  if (parts.sends !== null) {
    // Only what is written inside a rewritten expression: the C++ pass saw `(0 …)` there.
    const spanStarts = parts.spans.map((span) => span[0]);
    for (const ref of run(parts.sends, 'objc').unresolvedReferences) {
      const offset = offsetOf(ref.line, ref.column);
      const k = lastStartingBefore(spanStarts, offset);
      if (k < 0 || offset >= parts.spans[k]![1] || !inKept(offset)) continue;
      const holders = owners.at(offset);
      ref.fromNodeId = holders.length > 0 ? holders[holders.length - 1]! : fileId;
      ref.language = 'objc';
      ref.filePath = filePath;
      references.push(ref);
    }
  }

  for (const node of cppNodes) objc.nodes.push(node);
  for (const edge of cpp.edges) objc.edges.push(edge);
  // A kept prototype can leave both passes without symbols. Report either pass's warning once.
  let errors = objc.errors;
  if (cppNodes.length > 0) {
    errors = errors.filter((error) => error.code !== 'parse_error' || error.severity === 'error');
  } else if (errors.length === 0 && cpp.errors.length > 0 && objc.nodes.every((node) => node.kind === 'file')) {
    errors = cpp.errors;
  }
  return {
    nodes: objc.nodes,
    edges: objc.edges,
    unresolvedReferences: references,
    errors,
    durationMs: Date.now() - startTime,
  };
}
