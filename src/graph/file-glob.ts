import * as path from 'path';

// Match the project-relative paths stored in the index for files and affected (#1273).
// A bare name matches at any depth. A path starts at any folder boundary
// unless / or ./ anchors it at the root. A trailing / selects the whole subtree.
export async function fileGlobMatcher(glob: string): Promise<(filePath: string) => boolean> {
  const { default: picomatch } = await import('picomatch');
  // Indexed paths always use /, even on Windows.
  const options = { dot: true, windows: false };
  if (glob.endsWith('/')) glob += '**';
  if (!glob.includes('/')) {
    const matchName = picomatch(glob, options);
    return (filePath) => matchName(path.posix.basename(filePath));
  }
  const anchored = /^\.?\//.test(glob);
  glob = glob.replace(/^\.?\/+/, '');
  if (!anchored && !glob.startsWith('**/')) glob = `**/${glob}`;
  return picomatch(glob, options);
}
