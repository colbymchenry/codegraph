/**
 * Units of measure, as F# multiplies and divides them: `m / s * s` is `m`, and `m / m` is no unit at all
 * (F# language specification, "Units of Measure").
 */

/** A whole number over a whole number above zero, in lowest terms. */
export interface Power {
  over: number;
  under: number;
}

/** One base unit to a power that is not zero. */
export interface UnitPower {
  /** What tells the unit from every other: the declaration it is. */
  unit: string;
  power: Power;
}

/** A unit of measure: its base units, each once and in the order of their names. None is a number without a unit. */
export type Measure = readonly UnitPower[];

export const NO_UNIT: Measure = [];

function greatestCommonDivisor(a: number, b: number): number {
  let [x, y] = [Math.abs(a), Math.abs(b)];
  while (y !== 0) [x, y] = [y, x % y];
  return x;
}

/** `over / under` in lowest terms; null for nothing under the line. */
export function powerOf(over: number, under: number): Power | null {
  if (under === 0 || !Number.isInteger(over) || !Number.isInteger(under)) return null;
  const divisor = greatestCommonDivisor(over, under) * (under < 0 ? -1 : 1);
  return { over: over / divisor, under: under / divisor };
}

const WHOLE: Power = { over: 1, under: 1 };

function added(a: Power, b: Power): Power {
  return powerOf(a.over * b.under + b.over * a.under, a.under * b.under)!;
}

function multiplied(a: Power, b: Power): Power {
  return powerOf(a.over * b.over, a.under * b.under)!;
}

export function baseUnit(unit: string): Measure {
  return [{ unit, power: WHOLE }];
}

/** `a b`: the units of both, a unit they share to the sum of its powers. */
export function unitsTimes(a: Measure, b: Measure): Measure {
  const powers = new Map(a.map((u) => [u.unit, u.power]));
  for (const { unit, power } of b) {
    const held = powers.get(unit);
    powers.set(unit, held ? added(held, power) : power);
  }
  return [...powers].filter(([, power]) => power.over !== 0).map(([unit, power]) => ({ unit, power })).sort((x, y) => (x.unit < y.unit ? -1 : x.unit > y.unit ? 1 : 0));
}

/** `a ^ power`. */
export function unitsToPower(a: Measure, power: Power): Measure {
  return power.over === 0 ? NO_UNIT : a.map((u) => ({ unit: u.unit, power: multiplied(u.power, power) }));
}

/** `a / b`. */
export function unitsOver(a: Measure, b: Measure): Measure {
  return unitsTimes(a, unitsToPower(b, { over: -1, under: 1 }));
}

/** One text for one measure, however it was written. */
export function measureKey(measure: Measure): string {
  return JSON.stringify(measure.map((u) => [u.unit, u.power.over, u.power.under]));
}

/** The measure `measureKey` wrote. */
export function measureOfKey(key: string): Measure {
  return (JSON.parse(key) as Array<[string, number, number]>).map(([unit, over, under]) => ({ unit, power: { over, under } }));
}

const MEASURE = 'measure ';

/** The name a unit of measure goes by where types are told apart by their names. */
export function measureName(measure: Measure): string {
  return MEASURE + measureKey(measure);
}

/** The measure `measureName` named; null for any other name. */
export function measureNamed(name: string): Measure | null {
  return name.startsWith(MEASURE) ? measureOfKey(name.slice(MEASURE.length)) : null;
}

export const HALF: Power = { over: 1, under: 2 };

/** What a library type says of a unit of measure: a unit itself, or one of the types FSharp.Core puts units together with. */
export type MeasureMaker = 'unit' | 'product' | 'inverse' | 'none';

const MAKERS: ReadonlyMap<string, MeasureMaker> = new Map<string, MeasureMaker>([
  ['Microsoft.FSharp.Core.CompilerServices.MeasureProduct`2', 'product'],
  ['Microsoft.FSharp.Core.CompilerServices.MeasureInverse`1', 'inverse'],
  ['Microsoft.FSharp.Core.CompilerServices.MeasureOne', 'none'],
]);

/** What the library type `fullName` says of a unit of measure; null for a type that says nothing of one. */
export function measureMaker(fullName: string, isUnit: boolean): MeasureMaker | null {
  return isUnit ? 'unit' : (MAKERS.get(fullName) ?? null);
}

/** The measure the library type `fullName` is, written with the measures `of`; null where one of those is not told. */
export function measureMade(maker: MeasureMaker, fullName: string, of: ReadonlyArray<Measure | null>): Measure | null {
  const [first, second] = of;
  switch (maker) {
    case 'unit': return baseUnit(fullName);
    case 'none': return NO_UNIT;
    case 'inverse': return first ? unitsOver(NO_UNIT, first) : null;
    case 'product': return first && second ? unitsTimes(first, second) : null;
  }
}

/** The product of `factors`: no unit for none of them, and null where one is not told. */
export function unitsProduct(factors: ReadonlyArray<Measure | null>): Measure | null {
  let product: Measure = NO_UNIT;
  for (const factor of factors) {
    if (!factor) return null;
    product = unitsTimes(product, factor);
  }
  return product;
}

/** Whether `name` is one `measureName` gives. */
export function isMeasureName(name: string): boolean {
  return name.startsWith(MEASURE);
}
