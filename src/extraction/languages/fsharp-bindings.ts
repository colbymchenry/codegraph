/**
 * What a name written in F# code is where it stands: a local of the code around it — a parameter, a local `let` or
 * `use`, a pattern of `match` or `for`, a member's self identifier, a type's `as self`, `base`, a parameter of its
 * constructor — or else a declaration. A module's or a class's `let` is no local: it is a declaration the index
 * holds. Whoever reads a construct that binds names makes the scope they are in.
 */
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getNodeText } from '../tree-sitter-helpers';
import { withTypeArguments, type WrittenType } from './fsharp-store';
import { codeChildren, declaredTypeParameters, PATH_NODES, pathOf, singleName, tuplePatternItems, writtenType } from './fsharp-tree';
import { activeCases, bindingsOf, groupsOf, type BindingHead } from './fsharp-heads';

/** What is known of a name where it is bound. */
interface Bound {
  /** The type written for it, for what a type's head binds: a parameter of its constructor, its `as self`, `base`. */
  readonly type?: WrittenType;
  /** A capitalised name a pattern writes alone (`| Nil -> …`): it binds a value unless a case of the name is in scope there. */
  readonly unlessCase?: true;
  /** For a case of an active pattern a local `let` declares, that pattern. */
  readonly caseOf?: LocalPattern;
}

/** A name the code around a place binds: the two names of one scope are two locals, a name bound again further in is another. */
export interface Binding extends Bound {
  readonly name: string;
  readonly scope: Scope;
}

/**
 * The active pattern a local `let` declares. Past that `let` a case of it is
 * what a pattern of the name means, and no value; `inside` its own
 * definition the name also makes the case it returns.
 */
interface LocalPattern {
  /** How many arguments it takes. */
  takes: number;
  inside: boolean;
}

/**
 * The names in scope somewhere, a balanced tree by name (an AA tree). One more name makes another tree that shares
 * all but the path to it with this one, so each scope has a tree of its own and a name is found as soon in a deep one.
 */
interface Names {
  readonly binding: Binding;
  readonly level: number;
  readonly before: Names | null;
  readonly after: Names | null;
}

function bindingNamed(names: Names | null, name: string): Binding | undefined {
  let at = names;
  while (at && at.binding.name !== name) at = name < at.binding.name ? at.before : at.after;
  return at?.binding;
}

/** `names` and `binding`, in place of any other of its name. */
function withBinding(names: Names | null, binding: Binding): Names {
  if (!names) return { binding, level: 1, before: null, after: null };
  if (binding.name === names.binding.name) return { ...names, binding };
  return binding.name < names.binding.name
    ? balanced({ ...names, before: withBinding(names.before, binding) })
    : balanced({ ...names, after: withBinding(names.after, binding) });
}

/** `names`, one side of which has grown: a name before is on a lower level, and of two after in a row one is. */
function balanced(names: Names): Names {
  const { before } = names;
  const turned: Names = before?.level === names.level ? { ...before, after: { ...names, before: before.after } } : names;
  const { after } = turned;
  return after?.after?.level === turned.level ? { ...after, level: after.level + 1, before: { ...turned, after: after.before } } : turned;
}

/** The names one construct binds, in the scope of the code around it: all of them are bound before a scope further in is made. */
export class Scope {
  private readonly own = new Map<string, Binding>();
  /** What is in scope here, the nearest of each name. */
  private inScope: Names | null;

  constructor(readonly around: Scope | null = null) {
    this.inScope = around ? around.inScope : null;
  }

  /** Bind `name` here; the first to bind it stands. */
  bind(name: string, bound: Bound = {}): void {
    if (this.own.has(name)) return;
    const binding: Binding = { ...bound, name, scope: this };
    this.own.set(name, binding);
    this.inScope = withBinding(this.inScope, binding);
  }

  /** What this scope itself binds `name` to. */
  bound(name: string): Binding | undefined {
    return this.own.get(name);
  }

  /** What `name` is bound to here, nearest first; undefined where nothing brings it into scope: then it is a declaration, reached by name. */
  binding(name: string): Binding | undefined {
    return bindingNamed(this.inScope, name);
  }

  /** Whether `name`, read as a value here, is a local of the code around it, which no project declaration is. */
  isLocal(name: string): boolean {
    const binding = this.binding(name);
    return binding !== undefined && binding.caseOf?.inside !== false;
  }

