import { realpathSync } from 'fs';
import { posix as path } from 'path';
import type { QueryBuilder } from '../db/queries';
import { hashContent, loadExcludeMatcher, scanDirectory, scanDirectoryAsync } from '../extraction';
import { initGrammars, loadGrammarsForLanguages } from '../extraction/grammars';
import { loadProjectAliases } from '../resolution/path-aliases';
import { inferBuild } from './build';
import { publishMpxGraph } from './graph';
import { hasMpxInput, isMpxBuildInputPath, isMpxSideInputPath, MPX_BUILD_INPUTS, readMpxInput } from './input';
import { Project } from './project';

export function isMpxSideInput(name: string, q: QueryBuilder): boolean {
  return (isMpxBuildInputPath(name) || isMpxSideInputPath(name)) && !!q.getMetadata('mpx_inputs');
}

interface Entry {
  inputs: string[];
  outputs: string[];
}

interface Snapshot {
  manifest: string;
  hashes: [string, string][];
  companions: string[];
  entries: Entry[];
}

function snapshot(q: QueryBuilder): Snapshot | undefined {
  const text = q.getMetadata('mpx_inputs');
  if (!text) return;
  const saved = JSON.parse(text);
  // Older indexes held a single digest. Recompute once on the next sync.
  return saved.manifest ? saved : undefined;
}

// Track candidate names independently of the contents actually opened.
// A new platform variant can change the answer even before it has a hash.
class Inputs extends Map<string, string> {
  readonly reads = new Set<string>();
  readonly hashes = new Map<string, string>();
  constructor(private readonly root: string) { super(); }

  override get(file: string) {
    if (!this.has(file)) return;
    this.reads.add(file);
    return this.readUnit(file);
  }

  // Discovery opens units before reachability is known. Their actual
  // dependencies come from the selected units in dependencies() below.
  readUnit(file: string) {
    if (!this.hashes.has(file)) {
      const source = readMpxInput(this.root, file);
      if (source === undefined) throw new Error('Mpx input changed during analysis: ' + file);
      this.set(file, source);
      // A scoped sync can see a newer file than the one stored in files.
      // Only the bytes we actually parsed can identify the published graph.
      this.hashes.set(file, hashContent(source));
    }
    return super.get(file);
  }

  verify() {
    for (const file of this.hashes.keys()) {
      if (readMpxInput(this.root, file) !== super.get(file)) throw new Error('Mpx input changed during analysis: ' + file);
    }
  }
}

function companionFiles(root: string, visible: Iterable<string>) {
  const files = new Set<string>();
  const exclude = loadExcludeMatcher(root);
  for (const file of visible) {
    if (!isMpxSideInputPath(file) || !hasMpxInput(root, file)) continue;
    files.add(file);
    // Build output is ignored by default. An explicit exclusion still wins.
    if (path.basename(file) !== 'package.json') continue;
    for (const name of MPX_BUILD_INPUTS) {
      const config = path.join(path.dirname(file), 'build', name);
      if (!exclude?.ignores(config) && hasMpxInput(root, config)) files.add(config);
    }
  }
  return files;
}

function companionChanges(saved: Snapshot, files: Set<string>, sources: Inputs) {
  const prior = new Set(saved.companions);
  const hashes = new Map(saved.hashes);
  const added = [...files].filter(file => !prior.has(file));
  const removed = [...prior].filter(file => !files.has(file));
  const modified: string[] = [];
  for (const file of files) {
    if (!hashes.has(file)) continue;
    sources.get(file);
    if (sources.hashes.get(file) !== hashes.get(file)) modified.push(file);
  }
  return { added, modified, removed };
}

export function pendingMpxInputs(root: string, q: QueryBuilder) {
  const saved = snapshot(q);
  if (!saved) return;
  root = realpathSync(root);
  const files = companionFiles(root, scanDirectory(root, undefined, isMpxSideInputPath));
  const sources = new Inputs(root);
  for (const file of files) {
    if (q.getFileByPath(file)) files.delete(file);
    else sources.set(file, '');
  }
  const changes = companionChanges(saved, files, sources);
  // A failed publication removed these files' links. Reverting the input
  // alone does not restore them, so keep the affected files pending.
  if (saved.manifest === 'invalid') {
    changes.modified.push(...saved.entries.flatMap(entry => entry.outputs));
  }
  return changes;
}

export function invalidateMpx(q: QueryBuilder) {
  if (!q.getMetadata('mpx_inputs')) return;
  q.runInTransaction(() => {
    q.clearFrameworkLinks('mpx');
    // Keep the last companion hashes visible to status and the watcher.
    // Invalidate the manifest so even reverting the edit rebuilds links.
    const saved = snapshot(q);
    q.setMetadata('mpx_inputs', saved ? JSON.stringify({ ...saved, manifest: 'invalid' }) : '');
  });
}

