import { posix as path } from 'path';
import { parse, type ParseError } from 'jsonc-parser';
import type { Node as Ast } from 'web-tree-sitter';
import { getParser } from '../extraction/grammars';
import { exportedObject } from './build';
import type { Analysis, Unit } from './types';

type ObjectMap = Record<string, unknown>;
const groups = ['dependencies', 'devDependencies', 'optionalDependencies'];
const locks = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock'];
const libraries = ['@mpxjs/core', '@mpxjs/webpack-plugin', '@mpxjs/store', '@mpxjs/pinia', '@mpxjs/size-report'];
const configs = ['tsconfig.json', 'jsconfig.json'];
const buildFiles = ['webpack.config.js', 'webpack.config.cjs', 'build/webpack.base.conf.js', 'vue.config.js', 'mpx.config.js'];
const manifest = 'package.json';
const inside = (file: string) => !path.isAbsolute(file) && !/(?:^|\/)(?:\.\.|node_modules)(?:\/|$)|[:\\\0]/.test(file);
const folders = (dir: string) => {
  const result = [dir];
  while (dir !== '.' && path.dirname(dir) !== dir) result.push(dir = path.dirname(dir));
  return result;
};

// The storage layer reads only these fixed metadata paths, never a directory
// named by a dependency or an import. Changes to a lock alone invalidate sync.
export function packageInputs(files: string[]): Set<string> {
  const dirs = new Set<string>();
  for (const file of files) {
    if (!inside(file)) continue;
    for (const dir of folders(path.dirname(file))) {
      if (dirs.has(dir)) break;
      dirs.add(dir);
    }
  }
  const inputs = new Set<string>();
  for (const dir of dirs) {
    for (const file of [manifest, ...configs, ...locks, 'pnpm-workspace.yaml']) inputs.add(path.join(dir, file));
  }
  return inputs;
}

export interface VersionEvidence {
  manifest: string;
  locks: string[];
  packages: Record<string, { declared?: string; version?: string; status: 'locked' | 'declared' | 'unknown' | 'conflict' }>;
  features29: 'legacy' | 'eligible' | 'unknown';
  issue?: string;
  aliases?: Record<string, string | null>;
}

function record(data: unknown): ObjectMap {
  return data && typeof data === 'object' && !Array.isArray(data) ? data as ObjectMap : {};
}

