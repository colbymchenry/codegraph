/**
 * What the tree of a clean merge says about a finding. Comparing two sides by
 * symbol key calls a symbol "removed" when it only moved, and a file "deleted"
 * when git carries the other side's edit to its new path. The merged tree,
 * indexed, shows whether the other side's new code still reaches what it was
 * written against. Pure over snapshots, like `graph-diff.ts`.
 */
import * as path from 'path';
import { contractBreaks, edgeKey, fileKey, importKey, parseEdgeKey, type GraphSnapshot, type SnapNode } from './graph-diff';

export interface MergedTree {
  snapshot: GraphSnapshot;
  /** Files each side renamed since the merge-base, old path to new. */
  renames: { a: ReadonlyMap<string, string>; b: ReadonlyMap<string, string> };
}

/** `key` after its file took the path `renames` gives it. */
export function keyAfterRename(key: string, renames: ReadonlyMap<string, string>): string {
  const [file = '', kind = '', name = ''] = key.split('\0');
  const to = renames.get(file);
  if (to === undefined) return key;
  if (kind === 'file') return fileKey(to);
  // A single-file component is named after its path.
  return `${to}\0${kind}\0${name.startsWith(file) ? to + name.slice(file.length) : name}`;
}

/** Where else a symbol may be found: anything of its kind and qualified name. */
export function symbolsByName(snap: GraphSnapshot): Map<string, SnapNode[]> {
  const out = new Map<string, SnapNode[]>();
  for (const n of snap.nodes.values()) {
    const list = out.get(nameOf(n));
    if (list) list.push(n);
    else out.set(nameOf(n), [n]);
  }
  return out;
}

export function nameOf(n: SnapNode): string {
  return `${n.kind}\0${n.qualifiedName}`;
}

/**
 * A test of edges that `writer` holds: is the dependency still there once the
 * merge is made? `renames` are the files the other side moved.
 *
 * Being linked in the merged tree is not enough. Where an import leads nowhere
 * the resolver falls back on the name, so a caller whose import broke is still
 * linked to the function that moved away. A link that came from an import has
 * to come from one again. One that never did (a Go call inside its package, a
 * method of a typed value) has to land in the same folder, or in a file the
 * caller's file does import from, and on what moved there rather than on a
 * namesake (`isNamesake`).
 */
export function dependencyCheck(
  writer: GraphSnapshot,
  merged: GraphSnapshot,
  renames: ReadonlyMap<string, string>,
): (edge: string) => boolean {
  const byName = symbolsByName(merged);
  const existed = new Set([...writer.nodes.keys()].map((k) => keyAfterRename(k, renames)));
  const importedFiles = new Set<string>();
  for (const e of merged.edges.keys()) {
    const { source, kind, target } = parseEdgeKey(e);
    if (kind === 'imports' && !merged.notByImport.has(e)) importedFiles.add(`${fileOf(source)}\0${fileOf(target)}`);
  }

  const declared = new Set([...merged.nodes.values()].map((n) => `${n.filePath}\0${n.qualifiedName}`));
  /**
   * `found` only shares the name of `wanted`. Either it was there all along, and
   * the writer's code was linked to `wanted` beside it; or it is a member of
   * another class: `wanted`'s is still where it was, and `found`'s file declares
   * one too. (A Go method in another file than its type declares none.)
   */
  const isNamesake = (wanted: SnapNode, found: SnapNode): boolean => {
    if (existed.has(found.key)) return true;
    const end = wanted.qualifiedName.lastIndexOf('::');
    if (end < 0) return false;
    const owner = wanted.qualifiedName.slice(0, end);
    const home = renames.get(wanted.filePath) ?? wanted.filePath;
    return declared.has(`${home}\0${owner}`) && declared.has(`${found.filePath}\0${owner}`);
  };

  return (edge) => {
    const { source, kind, target } = parseEdgeKey(edge);
    const wanted = writer.nodes.get(target);
    if (!wanted) return false;
    const from = keyAfterRename(source, renames);
    const samePlace = keyAfterRename(target, renames);
    const there = merged.nodes.get(samePlace);
    const candidates = there ? [there] : byName.get(nameOf(wanted)) ?? [];
    return candidates.some((found) => {
      const link = edgeKey(from, kind, found.key);
      if (!merged.edges.has(link)) return false;
      const moved = found.key !== samePlace;
      if (merged.notByImport.has(link)) {
        if (!writer.notByImport.has(edge)) return false;
        const near = path.posix.dirname(found.filePath) === path.posix.dirname(wanted.filePath);
        if (moved && !near && !importedFiles.has(`${fileOf(from)}\0${found.filePath}`)) return false;
        if (moved && isNamesake(wanted, found)) return false;
      }
      // Moved and changed on the way: an import still holds, a use may not.
      // Whether it is exported is settled by the link.
      return !moved || kind === 'imports' || contractBreaks(wanted, found).every((f) => f === 'exported');
    });
  };
}

/** Whether every import of a project file `writer` has in `file` that works there still does where the file went. */
export function importsStillReach(
  file: string,
  writer: GraphSnapshot,
  merged: GraphSnapshot,
  renames: ReadonlyMap<string, string>,
): boolean {
  const to = renames.get(file) ?? file;
  for (const [key, reached] of writer.localImports) {
    const [from = '', spec = ''] = key.split('\0');
    // One the merged file doesn't have was rewritten by the side that moved it.
    if (from === file && reached !== null && merged.localImports.get(importKey(to, spec)) === null) return false;
  }
  return true;
}

function fileOf(key: string): string {
  return key.split('\0')[0] ?? '';
}
