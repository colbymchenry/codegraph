import { posix as path } from 'path';
import type { Tree } from 'web-tree-sitter';
import { getParser } from '../extraction/grammars';
import { sfcMarkupElements } from '../extraction/sfc-script';
import { makeLineAt } from '../resolution/synth-utils';
import { PackageResolver } from './packages';
import type { AliasMap } from '../resolution/path-aliases';
import type { Analysis, Binding, MpxProfile, Relation, Site, Unit } from './types';
import { isTestPath } from '../search/query-utils';
import { configuration, text, annotateUses, applyRegistrations, prepareRegistrations, registrationDependencies, readConfig } from './config';
import { readScript, connectScripts } from './script';
import { connectStores } from './store';
import { connectGlobalHooks } from './extensions';
import { connectNativeComponents, nativeSource } from './native-component';
import { registerScriptTree, scopeDependencies } from './template';
import { connectEvents } from './events';
import { connectNavigation } from './navigation';
import { connectRequests } from './requests';

export type Sources = Map<string, string>;
type Block = { attrs: string; attrsOffset: number; content: string; offset: number };
const spaces = (s: string) => s.replace(/[^\n]/g, ' ');
const attr = (s: string, name: string) => new RegExp('(?:^|\\s)' + name + '\\s*=\\s*["\']([^"\']+)["\']').exec(s)?.[1];

function selected(blocks: Block[], profile: MpxProfile): Block | undefined {
  let best = -1, uncertain = -1;
  let result: Block | undefined;
  for (const block of blocks) {
    const mode = attr(block.attrs, 'mode');
    const env = attr(block.attrs, 'env');
    if ((mode && profile.mode && mode !== profile.mode) || (env && profile.env && env !== profile.env)) continue;
    const score = (mode ? 1 : 0) + (env ? 2 : 0);
    if ((mode && !profile.mode) || (env && !profile.env)) {
      uncertain = Math.max(uncertain, score);
      continue;
    }
    if (score === best) result = undefined;
    if (score > best) { best = score; result = block; }
  }
  return best > uncertain ? result : undefined;
}

