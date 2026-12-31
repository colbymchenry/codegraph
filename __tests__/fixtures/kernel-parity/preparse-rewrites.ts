// Every shape of TypeScript's pre-parse hook outside Flow: `export type *`
// blanked where a statement starts (and its re-exports read as written), and
// variance annotations blanked in a declaration's type parameters.
export type * from './types';
export type * as Shapes from "./shapes";
export { a, type B } from './a'; export type * from './b';
/* a block comment */export type * from './c';
export * from './d';
// export type * from './in-a-comment';
const s = 'export type * from "./in-a-string"';

export interface Effect<out A, in E = never, in out R = unknown> {
  run(e: E): A;
}

export declare abstract class Box<in T, const out U extends Record<string, (x: [T, U]) => {}>> {
  put(t: T): void;
}

type Sink<const in T> = (t: T) => void;
type Pair<in /* a comment */ out K, out V = "a>,b"> = [K, V];
async function* stream<out T>(xs: T[]): AsyncGenerator<T> {
  for (const x of xs) yield x;
}
function last<in out T>(xs: T[]): T { return xs[xs.length - 1]; }
export default class Holder<out T> { value!: T; }

// Prose that looks like a list: (a, in turn, out of reach)
function prose(a: number, b: number) { return a < b ? f(a, inner) : g(b, outer); }
let words = [x, in_place, out_of_band];
