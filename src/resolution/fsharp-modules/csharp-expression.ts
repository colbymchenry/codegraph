/**
 * What a C# expression gives by the way it is written: the type and the value
 * of a literal, and what an operator makes of its operands (C# language
 * specification, "Literals", "Numeric promotions", "Constant expressions").
 *
 * What an operator that a type declares gives is not told here: operands are
 * the types C# itself has operators for, or the answer is `NOT_TOLD`.
 */
import { basicType, CSHARP_BASIC_TYPES, heldByNullable, nullableOf, UNKNOWN, type BasicType, type DotnetType } from '../dotnet-type';
import { hasToken, type SyntaxNode } from '../csharp-syntax';
import type { Argument } from '../overload-choice';

/** What an expression gives. */
export interface Given {
  type: DotnetType;
  /** Its value where it is a constant whole number, by which C# converts it; null for what is no constant, undefined where that is not told. */
  constant: Argument<DotnetType>['constant'];
}

export const NOT_TOLD: Given = { type: UNKNOWN, constant: undefined };

/** A value that is no constant whole number. */
export const varying = (type: DotnetType): Given => ({ type, constant: null });

const OF_CSHARP: ReadonlySet<string> = new Set<BasicType>(Object.values(CSHARP_BASIC_TYPES));

/** The name of a type C# itself has operators for; null for any other. */
const basicNameOf = (type: DotnetType): BasicType | null => (type.is === 'known' && OF_CSHARP.has(type.name) ? (type.name as BasicType) : null);

const INT_BOUND = 2n ** 31n;
const LONG_BOUND = 2n ** 63n;

/** The types of a whole number, with the values each holds, narrowest first. */
const WHOLE: ReadonlyArray<{ type: BasicType; unsigned: boolean; long: boolean; greatest: bigint }> = [
  { type: 'System.Int32', unsigned: false, long: false, greatest: INT_BOUND - 1n },
  { type: 'System.UInt32', unsigned: true, long: false, greatest: 2n * INT_BOUND - 1n },
  { type: 'System.Int64', unsigned: false, long: true, greatest: LONG_BOUND - 1n },
  { type: 'System.UInt64', unsigned: true, long: true, greatest: 2n * LONG_BOUND - 1n },
];

/** A whole number as it is written: `0xFF_FFul` is 65535, with the suffix `ul`. */
function wholeNumber(text: string): { value: bigint; suffix: string } {
  const digits = text.toLowerCase().split('_').join('');
  let end = digits.length;
  while (digits[end - 1] === 'u' || digits[end - 1] === 'l') end--;
  return { value: BigInt(digits.slice(0, end)), suffix: digits.slice(end) };
}

/** The whole number `text` writes: of the first type that holds it and that its suffix allows. */
function ofWhole(text: string): Given {
  const { value, suffix } = wholeNumber(text);
  const type = WHOLE.find((t) => value <= t.greatest && (t.unsigned || !suffix.includes('u')) && (t.long || !suffix.includes('l')));
  return type ? { type: basicType(type.type), constant: value } : NOT_TOLD;
}

/** What the literal `node` gives; null for syntax that is no literal, or one that has no type of its own (`null`). */
export function givenByLiteral(node: SyntaxNode): Given | null {
  switch (node.type) {
    case 'integer_literal': return ofWhole(node.text);
    case 'real_literal': {
      const suffix = node.text.slice(-1).toLowerCase();
      return { type: basicType(suffix === 'f' ? 'System.Single' : suffix === 'm' ? 'System.Decimal' : 'System.Double'), constant: undefined };
    }
    case 'string_literal':
    case 'verbatim_string_literal':
    case 'raw_string_literal':
      // `"a"u8` is no string.
      return hasToken(node, 'string_literal_encoding') ? NOT_TOLD : varying(basicType('System.String'));
    case 'interpolated_string_expression': return varying(basicType('System.String'));
    case 'boolean_literal': return varying(basicType('System.Boolean'));
    case 'character_literal': return { type: basicType('System.Char'), constant: undefined };
    default: return null;
  }
}

