/**
 * Units of measure multiplied and divided as F# does it: two ways of
 * writing one unit are one measure, and a unit divided by itself is none.
 */
import { describe, it, expect } from 'vitest';
import {
  HALF,
  NO_UNIT,
  baseUnit,
  isMeasureName,
  measureMade,
  measureMaker,
  measureName,
  measureNamed,
  powerOf,
  unitsOver,
  unitsProduct,
  unitsTimes,
  unitsToPower,
} from '../src/resolution/fsharp-modules/measure';

const [cm, sec, gram] = [baseUnit('cm'), baseUnit('sec'), baseUnit('gram')];
const squared = powerOf(2, 1)!;

describe('a power of a unit', () => {
  it('is kept in lowest terms, with what is under the line above zero', () => {
    expect(powerOf(2, 4)).toEqual({ over: 1, under: 2 });
    expect(powerOf(3, -6)).toEqual({ over: -1, under: 2 });
    expect(powerOf(0, 5)).toEqual({ over: 0, under: 1 });
  });

  it('is none with nothing under the line, or with a part that is no whole number', () => {
    expect(powerOf(1, 0)).toBeNull();
    expect(powerOf(1.5, 2)).toBeNull();
  });
});

describe('units of measure', () => {
  it('are one measure in whatever order they are multiplied', () => {
    expect(unitsTimes(gram, cm)).toEqual(unitsTimes(cm, gram));
    expect(measureName(unitsTimes(unitsTimes(gram, cm), sec))).toBe(measureName(unitsTimes(sec, unitsTimes(cm, gram))));
  });

  it('add the powers of a unit both hold, and drop one that comes to none', () => {
    expect(unitsTimes(cm, cm)).toEqual(unitsToPower(cm, squared));
    expect(unitsOver(cm, cm)).toEqual(NO_UNIT);
    expect(unitsOver(unitsTimes(cm, sec), sec)).toEqual(cm);
    expect(unitsTimes(unitsOver(cm, sec), unitsOver(sec, cm))).toEqual(NO_UNIT);
  });

  it('halve their powers under a square root', () => {
    expect(unitsToPower(unitsToPower(cm, squared), HALF)).toEqual(cm);
    expect(unitsToPower(cm, HALF)).toEqual([{ unit: 'cm', power: { over: 1, under: 2 } }]);
    expect(unitsTimes(unitsToPower(cm, HALF), unitsToPower(cm, HALF))).toEqual(cm);
  });

  it('are none to the power of nothing', () => {
    expect(unitsToPower(unitsTimes(cm, sec), powerOf(0, 1)!)).toEqual(NO_UNIT);
  });

  it('multiply to no unit for no factor, and to nothing told where one factor is not', () => {
    expect(unitsProduct([])).toEqual(NO_UNIT);
    expect(unitsProduct([cm, unitsOver(NO_UNIT, sec)])).toEqual(unitsOver(cm, sec));
    expect(unitsProduct([cm, null])).toBeNull();
  });
});

describe('the name a measure goes by', () => {
  it('is read back as the measure it names', () => {
    const speed = unitsOver(cm, unitsToPower(sec, squared));
    expect(measureNamed(measureName(speed))).toEqual(speed);
    expect(measureNamed(measureName(NO_UNIT))).toEqual(NO_UNIT);
  });

  it('is told from the name of any other type', () => {
    expect(isMeasureName(measureName(cm))).toBe(true);
    expect(isMeasureName('System.Double')).toBe(false);
    expect(measureNamed('System.Double')).toBeNull();
  });
});

describe('the types FSharp.Core writes a measure with', () => {
  const made = (fullName: string, of: Parameters<typeof measureMade>[2], isUnit = false) => {
    const maker = measureMaker(fullName, isUnit);
    return maker && measureMade(maker, fullName, of);
  };

  it('are a product, an inverse and no unit', () => {
    expect(made('Microsoft.FSharp.Core.CompilerServices.MeasureProduct`2', [cm, sec])).toEqual(unitsTimes(cm, sec));
    expect(made('Microsoft.FSharp.Core.CompilerServices.MeasureInverse`1', [sec])).toEqual(unitsOver(NO_UNIT, sec));
    expect(made('Microsoft.FSharp.Core.CompilerServices.MeasureOne', [])).toEqual(NO_UNIT);
  });

  it('are a unit of their own where the library declares one', () => {
    expect(made('Microsoft.FSharp.Data.UnitSystems.SI.UnitSymbols.m', [], true)).toEqual(baseUnit('Microsoft.FSharp.Data.UnitSystems.SI.UnitSymbols.m'));
  });

  it('say nothing of a measure where they are any other type, or where a part is not told', () => {
    expect(made('System.Double', [])).toBeNull();
    expect(made('Microsoft.FSharp.Core.CompilerServices.MeasureProduct`2', [cm, null])).toBeNull();
  });
});
