import { publishMpxGraph } from './graph';
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import type { QueryBuilder } from '../db/queries';
import type { SqliteDatabase } from '../db/sqlite-adapter';
import { assetExtension, hasMpxInput, readMpxInput as read } from './input';
import { buildScopeIgnore } from '../extraction';
import { inferBuild } from './build';
import { isTestPath } from './scenarios';
import { hasPublicationTables, revision } from './query';
import { packageInputs } from './packages';
import { initGrammars, loadGrammarsForLanguages } from '../extraction/grammars';
import { loadProjectAliases } from '../resolution/path-aliases';
import { Project, type Sources } from './project';
import type { MpxProfile, Site } from './types';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const config = '.codegraph-mpx.json';
const sideExtension = /\.(?:json5?|wxml|axml|swan|ttml|qml|xml|html?|tpl|wxs|sjs|qs|qjs|jds|dds|ks|wxss|ttss|acss|qss|css|less|s[ac]ss|styl(?:us)?)$/i;


// The watcher must also notice a newly created side file with no index row yet.
export function isMpxSideInput(name: string): boolean {
  return name === config || sideExtension.test(name) || assetExtension.test(name);
}

function profiles(raw?: string): MpxProfile[] {
  if (raw === undefined) return [{ mode: 'wx', env: 'test' }];
  let items;
  try { items = JSON.parse(raw); }
  catch { throw new Error('Invalid JSON in ' + config + '. Fix it and run codegraph sync.'); }
  if (!Array.isArray(items) || !items.length) throw new Error(config + ' must contain a non-empty array');
  const seen = new Set<string>();
  for (const p of items) {
    if (!p || !['mode', 'env'].every(k => typeof p[k] === 'string' && /^[\w-]+$/.test(p[k])) ||
        Object.keys(p).some(k => !['mode', 'env', 'defines', 'entry', 'dependencySnapshots'].includes(k)) ||
        (p.entry !== undefined && (typeof p.entry !== 'string' || !p.entry)) ||
        (p.dependencySnapshots !== undefined && (!p.dependencySnapshots || typeof p.dependencySnapshots !== 'object' ||
          Array.isArray(p.dependencySnapshots) || Object.values(p.dependencySnapshots).some(v =>
            typeof v !== 'string' || !v || /[\\:]|^\/|(?:^|\/)(?:\.\.|node_modules)(?:\/|$)/.test(v)))) ||
        (p.defines !== undefined && (!p.defines || typeof p.defines !== 'object' || Array.isArray(p.defines) ||
          Object.values(p.defines).some(v => !['boolean', 'number', 'string'].includes(typeof v))))) {
      throw new Error('Invalid Mpx profile in ' + config);
    }
    const key = JSON.stringify(p);
    if (seen.has(key)) throw new Error('Duplicate Mpx profile');
    seen.add(key);
  }
  return items;
}

