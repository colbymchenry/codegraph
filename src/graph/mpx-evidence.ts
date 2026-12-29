import type CodeGraph from '../index';
import { indexedEvidence, mpxOwner } from '../mpx/query';
import { createHash } from 'crypto';
import { realpathSync } from 'fs';
import { readMpxInput } from '../mpx/input';

type Result = ReturnType<CodeGraph['mpx']>;
function isTrace(result: Result): result is Extract<Result, { edges: unknown }> {
  return 'edges' in result;
}

/** Supplement a precise file + symbol lookup. Never infer a mount from its order. */
export function mpxEvidence(cg: CodeGraph, file: string | undefined, symbol: string,
  direction: 'both' | 'in', depth: number, room: number, line?: number) {
  if (!file?.endsWith('.mpx') || !/^[A-Za-z_$][\w$]*$/.test(symbol) || room < 200) return;
  const paths = new Set([file]);
  const hashes = new Map<string, string>();
  const opts = { [indexedEvidence]: hashes, direction, depth, limit: 40, maxChars: 0 };
  try {
    const first = cg.mpx({ ...opts, file, symbol });
    if (!('candidates' in first)) return;
    const roots = first.candidates;
    if (!roots?.length || roots.length > 8 || roots.some(r =>
      r.name !== symbol || r.path !== roots[0]!.path || r.line !== (line ?? roots[0]!.line) ||
      (r.path !== file && (line !== undefined || mpxOwner(r.key) !== file)) ||
      !['method', 'function', 'lifecycle'].includes(r.kind))) return;
    // A second declaration in the same scope and mount is ambiguous even
    // when the declarations share a physical line.
    if (new Set(roots.map(r => JSON.stringify([r.scope, r.mount]))).size !== roots.length) return;
    const lines = ['**Mpx — indexed relations for `' + file + '#' + symbol + '`**'];
    let partial = false;
    let found = false;
    // Fit the shorter groups first. A high-fanout mount must not hide
    // every other instance of a shared component.
    const groups = roots.map(root => {
      const graph = roots.length === 1 ? first : cg.mpx({ ...opts, symbol: root.traceKey });
      return isTrace(graph) ? { root, graph } : undefined;
    });
    groups.sort((a, b) => (a?.graph.edges.length ?? 0) - (b?.graph.edges.length ?? 0));
    for (const group of groups) {
      if (!group) return;
      const { root, graph: result } = group;
      paths.add(root.path);
      const profile = result.profiles.find(p => p.scope === root.scope)?.profile;
      const title = 'Scope ' + root.scope + ' (' + profile?.mode + '/' + profile?.env + ')' +
        (root.mount ? ' · mount ' + root.mount : '');
      if (/[\r\n`]/.test(title)) return;
      const section = lines.length;
      lines.push(title);
      const nodes = new Map(result.nodes.map(n => [n.key, n]));
      const label = (key: string) => {
        const n = nodes.get(key)!;
        paths.add(n.path);
        const owner = mpxOwner(key);
        if (owner) paths.add(owner);
        // Request identifiers can contain a URL. Show the call site only.
        if (n.kind === 'request') return n.path + '#request@' + n.line;
        if (roots.length > 1 && n.path === file && n.mount === root.mount) return key.slice(key.indexOf('#'));
        return key;
      };
      if (!result.edges.length) lines.push('- No indexed links in this direction.');
      for (const e of result.edges) {
        const row = '- `' + label(e.src) + '` → `' + label(e.dst) + '` (' + e.kind + ', ' + e.path + ':' + e.line + ')';
        if (/[\r\n]/.test(row) || lines.join('\n').length + row.length + 80 > room) {
          partial = true;
          break;
        }
        paths.add(e.path);
        lines.push(row);
        found = true;
      }
      if (lines.length === section + 1) lines.push('- Further relations omitted.');
      if (result.reasons.some(reason => reason !== 'maxChars')) partial = true;
    }
    if (!found) return;
    if (partial) lines.push('Partial Mpx relations (depth or size limit).');
    const text = lines.join('\n');
    if (text.length > room) return;
    // A copied checkout may preserve size and mtime despite different bytes.
    const config = '.codegraph-mpx.json';
    const root = realpathSync(cg.getProjectRoot());
    for (const p of [...paths, config]) {
      const content = readMpxInput(root, p);
      if (content === undefined) {
        if (p !== config || hashes.get(config)) return;
      } else if (createHash('sha256').update(content).digest('hex') !== hashes.get(p)) return;
    }
    if (hashes.get(config)) paths.add(config);
    return { text, paths, hashes };
  } catch (err) {
    // Old projects and an in-progress sync can still serve ordinary symbols.
    if (err instanceof Error && /^(Mpx index unavailable|Mpx publication changed|Stale or mismatched Mpx)/.test(err.message)) return;
    throw err;
  }
}
