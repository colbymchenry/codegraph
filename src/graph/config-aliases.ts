/**
 * The import aliases a bundler, test runner or manifest sets, read from the text
 * of its config. The config is code and is never run: what can't be read as a
 * fixed path (a condition, a value from another module) is left out, so an
 * import through it is not checked rather than checked wrongly.
 */
import * as path from 'path';
import type { AliasPattern } from '../resolution/path-aliases';

const TOOLS =
  'electron\\.vite|vite|vitest|webpack|rollup|rolldown|rspack|rsbuild|farm|nuxt|astro|svelte|vue|craco|babel|next|metro|jest';
const TOOL_CONFIG = new RegExp(
  `^(?:(?:${TOOLS})\\.(?:[\\w-]+\\.)*conf(?:ig)?(?:\\.[\\w-]+)*\\.(?:[cm]?[jt]s|json)` +
    '|webpack[\\w.-]*\\.[cm]?[jt]s|gatsby-node\\.[cm]?[jt]s|config-overrides\\.js|\\.babelrc(?:\\.json|\\.[cm]?js)?)$',
);
/** Folders a project keeps its build scripts in: the config there is for the one above. */
const CONFIG_FOLDERS = new Set(['build', 'config', 'configs', 'webpack', 'scripts', '.storybook', '.config']);

/** The folder whose files the config at `file` is for, or null when it is no config. */
export function configuredFolder(file: string): string | null {
  if (!TOOL_CONFIG.test(path.posix.basename(file))) return null;
  const folder = path.posix.dirname(file);
  return CONFIG_FOLDERS.has(path.posix.basename(folder)) ? path.posix.dirname(folder) : folder;
}

/** Aliases of the config at `file`, their targets relative to the top of the tree. */
export function toolAliases(file: string, text: string): AliasPattern[] {
  const project = configuredFolder(file);
  if (project === null) return [];
  const out = new ConfigReader(tokenize(text), path.posix.dirname(file), project).read();
  if (path.posix.basename(file).startsWith('nuxt.')) {
    // Nuxt's own, whatever the config says: the source folder, then the project's.
    const source = ['app', 'src', '.'].map((f) => path.posix.join(project, f));
    for (const key of ['@', '~']) out.push(...aliasPatterns(key, source));
    for (const key of ['@@', '~~']) out.push(...aliasPatterns(key, [project]));
  }
  return out;
}

/** Subpath imports (`"imports": { "#lib/*": "./src/*" }`) of the manifest in `folder`. */
export function manifestAliases(folder: string, manifest: unknown): AliasPattern[] {
  const imports = (manifest as { imports?: unknown } | null)?.imports;
  if (!imports || typeof imports !== 'object') return [];
  const strings = (v: unknown): string[] =>
    typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];
  return Object.entries(imports).flatMap(([key, value]) => {
    const targets = strings(value).filter((t) => t.startsWith('./'));
    return targets.length > 0 ? aliasPatterns(key, targets.map((t) => path.posix.join(folder, t)), true) : [];
  });
}

/**
 * `key` and what is under it. `exact` is for keys where only a `*` says that
 * there is anything under it.
 */
export function aliasPatterns(key: string, targets: readonly string[], exact = false): AliasPattern[] {
  const star = key.indexOf('*');
  if (star >= 0) {
    return [{ prefix: key.slice(0, star), suffix: key.slice(star + 1), hasWildcard: true, replacements: [...targets] }];
  }
  const whole = { prefix: key.replace(/\$$/, ''), suffix: '', hasWildcard: false, replacements: [...targets] };
  if (exact || key.endsWith('$')) return [whole];
  const isFolder = key === '' || key.endsWith('/');
  const under = {
    prefix: isFolder ? key : `${key}/`,
    suffix: '',
    hasWildcard: true,
    replacements: targets.map((t) => `${t.replace(/\/$/, '')}/*`),
  };
  return isFolder ? [under] : [whole, under];
}

