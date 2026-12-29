import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CodeGraph } from '../index';
import { MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import { assetExtension } from './input';
import type { MpxQuery } from './query';
import type { Relation } from './types';
import { comparisonBuild, revision as parserRevision } from './query';

type Point = { scope: number; edge: Relation };
interface Snapshot {
  id: string;
  result: ReturnType<CodeGraph['mpx']>;
  files: Map<string, string>;
  points: Point[];
  definesDigest?: string;
}

function git(cwd: string, args: string[], input?: string): Buffer {
  return execFileSync('git', ['--no-pager', '--no-replace-objects', ...args], {
    cwd, input, windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  });
}

function resolve(root: string, ref: string) {
  if (typeof ref !== 'string' || !ref.trim()) throw new Error('Invalid Mpx revision. Use a local Git commit, branch or tag.');
  try {
    const sha = git(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).toString().trim();
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) return sha;
  } catch (error) {
    // An unknown ref is recoverable. Do not echo Git's command or stderr.
    if ((error as { status?: number }).status !== 128) throw error;
  }
  throw new Error('Unknown Mpx revision. Use a local Git commit, branch or tag.');
}

// Read raw objects without checkout, attributes, custom filters, submodules,
// executable permissions or symlinks. Every output path is exclusive.
function materialize(root: string, id: string, dir: string) {
  const records = new TextDecoder('utf8', { fatal: true }).decode(git(root, ['ls-tree', '-rzl', id, '--', '.']));
  const batch: { oid: string; size: number; file: string }[] = [];
  let size = 0;
  function flush() {
    if (!batch.length) return;
    const bytes = git(root, ['cat-file', '--batch'], batch.map(blob => blob.oid + '\n').join(''));
    let offset = 0;
    for (const blob of batch) {
      const end = bytes.indexOf(10, offset);
      if (end < 0 || bytes.toString('ascii', offset, end) !== blob.oid + ' blob ' + blob.size
        || bytes[end + 1 + blob.size] !== 10) throw new Error('Unexpected Git blob response');
      mkdirSync(dirname(blob.file), { recursive: true });
      writeFileSync(blob.file, bytes.subarray(end + 1, end + 1 + blob.size), { flag: 'wx', mode: 0o600 });
      offset = end + 2 + blob.size;
    }
    batch.length = size = 0;
  }
  for (const record of records.split('\0')) {
    const match = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t([\s\S]+)$/.exec(record);
    if (!match) continue;
    const path = match[3]!;
    if (path.includes('\\') || path.includes(':') || path.split('/').some(part =>
      !part || /^(?:\.|\.\.|\.git|\.codegraph|node_modules)$/i.test(part))) continue;
    const length = Number(match[2]);
    if (length > MAX_SOURCE_FILE_SIZE_BYTES) {
      // Assets contribute only their presence, including above the source limit.
      if (assetExtension.test(path)) {
        const file = join(dir, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      }
      continue;
    }
    batch.push({ oid: match[1]!, file: join(dir, path), size: length });
    size += length;
    if (size >= 16 * 1024 * 1024 || batch.length >= 1024) flush();
  }
  flush();
}

function snapshot(cg: CodeGraph, id: string, options: MpxQuery, compare: boolean, origin?: string): Snapshot {
  const records = cg.getFiles();
  const files = new Map(records.map(file => [file.path, file.contentHash]));
  if (!records.some(file => file.language === 'mpx') &&
      !cg.getNodesByName('@mpxjs/core').some(n => n.kind === 'import')) {
    if (options.symbol?.startsWith('mpx:')) throw new Error('Stale or mismatched Mpx trace key.');
    return { id, result: { version: id, profiles: [], candidates: [], truncated: false, reasons: [] }, files, points: [] };
  }
  // The temporary database has a fresh publication id on every lookup.
  // Translate keys at this boundary, never in the working index.
  const info = cg.mpx();
  const version = origin ? createHash('sha256')
    .update(JSON.stringify([realpathSync(origin), id, parserRevision, info.profiles])).digest('hex') : info.version;
  let symbol = options.symbol;
  if (symbol?.startsWith('mpx:')) {
    if (!symbol.startsWith('mpx:' + version + ':')) throw new Error('Stale or mismatched Mpx trace key.');
    symbol = 'mpx:' + info.version + symbol.slice(4 + version.length);
  }
  let to = options.to;
  if (to?.startsWith('mpx:')) {
    if (!to.startsWith('mpx:' + version + ':')) throw new Error('Stale or mismatched Mpx endpoint.');
    to = 'mpx:' + info.version + to.slice(4 + version.length);
  }
  const build = { definesDigest: '' };
  const lookup = { ...options, symbol, to, [comparisonBuild]: build };
  const result = cg.mpx(lookup);
  // External templates and styles are not necessarily indexed as source
  // files. Presence-only asset markers cannot prove a content rename.
  if (compare) for (const { path, digest } of cg.getMpxInputs()) {
    if (digest !== 'asset') files.set(path, digest);
  }
  const points = compare ? cg.getMpxRelations().filter(p => !/^(test_|e2e_)/.test(p.edge.kind)) : [];
  if (result.version !== info.version || (compare && cg.mpx().version !== result.version)) {
    throw new Error('Mpx snapshot changed during comparison');
  }
  if (origin) {
    result.version = version;
    const candidates = 'candidates' in result ? result.candidates : [];
    const nodes = 'nodes' in result ? result.nodes : [];
    for (const b of [...candidates, ...nodes]) b.traceKey = 'mpx:' + version + ':' + b.scope + ':' + b.key;
  }
  return { id, result, files, points, definesDigest: build.definesDigest };
}

async function historical(root: string, id: string, options: MpxQuery, compare: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'codegraph-mpx-revision-'));
  try {
    materialize(root, id, dir);
    const cg = await CodeGraph.init(dir);
    try {
      const result = await cg.indexAll();
      if (!result.success) throw new Error(result.errors[0]?.message ?? 'Failed to index revision');
      return snapshot(cg, id, options, compare, root);
    } finally {
      cg.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function renames(root: string, old: Snapshot, current: Snapshot) {
  const names = new Map<string, string>();
  if (current.id !== 'worktree') {
    const changes = git(root, ['diff', '--no-ext-diff', '--no-textconv', '--relative', '-M', '--name-status',
      '--diff-filter=R', '-z', old.id, current.id, '--', '.']).toString().split('\0');
    for (let i = 0; i + 2 < changes.length; i += 3) names.set(changes[i + 1]!, changes[i + 2]!);
  } else {
    // Never use the live working files to infer renames for an older index.
    const unmatched = (a: Snapshot, b: Snapshot) => {
      const hashes = new Map<string, string | null>();
      for (const [path, hash] of a.files) if (!b.files.has(path)) hashes.set(hash, hashes.has(hash) ? null : path);
      return hashes;
    };
    const additions = unmatched(current, old);
    for (const [hash, name] of unmatched(old, current)) {
      const dest = additions.get(hash);
      if (name && dest) names.set(name, dest);
    }
  }
  return names;
}

function affected(side: Snapshot, opposite: Snapshot) {
  const changed = new Set([...side.files.keys()].filter(file => side.files.get(file) !== opposite.files.get(file)));
  const incoming = new Map<string, Point[]>();
  const hits = new Set<Point>();
  const queue: { id: string; stack: string[] }[] = [];
  const visited = new Set<string>();
  const add = (id: string, stack: string[]) => {
    const key = JSON.stringify([id, stack]);
    if (visited.has(key)) return;
    if (visited.size >= 65536) throw new Error('Mpx impact traversal limit exceeded');
    visited.add(key);
    queue.push({ id, stack });
  };
  for (const point of side.points) {
    const { edge, scope } = point;
    const id = scope + ':' + edge.dst;
    const list = incoming.get(id) ?? [];
    list.push(point);
    incoming.set(id, list);
    if (changed.has(edge.path)) hits.add(point);
    for (const key of [edge.src, edge.dst]) if (changed.has(key.split(/[?#]/)[0]!)) add(scope + ':' + key, []);
  }
  for (let i = 0; i < queue.length; i++) {
    const { id, stack } = queue[i]!;
    for (const point of incoming.get(id) ?? []) {
      const { edge, scope } = point;
      let next = stack;
      if (edge.usage && (edge.kind === 'emits' || edge.kind === 'passes')) {
        if (stack.includes(edge.usage)) continue;
        next = [...stack, edge.usage];
      } else if (edge.usage && stack.length && (edge.kind === 'calls' || edge.kind === 'model')) {
        if (edge.usage !== stack.at(-1)) continue;
        next = stack.slice(0, -1);
      }
      hits.add(point);
      add(scope + ':' + edge.src, next);
    }
  }
  return hits;
}

function impact(root: string, old: Snapshot, current: Snapshot) {
  const moved = renames(root, old, current);
  // Evidence about where the settings were declared can move without a
  // build change. Compare effective targets, entries and defines.
  const settings = (side: Snapshot) => side.result.profiles.map(({ scope, profile }) => {
    const { build, entry, ...options } = profile;
    return { scope, ...options, srcMode: build?.srcMode,
      entry: side === old && entry ? moved.get(entry) ?? entry : entry };
  });
  if (old.result.profiles.length && current.result.profiles.length &&
      (!old.definesDigest || old.definesDigest !== current.definesDigest || !isDeepStrictEqual(settings(old), settings(current)))) {
    return { comparable: false, reason: 'incompatible_build' } as const;
  }
  const points = (snapshot: Snapshot, moved: Map<string, string>) => {
    const canonical = (key: string) => key.replace(/^[^?#]+/, file => moved.get(file) ?? file);
    const seen = new Map<string, number>();
    const result = new Map<string, Point>();
    for (const p of snapshot.points) {
      const e = p.edge;
      const key = JSON.stringify([p.scope, e.kind, canonical(e.src), canonical(e.dst), canonical(e.path), e.api, e.prop, e.candidate]);
      const index = seen.get(key) ?? 0;
      seen.set(key, index + 1);
      result.set(key + index, p);
    }
    return result;
  };
  const left = points(old, moved), right = points(current, new Map());
  const previous = affected(old, current), now = affected(current, old);
  const removed: Point[] = [], added: Point[] = [], retained: { before: Point; after: Point }[] = [];
  for (const [key, before] of left) {
    const after = right.get(key);
    if (!after) removed.push(before);
    else if (previous.has(before) || now.has(after)) retained.push({ before, after });
  }
  for (const [key, point] of right) if (!left.has(key)) added.push(point);
  return { comparable: true, base: old.id, head: current.id, renames: Object.fromEntries(moved), added, removed, retained } as const;
}

/** Historical indexes are throwaway. The working index is read only. */
export async function queryRevision(cg: CodeGraph, options: MpxQuery) {
  const { revision, compare, ...query } = options;
  const root = cg.getProjectRoot();
  const head = revision === undefined ? undefined : resolve(root, revision);
  let base: string | undefined;
  let error: unknown;
  if (compare !== undefined) {
    try { base = resolve(root, compare); } catch (e) { error = e; }
  }
  const current = head ? await historical(root, head, query, !!base) : snapshot(cg, 'worktree', query, !!base);
  const result = { ...current.result, revision: current.id };
  if (compare === undefined) return result;
  if (!base) {
    if (!current.result.profiles.length) throw error;
    return { ...result, impact: { comparable: false, reason: 'revision_unavailable' } as const };
  }
  try {
    const old = base === head ? current : await historical(root, base, {}, true);
    if (!old.result.profiles.length && !current.result.profiles.length) return result;
    return { ...result, impact: impact(root, old, current) };
  } catch (e) {
    return { ...result, impact: { comparable: false, reason: 'snapshot_unavailable', message: (e as Error).message } as const };
  }
}
