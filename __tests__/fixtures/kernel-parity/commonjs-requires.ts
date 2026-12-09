// TypeScript with CommonJS: `import x = require()` is an import statement
// already, so commonJsRequireRefs skips it by the text before the call on its
// line; a plain require is the file's import of the module, once. Variance
// annotations make TypeScript's hook rewrite the text, which the references
// are read from (the reference reads `this.source`, the text the hook wrote).
import fs = require('fs');
import path = require("./path");
import type Types = require('./types');
export import Reexported = require('./reexported');
const later = require('./path');
const util = require('./util');
const pkg = require('typescript');
// const commented = require('./commented');

export interface Effect<out A, in E> {
  run(e: E): A;
}

export class Loader<in out T> {
  load(name: string): T {
    return require(`./loaders/${name}`) as T;
  }
  plain(): unknown {
    return require('../plain');
  }
}

export function use(): void {
  later.read(fs, path, util, pkg);
}
