import { posix as path } from 'path';
import { parse, type ParseError } from 'jsonc-parser';
import type { Node as Ast } from 'web-tree-sitter';
import { getParser } from '../extraction/grammars';
import { exportedObject } from './build';
import type { Analysis } from './types';

type ObjectMap = Record<string, unknown>;
const groups = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const configs = ['tsconfig.json', 'jsconfig.json'];
const buildFiles = ['webpack.config.js', 'webpack.config.cjs', 'build/webpack.base.conf.js', 'vue.config.js', 'mpx.config.js'];
const manifest = 'package.json';
const inside = (file: string) => !path.isAbsolute(file) && !/(?:^|\/)(?:\.\.|node_modules)(?:\/|$)|[:\\\0]/.test(file);
const folders = (dir: string) => {
  const result = [dir];
  while (dir !== '.' && path.dirname(dir) !== dir) result.push(dir = path.dirname(dir));
  return result;
};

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

function dependency(pkg: ObjectMap, name: string): string | undefined {
  const versions = new Set(groups.map(group => string(record(pkg[group])[name])).filter(Boolean));
  return versions.size > 1 ? '' : [...versions][0];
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
  constructor(private readonly ctx: Analysis) {
    for (const file of ctx.sources.keys()) {
      if (!inside(file)) continue;
      if (path.basename(file) === manifest) this.packages.set(path.dirname(file), json(ctx.sources.get(file)));
      if (configs.includes(path.basename(file))) {
        const errors: ParseError[] = [];
        const parsed = parse(ctx.sources.get(file)!, errors, { allowTrailingComma: true });
        if (!errors.length) this.options.set(file, record(record(parsed).compilerOptions));
      }
    }
  }

  private owner(from: string): string {
    return folders(path.dirname(from)).find(dir => this.packages.has(dir)) ?? '.';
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
    const spec = dependency(pkg, name);
    if (spec === undefined) {
      if (role !== 'script' && name && this.workspace(dir, name)) return reject('undeclared_dependency');
      return key ? reject('external_alias') : undefined;
    }
    if (!spec) return reject('conflicting_dependency', spec);
    if (pieces.some(p => !p || p === '.' || p.includes('*'))) return reject('unsupported_subpath', spec);
    let target: string;
    if (spec.startsWith('file:')) {
      // A directory dependency is relative to the declaring manifest. Only
      // consider packages already indexed inside this project.
      const local = spec.slice(5);
      if (!local || path.isAbsolute(local) || /[:\\\0%?#]/.test(local)) return reject('invalid_package_path', spec);
      target = path.join(dir, local).replace(/\/$/, '');
      if (!inside(target)) return reject('invalid_package_path', spec);
      if (this.packages.get(target)?.name !== name) return reject('unknown_local_package', spec);
    } else {
      const owner = this.workspace(dir, name);
      if (!owner) return role === 'script' ? [] : reject('unknown_workspace_target', spec);
      target = owner;
      const version = string(this.packages.get(target)!.version) ?? '';
      const range = spec.replace(/^workspace:/, '');
      const unpinned = spec.startsWith('workspace:') && ['*', '^', '~'].includes(range);
      if (!unpinned && !compatible(range, version)) return reject('version_mismatch', spec);
    }
    const meta = this.packages.get(target)!;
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
