import type { ImportMapping, ReExport } from './types';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Slint allows nested block comments and double-quoted strings. Neither can
 * introduce a module directive. Consume tokens in source order, once per
 * file, so even a wide import list or a malformed comment is linear. */
function* tokens(source: string): Generator<string> {
  const token = /\s+|\/\/[^\r\n]*|\/\*|"(?:[^"\\]|\\[\s\S])*"|[A-Za-z_][A-Za-z0-9_-]*|[\s\S]/gy;
  let match: RegExpExecArray | null;
  while ((match = token.exec(source))) {
    const text = match[0];
    if (text === '/*') {
      let i = token.lastIndex;
      let depth = 1;
      while (i < source.length && depth) {
        if (source.startsWith('/*', i)) { depth++; i += 2; }
        else if (source.startsWith('*/', i)) { depth--; i += 2; }
        else i++;
      }
      token.lastIndex = i;
    } else if (!/^\s|^\/\//.test(text)) {
      // An unterminated string has no further trustworthy directive.
      if (text === '"') return;
      yield text;
    }
  }
}

interface Clause {
  kind: 'import' | 'export';
  source: string | null;
  names: { original: string; alias: string }[];
}

function* clauses(content: string): Generator<Clause> {
  const stream = tokens(content);
  let next = stream.next();
  const peek = (): string | undefined => next.value as string | undefined;
  const take = () => {
    const value = next.value as string | undefined;
    next = stream.next();
    return value;
  };
  let depth = 0;
  while (!next.done) {
    const word = take();
    if (word === '{') { depth++; continue; }
    if (word === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth || (word !== 'import' && word !== 'export') || peek() !== '{') continue;
    take();
    const names: Clause['names'] = [];
    let valid = true;
    while (!next.done && peek() !== '}') {
      const original = take();
      if (!original || !IDENTIFIER.test(original)) { valid = false; break; }
      let alias = original;
      if (peek() === 'as') {
        take();
        const renamed = take();
        if (!renamed || !IDENTIFIER.test(renamed)) { valid = false; break; }
        alias = renamed;
      }
      names.push({ original, alias });
      if (peek() === ',') take();
      else if (peek() !== '}') { valid = false; break; }
    }
    if (!valid || peek() !== '}') continue;
    take();
    let source: string | null = null;
    if (peek() === 'from') {
      take();
      const specifier = take();
      if (!specifier?.startsWith('"') || !specifier.endsWith('"')) continue;
      source = specifier.slice(1, -1);
    }
    if (word === 'import' && source === null) continue;
    yield { kind: word, source, names };
  }
}

export function extractSlintImports(content: string): ImportMapping[] {
  const imports: ImportMapping[] = [];
  for (const clause of clauses(content)) {
    if (clause.kind !== 'import' || clause.source === null) continue;
    for (const { original, alias } of clause.names) {
      imports.push({ source: clause.source, exportedName: original, localName: alias, isDefault: false, isNamespace: false });
    }
  }
  return imports;
}

/** Local export clauses have an empty source; their binding is resolved in
 * the same file, including through a preceding import of that binding. */
export function extractSlintReExports(content: string): ReExport[] {
  const exports: ReExport[] = [];
  for (const clause of clauses(content)) {
    if (clause.kind !== 'export') continue;
    for (const { original, alias } of clause.names) {
      exports.push({ kind: 'named', source: clause.source ?? '', originalName: original, exportedName: alias });
    }
  }
  return exports;
}