interface Token {
  type: 'string' | 'name' | 'regex' | 'sign';
  text: string;
  /** First on its line. */
  first: boolean;
}

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let first = true;
  const add = (type: Token['type'], value: string): void => {
    out.push({ type, text: value, first });
    first = false;
  };
  const after = (mark: string, from: number): number => {
    const at = text.indexOf(mark, from);
    return at < 0 ? text.length : at + mark.length;
  };
  for (let i = 0; i < text.length; ) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      if (ch === '\n') first = true;
      i += 1;
    } else if (text.startsWith('//', i)) {
      i = after('\n', i);
      first = true;
    } else if (text.startsWith('/*', i)) {
      i = after('*/', i + 2);
    } else if (ch === '"' || ch === "'" || ch === '`') {
      let value = '';
      i += 1;
      while (i < text.length && text[i] !== ch) {
        if (text[i] === '\\') {
          value += text[i + 1] ?? '';
          i += 2;
        } else if (ch === '`' && text.startsWith('${', i)) {
          // Its pieces in order, as `+` would give them.
          if (value) add('string', value);
          value = '';
          const end = after('}', i);
          for (const t of tokenize(text.slice(i + 2, end - 1))) add(t.type, t.text);
          i = end;
        } else {
          value += text[i];
          i += 1;
        }
      }
      i += 1;
      if (value || ch !== '`') add('string', value);
    } else if (/[A-Za-z_$]/.test(ch)) {
      const name = /^[\w$]+/.exec(text.slice(i, i + 200))![0];
      add('name', name);
      i += name.length;
    } else {
      const previous = out[out.length - 1];
      const mayBeRegex = ch === '/' && (!previous || (previous.type === 'sign' && !/^[)\]]$/.test(previous.text)));
      const regex = mayBeRegex ? /^\/((?:\\.|\[(?:\\.|[^\]\n\\])*\]|[^/\n\\[])+)\/[a-z]*/.exec(text.slice(i, i + 500)) : null;
      const sign = text.startsWith('=>', i) ? '=>' : ch;
      if (regex) add('regex', regex[1]!);
      else add('sign', sign);
      i += regex ? regex[0].length : sign.length;
    }
  }
  return out;
}

const OPEN = new Set(['(', '[', '{']);
const CLOSE = new Set([')', ']', '}']);
const is = (t: Token | undefined, sign: string): boolean => t?.type === 'sign' && t.text === sign;

/** Names that say "the folder of this config". */
const HERE = new Set(['__dirname', '__filename', 'meta']);
/** Names a path may be built with, adding nothing to it. */
const PATH_NAMES = new Set([
  'path', 'nodePath', 'resolve', 'join', 'normalize', 'normalizePath', 'posix', 'dirname', 'URL', 'fileURLToPath', 'url',
  'import', 'new', 'process', 'cwd', 'pathname', 'filename', 'toString', 'as', 'const', 'string',
]);

class ConfigReader {
  constructor(
    private readonly tokens: readonly Token[],
    private readonly here: string,
    private readonly project: string,
  ) {}

