/**
 * Every shape of Flow syntax TypeScript's pre-parse hook blanks
 * (blankFlowSyntax), in a `.js` file with the pragma, read as TSX.
 *
 * @flow strict
 */

import typeof Default from './types';
import typeof * as Everything from './everything';
import type { Shape } from './shape';
import { make } from './make';

export opaque type Token = string;
opaque type Secret: string = string;

export type Exact = {| a: number, b: ?string |};
export type Inexact = { a: number, ... };
export type Maybe = Array<?Exact>;

export function check(input: ?Shape, callback: (?Error) => void): ?Token {
  const rest = { ...input };
  return make(input, rest, callback);
}

export class Store<T> {
  items: Array<?T> = [];
  add(item: ?T): void { this.items.push(item); }
}

export type * from './more-types';
export * from './plain';