function blocks(source: string) {
  const scripts: Block[] = [], configs: Block[] = [], templates: Block[] = [];
  let rest = '', cursor = 0;
  for (const b of sfcMarkupElements(source, 'svelte')) {
    rest += source.slice(cursor, b.index) + spaces(source.slice(b.index, b.end));
    cursor = b.end;
    if (b.tag !== 'script') continue;
    const block = { attrs: b.attrs, attrsOffset: b.index + 1 + b.tag.length, content: b.content ?? '', offset: b.contentIndex ?? b.index };
    if (attr(b.attrs, 'name') === 'json' || /application\/json5?/.test(attr(b.attrs, 'type') ?? '')) configs.push(block);
    else if (!attr(b.attrs, 'name')) scripts.push(block);
  }
  rest = (rest + source.slice(cursor)).replace(/<!--[\s\S]*?(?:-->|$)/g, spaces);
  let depth = 0;
  let opening: Block | undefined;
  for (const m of rest.matchAll(/<(\/?)(template|json)(\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\s*\/?>/g)) {
    const attrsOffset = m.index + 1 + m[2]!.length;
    if (m[1]) {
      if (depth && --depth === 0 && opening) {
        opening.content = rest.slice(opening.offset, m.index);
        (m[2] === 'json' ? configs : templates).push(opening);
      }
    } else if (m[0].endsWith('/>')) {
      if (!depth) (m[2] === 'json' ? configs : templates).push({ attrs: m[3] ?? '', attrsOffset, content: '', offset: m.index });
    } else if (depth++ === 0) {
      opening = { attrs: m[3] ?? '', attrsOffset, content: '', offset: m.index + m[0].length };
    }
  }
  return { scripts, configs, templates };
}

const scripts = /\.(?:[cm]?[jt]sx?|mpx)$/;
const platform = /\.(wx|ali|tt|swan|qq|web|dd|rn|ios|android|harmony)(?:\.([\w-]+))?(\.[^./]+)$/;
const environment = /\.(dev|development|prod|production|test|staging)(\.[^./]+)$/;
const nativeTemplates: Record<string, string> = { wx: 'wxml', tt: 'ttml', ali: 'axml', qq: 'qml', swan: 'swan' };
const suffixes = { script: ['.ts', '.js', '.tsx', '.jsx', '.mjs', '.cjs', '.mpx'], component: ['.mpx'], page: ['.mpx'], asset: [''] };
export class Project implements Analysis {
  readonly units = new Map<string, Unit>();
  readonly bindings = new Map<string, Binding>();
  readonly edges: Relation[] = [];
  readonly diagnostics: (Site & { reason: string })[] = [];
  private packages: PackageResolver;
  private aliases: AliasMap | null;
  private parsing = 0;
  private readonly ambiguous = new Set<string>();
  private readonly inactive = new Set<string>();
  private trees = new Map<Unit, Tree>();
  private owners = new Map<Unit, string>();
  private mounts = new Map<string, Map<string, Unit>>();
  constructor(readonly sources: Sources, readonly profile: MpxProfile, readonly root: string, aliases: AliasMap | null,
    private readonly loadUnit?: (file: string) => string | undefined, private readonly scriptRoots?: ReadonlySet<string>) {
    this.aliases = aliases;
    this.packages = new PackageResolver(this);
    // A missing build value is unknown. A matching override could displace
    // the ordinary file, so do not claim a unique target in that case.
    const { mode, env } = profile;
    for (const file of sources.keys()) {
      if (!file.endsWith('.mpx') && scripts.test(file) && isTestPath(file)) continue;
      const match = platform.exec(file);
      const target = match?.[1];
      const stage = match ? match[2] : environment.exec(file)?.[1];
      if (!target && !stage) continue;
      const rn = target === 'rn' && /^(ios|android|harmony)$/.test(mode ?? '');
      if ((target && target !== mode && !rn) || (stage && stage !== env)) this.inactive.add(file);
      if ((target && mode && target !== mode && !rn) || (stage && env && stage !== env)) continue;
      if ((target && !mode) || (stage && !env)) {
        this.ambiguous.add(file.replace(platform, '$3').replace(environment, '$2'));
      }
    }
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
        const component = role === 'page' || role === 'component';
        const extensions = ext ? [ext] : component ? ['.mpx', '.js', '.ts'] : suffixes[role];
        if (extensions.some(suffix => this.ambiguous.has(stem + suffix))) return;
        const variants = [mode && env && '.' + mode + '.' + env, env && '.' + env, mode && '.' + mode,
          /^(ios|android|harmony)$/.test(mode ?? '') ? '.rn' : undefined, ''];
        for (const variant of variants) {
          if (variant === undefined) continue;
          for (const suffix of extensions) {
            const file = stem + variant + suffix;
            if (component && suffix !== '.mpx' && !this.units.get(file)?.templatePath) continue;
            if (this.sources.has(file)) return file;
          }
        }
      }
    }
    return;
  }

  issue(reason: string, site: Site) {
    // Production publishes the graph only. Avoid retaining diagnostics for
    // every file outside every entry during a multi-application build.
    if (!this.loadUnit) this.diagnostics.push({ ...site, reason });
  }

  bind(unit: Unit, name: string, kind: Binding['kind'], site: Site, endLine?: number): string {
    const owner = this.owners.get(unit) ?? unit.path;
    const key = owner + '#' + name;
    const prior = this.bindings.get(key);
    if (prior && (prior.line !== site.line || prior.column !== site.column || prior.path !== site.path || prior.kind !== kind)) {
      this.issue('duplicate_binding', site);
      return this.bind(unit, name + '@' + site.line + '.' + site.column, kind, site, endLine);
    }
    if (!prior) this.bindings.set(key, { ...site, key, name, kind, mount: unit.mount, endLine });
    return key;
  }

  link(src: string, dst: string, kind: Relation['kind'], site: Site, usage?: string): Relation {
    const edge = { ...site, src, dst, kind, usage };
    this.edges.push(edge);
    return edge;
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
      const load = this.loadUnit;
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
          unit[role] = this.readUnit(target);
          if (role === 'config') {
            const offset = block.attrsOffset + block.attrs.search(/(?<!\S)src\s*=/);
            unit.configSite = { path: file, line: makeLineAt(source, 1)(offset),
              column: offset - source.lastIndexOf('\n', offset - 1) - 1 };
          }
          unit[(role + 'Path') as 'scriptPath' | 'templatePath' | 'configPath'] = target;
        } else this.issue('missing_external_' + role, { path: file, line: 1, column: 0 });
      } else unit[role] = spaces(source.slice(0, block.offset)) + block.content;
    }
    return unit;
  }

  // Limit an explicit entry to its own configuration, template instances
  // and static runtime imports. Never include a different application just
  // because it happens to use a component with the same name.
  private selectEntry(entry?: string) {
    if (!entry && !this.scriptRoots) return;
    const dependencies = new Map<string, Set<string>>();
    for (const edge of this.edges) {
      if (!['routes_to', 'mounts', 'custom_tab', 'placeholder_dependency'].includes(edge.kind)) continue;
      const src = edge.src.split('#')[0]!;
      if (!dependencies.has(src)) dependencies.set(src, new Set());
      dependencies.get(src)!.add(edge.dst.split('#')[0]!);
    }
    // Without an explicit entry, start at SFCs, native groups and modules
    // importing Mpx. Unrelated scripts stay lazy and never need a second AST.
    const reachable = new Set(entry ? [entry] : this.scriptRoots);
    if (!entry) {
      for (const unit of this.units.values()) if (unit.members.has('$component')) reachable.add(unit.path);
    }
    for (const file of reachable) {
      const unit = this.units.get(file);
      if (!unit) continue;
      for (const child of dependencies.get(file) ?? []) reachable.add(child);
      for (const child of unit.configInputs ?? []) reachable.add(child);
      if (entry) for (const child of scopeDependencies(this, unit)) reachable.add(child);
      this.parse(unit, root => {
        for (const stmt of root.namedChildren) {
          if (!stmt || !['import_statement', 'export_statement'].includes(stmt.type) || /^(import|export)\s+type\b/.test(stmt.text)) continue;
          const spec = stmt.childForFieldName('source')?.text.slice(1, -1);
          const issuer = unit.scriptPath ?? file;
          let target = spec && this.resolve(issuer, spec);
          if (spec && (!target || /\.[jt]sx$/.test(target))) target = nativeSource(this, issuer, spec) ?? target;
          if (target) reachable.add(target);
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
        if (entry && !this.loadUnit) this.issue('outside_static_entry', { path: file, line: 1, column: 0 });
      }
    }
  }

  private readUnit(file: string) {
    return (this.loadUnit ? this.loadUnit(file) : this.sources.get(file))!;
  }

  private prepareGroups() {
    const mode = this.profile.srcMode ?? this.profile.mode;
    const extensions = mode ? [nativeTemplates[mode]] : Object.values(nativeTemplates);
    for (const unit of this.units.values()) {
      if (!/\.[jt]s$/.test(unit.path)) continue;
      const base = unit.path.slice(0, -3);
      const json = base + '.json';
      if (!this.sources.has(json)) continue;
      const templates = extensions.filter(Boolean).map(ext => base + '.' + ext).filter(file => this.sources.has(file));
      if (templates.length !== 1) continue;
      // With no explicit entry the script itself decides whether this
      // group is a root. Even a negative match is a discovery dependency.
      const script = this.profile.entry ? unit.script : this.sources.get(unit.path)!;
      if (!/\b(?:Page|Component|App)\s*\(/.test(script)) continue;
      unit.configPath = json;
      unit.config = this.readUnit(json);
      unit.templatePath = templates[0]!;
      unit.template = this.readUnit(unit.templatePath);
      unit.members.set('$component', this.bind(unit, '$component', 'component', { path: unit.path, line: 1, column: 0 }));
    }
    // Only declared JSON subpackages participate in registration.
    for (const unit of this.units.values()) {
      if (!unit.config.includes('packages')) continue;
      for (const entry of configuration(this, unit)?.fields?.get('packages')?.items ?? []) {
        const request = text(entry);
        if (!request || !/\.json(?:\?|$)/.test(request)) continue;
        const file = this.resolve(unit.configPath ?? unit.path, request, 'asset');
        if (!file || this.units.has(file)) continue;
        const source = this.readUnit(file);
        const group: Unit = { path: file, source, script: '', template: '', config: source, configJS: false, mount: '',
          members: new Map(), imports: new Map(), components: new Map() };
        group.members.set('$component', this.bind(group, '$component', 'component', { path: file, line: 1, column: 0 }));
        this.units.set(file, group);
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
    this.selectEntry(this.profile.entry);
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
      for (const file of this.sources.keys()) {
        if (!scripts.test(file) || this.inactive.has(file) || /\.d\.ts$/.test(file)) continue;
        const sfc = file.endsWith('.mpx');
        if (!sfc && isTestPath(file)) continue;
        const unit = this.unit(file, sfc || !this.loadUnit ? this.readUnit(file) : '');
        this.units.set(file, unit);
        if (file.endsWith('.mpx')) unit.members.set('$component', this.bind(unit, '$component', 'component', { path: file, line: 1, column: 0 }));
      }
      this.prepareGroups();
      this.assignMounts();
      for (const unit of this.units.values()) {
        const component = unit.members.has('$component');
        unit.members.clear();
        if (component || unit.path.endsWith('.mpx')) unit.members.set('$component', this.bind(unit, '$component', 'component', { path: unit.path, line: 1, column: 0 }));
        readScript(this, unit);
      }
      for (const unit of this.units.values()) if (unit.config) readConfig(this, unit);
      applyRegistrations(this);
      connectStores(this);
      connectScripts(this);
      connectEvents(this);
      annotateUses(this);
      connectNativeComponents(this);
      connectGlobalHooks(this);
      connectNavigation(this);
      connectRequests(this);
    } finally {
      for (const tree of this.trees.values()) tree.delete();
      this.trees.clear();
    }
  }
}
