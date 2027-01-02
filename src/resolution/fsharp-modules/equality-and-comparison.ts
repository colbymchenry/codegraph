/**
 * Which types F# equates and compares by what they hold (F# language
 * specification, "Equality, Hashing, and Comparison"): a record, a union and
 * a struct are, unless an attribute takes that away or a part of them is not
 * equated or compared.
 */
import type { Node } from '../../types';
import { implementsType } from '../dotnet-library';
import type { DotnetType } from '../dotnet-type';
import type { Asked, Held, ShapesDeclared } from '../fsharp-given-bases';
import type { FsharpRules } from '../fsharp-rules';

const COMPARABLE = 'System.IComparable';
const STRUCTURAL_EQUATABLE = 'System.Collections.IStructuralEquatable';
/** The attributes of a type F# writes no equality for, nor comparison. */
const OWN_EQUALITY = ['NoEquality', 'ReferenceEquality', 'CustomEquality', 'IsByRefLike'];

/** Whether the values of a project type are equated, or compared, where its type parameters are types that hold `given`: ones that are, where not said. */
interface Question {
  asked: Asked;
  type: Node;
  given: readonly Held[];
}

interface Answer {
  question: Question;
  held: Held;
}

function all(held: Iterable<Held>): Held {
  let told: Held = 'yes';
  for (const one of held) {
    if (one === 'no') return 'no';
    if (one === 'unknown') told = 'unknown';
  }
  return told;
}

/** What F# gives the types of one project, asked type by type. */
class ByParts {
  /** What is said of each question so far; between two calls of `holds`, what is so. */
  private readonly answers = new Map<string, Answer>();
  /** Those that may still change. */
  private open: Answer[] = [];

  constructor(private readonly declared: ShapesDeclared) {}

  /** Whether F# gives `type` the interfaces of equality, or of comparison: none where an attribute says the type does without or has its own. */
  given(asked: Asked, type: Node): Held {
    const shape = this.declared.shapeOf(type);
    if (!shape) return 'unknown';
    // An exception's fields alone say whether it is equated.
    if (shape.is === 'exception') return this.holds(asked, type);
    const without = asked === 'equality' ? OWN_EQUALITY : [...OWN_EQUALITY, 'NoComparison', 'CustomComparison'];
    return without.some((name) => shape.hasAttribute(name)) ? 'no' : this.holds(asked, type);
  }

  /**
   * A type that holds itself is equated where all else it holds is. So each type is taken to be, those it holds
   * after it, and the answers are read from one another until none of them changes: they only ever turn to the worse.
   */
  private holds(asked: Asked, type: Node): Held {
    const question: Question = { asked, type, given: [] };
    this.soFar(question);
    // What a question rests on is asked while it is read, and stands after it.
    for (const answer of this.open) answer.held = this.read(answer.question);
    this.open.reverse();
    for (let changed = true; changed; ) {
      changed = false;
      for (const answer of this.open) {
        const held = this.read(answer.question);
        changed ||= held !== answer.held;
        answer.held = held;
      }
    }
    this.open = [];
    return this.soFar(question);
  }

  private soFar(question: Question): Held {
    const key = `${question.asked} ${question.type.id} ${question.given.join()}`;
    let answer = this.answers.get(key);
    if (!answer) {
      this.answers.set(key, (answer = { question, held: 'yes' }));
      this.open.push(answer);
    }
    return answer.held;
  }

  private read({ asked, type, given }: Question): Held {
    const shape = this.declared.shapeOf(type);
    if (!shape) return asked === 'equality' || type.kind === 'enum' ? 'yes' : this.declared.namesComparable(type);
    if (shape.hasAttribute('NoEquality') || (asked === 'comparison' && ['NoComparison', 'ReferenceEquality'].some((name) => shape.hasAttribute(name)))) return 'no';
    switch (shape.is) {
      case 'enum': return 'yes';
      case 'delegate': return asked === 'equality' ? 'yes' : 'no';
      case 'class':
      case 'interface': return asked === 'equality' ? 'yes' : this.declared.namesComparable(type);
      case 'alias':
      case 'other': return 'unknown';
      case 'exception':
        if (asked === 'comparison') return 'no';
        break;
      case 'record':
      case 'union':
      case 'struct':
        if (asked === 'equality' ? shape.hasAttribute('ReferenceEquality') || shape.hasAttribute('CustomEquality') : shape.hasAttribute('CustomComparison')) return 'yes';
    }
    const own = new Map(shape.typeParameters.map((name, i) => [name, given[i] ?? 'yes']));
    return this.allOf(shape.parts(), ({ type: part, always }) => {
      const held = this.partHolds(asked, part, own);
      return held === 'no' && !always ? 'unknown' : held;
    });
  }

  private allOf<T>(parts: readonly T[], holds: (part: T) => Held): Held {
    return all((function* () { for (const part of parts) yield holds(part); })());
  }

  /** Whether values of `type` are equated, or compared; `own` says so of each type parameter it names. */
  private partHolds(asked: Asked, type: DotnetType, own: ReadonlyMap<string, Held>): Held {
    const each = (types: readonly DotnetType[]): Held => this.allOf(types, (t) => this.partHolds(asked, t, own));
    switch (type.is) {
      case 'own': return own.get(type.name) ?? 'unknown';
      case 'array': return this.partHolds(asked, type.of, own);
      case 'tuple': return each(type.items);
      case 'function': return 'no';
      case 'pointer': return asked === 'equality' ? 'yes' : 'no';
      case 'made': return each(type.arguments);
      case 'declared': {
        const [declaration] = type.declarations;
        const count = this.declared.shapeOf(declaration)?.typeParameters.length ?? 0;
        return this.soFar({ asked, type: declaration, given: Array.from({ length: count }, (_, i) => (type.arguments?.[i] ? this.partHolds(asked, type.arguments[i]!, own) : 'unknown')) });
      }
      case 'known': {
        const entity = this.declared.library.entity(type.name);
        if (!entity) return 'unknown';
        // A number with a unit of measure is as the number alone.
        if (entity.unmeasured) return 'yes';
        const isTuple = type.name.startsWith('System.Tuple`') || type.name.startsWith('System.ValueTuple`');
        const structural = isTuple || entity.inFSharpCore;
        if (asked === 'comparison') return !implementsType(entity, COMPARABLE) ? 'no' : structural ? each(type.arguments) : 'yes';
        if (!structural) return 'yes';
        // What else of FSharp.Core has no equality the library read does not say.
        return implementsType(entity, STRUCTURAL_EQUATABLE) || implementsType(entity, COMPARABLE) ? each(type.arguments) : 'unknown';
      }
      case 'outside': case 'chosen': case 'named': case 'open': case 'unknown': return 'unknown';
    }
  }
}

export const equalityAndComparison: FsharpRules = {
  givenByParts(declared) {
    const byParts = new ByParts(declared);
    return (asked, type) => byParts.given(asked, type);
  },
};
