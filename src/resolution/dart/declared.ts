/**
 * What the other files of a project can read of a Dart file: its declarations,
 * each under its name, without the code in them. A sync compares them with
 * what the file declared before, so that only the calls that one of the
 * changed names can have to do with are linked again, and none after an edit
 * inside a function.
 */
import type { ResolutionContext } from '../types';
import { dartBody } from './calls';
import { parseDartFile, type Member, type Param, type TypeParam, type TypeSyn } from './syntax';

/** The key of what says how everything else in the file is read: its imports, exports and parts. */
const DIRECTIVES = '*';
/** A type's own line, `class A<T> extends B with C`, goes under `:A`, apart from its members. */
const HEADER = ':';
/** What a use doesn't name: an operator, and what `x()` and `for (final y in x)` go by. */
const UNWRITTEN = /^(?:call|iterator|current|[^:\w$].*)$/;
const DIRECTIVE = /^[ \t]*(?:import|export|part|library)\b[^;]*;/gm;

/** The names that changed in a file, or 'all' where that may be anything. */
export type DartChange = ReadonlySet<string> | 'all';

/**
 * What `src` declares: a text for each name that says all that another file can
 * read of it. A `$` before a name there tells the class that a member is in,
 * and a parameter or field, from a use of what has that name.
 */
function declarations(src: string): Map<string, string> {
  const out = new Map<string, string>();
  const add = (name: string, text: string): void => { out.set(name, `${out.get(name) ?? ''}${text};`); };
  const member = (m: Member, of: string): void => {
    if (m.k === 'var') {
      // Its value is its type where it has no other.
      add(m.name, `$${of} ${m.static} ${m.kept} ${m.type ? written(m.type) : m.init ? src.slice(...m.init) : ''}`);
    } else {
      add(m.name === '' ? of : m.name, `$${of} ${m.what} ${m.static} ${typeParams(m.tparams)}${params(m.params)} ${written(m.ret)} ${written(m.redirect)}`);
    }
  };
  add(DIRECTIVES, src.match(DIRECTIVE)?.join('') ?? '');
  for (const d of parseDartFile(src).decls) {
    if (d.k === 'fn' || d.k === 'var') { member(d, ''); continue; }
    if (d.k === 'alias') { add(d.name, `${typeParams(d.tparams)} ${written(d.type)}`); continue; }
    add(HEADER + d.name, [d.k, typeParams(d.tparams), written(d.super), ...[d.mixins, d.interfaces, d.on].map((l) => l.map(written).join())].join(' '));
    for (const c of d.constants) add(c.name, `$${d.name}`);
    for (const m of d.members) member(m, d.name);
  }
  return out;
}

function written(t: TypeSyn | null): string {
  if (!t) return '-';
  switch (t.k) {
    case 'name': return `${t.prefix ?? ''}.${t.name}<${t.args.map(written).join()}>`;
    case 'fn': return `${written(t.ret)} Function${typeParams(t.tparams)}${params(t.params)}`;
    case 'record': return `(${t.pos.map(written).join()}{${t.named.map(([n, x]) => `$${n} ${written(x)}`).join()}})`;
  }
}
function typeParams(list: readonly TypeParam[]): string { return `<${list.map((p) => `${p.name} ${written(p.bound)}`).join()}>`; }
function params(list: readonly Param[]): string {
  return `(${list.map((p) => `${p.of ?? ''} ${p.named ? 'named' : ''} ${p.of === 'this' ? p.name : p.of || p.named ? `$${p.name}` : ''} ${written(p.type)}`).join()})`;
}