// Discovery reads all SFCs to locate package declarations. After entry
// selection only reachable units can contribute symbols or relationships.
// A plain imported function can be a target without owning any Mpx edges.
function dependencies(project: Project, reads: Set<string>): Entry {
  const inputs = new Set([...reads].filter(file => !file.endsWith('.mpx')));
  const outputs = new Set<string>();
  for (const unit of project.units.values()) {
    inputs.add(unit.path);
    if (unit.scriptPath) inputs.add(unit.scriptPath);
    if (unit.templatePath) inputs.add(unit.templatePath);
    if (unit.configPath) inputs.add(unit.configPath);
    for (const file of unit.configInputs ?? []) inputs.add(file);
    if (unit.members.has('$component')) outputs.add(unit.path);
  }
  for (const binding of project.bindings.values()) {
    if (binding.kind !== 'function') outputs.add(binding.path);
  }
  for (const edge of project.edges) {
    const source = project.bindings.get(edge.src);
    if (source) outputs.add(source.path);
  }
  return { inputs: [...inputs], outputs: [...outputs] };
}

export async function refreshMpx(root: string, q: QueryBuilder, visible?: Set<string>, reindexed?: 'all' | readonly string[]) {
  const roots = new Set(q.getImportNodesByNames(['@mpxjs/core']).map(node => node.filePath));
  if (!q.hasFilesOfLanguage('mpx') && !roots.size) {
    if (q.getMetadata('mpx_inputs')) {
      q.runInTransaction(() => {
        q.clearFrameworkLinks('mpx');
        q.setMetadata('mpx_inputs', '');
      });
    }
    return;
  }

  root = realpathSync(root);
  const saved = snapshot(q);
  const sources = new Inputs(root);
  const indexed = new Map<string, string>();
  for (const file of q.getAllFiles()) {
    if (file.contentHash.startsWith('codegraph:oversize:')) continue;
    indexed.set(file.path, file.contentHash);
    if (/\.(?:[cm]?[jt]sx?|mpx)$/.test(file.path) && hasMpxInput(root, file.path)) sources.set(file.path, '');
  }
  const companions = companionFiles(root, visible ?? await scanDirectoryAsync(root, undefined, undefined, undefined, isMpxSideInputPath));
  for (const file of companions) {
    sources.set(file, '');
    if (indexed.has(file)) companions.delete(file);
  }
  const changes = saved && companionChanges(saved, companions, sources);
  const aliases = loadProjectAliases(root);
  const names = [...sources.keys()].sort();
  // HTTP routes may have been recreated, dropping incoming edges.
  const routes = q.getNodesByKind('route').filter(n => n.name.includes(' /')).map(n => [n.id, n.name, n.updatedAt]);
  const manifest = hashContent(JSON.stringify([names, [...roots].sort(), aliases?.baseUrl, routes]));
  const partial = saved?.manifest === manifest && reindexed !== 'all';
  const hashes = new Map(partial ? saved.hashes : []);
  const changed = new Set(reindexed === 'all' ? [] : reindexed);
  for (const [file, hash] of hashes) {
    if ((indexed.get(file) ?? sources.hashes.get(file)) !== hash) changed.add(file);
  }
  const entries = names.filter(file => /(?:^|\/)app\.mpx$/.test(file) && sources.has(path.join(path.dirname(file), 'package.json')));
  const scopes = partial ? saved.entries.slice() : [];
  const pending = new Set<number>();
  for (let i = 0; i < Math.max(1, entries.length); i++) {
    if (!scopes[i] || scopes[i]!.inputs.some(file => changed.has(file))) pending.add(i);
  }
  if (!pending.size) return changes;

  await initGrammars();
  await loadGrammarsForLanguages(['mpx', 'tsx']);
  const projects: Project[] = [];
  const replaced = new Set<string>();
  for (const i of pending) {
    sources.reads.clear();
    const entry = entries[i];
    const profile = inferBuild(sources, entry ? { entry } : undefined)?.[0] ?? {};
    if (entries.length === 1) delete profile.entry;
    const project = new Project(sources, profile, root, aliases, file => sources.readUnit(file), roots);
    project.run();
    projects.push(project);
    const previous = scopes[i];
    scopes[i] = dependencies(project, sources.reads);
    if (!partial) continue;

    // A shared declaration is published only when every owner agrees.
    // Include both its previous and new owners when a mount changes.
    for (const file of previous!.outputs) replaced.add(file);
    for (const file of scopes[i]!.outputs) replaced.add(file);
    for (const [j, scope] of scopes.entries()) {
      if (!pending.has(j) && scope.inputs.some(file => replaced.has(file))) pending.add(j);
    }
  }
  q.runInTransaction(() => {
    publishMpxGraph(q, projects, pending.size === scopes.length ? undefined : replaced);
    sources.verify();
    const used = new Set(scopes.flatMap(scope => scope.inputs));
    for (const file of hashes.keys()) if (!used.has(file)) hashes.delete(file);
    for (const i of pending) {
      for (const file of scopes[i]!.inputs) {
        const hash = sources.hashes.get(file);
        if (hash) hashes.set(file, hash);
      }
    }
    const next: Snapshot = { manifest, hashes: [...hashes], entries: scopes, companions: [...companions] };
    q.setMetadata('mpx_inputs', JSON.stringify(next));
  });
  return changes;
}
