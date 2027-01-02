/**
 * resolveImportPath in the native kernel (codegraph-kernel/src/resolve/import_path.rs,
 * module_config.rs, python_modules.rs, jsonc.rs) and Node's `path` (jspath.rs),
 * held to the TypeScript reference (docs/design/kernel-resolution.md, "The
 * import-path port"; docs/design/kernel-js-semantics.md, "Node's path").
 *
 * - the tables, each equal to the TypeScript one;
 * - Node's `path`, both flavours, every function, on an enumeration and random calls;
 * - the config readers of the Python branch on written and random texts (CRLF too);
 * - the written cases of the reference's own tests, run by both engines on one
 *   context each, calls in order (the memos), comparing the answer, the
 *   `noteModuleConfigFile` effects and every member asked;
 * - the route: check mode, on and off, the gate, the memos' lifetime (the
 *   reference's clear, not the epoch), a ported caller's two paths;
 * - the win32 branches, with the reference loaded on `path.win32`;
 * - time bounds: the port is linear in the number of imports.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Module, { createRequire } from 'module';
import { getKernel } from '../src/extraction/kernel/loader';
import {
  resolveImportPath,
  resolveImportPathReference,
  clearImportResolverMemos,
  declaredPythonImportPaths,
  IMPORT_PATH_INTERNALS_FOR_TESTS as INTERNALS,
} from '../src/resolution/import-resolver';
import {
  advanceKernelEpoch,
  bindKernelContext,
  createKernelSession,
  endKernelSession,
  kernelRouteCounts,
  kernelSessionIdOf,
  markKernelModuleFileSelf,
  probeModuleFileFromKernel,
  resetKernelRouteCounts,
  KernelResolveDifference,
  type KernelSession,
} from '../src/resolution/kernel-route';
import type { ResolutionContext } from '../src/resolution/types';
import { LANGUAGES } from '../src/types';
import { CodeGraph } from '../src';
import { FUNCTIONS, enumeration, randomCall, compareBatch } from '../scripts/jspath-proof.mjs';
import { readers, compareReader, randomTexts } from '../scripts/import-path-readers-proof.mjs';
import { compareOnData, referenceContext, asFlavour, referenceUnder, OTHER } from '../scripts/resolve-import-path-harness.mjs';

const kernel = getKernel();
const ready = !!kernel?.debugResolveImportPathOnData && !!kernel?.resolveRunStrings;
const run = ready ? describe : describe.skip;

// The route is opt-in (unset is the reference). These tests mean the route on, so each one sets it
// (and puts the file's own value back after), unless it sets the switch itself.
const routeSwitchBeforeFile = process.env.CODEGRAPH_KERNEL_RESOLVE;
beforeEach(() => {
  process.env.CODEGRAPH_KERNEL_RESOLVE = '1';
});
afterEach(() => {
  if (routeSwitchBeforeFile === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
  else process.env.CODEGRAPH_KERNEL_RESOLVE = routeSwitchBeforeFile;
});

type Call = [string, string, string];
type Data = Record<string, unknown>;

/**
 * Both engines on `data`, the calls in order: no difference, on data (answers,
 * effects, every member asked) in both flavours (the platform's own, and the
 * other platform's, emulated: the compiled reference with `require('path')`
 * standing for its flavour and `process.cwd()` and the drive directories for
 * its own, the data's root and alias maps written as it writes them), and
 * through the route in check mode (a context a session keeps for, as a
 * resolver's).
 */