/** FNV-1a. */
function digest(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/** What `src` declares, to be kept until the file is edited. */
export function dartDeclared(src: string): string {
  return [...declarations(src)].map(([name, text]) => `${name} ${digest(text)}`).join(' ');
}

/** The names that `src` declares otherwise than `before` (from dartDeclared) says; null for none. */
export function dartChange(before: string | null, src: string | null): DartChange | null {
  if (before === null || src === null) return 'all';
  const now = declarations(src);
  const words = before.split(' ');
  const had = new Map<string, string>();
  for (let i = 0; i + 1 < words.length; i += 2) had.set(words[i]!, words[i + 1]!);
  const changed = new Set<string>();
  for (const name of new Set([...had.keys(), ...now.keys()])) {
    const was = had.get(name);
    const text = now.get(name);
    if (text !== undefined && was === digest(text)) continue;
    // What everything is read through, or what every value of a type has.
    if (name === DIRECTIVES || UNWRITTEN.test(name) || (name.startsWith(HEADER) && was !== undefined && text !== undefined)) return 'all';
    changed.add(name.startsWith(HEADER) ? name.slice(1) : name);
  }
  if (changed.size === 0) return null;
  return spread(now, changed);
}

/** `names` and those of `now` that are what one of them makes them: `final b = a.copy()` is what `a` is, and a constructor's `this.a` too. */
function spread(now: ReadonlyMap<string, string>, names: ReadonlySet<string>): DartChange {
  let all = names;
  for (let any = wordOf(all), more = true; more;) {
    more = false;
    for (const [name, text] of now) {
      if (all.has(name) || name === DIRECTIVES || !any.test(text)) continue;
      if (name.startsWith(HEADER) || UNWRITTEN.test(name)) return 'all';
      if (all === names) all = new Set(names);
      (all as Set<string>).add(name);
      more = true;
    }
    if (more) any = wordOf(all);
  }
  return all;
}

/** Tells which calls what changed in some files may bear on. */
export class DartRelinks {
  private readonly declared = new Map<string, ReadonlyMap<string, string> | null>();
  private readonly looks = new Map<string, { any: RegExp | null; bodies: Map<number, boolean> }>();

  constructor(private readonly changes: ReadonlyMap<string, DartChange>, private readonly context: ResolutionContext) {}

  /**
   * Whether what changed in the files `of` may bear on the call at `line` and
   * `column` of `caller`, whose types were read from the files `from`: the
   * function that the call is in names what changed, or something that one of
   * those files or its own makes of it, or is itself such a thing: `f(A a)`.
   */
  bears(of: Iterable<string>, caller: string, line: number | undefined, column: number | undefined, from: readonly string[]): boolean {
    const changed = [...of].filter((f) => this.changes.has(f));
    if (changed.length === 0) return false;
    if (line === undefined) return true;
    const key = [caller, ...changed, '', ...from].join('\0');
    let look = this.looks.get(key);
    if (!look) this.looks.set(key, (look = { any: this.wordsIn(changed, [caller, ...from].filter((f) => !changed.includes(f))), bodies: new Map() }));
    if (!look.any) return true;
    const body = dartBody(this.context, caller, line, column ?? 0);
    if (!body) return true;
    let told = look.bodies.get(body.from);
    if (told === undefined) look.bodies.set(body.from, (told = look.any.test(body.name) || look.any.test(body.text())));
    return told;
  }

  /** What to look for; null where it may be anything. */
  private wordsIn(changed: readonly string[], files: readonly string[]): RegExp | null {
    let names: DartChange = new Set<string>();
    for (const f of changed) {
      const change = this.changes.get(f)!;
      if (change === 'all') return null;
      names = new Set([...names, ...change]);
    }
    for (let size = 0; size !== names.size;) {
      size = names.size;
      for (const f of files) {
        if (!wordOf(names as ReadonlySet<string>).test(this.context.readFile(f) ?? '')) continue;
        const declared = this.declarationsOf(f);
        names = declared ? spread(declared, names as ReadonlySet<string>) : 'all';
        if (names === 'all') return null;
      }
    }
    return wordOf(names);
  }

  private declarationsOf(file: string): ReadonlyMap<string, string> | null {
    let d = this.declared.get(file);
    if (d === undefined) {
      const src = this.context.readFile(file);
      this.declared.set(file, (d = src === null ? null : declarations(src)));
    }
    return d;
  }
}

/** Finds any of `names` in a text. */
function wordOf(names: ReadonlySet<string>): RegExp {
  return new RegExp(`(?<![\\w$])(?:${[...names].map((n) => n.replace(/[^\w]/g, '\\$&')).join('|')})(?![\\w$])`);
}
