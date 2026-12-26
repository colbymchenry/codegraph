/**
 * Which imports of a file, relative or through a path alias, reach a file of its tree. The index links an
 * import to code, so one of a JSON, CSS or image file leaves nothing in the
 * graph, and moving the importing file breaks it unseen.
 */
import * as fs from 'fs';
import * as path from 'path';
import { isSourceFile } from '../extraction/grammars';
import {
  aliasAndBaseUrlCandidates,
  applyAliases,
  loadProjectAliases,
  type AliasMap,
  type AliasPattern,
} from '../resolution/path-aliases';
import { escapesRoot } from '../utils';
import { aliasPatterns, configuredFolder, manifestAliases, toolAliases } from './config-aliases';

/** The aliases one folder's configs set for the files under it. */
export interface FolderAliases {
  /** tsconfig or jsconfig. */
  typescript?: AliasMap;
  /** A bundler, a test runner, or the manifest's `imports`. */
  tools?: AliasMap;
  /** At the top only: each package of the project, by name. */
  packages?: AliasMap;
}

/** What an import is looked up in. A `GraphSnapshot` is one. */
export interface FileTree {
  /** Every file, code or not. */
  files: ReadonlySet<string>;
  /** The path aliases each folder sets, the top one being `.`. */
  aliases: ReadonlyMap<string, FolderAliases>;
}

/** Stands in for the folder a tree was exported to, so that two trees' aliases compare. */
const ROOT = path.resolve('/');

/** Aliases a project may use with no config that can be read to say so. */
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

/** `<img src="./x.png">` in a template, which a bundler resolves as an import. */
const TEMPLATE_SOURCE = /\s(?:src|poster)\s*=\s*(["'])([^'"`\n{}]+)\1/g;
/** `@import './x.css'`, `@use "./x"`, `url(./x.png)`. */
const STYLE_IMPORT = /(?:@(?:import|use|forward)\s+(?!url\()(?:\([^)]*\)\s*)?|\burl\(\s*)(["']?)([^'"`\s()]+)\1/g;

/** webpack's `resolve.modules`: a folder a bare import is looked up in after every alias. */
function isModuleFolder(p: AliasPattern): boolean {
  return p.prefix === '' && p.hasWildcard;
}

/** Code, a template and styles in one file. */
const SINGLE_FILE_COMPONENT = /\.(?:vue|svelte|astro)$/;

export function isStylesheet(file: string): boolean {
  return /\.(?:css|scss|sass|less|styl|pcss)$/.test(file);
}