function same(data: Data, calls: Call[]): { answers: (string | null)[]; deferred: number } {
  const r = compareOnData(kernel, resolveImportPathReference, data, calls, 20);
  expect(r.diffs).toEqual([]);
  const d = asFlavour(data, OTHER);
  const o = compareOnData(kernel, referenceUnder(OTHER), d, calls, 20, { cwd: d.cwd, drives: d.drives });
  expect(o.diffs, `the ${OTHER} flavour, emulated`).toEqual([]);
  const saved = process.env.CODEGRAPH_KERNEL_RESOLVE;
  const owner = {};
  const session = createKernelSession(owner);
  try {
    process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
    resetKernelRouteCounts();
    const { ctx } = referenceContext(data);
    bindKernelContext(ctx, session);
    const answers = calls.map(([a, b, c]) => resolveImportPath(a, b, c as never, ctx as ResolutionContext));
    const counts = kernelRouteCounts().resolveImportPath!;
    expect(counts.differences).toBe(0);
    expect(counts.answered + counts.deferred).toBe(calls.length);
    return { answers, deferred: r.deferred };
  } finally {
    if (saved === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
    else process.env.CODEGRAPH_KERNEL_RESOLVE = saved;
    endKernelSession(session);
  }
}

const ROOT = path.join(os.tmpdir(), 'cg-import-path-port');
const alias = (baseUrl: string, patterns: [string, string[]][], declaresBaseUrl?: boolean) => ({
  baseUrl,
  ...(declaresBaseUrl === undefined ? {} : { declaresBaseUrl }),
  patterns: patterns.map(([p, replacements]) => {
    const star = p.indexOf('*');
    return star < 0 ? { prefix: p, suffix: '', hasWildcard: false, replacements } : { prefix: p.slice(0, star), suffix: p.slice(star + 1), hasWildcard: true, replacements };
  }),
});

run('resolveImportPath in the native kernel', () => {
  describe('the tables', () => {
    it('are the TypeScript ones', () => {
      const t = JSON.parse(kernel!.debugResolveStep!('importPathTables', '', ''));
      expect(t.EXTENSION_RESOLUTION).toEqual(INTERNALS.EXTENSION_RESOLUTION);
      expect(Object.keys(t.EXTENSION_RESOLUTION)).toEqual(Object.keys(INTERNALS.EXTENSION_RESOLUTION));
      expect(t.ESM_IMPORT_LANGUAGES).toEqual([...INTERNALS.ESM_IMPORT_LANGUAGES]);
      expect(t.FOLDER_MAIN_LANGUAGES).toEqual([...INTERNALS.FOLDER_MAIN_LANGUAGES]);
      expect(t.EMITTED_SPECIFIER_LANGUAGES).toEqual([...INTERNALS.EMITTED_SPECIFIER_LANGUAGES]);
      expect(t.EMITTED_TO_SOURCE_EXTENSIONS).toEqual(INTERNALS.EMITTED_TO_SOURCE_EXTENSIONS.map(([re, s]) => [re.source.replace(/^\\/, '').replace(/\$$/, ''), [...s]]));
      for (const [re] of INTERNALS.EMITTED_TO_SOURCE_EXTENSIONS) expect(re.source).toMatch(/^\\\.[a-z]+\$$/);
      expect(t.C_CPP_STDLIB_HEADERS).toEqual([...INTERNALS.C_CPP_STDLIB_HEADERS]);
      expect(t.PYTHON_STDLIB_MODULES).toEqual([...INTERNALS.PYTHON_STDLIB_MODULES]);
      expect(t.PYTHON_NON_PROJECT_DIRS).toEqual([...INTERNALS.PYTHON_NON_PROJECT_DIRS]);
      expect(t.PYTHON_MODULE_LEVEL_KINDS).toEqual([...INTERNALS.PYTHON_MODULE_LEVEL_KINDS]);
      expect(t.KNOWN_LANGUAGES).toEqual([...LANGUAGES]);
      // The lists written inside functions, read from the source as written.
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'resolution', 'import-resolver.ts'), 'utf8');
      const list = (re: RegExp): string[] => JSON.parse(re.exec(src)![1]!.replace(/'/g, '"'));
      expect(t.NODE_BUILTINS).toEqual(list(/if \((\['fs', [^\]]*\])\.includes\(importPath\)\)/));
      expect(t.PYTHON_EXTERNAL_STDLIB).toEqual(list(/const stdLibs = (\[[^\]]*\]);/));
      const fallback = /const fallbackAliases: Record<string, string> = \{([^}]*)\}/.exec(src)![1]!;
      expect(t.FALLBACK_ALIASES).toEqual([...fallback.matchAll(/'([^']*)': '([^']*)'/g)].map((m) => [m[1], m[2]]));
      const alternatives = (name: string): string[] => new RegExp(`const ${name} = /\\^\\(\\?:([^)]*)\\)`).exec(src)![1]!.split('|');
      expect(t.BUILD_ROOT).toEqual(alternatives('BUILD_ROOT'));
      expect(t.BUILD_FORMAT).toEqual(alternatives('BUILD_FORMAT'));
    });
  });

  describe("Node's path", () => {
    for (const flavour of ['posix', 'win32']) {
      for (const fn of FUNCTIONS as string[]) {
        it(`${flavour}.${fn}: every argument list of up to three pieces, and random calls`, () => {
          const calls = [...enumeration(fn, 3)];
          const rand = (() => {
            let x = 0x9e3779b9 ^ fn.length;
            return () => ((x = (Math.imul(x, 1103515245) + 12345) >>> 0) / 4294967296);
          })();
          for (let i = 0; i < 20000; i++) calls.push(randomCall(fn, rand));
          for (let i = 0; i < calls.length; i += 20000) expect(compareBatch(kernel, flavour, fn, calls.slice(i, i + 20000))).toEqual([]);
        });
      }
    }

    it('answers "not exact" for a case mapping outside ASCII with no case tables, and only then', () => {
      const out = (fn: string, args: string[][]) => JSON.parse(kernel!.debugJsPath!('win32', fn, JSON.stringify(args), JSON.stringify('C:\\w'), '[]', true, 'none'));
      expect(out('relative', [['C:\\É', 'C:\\a'], ['C:\\a', 'C:\\b']])).toEqual([null, '..\\b']);
      expect(out('normalize', [['ı:x'], ['a:x']])).toEqual([null, 'a:x']);
      expect(JSON.parse(kernel!.debugJsPath!('posix', 'relative', JSON.stringify([['/É', '/a']]), JSON.stringify('/'), '[]', false, 'none'))).toEqual(['../a']);
    });

    it("reads the working directory of the platform it is told, and a drive's own (what only Windows holds)", () => {
      const run1 = (fn: string, args: string[][], cwd: string, drives: [string, string][], win: boolean) =>
        JSON.parse(kernel!.debugJsPath!('win32', fn, JSON.stringify(args), JSON.stringify(cwd), JSON.stringify(drives), win, ''));
      // On Windows `C:x` reads `process.env['=C:']`, matched as Windows matches names (any case).
      expect(run1('resolve', [['c:x'], ['D:x'], []], 'C:\\w', [['C:', 'C:\\drive\\c']], true)).toEqual(['c:\\drive\\c\\x', 'D:\\x', 'C:\\w']);
      // Elsewhere the working directory is a POSIX path, turned to backslashes only on the fast path.
      expect(run1('resolve', [[], ['.'], ['x']], '/home/u', [], false)).toEqual(['\\home\\u', '\\home\\u', '\\home\\u\\x']);
    });
  });

  describe('the config readers of the Python branch', () => {
    const all = readers(INTERNALS, declaredPythonImportPaths);
    const written = [
      '[tool.pytest.ini_options]\npythonpath = [ # all of them\n  \'one\',\n  "two]", # with a bracket\n  "three\\\\four",\n]\ntestpaths = ["tests"]\n',
      '[tool.pytest.ini_options]\r\npythonpath = "one  two"\r\n',
      '[pytest]\npythonpath =\n    one\n    ; not this\n    "two three"\ntestpaths = tests\n',
      '[pytest]\r\npythonpath = a b #c\r\n  d\r\n',
      '[tool.pyright]\nstrict = ["a"]\n\n[[tool.pyright.executionEnvironments]]\nroot = "a"\nextraPaths = ["no"]\n',
      '{ "executionEnvironments": [{ "root": "a", "extraPaths": ["no"] }], "extraPaths": ["yes", 3, null], }',
      '{ "__proto__": { "extraPaths": ["inherited"] } }',
      '{ "extraPaths": "one" }',
      '{ not json',
      '[tool.setuptools.packages.find]\r\nwhere = ["src", "./lib", "../out", "/abs"]\r\n[tool.poetry]\r\npackages = [\r\n  { include = "x", from = "src" },\r\n]\r\n',
      '[options]\npackage_dir =\n    =src\n[options.packages.find]\nwhere = lib\n',
      'tests/support',
      '../code',
      ' C:\\x ',
      'a\\..\\..\\b',
    ];
    for (const r of all) {
      it(`${r.name}: the written cases (CRLF among them) and random texts`, () => {
        const res = compareReader(kernel, r, [...written, ...randomTexts(3000, 7)]);
        expect(res.diffs).toEqual([]);
        expect(res.notExact).toBe(0);
      });
    }
  });

  describe("the reference's own cases, function against function", () => {
    it('relative imports, index files, a directory, a path past the root (resolution.test.ts)', () => {
      const data = {
        projectRoot: ROOT,
        files: { 'src/components/utils.ts': '', 'src/components/utils/index.ts': '', 'src/helpers.ts': '', 'src/helpers/index.ts': '', 'other.js': '' },
        exists: ['src', 'src/components', 'src/components/utils', 'src/helpers'],
      };
      const { answers } = same(data, [
        ['./utils', 'src/components/Button.ts', 'typescript'],
        ['../helpers', 'src/components/Button.ts', 'typescript'],
        ['../../other', 'src/components/Button.ts', 'javascript'],
        ['../../../other', 'src/components/Button.ts', 'javascript'],
        ['./utils/', 'src/components/Button.ts', 'tsx'],
        ['.', 'src/components/utils/index.ts', 'typescript'],
        ['..', 'src/helpers/x.ts', 'typescript'],
        ['./utils', 'src/components/Button.ts', 'python'],
        ['./utils', 'src/components/Button.ts', 'typescript'],
        // An importer written with backslashes, and one above the root: `fromDir` is a bare
        // `path.join` and `path.dirname`, which the two flavours read apart.
        ['./utils', 'src\\components\\Button.ts', 'typescript'],
        ['./src/helpers', '../up/x.ts', 'typescript'],
      ]);
      expect(answers.slice(0, 2)).toEqual(['src/components/utils.ts', 'src/helpers.ts']);
    });

    it('C and C++ includes: beside the file, the include directories, the standard library (resolution.test.ts)', () => {
      const data = {
        projectRoot: ROOT,
        files: { 'utils.h': '', 'main.c': '', 'include/myclass.hpp': '', 'include/myheader.h': '', 'include/myclass.h': '', 'utils/helpers.h': '', 'mylib/utils.h': '' },
        cppIncludeDirs: ['include', 'C:\\inc\\', 'lib\\x'],
      };
      const { answers } = same(data, [
        ['utils.h', 'main.c', 'c'],
        ['myclass.hpp', 'src/main.cpp', 'cpp'],
        ['utils/helpers.h', 'main.c', 'c'],
        ['myheader.h', 'src/main.cpp', 'cpp'],
        ['myclass', 'src/main.cpp', 'cpp'],
        ['stdio.h', 'main.c', 'c'],
        ['vector', 'main.cpp', 'cpp'],
        ['vector.h', 'main.cpp', 'cpp'],
        ['cstdio', 'main.cpp', 'cpp'],
        ['openssl/ssl.h', 'main.cpp', 'cpp'],
        ['mylib/utils.h', 'main.c', 'c'],
        ['myclass', 'src/other.cpp', 'cpp'],
        ['myclass', 'src/other.c', 'c'],
      ]);
      expect(answers.slice(0, 5)).toEqual(['utils.h', 'include/myclass.hpp', 'utils/helpers.h', 'include/myheader.h', 'include/myclass.h']);
    });

    it("tsconfig paths and baseUrl, the app's own config, declared packages, a catch-all (tsconfig-baseurl-imports.test.ts)", () => {
      const data = {
        projectRoot: ROOT,
        files: {
          'vite/src/routes/MainRoutes.jsx': '', 'vite/src/layout/MainLayout/index.jsx': '', 'src/lodash/index.ts': '', 'typings/legacy-widgets.d.ts': '',
          'src/components/Foo.tsx': '', 'src/app.ts': '', 'apps/web/src/x.ts': '', 'apps/web/src/lib/y.ts': '', 'libs/ui/src/index.ts': '',
        },
        aliasMaps: [
          alias(ROOT, [['*', ['./typings/*', './src/*']], ['@/*', ['src/*']], ['@ui', ['libs/ui/src/index.ts']], ['@x/*/index', ['src/*']]]),
          alias(path.join(ROOT, 'vite/src'), [], true),
          alias(path.join(ROOT, 'apps/web'), [['@/*', ['src/*']], ['$&*', ['src/$&*$`$\'$$']]], true),
        ],
        projectAliases: 0,
        nearestAliases: { 'vite/src/routes/MainRoutes.jsx': 1, 'apps/web/src/x.ts': 2, 'src/app.ts': 0 },
        declaredPackages: ['lodash', 'react'],
      };
      same(data, [
        ['layout/MainLayout', 'vite/src/routes/MainRoutes.jsx', 'jsx'],
        ['lodash', 'src/app.ts', 'typescript'],
        ['legacy-widgets', 'src/app.ts', 'typescript'],
        ['legacy-widgets', 'src/app.ts', 'javascript'],
        ['@/components/Foo', 'src/app.ts', 'typescript'],
        ['@/lib/y', 'apps/web/src/x.ts', 'typescript'],
        ['@ui', 'apps/web/src/x.ts', 'typescript'],
        ['@x/index', 'src/app.ts', 'typescript'],
        ['$&lib', 'apps/web/src/x.ts', 'typescript'],
        ['/src/app', 'src/app.ts', 'typescript'],
        ['//cdn', 'src/app.ts', 'typescript'],
        ['node:fs', 'src/app.ts', 'typescript'],
        ['fs', 'src/app.ts', 'typescript'],
        ['react', 'src/app.ts', 'tsx'],
        ['', 'src/app.ts', 'typescript'],
        ['@', 'src/app.ts', 'typescript'],
        ['src/app', 'other/z.ts', 'typescript'],
        ['~/app', 'other/z.ts', 'vue'],
      ]);
    });

    it('emitted .js specifiers onto their TypeScript sources (import-emitted-specifier.test.ts)', () => {
      const data = { projectRoot: ROOT, files: { 'src/util.ts': '', 'src/a.tsx': '', 'src/m.mts': '', 'src/c.d.cts': '', 'src/real.js': '', 'src/real.ts': '', 'src/p.py': '' } };
      same(data, [
        ['./util.js', 'src/x.ts', 'typescript'],
        ['./a.jsx', 'src/x.ts', 'typescript'],
        ['./m.mjs', 'src/x.ts', 'typescript'],
        ['./c.cjs', 'src/x.ts', 'javascript'],
        ['./real.js', 'src/x.ts', 'typescript'],
        ['./none.js', 'src/x.ts', 'typescript'],
        ['./p.js', 'src/x.py', 'python'],
        ['./util.js', 'src/x.vue', 'vue'],
        ['./util.js', 'src/x.rb', 'ruby'],
      ]);
    });

    it("a folder's package.json main, with a byte-order mark and CRLF, noted once (the memo)", () => {
      const data = {
        projectRoot: ROOT,
        files: {
          'package.json': '\uFEFF{"main": " fastify.js "}\r\n',
          'fastify.js': '',
          'lib/package.json': '{"main": "../../escape.js"}',
          'bad/package.json': '{"main": "x.js",}',
          'dot/package.json': '{"main": "."}',
          'arr/package.json': '["main"]',
          'two/package.json': '{"main": "a.js", "main": "b"}',
          'two/b.ts': '',
          // Nested a hundred thousand deep before its main: JSON.parse reads it, and so does the port.
          'deep/package.json': `{"x": ${'['.repeat(100000)}${']'.repeat(100000)}, "main": "m.js"}`,
          'deep/m.js': '',
          'test/a.js': '',
        },
      };
      same(data, [
        ['..', 'test/a.js', 'javascript'],
        ['..', 'test/a.js', 'javascript'],
        ['../lib', 'test/a.js', 'javascript'],
        ['../bad', 'test/a.js', 'typescript'],
        ['../dot', 'test/a.js', 'tsx'],
        ['../arr', 'test/a.js', 'jsx'],
        ['../two', 'test/a.js', 'javascript'],
        ['../two', 'test/a.js', 'vue'],
        ['..', 'test/a.js', 'typescript'],
        ['../deep', 'test/a.js', 'javascript'],
      ]);
    });

    it('workspace packages: members, path dependencies, nested roots, exports patterns, a browser condition, build output', () => {
      const ws = {
        byName: { $map: [['@acme/ui', 'packages/ui'], ['@acme/ui/core', 'packages/core'], ['data', 'oh/data'], ['root', '']] },
        entryByName: { $map: [['data', 'oh/data/Index.ets']] },
        entriesByDir: {
          $map: [
            ['', { exports: { $map: [['.', ['index.ts']], ['./x/*', ['app/*.ts']]] } }],
            ['js', { exports: { $map: [['./v2', ['js/v2.ts', 'js/v2.js']]] } }],
            ['packages/ui', { exports: { $map: [['.', ['packages/ui/dist/index.js']], ['./widgets/*', ['packages/ui/src/widgets/*.ts']], ['./empty', []]] }, browser: { $map: [['.', ['packages/ui/src/browser.ts']]] }, main: ['packages/ui/dist/esm/index.mjs'] }],
          ],
        },
        scopedByName: { $map: [['fixtures/a', { $map: [['left-pad', 'fixtures/stub']] }]] },
        ownNames: { $map: [['', 'top'], ['js', '@acme/js'], ['js/example', '']] },
        nestedRoots: ['compiler'],
      };
      const data = {
        projectRoot: ROOT,
        files: {
          'packages/ui/src/index.ts': '', 'packages/ui/src/widgets/button.ts': '', 'packages/ui/src/browser.ts': '', 'packages/core/index.ts': '',
          'oh/data/Index.ets': '', 'fixtures/stub/index.js': '', 'app/page.ts': 'const t = document.title;', 'app/server.ts': "const w = 'window.x'; // window.y",
          'compiler/x.ts': '', 'index.ts': '', 'js/v2.ts': '', 'js/index.ts': '',
        },
        workspace: ws,
      };
      same(data, [
        ['@acme/ui', 'app/server.ts', 'typescript'],
        ['@acme/ui', 'app/page.ts', 'typescript'],
        ['@acme/ui/widgets/button', 'app/page.ts', 'typescript'],
        ['@acme/ui/empty', 'app/page.ts', 'typescript'],
        ['@acme/ui/core', 'app/page.ts', 'typescript'],
        ['@acme/ui/core/index', 'app/page.ts', 'typescript'],
        ['data', 'app/page.ts', 'arkts'],
        ['left-pad', 'fixtures/a/b/t.js', 'javascript'],
        ['left-pad', 'app/page.ts', 'javascript'],
        ['@acme/ui', 'compiler/x.ts', 'typescript'],
        ['root', 'app/page.ts', 'typescript'],
        ['root/x', 'app/page.ts', 'typescript'],
        ['root/app/page', 'app/server.ts', 'typescript'],
        ['top', 'app/page.ts', 'typescript'],
        ['top', 'page.ts', 'typescript'],
        ['top/x/page', 'app/server.ts', 'typescript'],
        ['top/app/page', 'app/server.ts', 'typescript'],
        ['topmost', 'app/page.ts', 'typescript'],
        ['top', 'js/t/a.ts', 'typescript'],
        ['@acme/js/v2', 'js/t/a.ts', 'typescript'],
        ['@acme/js', 'js\\t\\a.ts', 'typescript'],
        ['@acme/js/v2', 'js/example/a.ts', 'typescript'],
        ['@acme/js/v2', 'app/page.ts', 'typescript'],
      ]);
    });

    it('Python: a src layout, a namespace package, relative imports, declared roots, a script folder, the stdlib', () => {
      const data = {
        projectRoot: ROOT,
        allFiles: [
          'pyproject.toml', 'src/pkg/__init__.py', 'src/pkg/mod.py', 'src/pkg/sub/__init__.py', 'src/pkg/sub/deep.py', 'ns/zope/interface/__init__.py',
          'ns/zope/interface/x.py', 'tests/test_a.py', 'tests/helper.py', 'tests/support/requests.py', 'server/helpers.py', 'tools/an/pysim.py',
          'tools/an/pysim_test.py', 'tools/an/__init__.py', 'svc/setup.cfg', 'svc/lib/m.py', 'svc/lib/__init__.py', 'json.py',
        ],
        files: {
          'pyproject.toml': '[tool.pytest.ini_options]\r\npythonpath = ["server", "tests/support"]\r\n[tool.setuptools.packages.find]\r\nwhere = ["ns"]\r\n',
          'svc/setup.cfg': '[options]\npackage_dir =\n    =lib\n',
          'tools/an/pysim_test.py': 'from pysim import HashTable\n',
        },
        exists: ['src', 'src/pkg', 'ns', 'tests', 'svc'],
        importMappings: { 'tools/an/pysim_test.py': [{ localName: 'HashTable', exportedName: 'HashTable', source: 'pysim' }] },
        nodes: [{ id: 'n1', kind: 'class', name: 'HashTable', qualifiedName: 'HashTable', filePath: 'tools/an/pysim.py', language: 'python', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 }],
      };
      same(data, [
        ['pkg.mod', 'tests/test_a.py', 'python'],
        ['pkg.sub.deep', 'src/pkg/mod.py', 'python'],
        ['.sub', 'src/pkg/mod.py', 'python'],
        ['..mod', 'src/pkg/sub/deep.py', 'python'],
        ['...x', 'src/pkg/sub/deep.py', 'python'],
        ['.', 'src/pkg/sub/deep.py', 'python'],
        ['zope.interface', 'tests/test_a.py', 'python'],
        ['zope.interface.x', 'tests/test_a.py', 'python'],
        ['helpers', 'tests/test_a.py', 'python'],
        ['requests', 'tests/test_a.py', 'python'],
        ['requests', 'src/pkg/mod.py', 'python'],
        ['helper', 'tests/test_a.py', 'python'],
        ['pysim', 'tools/an/pysim_test.py', 'python'],
        ['json', 'src/pkg/mod.py', 'python'],
        ['m', 'svc/lib/x.py', 'python'],
        ['os.path', 'src/pkg/mod.py', 'python'],
        ['a-b', 'src/pkg/mod.py', 'python'],
        ['', 'src/pkg/mod.py', 'python'],
        ['pkg.mod', 'tests\\test_a.py', 'python'],
      ]);
    });

    it('COBOL copybooks, Go module packages, PHP, Nix and Rust paths', () => {
      const data = {
        projectRoot: ROOT,
        files: { 'cpy/CVACT01Y.cpy': '', 'app/CVACT01Y.cbl': '', 'app/MAIN.cbl': '', 'app/NODOTX': '', 'lib/inc.php': '', 'mod/default.nix': '', 'src/a/mod.rs': '' },
        nodes: ['cpy/CVACT01Y.cpy', 'app/CVACT01Y.cbl', 'app/MAIN.cbl', 'app/NODOTX', 'APP\\Other.CPY'].map((f, i) => ({ id: `f${i}`, kind: 'file', name: f, qualifiedName: f, filePath: f, language: 'cobol', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 })),
        goPackages: { 'example.com/m/pkg': 'pkg' },
      };
      same(data, [
        ['CVACT01Y', 'app/MAIN.cbl', 'cobol'],
        ['cvact01y', 'cpy/x.cbl', 'cobol'],
        ['NODOTX', 'app/MAIN.cbl', 'cobol'],
        ['other', 'APP\\x.cbl', 'cobol'],
        ['missing', 'app/MAIN.cbl', 'cobol'],
        ['example.com/m/pkg', 'main.go', 'go'],
        ['example.com/m/internal/x', 'main.go', 'go'],
        ['fmt', 'main.go', 'go'],
        ['./x', 'main.go', 'go'],
        ['lib/inc.php', 'index.php', 'php'],
        ['../lib/inc', 'web/index.php', 'php'],
        ['./mod', 'flake.nix', 'nix'],
        ['./a', 'src/lib.rs', 'rust'],
      ]);
    });

    it('identity decides between the nearest alias map and the root one, as the reference compares them', () => {
      const root = alias(ROOT, [['@/*', ['src/*', 'lib/*']]]);
      const data = {
        projectRoot: ROOT,
        files: { 'lib/z.ts': '' },
        aliasMaps: [root, JSON.parse(JSON.stringify(root))],
        projectAliases: 0,
        nearestAliases: { 'same.ts': 0, 'copy.ts': 1 },
      };
      // Every member asked is compared: the copy is asked again, the same object is not.
      same(data, [
        ['@/z', 'same.ts', 'typescript'],
        ['@/y', 'same.ts', 'typescript'],
        ['@/y', 'copy.ts', 'typescript'],
        ['@/z', 'copy.ts', 'typescript'],
      ]);
    });

    it('a relative project root, read against the working directory', () => {
      const rel = path.relative(process.cwd(), ROOT) || '.';
      const data = { projectRoot: rel, cwd: process.cwd(), files: { 'src/a.ts': '', 'src/b/index.ts': '' } };
      const { answers } = same(data, [
        ['./a', 'src/x.ts', 'typescript'],
        ['./b', 'src/x.ts', 'typescript'],
        ['../../x', 'src/x.ts', 'typescript'],
      ]);
      expect(answers.slice(0, 2)).toEqual(['src/a.ts', 'src/b/index.ts']);
    });

    it('a context without the optional members', () => {
      const data = {
        projectRoot: ROOT,
        files: { 'src/a.ts': '', 'src/a.d.ts': '', 'pkg/package.json': '{"main":"m.js"}', 'pkg/m.js': '' },
        aliasMaps: [alias(ROOT, [['*', ['src/*']]])],
        projectAliases: 0,
        lacks: ['isIndexedFile', 'isDeclaredPackage', 'getNearestAliases', 'getWorkspacePackages', 'noteModuleConfigFile', 'getCppIncludeDirs', 'getGoPackageDir'],
      };
      same(data, [
        ['a', 'src/x.ts', 'typescript'],
        ['./pkg', 'x.js', 'javascript'],
        ['x.h', 'x.c', 'c'],
        ['example.com/x', 'x.go', 'go'],
      ]);
    });
  });

  describe('the route', () => {
    let owner: object | null = null;
    let session: KernelSession | undefined;
    const saved = process.env.CODEGRAPH_KERNEL_RESOLVE;
    beforeEach(() => resetKernelRouteCounts());
    afterEach(() => {
      if (saved === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
      else process.env.CODEGRAPH_KERNEL_RESOLVE = saved;
      endKernelSession(session);
      session = undefined;
      owner = null;
      resetKernelRouteCounts();
    });

    function bound(data: Data, self = false): { ctx: ResolutionContext; noted: string[] } {
      const { ctx, noted } = referenceContext(data);
      owner = {};
      session = createKernelSession(owner);
      bindKernelContext(ctx, session);
      if (self) markKernelModuleFileSelf(ctx);
      return { ctx, noted };
    }

    const DATA = {
      projectRoot: ROOT,
      files: { 'package.json': '{"main":"index.js"}', 'index.js': '', 'src/a.ts': '', 'src/b.ts': '', 'test/t.js': '' },
      aliasMaps: [alias(ROOT, [['@/*', ['src/*']]])],
      projectAliases: 0,
    };
    const CALLS: Call[] = [
      ['..', 'test/t.js', 'javascript'],
      ['@/a', 'src/b.ts', 'typescript'],
      ['./a', 'src/b.ts', 'typescript'],
      ['react', 'src/b.ts', 'typescript'],
      ['..', 'test/t.js', 'javascript'],
    ];

    it('check mode answers every call with both engines and compares the answer, the effects and a second call', () => {
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      const { ctx, noted } = bound(DATA);
      const answers = CALLS.map(([a, b, c]) => resolveImportPath(a, b, c as never, ctx));
      expect(answers).toEqual(['index.js', 'src/a.ts', 'src/a.ts', null, 'index.js']);
      // The reference's effects stand (twice for its first call: the check asks it again, from its memo).
      expect(noted).toEqual(['package.json']);
      const c = kernelRouteCounts().resolveImportPath!;
      expect(c).toMatchObject({ calls: 5, answered: 5, differences: 0, deferred: 0, gated: 0, results: 4, nulls: 1 });
    });

    it('on: the kernel answers and the route performs its effects; off: the reference', () => {
      process.env.CODEGRAPH_KERNEL_RESOLVE = '1';
      const { ctx, noted } = bound(DATA);
      expect(CALLS.map(([a, b, c]) => resolveImportPath(a, b, c as never, ctx))).toEqual(['index.js', 'src/a.ts', 'src/a.ts', null, 'index.js']);
      expect(noted).toEqual(['package.json']);
      expect(kernelRouteCounts().resolveImportPath).toMatchObject({ calls: 5, answered: 5 });
      process.env.CODEGRAPH_KERNEL_RESOLVE = '0';
      resetKernelRouteCounts();
      expect(resolveImportPath('./a', 'src/b.ts', 'typescript', ctx)).toBe('src/a.ts');
      expect(kernelRouteCounts().resolveImportPath).toMatchObject({ calls: 1, reference: 1 });
    });

    it('the gate: a language outside LANGUAGES and a context no resolver made stay with the reference; a lone surrogate defers', () => {
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      const { ctx } = bound(DATA);
      expect(() => resolveImportPath('./a', 'src/b.ts', 'constructor' as never, ctx)).toThrow(TypeError);
      expect(() => resolveImportPathReference('./a', 'src/b.ts', 'constructor' as never, ctx)).toThrow(TypeError);
      const plain = referenceContext(DATA).ctx;
      expect(resolveImportPath('./a', 'src/b.ts', 'typescript', plain)).toBe('src/a.ts');
      expect(resolveImportPath('./a\uD800', 'src/b.ts', 'typescript', ctx)).toBe(null);
      expect(kernelRouteCounts().resolveImportPath).toMatchObject({ calls: 3, gated: 2, deferred: 1, answered: 0, differences: 0 });
    });

    it('check mode throws on an answer that differs (a context that answers the reference and the kernel differently)', () => {
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      let asked = 0;
      const { ctx } = bound({ projectRoot: ROOT, files: {} });
      // True for the reference's first probe only: the kernel, asked after it, finds nothing.
      (ctx as unknown as Record<string, unknown>).fileExists = (f: string) => f === 'src/a.ts' && asked++ === 0;
      expect(() => resolveImportPath('./a', 'src/b.ts', 'typescript', ctx)).toThrow(KernelResolveDifference);
      expect(kernelRouteCounts().resolveImportPath!.differences).toBe(1);
    });

    it("the memos live as long as the reference's: dropped by clearImportResolverMemos, kept across an epoch", () => {
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      const { ctx } = bound(DATA);
      resolveImportPath('./a', 'src/b.ts', 'typescript', ctx);
      const id = kernelSessionIdOf(ctx);
      expect(kernel!.debugResolveImportMemoViews!(id)).toBe(1);
      advanceKernelEpoch(session);
      expect(kernel!.debugResolveImportMemoViews!(id)).toBe(1);
      // A second context object of the session: memos of its own.
      const other = referenceContext(DATA).ctx;
      bindKernelContext(other, session!);
      resolveImportPath('./a', 'src/b.ts', 'typescript', other);
      expect(kernel!.debugResolveImportMemoViews!(id)).toBe(2);
      clearImportResolverMemos(ctx);
      expect(kernel!.debugResolveImportMemoViews!(id)).toBe(1);
      // Still equal after the clear (both engines start again).
      expect(resolveImportPath('..', 'test/t.js', 'javascript', ctx)).toBe('index.js');
      expect(kernelRouteCounts().resolveImportPath!.differences).toBe(0);
    });

    it('a ported caller of context.resolveModuleFile runs the port itself on a resolver\'s own context, and the member otherwise', () => {
      const data = { ...DATA };
      const withMember = (self: boolean) => {
        const b = bound(data, self);
        (b.ctx as unknown as Record<string, unknown>).resolveModuleFile = (s: string, f: string, l: string) => resolveImportPathReference(s, f, l as never, b.ctx);
        return b;
      };
      const direct = withMember(true);
      const d = probeModuleFileFromKernel(direct.ctx, '..', 'test/t.js', 'javascript');
      expect(d).toMatchObject({ answer: 'index.js', calledMember: 0, effects: [['noteModuleConfigFile', 'package.json']] });
      endKernelSession(session);
      const viaHost = withMember(false);
      const h = probeModuleFileFromKernel(viaHost.ctx, '..', 'test/t.js', 'javascript');
      expect(h).toMatchObject({ answer: 'index.js', calledMember: 1, effects: [] });
      // The member's own code noted the manifest itself.
      expect(viaHost.noted).toEqual(['package.json']);
      // Without the member: absent, as `context.resolveModuleFile?.(…)` is undefined.
      const none = bound(data, true);
      expect(probeModuleFileFromKernel(none.ctx, '..', 'test/t.js', 'javascript').answer).toBe('absent');
    });

    it('a difference throws KernelResolveDifference with the call', () => {
      expect(new KernelResolveDifference('resolveImportPath', { referenceName: 'x' } as never, 'why').message).toContain('resolveImportPath');
    });
  });

  describe('the views a resolver drops', () => {
    it("a project with a class expression, synced 25 times: the kernel's memos of the views the resolver dropped go with them", async () => {
      const saved = process.env.CODEGRAPH_KERNEL_RESOLVE;
      // Check mode for every call of the index and the syncs: both engines answer each one.
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-import-path-views-'));
      const write = (rel: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
      };
      write('package.json', '{"name":"views","main":"src/main.ts"}');
      write('src/base.ts', 'export class Base {\n  run(): number { return 1; }\n}\n');
      write('src/util.ts', 'export function helper(): number { return 2; }\n');
      // The class expression: references outside it are resolved through a view without its classes.
      write('src/mixed.ts', "import { Base } from './base';\nimport { helper } from './util';\nexport const Mixed = class Inner extends Base {\n  go(): number { return helper(); }\n};\n");
      for (let i = 0; i < 12; i++) write(`src/m${i}.ts`, `import { helper } from './util';\nimport { Base } from './base';\nexport function f${i}(): number { return helper() + new Base().run(); }\n`);
      const main = (n: number) => `import { helper } from './util';\nimport { Mixed } from './mixed';\nexport function main(): number { return helper() + new Mixed().go() + ${n}; }\n`;
      write('src/main.ts', main(0));
      let cg: CodeGraph | undefined;
      try {
        cg = await CodeGraph.init(root, { index: true });
        const views = (): number => {
          const resolver = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver;
          return kernel!.debugResolveImportMemoViews!(kernelSessionIdOf(resolver.context));
        };
        const counts = [views()];
        for (let n = 1; n <= 25; n++) {
          write('src/main.ts', main(n));
          await cg.sync();
          counts.push(views());
        }
        // After the index: the resolver's own context and its class-expression-free view (2). After
        // each sync: the view the sync made (clearCaches dropped the base's memos and every view's;
        // the changed file's references are resolved through the new view), and the resolver's own
        // context, whose module index the sync's pythonScriptModuleScope builds (the rest of the import resolver: the port, as
        // the reference's pythonModuleIndex does on that context). Never growing.
        expect(counts[0]).toBeLessThanOrEqual(2);
        expect(counts.slice(1)).toEqual(Array(25).fill(2));
        // The answers after the last sync are still right.
        const from = cg.getNodesByKind('function').find((x) => x.name === 'main')!;
        const callees = cg.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => `${cg!.getNode(e.target)!.name}@${cg!.getNode(e.target)!.filePath}`).sort();
        // As the reference answers (check mode ran both engines on every call): `go` is a method of a
        // class expression, which resolution does not follow through `new Mixed()`.
        expect(callees).toEqual(['helper@src/util.ts']);
        expect(kernelRouteCounts().resolveImportPath?.differences ?? 0).toBe(0);
      } finally {
        cg?.close();
        fs.rmSync(root, { recursive: true, force: true });
        if (saved === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
        else process.env.CODEGRAPH_KERNEL_RESOLVE = saved;
      }
    }, 120000);
  });

  describe('the win32 branches, with the reference read on path.win32', () => {
    it('a Windows project root: relative, aliased and Python imports', () => {
      // The compiled reference, loaded afresh with `require('path')` answering `path.win32`
      // (its `path.posix` is still `path.posix`), as Windows runs it.
      const dist = path.join(__dirname, '..', 'dist', 'resolution', 'import-resolver.js');
      if (!fs.existsSync(dist)) return;
      const M = Module as unknown as { _load: (r: string, p: unknown, m: boolean) => unknown };
      const load = M._load;
      const distDir = path.join(__dirname, '..', 'dist');
      const req = createRequire(path.join(__dirname, 'here.js'));
      const before = new Set(Object.keys(req.cache));
      M._load = function (request: string, parent: { filename?: string } | undefined, isMain: boolean) {
        if (request === 'path' && parent?.filename?.startsWith(distDir)) return path.win32;
        return load.call(this, request, parent, isMain);
      };
      let win: { resolveImportPathReference: typeof resolveImportPathReference };
      try {
        for (const k of Object.keys(req.cache)) if (k.startsWith(distDir)) delete req.cache[k];
        win = req(dist);
      } finally {
        M._load = load;
        for (const k of Object.keys(req.cache)) if (k.startsWith(distDir) && !before.has(k)) delete req.cache[k];
      }
      const root = 'C:\\work\\proj';
      const data = {
        projectRoot: root,
        windows: true,
        cwd: 'C:\\work',
        files: { 'src/a.ts': '', 'src/b/index.ts': '', 'lib/x.ts': '', 'package.json': '{"main":"src/a.ts"}', 'py/pkg/__init__.py': '', 'py/pkg/m.py': '', 'pyproject.toml': '[tool.pytest.ini_options]\npythonpath = ["py", "C:\\\\abs", "..\\\\out"]\n' },
        allFiles: ['src/a.ts', 'src/b/index.ts', 'lib/x.ts', 'package.json', 'py/pkg/__init__.py', 'py/pkg/m.py', 'pyproject.toml'],
        aliasMaps: [alias(root, [['@/*', ['src/*']], ['#x', ['..\\outside\\x.ts']]], true)],
        projectAliases: 0,
      };
      const calls: Call[] = [
        ['./a', 'src/x.ts', 'typescript'],
        ['./b', 'src/x.ts', 'typescript'],
        ['../lib/x', 'src/x.ts', 'typescript'],
        ['../../../x', 'src/x.ts', 'typescript'],
        ['@/a', 'lib/x.ts', 'typescript'],
        ['#x', 'lib/x.ts', 'typescript'],
        ['lib/x', 'src/x.ts', 'typescript'],
        ['..', 'src/x.js', 'javascript'],
        ['pkg.m', 'tests/t.py', 'python'],
      ];
      const r = compareOnData(kernel, win!.resolveImportPathReference, data, calls, 20);
      expect(r.diffs).toEqual([]);
      const { ctx } = referenceContext(data);
      expect(win!.resolveImportPathReference('./a', 'src/x.ts', 'typescript', ctx as ResolutionContext)).toBe('src/a.ts');
    });
  });

  describe('time bounds: linear in the number of imports', () => {
    function project(n: number): { data: Data; calls: Call[] } {
      const files: Record<string, string> = {};
      const calls: Call[] = [];
      for (let i = 0; i < n; i++) files[`src/d${i % 97}/f${i}.ts`] = '';
      for (let i = 0; i < n; i++) {
        const j = (i * 13) % n;
        calls.push([`../d${j % 97}/f${j}`, `src/d${i % 97}/f${i}.ts`, 'typescript']);
      }
      return { data: { projectRoot: ROOT, files, aliasMaps: [alias(ROOT, [['@/*', ['src/*']]])], projectAliases: 0 }, calls };
    }
    it('4,000 files with 4,000 imports and one file with 40,000, in the kernel', () => {
      const { data, calls } = project(4000);
      const t0 = performance.now();
      const out = JSON.parse(kernel!.debugResolveImportPathOnData!(JSON.stringify(data), JSON.stringify(calls)));
      expect(out.filter((o: { answer: unknown }) => typeof o.answer === 'string').length).toBe(4000);
      const one: Call[] = Array.from({ length: 40000 }, (_, i) => [`./f${i}`, 'src/d0/main.ts', 'typescript']);
      const out2 = JSON.parse(kernel!.debugResolveImportPathOnData!(JSON.stringify(data), JSON.stringify(one)));
      expect(out2.length).toBe(40000);
      expect(performance.now() - t0).toBeLessThan(20000);
    });
  });
});
