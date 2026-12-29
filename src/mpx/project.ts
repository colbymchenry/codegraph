import { posix as path } from 'path';
import type { Tree } from 'web-tree-sitter';
import { getParser } from '../extraction/grammars';
import { sfcMarkupElements } from '../extraction/sfc-script';
import { PackageResolver } from './packages';
import type { AliasMap } from '../resolution/path-aliases';
import type { Analysis, Binding, MpxProfile, Relation, Site, Unit } from './types';
import { connectWeb } from './build';
import { prepareAssets, connectAssets } from './assets';
import { annotateUses, applyRegistrations, prepareRegistrations, registrationDependencies, readConfig } from './config';
import { readScript, connectScripts } from './script';
import { connectStores } from './store';
import { connectGlobalHooks } from './extensions';
import { connectScenarios, isTestPath } from './scenarios';
import { connectNativeComponents, nativeSource } from './native-component';
import { connectModules } from './modules';
import { connectStyles } from './styles';
import { registerScriptTree, scopeDependencies } from './template';
import { connectEvents } from './events';
import { connectNavigation } from './navigation';
import { connectRequests } from './requests';

export type Sources = Map<string, string>;
type Block = { attrs: string; content: string; offset: number };
const spaces = (s: string) => s.replace(/[^\n]/g, ' ');
const attr = (s: string, name: string) => new RegExp('(?:^|\\s)' + name + '\\s*=\\s*["\']([^"\']+)["\']').exec(s)?.[1];

function selected(blocks: Block[], profile: MpxProfile): Block | undefined {
  let best = -1;
  let result: Block | undefined;
  for (const block of blocks) {
    const mode = attr(block.attrs, 'mode');
    const env = attr(block.attrs, 'env');
    if ((mode && mode !== profile.mode) || (env && env !== profile.env)) continue;
    const score = (mode ? 1 : 0) + (env ? 2 : 0);
    if (score === best) result = undefined;
    if (score > best) { best = score; result = block; }
  }
  return result;
}

