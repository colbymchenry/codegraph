import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { CodeGraph } from '../index';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import { getParser, loadGrammarsForLanguages } from '../extraction/grammars';
import type { Candidate } from './query';

const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const reserved = new Set(('arguments eval await break case catch class const continue debugger default delete do else enum ' +
  'export extends false finally for function if implements import in instanceof interface let new null package private ' +
  'protected public return static super switch this throw true try typeof var void while with yield').split(' '));
const sources = /\.(?:[cm]?[jt]sx?|mpx|vue|wxml|axml|swan|ttml|qml|xml|html?|tpl|wxs|sjs|qjs|jds|dds|ks)$/i;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function requireSafe(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error('Invalid Mpx rename: ' + reason);
}

function binding(cg: CodeGraph, traceKey: string, to: string): Candidate {
  requireSafe(typeof traceKey === 'string' && traceKey.startsWith('mpx:'), 'select a current trace key');
  requireSafe(typeof to === 'string' && identifier.test(to) && !reserved.has(to), 'invalid target identifier');
  const result = cg.mpx({ symbol: traceKey, kinds: ['*'], depth: 0 });
  requireSafe('candidates' in result && result.candidates.length === 1 && result.profiles.length === 1,
    'expected one binding and one build profile');
  const selected = result.candidates[0]!;
  const { name, path } = selected;
  requireSafe(selected.traceKey === traceKey && selected.kind === 'function' && selected.key === path + '#' + name &&
    identifier.test(name) && name !== to && /\.[cm]?[jt]s$/.test(path) && !/\.d\.[cm]?ts$/.test(path),
  'only a private JS or TS function can be renamed');
  requireSafe(!path.includes('\\') && !path.includes(':') &&
    path.split('/').every(part => part && !['.', '..', '.git', '.codegraph', 'node_modules'].includes(part)), 'unsafe source path');
  for (const symbol of [name, to]) {
    const lookup = cg.mpx({ symbol, depth: 0, limit: 2 });
    requireSafe('candidates' in lookup && (symbol === name
      ? lookup.candidates.length === 1 && lookup.candidates[0]!.key === selected.key
      : lookup.candidates.length === 0), 'name collides with an indexed binding');
  }
  const stats = cg.mpx();
  requireSafe('stats' in stats && stats.stats.length === 1 && !stats.stats[0]?.issues, 'incomplete framework analysis');
  const record = cg.getFile(path);
  requireSafe(record && !record.generated && !record.errors?.length, 'incomplete or generated source');
  requireSafe(!cg.getFileDependents(path).length, 'shared script');
  for (const { edge } of cg.getMpxRelations()) {
    const src = edge.src.startsWith(path + '#'), dst = edge.dst.startsWith(path + '#');
    requireSafe(src === dst && (!src || edge.kind === 'calls'), 'shared script or framework reference');
  }
  return selected;
}

function read(root: string, file: string, hash: string) {
  const path = join(root, file);
  requireSafe(realpathSync.native(path) === path, 'symlink or noncanonical path');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireSafe(stat.isFile() && stat.nlink === 1 && stat.size <= MAX_SOURCE_FILE_SIZE_BYTES, 'unsupported file');
    const bytes = readFileSync(fd);
    requireSafe(digest(bytes) === hash, 'file changed since indexing');
    const text = bytes.toString('utf8');
    requireSafe(!text.includes('\0') && Buffer.from(text).equals(bytes), 'expected UTF-8 text');
    return { text, stat };
  } finally {
    closeSync(fd);
  }
}

function token(name: string) {
  // Both arguments have passed the ASCII identifier check. Only '$' has
  // special meaning in a regex. Keep the Unicode boundary as a literal.
  const boundary = /[\p{ID_Continue}$\u200C\u200D]/u.source;
  return new RegExp('(?<!' + boundary + ')' + name.replaceAll('$', '[$]') + '(?!' + boundary + ')', 'gu');
}