/** What a cast to `type` makes of `operand`; a constant the type does not hold is not worked out. */
export function givenByCast(type: DotnetType, { constant }: Given): Given {
  const whole = WHOLE.find((t) => t.type === basicNameOf(type));
  const holds = constant != null && whole !== undefined && constant <= whole.greatest && constant >= (whole.unsigned ? 0n : -whole.greatest - 1n);
  return { type, constant: constant === null ? null : holds ? constant : undefined };
}

/** The types C# has no arithmetic of its own for: it makes them an `int` first. */
const NARROW: ReadonlySet<string> = new Set<BasicType>(['System.SByte', 'System.Byte', 'System.Int16', 'System.UInt16', 'System.Char']);
const ARITHMETIC: ReadonlySet<string> = new Set<BasicType>([
  'System.Int32', 'System.UInt32', 'System.Int64', 'System.UInt64', 'System.IntPtr', 'System.UIntPtr', 'System.Single', 'System.Double', 'System.Decimal',
]);
const WHOLE_NUMBERS: ReadonlySet<string> = new Set<BasicType>(['System.Int32', 'System.UInt32', 'System.Int64', 'System.UInt64', 'System.IntPtr', 'System.UIntPtr']);
const REAL: readonly BasicType[] = ['System.Decimal', 'System.Double', 'System.Single'];

/** The type C# computes with for a number of type `name`; null for no number. */
const computedAs = (name: BasicType | null): BasicType | null => (name === null ? null : NARROW.has(name) ? 'System.Int32' : ARITHMETIC.has(name) ? name : null);

/** Whether a value of `type` is a whole number, which says a place in an array. */
export function isWholeNumber(type: DotnetType): boolean {
  const computed = computedAs(basicNameOf(type));
  return computed !== null && WHOLE_NUMBERS.has(computed);
}

/** The numbers without a sign that C# makes a `uint` by itself. */
const WITHOUT_SIGN: ReadonlySet<string> = new Set<BasicType>(['System.Byte', 'System.UInt16', 'System.Char', 'System.UInt32']);

/** The type two numbers are both made for an operator between them ("Binary numeric promotions"); null where there is none, or it is not told. */
function computedTogether(left: Given, right: Given): BasicType | null {
  const names = [left, right].map((one) => basicNameOf(heldByNullable(one.type) ?? one.type));
  const computed = names.map(computedAs);
  const [a, b] = computed;
  if (!a || !b) return null;
  if (a === b) return a;
  const real = REAL.find((name) => computed.includes(name));
  if (real) return real === 'System.Decimal' && (computed.includes('System.Double') || computed.includes('System.Single')) ? null : real;
  if (computed.includes('System.IntPtr') || computed.includes('System.UIntPtr')) return null;
  const unsigned = computed.includes('System.UInt64') ? 'System.UInt64' : computed.includes('System.UInt32') ? 'System.UInt32' : null;
  if (unsigned === null || (unsigned === 'System.UInt32' && computed.includes('System.Int64'))) return 'System.Int64';
  const at = computed[0] === unsigned ? 1 : 0;
  if (WITHOUT_SIGN.has(names[at]!)) return unsigned;
  // A constant that is not negative is made the unsigned type of the other.
  const { constant } = [left, right][at]!;
  if (constant === undefined) return null;
  if (constant !== null && constant >= 0n) return unsigned;
  return unsigned === 'System.UInt32' ? 'System.Int64' : null;
}

/** The constant two constants make: null where one of them is none, undefined where it is not worked out. */
function constantOf(left: Given, right: Given, made: (a: bigint, b: bigint) => bigint | undefined): Given['constant'] {
  if (left.constant === null || right.constant === null) return null;
  return left.constant === undefined || right.constant === undefined ? undefined : made(left.constant, right.constant);
}