function snapshot(project: Project, db: SqliteDatabase, scope: number) {
  const insert = db.prepare('INSERT INTO mpx_bindings(scope,key,name,payload) VALUES(?,?,?,?)');
  const edge = db.prepare('INSERT OR IGNORE INTO mpx_edges(scope,src,dst,payload) VALUES(?,?,?,?)');
  const lines = new Map<string, string[]>();
  function evidence(site: Site) {
    // Nested positions (arguments, loop locals, request and response sites)
    // use the same zero-based UTF-8 byte convention as their owning record.
    return JSON.stringify(site, (key, value) => {
      if (!value || typeof value.path !== 'string' || !Number.isInteger(value.line) || !Number.isInteger(value.column)) return value;
      if (value.reason && value.column === 0) return value;
      if (!lines.has(value.path)) lines.set(value.path, (project.sources.get(value.path) ?? '').split('\n'));
      const line = lines.get(value.path)![value.line - 1] ?? '';
      const column = Buffer.byteLength(line.slice(0, value.column));
      if (key || /^(test_|e2e_|bridge|webview|message|translation|translates|package)/.test(value.kind ?? '') || value.container || value.bridgeSource || value.reason || value.candidate) return { ...value, column };
      const excerpt = /(?:\b(?:headers?|payload|authorization|password|token|secret|cookie|apiKey)\b|(?:token|secret|password|api_key)\s*['"]?\s*[:=])/i.test(line)
        ? '[redacted]' : line.trim().slice(0, 480);
      return { ...value, column, excerpt };
    });
  }
  for (const b of project.bindings.values()) insert.run(scope, b.key, b.name, evidence(b));
  for (const e of project.edges) {
    if (project.bindings.has(e.src) && project.bindings.has(e.dst)) edge.run(scope, e.src, e.dst, evidence(e));
    else project.issue('missing_endpoint', e);
  }
  const issues = [...new Set(project.diagnostics.map(d => evidence(d)))].map(s => JSON.parse(s));
  const profile = { ...project.profile };
  if (profile.defines) profile.defines = Object.fromEntries(Object.entries(profile.defines).map(([k,v]) =>
    [k, typeof v === 'string' || /token|secret|password|key|cookie/i.test(k) ? '[redacted]' : v]));
  db.prepare('INSERT INTO mpx_profiles(scope,profile,diagnostics) VALUES(?,?,?)')
    .run(scope, JSON.stringify(profile), JSON.stringify(issues));
}

// Resolution may read files outside the import graph (e.g. an RN export,
// an external WXS module, or an alias definition). Record those reads in
// addition to the selected units. Enumeration alone is only discovery.
class ProfileSources extends Map<string, string> {
  constructor(sources: Sources, private readonly load: (file: string) => string | undefined) {
    super(sources);
  }
  readonly reads = new Set<string>();
  override get(file: string) {
    this.reads.add(file);
    return this.load(file);
  }
}

// Content-sensitive discovery runs before entry selection. A test may gain
// its first scenario or a native file its first constructor, for example.
function localEdit(name: string, inputs: Map<string, string>) {
  if (name.endsWith('.mpx')) return true;
  return /\.[cm]?[jt]sx?$/.test(name) && !isTestPath(name) &&
    !/(?:^|\/)(?:webpack(?:\.[\w-]+)*\.[cm]?js|(?:vue|mpx)\.config\.js)$/.test(name) &&
    !(/\.[jt]s$/.test(name) && inputs.has(name.replace(/\.[jt]s$/, '.json')));
}

export async function refreshMpx(root: string, db: SqliteDatabase, q: QueryBuilder, visible?: Set<string>, reindexed = false) {
  const hasSfc = q.hasFilesOfLanguage('mpx');
  const active = hasSfc || q.getImportNodesByNames(['@mpxjs/core']).length > 0;
  const previous = q.getMetadata('mpx_snapshot');
  if (!active && !previous) return;
  const healthy = q.getMetadata('mpx_state') === 'ready';
  try {
    root = fs.realpathSync(root);
    const inputs = new Map<string, string>();
    // A full sync lists many siblings. Resolve each directory once for
    // discovery, but check each leaf without following symlinks. read()
    // still canonicalizes the whole path before opening any source.
    const directories = new Map<string, boolean>();
    const files = active ? q.getAllFiles().filter(f => {
      if (f.contentHash.startsWith('codegraph:oversize:') || !/\.(?:[cm]?[jt]sx?|mpx)$/.test(f.path)) return false;
      const file = path.join(root, f.path);
      const dir = path.dirname(file);
      if (!directories.has(dir)) directories.set(dir, fs.realpathSync.native(dir) === dir);
      return directories.get(dir) && fs.lstatSync(file).isFile();
    }) : [];
    for (const f of files) inputs.set(f.path, f.contentHash);
    const configs = new Map<string, string>();
    for (const name of [config, 'tsconfig.json', 'jsconfig.json', 'package.json', 'mpx.config.js', 'vue.config.js']) {
      const source = read(root, name);
      if (source !== undefined) { inputs.set(name, sha(source)); configs.set(name, source); }
    }
    const specs = active ? profiles(configs.get(config)) : [];
    const sources: Sources = new Map();
    const sideFiles = new Set(['outputMap.json']);
    for (const profile of specs) for (const dir of ['dist', 'build']) {
      sideFiles.add(dir + '/' + profile.mode + '/outputMap.json');
      sideFiles.add(dir + '/' + profile.mode + '/report.json');
      sideFiles.add(dir + '/report.json');
    }
    const assets = new Set<string>();
    if (active) {
      const metadata = packageInputs(files.map(f => f.path));
      // Build directories are normally excluded from the code graph. Read
      // only known configuration inputs, never generated scripts or bundles.
      for (const name of metadata) if (path.posix.basename(name) === 'package.json' && (name === 'package.json' || fs.existsSync(path.join(root, name)))) {
        const dir = path.posix.dirname(name);
        for (const file of ['webpack.base.conf.js', 'webpack.prod.conf.js', 'utils.js', 'webpack.client.config.js', 'webpack.server.config.js',
          'webpack.client.conf.js', 'webpack.server.conf.js']) sideFiles.add(path.posix.join(dir, 'build', file));
      }
      const collect = (name: string) => {
        if (assetExtension.test(name)) assets.add(name);
        else if (metadata.has(name) || sideExtension.test(name)) sideFiles.add(name);
      };
      if (visible) {
        for (const file of visible) if (!/(?:^|\/)\./.test(file)) collect(file);
      } else {
        const ignore = buildScopeIgnore(root);
        const dirs = [''];
        for (const dir of dirs) {
          for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
            const name = dir + item.name;
            if (item.isSymbolicLink() || item.name.startsWith('.') || item.name === 'node_modules') continue;
            if (item.isDirectory()) {
              if (!ignore.ignores(name + '/')) dirs.push(name + '/');
            } else if (item.isFile() && !ignore.ignores(name)) collect(name);
          }
        }
      }
    }
    // Git still lists tracked files deleted from the worktree. Only real
    // assets contribute to the manifest, and their bytes are never read.
    for (const file of assets) {
      if (!hasMpxInput(root, file)) continue;
      sources.set(file, '');
      inputs.set(file, 'asset');
    }
    for (const name of sideFiles) {
      const body = read(root, name);
      if (body !== undefined) { sources.set(name, body); inputs.set(name, sha(body)); }
    }
    const digest = sha(JSON.stringify([root, revision, [...inputs].sort()]));
    if (healthy && previous && JSON.parse(previous).digest === digest &&
        hasPublicationTables(db)) {
      if (reindexed) db.transaction(() => publishMpxGraph(db, q))();
      return { profilesBuilt: 0, inputs: inputs.size, scriptReads: 0 };
    }
    q.setMetadata('mpx_state', 'indexing');
    // Keep the directory complete so a newly added import can discover a
    // previously unused script. Only defer files whose contents play no part
    // in global discovery. A real zero-length file is not a deferred file.
    const pending = new Set<string>();
    const scripts = new Set(files.map(f => f.path));
    let scriptReads = 0;
    const load = (file: string) => {
      if (pending.delete(file)) {
        const value = read(root, file);
        if (value === undefined || sha(value) !== inputs.get(file)) throw new Error('Mpx source changed while indexing: ' + file);
        sources.set(file, value);
        scriptReads++;
      }
      return sources.get(file);
    };
    for (const { path: file } of files) {
      sources.set(file, '');
      pending.add(file);
      if (file.endsWith('.mpx') || !localEdit(file, inputs) || sideFiles.has(file)) load(file);
    }
    await initGrammars();
    await loadGrammarsForLanguages(['mpx', 'tsx']);
    const aliases = loadProjectAliases(root);
    const selected = configs.has(config) ? specs.map(p => inferBuild(sources, p)?.[0] ?? p)
      : active ? inferBuild(sources) ?? specs : [];
    // Split conventional workspace applications only when their package
    // boundaries are unambiguous. Embedded app.mpx files within the same
    // package are possible subpackages, not new build roots.
    const entries = [...sources.keys()].filter(file => /(?:^|\/)app\.mpx$/.test(file) &&
      sources.has(path.posix.join(path.posix.dirname(file), 'package.json'))).sort();
    const plans = selected.flatMap(profile => profile.entry || entries.length < 2 ? [profile] :
      entries.map(entry => ({ ...profile, entry })));
    const scoped = plans.length > 1 && plans.every(p => p.entry);
    if (!scoped) for (const file of pending) load(file);
    const previousMeta = previous && JSON.parse(previous);
    const dependencies: string[][] = [];
    const changed = new Set<string>();
    // Source edits within independent entries can reuse unchanged scopes.
    // New files, deletes, metadata changes and unscoped builds require a
    // fresh resolution, since these can change lookup priority.
    let reuse = healthy && scoped &&
      previousMeta?.root === sha(root) && previousMeta?.revision === revision &&
      previousMeta?.dependencies?.length === plans.length &&
      hasPublicationTables(db);
    if (reuse) {
      const old = db.prepare('SELECT path,digest FROM mpx_inputs').all();
      if (old.length !== inputs.size) reuse = false;
      for (const row of old) {
        const name = row.path as string;
        if (row.digest === inputs.get(name)) continue;
        if (!inputs.has(name) || !localEdit(name, inputs)) { reuse = false; break; }
        changed.add(name);
      }
    }
    let profilesBuilt = 0;
    const verify = () => {
      for (const file of new Set([...inputs.keys(), ...sideFiles, ...assets, config])) {
        if (assets.has(file)) {
          if (hasMpxInput(root, file) !== inputs.has(file)) throw new Error('Mpx asset changed during analysis: ' + file);
          continue;
        }
        // Validate even unmodified inputs. A concurrent edit must never
        // become part of an undetected, partially updated publication.
        if (scripts.has(file)) scriptReads++;
        const current = read(root, file);
        if ((current === undefined ? undefined : sha(current)) !== inputs.get(file)) {
          throw new Error('Mpx input changed during analysis: ' + file);
        }
      }
    };
    db.transaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mpx_bindings(scope INTEGER, key TEXT, name TEXT, payload TEXT, PRIMARY KEY(scope,key));
        CREATE INDEX IF NOT EXISTS mpx_name ON mpx_bindings(name);
        CREATE TABLE IF NOT EXISTS mpx_edges(scope INTEGER, src TEXT, dst TEXT, payload TEXT, PRIMARY KEY(scope,src,dst,payload));
        CREATE INDEX IF NOT EXISTS mpx_reverse ON mpx_edges(scope,dst);
        CREATE TABLE IF NOT EXISTS mpx_inputs(path TEXT PRIMARY KEY,digest TEXT);
        CREATE TABLE IF NOT EXISTS mpx_profiles(scope INTEGER PRIMARY KEY,profile TEXT,diagnostics TEXT);
        DELETE FROM mpx_inputs;`);
      const tables = ['mpx_bindings', 'mpx_edges', 'mpx_profiles'];
      if (!reuse) for (const table of tables) db.exec('DELETE FROM ' + table);
      for (const [scope, profile] of plans.entries()) {
        const prior: string[] = previousMeta?.dependencies?.[scope] ?? [];
        if (reuse && !prior.some(file => changed.has(file))) {
          dependencies.push(prior);
          continue;
        }
        if (reuse) for (const table of tables) db.prepare('DELETE FROM ' + table + ' WHERE scope=?').run(scope);
        const tracked = profile.entry ? new ProfileSources(sources, load) : undefined;
        const project = new Project(tracked ?? sources, profile, root, aliases, scoped ? load : undefined);
        project.run();
        profilesBuilt++;
        const files = tracked?.reads ?? new Set<string>();
        for (const u of project.units.values()) {
          for (const dep of u.configInputs ?? []) files.add(dep);
          files.add(u.path);
          for (const block of [u.configPath, u.scriptPath, u.templatePath]) if (block) files.add(block);
        }
        dependencies.push(profile.entry ? [...files].filter(file => inputs.has(file)).sort() : []);
        if (hasSfc || [...project.units.values()].some(u => u.members.has('$component'))) snapshot(project, db, scope);
      }
      publishMpxGraph(db, q);
      verify();
      const put = db.prepare('INSERT INTO mpx_inputs VALUES(?,?)');
      for (const [file, hash] of inputs) put.run(file, hash);
      // The public profiles hide strings and sensitive keys. Compare the
      // effective values in scope order, independently of declaration order.
      const definesDigest = sha(JSON.stringify(plans.map(({ defines = {} }) =>
        Object.keys(defines).sort().map(key => [key, defines[key]]))));
      q.setMetadata('mpx_snapshot', JSON.stringify({ digest, root: sha(root), revision, dependencies, definesDigest, id: randomUUID() }));
      q.setMetadata('mpx_state', 'ready');
    })();
    return { profilesBuilt, inputs: inputs.size, scriptReads };
  } catch (e) {
    q.setMetadata('mpx_state', 'failed');
    throw e;
  }
}
