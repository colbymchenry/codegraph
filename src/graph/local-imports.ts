/**
 * Which imports of a file, relative or through a path alias, reach a file of its tree. The index links an
 * import to code, so one of a JSON, CSS or image file leaves nothing in the
 * graph, and moving the importing file breaks it unseen.
 */
import * as path from 'path';
import { isSourceFile } from '../extraction/grammars';
import { aliasAndBaseUrlCandidates, loadProjectAliases, type AliasMap } from '../resolution/path-aliases';
import { escapesRoot } from '../utils';

/** What an import is looked up in. A `GraphSnapshot` is one. */
export interface FileTree {
  /** Every file, code or not. */
  files: ReadonlySet<string>;
  /** The path aliases each folder's tsconfig or jsconfig sets, the top one being `.`. */
  aliases: ReadonlyMap<string, AliasMap>;
}

/** Stands in for the folder a tree was exported to, so that two trees' aliases compare. */
const ROOT = path.resolve('/');

/** Aliases a project may use without a tsconfig to say so, as the import resolver reads them. */
const USUAL_ALIASES: ReadonlyArray<[string, string]> = [
  ['@/', 'src/'],
  ['~/', 'src/'],
  ['@src/', 'src/'],
  ['@app/', 'app/'],
  ['$lib/', 'src/lib/'],
];

/** `import … from './x'`, `import './x'`, `import('./x')`, `require('./x')`, `new URL('./x', …)`. */
const IMPORT =
  /\b(?:from|import|require|require_relative|require\.resolve|URL|mock)\s*\(?\s*(['"`])([^'"`\n]+)\1/g;

/** What `text` imports, as written: paths, aliases and packages alike. */
export function importsIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(IMPORT)) out.add(m[2]!);
  return out;
}

/** The aliases of a tree exported to `dir`, for `FileTree`. */
export function aliasesOfTree(dir: string, files: ReadonlySet<string>): Map<string, AliasMap> {
  const out = new Map<string, AliasMap>();
  const folders = new Set(['.']);
  for (const f of files) if (/(?:^|\/)(?:ts|js)config\.json$/.test(f)) folders.add(path.posix.dirname(f));
  for (const folder of folders) {
    const aliases = loadProjectAliases(path.join(dir, folder));
    const base = aliases && path.relative(dir, aliases.baseUrl);
    if (aliases && base !== null && !escapesRoot(base)) out.set(folder, { ...aliases, baseUrl: path.resolve(ROOT, base) });
  }
  return out;
}

/**
 * The path in the tree that `spec`, written in `fromFile`, names, or null: for a
 * package, or for a file that isn't there. An alias is read from the config
 * nearest the file, then from the top one, as the import resolver does.
 */
export function reachedPath(fromFile: string, spec: string, tree: FileTree): string | null {
  const bare = spec.replace(/\?.*$/, '');
  if (/^\.{1,2}(?:\/|$)/.test(bare)) return pathAt(path.posix.join(path.posix.dirname(fromFile), bare), tree.files);

  const configs: AliasMap[] = [];
  for (let folder = path.posix.dirname(fromFile); folder !== '.'; folder = path.posix.dirname(folder)) {
    const aliases = tree.aliases.get(folder);
    if (!aliases) continue;
    configs.push(aliases);
    break;
  }
  const top = tree.aliases.get('.');
  if (top) configs.push(top);
  const candidates = configs.flatMap((aliases) => aliasAndBaseUrlCandidates(bare, aliases, ROOT));
  for (const [prefix, folder] of USUAL_ALIASES) if (bare.startsWith(prefix)) candidates.push(folder + bare.slice(prefix.length));
  for (const c of candidates) {
    const found = pathAt(c, tree.files);
    if (found !== null) return found;
  }
  return null;
}

/**
 * What an import of the path `at` gets: that file or folder, the file whose
 * extension it leaves out, or the `.ts` its `.js` is compiled from.
 */
function pathAt(at: string, files: ReadonlySet<string>): string | null {
  const folders = foldersOf(files);
  const target = at.replace(/(.)\/$/, '$1');
  const inside = folders.get(target);
  // A folder is imported through its index or its manifest; `../` and `./dir/` name the folder itself.
  const asFolder = at === '.' || at.endsWith('/');
  if (inside && (asFolder || [...inside].some((e) => e === 'package.json' || (/^index\.[^.]+$/.test(e) && isImportable(e))))) return target;
  const folder = path.posix.dirname(target);
  const name = path.posix.basename(target);
  const source = name.replace(/\.([cm]?)jsx?$/, '.$1ts');
  const entries = folders.get(folder) ?? new Set<string>();
  const found =
    entries.has(name) && !inside
      ? name
      : [...entries].find(
          (e) =>
            (e.startsWith(`${name}.`) && LEFT_OUT.test(e.slice(name.length)) && isImportable(e)) ||
            (source !== name && (e === source || e === `${source}x`)),
        );
  return found === undefined ? null : path.posix.join(folder, found);
}

/** What an import may leave out of a file's name: one extension, maybe after a platform (`.ios.js`) or `.d`. */
const LEFT_OUT = /^(?:\.(?:ios|android|native|web|d))?\.[^.]+$/;

/** A `polyfill.css` or `polyfill.md` beside `polyfill.js` is not what `./polyfill` loads. */
const isImportable = (file: string): boolean => isSourceFile(file) || /\.(?:json|node)$/.test(file);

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
