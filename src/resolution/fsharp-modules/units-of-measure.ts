/**
 * Units of measure (F# language specification, "Units of Measure"): `float<m/s>`
 * times `float<s>` is a `float<m>`, and two units are one where what divides
 * them is no unit. To the core a number with a unit is of a type nothing is known of.
 */
import type { WrittenUnit } from '../../extraction/languages/fsharp-store';
import { dotnetLibrary } from '../dotnet-library';
import { isMeasured, resolved, unknownType, withoutUnit, type HowMade, type Requirement, type Type, type Variable } from '../fsharp-inference';
import { HALF, NO_UNIT, baseUnit, measureMade, measureMaker, measureName, measureNamed, powerOf, unitsProduct, unitsTimes, unitsToPower, type Measure, type Power } from './measure';
import type { FsharpRules, TypesRead } from '../fsharp-rules';

const NO_TYPES: readonly Type[] = [];

/** A unit of measure as a type: one type for one measure, however the code writes it. */
const UNITS: HowMade = {
  none: measureName(NO_UNIT),
  asTold: (type) => {
    const measure = measureOf(type);
    return measure && { how: UNITS, key: measureName(measure), arguments: NO_TYPES };
  },
};

function measureType(measure: Measure): Type {
  return { is: 'made', how: UNITS, key: measureName(measure), arguments: NO_TYPES };
}

/**
 * A unit of measure as far as it is told: its units, and among them, under a name of its own, each type a use is
 * yet to settle. A type parameter is a unit as any other where the code that names it is written.
 */
interface OpenMeasure {
  units: Measure;
  open: ReadonlyMap<string, Variable>;
}

const NOTHING_OPEN: ReadonlyMap<string, Variable> = new Map();
const OPEN_UNIT = '$';
const MINUS_ONE: Power = { over: -1, under: 1 };

/** The name a type parameter goes by as a unit: one the code only names, which F# may make another type, is told apart. */
function parameterUnit(parameter: Type & { is: 'parameter' }): string {
  return `${parameter.declared ? "'" : "'~"}${parameter.name}`;
}

const isNamedOnlyUnit = (unit: string): boolean => unit.startsWith("'~");

/** `a b`; null where two types yet to be settled go by one name. */
function openTimes(a: OpenMeasure, b: OpenMeasure): OpenMeasure | null {
  for (const [name, variable] of b.open) if ((a.open.get(name) ?? variable) !== variable) return null;
  const units = unitsTimes(a.units, b.units);
  return { units, open: new Map([...a.open, ...b.open].filter(([name]) => units.some((u) => u.unit === name))) };
}

function openToPower(a: OpenMeasure, power: Power): OpenMeasure {
  const units = unitsToPower(a.units, power);
  return { units, open: units.length === 0 ? NOTHING_OPEN : a.open };
}

/** The unit of measure `type` is, as far as it is told; null for any other type, and where part of it is not read. */
function openMeasureOf(type: Type): OpenMeasure | null {
  const known = resolved(type);
  switch (known.is) {
    case 'variable': {
      const variable = known.of;
      if (variable.partial || variable.id < 0) return null;
      const name = OPEN_UNIT + variable.id;
      return { units: baseUnit(name), open: new Map([[name, variable]]) };
    }
    case 'parameter': return { units: baseUnit(parameterUnit(known)), open: NOTHING_OPEN };
    case 'made': {
      const written = known.how === UNITS ? measureNamed(known.key) : null;
      if (!written) return null;
      // What was open when the type was made stands in its arguments, in the order of the names.
      let whole: OpenMeasure | null = { units: written.filter((u) => !u.unit.startsWith(OPEN_UNIT)), open: NOTHING_OPEN };
      for (const [i, place] of written.filter((u) => u.unit.startsWith(OPEN_UNIT)).entries()) {
        const held = known.arguments[i];
        const inner = held ? openMeasureOf(held) : null;
        whole = whole && inner && openTimes(whole, openToPower(inner, place.power));
      }
      return whole;
    }
    default: return null;
  }
}

