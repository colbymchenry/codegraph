/**
 * Format strings: a string literal written where a format is taken is one
 * (F# language specification, "String Literals as Format Strings"), and what
 * it formats is read from its text: `sprintf "%d of %s"` takes a number and a
 * string.
 */
import { curried, functionOf, isFormat, resolved, type Type } from '../fsharp-inference';
import type { FsharpRules, TypesRead } from '../fsharp-rules';

/**
 * What one place of a format string takes: `%b`, `%s`, `%c` and `%M` a value of one type; `%d` and its like an
 * integer, `%f` and its like a number with a fraction, `%O` and `%A` any value; `%a` a function that writes a
 * value, and the value; `%t` a function that writes; `*`, for a width or a precision, an `int`.
 */
type FormatHole = 'bool' | 'string' | 'char' | 'decimal' | 'integer' | 'fraction' | 'any' | 'writerAndValue' | 'writer' | 'width';

const FORMAT_HOLES: Readonly<Record<string, FormatHole>> = {
  b: 'bool', s: 'string', c: 'char', M: 'decimal',
  d: 'integer', i: 'integer', u: 'integer', x: 'integer', X: 'integer', o: 'integer', B: 'integer',
  e: 'fraction', E: 'fraction', f: 'fraction', F: 'fraction', g: 'fraction', G: 'fraction',
  O: 'any', A: 'any', a: 'writerAndValue', t: 'writer',
};

/** The escapes that write a character by its number, which may be a `%`: a verbatim or a triple-quoted string has none. */
const NUMBERED_ESCAPES = 'uUx0123456789';

/** What the string literal written `text` takes as a format, in order; null where that is not read whole. */
function formatHoles(text: string): FormatHole[] | null {
  if (text.startsWith('"') && !text.startsWith('"""')) {
    for (let at = text.indexOf('\\'); at >= 0; at = text.indexOf('\\', at + 2)) if (NUMBERED_ESCAPES.includes(text[at + 1] ?? '')) return null;
  }
  const holes: FormatHole[] = [];
  const isDigit = (at: number): boolean => text.charCodeAt(at) >= 48 && text.charCodeAt(at) <= 57;
  let at = 0;
  /** A width or a precision: digits, or `*` for one the call gives. */
  const size = (): void => {
    if (text[at] === '*') {
      holes.push('width');
      at++;
    } else while (isDigit(at)) at++;
  };
  while (at < text.length) {
    if (text[at++] !== '%') continue;
    while (at < text.length && '-+0 #'.includes(text[at]!)) at++;
    size();
    if (text[at] === '.') {
      at++;
      size();
    }
    // `%ld`: a length F# reads and makes nothing of.
    if (text[at] === 'l' || text[at] === 'L') at++;
    const place = text[at++];
    if (place === '%') continue;
    const hole = place === undefined ? undefined : FORMAT_HOLES[place];
    if (!hole) return null;
    holes.push(hole);
  }
  return holes;
}

/** What a place of a format takes: one value, and for `%a` a function that writes a value into `state`, then the value. */
function takenBy(hole: FormatHole, state: Type, residue: Type, types: TypesRead): Type[] {
  switch (hole) {
    case 'bool': return [types.known('System.Boolean')];
    case 'string': return [types.known('System.String')];
    case 'char': return [types.known('System.Char')];
    case 'decimal': return [types.known('System.Decimal')];
    case 'width': return [types.known('System.Int32')];
    // Which of the numbers, and which value, is the argument's to say.
    case 'integer': case 'fraction': return [types.limited([], [hole])];
    case 'any': return [types.open()];
    case 'writer': return [functionOf(state, residue)];
    case 'writerAndValue': {
      const value = types.open();
      return [functionOf(state, functionOf(value, residue)), value];
    }
  }
}

export const formatStrings: FsharpRules = {
  typeOfExpression(expr, expected, types) {
    const format = expected ? resolved(expected) : null;
    if (expr.e !== 'const' || expr.type !== 'string' || !format || !isFormat(format)) return null;
    for (const value of expr.filled ?? []) types.typeOf(value, undefined);
    const [printer, state, residue, result, ...more] = format.arguments;
    const holes = formatHoles(expr.format ?? '');
    if (!holes || !printer || !state || !residue || !result) {
      types.leaveUntold(format);
      return format;
    }
    // The format is a function of what its places take, one after another, that gives what the formatting gives.
    types.unify(printer, curried(holes.flatMap((hole) => takenBy(hole, state, residue, types)), result));
    for (const other of more) types.leaveUntold(other);
    return format;
  },
};
