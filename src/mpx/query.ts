import { realpathSync } from 'fs';
import { createHash } from 'crypto';
import { createDatabase, type SqliteDatabase } from '../db/sqlite-adapter';
import type { Binding, Relation, MpxProfile } from './types';

// Data format and analysis version. Old rows need a sync before being read.
export const revision = 12;
export function hasPublicationTables(db: SqliteDatabase) {
  return db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('mpx_profiles','mpx_bindings','mpx_edges','mpx_inputs')").get().n === 4;
}

// The first mount keeps the plain file key. Later mounts carry a root suffix.
export function mpxOwner(key: string): string | undefined {
  return /^([^#]+\.mpx)(?:\?mpx-root=[^#]*)?#/.exec(key)?.[1];
}

export const indexedEvidence = Symbol('indexed Mpx evidence');
// Revision comparisons use effective settings without returning their values or digest.
export const comparisonBuild = Symbol('Mpx build comparison');

export interface MpxQuery {
  to?: string;
  revision?: string;
  compare?: string;
  symbol?: string;
  scope?: number;
  direction?: 'in' | 'out' | 'both';
  depth?: number;
  limit?: number;
  kinds?: string[];
  file?: string;
  language?: string;
  maxChars?: number;
  page?: string;
  search?: boolean;
  diagnostics?: boolean;
}

export interface Candidate extends Binding {
  traceKey: string;
  scope: number;
  excerpt?: string;
}

// Preserve the rule-specific reason alongside a common classification.
// An unresolved use is different from a missing dependency or a rule we
// deliberately do not evaluate.
type Issue = { path: string; line: number; column: number; reason: string; external?: boolean; candidate?: boolean };

function category(issue: Issue) {
  const reason = issue.reason;
  if (reason.endsWith('_limit')) return 'truncated';
  if (issue.external || reason.startsWith('missing_') || reason === 'incomplete_native_group') return 'missing_dependency';
  if (reason.startsWith('unsupported_')) return 'unsupported';
  if (issue.candidate || /^(ambiguous_|duplicate_|dynamic_component_candidates)/.test(reason)) return 'candidate';
  if (/^(dynamic_|unknown_)/.test(reason)) return 'runtime_unknown';
  if (reason === 'outside_static_entry') return 'outside_entry';
  if (reason === 'i18n_reference') return 'reference';
  return 'unresolved';
}

function readIssues(raw: string, file: string | undefined, limit: number) {
  const issues = (JSON.parse(raw) as Issue[]).filter(d => !file || d.path === file);
  const counts: Record<string, number> = {};
  for (const item of issues) {
    const key = category(item);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return { issues: issues.slice(0, limit).map(d => ({ ...d, category: category(d) })),
    total: issues.length, counts, truncated: issues.length > limit };
}

const defaultRelations = new Set(['calls', 'binds', 'emits', 'listens']);
function relationFilter(kinds?: string[]) {
  const requested = kinds?.length ? new Set(kinds) : defaultRelations;
  return (edge: Relation) => {
    const explicit = edge.candidate || /^(test|e2e)_/.test(edge.kind);
    if (explicit) return !!kinds?.includes(edge.kind);
    return requested.has('*') || requested.has(edge.kind);
  };
}

// Read the publication, candidates, traversal and source evidence through
// one SQLite snapshot. A previously selected key must never rebind by name.
export function queryMpx(db: SqliteDatabase, root: string, options: MpxQuery & {
  [indexedEvidence]?: Map<string, string>;
  [comparisonBuild]?: { definesDigest: string };
} = {}) {
  if (options.revision !== undefined || options.compare !== undefined) throw new Error('Use mpxRevision for historical Mpx queries.');
  const result = db.transaction(() => {
    const meta = db.prepare('SELECT value FROM project_metadata WHERE key=?');
    const state = meta.get('mpx_state')?.value;
    const raw = meta.get('mpx_snapshot')?.value;
    if (state !== 'ready' || !raw) throw new Error('Mpx index unavailable. Run codegraph sync.');
    const { id: version, root: indexedRoot, revision: observed, definesDigest } = JSON.parse(raw);
    if (observed !== revision || !hasPublicationTables(db)) {
      throw new Error('Mpx index unavailable or outdated. Run codegraph sync to rebuild it.');
    }
    if (indexedRoot !== createHash('sha256').update(realpathSync(root)).digest('hex')) {
      throw new Error('Mpx index unavailable for this repository. Run codegraph sync.');
    }
    if (options[comparisonBuild]) options[comparisonBuild].definesDigest = definesDigest;
    const profiles = db.prepare('SELECT scope, profile FROM mpx_profiles ORDER BY scope').all()
      .map(r => ({ scope: r.scope as number, profile: JSON.parse(r.profile) as MpxProfile }));
    let { symbol, scope } = options;
    if (options.page) {
      if (typeof options.page !== 'string' || symbol || options.search) throw new Error('Invalid Mpx page selector');
      symbol = options.page + '#$component';
    }
    const { direction = 'out', depth = 4, limit = 500 } = options;
    if (!['in', 'out', 'both'].includes(direction) || !Number.isInteger(depth) || depth < 0 ||
        !Number.isInteger(limit) || limit < 1) throw new Error('Invalid Mpx direction, depth or limit');
    if (options.maxChars !== undefined && (!Number.isSafeInteger(options.maxChars) || options.maxChars < 0)) throw new Error('Invalid Mpx excerpt budget');
    if ((symbol !== undefined && typeof symbol !== 'string') ||
        (options.kinds !== undefined && (!Array.isArray(options.kinds) || options.kinds.some(k => typeof k !== 'string')))) {
      throw new Error('Invalid Mpx symbol or kinds');
    }
    if (symbol?.startsWith('mpx:')) {
      const m = /^mpx:([^:]+):(\d+):(.+)$/.exec(symbol);
      if (!m || m[1] !== version || (scope !== undefined && scope !== Number(m[2]))) {
        throw new Error('Stale or mismatched Mpx trace key. Select a candidate again.');
      }
      if (options.search) throw new Error('Trace keys require an exact lookup');
      scope = Number(m[2]);
      symbol = m[3];
    }
    if (scope !== undefined && !profiles.some(p => p.scope === scope)) throw new Error('Unknown Mpx profile');
    const base = { version, profiles };
    if (options.to && (!symbol || options.search || options.page || typeof options.to !== 'string')) {
      throw new Error('Invalid Mpx endpoint. Use an exact starting binding.');
    }
    if (!symbol) {
      const stats = db.prepare(`SELECT scope, (SELECT count(*) FROM mpx_bindings b WHERE b.scope=p.scope) bindings,
        (SELECT count(*) FROM mpx_edges e WHERE e.scope=p.scope) edges, json_array_length(diagnostics) issues FROM mpx_profiles p`).all();
      const diagnostics = options.diagnostics ? db.prepare('SELECT scope,diagnostics FROM mpx_profiles WHERE ? IS NULL OR scope=?').all(scope ?? null, scope ?? null)
        .map(row => ({ scope: row.scope, ...readIssues(row.diagnostics, options.file, limit) })) : undefined;
      return { ...base, stats, diagnostics };
    }
    const unpack = (row: {scope: number; payload: string}): Candidate => {
      const b = JSON.parse(row.payload);
      return { ...b, scope: row.scope, traceKey: 'mpx:' + version + ':' + row.scope + ':' + b.key };
    };
    const filter = (path: string) => {
      if (options.file && path !== options.file) return false;
      const language = /\.[cm]?tsx?$/.test(path) ? 'typescript' : /\.[cm]?jsx?$/.test(path) ? 'javascript' : path.split('.').pop();
      return !options.language || options.language === language;
    };
    const reasons = new Set<string>();
    let budget = options.maxChars ?? Infinity;
    function excerpt(item: { path: string; excerpt?: string }) {
      if (!item.excerpt) return;
      if (!filter(item.path)) { delete item.excerpt; return; }
      const chars = [...item.excerpt];
      if (chars.length > budget) {
        item.excerpt = chars.slice(0, budget).join('');
        reasons.add('maxChars');
      }
      budget -= Math.min(chars.length, budget);
    }
    const checkInstance = options[indexedEvidence] && !options.search && !symbol.includes('#');
    const selector = options.search ? 'instr(lower(name),lower(?)) > 0' : symbol.includes('#') ? 'key=?' :
      checkInstance ? 'name IN (?, ?)' : 'name=?';
    const includeTests = options.kinds?.some(k => /^(test|e2e)_/.test(k));
    const production = includeTests ? '' : " AND json_extract(payload,'$.kind') NOT IN ('test_case','test_suite','e2e_case')";
    const candidates: Candidate[] = [];
    const rows = db.prepare('SELECT scope,payload FROM mpx_bindings WHERE ' + selector + production +
      ' AND (? IS NULL OR scope=?) ORDER BY scope,key').iterate(
        symbol, ...(checkInstance ? ['@instance:' + symbol] : []), scope ?? null, scope ?? null);
    for (const row of rows) {
      const b = unpack(row);
      // A script src method belongs to the SFC but its source is a separate
      // file. Keep public --file filtering tied to the physical source.
      const owned = checkInstance && options.file && mpxOwner(b.key) === options.file;
      if (!owned && !filter(b.path)) continue;
      candidates.push(b);
      if (candidates.length > limit) { reasons.add('limit'); break; }
    }
    if (candidates.length !== 1 || options.search) {
      // A name with multiple owners is a choice, not a traced context.
      if (options.search) candidates.slice(0, limit).forEach(excerpt);
      else for (const b of candidates) delete b.excerpt;
      return { ...base, candidates: candidates.slice(0, limit), truncated: reasons.size > 0, reasons: [...reasons] };
    }
    const start = candidates[0]!;
    excerpt(start);
    const nodes = new Map([[start.key, start]]);
    const edges = new Map<string, Relation>();
    const lookup = db.prepare('SELECT scope,payload FROM mpx_bindings WHERE scope=? AND key=?');
    const includeRelation = relationFilter(options.kinds);
    let end = options.to;
    if (end?.startsWith('mpx:')) {
      const prefix = 'mpx:' + version + ':' + start.scope + ':';
      if (!end.startsWith(prefix)) throw new Error('Stale or mismatched Mpx endpoint. Select a candidate again.');
      end = end.slice(prefix.length);
    }
    if (end && !lookup.get(start.scope, end)) throw new Error('Unknown Mpx endpoint. Use a path#member or trace key.');
    const roots = [start.key];
    let page;
    if (options.page) {
      const events: string[] = [], lifecycle: string[] = [], state: string[] = [];
      const prefix = options.page + '#';
      const bindings = db.prepare('SELECT scope,payload FROM mpx_bindings WHERE scope=? AND substr(key,1,?)=? ORDER BY rowid');
      for (const row of bindings.iterate(start.scope, [...prefix].length, prefix)) {
        const b = unpack(row);
        const group = b.kind === 'event' ? events : b.lifecycle ? lifecycle :
          ['data', 'properties', 'computed', 'state', 'ref'].includes(b.kind) ? state : undefined;
        if (!group) continue;
        if (nodes.size > limit) { reasons.add('limit'); break; }
        group.push(b.key);
        excerpt(b);
        nodes.set(b.key, b);
        if (group !== state) roots.push(b.key);
      }
      const raw = db.prepare('SELECT diagnostics FROM mpx_profiles WHERE scope=?').get(start.scope).diagnostics;
      const report = readIssues(raw, start.path, limit);
      if (report.truncated) reasons.add('diagnostics');
      page = { events, lifecycle, state, possibleRequests: [] as string[],
        issues: report.issues, issueCounts: report.counts, issueTotal: report.total };
    }
    let path: string[] | undefined;
    for (const incoming of direction === 'both' ? [true, false] : [direction === 'in']) {
      const neighbors = db.prepare('SELECT payload FROM mpx_edges WHERE scope=? AND ' + (incoming ? 'dst' : 'src') + '=? ORDER BY rowid');
      const queue: { key: string; depth: number; stack: string[]; previous?: number }[] = roots.map(key => ({ key, depth: 0, stack: [] }));
      const visited = new Set<string>();
      for (let i = 0; i < queue.length; i++) {
        const item = queue[i]!;
        if (end === item.key) {
          const found = [item.key];
          for (let prev = item.previous; prev !== undefined; prev = queue[prev]!.previous) found.push(queue[prev]!.key);
          if (!path || path.length > found.length) path = found.reverse();
          break;
        }
        const identity = JSON.stringify([item.key, item.stack]);
        if (visited.has(identity)) continue;
        visited.add(identity);
        if (visited.size > limit * 4 + 1) { reasons.add('states'); break; }
        for (const row of neighbors.iterate(start.scope, item.key)) {
          const e: Relation = JSON.parse(row.payload);
          if (!includeRelation(e)) continue;
          // Crossing an instance call and returning through an event must
          // match at each nesting level, including in a reverse traversal.
          let stack = item.stack;
          if (e.usage) {
            const push = e.kind === 'calls' || e.kind === 'model';
            const pop = e.kind === 'emits' || e.kind === 'passes';
            if (incoming ? pop : push) stack = [...stack, e.usage];
            if ((incoming ? push : pop) && stack.length) {
              if (stack.at(-1) !== e.usage) continue;
              stack = stack.slice(0, -1);
            }
          }
          if (item.depth >= depth) {
            if (!edges.has(row.payload)) reasons.add('depth');
            continue;
          }
          if (edges.size >= limit && !edges.has(row.payload)) { reasons.add('limit'); break; }
          if (!edges.has(row.payload)) {
            edges.set(row.payload, e);
          }
          const key = incoming ? e.src : e.dst;
          if (!nodes.has(key)) {
            const next = unpack(lookup.get(start.scope, key));
            excerpt(next);
            nodes.set(key, next);
            if (page && next.kind === 'request') page.possibleRequests.push(key);
          }
          queue.push({ key, depth: item.depth + 1, stack, previous: i });
        }
      }
    }
    // Return the digests from the same read snapshot as the edges. Side
    // files such as external templates need not exist in the files table.
    const evidence = options[indexedEvidence];
    if (evidence) {
      const digest = db.prepare('SELECT digest FROM mpx_inputs WHERE path=?');
      const record = (path: string) => {
        if (!evidence.has(path)) evidence.set(path, digest.get(path)?.digest ?? '');
      };
      record('.codegraph-mpx.json');
      for (const node of nodes.values()) {
        record(node.path);
        const owner = mpxOwner(node.key);
        if (owner) record(owner);
      }
      for (const edge of edges.values()) record(edge.path);
    }
    // Spend the excerpt budget on definitions in BFS order before
    // repeating their call-site lines. Positions survive truncation.
    for (const edge of edges.values()) excerpt(edge);
    // The start is also in nodes. A bounded response includes its excerpt only once.
    if (options.maxChars !== undefined) candidates[0] = { ...start, excerpt: undefined };
    return { ...base, page, path: end ? path ?? [] : undefined, candidates, nodes: [...nodes.values()], edges: [...edges.values()],
      truncated: reasons.size > 0, reasons: [...reasons] };
  })();

  // After the transaction ends, check the publication again. A nested
  // caller may still hold its old read snapshot on this connection.
  const file = db.inTransaction ? db.pragma('database_list')?.file : undefined;
  const current = file ? createDatabase(file, { readOnly: true }).db : db;
  try {
    const latest = current.prepare(`SELECT json_extract(value, '$.id') AS id FROM project_metadata
      WHERE key='mpx_snapshot' AND EXISTS (
        SELECT 1 FROM project_metadata WHERE key='mpx_state' AND value='ready'
      )`).get();
    if (latest?.id !== result.version) {
      throw new Error('Mpx publication changed during query. Retry with a fresh candidate.');
    }
  } finally {
    if (current !== db) current.close();
  }
  return result;
}
