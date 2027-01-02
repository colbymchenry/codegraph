/**
 * The body of an F# declaration as F#'s type inference reads it: its
 * expressions and patterns, each name already told apart as a local of the
 * body or a name of the scope around it, and each operator applied to what
 * F#'s precedence gives it. The extractor writes one for every `let` of a
 * module or a class, every member, and every expression a module or a class
 * runs; the resolver infers from it the types the source leaves unwritten
 * (see `resolution/fsharp-inference`).
 *
 * A form that is not read here is kept as `unread`, with the locals written
 * in it: nothing is concluded from it, nor about those locals after it.
 */
import type { WrittenType } from './fsharp-store';

/** Where a name is written: line (from 1) and column, as a reference's site is keyed. */
export type At = readonly [line: number, column: number];

export type BodyPattern =
  /**
   * A name the pattern binds. `capital`: it is written alone and capitalised there, so it names a case instead where one
   * of that name is in scope. `at` where any other is written in an argument of a pattern and is no local: an active
   * pattern may take the argument as an expression, which then reads the name.
   */
  | { p: 'var'; local: number; name: string; capital?: At; at?: At }
  /** A name a module's or a class's `let` declares, where it is written. */
  | { p: 'declared'; name: string; at: At }
  | { p: 'any' }
  | { p: 'typed'; of: BodyPattern; type: WrittenType }
  /** `?name`: an argument a call may leave out, held as an option of what is written for it. */
  | { p: 'optional'; of: BodyPattern }
  /** `Case (label = pattern)`: the fields of a case taken by their names. */
  | { p: 'fields'; fields: Array<{ name: string; at: At; of: BodyPattern }> }
  /**
   * A union case, an active pattern's case, an exception or a literal, with the patterns of what it holds: `Some v`,
   * `Circle (r, c)`. `together` where several are written as one, in parentheses; `local` where the name is a case
   * of an active pattern the code around it declares. `ats` is where each name of the path is written.
   * `given` is how many of `items`, from the first, that active pattern takes as expressions.
   */
  | { p: 'case'; path: string[]; ats: At[]; items: BodyPattern[]; together?: true; local?: true; given?: number }
  | { p: 'tuple'; items: BodyPattern[]; struct?: true }
  | { p: 'cons'; head: BodyPattern; tail: BodyPattern }
  | { p: 'list'; items: BodyPattern[] }
  | { p: 'array'; items: BodyPattern[] }
  /** `ats` is where each name of a label is written. */
  | { p: 'record'; fields: Array<{ label: string[]; ats: At[]; value: BodyPattern }> }
  /** `:? T as x`: `named` is what the value is as a `T`. */
  | { p: 'is'; type: WrittenType; named?: BodyPattern }
  /** A literal, by the name of its type; null for `null`. */
  | { p: 'const'; type: string | null }
  | { p: 'either'; items: BodyPattern[] }
  /** Patterns the value matches each of: `a & b`, `a as b`. */
  | { p: 'both'; items: BodyPattern[] }
  | { p: 'unread'; locals: number[] };

/** One binding of a `let`: a value's pattern, or a function's name and parameters. */
export interface BodyBinding {
  /** The pattern a value is taken apart by; for a function, the name it is bound to. */
  pattern: BodyPattern;
  /** A function's parameters, one for each it is curried over. */
  parameters: BodyPattern[];
  returns?: WrittenType;
  value: BodyExpr;
  /** Written `inline`: the members a local function requires of its types are each use's to find. */
  inline?: true;
}

export interface BodyRule {
  pattern: BodyPattern;
  guard?: BodyExpr;
  body: BodyExpr;
}

/** A member written in an object expression or a type. */
export interface BodyMember {
  name: string;
  at: At;
  /** The local its self identifier is. */
  self?: number;
  parameters: BodyPattern[];
  returns?: WrittenType;
  value: BodyExpr;
  /** `get` or `set`, for one accessor of a property written with both. */
  accessor?: 'get' | 'set';
  /** The interface it implements a member of, where it is written under `interface I with`. */
  of?: WrittenType;
}

/**
 * What one argument group passes, as a function takes it: a unit for `()`, a
 * tuple for `(a, b)`. A method takes the items of the tuple, and nothing for
 * the unit, unless the group passes the tuple or the unit as its one argument.
 */
export interface Passed {
  arg: BodyExpr;
  /** The tuple or the unit `arg` is one argument: `f((a, b))`, `f(())`. */
  single?: true;
}