function json(text?: string): ObjectMap {
  if (!text) return {};
  try { return record(JSON.parse(text)); } catch { return {}; }
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function dependency(pkg: ObjectMap, name: string, peer = false): string | undefined {
  const fields = peer ? [...groups, 'peerDependencies'] : groups;
  const versions = new Set(fields.map(group => string(record(pkg[group])[name])).filter(Boolean));
  return versions.size > 1 ? '' : [...versions][0];
}

// Only a global pnpm override can be applied without interpreting a
// dependency chain. Selectors may refer to another version of the package.
function overridden(root: ObjectMap, name: string, spec: string): string {
  if (!string(root.packageManager)?.startsWith('pnpm@')) return spec;
  const raw = record(root.pnpm).overrides;
  if (raw === undefined) return spec;
  const overrides = record(raw);
  if (raw !== overrides || Object.keys(overrides).some(k =>
    k.endsWith('>' + name) || k.split('>').at(-1)?.startsWith(name + '@'))) return '';
  if (!Object.hasOwn(overrides, name)) return spec;
  const value = overrides[name];
  return string(value === '$' + name ? record(root.dependencies)[name] : value) ?? '';
}

// Only the exact, caret and tilde triples for which we can prove membership.
// Prereleases are accepted on exact agreement only.
function compatible(spec: string, version: string): boolean {
  const triple = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;
  if (spec === version) {
    const [base, ...suffix] = version.split('-');
    return triple.test(base!) && (!suffix.length || suffix.join('-').split('.')
      .every(s => /^[a-zA-Z0-9-]+$/.test(s) && !/^0\d+$/.test(s)));
  }
  if (!/^[~^]/.test(spec) || !triple.test(spec.slice(1)) || !triple.test(version)) return false;
  const [a, b, c] = spec.slice(1).split('.').map(Number) as [number, number, number];
  const [x, y, z] = version.split('.').map(Number) as [number, number, number];
  if (x !== a || y < b || (y === b && z < c)) return false;
  if (spec[0] === '~') return y === b;
  return a > 0 || (y === b && (b > 0 || z === c));
}

function workspacePatterns(pkg: ObjectMap, workspace?: string): string[] {
  const workspaces = Array.isArray(pkg.workspaces) ? pkg.workspaces : record(pkg.workspaces).packages;
  if (Array.isArray(workspaces)) return workspaces.filter(v => typeof v === 'string');
  if (!workspace) return [];
  const list = /^packages:\s*\n((?:[ \t]+-[^\n]*\n?)*)/m.exec(workspace)?.[1] ?? '';
  return [...list.matchAll(/^\s*-\s*['"]?([\w.*\/-]+)['"]?\s*$/gm)].map(m => m[1]!);
}

function included(patterns: string[], dir: string): boolean {
  if (!patterns.every(pattern => /^(?:[\w.-]+\/)*(?:[\w.-]+|\*)$/.test(pattern))) return false;
  return patterns.some(pattern => pattern === dir || (path.basename(pattern) === '*' && path.dirname(pattern) === path.dirname(dir)));
}

// Restrict YAML interpretation to pnpm importer dependency rows. Never scan
// the transitive packages/snapshots sections for a matching package name.
function pnpm(text: string, importer: string): Map<string, string> {
  const result = new Map<string, string>();
  const header = text.split(/^(?:packages|snapshots):/m, 1)[0]!;
  const grouped = /^importers:\s*$/m.test(header);
  let active = !grouped && importer === '.';
  let inGroup = false, name = '', inImporters = false;
  const offset = grouped ? 4 : 0;
  for (const line of header.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const match = /^ *['"]?([^'":]+)['"]?:\s*(.*)$/.exec(line);
    const key = match?.[1];
    let value = match?.[2] ?? '';
    if (grouped && !indent) {
      inImporters = key === 'importers';
      active = false;
    }
    if (grouped && indent === 2) {
      active = inImporters && key === importer;
      inGroup = false;
    }
    if (!active) continue;
    if (indent === offset) inGroup = !!key && groups.includes(key);
    if (!inGroup) continue;
    if (indent === offset + 2) {
      name = key ?? '';
      if (value.startsWith('{')) value = /(?:\{|,)\s*version:\s*([^,}]+)/.exec(value)?.[1] ?? '';
    } else if (indent !== offset + 4 || key !== 'version') continue;
    if (!libraries.includes(name) || !value) continue;
    const version = value.trim().replace(/^['"]|['"]$/g, '').split(/[(_]/)[0]!;
    result.set(name, result.has(name) ? '' : version);
  }
  return result;
}

function locked(text: string, lock: string, importer: string, pkg: ObjectMap): Map<string, string> {
  if (lock.endsWith('pnpm-lock.yaml')) return pnpm(text, importer);
  const result = new Map<string, string>();
  if (lock.endsWith('yarn.lock')) {
    let selectors: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (/^\S/.test(line)) selectors = line.replace(/:$/, '').split(',').map(s => s.trim().replace(/^"|"$/g, ''));
      const version = /^  version:? "?([^" ]+)"?$/.exec(line)?.[1];
      if (!version) continue;
      for (const name of libraries) {
        const spec = dependency(pkg, name);
        if (spec && (selectors.includes(name + '@' + spec) || selectors.includes(name + '@npm:' + spec))) {
          result.set(name, result.has(name) ? '' : version);
        }
      }
    }
    return result;
  }
  const data = json(text), entries = record(data.packages);
  if (importer !== '.' && !Object.hasOwn(entries, importer)) return result;
  for (const name of libraries) {
    const entry = data.packages ? folders(importer).map(dir => entries[path.join(dir, 'node_modules', name)]).find(Boolean)
      : record(data.dependencies)[name];
    const version = string(record(entry).version);
    if (version) result.set(name, version);
  }
  return result;
}

function versions(ctx: Analysis, dir: string, pkg: ObjectMap): VersionEvidence {
  const files = ctx.sources;
  const nearest = folders(dir).map(folder => locks.map(n => path.join(folder, n)).filter(n => files.has(n)))
    .find(matches => matches.length) ?? [];
  const result: VersionEvidence = { manifest: path.join(dir, manifest), locks: nearest, packages: {}, features29: 'unknown' };
  let values = new Map<string, string>();
  if (nearest.length === 1) {
    const lock = nearest[0]!, base = path.dirname(lock), importer = path.relative(base, dir) || '.';
    if (importer !== '.' && lock.endsWith('yarn.lock') &&
      !included(workspacePatterns(json(files.get(path.join(base, manifest)))), importer)) {
      result.issue = 'unverified_workspace';
    } else values = locked(files.get(lock)!, lock, importer, pkg);
  } else if (nearest.length > 1) result.issue = 'ambiguous_lock';
  for (const name of libraries) {
    const declared = dependency(pkg, name);
    if (declared === undefined && !['@mpxjs/core', '@mpxjs/webpack-plugin'].includes(name)) continue;
    const version = values.get(name) || (!nearest.length && declared && compatible(declared, declared) ? declared : undefined);
    const status = declared === '' ? 'conflict' : !declared || !version ? 'unknown' : !compatible(declared, version)
      ? 'conflict' : nearest.length ? 'locked' : 'declared';
    result.packages[name] = { declared, version, status };
  }
  const pair = Object.values(result.packages).slice(0, 2);
  if (pair.every(v => (v.status === 'locked' || v.status === 'declared') && v.version?.startsWith('2.'))) {
    if (pair.every(v => Number(v.version!.split('.')[1]) < 9)) result.features29 = 'legacy';
    if (pair.every(v => Number(v.version!.split('.')[1]) >= 9 && !v.version!.startsWith('2.9.0-'))) result.features29 = 'eligible';
  }
  return result;
}

type Role = 'script' | 'page' | 'component' | 'asset';
interface Rules {
  aliases: Map<string, string | null>;
  conditions?: string[];
  mini?: string[];
  normal?: string[];
  dynamicNpm?: boolean;
  native?: boolean;
  projectRoot?: string | null;
}

const field = (n: Ast | null | undefined, name: string) => n?.childForFieldName(name) ?? undefined;
const children = (n?: Ast) => n?.namedChildren.filter(c => c.type !== 'comment') ?? [];
const literal = (n?: Ast) => n?.type === 'string' && !n.text.includes('\\') ? n.text.slice(1, -1) : undefined;
const keyOf = (n: Ast) => literal(n) ?? (/^[\w$]+$/.test(n.text) ? n.text : undefined);

function settings(ctx: Analysis, dir: string): Rules {
  const result: Rules = { aliases: new Map() };
  for (const file of buildFiles) {
    const entry = path.join(dir, file);
    const code = ctx.sources.get(entry);
    if (!code) continue;
    const tree = getParser('javascript')?.parse(code);
    if (!tree) continue;
    try {
      const root = tree.rootNode;
      const bindings = new Map<string, Ast>();
      let config: Ast | undefined, hasPath = false, helper = false;
      for (const stmt of children(root)) {
        const expr = stmt.firstNamedChild;
        if (stmt.type === 'expression_statement' && field(expr, 'left')?.text === 'module.exports') config = field(expr, 'right');
        if (stmt.type === 'export_statement' && stmt.children.some(c => c.type === 'default')) config = field(stmt, 'value');
        if (stmt.type !== 'lexical_declaration' || stmt.firstChild?.type !== 'const') continue;
        for (const decl of children(stmt)) {
          const name = field(decl, 'name')?.text;
          const value = field(decl, 'value');
          if (!name || !value) continue;
          bindings.set(name, value);
          const call = value.text.replace(/\s+/g, '');
          if (name === 'path' && /^require\(['"](?:node:)?path['"]\)$/.test(call)) hasPath = true;
          if (/^\{\s*resolve\s*\}$/.test(name) && /^require\(['"].\/utils['"]\)$/.test(call)) {
            const src = ctx.sources.get(path.join(path.dirname(entry), 'utils.js')) ?? '';
            helper = /const\s+path\s*=\s*require\(['"](?:node:)?path['"]\)/.test(src)
              && /function\s+resolve\s*\(file\)\s*\{\s*return\s+path\.join\(__dirname,\s*['"]\.\.['"],\s*file\s*\|\|\s*['"]['"]\)\s*;?\s*\}/.test(src)
              && /module\.exports\s*=\s*\{[^}]*\bresolve\s*[,}]/.test(src);
          }
        }
      }
      if (!config || root.hasError) continue;
      const resolve = (n?: Ast) => n?.type === 'identifier' ? bindings.get(n.text) : n;
      const get = (node: Ast | undefined, key: string): Ast | undefined => {
        for (const part of children(resolve(node)).reverse()) {
          if (part.type === 'spread_element') return;
          if (keyOf(field(part, 'key') ?? part) === key) return resolve(field(part, 'value') ?? part);
        }
        return;
      };
      const location = (n?: Ast): string | undefined => {
        if (literal(n) !== undefined) return literal(n);
        const fn = field(n, 'function')?.text;
        const args = children(field(n, 'arguments'));
        if (helper && fn === 'resolve' && args.length === 1 && literal(args[0])) return './' + literal(args[0]);
        if (hasPath && (fn === 'path.resolve' || fn === 'path.join') && args[0]?.text === '__dirname') {
          const parts = args.slice(1).map(literal);
          if (parts.every((p): p is string => !!p && !path.isAbsolute(p))) return './' + path.join(path.dirname(file), ...parts);
        }
        return;
      };
      const array = (n?: Ast): string[] | undefined => {
        if (n?.type !== 'array') return;
        const values = children(n).map(literal);
        return values.every((v): v is string => v !== undefined) ? values : undefined;
      };
      const sourceConfig = config;
      config = exportedObject(root)?.config ?? config;
      if (field(config, 'body')) {
        const returns = config.descendantsOfType('return_statement');
        config = returns.length === 1 ? returns[0]!.firstNamedChild ?? undefined : undefined;
      }
      const webpack = file === 'vue.config.js' ? get(config, 'configureWebpack') : config;
      const resolution = get(webpack, 'resolve');
      if (resolution) result.conditions = array(get(resolution, 'conditionNames'));
      const plugin = get(get(get(config, 'pluginOptions'), 'mpx'), 'plugin');
      if (plugin) {
        const mini = get(plugin, 'miniNpmPackages'), normal = get(plugin, 'normalNpmPackages');
        result.mini = array(mini);
        result.normal = array(normal);
        const mutations = root.descendantsOfType('call_expression').some(call => {
          const receiver = field(field(call, 'function'), 'object')?.text;
          return !!receiver && [mini, normal].includes(bindings.get(receiver)) && bindings.has(receiver);
        });
        if ((mini && !result.mini) || (normal && !result.normal) || mutations) result.dynamicNpm = true;
        result.native = literal(get(plugin, 'resolveMode')) === 'native';
        const projectRoot = get(plugin, 'projectRoot');
        if (projectRoot) result.projectRoot = location(projectRoot) ?? null;
      }
      const aliases = new Map<string, string | null>();
      const read = (object?: Ast) => {
        for (const item of children(object)) {
          if (item.type === 'spread_element') {
            const spread = item.firstNamedChild?.text;
            const base = spread && /^(\w+)\.resolve\.alias$/.exec(spread)?.[1];
            if (base && bindings.has(base)) {
              const inherited = get(get(bindings.get(base), 'resolve'), 'alias');
              if (inherited && !children(inherited).some(c => c.type === 'spread_element')) read(inherited);
            } else {
              // A statically enumerable conditional overlay can only invalidate
              // its own keys. An opaque spread can replace every preceding key.
              const writes = sourceConfig.descendantsOfType('assignment_expression')
                .filter(n => field(n, 'left')?.text === spread) ?? [];
              if (writes.length && writes.every(n => field(n, 'right')?.type === 'object')) {
                for (const write of writes) for (const child of children(field(write, 'right'))) {
                  const key = field(child, 'key');
                  if (key && keyOf(key)) aliases.set(keyOf(key)!, null);
                }
              } else for (const key of aliases.keys()) aliases.set(key, null);
            }
            continue;
          }
          const key = field(item, 'key');
          const name = key && keyOf(key);
          if (name) aliases.set(name, location(field(item, 'value')) ?? null);
        }
      };
      read(get(resolution, 'alias'));
      const mutated = root.descendantsOfType('assignment_expression').some(n =>
        /^module\.exports\.|^\w+\.\w+/.test(field(n, 'left')?.text ?? '') && field(n, 'left')?.text !== 'module.exports');
      for (const [name, target] of aliases) {
        const conflict = result.aliases.has(name) && result.aliases.get(name) !== target;
        result.aliases.set(name, conflict || mutated || /\bchainWebpack\b/.test(code) ? null : target);
      }
    } finally { tree.delete(); }
  }
  return result;
}

function wildcard(pattern: string, input: string): string | undefined {
  const [prefix, suffix, extra] = pattern.split('*');
  if (extra !== undefined) return;
  if (suffix === undefined) return input === prefix ? '' : undefined;
  if (input.startsWith(prefix!) && input.endsWith(suffix) && input.length >= prefix!.length + suffix.length) {
    return input.slice(prefix!.length, input.length - suffix.length);
  }
  return;
}

function exported(exports: unknown, subpath: string, conditions?: string[]): string | undefined {
  let target = exports, part = '';
  const key = subpath ? './' + subpath : '.';
  const entries = record(exports);
  if (Object.keys(entries).some(name => name.startsWith('.'))) {
    const selection = Object.keys(entries).filter(p => wildcard(p, key) !== undefined)
      .sort((a, b) => Number(a.includes('*')) - Number(b.includes('*')) || b.length - a.length)[0];
    if (!selection) return;
    part = wildcard(selection, key)!;
    target = entries[selection];
  } else if (subpath) return;
  for (let depth = 0; depth < 12; depth++) {
    if (typeof target === 'string') {
      const result = target.replaceAll('*', () => part);
      return result.startsWith('./') && inside(result) ? result : undefined;
    }
    const branches = record(target);
    const branch = Object.keys(branches).find(k => k === 'default' || !conditions || conditions.includes(k));
    if (!branch || (branch !== 'default' && (!conditions || conditions.includes('...')))) return;
    target = branches[branch];
  }
  return;
}

export class PackageResolver {
  private readonly packages = new Map<string, ObjectMap>();
  private readonly builds = new Map<string, Rules>();
  private readonly options = new Map<string, ObjectMap>();
  private readonly snapshots: Record<string, string>;

  constructor(private readonly ctx: Analysis) {
    for (const [file, contents] of ctx.sources) {
      if (!inside(file)) continue;
      if (path.basename(file) === manifest) this.packages.set(path.dirname(file), json(contents));
      if (configs.includes(path.basename(file))) {
        const errors: ParseError[] = [];
        const parsed = parse(contents, errors, { allowTrailingComma: true });
        if (!errors.length) this.options.set(file, record(record(parsed).compilerOptions));
      }
    }
    this.snapshots = ctx.profile.dependencySnapshots ?? {};
    for (const [name, dir] of Object.entries(this.snapshots)) {
      if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || typeof dir !== 'string' || !inside(dir) || path.normalize(dir) !== dir ||
          dir === '.' || this.packages.get(dir)?.name !== name) throw new Error('Invalid Mpx dependency snapshot: ' + name);
    }
  }

  owner(from: string): string {
    return folders(path.dirname(from)).find(dir => this.packages.has(dir)) ?? '.';
  }

  describe(): void {
    const owners = this.ctx.profile.entry && new Set([...this.ctx.units.values()].map(unit => this.owner(unit.path)));
    for (const [dir, pkg] of this.packages) {
      if (owners && !owners.has(dir)) continue;
      const file = path.join(dir, manifest);
      const site = { path: file, line: 1, column: 0 };
      const unit: Unit = { path: file, source: this.ctx.sources.get(file)!, script: '', template: '', config: '', configJS: false,
        mount: '', members: new Map(), imports: new Map(), components: new Map() };
      const evidence = versions(this.ctx, dir, pkg);
      const id = this.ctx.bind(unit, '@mpx:versions', 'package', site);
      const binding = this.ctx.bindings.get(id)!;
      const aliases = this.rules(dir).aliases;
      if (aliases.size) evidence.aliases = Object.fromEntries(aliases);
      binding.versions = evidence;
      if (evidence.issue) this.ctx.issue(evidence.issue, site);
      if (Object.values(evidence.packages).some(p => p.status === 'conflict')) this.ctx.issue('version_conflict', site);
    }
  }

  private rules(dir: string): Rules {
    if (!this.builds.has(dir)) this.builds.set(dir, settings(this.ctx, dir));
    return this.builds.get(dir)!;
  }

  private paths(from: string, request: string): string[] | undefined {
    for (const dir of folders(path.dirname(from))) {
      const options = configs.map(file => this.options.get(path.join(dir, file))).find(Boolean);
      if (!options) continue;
      const paths = record(options.paths);
      const pattern = Object.keys(paths).filter(k => wildcard(k, request) !== undefined)
        .sort((a, b) => Number(a.includes('*')) - Number(b.includes('*')) || b.length - a.length)[0];
      if (!pattern) return;
      const entries = paths[pattern];
      if (!Array.isArray(entries)) return [];
      const part = wildcard(pattern, request)!;
      return entries.filter(v => typeof v === 'string' && !path.isAbsolute(v))
        .map(v => path.join(dir, string(options.baseUrl) ?? '.', v.replace('*', () => part))).filter(inside);
    }
    return;
  }

  private workspace(dir: string, name: string): string | undefined {
    for (const root of folders(dir)) {
      const patterns = workspacePatterns(this.packages.get(root) ?? {}, this.ctx.sources.get(path.join(root, 'pnpm-workspace.yaml')));
      if (!patterns.length) continue;
      if (dir !== root && !included(patterns, path.relative(root, dir))) return;
      const matches = [...this.packages].filter(([owner, pkg]) => pkg.name === name && owner !== root &&
        inside(path.relative(root, owner)) && included(patterns, path.relative(root, owner)));
      return matches.length === 1 ? matches[0]![0] : undefined;
    }
    return;
  }

  // undefined: no package rule applies; []: unresolved by evidence, so a
  // same-named relative file must not stand in for a package or an alias.
  bases(from: string, raw: string, role: Role): string[] | undefined {
    if (raw.startsWith('.')) return;
    const dir = this.owner(from);
    const rules = this.rules(dir);
    const reject = (reason: string, declared?: string): string[] => {
      const site = { path: from, line: 1, column: 0, request: raw, declared, external: declared !== undefined };
      this.ctx.issue(reason, site);
      return [];
    };
    if (raw.startsWith('/')) {
      if (rules.projectRoot === undefined) return;
      if (!rules.projectRoot || !inside(rules.projectRoot) || !inside(raw.slice(1))) return reject('invalid_project_root');
      return [path.join(dir, rules.projectRoot, raw.slice(1))];
    }
    if (!inside(raw)) return reject('invalid_package_path');
    if (rules.native && role !== 'script' && !raw.startsWith('~')) return [path.join(path.dirname(from), raw)];
    let request = raw.replace(/^~/, '');
    const ts = role === 'script' ? this.paths(from, request) : undefined;
    const key = [...rules.aliases.keys()].filter(k => k.endsWith('$') ? request === k.slice(0, -1)
      : request === k || request.startsWith(k + '/')).sort((a, b) => b.length - a.length)[0];
    if (key) {
      const alias = rules.aliases.get(key);
      if (!alias || !inside(alias)) return reject('unresolved_alias');
      request = alias + request.slice(key.replace(/\$$/, '').length);
      if (alias.startsWith('.')) {
        const file = path.join(dir, request);
        if (ts && !ts.includes(file)) {
          const first = (p: string) => [p, p + '.ts', p + '.js', p + '/index.ts', p + '/index.js']
            .find(f => this.ctx.sources.has(f));
          const target = first(file);
          if (!target || !ts.some(p => first(p) === target)) return reject('conflicting_alias');
        }
        return [file];
      }
      if (ts?.length) return reject('conflicting_alias');
    } else if (ts?.length) return ts;

    const pieces = request.split('/');
    const name = pieces.splice(0, request.startsWith('@') ? 2 : 1).join('/');
    const subpath = pieces.join('/');
    const pkg = this.packages.get(dir) ?? {};
    let spec = dependency(pkg, name, true);
    const snapshot = Object.hasOwn(this.snapshots, name) ? this.snapshots[name] : undefined;
    if (spec === undefined) {
      if (snapshot || (role !== 'script' && name && this.workspace(dir, name))) return reject('undeclared_dependency');
      return key ? reject('external_alias') : undefined;
    }
    const root = this.packages.get('.') ?? {};
    if (snapshot) spec = overridden(root, name, spec);
    if (!spec) return reject('conflicting_dependency', spec);
    if (pieces.some(p => !p || p === '.' || p.includes('*'))) return reject('unsupported_subpath', spec);
    const workspace = spec.startsWith('workspace:');
    const target = workspace ? this.workspace(dir, name) : snapshot;
    if (!target) return role === 'script' ? [] : reject(workspace ? 'unknown_workspace_target' : 'missing_snapshot', spec);
    const meta = this.packages.get(target)!;
    const version = string(meta.version) ?? '';
    if (snapshot && !workspace && Object.values(this.snapshots).includes(dir) &&
      Object.hasOwn(record(pkg.devDependencies), name) && !['dependencies', 'optionalDependencies', 'peerDependencies']
        .some(group => Object.hasOwn(record(pkg[group]), name))) {
      const host = string(record(root.dependencies)[name]);
      if (!host || !compatible(host, version)) return reject('development_only', spec);
    }
    const range = spec.replace(/^workspace:/, '');
    if (!(workspace && ['*', '^', '~'].includes(range)) && !compatible(range, version)) return reject('version_mismatch', spec);
    let entry: string | undefined;
    if (meta.exports !== undefined) {
      entry = exported(meta.exports, subpath, rules.conditions);
      if (!entry) return reject('unresolved_package_export', spec);
    } else {
      entry = subpath || string(meta.main) || 'index';
      if (role !== 'script' && rules.dynamicNpm) return reject('dynamic_npm_directory', spec);
      if (role !== 'script' && !rules.normal?.includes(name)) {
        const native = meta.miniprogram ?? (rules.mini?.includes(name) ? 'miniprogram_dist' : undefined);
        if (native !== undefined) {
          if (typeof native !== 'string' || !native || !inside(native)) return reject('invalid_miniprogram_root', spec);
          entry = path.join(native, subpath || 'index');
        }
      }
    }
    if (!inside(entry)) return reject('invalid_package_path', spec);
    return [path.join(target, entry)];
  }
}