  read(): AliasPattern[] {
    const out: AliasPattern[] = [];
    const t = this.tokens;
    const add = (key: string, value: readonly Token[]): void => {
      const target = this.pathOf(value);
      if (target !== null) out.push(...aliasPatterns(key, [target]));
    };
    for (let i = 0; i < t.length; i += 1) {
      const { type, text } = t[i]!;
      if (type !== 'name' && type !== 'string') continue;
      const assigned = is(t[i + 1], ':') || is(t[i + 1], '=');
      if (text === 'alias' || text === 'moduleNameMapper' || text === 'entries') {
        if (assigned) {
          this.entries(this.expression(i + 2), out);
        } else if (is(t[i + 1], '[') && t[i + 2]?.type === 'string' && is(t[i + 3], ']') && is(t[i + 4], '=')) {
          add(t[i + 2]!.text, this.expression(i + 5)); // config.resolve.alias['@'] = …
        } else if (is(t[i + 1], '.') && t[i + 2]?.type === 'name' && is(t[i + 3], '=')) {
          add(t[i + 2]!.text, this.expression(i + 4)); // alias.lib = …
        } else {
          // webpack-chain: alias.set('@', …).set('~', …)
          for (let at = i + 1; is(t[at], '.') && t[at + 1]?.text === 'set' && is(t[at + 2], '('); ) {
            const args = this.expression(at + 3, true);
            if (args[0]?.type === 'string' && is(args[1], ',')) add(args[0].text, args.slice(2));
            at += 3 + args.length + 1;
          }
        }
      } else if (text === 'modules' && is(t[i + 1], ':') && is(t[i + 2], '[')) {
        // webpack's resolve.modules: folders a bare import is looked up in.
        for (const item of split(this.expression(i + 2))) {
          if (!item.some((x) => x.text.includes('node_modules'))) add('', item);
        }
      }
    }
    return out;
  }

  /** `{ '@': …, lib: … }`, or `[{ find: '@', replacement: … }]`, or the name of one. */
  private entries(value: readonly Token[], out: AliasPattern[], depth = 0): void {
    if (value.length === 1 && value[0]!.type === 'name' && depth < 4) {
      const defined = this.definition(value[0]!.text);
      if (defined) this.entries(defined.value, out, depth + 1);
    } else if (is(value[0], '[')) {
      for (const item of split(value)) {
        const fields = new Map(split(item).map((f) => [f[0]?.text ?? '', f.slice(2)]));
        const find = fields.get('find');
        const replacement = fields.get('replacement');
        if (find?.length === 1 && replacement) this.entry(find[0]!, replacement, out);
      }
    } else if (is(value[0], '{')) {
      for (const item of split(value)) if (is(item[1], ':')) this.entry(item[0]!, item.slice(2), out);
    }
  }

  private entry(key: Token, value: readonly Token[], out: AliasPattern[]): void {
    // Jest may list several places to look in.
    const values = is(value[0], '[') ? split(value) : [value];
    const targets = values.map((v) => this.pathOf(v)).filter((v): v is string => v !== null);
    if (targets.length === 0) return;
    if (key.type !== 'regex' && !key.text.startsWith('^')) {
      out.push(...aliasPatterns(key.text, targets));
      return;
    }
    // `^@/`, `^@/(.*)$`: a fixed beginning. Any other expression is left out.
    const m = /^\^((?:[^\\^$.*+?()[\]{}|]|\\[^\w])*)(\(\.[*+]\??\)\$?|\$)?$/.exec(key.text);
    if (!m) return;
    const prefix = m[1]!.replace(/\\(.)/g, '$1');
    if (m[2] === '$') {
      out.push(...aliasPatterns(prefix, targets, true));
      return;
    }
    const rest = prefix === '' || prefix.endsWith('/') ? '/*' : '*';
    out.push({ prefix, suffix: '', hasWildcard: true, replacements: targets.map((t) => t + rest) });
  }

  /** The tokens of the expression at `at`; with `args`, up to the `)` that ends a call. */
  private expression(at: number, args = false): Token[] {
    const out: Token[] = [];
    let depth = 0;
    for (let i = at; i < this.tokens.length; i += 1) {
      const t = this.tokens[i]!;
      const sign = t.type === 'sign' ? t.text : '';
      if (depth === 0) {
        if (CLOSE.has(sign) || sign === ';' || (sign === ',' && !args)) break;
        const last = out[out.length - 1];
        const goesOn = !last || (last.type === 'sign' && !CLOSE.has(last.text)) || /^[.+?]$/.test(sign);
        if (t.first && !goesOn && !args) break;
      }
      if (OPEN.has(sign)) depth += 1;
      else if (CLOSE.has(sign)) depth -= 1;
      out.push(t);
    }
    return out;
  }