export type BodyExpr =
  /**
   * A literal, by the name of its type. `format` is a string as it is written, where given as a format it takes something: `"%d of %s"`.
   * `filled` is what an interpolated string writes in its places: `n + 1` of `$"{n + 1}"`.
   */
  | { e: 'const'; type: string; format?: string; filled?: BodyExpr[] }
  | { e: 'null' }
  /**
   * A local of the body. `capital`: bound by a pattern that may name a case instead (see `BodyPattern`).
   * `statement`: it begins one, where a custom operation of its name is meant before it.
   */
  | { e: 'local'; local: number; capital?: { name: string; at: At }; statement?: { name: string; at: At } }
  /** A path no local starts: a value, a function, a case or a type of the scope around, and members read from it. `ats` is where each name is written. */
  | { e: 'name'; path: string[]; ats: At[]; typeArguments?: WrittenType[][] }
  /** A member read on a value. */
  | { e: 'dot'; on: BodyExpr; name: string; at: At; typeArguments?: WrittenType[] }
  /** `ofWhole` where `fn` is an application in parentheses, `(f x) y`: it is read by itself. */
  | ({ e: 'apply'; fn: BodyExpr; ofWhole?: true } & Passed)
  /**
   * `((^a or ^b): (static member Join: _ * _ -> _) x, y)`: member `name` of whichever of the types `of` has it,
   * given what a method is. `accessor` where the member is a property, read or set. `at` is where its name is written.
   */
  | ({ e: 'trait'; of: WrittenType[]; name: string; at: At; isStatic: boolean; signature: WrittenType; accessor?: 'get' | 'set' } & Passed)
  /**
   * Operators applied one after another, each to what the ones before it give
   * and to its own right side: `a + b * c - d` is `a`, then `+ (b * c)`, then
   * `- d`. Written in a row, however long, they are one expression deep.
   */
  | { e: 'chain'; first: BodyExpr; steps: ChainStep[] }
  | { e: 'operator'; name: string; at: At; /** Where the operator is a local of the body. */ local?: number; of: BodyExpr }
  /** What is written before an operand and calls no function: `&x`, `?x`, `assert x`, `upcast x`. */
  | { e: 'prefix'; op: string; of: BodyExpr }
  /** `name = value` among a call's arguments, `at` where the name is written: a named argument, or a comparison, as what is called decides. */
  | { e: 'named'; name: string; at: At; left: BodyExpr; value: BodyExpr; /** Written `?name = value`: the value is an option of what the parameter takes. */ optional?: true }
  | { e: 'fun'; parameters: BodyPattern[]; body: BodyExpr }
  /** Statements in order; a `let` or a `bind` among them is in scope in those after it. The last gives the value. */
  | { e: 'block'; items: BodyExpr[] }
  /** `use` is where that word is written, for `use p = e`. */
  | { e: 'let'; bindings: BodyBinding[]; recursive: boolean; use?: At }
  /** `let! p = e`, `use! p = e`, and each `and! p = e` after it: `pattern` is what running `value` gives. `at` is where each one's word is. */
  | { e: 'bind'; bound: BodyBound[]; use?: true }
  /** `do e`; `run` for `do! e`, where that word is. */
  | { e: 'do'; of: BodyExpr; run?: At }
  | { e: 'if'; test: BodyExpr; then: BodyExpr; else?: BodyExpr }
  /** `match e with …`; `run` for `match! e with …`, where that word is. */
  | { e: 'match'; of: BodyExpr; rules: BodyRule[]; run?: At }
  | { e: 'function'; rules: BodyRule[] }
  | { e: 'try'; at: At; body: BodyExpr; rules?: BodyRule[]; finally?: BodyExpr }
  | { e: 'tuple'; items: BodyExpr[]; struct?: true }
  | { e: 'list'; items: BodyExpr[] }
  | { e: 'array'; items: BodyExpr[] }
  /** `at` is where the expression starts; of a field, `ats` is where each name of its label is written. */
  | { e: 'record'; at: At; fields: RecordField[]; copy?: BodyExpr }
  /** `2.0<m / s>`: a number with a unit of measure. */
  | { e: 'measured'; of: BodyExpr; unit: WrittenType }
  /** `{| Name = n; Size = 1 |}`, `{| r with Size = 1 |}`: an anonymous record. */
  | { e: 'anonymous'; fields: AnonymousField[]; copy?: BodyExpr; struct?: true }
  /** `xs.[i]`; `undotted` for `xs[i]`. */
  | ({ e: 'index'; on: BodyExpr; at: At; undotted?: true } & Passed)
  /** `(e : T)`, `e :> T`, `e :?> T`, `e :? T`. */
  | { e: 'typed'; of: BodyExpr; type: WrittenType; how: ':' | ':>' | ':?>' | ':?' }
  /** `attribute` where it is one written on a declaration: what `[<Obsolete "…">]` names is called `ObsoleteAttribute`. */
  | { e: 'new'; of: BodyExpr; attribute?: true }
  | { e: 'object'; of: BodyExpr; members: BodyMember[] }
  /** `for p in e do body`; `gives` for `for p in e -> body`, which yields each `body`. */
  | { e: 'for'; at: At; pattern: BodyPattern; in: BodyExpr; body: BodyExpr; gives?: true }
  | { e: 'count'; at: At; local?: number; from: BodyExpr; to: BodyExpr; body: BodyExpr }
  | { e: 'while'; at: At; test: BodyExpr; body: BodyExpr }
  /** A computation expression, `async { … }`: `at` is where its brace is. */
  | { e: 'build'; with: BodyExpr; at: At; body: BodyExpr }
  | { e: 'yield'; how: 'yield' | 'yield!' | 'return' | 'return!'; at: At; of: BodyExpr }
  | { e: 'lazy'; of: BodyExpr }
  /** `<@ e @>`, the code of `e` as a value that knows its type; `raw` for `<@@ e @@>`, which does not. */
  | { e: 'quote'; of: BodyExpr; raw?: true }
  | { e: 'set'; target: BodyExpr; value: BodyExpr }
  | { e: 'range'; items: BodyExpr[] }
  | { e: 'unread'; locals: number[] };

