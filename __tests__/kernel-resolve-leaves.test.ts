/**
 * The text leaves of resolution in the native kernel
 * (docs/design/kernel-resolution.md, "The text leaves"): strip-comments.ts,
 * jsx-code.ts and cpp-raw-strings.ts against their ports
 * (codegraph-kernel/src/resolve/strip.rs, jsx_code.rs, cpp_raw_strings.rs),
 * unit for unit, through `debugResolveStep('json:<step>', …)`.
 *
 * - Written cases: the references' own tests and every quirk their comments
 *   and the ports' comments list.
 * - Every text of a few tokens over each function's own alphabet (a small
 *   size here; `scripts/resolve-leaves-parity.mjs enumerate` runs the large
 *   one), random texts, and this repository's own sources with damaged and
 *   scrambled copies.
 * - A text of megabytes per function, bounded in time, on the shapes where the
 *   reference reads more than the text (the port must not), each answer checked
 *   against one built by hand and held to the reference on a small copy.
 *
 * Skipped when no kernel is built (CODEGRAPH_KERNEL_EXPECT=1 makes that a failure elsewhere).
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as strip from '../src/resolution/strip-comments';
import * as jsx from '../src/resolution/jsx-code';
import * as cpp from '../src/resolution/cpp-raw-strings';
import { getKernel } from '../src/extraction/kernel/loader';
import type { ResolutionContext } from '../src/resolution/types';
// @ts-expect-error: an ES module script without types.
import { ALPHABETS, damaged, enumerate, enumerationSize, makeLeaves, randomText, rng, scrambled } from '../scripts/resolve-leaves-lib.mjs';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || !!process.env.CODEGRAPH_KERNEL_PATH;

type Input = string | [string, number, Array<[number, Array<[number, number]>]>];
interface Leaves {
  FUNCTIONS: Record<string, Array<{ step: string; arg: string; ref(input: Input): string }>>;
  compare(step: unknown, inputs: Input[], maxDiffs?: number): { texts: number; differences: unknown[]; differenceCount: number };
  inputsFor(name: string, t: string): Input[];
  cppLineInputs(t: string): Input[];
}

describe.skipIf(!kernelBuilt)('the text leaves in the native kernel', () => {
  const kernel = () => getKernel()!;
  let cached: Leaves | null = null;
  const leaves = (): Leaves =>
    (cached ??= makeLeaves({ strip, jsx, cpp, stripSource: fs.readFileSync(path.join(REPO, 'src', 'resolution', 'strip-comments.ts'), 'utf8'), kernel: kernel() }));

  /** Every step of `name` gives the reference's answer on each input. */
  function same(name: string, inputs: Input[]): number {
    let texts = 0;
    for (const step of leaves().FUNCTIONS[name]!) {
      const r = leaves().compare(step, inputs, 3);
      expect(r.differences, name).toEqual([]);
      texts += r.texts;
    }
    return texts;
  }
  /** A text through every function, as the real-project sweep does. */
  function everywhere(texts: string[]): void {
    for (const name of Object.keys(leaves().FUNCTIONS)) same(name, texts.flatMap((t) => leaves().inputsFor(name, t)));
  }
  const step = (name: string, text: string, arg = ''): string => kernel().debugResolveStep!(name, text, arg);
  const nonCode = (t: string) => cpp.cppNonCodeLines('f.cc', { readFile: () => t } as unknown as ResolutionContext);

  describe('written cases', () => {
    const CASES: Record<string, string[]> = {
      stripPython: [
        "x = 1  # path('/fake/', V)\nreal = 2", '"""\npath(\'/in-docstring/\', View)\n"""\nreal = 1\n', "path('#/fragment/', View)\n",
        "'''a\\'''b'''", '"""unterminated\nx # y', "'#' # c", '"a\\"# b" # c', '"open\n# c', '\r\n# c\r\n', '"""a""""', "''''", '#',
      ],
      stripRuby: [
        "=begin\nget '/fake'\n=end\nget '/real'\n", '=begin\nx\n=end y\nz', '  =begin\n  =end\nx', 'x =begin\n=end', '=beginx\n =endx\n# c',
        '\r=begin\n=end', 'a\r\n=begin\n=end\n', '"#" # c', "'a\\'#' # c", '=begin no end\n# x', '=begin\n\t=end', '=begin', '\n\n=begin\n=end\n=begin\n=end',
      ],
      stripRust: [
        '/* outer /* inner */ still in outer */ .route("/real", get(h))', '/* /* */', "'a // b' // c", "fn f<'a>(x: &'a str) // c",
        '"a\n// b" // c', 'r#"// x"#', "'\\'' // c", '/*/ x */', '"\\', "'", '/* a */ /* b',
      ],
      stripErlang: ['$% x % c', '$\\% % c', '"%" % c', "'%' % c", '"a\n%b" % c', '$', '%', '$\\', '"\\', '%%\n%'],
      stripPhp: [
        "// Route::get('/a')\n# Route::get('/b')\n/* Route::get('/c') */\nReal::go();", '# a\r\nb', '`/* x`', "'#' # c", '<<<EOS\n# x\nEOS;', '"a\n# b"', '/*',
      ],
      stripGo: ['// r.GET("/fake", h)\nr.GET(`/real`, h2)\n', '`/*` // x', '`a\n// b` // c', "'\\'' // c", '"/*" /* c */', '"a\n// b"', '`', '/**/'],
      stripCStyle: ['\'"\' // x\n" // y', '`a\n// b` // c', '/* open', '"a\\\n// b"', '// @GetMapping("/fake")\n@GetMapping("/real")', "a // b\r\nc"],
      stripCStyleSingleQuotes: ['\'"\' // x', "'a\\'b' // c", '"https://example.com/path"', "/* a */ 'b' // c", '`${"//"}` // d'],
      blankStringContents: [
        'const a = b + c;\n', 'const a = "x y"; const b = \'z\';\n', 'const t = `one\ntwo ${x}\nthree`;\n', 'const t = `one\r\ntwo`;\r\n',
        'const s = "say \\"hi\\"";\n', 'const s = "a\\\nb"; const c = 1;\n', 'const s = "open\nconst c = 1;\n', 'const s = "\\', 'const t = `runs\nto the end',
        "const r = /it's/; const s = 'x';\n", 'const r = /[/"]/g; f("a");\n', 'const x = a / b; const s = "/";\n', "function f() { return /'/.test(s); }\n",
        "const s = 'café 🚀'; const t = `é\n🚀`;\n", '', '"', 'x = /a/; y = (/[/]/)', `${' '.repeat(40)}/'a'/ 'b'`, "$return /'/", "a /'/", "﻿/'/'x'",
        "xreturn /'/ 'b'", '/a\\\n/', "'a\\\nb'", "x = /[a/]/ 'q'",
      ],
      templateLiteralTextAt: [
        'const a = `TEXT ${CODE} MORE`;\nAFTER', 'const a = `x ${`inner`} y\nTAIL\n`;', 'const re = /[`]/g;\nAFTER', 'const s = `h-${t.replace(/[}`]/g, "")} TAIL`;\nAFTER',
        '// a ` b\nconst s = "`" + \'`\';\n/* ` */\nconst h = (a + b) / 2 + "`";\nAFTER', 'if (ok) /`/.test(s)\nAFTER', '`${{a}}`', '`${}`', '`a${b}`/`/', 'x = a\n/`/',
        'typeof /`/', 'instanceof/`/', 'xinstanceof /`/`', '$in /`/', '`\\`` x', '"a\\\n`" `b`', '`${ "}" }`', '/* never closed `',
      ],
      regexStartBefore: ['', '  ', 'x = ', 'typeof ', 'xreturn ', '$return', 'a ', 'a﻿= ', '_in', 'é in', 'x)', 'a\u0085', '\ud800=', '= '],
      regexAfterKeyword: ['return', ' in', '$in', '_in', 'éin', 'xinstanceof', 'ainstanceof', 'instanceof', '\nnew', '1do', ')of'],
      jsxCode: [
        '{/* <Progress /> */}', 'throw new Error("You cannot render a <Router> inside another <Router>");', '<p>Don\'t have an account? <Link to="/signup">x</Link></p>',
        'x = <a>https://x.y/z</a>;', 'const f = <T,>(x: T) => x;', 'type Fn = <T>(x: T) => T;', 'const f = <Entry extends Base>(x: Entry) => x;',
        'x = <Select<Option> a="b"/>;', '#!/usr/bin/env node\nx = <a/>;', 'a</b', 'x = a /> b', 'x = `a${`b${c}`}`;', 'x = y < z', "f('a\\\r\nb')",
        'x = <a ;'.repeat(70), 'return <div>{items.map(i => <li key={i}>{i}</li>)}</div>;', 'x = <a b={`${c}`} d=\'e\nf\' />', 'x = <></>;', 'x = <a>}</a>',
        'x = /[/]/g < y', 'a++ < b', 'x! < y', 'if (a) <b/>', 'default: <c/>', 'x.return < y', '1.5e3 < x', '.5 < x', '... <a/>', 'x = <a\n/>',
      ],
      cppNonCodeLines: [
        'int a = 1;\nint b = 2;\n', 'int a; /* one\n two\n three */ int b;\n', 'int a; /* one\r\n two */ int b;\r\n', 'int a;\n/* one\n two',
        'auto s = R"cc(\n  int x = $v$;\n)cc";\nint y;\n', 'a(u8R"(x)"); b(uR"(y)"); c(UR"(z)"); d(LR"(w)");\n', 'FOOR"(x)"; int y; /* c */\n',
        'R"12345678901234567(x)12345678901234567" /* c */\n', 'R"a b(x)a b" /* c */\n', 'int a;\nR"(one\ntwo', 'char q = \'"\'; /* c */ char r = \'\\\'\'; /* d */\n',
        "int n = 1'000'000; /* c */ char q = '/';\n", 'const char* s = "/* no */ // no"; /* yes */\n', 'const char* s = "a\\"/*b"; /* yes */\n',
        'const char* s = "open /* no\nint x; /* yes */\n', '// R"( and /* are nothing here\nint x; /* yes */\n', '/* R"( */ int x; /* )" */\n',
        'f(R"(a)", /* b */ R"x(c)x"); // d\n', 'R"1234567890123456(x)1234567890123456"', 'xR"(a)"', '_R"(a)"', '$R"(a)"', 'R"\\(a)\\"', 'a\r/* x\r\ny */',
        '/* 😀 */ x /* \ud800 */', 'R"(a\n)', '\'\\\n/* x */',
      ],
    };
    // The windows' edges: REGEX_START_BEFORE reads the 32 units before a `/`,
    // REGEX_AFTER_KEYWORD the 11 up to the word unit before one.
    for (let k = 28; k <= 36; k++) {
      CASES.blankStringContents!.push(`a${' '.repeat(k)}/'b'/ 'c'`, `=${' '.repeat(k)}/'b'/ 'c'`, `${'x'.repeat(k)}return /'b'/ 'c'`, `return${' '.repeat(k - 6)}/'b'/`);
    }
    for (let k = 0; k <= 6; k++) {
      CASES.templateLiteralTextAt!.push(`${'a'.repeat(k)}return /\`/ \`x\``, `${'('.repeat(k)}instanceof /\`/ \`x\``, `${' '.repeat(k)}x${'b'.repeat(k)}do\n/\`/\``);
    }
    // jsxCode's two bounds: elements read again (64 at most) and the steps (4 a unit plus 65,536)
    // over every reading, which a deep element read again over a long tail runs out of.
    for (const k of [3, 10, 30, 70]) {
      for (const m of [100, 20_000]) {
        CASES.jsxCode!.push(`${'x = <a>{'.repeat(k)}${'y;'.repeat(m)}${'}'.repeat(k)}`, `${'x = <a b={'.repeat(k)}${'y;'.repeat(m)}`, `${'f(<a>'.repeat(k)}${' t '.repeat(m)}`);
      }
    }
    // Each keyword an expression follows, right before what it decides (a `<`, a `/`).
    for (const kw of ['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'default']) {
      CASES.jsxCode!.push(`${kw} <a b="c"/>; s = "<q>"`, `${kw} /"/.test(x); s = "<q>"`, `x.${kw} < y; s = "<q>"`, `x = ${kw}<a/>`);
      CASES.blankStringContents!.push(`${kw} /'/ 'q'`, `x${kw} /'/ 'q'`, `$${kw}/'/ 'q'`);
      CASES.templateLiteralTextAt!.push(`${kw} /\`/ \`x\``, `a.${kw}\n/\`/ \`x\``, `_${kw} /\`/ \`x\``);
    }
    // Every written case with CRLF line ends too.
    for (const texts of Object.values(CASES)) texts.push(...texts.filter((t) => t.includes('\n')).map((t) => t.replace(/\r?\n/g, '\r\n')));
    for (const [name, texts] of Object.entries(CASES)) {
      it(name, () => {
        // The predicates' cases are the windows themselves.
        const direct = name === 'regexStartBefore' || name === 'regexAfterKeyword';
        expect(same(name, texts.flatMap((t) => (direct ? [t] : leaves().inputsFor(name, t))))).toBeGreaterThan(0);
        // And through every other function: a text is a text.
        everywhere(texts);
      });
    }

    it('cppLiteralsBlanked, with the maps of the reference tests', () => {
      const lines: Input[] = [
        ['int a = 1;', 1, []], ['f("abc", 1);', 1, []], ['f("a\\"b", 1);', 1, []], ["c = 'x'; d = '\\'';", 1, []], ["n = 1'000; f(\"x\");", 1, []],
        ['f("a"); // "b"', 1, []], ['f("a"); /* "b" */ g("c");', 1, []], ['f("a"); /* "b"', 1, []], ['f("a", R"(b"c)", "d");', 1, [[1, [[8, 16]]]]],
        ['"a" b \'c', 1, [[1, [[0, 9]]]]], ['x"y" z"w"', 1, [[1, [[1, 4], [6, 9]]]]], ['abc', 1, [[1, [[1, 99]]]]], ['abc', 2, [[1, [[1, 99]]]]],
        ['x"y" z"w"', 1, [[1, [[6, 9], [1, 4], [2, 3]]]]], ['a"b"c', 1, [[1, []]]], ['"\\', 1, []], ["'a", 1, [[1, [[-3, 1]]]]], ['"a\ud800"', 1, []],
      ];
      same('cppLiteralsBlanked', lines);
    });

    it('stripCommentsForRegex in every language and one it does not know', () => {
      const texts = Object.values(CASES).flat();
      expect(same('stripCommentsForRegex', texts)).toBe(texts.length * 14);
      expect(JSON.parse(step('stripCommentsForRegex', '// x', 'kotlin'))).toBe('// x');
    });

    it('the base steps answer as before', () => {
      expect(JSON.parse(step('blankStringContents', "a = 'b'"))).toBe("a = ' '");
      expect(JSON.parse(step('stripCommentsForRegexJavascript', 'a // b'))).toBe('a     ');
      expect(step('regexStartBefore', 'x = ')).toBe('true');
      expect(JSON.parse(step('json:jsxCode', JSON.stringify(['"\ud800', 'x'])))).toEqual([null, 'x']);
      expect(Number(step('time:jsxCode', JSON.stringify('x = <a/>;')))).toBeGreaterThanOrEqual(0);
    });
  });

  it('every text of a few tokens', () => {
    const budget = 30_000;
    for (const name of Object.keys(leaves().FUNCTIONS)) {
      const alphabet: string[] = ALPHABETS[name] ?? ALPHABETS.stripCStyleSingleQuotes;
      let n = 0;
      while (enumerationSize(alphabet.length, n + 1) <= (name === 'stripCommentsForRegex' ? budget / 14 : budget)) n++;
      const total = enumerate(alphabet, n, 10000, (texts: string[]) =>
        same(name, name === 'cppLiteralsBlanked' ? texts.flatMap((t) => [...leaves().cppLineInputs(t), [t, 1, []] as Input]) : texts));
      expect(total, name).toBeGreaterThan(1000);
    }
  });

  it('random texts', () => {
    const names = Object.keys(leaves().FUNCTIONS);
    for (const name of names) {
      const rand = rng(77 + names.indexOf(name));
      const alphabet: string[] = ALPHABETS[name] ?? ALPHABETS.stripCStyleSingleQuotes;
      const texts: string[] = [];
      for (let k = 0; k < 3000; k++) texts.push(randomText(rand, alphabet, 60));
      same(name, name === 'cppLiteralsBlanked' ? texts.flatMap((t) => leaves().cppLineInputs(t)) : texts);
    }
  });

  it("this repository's own sources, as written, damaged and scrambled", () => {
    const rand = rng(5);
    const files = ['src/resolution/strip-comments.ts', 'src/resolution/jsx-code.ts', 'src/resolution/cpp-raw-strings.ts', 'ui/src/App.svelte', 'codegraph-kernel/src/resolve/strip.rs']
      .map((f) => path.join(REPO, f))
      .filter((f) => fs.existsSync(f));
    const fixtures = path.join(REPO, '__tests__', 'fixtures');
    for (const dir of ['cpp-project', 'react-app', 'python-project', 'ruby-project', 'go-project', 'rust-project', 'php-project', 'erlang-project']) {
      const d = path.join(fixtures, dir);
      if (!fs.existsSync(d)) continue;
      for (const e of fs.readdirSync(d, { recursive: true }) as string[]) {
        const p = path.join(d, e);
        if (fs.statSync(p).isFile() && fs.statSync(p).size < 200_000) files.push(p);
      }
    }
    expect(files.length).toBeGreaterThan(3);
    const texts: string[] = [];
    for (const f of files) {
      const t = fs.readFileSync(f, 'utf8');
      // Both line ends, whatever the checkout has: `\r` is a character to these functions.
      const crlf = t.replace(/\r?\n/g, '\r\n');
      texts.push(t, crlf, t.replace(/\r\n/g, '\n'), ...damaged(rand, crlf), ...scrambled(rand, t));
    }
    everywhere(texts);
  });

  describe('a text of megabytes, in time that grows with its size', () => {
    /** The port's answer to one input, and how long it took (the crossing included). */
    const run = (name: string, input: Input, arg = ''): { json: string; ms: number } => {
      const t0 = performance.now();
      const json = step(`json:${name}`, JSON.stringify([input]), arg);
      return { json: json.slice(1, -1), ms: performance.now() - t0 };
    };
    const BOUND_MS = 4000;

    it('each stripper on one line of a megabyte of comments (the reference looks past each for a line break)', () => {
      const shapes: Record<string, [string, string]> = {
        stripCStyle: ['/* c */ x;', '        x;'],
        stripCStyleSingleQuotes: ['/* c */ x;', '        x;'],
        stripPhp: ['/* c */ x;', '        x;'],
        stripGo: ['/* c */ x;', '        x;'],
        stripRust: ['/* /**/ */x;', '          x;'],
        stripPython: ['"""d""" x;', '        x;'],
        stripRuby: ["'#' x; # c\n", "'#' x;    \n"],
        stripErlang: ['$% x; "%"', '$% x; "%"'],
      };
      const reps = 150_000;
      for (const [name, [unit, want]] of Object.entries(shapes)) {
        // The rule holds on a small copy, by the reference.
        expect(JSON.parse(leaves().FUNCTIONS[name]![0]!.ref(unit.repeat(3)))).toBe(want.repeat(3));
        const { json, ms } = run(name, unit.repeat(reps));
        expect(JSON.parse(json) === want.repeat(reps), name).toBe(true);
        expect(ms, name).toBeLessThan(BOUND_MS);
      }
    });

    it('blankStringContents and templateLiteralTextAt on a line of slashes that never close (the reference reads to the line end from each)', () => {
      const prefix = '(/[ '.repeat(400_000);
      const tail = "\nx = /a/; s = 'q'; t = `T${c}`;";
      const small = '(/[ '.repeat(3) + tail;
      // blankStringContents: only the tail changes.
      const blank = (p: string) => {
        const at = p.length + tail.indexOf('/a/');
        return JSON.stringify({ text: p + tail.replace("'q'", "' '").replace('`T${c}`', '`     `'), regexLiterals: [at, at + 2] });
      };
      expect(leaves().FUNCTIONS.blankStringContentsRegexLiterals![0]!.ref(small)).toBe(blank('(/[ '.repeat(3)));
      let r = run('blankStringContentsRegexLiterals', prefix + tail);
      expect(r.json === blank(prefix)).toBe(true);
      expect(r.ms).toBeLessThan(BOUND_MS);
      // templateLiteralTextAt: the tail's answers, shifted.
      const answers = (p: string) => {
        const at = strip.templateLiteralTextAt(tail)!;
        let s = '';
        for (let k = -1; k <= p.length + tail.length + 1; k++) s += k >= p.length && at(k - p.length) ? '1' : '0';
        return JSON.stringify(s);
      };
      expect(leaves().FUNCTIONS.templateLiteralTextAt![0]!.ref(small)).toBe(answers('(/[ '.repeat(3)));
      r = run('templateLiteralTextAt', prefix + tail);
      expect(r.json === answers(prefix)).toBe(true);
      expect(r.ms).toBeLessThan(BOUND_MS);
    });

    it('jsxCode on a line of regex openers that never close, and on a megabyte of elements', () => {
      const tail = '\nconst s = "<a>"; x = <b c="d">{e}</b>;';
      const want = (p: string) => JSON.stringify(p + tail.replace('"<a>"', '"   "').replace('"d"', '" "'));
      expect(leaves().FUNCTIONS.jsxCode![0]!.ref('x = /[ '.repeat(3) + tail)).toBe(want('x = /[ '.repeat(3)));
      const prefix = 'x = /[ '.repeat(250_000);
      let r = run('jsxCode', prefix + tail);
      expect(r.json === want(prefix)).toBe(true);
      expect(r.ms).toBeLessThan(BOUND_MS);
      // Elements: linear in the reference too; the answers agree.
      const elements = `const x = <div>\n${'<a href="x">{b /* c */}</a>\n'.repeat(60_000)}</div>;\n`;
      r = run('jsxCode', elements);
      expect(r.json === leaves().FUNCTIONS.jsxCode![0]!.ref(elements)).toBe(true);
      expect(r.ms).toBeLessThan(BOUND_MS);
    });

    it('a slash read in a class by long scans and later out of one (the slash scan keeps its answers by offset and class)', () => {
      // The port's slash scan keeps its answers once the scans have read more
      // than 2n + 4096 units of a text of n units (strip.rs, SlashScan). Each
      // `/` of `(/[ ` opens a regex that never closes (the `[` opens a class
      // that nothing closes), so its scan reads to the end of its line: the
      // reads of the first line's `/`s, counted below as that loop counts them,
      // pass the threshold long before the tail, whose `/` is first reached
      // inside a class (by those scans) and then outside one (by its own).
      // Sized from the threshold, not for speed: the reference reads such a
      // line once per `/` (the square of its length), so it is kept to a few
      // thousand units here (the growth table has the large sizes).
      const tail = '(/`/ `y`; z = <a b="c"/>';
      for (const reps of [3, 300, 1000]) {
        const line = `${'(/[ '.repeat(reps)}${tail}`;
        for (const t of [line, `${line}\n${line}`]) {
          if (reps >= 300) {
            // Reads of the first line's scans before its tail: from each `/`, to the line's end.
            const end = t.indexOf('\n') < 0 ? t.length : t.indexOf('\n');
            let reads = 0;
            for (let i = t.indexOf('/'); i >= 0 && i < end - tail.length; i = t.indexOf('/', i + 1)) reads += end - i - 1;
            expect(reads, `reps ${reps}`).toBeGreaterThan(4 * (2 * t.length + 4096));
          }
          for (const name of ['blankStringContentsRegexLiterals', 'templateLiteralTextAt', 'jsxCode']) same(name, [t]);
        }
      }
    });

    it('cppNonCodeLines on one line of comments after a \\r, and on raw-string prefixes with no (', () => {
      const line = (k: number) => '\r' + '/**/ '.repeat(k);
      const want = (k: number) => JSON.stringify([[1, Array.from({ length: k }, (_, j) => [5 * j, 5 * j + 4])]]);
      expect(JSON.stringify([...nonCode(line(3))])).toBe(want(3));
      let r = run('cppNonCodeLines', line(300_000));
      expect(r.json === want(300_000)).toBe(true);
      expect(r.ms).toBeLessThan(BOUND_MS);
      const tail = '\nR"x(a)x" /* c */';
      expect(JSON.stringify([...nonCode('R"'.repeat(5) + tail)])).toBe('[[2,[[1,8],[9,16]]]]');
      r = run('cppNonCodeLines', 'R"'.repeat(800_000) + tail);
      expect(r.json).toBe('[[2,[[1,8],[9,16]]]]');
      expect(r.ms).toBeLessThan(BOUND_MS);
    });

    it('cppLiteralsBlanked on one line of comments and character literals (the reference tests each quote against every range)', () => {
      const unit = "/**/'x' ";
      const input = (k: number): Input => {
        const text = unit.repeat(k);
        return [text, 1, [[1, Array.from({ length: k }, (_, j) => [8 * j, 8 * j + 4] as [number, number])]]];
      };
      const want = (k: number) => JSON.stringify("    ' ' ".repeat(k));
      expect(JSON.stringify([...nonCode(unit.repeat(3))])).toBe(JSON.stringify([input(3)[2]![0]]));
      expect(leaves().FUNCTIONS.cppLiteralsBlanked![0]!.ref(input(3))).toBe(want(3));
      const r = run('cppLiteralsBlanked', input(150_000));
      expect(r.json === want(150_000)).toBe(true);
      expect(r.ms).toBeLessThan(BOUND_MS);
    });
  });
});