  /** What `name` is set to in this file: an expression, or what a small function of it returns. */
  private definition(name: string): { value: Token[]; params: Set<string> } | null {
    const t = this.tokens;
    const names = (tokens: readonly Token[]): Set<string> =>
      new Set(tokens.filter((x) => x.type === 'name').map((x) => x.text));
    for (let i = 0; i + 2 < t.length; i += 1) {
      if (t[i + 1]!.type !== 'name' || t[i + 1]!.text !== name) continue;
      if (t[i]!.text === 'function') {
        const back = t.findIndex((x, at) => at > i && x.text === 'return');
        return back < 0 ? null : { value: this.expression(back + 1), params: names(this.expression(i + 3, true)) };
      }
      if (!['const', 'let', 'var'].includes(t[i]!.text)) continue;
      const equals = t.findIndex((x, at) => at > i && (is(x, '=') || is(x, ';')));
      if (!is(t[equals], '=')) continue;
      const value = this.expression(equals + 1);
      const arrow = value.findIndex((x) => is(x, '=>'));
      if (arrow < 0) return { value, params: new Set() };
      const params = names(value.slice(0, arrow));
      const back = value.findIndex((x) => x.text === 'return');
      if (back < 0) return { value: value.slice(arrow + 1), params };
      const body = value.slice(back + 1);
      const end = body.findIndex((x) => is(x, ';') || is(x, '}'));
      return { value: end < 0 ? body : body.slice(0, end), params };
    }
    return null;
  }

  /** The path `value` builds, relative to the top of the tree, or null when it isn't fixed. */
  private pathOf(value: readonly Token[]): string | null {
    const parts: string[] = [];
    let fromHere = false;
    const walk = (tokens: readonly Token[], params: ReadonlySet<string>, depth: number): boolean => {
      for (let i = 0; i < tokens.length; i += 1) {
        const t = tokens[i]!;
        if (t.type === 'string') {
          parts.push(t.text);
        } else if (t.type === 'regex' || (t.type === 'sign' && /^[?|&{]$/.test(t.text))) {
          return false; // a condition, or no path
        } else if (t.type === 'name') {
          if (HERE.has(t.text)) {
            fromHere = true;
            // dirname(__dirname) is the folder above.
            if (t.text === '__dirname' && is(tokens[i - 1], '(') && tokens[i - 2]?.text === 'dirname') parts.push('..');
            continue;
          }
          // A helper's parameter stands for what the call passes, which comes next.
          if (params.has(t.text)) continue;
          const defined = is(tokens[i - 1], '.') ? null : this.definition(t.text);
          if (defined && defined.value[0]?.text !== 'require') {
            if (depth > 4 || !walk(defined.value, defined.params, depth + 1)) return false;
          } else if (!PATH_NAMES.has(t.text)) {
            return false;
          }
        }
      }
      return true;
    };
    if (!walk(value, new Set(), 0) || (!fromHere && parts.every((p) => p === ''))) return null;
    const written = parts
      .map((p) => p.replace(/^<rootDir>/, '').replace(/\/?\$1$/, ''))
      .join('/')
      .replace(/^\/+/, '');
    const at = path.posix.join(fromHere ? this.here : this.project, written).replace(/(.)\/$/, '$1');
    return at.startsWith('..') ? null : at;
  }
}

/** The items of a bracketed list or object. */
function split(value: readonly Token[]): Token[][] {
  const out: Token[][] = [];
  let item: Token[] = [];
  let depth = 0;
  for (const t of value) {
    const sign = t.type === 'sign' ? t.text : '';
    if (CLOSE.has(sign)) depth -= 1;
    if (depth === 1 && sign === ',') {
      out.push(item);
      item = [];
    } else if (depth > 0) {
      item.push(t);
    }
    if (OPEN.has(sign)) depth += 1;
  }
  if (item.length > 0) out.push(item);
  return out;
}
