import { posix as path } from 'path';
import picomatch from 'picomatch';
import type { Node } from 'web-tree-sitter';
import { sfcMarkupElements } from '../extraction/sfc-script';
import { makeLineAt } from '../resolution/synth-utils';
import { addAsset } from './assets';
import { argsOf, children, field, member, string } from './static-calls';
import { classNames, expression, scan, templateSites } from './template';
import type { Analysis, Site, Unit } from './types';

function auxiliary(file: string, source = ''): Unit {
  return { path: file, source, script: source, template: '', config: '', configJS: false, mount: '',
    members: new Map(), components: new Map(), imports: new Map() };
}

function fileKey(ctx: Analysis, file: string) {
  return ctx.bind(auxiliary(file), '$file', 'file', { path: file, line: 1, column: 0 });
}

function positions(file: string, source: string) {
  const line = makeLineAt(source, 1);
  return (i: number) => ({ path: file, line: line(i), column: i - source.lastIndexOf('\n', i - 1) - 1 });
}

type Locate = (offset: number) => Site;
type Token = { name: string; site: Site };
interface Sheet {
  imports: string[];
  classes: Token[];
  variables: Token[];
  reads: Token[];
}

function importStyle(ctx: Analysis, src: string, spec: string, lang: string, site: Site) {
  const raw = spec.split(/[?#]/)[0]!;
  if (!raw || /^(?:\/\/|[a-z]+:)/i.test(raw)) return;
  const extensions = ['css', 'less', 'scss', 'sass', 'styl', 'stylus', 'wxss', 'ttss', 'acss', 'qss'];
  const choices = path.extname(raw) ? [raw] : [...new Set([lang, ...extensions])].map(ext => raw + '.' + ext);
  for (const choice of choices) {
    const target = ctx.resolve(site.path, choice, 'asset');
    if (!target || !extensions.includes(path.extname(target).slice(1))) continue;
    ctx.link(src, fileKey(ctx, target), 'style', site);
    return target;
  }
  ctx.issue('unresolved_style', site);
  return;
}

// Consume urls, strings and comments in source order. Masking preserves offsets and
// stops declarations in quoted content from becoming selectors or variable reads.
function sheet(ctx: Analysis, src: string, body: string, lang: string, at: Locate): Sheet {
  const result: Sheet = { imports: [], classes: [], variables: [], reads: [] };
  const resources = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:(@(?:import|require|use|forward)\b\s*(?:\([^)]*\)\s*)?)(?:url\(\s*)?|\burl\(\s*)(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;)'"]+))/gi;
  const visible = body.replace(resources, (match, directive, double, single, bare, offset) => {
    const spec = double ?? single ?? bare;
    if (spec) {
      const site = at(offset + match.lastIndexOf(spec));
      if (directive) {
        const target = importStyle(ctx, src, spec, lang, site);
        if (target) result.imports.push(target);
      } else addAsset(ctx, spec, site, src);
    }
    return ' '.repeat(match.length);
  });
  for (const header of visible.matchAll(/(?:^|(?<=[{};]))[^{};]+(?=\{)/g)) {
    if (header[0].trimStart().startsWith('@')) continue;
    const selectors = header[0].replace(/\[[^\]]*\]/g, s => ' '.repeat(s.length));
    for (const m of selectors.matchAll(/(?<!\\)\.([A-Za-z_-][\w-]*)(?![\w\\-])/g)) {
      result.classes.push({ name: m[1]!, site: at(header.index + m.index + 1) });
    }
  }
  for (const m of visible.matchAll(/var\(\s*(--[\w-]+)|((?:--|[$@])[\w-]+)\s*(:)?/g)) {
    const name = m[1] ?? m[2]!;
    if (!m[3] && m[2]?.startsWith('--')) continue;
    const token = { name, site: at(m.index + m[0].indexOf(name)) };
    (m[3] ? result.variables : result.reads).push(token);
  }
  return result;
}

interface Uno {
  root: string;
  scanConfig: string;
  shortcuts: Map<string, () => string>;
  match(file: string): string | undefined;
}

function key(pair: Node) {
  const k = field(pair, 'key');
  return k?.type === 'property_identifier' ? k.text : string(k);
}

// A computed key or spread can replace an earlier member, including scan exclusions.
function plain(node: Node | null): node is Node {
  if (node?.type !== 'object') return false;
  const keys = children(node).map(key);
  return !keys.includes(undefined) && new Set(keys).size === keys.length;
}

function exported(root: Node) {
  if (root.hasError) return;
  const values: Node[] = [];
  for (const stmt of children(root)) {
    const first = stmt.firstNamedChild;
    if (first?.type === 'assignment_expression' && /^(?:module\.exports\.|module\.exports\[|exports[.\[])/.test(field(first, 'left')?.text ?? '')) return;
    if (stmt.type === 'export_statement' && /^export\s+default\b/.test(stmt.text) && first) values.push(first);
    if (first?.type === 'assignment_expression' && field(first, 'left')?.text === 'module.exports') {
      const value = field(first, 'right');
      if (value) values.push(value);
    }
  }
  return values.length === 1 ? values[0] : undefined;
}

function plugin(root: Node, options: Node) {
  const vue = member(member(member(options, 'pluginOptions'), 'mpx'), 'unocss');
  if (vue) return vue;
  const plugins = member(options, 'plugins');
  if (plugins?.type !== 'array') return;
  const names = new Set<string>();
  for (const stmt of children(root)) {
    if (stmt.type === 'import_statement' && string(field(stmt, 'source')) === '@mpxjs/unocss-plugin') {
      const id = stmt.firstNamedChild?.firstNamedChild;
      if (id?.type === 'identifier') names.add(id.text);
    }
    if (stmt.type !== 'lexical_declaration' || !stmt.text.startsWith('const ')) continue;
    for (const decl of children(stmt)) {
      const call = field(decl, 'value');
      const id = field(decl, 'name');
      if (call?.type === 'call_expression' && field(call, 'function')?.text === 'require'
        && string(argsOf(call)[0] ?? null) === '@mpxjs/unocss-plugin' && id?.type === 'identifier') names.add(id.text);
    }
  }
  const uses = children(plugins).filter(n => n.type === 'new_expression' && names.has(field(n, 'constructor')?.text ?? ''));
  if (uses.length === 1) return argsOf(uses[0]!)[0] ?? true;
  return;
}

function globs(node: Node | null, fallback: string[]) {
  if (!node) return fallback;
  const list = node.type === 'array' ? children(node) : [node];
  const patterns = list.map(string);
  return patterns.every((s): s is string => !!s && s.length <= 1024 && !/^[!/]|[{}()\\]/.test(s))
    ? patterns.map(s => path.normalize(s)) : undefined;
}

function shortcuts(ctx: Analysis, unit: Unit, options: Node | undefined, target: Uno['shortcuts']) {
  if (!options || !plain(options)) return;
  const shortcuts = member(options, 'shortcuts');
  if (!shortcuts) return;
  const groups = shortcuts.type === 'array' ? children(shortcuts) : [shortcuts];
  if (!groups.every(plain)) return;
  const pairs = groups.flatMap(children);
  if (new Set(pairs.map(key)).size !== pairs.length || pairs.some(p => field(p, 'value')?.type !== 'string')) return;
  for (const pair of pairs) {
    const name = key(pair)!;
    if (!name || /\s/.test(name)) continue;
    const site = { path: unit.path, line: pair.startPosition.row + 1, column: pair.startPosition.column };
    // The config can include thousands of shortcuts. Only materialize the
    // ones actually matched by an active token within the configured scope.
    target.set(name, () => {
      const id = ctx.bind(unit, '@uno:' + name, 'uno_shortcut', site);
      Object.assign(ctx.bindings.get(id)!, { name, owner: unit.path });
      return id;
    });
  }
}

function readUno(ctx: Analysis, file: string) {
  let result: Uno | undefined;
  const unit = ctx.units.get(file) ?? auxiliary(file, ctx.sources.get(file));
  ctx.parse(unit, tree => {
    const opts = exported(tree);
    if (!opts || !plain(opts)) return;
    const enable = plugin(tree, opts);
    if (!enable || enable !== true && enable.type === 'false') return;
    const invalid = () => ctx.issue('unresolved_uno_config', { path: file, line: opts.startPosition.row + 1, column: 0 });
    const options = enable === true || enable.type === 'true' ? null : enable;
    const scan = member(options, 'scan');
    if ((options && !plain(options)) || (scan && !plain(scan))) return invalid();
    const dir = path.dirname(file);
    const base = member(options, 'root');
    const config = member(options, 'config');
    if (member(options, 'configFiles')) return invalid();
    const relative = base && base.text !== 'process.cwd()' ? string(base) : '.';
    const custom = config ? string(config) : undefined;
    const include = globs(member(scan, 'include'), scan ? [] : ['src/**/*']);
    const exclude = globs(member(scan, 'exclude'), []);
    if (!include || !exclude || !relative || (config && config.type !== 'object' && !custom)
      || [relative, custom].some(s => s && /^(?:\/|[A-Za-z]+:)|(?:^|\/)\.\.(?:\/|$)|\\/.test(s))) return invalid();
    const root = path.join(dir, relative);
    const rules: Uno['shortcuts'] = new Map();
    if (config?.type === 'object') shortcuts(ctx, unit, config, rules);
    else {
      const defaults = ['uno', 'unocss'].flatMap(prefix => ['js', 'ts', 'mjs', 'mts', 'cjs', 'cts'].map(ext => prefix + '.config.' + ext));
      const configs = (custom ? [custom] : defaults).map(name => path.join(root, name)).filter(name => ctx.sources.has(name));
      if (!configs.length && !custom) return;
      if (configs.length !== 1) return invalid();
      const name = configs[0]!;
      const module = ctx.units.get(name) ?? auxiliary(name, ctx.sources.get(name));
      ctx.parse(module, root => {
        let value = exported(root);
        if (value?.type === 'call_expression' && field(value, 'function')?.text === 'defineConfig' && argsOf(value).length === 1
          && children(root).some(n => /^(?:import\s*\{\s*defineConfig\s*,?\s*\}\s*from\s*['"]unocss['"]|const\s*\{\s*defineConfig\s*,?\s*\}\s*=\s*require\(\s*['"]unocss['"]\s*\))\s*;?$/.test(n.text))) {
          value = argsOf(value)[0];
        }
        shortcuts(ctx, module, value, rules);
      });
    }
    if (!rules.size) return invalid();
    try {
      const denied = picomatch(exclude);
      const patterns = include.map(pattern => ({ pattern, test: picomatch(pattern) }));
      result = { root, scanConfig: file, shortcuts: rules, match(file) {
        const local = path.relative(root, file);
        if (!local.startsWith('../') && !denied(local)) return patterns.length ? patterns.find(p => p.test(local))?.pattern : '';
        return;
      } };
    } catch { invalid(); }
  });
  return result;
}

function unoForProject(ctx: Analysis, cache: Map<string, Uno | undefined>, file: string) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const configs = ['vue.config.js', 'webpack.config.js', 'vue.config.ts', 'webpack.config.ts']
      .map(name => path.join(dir, name)).filter(name => ctx.sources.has(name));
    if (configs.length === 1) {
      const config = configs[0]!;
      if (!cache.has(config)) cache.set(config, readUno(ctx, config));
      return cache.get(config);
    }
    if (configs.length || dir === '.' || ctx.sources.has(path.join(dir, 'package.json'))) return;
  }
}

// Parse only whole class tokens. For "bg-{{color}}" the prefix isn't a class.
function classTokens(value: string, at: Locate, use: (name: string, site: Site, expr?: string) => void,
  unknown?: (site: Site, expression: string) => void) {
  const masked = value.replace(/\{\{([\s\S]*?)\}\}(?!\})/g, (text, expr, offset) => {
    const whole = !/\S/.test(value[offset - 1] ?? '') && !/\S/.test(value[offset + text.length] ?? '');
    const names = whole && expression('(' + expr + ')', classNames);
    if (!names || names.classIncomplete) unknown?.(at(offset + 2), expr);
    if (names) for (const name of names.classCandidates) use(name, at(offset + 2), expr);
    return '\0'.repeat(text.length);
  });
  for (const token of masked.matchAll(/\S+/g)) {
    if (!token[0].includes('\0') && !token[0].includes('{{')) use(token[0], at(token.index));
  }
}

function external(ctx: Analysis, owner: string, name: string) {
  const key = owner.slice(0, -'#$component'.length) + '#@external:' + name;
  const binding = ctx.bindings.get(key);
  if (binding?.kind !== 'external_class') return;
  binding.owner = ctx.bindings.get(owner)?.path;
  return key;
}

function connectOwner(ctx: Analysis, unit: Unit, owner: string, native: string | undefined,
  cache: Map<string, Sheet>, uno: Uno | undefined, fragments: Set<string>) {
  type Declaration = Token & { scoped: boolean };
  const classes = new Map<string, Declaration[]>(), variables = new Map<string, Declaration[]>();
  const reads: Token[] = [];
  const queue: { file: string; scoped: boolean }[] = [];
  if (native) queue.push({ file: native, scoped: false });

  function collect(sheet: Sheet, scoped: boolean) {
    for (const file of sheet.imports) queue.push({ file, scoped });
    reads.push(...sheet.reads);
    function declare({ name, site }: Token, table: Map<string, Declaration[]>) {
      if (!table.has(name)) table.set(name, []);
      table.get(name)!.push({ name, site, scoped });
    }
    for (const token of sheet.classes) declare(token, classes);
    for (const token of sheet.variables) declare(token, variables);
  }

  if (unit.path.endsWith('.mpx') && unit.source.includes('<style')) {
    const at = positions(unit.path, unit.source);
    for (const block of sfcMarkupElements(unit.source, 'svelte')) {
      if (block.tag !== 'style') continue;
      const attrs = new Map<string, string>();
      for (const m of block.attrs.matchAll(/([-\w]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g)) {
        attrs.set(m[1]!, m[2] ?? m[3] ?? '');
      }
      if ((attrs.has('mode') && attrs.get('mode') !== ctx.profile.mode)
        || (attrs.has('env') && attrs.get('env') !== ctx.profile.env)) continue;
      const scoped = attrs.has('scoped');
      const lang = attrs.get('lang') ?? 'css';
      const spec = attrs.get('src');
      if (spec) {
        const file = importStyle(ctx, owner, spec, lang, at(block.index + 6 + block.attrs.indexOf(spec)));
        if (file) queue.push({ file, scoped });
      } else if (block.content) collect(sheet(ctx, owner, block.content, lang, i => at(block.contentIndex! + i)), scoped);
    }
  }
  // Parse physical resources once. Declaration identity also includes the consuming
  // component and its scoped flag, even when multiple owners share a sheet.
  const visited = new Set<string>();
  for (const { file, scoped } of queue) {
    const key = scoped + ':' + file;
    if (visited.has(key)) continue;
    visited.add(key);
    if (!cache.has(file)) {
      const source = ctx.sources.get(file)!;
      cache.set(file, sheet(ctx, fileKey(ctx, file), source, path.extname(file).slice(1), positions(file, source)));
    }
    collect(cache.get(file)!, scoped);
  }

  let remaining = 1024, warned = false;
  function group(src: string, declarations: Declaration[], kind: string, site: Site, usage?: string) {
    if (declarations.length > remaining) {
      if (!warned) ctx.issue('style_candidate_limit', site);
      warned = true;
      return;
    }
    remaining -= declarations.length;
    const evidence = { ...site, candidate: true };
    const role = kind === 'style_var' ? kind : 'style_class';
    for (const { name, site: loc, scoped } of declarations) {
      const dst = ctx.bind(unit, ['@' + role, name, loc.path, loc.line, loc.column, Number(scoped)].join(':'), role, loc);
      Object.assign(ctx.bindings.get(dst)!, { name, scoped, owner: unit.path });
      ctx.link(src, dst, kind, evidence, usage);
    }
  }

  const pending = [unit];
  for (const current of pending) {
    const file = current.templatePath ?? current.path;
    const pattern = uno?.match(file);
    const source = current === unit ? owner : fileKey(ctx, file);
    const at = templateSites(current);
    for (const tag of scan(ctx, current)) {
      if (uno && (tag.name === 'include' || tag.name === 'import')) {
        const spec = tag.attrs.find(a => a.name === 'src')?.value;
        const path = spec && ctx.resolve(file, spec, 'asset');
        const id = uno.scanConfig + ':' + path;
        if (path && /\.(?:wxml|axml|swan|ttml|qml|xml|html?|tpl)$/i.test(path) && !fragments.has(id)) {
          fragments.add(id);
          pending.push({ ...auxiliary(path), template: ctx.sources.get(path)! });
        }
      }
      const local = current === unit && !tag.definition;
      const child = tag.child?.members.get('$component');
      for (const a of tag.attrs) {
        const locate = (i: number) => at(a.offset + i);
        if (local && a.name === 'style' && !a.value.includes('{{')) {
          reads.push(...sheet(ctx, owner, a.value, 'css', locate).reads);
        } else if (a.name === 'class' || a.name === 'wx:class') {
          const css = local && a.name === 'class' && !a.value.includes('{{');
          if (pattern === undefined && !css) continue;
          classTokens(a.value, locate, (name, site, expression) => {
            const evidence = { ...site, expression, directive: a.name };
            if (css) {
              const ext = external(ctx, owner, name);
              group(owner, classes.get(name) ?? [], 'style_class', evidence);
              if (ext) ctx.link(owner, ext, 'style_class', evidence);
            }
            const shortcut = uno?.shortcuts.get(name);
            if (uno && pattern !== undefined && shortcut) {
              const info = { ...evidence, root: uno.root, scanConfig: uno.scanConfig, pattern, candidate: true };
              ctx.link(source, shortcut(), 'uno_shortcut', info);
            }
          }, (site, expression) => {
            const evidence = { ...site, expression };
            ctx.issue('dynamic_uno_class', evidence);
          });
        } else if (local && child) {
          const ext = external(ctx, child, a.name);
          if (!ext) continue;
          if (a.value.includes('{{')) ctx.issue('dynamic_external_class', locate(0));
          else classTokens(a.value, locate, (name, site) =>
            group(ext, classes.get(name) ?? [], 'external_class', site, tag.usage));
        }
      }
    }
  }
  for (const read of reads) group(owner, variables.get(read.name) ?? [], 'style_var', read.site);
}

export function connectStyles(ctx: Analysis) {
  const native = new Map(ctx.edges.filter(e => e.kind === 'style').map(e => [e.src, e.dst.slice(0, -'#$file'.length)]));
  const sheets = new Map<string, Sheet>();
  const configs = new Map<string, Uno | undefined>();
  const fragments = new Set<string>();
  for (const unit of ctx.units.values()) {
    const owner = unit.members.get('$component');
    if (owner) connectOwner(ctx, unit, owner, native.get(owner), sheets, unoForProject(ctx, configs, unit.path), fragments);
  }
}
