/**
 * resolveViaImport in the native kernel (codegraph-kernel/src/resolve/via_import.rs,
 * via_import_exports.rs, via_import_python.rs, via_import_jvm.rs, ambient_modules.rs,
 * dart_libraries.rs, name_matcher.rs, test_paths.rs), held to the TypeScript
 * reference (docs/design/kernel-resolution.md, "resolveViaImport").
 *
 * - written cases of the reference's own tests, one project per family, indexed
 *   in check mode (every call answered by both engines and compared, a
 *   difference throws), each asserting the edges the reference's tests assert;
 * - the same projects function against function on data (the harness): the
 *   answer, the effects and every member and host helper asked, per reference;
 * - the route: the gate, on and off, a host helper's crossing (a node by its
 *   handle, read again by id when its list is gone), deferrals counted;
 * - the memos' lifetime: per view, dropped with the views the resolver drops
 *   (synced 25 times), never by the epoch; the journal of the import-path memo
 *   (check mode meets the memo as the reference did; a deferred run stores nothing);
 * - both path flavours for every case on data: the platform's bare `path`, and
 *   the other platform's, emulated (the compiled reference loaded with
 *   `require('path')` answering that flavour, the process answering for it);
 * - the win32 branches (a PHP include read with `path.win32`);
 * - each hand-written reader of a text (the export clauses and CommonJS
 *   patterns, the default-export heads, `__all__`, the ambient-module and
 *   namespace scans, the pubspec readers, `isTestFile` in both flavours, …)
 *   against the reference's own function on a small enumeration;
 * - time bounds: a barrel of 16,000 names through the longest chain, and a
 *   file of many references, linear in the kernel.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Module, { createRequire } from 'module';
import { getKernel } from '../src/extraction/kernel/loader';
import { resolveImportPath, resolveViaImport, resolveViaImportReference, REEXPORT_MAX_DEPTH } from '../src/resolution/import-resolver';
import { kernelRouteCounts, kernelSessionIdOf, resetKernelRouteCounts, kernelHelperCounts } from '../src/resolution/kernel-route';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import { CodeGraph } from '../src';
import { runProject } from '../scripts/resolve-via-import-harness.mjs';
import { READERS, GAPS, LINE_ENDS, compareReader, enumerate } from '../scripts/resolve-via-import-readers.mjs';

const kernel = getKernel();
const ready = !!kernel?.debugResolveViaImportOnData && (kernel.contractInfo?.().resolve ?? []).includes('resolveViaImport');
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

type Files = Record<string, string>;

function writeProject(files: Files): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-via-import-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

const roots: string[] = [];
const graphs: CodeGraph[] = [];
afterEach(() => {
  for (const g of graphs.splice(0)) g.close();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

/** Every host helper call the indexes of this file made, by helper (check mode: each answer compared with the reference). */
const crossed: Record<string, number> = {};

