import { createHash } from 'crypto';
import { realpathSync } from 'fs';
import { posix as path } from 'path';
import type { QueryBuilder } from '../db/queries';
import { scanDirectoryAsync } from '../extraction';
import { initGrammars, loadGrammarsForLanguages } from '../extraction/grammars';
import { loadProjectAliases } from '../resolution/path-aliases';
import { inferBuild } from './build';
import { publishMpxGraph } from './graph';
import { hasMpxInput, readMpxInput } from './input';
import { Project } from './project';

function sideInput(name: string): boolean {
  return /\.(?:json5?|wxml|axml|swan|ttml|qml|xml|html?|tpl|wxs|sjs|qs|qjs|jds|dds|ks)$|(?:^|\/)pnpm-workspace\.yaml$/i.test(name);
}

export function isMpxSideInput(name: string, q: QueryBuilder): boolean {
  return sideInput(name) && !!q.getMetadata('mpx_inputs');
}

// Resolution needs the list of candidates, including unselected platform
// variants. Only files actually opened contribute their contents to the key.
class Inputs extends Map<string, string> {
  readonly reads = new Set<string>();
  constructor(private readonly root: string) { super(); }

  override get(file: string) {
    if (!this.has(file)) return;
    if (!this.reads.has(file)) {
      const source = readMpxInput(this.root, file);
      if (source === undefined) throw new Error('Mpx input changed during analysis: ' + file);
      this.set(file, source);
      this.reads.add(file);
    }
    return super.get(file);
  }

  verify() {
    for (const file of this.reads) {
      if (readMpxInput(this.root, file) !== this.get(file)) throw new Error('Mpx input changed during analysis: ' + file);
    }
  }
}

export function invalidateMpx(q: QueryBuilder) {
  if (!q.getMetadata('mpx_inputs')) return;
  q.runInTransaction(() => {
    q.clearFrameworkLinks('mpx');
    q.setMetadata('mpx_inputs', '');
  });
}

export async function refreshMpx(root: string, q: QueryBuilder, visible?: Set<string>, reindexed = false) {
  const roots = new Set(q.getImportNodesByNames(['@mpxjs/core']).map(node => node.filePath));
  const previous = q.getMetadata('mpx_inputs');
  if (!q.hasFilesOfLanguage('mpx') && !roots.size) {
    if (previous) invalidateMpx(q);
    return;
  }

  root = realpathSync(root);
  const sources = new Inputs(root);
  const hashes = new Map<string, string>();
  for (const file of q.getAllFiles()) {
    if (file.contentHash.startsWith('codegraph:oversize:') || !/\.(?:[cm]?[jt]sx?|mpx)$/.test(file.path)) continue;
    if (!hasMpxInput(root, file.path)) continue;
    sources.set(file.path, '');
    hashes.set(file.path, file.contentHash);
  }
  for (const file of visible ?? await scanDirectoryAsync(root, undefined, undefined, undefined, sideInput)) {
    if (sideInput(file) && hasMpxInput(root, file)) sources.set(file, '');
  }
  // The default build-directory exclusion also hides webpack configuration.
  for (const file of sources.keys()) {
    if (path.basename(file) !== 'package.json') continue;
    for (const name of ['webpack.base.conf.js', 'utils.js']) {
      const config = path.join(path.dirname(file), 'build', name);
      if (hasMpxInput(root, config)) sources.set(config, '');
    }
  }

  // An inherited baseUrl can change without changing the local tsconfig.
  const aliases = loadProjectAliases(root);
  const names = [...sources.keys()].sort();
  const digest = (reads: string[]) => {
    const hash = createHash('sha256').update(JSON.stringify([names, [...roots].sort(), aliases?.baseUrl]));
    // HTTP endpoints can be recreated (and their incoming edges removed)
    // even when no client script or URL changed.
    for (const route of q.getNodesByKind('route')) {
      if (route.name.includes(' /')) hash.update(JSON.stringify([route.id, route.name, route.updatedAt]));
    }
    for (const file of reads) hash.update(JSON.stringify([file, hashes.get(file) ?? sources.get(file)]));
    return hash.digest('hex');
  };
  if (!reindexed && previous) {
    const cached = JSON.parse(previous);
    if (cached.digest === digest(cached.reads)) return;
    sources.reads.clear();
  }

  await initGrammars();
  await loadGrammarsForLanguages(['mpx', 'tsx']);
  const entries = names.filter(file => /(?:^|\/)app\.mpx$/.test(file) && sources.has(path.join(path.dirname(file), 'package.json')));
  const profiles = entries.length > 1
    ? entries.flatMap(entry => inferBuild(sources, { entry }) ?? [{ entry }])
    : entries.length === 1
      ? inferBuild(sources, { entry: entries[0] })!.map(({ entry, ...settings }) => settings)
      : inferBuild(sources) ?? [{}];
  const projects = profiles.map(profile => {
    const project = new Project(sources, profile, root, aliases, file => sources.get(file), roots);
    project.run();
    return project;
  });
  q.runInTransaction(() => {
    publishMpxGraph(q, projects);
    sources.verify();
    const reads = [...sources.reads].sort();
    q.setMetadata('mpx_inputs', JSON.stringify({ digest: digest(reads), reads }));
  });
}