function blocks(source: string) {
  const scripts: Block[] = [], configs: Block[] = [], templates: Block[] = [];
  let rest = '', cursor = 0;
  for (const b of sfcMarkupElements(source, 'svelte')) {
    rest += source.slice(cursor, b.index) + spaces(source.slice(b.index, b.end));
    cursor = b.end;
    if (b.tag !== 'script') continue;
    const block = { attrs: b.attrs, content: b.content ?? '', offset: b.contentIndex ?? b.index };
    if (attr(b.attrs, 'name') === 'json' || /application\/json5?/.test(attr(b.attrs, 'type') ?? '')) configs.push(block);
    else if (!attr(b.attrs, 'name')) scripts.push(block);
  }
  rest = (rest + source.slice(cursor)).replace(/<!--[\s\S]*?(?:-->|$)/g, spaces);
  let depth = 0;
  let opening: Block | undefined;
  for (const m of rest.matchAll(/<(\/?)(template|json)(\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\s*\/?>/g)) {
    if (m[1]) {
      if (depth && --depth === 0 && opening) {
        opening.content = rest.slice(opening.offset, m.index);
        (m[2] === 'json' ? configs : templates).push(opening);
      }
    } else if (m[0].endsWith('/>')) {
      if (!depth) (m[2] === 'json' ? configs : templates).push({ attrs: m[3] ?? '', content: '', offset: m.index });
    } else if (depth++ === 0) {
      opening = { attrs: m[3] ?? '', content: '', offset: m.index + m[0].length };
    }
  }
  return { scripts, configs, templates };
}

const scripts = /\.(?:[cm]?[jt]sx?|mpx)$/;
const platform = /\.(wx|ali|tt|swan|qq|web|dd|rn|ios|android|harmony)(?=\.[^.\/]+$)/;
const suffixes = { script: ['.ts', '.js', '.tsx', '.jsx', '.mjs', '.cjs', '.mpx'], component: ['.mpx'], page: ['.mpx'], asset: [''] };
export class Project implements Analysis {
  readonly units = new Map<string, Unit>();
  readonly bindings = new Map<string, Binding>();
  readonly edges: Relation[] = [];
  readonly diagnostics: (Site & { reason: string })[] = [];
  private packages: PackageResolver;
  private aliases: AliasMap | null;
  private parsing = 0;
  private trees = new Map<Unit, Tree>();
  private owners = new Map<Unit, string>();
  private mounts = new Map<string, Map<string, Unit>>();
  constructor(readonly sources: Sources, readonly profile: MpxProfile, readonly root: string, aliases: AliasMap | null,
    private readonly loadScript?: (file: string) => string | undefined) {
    this.aliases = aliases;
    this.packages = new PackageResolver(this);
  }

  resolve(from: string, spec: string, role: keyof typeof suffixes = 'script'): string | undefined {
    const raw = spec.split(/[?#]/)[0]!;
    if (!raw || /[:\\\0]/.test(raw) || raw.startsWith('//')) return;
    let bases = this.packages.bases(from, raw, role);
    if (bases?.length === 0) return;
    bases ??= [];
    if (!bases.length) {
      const src = /^(.*?\bsrc)\//.exec(from)?.[1] ?? '';
      if (/^@?\//.test(raw)) bases = [path.join(src, raw.replace(/^@?\//, ''))];
      else if (raw.startsWith('.') || role !== 'script') bases = [path.join(path.dirname(from), raw)];
      else if (this.aliases?.baseUrl) bases = [path.join(path.relative(this.root, this.aliases.baseUrl), raw)];
    }
    for (const base of bases) {
      for (const candidate of [base, base + '/index']) {
        const ext = path.extname(candidate);
        const stem = ext ? candidate.slice(0, -ext.length) : candidate;
        const { mode, env } = this.profile;
        const variants = [mode && env && '.' + mode + '.' + env, env && '.' + env, mode && '.' + mode,
          /^(ios|android|harmony)$/.test(mode ?? '') ? '.rn' : undefined, ''];
        for (const variant of variants) {
          if (variant === undefined) continue;
          const component = role === 'page' || role === 'component';
          for (const suffix of ext ? [ext] : component ? ['.mpx', '.js', '.ts'] : suffixes[role]) {
            const file = stem + variant + suffix;
            if (component && suffix !== '.mpx' && !this.units.get(file)?.templatePath) continue;
            if (this.sources.has(file)) return file;
          }
        }
      }
    }
    return;
  }

  issue(reason: string, site: Site) { this.diagnostics.push({ ...site, reason }); }

  bind(unit: Unit, name: string, kind: string, site: Site, endLine?: number): string {
    const owner = this.owners.get(unit) ?? unit.path;
    const key = owner + '#' + name;
    const prior = this.bindings.get(key);
    if (prior && (prior.line !== site.line || prior.column !== site.column || prior.path !== site.path || prior.kind !== kind)) {
      this.issue('duplicate_binding', site);
      return this.bind(unit, name + '@' + site.line + '.' + site.column, kind, site, endLine);
    }
    if (!prior) this.bindings.set(key, { ...site, key, name, kind, mount: unit.mount, packageRoot: this.packages.owner(unit.path), endLine });
    return key;
  }

  link(src: string, dst: string, kind: string, site: Site, usage?: string) {
    this.edges.push({ ...site, src, dst, kind, usage });
  }

  child(unit: Unit, file: string, mount = unit.mount) {
    const mounted = this.mounts.get(file);
    if (mounted) return mounted.get(mount);
    return this.units.get(file);
  }

  parse(unit: Unit, visit: Parameters<Analysis['parse']>[1]) {
    if (!unit.script.trim()) return;
    let tree = this.trees.get(unit);
    if (!tree) {
      const lang = /\.tsx$/.test(unit.path) ? 'tsx' : /\.[cm]?jsx?$/.test(unit.path) ? 'javascript' : 'typescript';
      const parsed = getParser(lang)?.parse(unit.script);
      if (!parsed) throw new Error('Mpx parser unavailable for ' + unit.path);
      tree = parsed;
      this.trees.set(unit, tree);
    }
    this.parsing++;
    try {
      registerScriptTree(tree, unit);
      visit(tree.rootNode);
    } finally {
      this.parsing--;
      while (!this.parsing && this.trees.size > 40) {
        const first = this.trees.keys().next().value!;
        this.trees.get(first)!.delete();
        this.trees.delete(first);
      }
    }
  }

  private unit(file: string, source: string): Unit {
    const unit: Unit = { path: file, source, script: source, template: '', config: '', configJS: false, mount: '',
      members: new Map(), imports: new Map(), components: new Map() };
    if (!file.endsWith('.mpx')) {
      // Entry selection can discover new dependencies through config
      // factories as well as ordinary imports. Both must see the real text.
      const load = this.loadScript;
      if (!load) return unit;
      return { ...unit, get source() { return load(file)!; }, get script() { return load(file)!; } };
    }
    const b = blocks(source);
    for (const [role, candidates] of [['script', b.scripts], ['template', b.templates], ['config', b.configs]] as const) {
      const block = selected(candidates, this.profile);
      unit[role] = '';
      if (!block) continue;
      const external = attr(block.attrs, 'src');
      if (role === 'script') unit.setup = /(?:^|\s)setup(?:\s|$)/.test(block.attrs);
      if (role === 'config') unit.configJS = attr(block.attrs, 'name') === 'json';
      if (external) {
        const target = this.resolve(file, external, role === 'script' ? 'script' : 'asset');
        if (target) {
          unit[role] = this.sources.get(target)!;
          unit[(role + 'Path') as 'scriptPath' | 'templatePath' | 'configPath'] = target;
        } else this.issue('missing_external_' + role, { path: file, line: 1, column: 0 });
      } else unit[role] = spaces(source.slice(0, block.offset)) + block.content;
    }
    return unit;
  }

  // Limit an explicit entry to its own configuration, template instances
  // and static runtime imports. Never include a different application just
  // because it happens to use a component with the same name.
  private selectEntry(entry: string) {
    const app = this.units.get(entry);
    if (!app || !scripts.test(entry)) throw new Error('Unknown Mpx entry: ' + entry);
    const independent = new Set(this.edges.filter(e => e.kind === 'independent').map(e => e.dst));
    const dependencies = new Map<string, Map<string, boolean>>();
    for (const edge of this.edges) {
      if (!['routes_to', 'mounts', 'plugin_dependency', 'custom_tab', 'placeholder_dependency'].includes(edge.kind)) continue;
      const src = edge.src.split('#')[0]!;
      if (!dependencies.has(src)) dependencies.set(src, new Map());
      dependencies.get(src)!.set(edge.dst.split('#')[0]!, edge.kind === 'plugin_dependency' || independent.has(edge.src));
    }
    const reachable = new Map<string, boolean>([[entry, false]]);
    for (const [file, isolated] of reachable) {
      const unit = this.units.get(file);
      if (!unit) continue;
      for (const [child, local] of dependencies.get(file) ?? []) {
        if (!reachable.has(child)) reachable.set(child, isolated || local);
      }
      for (const child of scopeDependencies(this, unit)) {
        if (!reachable.has(child)) reachable.set(child, isolated);
      }
      this.parse(unit, root => {
        for (const stmt of root.namedChildren) {
          if (!stmt || !['import_statement', 'export_statement'].includes(stmt.type) || /^(import|export)\s+type\b/.test(stmt.text)) continue;
          const spec = stmt.childForFieldName('source')?.text.slice(1, -1);
          const issuer = unit.scriptPath ?? file;
          let target = spec && this.resolve(issuer, spec);
          if (spec && (!target || /\.[jt]sx$/.test(target))) target = nativeSource(this, issuer, spec) ?? target;
          if (target && !reachable.has(target)) reachable.set(target, isolated);
        }
      });
    }
    // The discovery pass may have diagnosed files outside the chosen
    // entry. Only the entry's own diagnostics belong in this snapshot.
    const issues = this.diagnostics.filter(d => reachable.has(d.path));
    this.diagnostics.length = 0;
    for (const issue of issues) this.diagnostics.push(issue);
    for (const file of this.units.keys()) {
      if (!reachable.has(file)) {
        this.units.delete(file);
        this.issue('outside_static_entry', { path: file, line: 1, column: 0 });
      }
    }
  }

  private assignMounts() {
    // Discover declarations before joining references. A component shared by
    // subpackages needs a separate instance per mount, even for the same file.
    const roots = new Map<string, Set<string>>();
    const pages = new Map<string, Set<string>>();
    for (const unit of this.units.values()) {
      if (!unit.config) continue;
      readConfig(this, unit);
    }
    prepareRegistrations(this);
    if (this.profile.entry) this.selectEntry(this.profile.entry);
    for (const unit of this.units.values()) {
      for (const [mount, file] of unit.packages ?? []) {
        const dir = path.dirname(file) + '/';
        if (!roots.has(dir)) roots.set(dir, new Set());
        roots.get(dir)!.add(mount);
      }
    }
    for (const e of this.edges) if (e.kind === 'routes_to') {
      if (!this.units.has(e.src.split('#')[0]!)) continue;
      const dest = this.bindings.get(e.dst)?.path;
      if (dest) {
        const dir = path.dirname(e.src.split('#')[0]!) + '/';
        if (!pages.has(dir)) pages.set(dir, new Set());
        pages.get(dir)!.add(dest);
      }
    }
    const used = new Map<string, Set<string>>();
    const dirs = [...roots.keys()].sort((a, b) => b.length - a.length);
    for (const unit of this.units.values()) {
      const dir = dirs.find(d => unit.path.startsWith(d));
      if (dir) {
        const mounts = roots.get(dir)!;
        unit.mount = [...mounts].sort()[0]!;
        if (mounts.size > 1 && unit.members.has('$component')) used.set(unit.path, mounts);
      }
    }
    const registered = new Set([...pages.values()].flatMap(paths => [...paths]));
    const queue: [Unit, string][] = [];
    for (const unit of this.units.values()) {
      if (!unit.template) continue;
      const dir = dirs.find(d => unit.path.startsWith(d));
      if (dir && pages.has(dir) && unit.path.includes('/pages/') && !pages.get(dir)!.has(unit.path)) continue;
      if (dir || !dirs.length || registered.has(unit.path) || unit.path.includes('/pages/')) {
        for (const mount of used.get(unit.path) ?? [unit.mount]) queue.push([unit, mount]);
      }
    }
    for (let i = 0; i < queue.length; i++) {
      const [unit, mount] = queue[i]!;
      for (const file of registrationDependencies(this, unit, mount)) {
        const child = this.units.get(file);
        if (!child || child.mount) continue;
        const seen = used.get(file) ?? new Set<string>();
        if (seen.has(mount)) continue;
        seen.add(mount);
        used.set(file, seen);
        queue.push([child, mount]);
      }
    }
    for (const [file, uses] of used) {
      const base = this.units.get(file)!;
      const instances = new Map<string, Unit>();
      for (const mount of [...uses].sort()) {
        const unit = instances.size ? {
          ...base, members: new Map(base.members), imports: new Map(base.imports), components: new Map(base.components),
        } : base;
        unit.mount = mount;
        const owner = instances.size ? file + '?mpx-root=' + encodeURIComponent(mount) : file;
        instances.set(mount, unit);
        this.units.set(owner, unit);
        this.owners.set(unit, owner);
      }
      this.mounts.set(file, instances);
    }
    this.edges.length = 0;
    this.bindings.clear();

  }

  run() {
    try {
      for (const [file, source] of this.sources) {
        if (!scripts.test(file) || isTestPath(file) || /\.d\.ts$/.test(file)) continue;
        const suffix = platform.exec(file)?.[1];
        if (suffix && suffix !== this.profile.mode && !(suffix === 'rn' && /^(ios|android|harmony)$/.test(this.profile.mode ?? ''))) continue;
        const unit = this.unit(file, source);
        this.units.set(file, unit);
        if (file.endsWith('.mpx')) unit.members.set('$component', this.bind(unit, '$component', 'component', { path: file, line: 1, column: 0 }));
      }
      prepareAssets(this);
      this.assignMounts();
      this.packages.describe();
      for (const unit of this.units.values()) {
        const component = unit.members.has('$component');
        unit.members.clear();
        if (component || unit.path.endsWith('.mpx')) unit.members.set('$component', this.bind(unit, '$component', 'component', { path: unit.path, line: 1, column: 0 }));
        readScript(this, unit);
      }
      for (const unit of this.units.values()) if (unit.config) readConfig(this, unit);
      applyRegistrations(this);
      connectAssets(this);
      connectStyles(this);
      connectStores(this);
      connectScripts(this);
      connectEvents(this);
      annotateUses(this);
      connectNativeComponents(this);
      connectModules(this);
      connectGlobalHooks(this);
      connectNavigation(this);
      connectWeb(this);
      connectRequests(this);
      connectScenarios(this);
    } finally {
      for (const tree of this.trees.values()) tree.delete();
      this.trees.clear();
    }
  }
}