/** A unit of measure as a type: a type yet to be settled alone is that type. */
function openMeasureType(measure: OpenMeasure): Type {
  const places = measure.units.filter((u) => measure.open.has(u.unit));
  const asType = (unit: string): Type => ({ is: 'variable', of: measure.open.get(unit)! });
  const [only] = places;
  if (only && measure.units.length === 1 && only.power.over === 1 && only.power.under === 1) return asType(only.unit);
  return { is: 'made', how: UNITS, key: measureName([...measure.units.filter((u) => !measure.open.has(u.unit)), ...places]), arguments: places.map((u) => asType(u.unit)) };
}

/** The unit of measure `type` is; null for any other type, and for a unit not told whole. */
function measureOf(type: Type): Measure | null {
  const measure = openMeasureOf(type);
  return measure && measure.open.size === 0 ? measure.units : null;
}

const isUnit = (type: Type): type is Type & { is: 'made' } => type.is === 'made' && type.how === UNITS;

/**
 * The unit of measure `type` is wherever it stands; null for a type parameter, which is a unit only where one is
 * taken, and for a unit not told whole.
 */
function measureAlone(type: Type): Measure | null {
  const known = resolved(type);
  return isUnit(known) ? measureOf(known) : null;
}

/** The unit the type `type` was declared as (`[<Measure>] type m`), by the project or the library, or is another name of; null for any other. */
function unitDeclared(type: Type): Measure | null {
  const known = resolved(type);
  switch (known.is) {
    case 'made': return measureAlone(known);
    case 'project': return known.declarations.every((d) => d.decorators?.includes('Measure') === true) ? baseUnit(`F# ${known.path}`) : null;
    case 'library': {
      const maker = measureMaker(known.entity.fullName, known.entity.kind === 'measure');
      return maker && measureMade(maker, known.entity.fullName, known.arguments.map(unitDeclared));
    }
    default: return null;
  }
}

/** The measure `units` write, each unit read as the type of `read` in its place; null where one is not told. */
function measureWritten(units: readonly WrittenUnit[], read: readonly Type[]): Measure | null {
  return unitsProduct(units.map((written, i) => {
    const unit = measureOf(read[i]!);
    const power = powerOf(written.over, written.under);
    return unit && power ? unitsToPower(unit, power) : null;
  }));
}

/** What a number is written with, as the unit it is whatever names it: a type parameter is one there. */
function unitTaken(type: Type): Type {
  const known = resolved(type);
  return known.is === 'parameter' ? { is: 'made', how: UNITS, key: measureName(baseUnit(OPEN_UNIT)), arguments: [known] } : type;
}

/**
 * Make two units of measure one: what divides them is no unit, and a type yet to be settled in it is whatever
 * makes it so (`'u cm` and `1` are one where `'u` is `cm^-1`).
 */
function unifyMeasures(x: Type, y: Type, types: TypesRead): void {
  const [a, b] = [openMeasureOf(x), openMeasureOf(y)];
  const apart = a && b && openTimes(a, openToPower(b, MINUS_ONE));
  if (!apart) {
    types.leaveUntold(x);
    types.leaveUntold(y);
    return;
  }
  const [settled] = apart.open;
  if (!settled) {
    if (apart.units.length > 0 && !(apart.units.some((u) => isNamedOnlyUnit(u.unit)) && types.narrows())) types.mismatch(x, y);
    return;
  }
  const [name, variable] = settled;
  const { power } = apart.units.find((u) => u.unit === name)!;
  const rest: OpenMeasure = { units: apart.units.filter((u) => u.unit !== name), open: new Map([...apart.open].filter(([other]) => other !== name)) };
  types.bind(variable, openMeasureType(openToPower(rest, powerOf(-power.under, power.over)!)));
}

/**
 * The operator `requirement` names where `number` is a number with a unit of measure, which no declaration
 * states: `*` and `/` multiply and divide the units, `sqrt` halves their powers, `atan2` gives a number with no
 * unit, and adding, subtracting, negating and `abs` keep the unit (F# language specification, "Simulation of
 * Solutions for Member Constraints"). False for any other operator.
 */