/** Index `files` with the route in `mode`, on this thread: the graph and the route's counts of resolveViaImport. */
async function indexed(files: Files, mode: 'check' | 'on' | '0' = 'check') {
  const saved = { r: process.env.CODEGRAPH_KERNEL_RESOLVE, p: process.env.CODEGRAPH_NO_PARALLEL_RESOLVE };
  process.env.CODEGRAPH_KERNEL_RESOLVE = mode;
  process.env.CODEGRAPH_NO_PARALLEL_RESOLVE = '1';
  resetKernelRouteCounts();
  const root = writeProject(files);
  roots.push(root);
  try {
    const cg = await CodeGraph.init(root, { index: true });
    graphs.push(cg);
    const helpers = kernelHelperCounts();
    for (const [h, n] of Object.entries(helpers)) crossed[h] = (crossed[h] ?? 0) + n;
    return { cg, root, counts: kernelRouteCounts().resolveViaImport, helpers };
  } finally {
    for (const [k, v] of [['CODEGRAPH_KERNEL_RESOLVE', saved.r], ['CODEGRAPH_NO_PARALLEL_RESOLVE', saved.p]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Every edge out of nodes named `from` of `kind`, as `targetName@file`. */
function edges(cg: CodeGraph, from: string, kind: string = 'calls'): string[] {
  const out: string[] = [];
  for (const k of ['function', 'method', 'file', 'class', 'variable', 'constant'] as const) {
    for (const n of cg.getNodesByKind(k).filter((x) => x.name === from)) {
      for (const e of cg.getOutgoingEdges(n.id).filter((x) => x.kind === kind)) {
        const t = cg.getNode(e.target)!;
        out.push(`${t.name}@${t.filePath}`);
      }
    }
  }
  return out.sort();
}

/** Written cases, one project per family, each with the edges the reference's own tests assert. */
export const CASES: { name: string; files: Files; expect: [string, string, string?][] }[] = [
  {
    name: 'TS barrels: a rename, `export *`, a namespace re-export, zod\'s `export { z }`, a cycle (js-namespace-reexports, named-reexport-module)',
    files: {
      'src/schemas.ts': 'export function ipv4(): number { return 1; }\nexport function email(): number { return 2; }\n',
      'src/external.ts': "export * from './schemas';\n",
      'src/index.ts': "import * as z from './external';\nexport { z };\nexport { email as mail } from './schemas';\nexport * as ns from './schemas';\n",
      'src/cycle-a.ts': "export * from './cycle-b';\n",
      'src/cycle-b.ts': "export * from './cycle-a';\n",
      'src/use.ts': "import { z, mail, ns } from './index';\nimport { nothing } from './cycle-a';\nexport function use(): number { return z.ipv4() + mail() + ns.email() + nothing(); }\n",
    },
    expect: [['use', 'ipv4@src/schemas.ts'], ['use', 'email@src/schemas.ts']],
  },
  {
    name: 'default exports: a declaration, a binding, an object, anonymous, CommonJS (default-export-declaration, commonjs-exports, js-default-export-object-members)',
    files: {
      'src/page.ts': 'export function loader() { return 1; }\nexport default function Page() { return 2; }\n',
      'src/home.ts': 'const Home = () => 3;\nexport default Home;\n',
      'src/api.ts': 'export default {\n  fetchUser() { return 4; },\n};\n',
      'src/anon.ts': 'export function helperInside() { return 5; }\nexport default function () { return 6; }\n',
      // A class expression under its own name: a view without class expressions finds the constant, the resolver's context the class.
      'src/widget.ts': 'export const Widget = class Widget { run() { return 1; } };\n',
      'src/widget.test.ts': "import { Widget } from './widget';\nexport function probe() { return new Widget().run(); }\n",
      'src/widget-use.ts': "import { Widget } from './widget';\nexport function useWidget() { return new Widget().run(); }\n",
      // A template literal whose text holds a line `export default Helper`, Helper a function of the
      // file, before the file's own `export default`: a head inside template text is no statement, so
      // the default is Main.
      'src/tpl.ts': 'export function Helper() { return 1; }\nconst doc = `\nexport default Helper\n`;\nexport default function Main() { return doc; }\n',
      'src/use-tpl.ts': "import Main from './tpl';\nexport function useTpl() { return Main(); }\n",
      // An ES module written `.mjs`: of the JS family, so its own `export default` statement names the default.
      'src/esm.mjs': 'export function helperFirst() { return 1; }\nexport default function Main2() { return 2; }\n',
      'src/use-esm.ts': "import Main2 from './esm.mjs';\nexport function useEsm() { return Main2(); }\n",
      // Two heads that each name a node (one in JSX text, as a page showing code writes it): the first that does is the default.
      'src/doc.tsx': "export const Doc = () => (<pre>\nexport default Doc\n</pre>);\nexport default function Main() { return 9; }\n",
      'lib/express.js': 'function createApplication() { return 7; }\nexports = module.exports = createApplication;\nexports.extra = function extra() { return 8; };\n',
      'lib/index.js': "module.exports = require('./express');\n",
      'src/use.ts': "import Page from './page';\nimport Home from './home';\nimport api from './api';\nimport anon from './anon';\nimport Main from './doc';\nconst express = require('../lib/index');\nexport function use() { return Page() + Home() + api.fetchUser() + anon() + express() + express.extra() + Main(); }\n",
    },
    expect: [['use', 'Page@src/page.ts'], ['use', 'Home@src/home.ts'], ['useTpl', 'Main@src/tpl.ts']],
  },
  {
    name: "a repository's own `declare module` (ambient-module-imports)",
    files: {
      'package.json': '{"name":"app","dependencies":{"mammoth":"1.0.0","dq":"1.0.0","up":"1.0.0"}}',
      'typings/mammoth/index.d.ts': "declare module 'mammoth' {\n  export interface MammothOptions { styleMap?: string }\n  export function convertToHtml(input: string, options?: MammothOptions): string;\n}\n",
      'src/editor.ts': "import { convertToHtml, MammothOptions } from 'mammoth';\nexport function edit(o: MammothOptions) { return convertToHtml('x', o); }\n",
      // A copy in an examples folder: test code, so the project's own declaration is the answer.
      'examples/types/mammoth.d.ts': "declare module 'mammoth' {\n  export function convertToHtml(input: string): string;\n}\n",
      // A member of a namespace nested in another, and the outer's own namesake.
      // A declaration file whose extension is written in capitals (`DECLARATION_FILE` is `/i`).
      'typings/upper.D.ts': "declare module 'up' {\n  export function up(): number;\n}\n",
      'src/up-use.ts': "import { up } from 'up';\nexport function useUp() { return up(); }\n",
      // Double quotes after `declare module` (the scan's first test, `/\bdeclare\s+module\s*['"]/`).
      'typings/dq.d.ts': 'declare module "dq" {\n  export function dq(): number;\n}\n',
      'src/dq-use.ts': "import { dq } from 'dq';\nexport function useDq() { return dq(); }\n",
      'src/ns.ts': 'export namespace Outer {\n  export namespace Inner {\n    export function deep() { return 1; }\n  }\n  export function deep() { return 2; }\n}\n',
      'src/nested.ts': "import { Outer } from './ns';\nexport function nested() { return Outer.Inner.deep() + Outer.deep(); }\n",
    },
    expect: [['edit', 'convertToHtml@typings/mammoth/index.d.ts']],
  },
  {
    name: 'Svelte and Vue components through a barrel (#629)',
    files: {
      'src/lib/Button.svelte': '<script lang="ts">\n  export let label = "x";\n</script>\n<button>{label}</button>\n',
      'src/lib/index.ts': "export { default as Button } from './Button.svelte';\n",
      'src/App.svelte': '<script lang="ts">\n  import { Button } from "./lib";\n  import Card from "./Card.vue";\n</script>\n<Button label="go" />\n',
      'src/Card.vue': '<template><div/></template>\n<script setup lang="ts">\nimport { Button } from "./lib";\n</script>\n',
    },
    expect: [],
  },
  {
    name: 'Python: a package re-export, star imports with and without __all__, relative imports, a module call (python-package-reexports, python-import-module-target)',
    files: {
      'pkg/__init__.py': 'from .impl import helper\nfrom .stars import *\n',
      'pkg/impl.py': 'def helper():\n    return 1\n\ndef _hidden():\n    return 2\n',
      'pkg/stars.py': '__all__ = ["starred"]\n\ndef starred():\n    return 3\n\ndef unlisted():\n    return 4\n',
      'pkg/sub/mod.py': 'def func():\n    return 5\n',
      'pkg/core.py': 'def reverts():\n    return 6\n',
      'pkg/other.py': 'def reverts():\n    return 7\n',
      'app.py': 'import pkg.sub.mod\nfrom pkg import helper, starred\nfrom . import pkg as p2\nfrom pkg.core import reverts\n\ndef main():\n    pkg.sub.mod.func()\n    helper()\n    starred()\n\ndef local():\n    from pkg.other import reverts\n    return reverts()\n\ndef outer():\n    return reverts()\n',
    },
    expect: [['main', 'helper@pkg/impl.py'], ['main', 'starred@pkg/stars.py'], ['main', 'func@pkg/sub/mod.py'], ['outer', 'reverts@pkg/core.py']],
  },
  {
    name: 'Java and Kotlin: a static import, an alias, a file facade, expect and actual (jvm-cross-language-imports)',
    files: {
      'src/main/java/com/example/Util.java': 'package com.example;\npublic class Util {\n  public static int make() { return 1; }\n  public static class Nested { public static int deep() { return 2; } }\n}\n',
      'src/main/java/com/example/App.java': 'package com.example.app;\nimport com.example.Util;\nimport static com.example.Util.make;\nimport com.example.kt.UtilsKt;\npublic class App {\n  int run() { return Util.make() + Util.Nested.deep() + make() + UtilsKt.helper(); }\n}\n',
      'src/main/kotlin/com/example/kt/Utils.kt': 'package com.example.kt\nfun helper(): Int = 3\n',
      'src/main/kotlin/com/example/kt/Use.kt': 'package com.example.kt\nimport com.example.Util as Made\nimport com.example.model.Model\nfun use(): Int = Made.make() + Model.ext()\n',
      'src/main/kotlin/com/example/model/Model.kt': 'package com.example.model\nclass Model\nfun Model.ext(): Int = 1\n',
      'lib/src/commonMain/kotlin/a/Plat.kt': 'package a\nexpect fun plat(): Int\n',
      'lib/src/androidMain/kotlin/a/Plat.kt': 'package a\nactual fun plat(): Int = 1\n',
      'lib/src/commonMain/kotlin/a/Use.kt': 'package a\nimport a.plat\nfun usePlat(): Int = plat()\n',
    },
    expect: [['run', 'make@src/main/java/com/example/Util.java']],
  },
  {
    name: 'Go: a package member through its import (#388, #2322)',
    files: {
      'go.mod': 'module github.com/example/proj\n\ngo 1.21\n',
      'pkga/a.go': 'package pkga\n\nfunc FuncX() int { return 1 }\n',
      'x/util/u.go': 'package util\n\nfunc Same() int { return 2 }\n',
      'y/util/u.go': 'package util\n\nfunc Same() int { return 3 }\n',
      'main.go': 'package main\n\nimport (\n\t"github.com/example/proj/pkga"\n\t"github.com/example/proj/y/util"\n)\n\nfunc main() { pkga.FuncX(); util.Same() }\n',
    },
    expect: [['main', 'FuncX@pkga/a.go'], ['main', 'Same@y/util/u.go']],
  },
  {
    name: 'Rust: a crate path in a workspace, PHP includes and `use`, Lua and Luau requires, Nix, COBOL, C includes',
    files: {
      'Cargo.toml': '[workspace]\nmembers = ["core"]\n',
      'core/Cargo.toml': '[package]\nname = "core"\n',
      'core/src/lib.rs': 'pub mod read;\npub fn top() -> i32 { read::read() }\n',
      'core/src/read.rs': 'pub fn read() -> i32 { 1 }\n',
      'core/src/main.rs': 'fn main() { crate::read::read(); crate::missing::gone(); }\n',
      'web/index.php': "<?php\nrequire_once __DIR__ . '/inc/db.php';\ninclude 'config';\nuse App\\Models\\User;\n$u = new User();\n",
      'web/inc/db.php': '<?php\nfunction db() { return 1; }\n',
      'web/config.php': '<?php\n$x = 1;\n',
      'web/App/Models/User.php': '<?php\nnamespace App\\Models;\nclass User {}\n',
      'lua/a/b.lua': 'local M = {}\nreturn M\n',
      'lua/init.lua': 'local b = require("a.b")\nlocal S = require(script.Parent.Signal)\n',
      'lua/Signal.luau': 'return {}\n',
      'nix/default.nix': '{ pkgs }: import ./x.nix { }\n',
      'nix/x.nix': '{ }: { }\n',
      'cbl/MAIN.cbl': '       IDENTIFICATION DIVISION.\n       PROGRAM-ID. MAIN.\n       DATA DIVISION.\n       WORKING-STORAGE SECTION.\n       COPY CUSTREC.\n       PROCEDURE DIVISION.\n           STOP RUN.\n',
      'cbl/CUSTREC.cpy': '       01 CUST-REC.\n          05 CUST-ID PIC 9(5).\n',
      'c/util.h': 'int util(void);\n',
      'c/main.c': '#include "util.h"\nint main(void) { return util(); }\n',
    },
    expect: [],
  },
  {
    name: 'Dart: a package URI, a part, a relative export (dart-import-uris, dart-part-directives)',
    files: {
      'pubspec.yaml': 'name: app\n',
      'lib/x.dart': "library x;\npart 'x_part.dart';\nexport 'y.dart';\nint x() => 1;\n",
      'lib/x_part.dart': "part of x;\nint p() => 2;\n",
      'lib/y.dart': 'int y() => 3;\n',
      'bin/main.dart': "import 'package:app/x.dart';\nimport 'dart:async';\nvoid main() { x(); y(); }\n",
    },
    expect: [],
  },
  {
    // innermostBlock: a member is the one directly in the block a path names, not in a block around it.
    name: 'a function merged with nested namespaces, members read through the import (innermostBlock)',
    files: {
      'src/merged.ts':
        'export function f() { return 1; }\nexport namespace f {\n  export function g() { return 2; }\n  export namespace inner {\n    export function h() { return 3; }\n    export function g() { return 4; }\n  }\n}\nexport function k() { return 5; }\nexport namespace k.deep {\n  export function only() { return 6; }\n}\n',
      'src/use-merged.ts':
        "import { f, k } from './merged';\nexport function useMerged() {\n  f(); f.g(); f.h(); f.inner.h(); f.inner.g(); k.only(); k.deep.only();\n}\n",
    },
    expect: [],
  },
  {
    // A Java construction written through a qualifier is no construction of a bare name the file
    // imports: `new Eval.Tag(n)` under `import x.Tag` is Eval's `Tag` (#3722).
    name: 'Java: `new Outer.Inner(...)` beside a single-type import of another `Inner` (javaConstructionQualifier)',
    files: {
      'src/x/Tag.java': 'package x;\npublic class Tag {\n  public Tag(String n) { }\n}\n',
      'src/c/Eval.java': 'package c;\npublic abstract class Eval {\n  public static final class Tag extends Eval {\n    public Tag(String n) { }\n  }\n}\n',
      'src/b/Doc.java': 'package b;\nimport c.Eval;\nimport x.Tag;\npublic class Doc {\n  Object qualified(String n) { return new Eval.Tag(n); }\n  Object bare(String n) { return new Tag(n); }\n}\n',
    },
    expect: [['qualified', 'Tag@src/c/Eval.java', 'instantiates'], ['bare', 'Tag@src/x/Tag.java', 'instantiates']],
  },
  {
    // pickJvmDeclaration and pickClosestJvmCandidate: an `expect` class and its `actual`s, imported from a
    // JVM source set, from Java in a plain `main` (kmpJvmTarget) and from Kotlin.
    name: 'Kotlin Multiplatform: an expect class and two actuals, imported from a JVM set, from Java and from Kotlin (pickJvmDeclaration)',
    files: {
      'lib/src/commonMain/kotlin/a/Clock.kt': 'package a\nexpect class Clock() { fun now(): Int }\n',
      'lib/src/jvmMain/kotlin/a/Clock.kt': 'package a\nactual class Clock actual constructor() { actual fun now(): Int = 1 }\n',
      'lib/src/androidMain/kotlin/a/Clock.kt': 'package a\nactual class Clock actual constructor() { actual fun now(): Int = 2 }\n',
      'lib/src/jvmMain/kotlin/a/Use.kt': 'package a\nimport a.Clock\nfun useClock(): Int = Clock().now()\n',
      'app/src/main/java/b/UseJ.java': 'package b;\nimport a.Clock;\npublic class UseJ { int run() { return new Clock().now(); } }\n',
      'app/src/main/kotlin/b/UseK.kt': 'package b\nimport a.Clock\nfun useK(): Int = Clock().now()\n',
      // From another module's common set: every candidate as far, so the `expect` (pickClosestJvmCandidate's tie).
      'app/src/commonMain/kotlin/b/UseC.kt': 'package b\nimport a.Clock\nfun useC(): Int = Clock().now()\n',
      // An iOS set's own actual before a broader set's (pickJvmDeclaration's own set first; `iosMain` sorts ahead).
      'lib/src/iosMain/kotlin/a/Clock.kt': 'package a\nactual class Clock actual constructor() { actual fun now(): Int = 3 }\n',
      'lib/src/iosX64Main/kotlin/a/Clock.kt': 'package a\nactual class Clock actual constructor() { actual fun now(): Int = 4 }\n',
      'app/src/iosX64Main/kotlin/b/UseI.kt': 'package b\nimport a.Clock\nfun useI(): Int = Clock().now()\n',
    },
    expect: [],
  },
  {
    // kindRank: a `declare module` block's interface and constant of one name, read as a type and as a value.
    name: "a repository's `declare module` with an interface and a constant of one name (kindRank)",
    files: {
      'package.json': '{"name":"app","dependencies":{"lib":"1.0.0"}}',
      // The constant first: a type position takes the interface after it.
      'typings/lib.d.ts': "declare module 'lib' {\n  export const Opts: Opts;\n  export interface Opts { a: number }\n  export function make(o: Opts): Opts;\n}\n",
      'src/u.ts': "import { Opts, make } from 'lib';\nexport function u(o: Opts) { return make(Opts); }\n",
    },
    expect: [],
  },
  {
    // pathDependencies: two packages of one name; the importer's own pubspec names the one it means by path.
    name: 'Dart: two packages of one name, the one the pubspec names by path (pathDependencies)',
    files: {
      'app/pubspec.yaml': 'name: app\ndependencies:\n  dep:\n    path: ../pkgs/b/dep\n',
      'app/lib/main.dart': "import 'package:dep/x.dart';\nvoid main() { x(); }\n",
      'pkgs/a/dep/pubspec.yaml': 'name: dep\n',
      'pkgs/a/dep/lib/x.dart': 'int x() => 1;\n',
      'pkgs/b/dep/pubspec.yaml': 'name: dep\n',
      'pkgs/b/dep/lib/x.dart': 'int x() => 2;\n',
    },
    expect: [],
  },
  {
    // A run that defers (a receiver pattern the translator refuses, and that may match): the route
    // answers it with the reference, and the run's memos are dropped (`ViaMemos::clear`).
    name: 'Python: a value bound as `app = Flask(__name__)`, its members read through an import (a run that defers)',
    files: {
      'myapp.py': 'from flask import Flask\napp = Flask(__name__)\n',
      'views.py': "from myapp import app\n\n@app.route('/')\ndef index():\n    return app.config\n",
    },
    expect: [],
  },
];

run('resolveViaImport in the native kernel', () => {
  it('the binary lists the routed function and the name matcher\'s helpers it calls back', () => {
    const info = kernel!.contractInfo!();
    expect(info.resolve).toContain('resolveViaImport');
    for (const h of ['goRefQualifier', 'isKotlinExtensionInScope', 'localReceiverTypePatterns', 'pythonFunctionImportKeys', 'pythonFunctionModuleAlias', 'pythonModuleImportKeys', 'pythonReceiverBinding', 'resolveMethodOnType', 'resolveObjectLiteralBinding', 'resolveObjectLiteralMember', 'retargetSelfOverload', 'rustPathTarget', 'tsImportedTypeFile', 'javaNewOfProjectType']) {
      expect(info.resolveHelpers).toContain(h);
    }
    expect(REEXPORT_MAX_DEPTH).toBe(8);
  });

  describe("the reference's own cases, indexed in check mode", () => {
    for (const c of CASES) {
      it(c.name, async () => {
        const { cg, counts } = await indexed(c.files);
        expect(counts?.differences ?? 0).toBe(0);
        expect(counts?.gateViolations ?? 0).toBe(0);
        expect(counts?.failed ?? 0).toBe(0);
        expect(counts?.answered ?? 0).toBeGreaterThan(0);
        for (const [from, to, kind] of c.expect) expect(edges(cg, from, kind)).toContain(to);
      }, 60000);
    }
  });

  it('the default-export and Python cases written with CRLF, indexed in check mode', async () => {
    for (const c of [CASES[1]!, CASES[4]!]) {
      const files = Object.fromEntries(Object.entries(c.files).map(([k, v]) => [k, v.replace(/\n/g, '\r\n')]));
      const { cg, counts } = await indexed(files);
      expect(counts?.differences ?? 0).toBe(0);
      expect(counts?.answered ?? 0).toBeGreaterThan(0);
      for (const [from, to, kind] of c.expect) expect(edges(cg, from, kind)).toContain(to);
    }
  }, 60000);

  describe('function against function on data', () => {
    it('every case project: answers, effects and every member and helper asked, references as asked and varied', async () => {
      const summary: Record<string, number> = {};
      for (const c of CASES) {
        const root = writeProject(c.files);
        roots.push(root);
        const r = await runProject(root, { perLanguage: 200, seed: 3 });
        expect(r.diffs).toEqual([]);
        for (const [lang, row] of Object.entries(r.perLanguage as Record<string, { refs: number }>)) summary[lang] = (summary[lang] ?? 0) + row.refs;
      }
      for (const lang of ['typescript', 'python', 'java', 'kotlin', 'go', 'php', 'lua', 'dart', 'svelte']) expect(summary[lang] ?? 0).toBeGreaterThan(0);
    }, 300000);

    it('the same with every text written with CRLF, as a Windows checkout holds it', async () => {
      for (const c of [CASES[0]!, CASES[1]!, CASES[4]!, CASES[8]!]) {
        const root = writeProject(c.files);
        roots.push(root);
        const r = await runProject(root, { perLanguage: 200, seed: 5, crlf: true });
        expect(r.diffs).toEqual([]);
      }
    }, 200000);
  });

  describe('the route', () => {
    it('on: the kernel answers what check mode compared; off: the reference; the gate passes every reference', async () => {
      const c = CASES[0]!;
      const on = await indexed(c.files, 'on');
      expect(on.counts?.answered ?? 0).toBeGreaterThan(0);
      expect(on.counts?.gated ?? 0).toBe(0);
      const off = await indexed(c.files, '0');
      expect(off.counts?.reference ?? 0).toBeGreaterThan(0);
      expect(off.counts?.answered ?? 0).toBe(0);
      expect(edges(on.cg, 'use')).toEqual(edges(off.cg, 'use'));
    }, 60000);

    it('a context no resolver made defers (the memos are a session\'s), and the reference answers', () => {
      const saved = process.env.CODEGRAPH_KERNEL_RESOLVE;
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'on';
      resetKernelRouteCounts();
      try {
        const ctx = {
          getNodesInFile: () => [], getNodesByName: () => [], getNodesByQualifiedName: () => [], getNodesByKind: () => [],
          fileExists: () => false, readFile: () => 'x', getProjectRoot: () => '/p', getAllFiles: () => [], getNodesByLowerName: () => [],
          getImportMappings: () => [], getNodeById: () => null,
        } as unknown as ResolutionContext;
        const ref: UnresolvedRef = { fromNodeId: 'n', referenceName: 'foo', referenceKind: 'calls', line: 1, column: 0, filePath: 'a.ts', language: 'typescript' };
        expect(resolveViaImport(ref, ctx)).toBe(resolveViaImportReference(ref, ctx));
        const counts = kernelRouteCounts().resolveViaImport!;
        expect(counts.deferred).toBe(1);
      } finally {
        if (saved === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
        else process.env.CODEGRAPH_KERNEL_RESOLVE = saved;
      }
    });

    it('host helpers cross for an imported value\'s member and an object literal\'s, and their answers are the reference\'s', async () => {
      const { cg, counts, helpers } = await indexed({
        'src/store.ts': 'export class ReproStore { notify(): number { return 1; } }\nexport const reproStore = new ReproStore();\nexport const api = { call() { return 2; } };\n',
        'src/use.ts': "import { reproStore, api } from './store';\nexport function use() { return reproStore.notify() + api.call(); }\n",
      });
      expect(counts?.differences ?? 0).toBe(0);
      expect(edges(cg, 'use')).toEqual(['call@src/store.ts', 'notify@src/store.ts']);
      expect((helpers.resolveObjectLiteralMember ?? 0) + (helpers.localReceiverTypePatterns ?? 0)).toBeGreaterThan(0);
    }, 60000);

    it('a relative directory import reads its package.json main: check mode meets the import-path memo as the reference did (the journal)', async () => {
      const { cg, counts } = await indexed({
        'package.json': '{"name":"root","main":"fastify.js"}',
        'fastify.js': 'function fastify() { return 1; }\nmodule.exports = fastify;\n',
        'test/a.test.js': "const fastify = require('..');\nfunction t() { return fastify(); }\nmodule.exports = t;\n",
        'test/b.test.js': "const fastify = require('..');\nfunction u() { return fastify(); }\nmodule.exports = u;\n",
      });
      expect(counts?.differences ?? 0).toBe(0);
      expect(edges(cg, 't')).toContain('fastify@fastify.js');
    }, 60000);

    it("the journal itself: the reference's import-path entries go aside for the kernel's run, and come back when the kernel defers", async () => {
      const { cg } = await indexed({
        'src/a.ts': 'export function a() { return 1; }\n',
        'src/b.ts': 'export function b() { return 2; }\n',
        'src/use.ts': "import { a } from './a';\nexport function use() { return a(); }\n",
      }, 'on');
      const context = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
      const session = kernelSessionIdOf(context);
      const keys = (): number => kernel!.debugResolveImportMemoSize!(session)[1]!;
      const before = keys();
      // As checked() runs it: a frame, the reference's run (here one import path, routed on), the swap, the end.
      kernel!.resolveCheckBegin!(session);
      expect(resolveImportPath('./b', 'src/use.ts', 'typescript', context)).toBe('src/b.ts');
      const filled = keys();
      expect(filled).toBeGreaterThan(before);
      kernel!.resolveCheckSwap!(session);
      expect(keys()).toBe(before);
      kernel!.resolveCheckEnd!(session, true);
      expect(keys()).toBe(filled);
      // When the kernel answered, its own entries stand and the reference's go.
      kernel!.resolveCheckBegin!(session);
      expect(resolveImportPath('./a', 'src/b.ts', 'typescript', context)).toBe('src/a.ts');
      kernel!.resolveCheckSwap!(session);
      kernel!.resolveCheckEnd!(session, false);
      expect(keys()).toBe(filled);
    }, 60000);
  });

  it('every host helper crossed in the check-mode indexes above, each answer the reference\'s', () => {
    // The checks above compared every answer that rested on these crossings (a difference throws).
    for (const h of ['goRefQualifier', 'isKotlinExtensionInScope', 'localReceiverTypePatterns', 'pythonFunctionImportKeys', 'pythonFunctionModuleAlias', 'pythonModuleImportKeys', 'pythonReceiverBinding', 'resolveMethodOnType', 'resolveObjectLiteralBinding', 'resolveObjectLiteralMember', 'retargetSelfOverload', 'rustPathTarget', 'tsImportedTypeFile', 'javaNewOfProjectType']) {
      expect(crossed[h] ?? 0, h).toBeGreaterThan(0);
    }
  });

  describe("the memos' lifetime", () => {
    it.skipIf(!kernel?.debugResolveMemoRollback)('a run that defers drops its view\'s memos (memo_rollback, ViaMemos::clear)', async () => {
      const c = CASES.find((x) => x.name.startsWith('Python: a value bound as'))!;
      const { cg, counts } = await indexed(c.files);
      // The route answered the deferred run with the reference, and compared the rest.
      expect(counts?.deferred ?? 0).toBeGreaterThan(0);
      expect(counts?.differences ?? 0).toBe(0);
      const session = kernelSessionIdOf((cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context);
      const keys = (): [number, string[]][] => JSON.parse(kernel!.debugResolveViaMemoKeys!(session));
      const held = keys().filter(([, k]) => k.length > 0);
      expect(held.length).toBeGreaterThan(0);
      for (const [view] of held) kernel!.debugResolveMemoRollback!(session, view);
      for (const [, k] of keys()) expect(k).toEqual([]);
    }, 60000);

    it("synced 25 times: the kernel's memos of the views the resolver dropped go with them, never growing", async () => {
      const saved = process.env.CODEGRAPH_KERNEL_RESOLVE;
      process.env.CODEGRAPH_KERNEL_RESOLVE = 'check';
      const files: Files = {
        'package.json': '{"name":"views","main":"src/main.ts"}',
        'src/base.ts': 'export class Base {\n  run(): number { return 1; }\n}\n',
        'src/util.ts': "export function helper(): number { return 2; }\nexport * from './more';\n",
        'src/more.ts': 'export function more(): number { return 3; }\n',
        'src/mixed.ts': "import { Base } from './base';\nimport { helper } from './util';\nexport const Mixed = class Inner extends Base {\n  go(): number { return helper(); }\n};\n",
      };
      for (let i = 0; i < 12; i++) files[`src/m${i}.ts`] = `import { helper, more } from './util';\nimport { Base } from './base';\nexport function f${i}(): number { return helper() + more() + new Base().run(); }\n`;
      const main = (n: number) => `import { helper, more } from './util';\nimport { Mixed } from './mixed';\nexport function main(): number { return helper() + more() + new Mixed().go() + ${n}; }\n`;
      files['src/main.ts'] = main(0);
      const root = writeProject(files);
      roots.push(root);
      let cg: CodeGraph | undefined;
      try {
        cg = await CodeGraph.init(root, { index: true });
        const session = (): number => kernelSessionIdOf((cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context);
        // Both the resolver's context and its class-expression-free view answered (the references inside
        // the class expression through one, the rest through the other), each into memos of its own: an
        // entry one made (`Mixed`, `more`) is not found through the other.
        const keys = JSON.parse(kernel!.debugResolveViaMemoKeys!(session())) as [number, string[]][];
        expect(keys.length).toBe(2);
        const names = keys
          .map(([, k]) => k.filter((x) => x.startsWith('exported:')).map((x) => x.split('\u0000')[2]!).sort())
          .sort((a, b) => a.length - b.length);
        expect(names).toEqual([['Base', 'helper'], ['Base', 'Mixed', 'helper', 'more']]);
        const sizes = [kernel!.debugResolveViaMemoSize!(session())];
        for (let n = 1; n <= 25; n++) {
          fs.writeFileSync(path.join(root, 'src/main.ts'), main(n));
          await cg.sync();
          sizes.push(kernel!.debugResolveViaMemoSize!(session()));
        }
        // After the index the views of the last pass hold what they read; after each sync only the
        // view the sync resolved through holds any (clearCaches dropped the base's memos and every view's).
        expect(sizes[0]).toEqual([2, 12]);
        for (const s of sizes.slice(1)) expect(s).toEqual([1, 6]);
        expect(edges(cg, 'main')).toEqual(['helper@src/util.ts', 'more@src/more.ts']);
      } finally {
        cg?.close();
        if (saved === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
        else process.env.CODEGRAPH_KERNEL_RESOLVE = saved;
      }
    }, 180000);
  });

  describe("the hand-written readers against the reference's own, on a small enumeration each", () => {
    // Each reader, on every argument it is asked with, against the reference's own function:
    // - every text of up to `k` tokens of its vocabulary, every gap nothing, a blank, a line end or CRLF
    //   (for a reader of lines with a `\r` alone, U+2028 and U+2029 as tokens too);
    // - the same after each of its prefixes, and inside each of its frames (a statement around the
    //   tokens: `export {` … `}`, `module.exports = require(` … `)`, `__all__ = [` … `]`, …), the
    //   joins every gap;
    // - texts written for shapes those sizes do not reach, and the witnesses: the shortest text on
    //   which a planted fault of the port or a break of the reference shows.
    // `k` the largest that keeps each pass to about twenty thousand texts. The full sizes, the
    // projects' files and random texts: scripts/resolve-via-import-readers-proof.mjs.
    const BUDGET = 20000;
    const pass = (texts: string[], vocab: string[], wrap: (t: string) => string[], per: number): void => {
      let size = 0;
      for (let k = 1; k <= 6; k++) {
        const more = vocab.length ** k * GAPS.length ** (k - 1) * per;
        if (size + more > BUDGET) break;
        size += more;
        for (const t of enumerate(vocab, k)) texts.push(...wrap(t));
      }
    };
    for (const [name, spec] of Object.entries(READERS)) {
      for (const arg of spec.args) {
        it(`${name}${arg ? `(${arg})` : ''}`, () => {
          const texts: string[] = [];
          const vocabularies = spec.lineEnds ? [spec.vocab, [...spec.vocab, ...LINE_ENDS]] : [spec.vocab];
          for (const vocab of vocabularies) {
            for (const prefix of spec.prefixes ?? ['']) {
              if (!prefix) pass(texts, vocab, (t) => [t], 1);
              else pass(texts, vocab, (t) => GAPS.map((g) => prefix + g + t), GAPS.length);
            }
            for (const [before, after] of spec.frames ?? []) {
              pass(texts, vocab, (t) => GAPS.flatMap((g) => [`${before}${g}${t}${g}${after}`, `${before}${g}${t}${after}`]), GAPS.length * 2);
            }
          }
          texts.push(...(spec.written ?? []));
          for (const [a, t] of spec.witnesses ?? []) if (a === arg) texts.push(t);
          const r = compareReader(kernel, name, texts, arg);
          expect(r.diffs).toEqual([]);
          expect(r.differences).toBe(0);
          expect(r.texts).toBeGreaterThan(spec.vocab.length);
        }, 30000);
      }
    }
  });

  describe('the win32 branches, with the reference read on path.win32', () => {
    it('a PHP include from a Windows project root', () => {
      const dist = path.join(__dirname, '..', 'dist', 'resolution', 'import-resolver.js');
      if (!fs.existsSync(dist)) return;
      const M = Module as unknown as { _load: (r: string, p: unknown, m: boolean) => unknown };
      const load = M._load;
      const distDir = path.join(__dirname, '..', 'dist');
      const req = createRequire(path.join(__dirname, 'here.js'));
      M._load = function (request: string, parent: { filename?: string } | undefined, isMain: boolean) {
        if (request === 'path' && parent?.filename?.startsWith(distDir)) return path.win32;
        return load.call(this, request, parent, isMain);
      };
      let win: { resolveViaImportReference: typeof resolveViaImportReference };
      try {
        for (const k of Object.keys(req.cache)) if (k.startsWith(distDir)) delete req.cache[k];
        win = req(dist);
      } finally {
        M._load = load;
        for (const k of Object.keys(req.cache)) if (k.startsWith(distDir)) delete req.cache[k];
      }
      const files: Files = { 'web/index.php': '<?php\n', 'web/inc/db.php': '<?php\n', 'web/config.php': '<?php\n', 'lib/x.php': '<?php\n' };
      const nodes = Object.keys(files).map((f) => ({ id: `file:${f}`, kind: 'file', name: f.split('/').pop()!, qualifiedName: f, filePath: f, language: 'php', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 }));
      const data = { projectRoot: 'C:\\work\\proj', files, nodes, windows: true, cwd: 'C:\\work', exists: Object.keys(files) };
      const ctx = {
        getProjectRoot: () => data.projectRoot, fileExists: (f: string) => f in files, readFile: (f: string) => files[f] ?? null,
        getNodesByName: (n: string) => nodes.filter((x) => x.name === n), getNodesInFile: (f: string) => nodes.filter((x) => x.filePath === f),
        getImportMappings: () => [], getPhpWebRoot: () => null, getAllFiles: () => Object.keys(files),
      } as unknown as ResolutionContext;
      const refs = ['./inc/db.php', 'inc/db.php', 'config', '../lib/x.php', '..\\lib\\x.php', 'C:\\work\\proj\\web\\config.php', './missing.php'].map((name) => ({
        fromNodeId: 'f', referenceName: name, referenceKind: 'imports', line: 1, column: 0, filePath: 'web/index.php', language: 'php',
      }));
      const want = refs.map((r) => {
        const res = win.resolveViaImportReference(r as UnresolvedRef, ctx);
        return res === null ? null : res.targetNodeId;
      });
      const got = (JSON.parse(kernel!.debugResolveViaImportOnData!(JSON.stringify(data), JSON.stringify(refs))) as { answer: null | { targetNodeId: string } }[]).map((g) => (g.answer === null ? null : g.answer.targetNodeId));
      expect(got).toEqual(want);
      expect(want.filter((x) => x !== null).length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('time bounds: linear in the kernel', () => {
    /** A barrel chain of `depth` files over a module of `names` exports, and `refs` references through it. */
    function chainData(names: number, depth: number, refs: number) {
      const files: Record<string, string> = {};
      const nodes: unknown[] = [];
      const reExports: Record<string, unknown[]> = {};
      const decl = Array.from({ length: names }, (_, i) => `export function n${i}() {}`).join('\n');
      files['src/mod.ts'] = decl;
      nodes.push({ id: 'file:src/mod.ts', kind: 'file', name: 'mod.ts', qualifiedName: 'src/mod.ts', filePath: 'src/mod.ts', language: 'typescript', startLine: 1, endLine: names, startColumn: 0, endColumn: 0 });
      for (let i = 0; i < names; i++) nodes.push({ id: `n${i}`, kind: 'function', name: `n${i}`, qualifiedName: `n${i}`, filePath: 'src/mod.ts', language: 'typescript', startLine: i + 1, endLine: i + 1, startColumn: 0, endColumn: 0, isExported: true });
      let prev = './mod';
      for (let d = 0; d < depth; d++) {
        const f = `src/b${d}.ts`;
        files[f] = `export * from '${prev}';\n`;
        reExports[f] = [{ kind: 'wildcard', source: prev }];
        nodes.push({ id: `file:${f}`, kind: 'file', name: `b${d}.ts`, qualifiedName: f, filePath: f, language: 'typescript', startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
        prev = `./b${d}`;
      }
      files['src/use.ts'] = `import { ${Array.from({ length: Math.min(names, 50) }, (_, i) => `n${i}`).join(', ')} } from '${prev}';\n`;
      const importMappings = { 'src/use.ts': Array.from({ length: names }, (_, i) => ({ localName: `n${i}`, exportedName: `n${i}`, source: prev })) };
      const r = Array.from({ length: refs }, (_, i) => ({ fromNodeId: 'u', referenceName: `n${i % names}`, referenceKind: 'calls', line: 1, column: 0, filePath: 'src/use.ts', language: 'typescript' }));
      return { data: JSON.stringify({ projectRoot: '/p', files, nodes, reExports, importMappings, allFiles: Object.keys(files).sort() }), refs: JSON.stringify(r) };
    }

    it('a barrel of 16,000 names through the longest chain, and 4,000 against 16,000 references: in proportion', () => {
      const small = chainData(4000, REEXPORT_MAX_DEPTH, 4000);
      const large = chainData(16000, REEXPORT_MAX_DEPTH, 16000);
      const t0 = kernel!.debugResolveViaImportTime!(small.data, small.refs);
      const t1 = kernel!.debugResolveViaImportTime!(large.data, large.refs);
      expect(t0[1]).toBe(4000);
      expect(t1[1]).toBe(16000);
      expect(t1[0]!).toBeLessThan(3000);
      // Four times the names and references: about four times the time (16 would be the square).
      expect(t1[0]! / Math.max(t0[0]!, 1)).toBeLessThan(9);
    }, 60000);
  });
});