/** One `p = e` of a `let!` and its `and!`s. */
export interface BodyBound {
  at: At;
  pattern: BodyPattern;
  value: BodyExpr;
}

/** An operator applied to what is before it and to `right`. `local` where the operator is a local of the body: a parameter, a `let`. */
export interface ChainStep {
  op: string;
  at: At;
  local?: number;
  right: BodyExpr;
}

/** A local of a body that is bound outside it: a constructor's parameter, a type's `as self`, `base`. */
export interface OuterLocal {
  local: number;
  name: string;
  type?: WrittenType;
}

/** What a declaration does, or an expression a module or a class runs. */
export type Doing =
  /** A `let` of a module or a class. `inline`: the members it requires of its types are each use's to find. */
  | { root: 'let'; bindings: BodyBinding[]; recursive: boolean; inline: boolean }
  /** A member of a type; `overrides` where it is written `override` or `default`; `inline` as a `let`'s. */
  | { root: 'member'; member: BodyMember; isStatic: boolean; overrides: boolean; inline: boolean }
  /** `new (x) as self = { size = x } then self.Run()`, at its `new`: what builds the object, and what is run once it is built. */
  | { root: 'constructor'; at: At; self?: number; parameters: BodyPattern[]; builds: BodyExpr; then: BodyExpr[] }
  /** An expression a module or a class runs. */
  | { root: 'do'; value: BodyExpr }
  /** A declaration too deep to read: what it would tell of the locals bound outside it is not known. */
  | { root: 'unread' };

export type Body = Doing & {
  /** What is bound outside the body and read in it. */
  outer: OuterLocal[];
};

/** A declaration, where its name is written. */
export interface DeclaredName {
  name: string;
  at: At;
}

/** The names `pattern` declares. */
export function declaredIn(pattern: BodyPattern): DeclaredName[] {
  switch (pattern.p) {
    case 'declared': return [pattern];
    case 'typed': case 'optional': return declaredIn(pattern.of);
    case 'fields': return pattern.fields.flatMap(({ of }) => declaredIn(of));
    case 'record': return pattern.fields.flatMap(({ value }) => declaredIn(value));
    case 'cons': return [pattern.head, pattern.tail].flatMap(declaredIn);
    case 'is': return pattern.named ? declaredIn(pattern.named) : [];
    case 'case': case 'tuple': case 'list': case 'array': case 'either': case 'both': return pattern.items.flatMap(declaredIn);
    case 'var': case 'any': case 'const': case 'unread': return [];
  }
}

/** The declaration `pattern` is the name of, and no more than that. */
export const declaredAlone = (pattern: BodyPattern): DeclaredName | undefined =>
  (pattern.p === 'typed' ? declaredAlone(pattern.of) : pattern.p === 'declared' ? pattern : undefined);

/** What `body` is the body of: the names a `let` declares, a member, a constructor. */
export function declaredBy(body: Body): readonly DeclaredName[] {
  switch (body.root) {
    case 'let': return body.bindings.flatMap(({ pattern }) => declaredIn(pattern));
    case 'member': return body.member.accessor === 'set' ? [] : [body.member];
    case 'constructor': return [{ name: 'new', at: body.at }];
    case 'do': case 'unread': return [];
  }
}

/** Whose code something is written in. */
export interface Holder {
  /** The declaration, by its node's id: a function, a value, a member, or what runs the code: a type, a module, the file. The first of those one pattern declares. */
  declaration: string;
  /** The type around it, by its node's id, the class of an object expression among them; left out outside any. */
  type?: string;
  /**
   * It is in a function value there: a lambda, a local function, a list, array or computation expression, `lazy`.
   * It may run after the member around it has returned, and F# reaches no protected member of a base class from it.
   */
  inClosure?: true;
}

/** A body, where it is written. */
export interface PlacedBody {
  start: At;
  end: At;
  holder: Holder;
  body: Body;
}

export interface RecordField { label: string[]; ats: At[]; value: BodyExpr }

/** A field of an anonymous record expression: `Size = 1`. */
export interface AnonymousField {
  name: string;
  value: BodyExpr;
}