// The stored manifest alone cannot reveal a newly added page or a script
// omitted by ignore rules. Check the filesystem as well as all stored digests.
function coverage(cg: CodeGraph, root: string, candidate: Candidate, to: string) {
  const inputs = new Map(cg.getMpxInputs().map(item => [item.path, item.digest]));
  const hash = inputs.get(candidate.path);
  requireSafe(hash && hash === cg.getFile(candidate.path)?.contentHash, 'missing or inconsistent source digest');
  const fromName = token(candidate.name), toName = token(to);
  const stem = basename(candidate.path, extname(candidate.path));
  const dirs = [''];
  for (const dir of dirs) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (['.git', '.codegraph', 'node_modules'].includes(entry.name)) continue;
      const file = dir + entry.name;
      requireSafe(!entry.isSymbolicLink(), 'unverified symlink');
      if (entry.isDirectory()) { dirs.push(file + '/'); continue; }
      const expected = inputs.get(file);
      if (!expected && !sources.test(file) && !/^(?:\.codegraph-mpx|[tj]sconfig|package)\.json$/.test(entry.name)) continue;
      requireSafe(expected && entry.isFile(), 'unindexed source or configuration');
      inputs.delete(file);
      if (expected === 'asset' || file === candidate.path) continue;
      const { text } = read(root, file, expected);
      if (!sources.test(file)) continue;
      requireSafe(!fromName.test(text) && !toName.test(text), 'name appears outside the selected file');
      const mentionsModule = [...text.matchAll(/['"`]([^'"`\s]+)['"`]/g)].some(match => {
        const name = basename(match[1]!.split(/[?#]/)[0]!);
        return name === stem || name === basename(candidate.path);
      });
      requireSafe(!mentionsModule && !/<script\b[^>]*\bsrc\s*=/i.test(text), 'possible shared script');
    }
  }
  requireSafe(!inputs.size, 'missing indexed inputs');
  return hash;
}

function rewrite(source: string, selected: Candidate, to: string) {
  const parser = getParser(selected.path.endsWith('ts') ? 'typescript' : 'javascript');
  requireSafe(parser && !token(to).test(source), 'unavailable grammar or existing target name');
  requireSafe(!/\\u(?:\{|[0-9a-fA-F]{4})|\b(?:eval|Function|with)\b|\b(?:import|require)\s*\(/.test(source),
    'dynamic or escaped reference');
  const tree = parser.parse(source);
  requireSafe(tree, 'source unavailable');
  const edits = new Set<number>();
  try {
    requireSafe(!tree.rootNode.hasError, 'source does not parse');
    let declared = false;
    for (const node of tree.rootNode.descendantsOfType('identifier')) {
      if (node.text !== selected.name) continue;
      const p = node.parent;
      if (p?.type === 'function_declaration' && p.parent?.type === 'program' && p.childForFieldName('name')?.equals(node)) {
        const lineStart = source.lastIndexOf('\n', node.startIndex - 1) + 1;
        requireSafe(!declared && node.startPosition.row + 1 === selected.line &&
          Buffer.byteLength(source.slice(lineStart, node.startIndex)) === selected.column, 'declaration changed or ambiguous');
        declared = true;
      } else {
        requireSafe(p?.type === 'call_expression' && p.childForFieldName('function')?.equals(node) &&
          !p.children.some(c => c.type === 'optional_chain'), 'not a direct call');
      }
      edits.add(node.startIndex);
    }
    const raw = [...source.matchAll(token(selected.name))];
    requireSafe(declared && raw.length === edits.size && raw.every(m => edits.has(m.index)),
      'unverified reference, comment or string');
  } finally {
    tree.delete();
  }
  const text = source.replace(token(selected.name), () => to);
  const next = parser.parse(text);
  try { requireSafe(next && !next.rootNode.hasError, 'invalid replacement'); } finally { next?.delete(); }
  return { text, edits: edits.size };
}

function replace(root: string, path: string, original: Stats, hash: string, text: string, validate: () => void) {
  const dest = join(root, path);
  const dir = dirname(dest);
  const tmp = join(dir, '.codegraph-rename-' + randomUUID());
  requireSafe(realpathSync.native(dir) === dir, 'unsafe destination');
  const fd = openSync(tmp, 'wx', 0o600);
  let published = false;
  try {
    try {
      writeFileSync(fd, text);
      fchmodSync(fd, original.mode & 0o777);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    validate();
    const { stat } = read(root, path, hash);
    requireSafe(stat.ino === original.ino && stat.dev === original.dev && stat.ctimeMs === original.ctimeMs &&
      lstatSync(dest).isFile(), 'destination changed');
    renameSync(tmp, dest);
    published = true;
  } finally {
    if (!published) unlinkSync(tmp);
  }
}

/** Local CLI only. Nothing is written until the entire candidate is checked. */
export async function renameMpxLocal(cg: CodeGraph, traceKey: string, to: string) {
  const selected = binding(cg, traceKey, to);
  await loadGrammarsForLanguages([selected.path.endsWith('ts') ? 'typescript' : 'javascript']);
  const root = realpathSync.native(cg.getProjectRoot());
  const hash = coverage(cg, root, selected, to);
  const { text, stat } = read(root, selected.path, hash);
  const updated = rewrite(text, selected, to);
  replace(root, selected.path, stat, hash, updated.text, () => {
    binding(cg, traceKey, to);
    coverage(cg, root, selected, to);
  });
  return { path: selected.path, from: selected.name, to, edits: updated.edits, requiresSync: true };
}
