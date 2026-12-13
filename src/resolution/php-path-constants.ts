/**
 * The folders WordPress path constants name, for includes the extractor
 * writes as `constant('NAME')` followed by the appended text
 * (`phpPathConstantInclude` in languages/php.ts).
 *
 * A constant's folder comes from the `define('NAME', …)` calls in the
 * project's PHP files, outside comments. A value is read when it joins, with `.`, only string
 * literals, `DIRECTORY_SEPARATOR`, `__DIR__`, `__FILE__`, `dirname(__DIR__ |
 * __FILE__[, n])`, `plugin_dir_path(__DIR__ | __FILE__)` and other constants
 * read the same way. A definition built from anything else is skipped, and
 * when the readable ones disagree the constant names nothing.
 *
 * `STYLESHEETPATH` and `TEMPLATEPATH` (what `get_stylesheet_directory()` and
 * `get_template_directory()` return) are the folder of the nearest
 * `style.css` above the including file with a `Theme Name:` header;
 * `TEMPLATEPATH` only when that theme names no parent (`Template:`), since a
 * child theme's parent is outside the project.
 */
import * as path from 'path';
import type { ResolutionContext } from './types';
import { stripCommentsForRegex } from './strip-comments';

const PHP_PATH_CONSTANT_INCLUDE = /^constant\('([A-Za-z_]\w*)'\)([\s\S]*)$/;

/** The project root, as values are computed: an absolute path no real folder shares. */
const ROOT = '/\0project';

const DEFINE = /\bdefine\s*\(\s*(['"])([A-Za-z_]\w*)\1\s*,\s*([^;]*?)\s*\)\s*(?:;|or\b|\|\|)/g;

interface Definition {
  file: string;
  value: string;
}

const DEFINITIONS = new WeakMap<ResolutionContext, Map<string, Definition[]>>();
const VALUES = new WeakMap<ResolutionContext, Map<string, string | null>>();

/** Drop the define table and the constant values with the resolver's other per-context caches. */
export function clearPhpPathConstantMemos(context: ResolutionContext): void {
  DEFINITIONS.delete(context);
  VALUES.delete(context);
}

/** Every `define()` in the project's PHP files, outside comments, by constant name, read once per context. */
function definitions(context: ResolutionContext): Map<string, Definition[]> {
  let byName = DEFINITIONS.get(context);
  if (byName) return byName;
  byName = new Map();
  for (const file of context.getAllFiles()) {
    if (!file.endsWith('.php') || context.fileContains?.(file, 'define(') === false) continue;
    const raw = context.scanFile ? context.scanFile(file) : context.readFile(file);
    if (!raw) continue;
    for (const m of stripCommentsForRegex(raw, 'php').matchAll(DEFINE)) {
      const list = byName.get(m[2]!);
      const entry = { file, value: m[3]! };
      if (list) list.push(entry); else byName.set(m[2]!, [entry]);
    }
  }
  DEFINITIONS.set(context, byName);
  return byName;
}

/** The parts of a `.` concatenation, outside quotes and brackets. */
function concatParts(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === '.' && depth === 0) {
      parts.push(expr.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts;
}

/** `__DIR__` or `__FILE__` of `file`, as a value. */
function magic(name: string, file: string): string {
  const abs = path.posix.join(ROOT, file);
  return name.toUpperCase() === '__FILE__' ? abs : path.posix.dirname(abs);
}

/** A definition's value read as text, or null when any part is built at run time. */
function evaluate(expr: string, file: string, context: ResolutionContext, open: Set<string>): string | null {
  let out = '';
  for (const part of concatParts(expr)) {
    const single = /^'((?:[^'\\]|\\.)*)'$/.exec(part)?.[1];
    const double = /^"((?:[^"\\$]|\\[^$])*)"$/.exec(part)?.[1];
    if (single !== undefined) { out += single.replace(/\\([\\'])/g, '$1'); continue; }
    if (double !== undefined) { out += double.replace(/\\\\/g, '\\'); continue; }
    const bare = part.replace(/^\\/, '');
    if (bare === 'DIRECTORY_SEPARATOR') { out += '/'; continue; }
    if (/^__(?:DIR|FILE)__$/i.test(bare)) { out += magic(bare, file); continue; }
    const dirname = /^dirname\(\s*(__DIR__|__FILE__)\s*(?:,\s*([1-9]\d?)\s*)?\)$/i.exec(bare);
    if (dirname) {
      let dir = magic(dirname[1]!, file);
      for (let n = Number(dirname[2] ?? '1'); n > 0; n--) dir = path.posix.dirname(dir);
      out += dir;
      continue;
    }
    const pluginDir = /^plugin_dir_path\(\s*(__DIR__|__FILE__)\s*\)$/i.exec(bare);
    if (pluginDir) { out += `${path.posix.dirname(magic(pluginDir[1]!, file))}/`; continue; }
    if (/^[A-Za-z_]\w*$/.test(bare)) {
      const value = constantValue(bare, context, open);
      if (value === null) return null;
      out += value;
      continue;
    }
    return null;
  }
  return out;
}

/**
 * The text a constant holds when every readable definition agrees, else null.
 * A definition that reaches a constant still being read (a cycle) is unreadable.
 */
function constantValue(name: string, context: ResolutionContext, open = new Set<string>()): string | null {
  let memo = VALUES.get(context);
  if (!memo) VALUES.set(context, (memo = new Map()));
  if (memo.has(name)) return memo.get(name)!;
  if (open.has(name)) return null;
  open.add(name);
  const values = new Set<string>();
  for (const def of definitions(context).get(name) ?? []) {
    const value = evaluate(def.value, def.file, context, open);
    if (value !== null) values.add(value);
  }
  open.delete(name);
  const result = values.size === 1 ? [...values][0]! : null;
  memo.set(name, result);
  return result;
}

/** The theme folder above `fromFile`: its nearest `style.css` with a `Theme Name:` header. */
function themeFolder(fromFile: string, template: boolean, context: ResolutionContext): string | null {
  let dir = path.posix.dirname(fromFile);
  for (;;) {
    const style = dir === '.' ? 'style.css' : `${dir}/style.css`;
    const header = context.fileExists(style) ? context.readFile(style)?.slice(0, 8192) : null;
    if (header && /^[\s*#@/]*Theme Name[ \t]*:/im.test(header)) {
      if (template && /^[\s*#@/]*Template[ \t]*:[ \t]*\S/im.test(header)) return null;
      return dir === '.' ? ROOT : path.posix.join(ROOT, dir);
    }
    if (dir === '.' || dir === '' || dir === '/') return null;
    dir = path.posix.dirname(dir);
  }
}

/**
 * The project file an include written as `constant('NAME')rest` loads, or
 * null: the constant's folder text followed by the appended text, exactly as
 * PHP joins them, inside the project, naming a file that exists (no
 * extension is added).
 */
export function resolvePhpPathConstantInclude(includePath: string, fromFile: string, context: ResolutionContext): string | null | undefined {
  const m = PHP_PATH_CONSTANT_INCLUDE.exec(includePath);
  if (!m) return undefined;
  const [, name, rest] = m;
  const base = name === 'STYLESHEETPATH' || name === 'TEMPLATEPATH'
    ? themeFolder(fromFile.replace(/\\/g, '/'), name === 'TEMPLATEPATH', context)
    : constantValue(name!, context);
  if (base === null || !base.startsWith(ROOT)) return null;
  const joined = path.posix.normalize(base + rest!);
  if (!joined.startsWith(`${ROOT}/`)) return null;
  const target = joined.slice(ROOT.length + 1);
  return context.fileExists(target) ? target : null;
}