  /** The active pattern of a local `let` that `name` is a case of here: what a pattern of that name means. */
  localCase(name: string): LocalPattern | undefined {
    return this.binding(name)?.caseOf;
  }

  /** What `name`, read as a value here, is. */
  value(name: string): ValueName {
    const binding = this.binding(name);
    if (binding === undefined || binding.caseOf?.inside === false) return 'declared';
    if (!binding.unlessCase) return 'local';
    // A pattern that names a case of a local active pattern binds nothing: the name is what it is around the pattern.
    const around = binding.scope.around?.localCase(name);
    if (around) return around.inside ? 'local' : 'declared';
    return 'localUnlessCase';
  }

  /** Whether the path `segments` starts at a value the code here binds, so that each further name is a member of what is before it. */
  startsAtLocal(segments: readonly string[]): boolean {
    return startsShortLambda(segments) || (segments[0] !== undefined && this.binding(segments[0]) !== undefined);
  }
}

/** What a name read as a value is. */
type ValueName =
  /** A local of the code around it, which no project declaration is. */
  | 'local'
  /** Whatever declaration of the name is in scope. */
  | 'declared'
  /**
   * The value a pattern above binds by writing the name alone and capitalised
   * (`| Nil -> Nil`), unless a case of the name is in scope there: then the
   * pattern and the name both mean that case.
   */
  | 'localUnlessCase';

/** Whether the path `segments` starts with the `_` of a short lambda, which is the value the lambda is given: `_.Length`. */
export const startsShortLambda = (segments: readonly string[]): boolean => segments.length > 1 && segments[0] === '_';

/** Binds the cases of the active pattern `head` declares, if it is one. */
function bindCases(head: BindingHead, source: string, into: Scope, inside: boolean): void {
  if (!('name' in head.declares)) return;
  const takes = groupsOf(head).length;
  for (const made of activeCases(head.declares.name, source)) into.bind(made, { caseOf: { takes, inside } });
}

/**
 * What the bodies of a `let` see: the parameters of its functions and, where it is `local` to an expression, its own
 * names when it is recursive and the cases of an active pattern, which returns them.
 */
export function scopeInLet(heads: readonly BindingHead[], local: { recursive: boolean } | null, source: string, around: Scope): Scope {
  const scope = new Scope(around);
  for (const head of heads) {
    for (const taken of head.takes) bindPattern(taken, source, scope);
    const own = 'name' in head.declares ? singleName(head.declares.name, source) : null;
    if (local?.recursive && own !== null) scope.bind(own);
    if (local) bindCases(head, source, scope, true);
  }
  return scope;
}

/** What a `let` binds in `into`: the name of each binding, or those of the pattern it takes a value apart by. */
export function bindLet(heads: readonly BindingHead[], source: string, into: Scope): void {
  for (const head of heads) {
    if ('pattern' in head.declares) {
      bindPattern(head.declares.pattern, source, into);
      continue;
    }
    const own = singleName(head.declares.name, source);
    if (own !== null) into.bind(own);
    bindCases(head, source, into, false);
  }
}

/** The bindings of each `let` among `parts`, all of a local declaration (`let`, `use`, `let! … and! …`) but the code after it, and the scope that code is in. */
export function localDeclaration(parts: readonly SyntaxNode[], source: string, around: Scope): { heads: Map<number, BindingHead[]>; scope: Scope } {
  const heads = new Map<number, BindingHead[]>();
  const scope = new Scope(around);
  for (const c of parts) {
    // `use r = new Repo()` / `use! c = conn ()`: the name, then its initializer, straight under the declaration.
    if (c.type === 'identifier') scope.bind(getNodeText(c, source));
    else if (c.type === 'function_or_value_defn') {
      const bindings = bindingsOf(c, source);
      heads.set(c.id, bindings);
      bindLet(bindings, source, scope);
    } else if (c.type === 'and_bang') {
      // `let! a = … and! b = …`: what `and!` binds is in scope with what `let!` does.
      const [pattern] = codeChildren(c);
      if (pattern) bindPattern(pattern, source, scope);
    }
  }
  return { heads, scope };
}

