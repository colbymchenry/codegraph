/**
 * Members an `inline` declaration requires of types it leaves open (F#
 * language specification, "Member Constraints" and "Solving Member
 * Constraints"): `let inline total a b = a + b` calls the `+` of whatever type
 * a use of `total` gives it, and `(^T: (static member Zero: ^T) ())` names
 * the member outright.
 */
import { resolved, rewritten, type Requirement, type Type, type Variable } from '../fsharp-inference';
import type { FsharpRules, TypesRead } from '../fsharp-rules';

const NO_TYPES: readonly Type[] = [];

const isUnit = (type: Type): boolean => type.is === 'library' && type.entity.fullName === 'Microsoft.FSharp.Core.Unit';

/** `requirement` as one use of the declaration has it: of types of its own where the declaration leaves them open. */
function asUsed(requirement: Requirement, types: TypesRead): Requirement {
  const made = new Map<Variable | string, Type>();
  const opened = (type: Type): Type => rewritten(type, (leaf) => {
    if (leaf.is === 'variable' && leaf.of.partial) return leaf;
    const { key, atLeast, kinds } = leaf.is === 'variable' ? { key: leaf.of, ...leaf.of } : { key: leaf.name, atLeast: leaf.limit?.atLeast ?? NO_TYPES, kinds: leaf.limit?.kinds ?? [] };
    const own = made.get(key) ?? types.limited(atLeast, kinds);
    made.set(key, own);
    return own;
  });
  return { ...requirement, of: requirement.of.map(opened), takes: requirement.takes.map(opened), gives: opened(requirement.gives), unpreferred: true };
}

export const memberConstraints: FsharpRules = {
  typeOfExpression(expr, _expected, types) {
    if (expr.e !== 'trait') return null;
    const of = expr.of.map((type) => types.written(type));
    const signature = resolved(types.written(expr.signature));
    // What the member is given: first the value it is read on, where it is not static.
    const args = types.typesGiven(expr);
    const method = signature.is === 'function' && (expr.accessor === undefined || expr.accessor === 'get') ? signature : null;
    const from = method ? resolved(method.from) : null;
    const stated = from === null || isUnit(from) ? NO_TYPES : from.is === 'tuple' ? from.items : [from];
    const gives = method ? method.to : expr.accessor === 'set' ? types.known('Microsoft.FSharp.Core.Unit') : signature;
    const own = expr.isStatic ? args : args.slice(1);
    if (own.length === stated.length) own.forEach((type, i) => types.coerce(type, stated[i]!));
    else if (from && own.length === 1) types.coerce(own[0]!, from);
    types.require({ of, name: expr.accessor ? `${expr.accessor}_${expr.name}` : expr.name, isStatic: expr.isStatic, takes: args, gives, settled: false, at: expr.at });
    return gives;
  },

  leftToUses(requirement, atEnd, types) {
    const sources = requirement.of.map(resolved);
    // Of a type that is not read, nothing is known: neither here nor at a use.
    if (sources.some((source) => source.is === 'variable' && source.of.partial)) return null;
    if (!atEnd) return { calls: [] };
    const found = types.lookedFor(asUsed(requirement, types));
    // Where the types told have one member it can mean and no more, F# has that called, whatever a use brings.
    if (found?.isSole && !sources.some((source) => source.is === 'variable' && source.of.mayBeTold === true)) return null;
    // A use calls one of the members the types told have, or one of its own types.
    return { calls: found?.call ? [{ ...found.call, unpreferred: { another: true } }] : [] };
  },
};
