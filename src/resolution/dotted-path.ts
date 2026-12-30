/** Paths as .NET writes them, `A.B.C`, the empty one for what is in none. */

export function joinPath(prefix: string, rest: string): string {
  return prefix === '' ? rest : rest === '' ? prefix : `${prefix}.${rest}`;
}

export function parentPath(path: string): string {
  const dot = path.lastIndexOf('.');
  return dot < 0 ? '' : path.slice(0, dot);
}

export function lastSegmentOf(path: string): string {
  return path.slice(path.lastIndexOf('.') + 1);
}

/** `A.B.C` → ['A', 'A.B', 'A.B.C']. */
export function pathPrefixes(path: string): string[] {
  const parts = path === '' ? [] : path.split('.');
  return parts.map((_, i) => parts.slice(0, i + 1).join('.'));
}

/** `A.B.C` → ['A.B.C', 'B.C', 'C']: what a name that reaches `A.B.C` can be written as. */
export function pathEndings(path: string): string[] {
  const endings = [path];
  for (let dot = path.indexOf('.'); dot >= 0; dot = path.indexOf('.', dot + 1)) endings.push(path.slice(dot + 1));
  return endings;
}

/** Whether `path` is `prefix` or in it. */
export function isPathPrefix(prefix: string, path: string): boolean {
  return path === prefix || path.startsWith(`${prefix}.`);
}
