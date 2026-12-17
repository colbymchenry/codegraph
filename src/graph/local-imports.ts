/**
 * Which relative imports of a file reach a file of its tree. The index links an
 * import to code, so one of a JSON, CSS or image file leaves nothing in the
 * graph, and moving the importing file breaks it unseen.
 */
import * as path from 'path';

/** `import … from './x'`, `import './x'`, `import('./x')`, `require('./x')`, `new URL('./x', …)`. */
const RELATIVE_IMPORT =
  /\b(?:from|import|require|require_relative|require\.resolve|URL|mock)\s*\(?\s*(['"`])(\.{1,2}\/[^'"`\n]+)\1/g;

/** The relative paths `text` imports, as written. */
export function relativeImports(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(RELATIVE_IMPORT)) out.add(m[2]!);
  return out;
}

/**
 * The path in the tree that `spec`, written in `fromFile`, names, or null. It
 * may leave out the extension, name a folder, carry a bundler's `?raw`, or say
 * `.js` for the `.ts` it is compiled from. `files` is every file of the tree.
 */
export function reachedPath(fromFile: string, spec: string, files: ReadonlySet<string>): string | null {
  const folders = foldersOf(files);
  const target = path.posix.join(path.posix.dirname(fromFile), spec.replace(/\?.*$/, '')).replace(/(.)\/$/, '$1');
  if (folders.has(target)) return target;
  const folder = path.posix.dirname(target);
  const name = path.posix.basename(target);
  const source = name.replace(/\.([cm]?)jsx?$/, '.$1ts');
  const entries = folders.get(folder) ?? new Set<string>();
  const found = entries.has(name)
    ? name
    : [...entries].find((e) => e.startsWith(`${name}.`) || (source !== name && (e === source || e === `${source}x`)));
  return found === undefined ? null : path.posix.join(folder, found);
}

const foldersByTree = new WeakMap<ReadonlySet<string>, Map<string, Set<string>>>();

/** What each folder of the tree holds, the top one being `.`. */
function foldersOf(files: ReadonlySet<string>): Map<string, Set<string>> {
  let folders = foldersByTree.get(files);
  if (folders) return folders;
  folders = new Map();
  for (const file of files) {
    for (let at = file; at !== '.'; at = path.posix.dirname(at)) {
      const folder = path.posix.dirname(at);
      const held = folders.get(folder);
      if (held?.has(path.posix.basename(at))) break;
      if (held) held.add(path.posix.basename(at));
      else folders.set(folder, new Set([path.posix.basename(at)]));
    }
  }
  foldersByTree.set(files, folders);
  return folders;
}