/** What the members of the type `defn` see: its `as self`, the parameters of its primary constructor, and `base`. */
export function scopeInType(defn: SyntaxNode, source: string, around: Scope): Scope {
  const scope = new Scope(around);
  const parts = defn.namedChildren;
  const constructor = parts.find((c) => c.type === 'primary_constr_args');
  if (constructor) {
    const self = constructor.namedChildren.find((c) => c.type === 'class_as_reference')?.namedChild(0);
    if (self) scope.bind(getNodeText(self, source), typed(ownType(defn, source)));
    bindPattern(constructor, source, scope);
  }
  const inherit = [defn, ...parts.filter((c) => c.type === 'type_extension_elements')].flatMap((holder) => holder.namedChildren).find((c) => c.type === 'class_inherits_decl');
  if (inherit) scope.bind('base', typed(inherit.namedChildren.map((c) => writtenType(c, source)).find((type) => type !== null) ?? null));
  return scope;
}

const typed = (type: WrittenType | null): Bound => (type === null ? {} : { type });

/** The type `defn` declares, as its own members have it. */
function ownType(defn: SyntaxNode, source: string): WrittenType | null {
  const declared = defn.namedChildren.find((c) => c.type === 'type_name');
  const id = declared?.childForFieldName('type_name') ?? declared?.namedChild(0);
  return declared && id ? { kind: 'name', name: withTypeArguments(getNodeText(id, source), declaredTypeParameters(declared).length) } : null;
}

/** What the name `name` binds that a pattern writes alone: a lowercase one is always a new value; a capitalised one is a new value unless a case of the name is in scope there. */
const aloneInPattern = (name: string): Bound => (name.charAt(0) === name.charAt(0).toLowerCase() ? {} : { unlessCase: true });

/** Binds in `into` the names `pattern` binds. */
export function bindPattern(pattern: SyntaxNode, source: string, into: Scope): void {
  const add = (name: string | null, bound?: Bound): void => {
    if (name !== null) into.bind(name, bound);
  };
  switch (pattern.type) {
    case 'typed_pattern': {
      const inner = pattern.namedChild(0);
      if (!inner) return;
      // `r: Repo` types the name. Around anything else — `(x: int, y) : Result`, a member's
      // arguments and its result type — the annotation is not the name's: what is inside says.
      if (inner.type === 'identifier_pattern' && inner.namedChildCount === 1) {
        const type = pattern.namedChildren.slice(1).map((c) => writtenType(c, source)).find((t) => t !== null);
        add(singleName(inner.namedChild(0), source), typed(type ?? null));
      } else {
        bindPattern(inner, source, into);
      }
      return;
    }
    case 'type_check_pattern': {
      const as = pattern.namedChildren.find((c) => c.type === 'identifier');
      if (as) add(getNodeText(as, source));
      return;
    }
    case 'identifier_pattern': {
      // `x` binds `x`; `Some v`, `Circle r` name a case, then bind what its fields hold:
      // a name written as a field holds that field.
      const [head, ...fields] = pattern.namedChildren;
      if (fields.length === 0) {
        const name = singleName(head ?? null, source);
        if (name !== null) add(name, aloneInPattern(name));
        return;
      }
      const casePath = head ? pathOf(head, source) : null;
      // An active pattern that takes more than the value it matches is given expressions first, which bind nothing.
      const declared = casePath?.segments.length === 1 ? into.around?.localCase(casePath.segments[0]!) : undefined;
      if (declared && declared.takes > 1) {
        for (const matched of fields.slice(declared.takes - 1)) bindPattern(matched, source, into);
        return;
      }
      const items = fields.length === 1 && fields[0]!.type === 'paren_pattern' ? tuplePatternItems(fields[0]!) : fields;
      items.forEach((item) => {
        const written = item.type === 'identifier_pattern' && item.namedChildCount === 1 ? item.namedChild(0) : null;
        const name = singleName(written, source);
        if (name !== null && casePath) add(name, aloneInPattern(name));
        else bindPattern(item, source, into);
      });
      return;
    }
    case 'field_pattern': {
      // `{ Name = n }` names a field, and binds what it holds.
      const [, held] = codeChildren(pattern);
      if (held) bindPattern(held, source, into);
      return;
    }
    case 'identifier':
      add(getNodeText(pattern, source));
      return;
    default:
      for (const c of pattern.namedChildren) {
        // A type written in a pattern binds nothing.
        if (c.type.endsWith('_type')) continue;
        if (PATH_NODES.has(c.type)) add(singleName(c, source));
        else bindPattern(c, source, into);
      }
  }
}