/** What `file`, holding `text`, imports, as written: paths, aliases and packages alike. */
export function importsIn(text: string, file: string): Set<string> {
  const out = new Set<string>();
  const inStyles = (): string[] =>
    // Not an address, or a path from the site's root.
    [...text.matchAll(STYLE_IMPORT)].map((m) => m[2]!).filter((s) => !/^(?:[a-z][\w+.-]*:|[/#])/i.test(s));
  if (isStylesheet(file)) return new Set(inStyles());
  for (const m of text.matchAll(IMPORT)) out.add(m[2]!);
  if (SINGLE_FILE_COMPONENT.test(file)) {
    for (const m of text.matchAll(TEMPLATE_SOURCE)) out.add(m[2]!);
    for (const spec of inStyles()) if (spec.startsWith('.')) out.add(spec);
  }
  return out;
}

/** The aliases of a tree exported to `dir`, for `FileTree`. */
export function aliasesOfTree(dir: string, files: ReadonlySet<string>): Map<string, FolderAliases> {
  const out = new Map<string, FolderAliases>();
  const at = (folder: string): FolderAliases => {
    let own = out.get(folder);
    if (!own) out.set(folder, (own = {}));
    return own;
  };
  const addTools = (folder: string, patterns: readonly AliasPattern[]): void => {
    if (patterns.length > 0) (at(folder).tools ??= { baseUrl: ROOT, patterns: [] }).patterns.push(...patterns);
  };
  const typescript = new Set(['.']);
  const packages: AliasPattern[] = [];
  for (const file of [...files].sort()) {
    const folder = path.posix.dirname(file);
    const name = path.posix.basename(file);
    if (name === 'tsconfig.json' || name === 'jsconfig.json') typescript.add(folder);
    const configured = configuredFolder(file);
    if (configured !== null) addTools(configured, toolAliases(file, readText(path.join(dir, file))));
    if (name !== 'package.json') continue;
    try {
      const manifest = JSON.parse(readText(path.join(dir, file))) as { name?: unknown; jest?: unknown } | null;
      addTools(folder, manifestAliases(folder, manifest));
      if (manifest?.jest) addTools(folder, toolAliases(path.posix.join(folder, 'jest.config.json'), JSON.stringify(manifest.jest)));
      // A workspace member is imported by its name.
      if (typeof manifest?.name === 'string' && manifest.name) packages.push(...aliasPatterns(manifest.name, [folder]));
    } catch {
      // Not a manifest anyone can read.
    }
  }
  for (const folder of typescript) {
    const aliases = loadProjectAliases(path.join(dir, folder));
    const base = aliases && path.relative(dir, aliases.baseUrl);
    if (aliases && base !== null && !escapesRoot(base)) {
      at(folder).typescript = { ...aliases, baseUrl: path.resolve(ROOT, base) };
    }
  }
  if (packages.length > 0) at('.').packages = { baseUrl: ROOT, patterns: packages };
  for (const own of out.values()) {
    own.tools?.patterns.sort(mostSpecificFirst);
    own.packages?.patterns.sort(mostSpecificFirst);
  }
  return out;
}

function mostSpecificFirst(a: AliasPattern, b: AliasPattern): number {
  return b.prefix.length - a.prefix.length || Number(a.hasWildcard) - Number(b.hasWildcard);
}

function readText(file: string): string {
  try {
    return fs.statSync(file).size > 1_000_000 ? '' : fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * The path in the tree that `spec`, written in `fromFile`, names, or null: for a
 * package, or for a file that isn't there. An alias is read from the nearest
 * folder that sets it. Where both the compiler and a bundler have one, each has
 * to reach a file, or one of the two fails on it.
 */
export function reachedPath(fromFile: string, spec: string, tree: FileTree): string | null {
  let bare = spec.replace(/(?<=.)[?#].*$/, '');
  const folder = path.posix.dirname(fromFile);
  if (/^\.{1,2}(?:\/|$)/.test(bare)) return pathAt(path.posix.join(folder, bare), tree.files, fromFile);
  if (isStylesheet(fromFile)) {
    // A path beside the stylesheet needs no `./`, and `~` only marks an import.
    const beside = pathAt(path.posix.join(folder, bare), tree.files, fromFile);
    if (beside !== null) return beside;
    bare = bare.replace(/^~(?!\/)/, '');
  }

  const first = (candidates: readonly string[]): string | null => {
    for (const c of candidates) {
      const found = pathAt(c || '.', tree.files, fromFile);
      if (found !== null) return found;
    }
    return null;
  };
  const nearest: FolderAliases[] = [];
  for (let at = folder; ; at = path.posix.dirname(at)) {
    const own = tree.aliases.get(at);
    if (own) nearest.push(own);
    if (at === '.' || at === '/') break;
  }
  /** What it reaches through configs of one kind; undefined when none has an alias for it. */
  const through = (kind: keyof FolderAliases): string | null | undefined => {
    for (const own of nearest) {
      const aliases = own[kind];
      if (!aliases) continue;
      const places = (p: AliasPattern): string[] => applyAliases(bare, { ...aliases, patterns: [p] }, ROOT);
      const closest = aliases.patterns.find((p) => !isModuleFolder(p) && places(p).length > 0);
      if (!closest) continue;
      // Two configs of one project may set the same alias.
      const same = aliases.patterns.filter((p) => p.prefix === closest.prefix && p.hasWildcard === closest.hasWildcard);
      return first(same.flatMap(places));
    }
    return undefined;
  };
  const compiler = through('typescript');
  const bundler = through('tools');
  if (compiler === null || bundler === null) return null;
  const set = compiler ?? bundler ?? through('packages');
  if (set) return set;
  const base = nearest.find((own) => own.typescript?.declaresBaseUrl)?.typescript;
  const fromBase = base ? first(aliasAndBaseUrlCandidates(bare, { ...base, patterns: [] }, ROOT)) : null;
  if (fromBase !== null) return fromBase;
  for (const own of nearest) {
    const folders = own.tools?.patterns.filter(isModuleFolder) ?? [];
    const found = first(applyAliases(bare, { baseUrl: ROOT, patterns: folders }, ROOT));
    if (found !== null) return found;
  }
  return first(USUAL_ALIASES.filter(([p]) => bare.startsWith(p)).map(([p, to]) => to + bare.slice(p.length)));
}

/**
 * What an import of the path `at` gets: that file or folder, the file whose
 * extension it leaves out, or the `.ts` its `.js` is compiled from.
 */
function pathAt(at: string, files: ReadonlySet<string>, fromFile: string): string | null {
  const folders = foldersOf(files);
  const target = at.replace(/(.)\/$/, '$1');
  const inside = folders.get(target);
  // A folder is imported through its index or its manifest; `../` and `./dir/` name the folder itself.
  const asFolder = at === '.' || at.endsWith('/');
  if (inside && (asFolder || [...inside].some((e) => e === 'package.json' || (/^_?index\.[^.]+$/.test(e) && isImportable(e, fromFile))))) return target;
  const folder = path.posix.dirname(target);
  const name = path.posix.basename(target);
  const source = name.replace(/\.([cm]?)jsx?$/, '.$1ts');
  const entries = folders.get(folder) ?? new Set<string>();
  const partial = `_${name}.scss`;
  const found =
    entries.has(name) && !inside
      ? name
      : entries.has(partial) && isImportable(partial, fromFile)
        ? partial
        : [...entries].find(
            (e) =>
              (e.startsWith(`${name}.`) && LEFT_OUT.test(e.slice(name.length)) && isImportable(e, fromFile)) ||
              (source !== name && (e === source || e === `${source}x`)),
          );
  return found === undefined ? null : path.posix.join(folder, found);
}

/** What an import may leave out of a file's name: one extension, maybe after a platform (`.ios.js`) or `.d`. */
const LEFT_OUT = /^(?:\.(?:ios|android|native|web|d))?\.[^.]+$/;

/**
 * Whether `fromFile` may import `file` without its extension. A `polyfill.css` or
 * `polyfill.md` beside `polyfill.js` is not what `./polyfill` loads, but a
 * stylesheet's `@import './theme'` loads only a stylesheet. A component holds both
 * code and styles, and its import doesn't say which of them wrote it.
 */
function isImportable(file: string, fromFile: string): boolean {
  if (isStylesheet(fromFile)) return isStylesheet(file);
  if (isStylesheet(file)) return SINGLE_FILE_COMPONENT.test(fromFile);
  return isSourceFile(file) || /\.(?:json|node)$/.test(file);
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
