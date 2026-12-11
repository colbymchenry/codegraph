/**
 * `extractImportMappings` and `extractReExports` (src/resolution/import-resolver.ts) in the
 * native kernel (codegraph-kernel/src/resolve/import_mappings.rs), list for list, through
 * `debugResolveLookup('extractImportMappings' | 'extractReExports', …)`
 * (docs/design/kernel-resolution.md, "Import mappings and re-exports").
 *
 * - The written cases: every input the reference's own tests hand the two functions
 *   (`fixtures/kernel-resolve/import-mappings-cases.json`, captured from those test files), as
 *   written and with CRLF line ends, and every quirk the port's comment lists.
 * - Every text of a few tokens over each family's alphabet, every statement of a small import
 *   grammar, and random texts in every language (`scripts/resolve-imports-proof.mjs` runs the
 *   large sweeps, with the reference in both of V8's regexp engines).
 * - The Unicode version: a character that is `ID_Start` (and `L`) in 17.0 and not in 16.0,
 *   asked under each, and under a version the kernel does not hold ("not exact").
 * - Texts of megabytes on the shapes where the reference reads more than it needs, bounded in
 *   time and held to the reference on a small copy (the reference never gets the large one).
 *
 * Skipped when no kernel is built (CODEGRAPH_KERNEL_EXPECT=1 makes that a failure elsewhere).
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as resolver from '../src/resolution/import-resolver';
import { getKernel } from '../src/extraction/kernel/loader';
// @ts-expect-error: an ES module script without types.
import { ALPHABETS, ENUMERATIONS, FAMILY_OF, FAMILY_VOCAB, FUNCTIONS, GRAMMAR, LANGUAGES, crlf, damaged, enumerate, grammarTexts, kernelAnswers, kernelTime, randomText, refAnswer, rng, verdict } from '../scripts/resolve-imports-lib.mjs';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || !!process.env.CODEGRAPH_KERNEL_PATH;

interface Case {
  test: string;
  fn: string;
  lang: string;
  text: string;
}

describe.skipIf(!kernelBuilt)('import mappings and re-exports in the native kernel', () => {
  const kernel = () => getKernel()!;

  /** Each text through `fn` under `lang`: the kernel's answer is the reference's (or "not exact" exactly where the reference's holds a lone surrogate). */
  function same(fn: string, lang: string, texts: string[]): number {
    const port: string[] = kernelAnswers(kernel(), fn, lang, texts);
    const bad: unknown[] = [];
    let nonEmpty = 0;
    texts.forEach((t, i) => {
      const ref = refAnswer(resolver, fn, lang, t);
      if (ref !== '[]') nonEmpty++;
      const v = verdict(ref, port[i]);
      if (v !== 'same' && v !== 'notExact' && bad.length < 3) bad.push({ fn, lang, verdict: v, text: t, ref, port: port[i] });
    });
    expect(bad).toEqual([]);
    return nonEmpty;
  }

  it('gives the reference answer on every input of the reference tests, as written and with CRLF', () => {
    const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'kernel-resolve', 'import-mappings-cases.json'), 'utf8')) as { cases: Case[] };
    expect(cases.length).toBeGreaterThan(400);
    const tests = new Set(cases.map((c) => c.test));
    for (const t of ['import-type-modifier.test.ts', 'ts-type-modifier-imports.test.ts', 'import-default-as.test.ts', 'go-import-package-names.test.ts', 'python-module-resolution.test.ts', 'resolution.test.ts']) {
      expect(tests.has(t), t).toBe(true);
    }
    let nonEmpty = 0;
    for (const c of cases) {
      // Each case under its own function and language, and under the other function.
      for (const fn of FUNCTIONS) nonEmpty += same(fn, c.lang, [c.text, crlf(c.text)]);
    }
    expect(nonEmpty).toBeGreaterThan(300);
  });

  it('keeps every quirk of the reference', () => {
    const ts = [
      // `import from 'x'` binds nothing and moves the scan past it.
      "import from 'x'; import a from 'y'",
      'import from from "x"',
      // The namespace identifier gives back the `from` it ends with.
      "import * as nsfrom 'x'",
      "import * as from 'x'",
      "export * as nsfrom 'x'",
      // `type` read as a name before `from`, as a modifier before a name.
      "import type from 'x'", "import type T from 'x'", "import typeof T from 'x'", "import type, { a } from 'x'",
      "import type {a} from 'x'", "import defer * as ns from 'x'", "import typeofx from 'x'", 'import type fromx from "x"',
      // A brace in a string name or a comment ends the list; a `${` is no binding.
      `import { "a}b" as c } from 'x'`, "import { a /* } */, b } from 'x'", 'const s = `import ${name} from \'${src}\'`',
      // The source runs to the next quote of either kind.
      `import a from 'b"c'`,
      // String names, escapes decoded; a namespace's string name is not.
      String.raw`import { "\u{41}\x42\n\u{110000}\u\x" as a, "\0" as b } from 'x'`,
      String.raw`export * as "a\u{41}" from 'x'`, `export * as "" from 'x'`, `export { "a,b" as c, 'd' } from 'x'`,
      // Lookbehind: no `.`, `$` or identifier unit before the keyword.
      "x.import a from 'x'", "$import a from 'x'", "aimport a from 'x'", "@import { a } from 'x'",
      // JSDoc `@import` lists lose a `*` at a line's start unless a `/` follows.
      "/**\n * @import {\n *   A,\n *   B\n * } from './t'\n */", "/** @import { A,\r * B, */ C } from 'x' */",
      "/** @import {A,\u{2028} * B, \u{2029}\t*C,\n */D} from 'x' */",
      // stripJsComments reads strings across lines and knows no regex literal.
      "const t = \"Don't\";\n// export * from 'a'\nexport * from 'b'", "/'/; export { a } from 'x' //'",
      "/* export * from 'a'", "`${'`'}` export * from 'b'",
      // require: a relative module's call result binds nothing; any destructured item binds itself.
      "const a = require('./a')(opts)", "const a = require('a')(opts)", "var b = require('./b') . c, d = require('d')",
      "const { a: b, c, ...d, e = 1 } = require('x')", "const {\n a\n b } = require('x')", "let x = require ( 'y' )",
    ];
    for (const fn of FUNCTIONS) for (const lang of ['typescript', 'javascript', 'vue']) same(fn, lang, ts);
    const python = [
      'from  import x', 'from x import  ;', 'from x import (a,\n b as c,\n)', 'from x import a, \\\n b', 'from . import *', 'import a.b as c, d.',
      'import  ;', '\timport a', 'from x import a # b, c', '"""\nfrom x import a\n"""\nfrom y import b', 'from x import a\r\nfrom y import b',
      'from from import import', 'from x import (a', 'from x.import import b',
    ];
    for (const fn of FUNCTIONS) same(fn, 'python', python);
    const go = [
      'import (\n  "fmt" // for printing\n  y "a/v3"\n  . "dot"\n  _ "blank"\n  9abc "x"\n)\nfunc main() {}',
      'import "github.com/cheggaaa/pb/v3"\nimport v3 "go.etcd.io/etcd/client/v3"',
      'import (\n"a/go-x"\n"b/go-x"\n)', 'import ( )', 'import ()', '/*/\nfunc x()\nimport "a"', '/*\nfunc x()\n*/\ntype y\nimport "a"',
      'import \'a\'', 'import "gopkg.in/yaml.v3"', 'import "a/é-b"', 'import "a/v"', 'import "v2"',
    ];
    same('extractImportMappings', 'go', go);
    const java = [
      'import a.b.C;', 'import static a.b.C.d;', 'import a.b.*;', 'import x.Y as Z', 'import static;', 'import static\nimport foo;',
      '/* import a.B; */ import c.D;', '// /* \n */ import e.F;', 'import a.\n', '  \n\n import a.B\n', 'import a.b.C\r\nimport d.E;', '/* import a.B;',
    ];
    for (const lang of ['java', 'kotlin']) same('extractImportMappings', lang, java);
    same('extractImportMappings', 'php', ['use A\\B\\C;', 'use D as E;', 'because Foo;', 'use A\\{B, C};', 'use  as;', 'use A as B as C;']);
    const c = ['#include <a/b.h>', '  #  include "c.hpp"', '#include <a.h.h>', '#include "x.cc.inl"', '#include <.h>', '#include <a/>', '#include<a.h>', '\n\n  \n#include <a.h>'];
    for (const lang of ['c', 'cpp']) same('extractImportMappings', lang, c);
    same('extractImportMappings', 'ruby', ["require 'a'", "import a from 'b'"]);
  });

  // One test per alphabet and way of joining, each well under two seconds here.
  for (const e of ENUMERATIONS as Array<{ alphabet: string; langs: string[]; fns: string[]; wrap?: (t: string) => string }>) {
    for (const join of ['', ' ']) {
      const alpha: string[] = ALPHABETS[e.alphabet];
      const n = alpha.length > 20 ? 3 : 4;
      const name = `${e.alphabet}${e.wrap ? ` in ${e.wrap('…')}` : ''}${join ? ', one space apart' : ''}`;
      it(`gives the reference answer on every text of up to ${n} tokens: ${name}`, () => {
        let texts = 0;
        for (const lang of e.langs) {
          for (const fn of e.fns) {
            for (const b of enumerate(alpha, n, 20000, join)) {
              same(fn, lang, e.wrap ? b.map(e.wrap) : b);
              texts += b.length;
            }
          }
        }
        expect(texts).toBeGreaterThan(1000);
      });
    }
  }

  for (const family of ['python', 'go', 'java', 'php', 'c']) {
    it(`gives the reference answer on every statement of the ${family} import grammar`, () => {
      let texts = 0;
      // Go's grammar is the largest: every third statement here (the sweep runs every one).
      const stride = family === 'go' ? 3 : 1;
      for (const all of grammarTexts(family)) {
        const b = all.filter((_t: string, k: number) => k % stride === 0);
        for (const lang of GRAMMAR[family].langs) for (const fn of FUNCTIONS) same(fn, lang, b);
        texts += b.length;
      }
      expect(texts).toBeGreaterThan(100);
    });
  }

  it('gives the reference answer on random texts in every language, and on damaged copies', () => {
    const r = rng(20261209);
    for (const lang of LANGUAGES) {
      const vocab = FAMILY_VOCAB[FAMILY_OF[lang]];
      const texts = Array.from({ length: 1500 }, () => randomText(r, vocab));
      const more = texts.slice(0, 200).flatMap((t) => damaged(r, t));
      for (const fn of FUNCTIONS) same(fn, lang, [...texts, ...more, ...texts.slice(0, 200).map(crlf)]);
    }
  });

  it('reads ID_Start and L from the tables of the Unicode version, and is not exact without them', () => {
    // U+10940 is ID_Start and L in Unicode 17.0, and neither in 16.0.
    const t = "import \u{10940} from 'm'";
    const go = 'import "a/go-\u{10940}b"';
    const want17 = JSON.stringify([{ localName: '\u{10940}', exportedName: 'default', source: 'm', isDefault: true, isNamespace: false }]);
    expect(kernelAnswers(kernel(), 'extractImportMappings', 'typescript', [t], '16.0')).toEqual(['[]']);
    expect(kernelAnswers(kernel(), 'extractImportMappings', 'typescript', [t], '17.0')).toEqual([want17]);
    // Go: the name goimports assumes (`go-` dropped, cut at the first code point outside
    // [\p{L}\p{Nd}_]) is `\u{10940}b` in 17.0 and empty (no mapping) in 16.0.
    const goUnaliased = { localName: 'go-\u{10940}b', exportedName: '*', source: 'a/go-\u{10940}b', isDefault: false, isNamespace: true };
    expect(kernelAnswers(kernel(), 'extractImportMappings', 'go', [go], '16.0')).toEqual([JSON.stringify([goUnaliased])]);
    expect(kernelAnswers(kernel(), 'extractImportMappings', 'go', [go], '17.0')).toEqual([JSON.stringify([goUnaliased, { ...goUnaliased, localName: '\u{10940}b' }])]);
    expect(kernelAnswers(kernel(), 'extractImportMappings', 'go', [go, 'import "a/go-b"'], '15.1')).toEqual(['null', JSON.stringify([{ ...goUnaliased, localName: 'go-b', source: 'a/go-b' }, { ...goUnaliased, localName: 'b', source: 'a/go-b' }])]);
    // A version the kernel holds no tables for: not exact where a property outside ASCII is
    // asked, exact where none is.
    expect(kernelAnswers(kernel(), 'extractImportMappings', 'typescript', [t, "import a from 'é'", "import é from 'x'"], '15.1')).toEqual(['null', JSON.stringify([{ localName: 'a', exportedName: 'default', source: 'é', isDefault: true, isNamespace: false }]), 'null']);
    expect(kernelAnswers(kernel(), 'extractReExports', 'typescript', ['export * as é from "x"', "export * from 'é'"], '15.1')).toEqual(['null', JSON.stringify([{ kind: 'wildcard', source: 'é' }])]);
    // Under the running Node's version the reference decides (16.0 here; 17.0 on the Linux image).
    if (['16.0', '17.0'].includes(process.versions.unicode)) {
      same('extractImportMappings', 'typescript', [t, "import { \u{10940} } from 'm'", "import * as a\u{10940} from 'm'"]);
      same('extractReExports', 'typescript', ["export * as \u{10940} from 'm'"]);
      same('extractImportMappings', 'go', [go, 'import "\u{10940}"']);
    }
  });

  it('answers "not exact" for a field the kernel cannot hold, and only for a field it pushes', () => {
    const lone = "import a from '\ud800'";
    expect(kernelAnswers(kernel(), 'extractImportMappings', 'typescript', [lone])).toEqual(['null']);
    // The same source with nothing bound: the reference's answer is [] and so is the port's.
    same('extractImportMappings', 'typescript', ["import from '\ud800'", "const { , } = require('\ud800')", lone]);
    same('extractReExports', 'typescript', ["export { , } from '\ud800'", "export * from '\udc00'"]);
  });

  // Texts of megabytes, one test per shape. The port's time at four million units against one
  // million: about four times for a linear pass, sixteen for one that grows with the square
  // (each the least of two runs, under 8 times plus 20 ms for timer noise); and an absolute
  // bound (LARGEST_4M_MS). A measurement can be slowed by the machine (a pause of tens of
  // milliseconds inside one call, or a machine under a load of sixty): a ratio or a bound that
  // looks at or over its limit has that size, and the one before it, measured again until it does
  // not, six times more at most, and is judged by the least of each, which a quadratic port does
  // not escape: every one of its readings at four million units is about sixteen times its
  // reading at one million, so the least at four million is still about sixteen times the least
  // at one million, never under eight. The reference only answers a copy of 5,000 units:
  // several shapes cost it the square of the size.
  // The largest least time at four million units measured on a Mac with a load average of 22:
  // 208.6 ms (goImports; pythonImports 122.8, imports 85.6, every other shape under 80). Twenty
  // times that allows a machine six times slower under load.
  const LARGEST_4M_MS = 4200;
  const SHAPES: Record<string, [string, (k: number) => string]> = {
    imports: ['typescript', (k) => `import { a${k}, b${k} as c${k} } from './m${k % 97}';\nconst f${k} = require('g');\n`],
    unclosed: ['typescript', (k) => `import { a${k}, b${k}\nexport { c${k}\n`],
    blankRun: ['typescript', () => `import${' \n'.repeat(200)}{ a } from 'm';\n`],
    unclosedQuote: ['typescript', (k) => `import a${k} from '\n`],
    commentOpen: ['typescript', () => `/* export { a } from 'm'\n`],
    oneLine: ['typescript', (k) => `import a${k} from 'm'; export * from 'n'; `],
    pythonUnclosed: ['python', (k) => `from m${k} import (a, b\n${' \n'.repeat(50)}`],
    pythonImports: ['python', (k) => `from .m${k} import (a, b as c)\nimport d${k}.e as f\n`],
    goUnclosed: ['go', (k) => `import (\n\t"a${k}"\n`],
    // Many imports of distinct names: a lookup by name per import once made this the square.
    goImports: ['go', (k) => `import a${k} "x/y${k}"\nimport (\n\t"fmt"\n\tb "c/v2"\n\t"d/go-e${k}"\n)\n`],
    java: ['java', () => `import${' \n'.repeat(200)}a.B\n`],
    javaCommentOpen: ['java', () => `/* import a.B;\n`],
    c: ['cpp', () => `${' \r\n'.repeat(200)}#include <a.h\n`],
    php: ['php', (k) => `use A\\B${k} as C `],
  };
  const build = (make: (k: number) => string, units: number) => {
    const parts: string[] = [];
    let size = 0;
    for (let k = 0; size < units; k++) {
      const p = make(k);
      parts.push(p);
      size += p.length;
    }
    return parts.join('').slice(0, units);
  };
  for (const [shape, [lang, make]] of Object.entries(SHAPES)) {
    it(`is linear on a text of megabytes: ${shape}`, { timeout: 60_000 }, () => {
      const fns = ['typescript', 'python'].includes(lang) ? FUNCTIONS : ['extractImportMappings'];
      for (const fn of fns) {
        same(fn, lang, [build(make, 5_000)]);
        const texts = [build(make, 1_000_000), build(make, 4_000_000)];
        const times: number[][] = [[], []];
        const measure = (i: number): void => {
          times[i]!.push(kernelTime(kernel(), fn, lang, [texts[i]!]));
        };
        const least = (xs: number[]): number => Math.min(...xs);
        const over = (): boolean => least(times[1]!) >= 8 * least(times[0]!) + 20 || least(times[1]!) >= LARGEST_4M_MS;
        for (let k = 0; k < 2; k++) (measure(0), measure(1));
        for (let again = 0; again < 6 && over(); again++) (measure(0), measure(1));
        const shown = `${fn} ${shape}: ${times[0]!.map((x) => x.toFixed(1)).join(', ')} ms, then ${times[1]!.map((x) => x.toFixed(1)).join(', ')} ms`;
        expect(least(times[1]!), shown).toBeLessThan(8 * least(times[0]!) + 20);
        expect(least(times[1]!), shown).toBeLessThan(LARGEST_4M_MS);
      }
    });
  }
});