/** What the operator `operator` before `operand` gives; `literal` is the text of an operand that is a whole number's literal. */
export function givenByUnary(operator: string, operand: Given, literal: string | null): Given {
  const held = heldByNullable(operand.type);
  const name = basicNameOf(held ?? operand.type);
  const lifted = (type: DotnetType, constant: Given['constant']): Given => (held ? varying(nullableOf(type)) : { type, constant });
  if (operator === '!') return name === 'System.Boolean' ? lifted(basicType(name), null) : NOT_TOLD;
  if (operator === '++' || operator === '--') return name !== null && computedAs(name) !== null ? varying(operand.type) : NOT_TOLD;
  const computed = computedAs(name);
  if (computed === null) return NOT_TOLD;
  switch (operator) {
    case '+': return lifted(basicType(computed), operand.constant);
    case '-': {
      if (literal !== null) {
        // The least `int` and `long` are written as a number one past what the type holds.
        const { value, suffix } = wholeNumber(literal);
        if (value === INT_BOUND && suffix === '') return { type: basicType('System.Int32'), constant: -value };
        if (value === LONG_BOUND && !suffix.includes('u')) return { type: basicType('System.Int64'), constant: -value };
      }
      if (computed === 'System.UInt64' || computed === 'System.UIntPtr') return NOT_TOLD;
      return lifted(basicType(computed === 'System.UInt32' ? 'System.Int64' : computed), operand.constant == null ? operand.constant : -operand.constant);
    }
    case '~': {
      if (!WHOLE_NUMBERS.has(computed)) return NOT_TOLD;
      const isSigned = computed === 'System.Int32' || computed === 'System.Int64';
      return lifted(basicType(computed), operand.constant == null ? operand.constant : isSigned ? -operand.constant - 1n : undefined);
    }
    default: return NOT_TOLD;
  }
}

/** What the operator `operator` between `left` and `right` gives. */
export function givenByBinary(operator: string, left: Given, right: Given): Given {
  const [heldLeft, heldRight] = [heldByNullable(left.type), heldByNullable(right.type)];
  const names = [basicNameOf(heldLeft ?? left.type), basicNameOf(heldRight ?? right.type)] as const;
  if (names[0] === null || names[1] === null) return NOT_TOLD;
  const isLifted = heldLeft !== null || heldRight !== null;
  const lifted = (type: BasicType, constant: Given['constant']): Given => (isLifted ? varying(nullableOf(basicType(type))) : { type: basicType(type), constant });
  const areTruths = names[0] === 'System.Boolean' && names[1] === 'System.Boolean';
  const together = computedTogether(left, right);
  switch (operator) {
    case '==':
    case '!=':
    case '<':
    case '>':
    case '<=':
    case '>=': return varying(basicType('System.Boolean'));
    case '&&':
    case '||': return areTruths ? varying(basicType('System.Boolean')) : NOT_TOLD;
    case '&':
    case '|':
    case '^':
      if (areTruths) return lifted('System.Boolean', null);
      return together && WHOLE_NUMBERS.has(together) ? lifted(together, constantOf(left, right, () => undefined)) : NOT_TOLD;
    case '<<':
    case '>>':
    case '>>>': {
      const shifted = computedAs(names[0]);
      return shifted && WHOLE_NUMBERS.has(shifted) && computedAs(names[1]) === 'System.Int32' ? lifted(shifted, constantOf(left, right, () => undefined)) : NOT_TOLD;
    }
    case '+':
      if (names.includes('System.String')) return varying(basicType('System.String'));
      return together ? lifted(together, constantOf(left, right, (a, b) => a + b)) : NOT_TOLD;
    case '-': return together ? lifted(together, constantOf(left, right, (a, b) => a - b)) : NOT_TOLD;
    case '*': return together ? lifted(together, constantOf(left, right, (a, b) => a * b)) : NOT_TOLD;
    case '/':
    case '%': return together ? lifted(together, constantOf(left, right, () => undefined)) : NOT_TOLD;
    default: return NOT_TOLD;
  }
}
