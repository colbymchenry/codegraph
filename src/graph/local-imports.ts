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
 * Whether `spec`, written in `fromFile`, names something in the tree. It may
 * leave out the extension, name a folder, carry a bundler's `?raw`, or say
 * `.js` for the `.ts` it is compiled from. `entries` lists a folder of the
 * tree, or gives nothing when there is none.
 */
export function reachesFile(fromFile: string, spec: string, entries: (dir: string) => readonly string[]): boolean {
  const target = path.posix.join(path.posix.dirname(fromFile), spec.replace(/\?.*$/, ''));
  // `..` from the top, or a folder spelled with its slash.
  if (target === '.' || target.endsWith('/')) return entries(target).length > 0;
  const name = path.posix.basename(target);
  const source = name.replace(/\.([cm]?)jsx?$/, '.$1ts');
  return entries(path.posix.dirname(target)).some(
    (e) => e === name || e.startsWith(`${name}.`) || (source !== name && (e === source || e === `${source}x`)),
  );
}