function ofMeasured(requirement: Requirement, number: Type & { is: 'library' }, types: TypesRead): boolean {
  const withUnit = (unit: Type): Type => ({ is: 'library', entity: number.entity, arguments: [unit] });
  /** The unit of an operand, which is such a number too: none, where it is the number alone. */
  const unitOf = (operand: Type): OpenMeasure | null => {
    const unit = types.open();
    types.fits(() => types.unify(operand, withUnit(unit)));
    return openMeasureOf(unit);
  };
  const withUnits = (measure: OpenMeasure | null): Type => withUnit(measure ? openMeasureType(measure) : types.untold());
  const gives = (type: Type): true => {
    types.fits(() => types.unify(requirement.gives, type));
    return true;
  };
  const [first, second] = requirement.takes;
  switch (requirement.name) {
    case '(*)':
    case '(/)': {
      if (!first || !second) return false;
      const [left, right] = [unitOf(first), unitOf(second)];
      return gives(withUnits(left && right && openTimes(left, requirement.name === '(*)' ? right : openToPower(right, MINUS_ONE))));
    }
    case 'Sqrt': {
      const unit = first ? unitOf(first) : null;
      return gives(withUnits(unit && openToPower(unit, HALF)));
    }
    case 'Atan2':
    case '(+)':
    case '(-)':
    case '(%)':
    case '(~-)':
    case '(~+)':
    case 'Abs':
      for (const operand of requirement.takes) types.fits(() => types.unify(operand, number));
      return gives(requirement.name === 'Atan2' ? withoutUnit(number) : number);
    default:
      return false;
  }
}

export const unitsOfMeasure: FsharpRules = {
  typeOfExpression(expr, _expected, types) {
    if (expr.e !== 'measured') return null;
    const number = resolved(types.typeOf(expr.of, undefined));
    const entity = number.is === 'library' ? dotnetLibrary().measured(number.entity) : null;
    return entity ? { is: 'library', entity, arguments: [unitTaken(types.written(expr.unit))] } : types.untold();
  },

  typeWritten(type, { read, parts, alone }) {
    if (isMeasured(read)) return { ...read, arguments: read.arguments.map(unitTaken) };
    const product = (factors: ReadonlyArray<Measure | null>): Type | null => {
      const measure = unitsProduct(factors);
      return measure && measureType(measure);
    };
    switch (type.kind) {
      case 'measure': {
        const measure = measureWritten(type.units, parts);
        return measure && measureType(measure);
      }
      // `kg * m` is written as a tuple's type is, and `kg m` as `m` of `kg` is.
      case 'tuple': return type.struct ? null : product(parts.map(measureAlone));
      case 'name': {
        const factors = parts.map(measureAlone);
        const own = unitDeclared(read);
        if (own) return product([...factors, own]) ?? unknownType();
        const last = factors.length > 0 && factors.every((unit) => unit !== null) ? unitDeclared(alone()) : null;
        return last && product([...factors, last]);
      }
      default: return null;
    }
  },

  unify(a, b, types) {
    // One with a type yet to be settled in it is made one with another by what divides them.
    const settles = (unit: Type, other: Type): boolean => isUnit(unit) && (other.is !== 'variable' || unit.arguments.some((held) => held.is !== 'parameter'));
    if (settles(a, b) || settles(b, a)) {
      unifyMeasures(a, b, types);
      return true;
    }
    // A number with a unit of measure is the number alone where the unit is none.
    const unitWhereAlone = (measured: Type, alone: Type): Type | null => {
      const plain = isMeasured(measured) ? withoutUnit(measured) : null;
      return isMeasured(measured) && plain?.is === 'library' && alone.is === 'library' && plain.entity === alone.entity ? (measured.arguments[0] ?? null) : null;
    };
    const unit = unitWhereAlone(a, b) ?? unitWhereAlone(b, a);
    if (unit) types.unify(unit, measureType(NO_UNIT));
    return unit !== null;
  },

  simulates(requirement, of, types) {
    const number = of.find(isMeasured);
    return number !== undefined && ofMeasured(requirement, number, types);
  },
};
