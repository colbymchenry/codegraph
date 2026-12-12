/**
 * The rest of import-resolver.ts the resolver calls, in the native
 * kernel (codegraph-kernel/src/resolve/import_rest.rs, import_rest_python.rs),
 * held to the TypeScript reference (docs/design/kernel-resolution.md, "The rest
 * of the import resolver"):
 *
 * - written cases of the reference's own tests (ts-qualified-type-names,
 *   php-import-alias-static-resolution, php-namespace-alias-instantiation,
 *   php-method-name-case, jvm-cross-language-imports, kotlin-expect-actual-callers,
 *   ambient-module-imports, out-of-repo-import-shadow, sync-import-binding-retry,
 *   sync-python-import-binding-retry, sync-default-export-change and Python's
 *   module resolution), one project per family, indexed in check mode (every
 *   call answered by both engines and compared; a difference throws), with the
 *   edges those tests assert, as written and with CRLF;
 * - Python's sync scopes: the projects edited (a module, an `__init__.py`, a
 *   script, a tool configuration) and synced in check mode;
 * - the same projects function against function on data (the harness), every
 *   function's generated calls, in both path flavours, as written and with CRLF;
 * - the route: the gates (no crossing, and in check mode never keeping back
 *   what the function answers), on and off, a deferral, the second context of
 *   `importBindingTail`, the JSON form's comparison of a whole answer;
 * - the memos: a file edited and synced on one resolver, the second answer the
 *   edited file's;
 * - each hand-written reader against the reference's own (an enumeration of
 *   its vocabulary, every gap, CRLF and damaged texts), SHA-1 against Node's;
 * - time: three sizes of a file of many references, held to a ratio.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { getKernel } from '../src/extraction/kernel/loader';
import {
  importBindingTail,
  importBindingTailReference,
  isBoundToOutOfRepoImport,
  isBoundToOutOfRepoImportReference,
  moduleDefaultExport,
  moduleDefaultExportReference,
  pythonPackageImporters,
  pythonPackageImportersReference,
  pythonReopenScope,
  pythonReopenScopeReference,
  pythonRootFingerprint,
  pythonRootFingerprintReference,
  pythonScriptModuleScope,
  pythonScriptModuleScopeReference,
  reachesAmbientModule,
  resolveJvmImport,
  resolvePhpImportedStaticCall,
  resolvePhpQualifiedClassRef,
  resolveTsQualifiedTypeRef,
  resolveImportPath,
  resolveJvmImportReference,
  resolvePhpImportedStaticCallReference,
  resolvePhpQualifiedClassRefReference,
  pythonModulePath,
  reachesAmbientModuleReference,
  resolveTsQualifiedTypeRefReference,
} from '../src/resolution/import-resolver';
import { bindKernelContext, createKernelSession, kernelSessionIdOf, kernelDeferralReasons, endKernelSession, kernelRouteCounts, kernelHelperCounts, resetKernelRouteCounts, KernelResolveDifference } from '../src/resolution/kernel-route';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';
import { CodeGraph } from '../src';
import { compareOnModel, generate, variantsOf } from '../scripts/resolve-import-rest-harness.mjs';
import { SHAPES } from '../scripts/resolve-import-rest-growth.mjs';
import { modelOf } from '../scripts/resolve-via-import-harness.mjs';
import { reach } from '../scripts/resolve-via-import-readers.mjs';

const require = createRequire(import.meta.url);
const kernel = getKernel();
const ready = !!kernel?.debugResolveRestOnData && (kernel.contractInfo?.().resolve ?? []).includes('importBindingTail');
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

const roots: string[] = [];
const graphs: CodeGraph[] = [];
afterEach(() => {
  for (const g of graphs.splice(0)) g.close();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function writeProject(files: Files, crlf = false): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-import-rest-'));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), crlf ? text.replace(/\r?\n/g, '\r\n') : text);
  }
  return root;
}

const FUNCTIONS = [
  'resolveJvmImport', 'resolvePhpImportedStaticCall', 'resolvePhpQualifiedClassRef', 'resolveTsQualifiedTypeRef',
  'reachesAmbientModule', 'isBoundToOutOfRepoImport', 'importBindingTail', 'moduleDefaultExport',
  'pythonRootFingerprint', 'pythonReopenScope', 'pythonScriptModuleScope', 'pythonPackageImporters',
];

/** Every count of this package's functions the indexes and syncs of this file made (check mode). */
const tallied: Record<string, { calls: number; answered: number; gated: number; deferred: number }> = {};
const crossed: Record<string, number> = {};
function tally(): void {
  const counts = kernelRouteCounts();
  for (const fn of FUNCTIONS) {
    const c = counts[fn];
    if (!c) continue;
    const t = (tallied[fn] ??= { calls: 0, answered: 0, gated: 0, deferred: 0 });
    t.calls += c.calls;
    t.answered += c.answered;
    t.gated += c.gated;
    t.deferred += c.deferred;
    expect(c.differences, fn).toBe(0);
    expect(c.gateViolations, fn).toBe(0);
    expect(c.failed, fn).toBe(0);
  }
  for (const [h, n] of Object.entries(kernelHelperCounts())) crossed[h] = (crossed[h] ?? 0) + n;
}

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Index `files` with the route in `mode` on this thread. */
async function indexed(files: Files, { mode = 'check', crlf = false }: { mode?: string; crlf?: boolean } = {}) {
  return withEnv({ CODEGRAPH_KERNEL_RESOLVE: mode, CODEGRAPH_NO_PARALLEL_RESOLVE: '1' }, async () => {
    resetKernelRouteCounts();
    const root = writeProject(files, crlf);
    const cg = await CodeGraph.init(root, { index: true });
    graphs.push(cg);
    if (mode === 'check') tally();
    return { cg, root };
  });
}

/** Sync `cg` after `edit` with the route in check mode. */
async function synced(cg: CodeGraph, root: string, edit: (root: string) => void, crlf = false): Promise<void> {
  await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check', CODEGRAPH_NO_PARALLEL_RESOLVE: '1' }, async () => {
    resetKernelRouteCounts();
    edit(root);
    if (crlf) {
      for (const f of walk(root)) {
        const t = fs.readFileSync(f, 'utf8');
        if (!t.includes('\r\n')) fs.writeFileSync(f, t.replace(/\n/g, '\r\n'));
      }
    }
    await cg.sync();
    tally();
  });
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.codegraph') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/** Where a node's edges of `kind` named `name` go: `kind:qualifiedName@file`. */
function targets(cg: CodeGraph, file: string, from: string, name: string, kind = 'references'): string[] {
  const node = cg.getNodesInFile(file).find((n) => n.name === from && n.kind !== 'file');
  expect(node, `${from} in ${file}`).toBeDefined();
  return cg.getOutgoingEdges(node!.id)
    .filter((e) => e.kind === kind)
    .map((e) => cg.getNode(e.target)!)
    .filter((t) => t.name === name)
    .map((t) => `${t.kind}:${t.qualifiedName}@${t.filePath}`)
    .filter((t, i, all) => all.indexOf(t) === i)
    .sort();
}

// ---------------------------------------------------------------------------
// The families: written cases of the reference's own tests.

/** ts-qualified-type-names: a type's last name read through its qualifier. */
export const TS_QUALIFIED: Files = {
  'package.json': JSON.stringify({ name: 'app', private: true, dependencies: { react: '^18.0.0', yjs: '^13.0.0' } }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { jsx: 'react-jsx', strict: true } }),
  'src/editor/nodes/ReactNode.ts': 'export default class ReactNode {\n  render(): string {\n    return "node";\n  }\n}\n',
  'src/editor/nodes/Doc.ts': 'export class Doc {\n  title = "";\n}\n',
  'src/components/ChatMessage.tsx': 'export function ChatMessage({ text }: { text: string }) {\n  return <li>{text}</li>;\n}\n',
  'src/explorer/views.ts': 'export enum ExplorerViews {\n  CLICKHOUSE = "clickhouse",\n  LIST = "list",\n}\n',
  'src/models/Group.ts': 'export default class Group {\n  name = "";\n}\n',
  'src/types/dashboard.ts': 'export enum EQueryType {\n  CLICKHOUSE = "clickhouse",\n  PROM = "promql",\n}\n',
  'src/chat/types.ts': 'export namespace TChat {\n  export type ChatMessage = {\n    id: string;\n  };\n  export namespace Inner {\n    export interface Deep { x: number }\n  }\n}\n',
  'src/chat/barrel.ts': "export * from './types';\nexport { TChat as Chat } from './types';\n",
  'src/api/schema.ts': 'export type UsersListReq = {\n  limit: number;\n};\nexport class Api {\n  static Version = 1;\n}\n',
  'src/shared/types.ts': 'export enum UnfurlResourceType {\n  Group = "group",\n  Document = "document",\n}\n',
  'src/typings/express.d.ts': 'declare global {\n  namespace Express {\n    interface User {\n      id: string;\n    }\n    class Req {\n      Session: number;\n    }\n    namespace Nested {\n      const deep: number;\n    }\n    const Flag: number;\n    interface Flag {\n      on: boolean;\n    }\n  }\n}\n\nexport {};\n',
  'src/__tests__/globals.d.ts': 'declare global {\n  namespace Cfg {\n    interface TestOnly {\n      t: number;\n    }\n  }\n}\nexport {};\n',
  'src/ns-local.ts': 'export namespace Cfg {\n  export interface Local {\n    a: number;\n  }\n}\n',
  'src/nsdecl/ns.ts': 'export namespace Deep {\n  export interface I {\n    a: number;\n  }\n}\nexport namespace Dotted.Inner {\n  export interface J {\n    b: number;\n  }\n}\n',
  'src/nsdecl/b3.ts': "export { Deep as Deep3 } from './ns';\nexport { Dotted } from './ns';\n",
  'src/nsdecl/b2.ts': "export * from './b3';\n",
  'src/nsdecl/b1.ts': "export * from './b2';\n",
  'src/nsdecl/use.ts': "import { Deep3, Dotted } from './b1';\nexport type DD = Deep3.I;\nexport type DJ = Dotted.Inner.J;\n",
  'src/typings/vscode.d.ts': 'declare module "vscode" {\n  export interface TextDocument {\n    uri: string;\n  }\n  export const window: { show(): void };\n}\n',
  'src/typings/passport.d.ts': 'declare module "koa-passport" {\n  namespace passport {\n    interface PassportStatic {\n      initialize(): void;\n    }\n  }\n\n  const passport: passport.PassportStatic;\n  export = passport;\n}\n',
  'src/typings/globals.d.ts': 'import Alias = Foo.Bar;\ndeclare global { namespace Cfg { interface Opts { a: number } } }\nexport {};\n',
  'src/selfref.ts': 'import * as App from "app/api/schema";\n\nexport type Query = App.UsersListReq;\n',
  'src/components/Panel.tsx': [
    'import * as React from "react";',
    'import * as Y from "yjs";',
    'import type { TChat } from "../chat/types";',
    'import { EQueryType } from "../types/dashboard";',
    'import * as T from "../api/schema";',
    'import * as B from "../chat/barrel";',
    'import { Chat } from "../chat/barrel";',
    'import { Api } from "../api/schema";',
    'import * as $S from "../api/schema";',
    '',
    'type Props = {',
    '  children: React.ReactNode;',
    '  doc: Y.Doc;',
    '  messages: TChat.ChatMessage[];',
    '  kind: EQueryType.CLICKHOUSE;',
    '  query: T.UsersListReq;',
    '  deep: TChat.Inner.Deep;',
    '  viaBarrel: B.TChat.ChatMessage;',
    '  renamed: Chat.ChatMessage;',
    '  version: Api.Version;',
    '  spaced: TChat .  ChatMessage;',
    '  missing: T.Nothing;',
    '};',
    'export const made = new T.Api();',
    'type Tabbed = TChat\t.\tChatMessage;',
    'type Dollar = $S.UsersListReq;',
    '',
    'export function Panel({ children }: Props) {',
    '  return <section>{children}</section>;',
    '}',
    '',
  ].join('\n'),
  'src/components/Legacy.tsx': 'import React from "react";\n\ntype LegacyProps = {\n  title: React.ReactNode;\n};\n\nexport function Legacy({ title }: LegacyProps) {\n  return <h1>{title}</h1>;\n}\n',
  'src/components/Badge.tsx': 'type BadgeProps = {\n  label: React.ReactNode;\n  opts: Cfg.Opts;\n};\n\nexport function Badge({ label }: BadgeProps) {\n  return <span>{label}</span>;\n}\n',
  'src/unfurl.ts': 'import Group from "./models/Group";\nimport { UnfurlResourceType } from "./shared/types";\n\nexport type GroupUnfurl = {\n  type: UnfurlResourceType.Group;\n  group: Group;\n};\n',
  'src/kinds.ts': 'enum Kind {\n  Line = "line",\n  Bar = "bar",\n}\n\nnamespace Shapes {\n  export interface Circle {\n    radius: number;\n  }\n  export type Inner = Shapes.Circle;\n}\n\nexport type LineKind = Kind.Line;\nexport type Round = Shapes.Circle;\nexport type Nope = Shapes.Square;\n',
  'src/components/View.vue': '<script setup lang="ts">\nimport * as T from "../api/schema";\ntype Q = T.UsersListReq;\nconst q: Q = { limit: 1 };\n</script>\n',
  'src/nested.ts': 'namespace Outer {\n  export namespace Kinds {\n    export enum E { A = 1 }\n  }\n  export namespace Inner {\n    export namespace Kinds {\n      export enum E { A = 2 }\n    }\n    export type T = Kinds.E;\n  }\n}\nexport {};\n',
  'src/oneline.ts': 'export const z = 1; namespace One { export enum K { A } export type T = K.A; }\n',
  'src/aliased.ts': 'namespace Geo {\n  export interface Point { x: number }\n}\nimport GAlias = Geo;\nexport type ViaAlias = GAlias.Point;\n',
  'src/auth.ts': 'export function currentUser(user: Express.User): string {\n  return user.id;\n}\nexport function more(a: Express.Session, b: Express.Nested, c: Express.Flag, d: Cfg.TestOnly, e: Cfg.Local): void {}\n',
  'src/extension.ts': 'import * as vscode from "vscode";\n\nexport function uriOf(doc: vscode.TextDocument): string {\n  return doc.uri;\n}\nexport function show(): void { vscode.window.show(); }\n',
  'src/extension.test.ts': 'export function testOpts(o: Cfg.Opts): number { return o.a; }\n',
};

/** php-import-alias-static-resolution, php-namespace-alias-instantiation, php-method-name-case. */
export const PHP: Files = {
  'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }),
  'app/Services/SettleService.php': '<?php\nnamespace App\\Services;\nclass SettleService {\n    public static function getSettlesToExcel() { return 1; }\n    public static function MixedCase() { return 2; }\n}\n',
  'app/Repositories/SettleRepository.php': '<?php\nnamespace App\\Repositories;\nclass SettleRepository {\n    public static function getSettlesToExcel() { return 3; }\n}\n',
  'app/Fields/FirstName.php': '<?php\nnamespace App\\Fields;\nclass FirstName {\n    public static function make() { return new static(); }\n}\n',
  'app/Fields/Base.php': '<?php\nnamespace App\\Fields;\nabstract class Base {\n    public function label() { return "x"; }\n}\n',
  'app/Fields/Sub/Deep.php': '<?php\nnamespace App\\Fields\\Sub;\nclass Deep extends \\App\\Fields\\Base {}\n',
  'app/Models/User.php': '<?php\nnamespace App\\Models;\nclass User {\n    public static function find($id) { return null; }\n}\n',
  'global/Legacy.php': '<?php\nclass Legacy {\n    public static function boot() { return 4; }\n}\n',
  'app/Http/Controllers/SettleController.php': [
    '<?php',
    'namespace App\\Http\\Controllers;',
    '',
    'use App\\Services\\SettleService as Settle;',
    'use App\\Fields as Field;',
    'use App\\Models\\{User, Missing};',
    'use \\Legacy;',
    '',
    'class SettleController {',
    '    public function excel() {',
    '        $Settle = new \\App\\Repositories\\SettleRepository();',
    '        $Settle->getSettlesToExcel();',
    '        $x = Settle::mixedcase();',
    '        $y = Settle::nothingHere();',
    '        $u = User::find(1);',
    '        $l = Legacy::boot();',
    '        $n = new Field\\FirstName();',
    '        $m = Field\\FirstName::make();',
    '        $d = new field\\Sub\\Deep();',
    '        $abs = new \\App\\Fields\\FirstName();',
    '        $q = Field\\Sub\\Deep::label();',
    '        $o = new Field\\Nowhere();',
    '        $p = (new Field\\FirstName())->make();',
    '        return Settle::getSettlesToExcel();',
    '    }',
    '}',
    '',
    'class Child extends Field\\Base implements Field\\Missing {}',
    '',
  ].join('\n'),
  'app/Http/Controllers/Rel.php': '<?php\nnamespace App\\Http;\nclass Helper { public static function go() { return 1; } }\nnamespace App\\Http\\Controllers;\nclass Rel { public function run() { return new Sub\\Thing() ; } }\n',
};

/** jvm-cross-language-imports, kotlin-expect-actual-callers: FQN imports, a Kotlin facade, KMP's expect and actuals. */
export const JVM: Files = {
  'lib/src/main/java/com/acme/util/Strings.java': 'package com.acme.util;\npublic class Strings {\n  public static String trim(String s) { return s; }\n  public static class Inner { }\n}\n',
  'lib/src/main/kotlin/com/acme/util/Utils.kt': 'package com.acme.util\nfun shout(s: String): String = s\nclass Box\n',
  'app/src/main/java/com/acme/app/App.java': 'package com.acme.app;\nimport com.acme.util.Strings;\nimport com.acme.util.Strings.Inner;\nimport com.acme.util.UtilsKt;\nimport com.acme.util.NopeKt;\nimport com.acme.util.*;\nimport com.acme.nowhere.Thing;\nimport static com.acme.util.Strings.trim;\npublic class App {\n  public String run() { return Strings.trim("x") + UtilsKt.shout("y"); }\n}\n',
  'app/src/main/kotlin/com/acme/app/Main.kt': 'package com.acme.app\nimport com.acme.util.Strings\nimport com.acme.util.Box\nimport com.acme.util.shout\nimport com.acme.util.Box as B\nfun main() { Strings.trim(shout("a")); Box(); B() }\n',
  'kmp/src/commonMain/kotlin/com/acme/kmp/Clock.kt': 'package com.acme.kmp\nexpect class Clock { fun now(): Long }\n',
  'kmp/src/androidMain/kotlin/com/acme/kmp/Clock.kt': 'package com.acme.kmp\nactual class Clock { actual fun now(): Long = 1 }\n',
  'kmp/src/iosMain/kotlin/com/acme/kmp/Clock.kt': 'package com.acme.kmp\nactual class Clock { actual fun now(): Long = 2 }\n',
  'kmp/src/commonMain/kotlin/com/acme/kmp/Use.kt': 'package com.acme.kmp\nimport com.acme.kmp.Clock\nfun use() = Clock().now()\n',
  'kmp/src/androidMain/kotlin/com/acme/kmp/UseAndroid.kt': 'package com.acme.kmp\nimport com.acme.kmp.Clock\nfun useAndroid() = Clock().now()\n',
  'kmp/src/iosArm64Main/kotlin/com/acme/kmp/UseIos.kt': 'package com.acme.kmp\nimport com.acme.kmp.Clock\nfun useIos() = Clock().now()\n',
  'sample/src/main/java/com/acme/sample/Sample.java': 'package com.acme.sample;\nimport com.acme.kmp.Clock;\npublic class Sample { long t() { return new Clock().now(); } }\n',
  'android-sample/src/main/java/com/acme/sample/Droid.java': 'package com.acme.sample;\nimport com.acme.kmp.Clock;\npublic class Droid { long t() { return new Clock().now(); } }\n',
};

/** Many of one shape, for a branch real code takes seldom: `n` files from `make(i)`. */
const many = (n: number, make: (i: number) => Files): Files => Object.assign({}, ...Array.from({ length: n }, (_, i) => make(i)));

/**
 * ambient-module-imports, out-of-repo-import-shadow, sync-import-binding-retry,
 * sync-default-export-change: a repository's own `declare module`, packages,
 * bindings a failed reference waits on, default exports.
 */
export const TS_IMPORTS: Files = {
  // A bare specifier the app's `baseUrl` maps to its own file, used as a receiver, 60 of them (tail.ownConfig).
  ...many(60, (i) => ({ [`src/gen/c${i}.ts`]: `export class C${i} { static go(): void {} }\n` })),
  'src/gen-user.ts': Array.from({ length: 60 }, (_, i) => `import { C${i} } from 'gen/c${i}';`).join('\n') + '\nexport function g(): void {\n' + Array.from({ length: 60 }, (_, i) => `  C${i}.go();`).join('\n') + '\n}\n',
  'package.json': JSON.stringify({ name: 'web', private: true, dependencies: { lodash: '^4.0.0', react: '^18.0.0', 'lru-cache': '^10.0.0' } }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: 'src', strict: true, paths: { '@lib/thing': ['lru.ts'], '/s/*': ['*'] } } }),
  'src/shim.ts': "export { showError } from 'vscode';\n",
  'src/rooted.ts': "import { showError as se } from '/s/shim';\nexport function ro(): void { se('r'); }\n",
  'index.ts': 'export class RootThing { go(): void {} }\n',
  'src/useroot.ts': "import { RootThing } from '../index';\nexport function ur(): void { const t = new RootThing(); t.go(); }\n",
  'apps/web/src/util.ts': 'export class Base2 {}\n',
  'apps/web/src/b.ts': "import { Base2 } from '@app/util';\nexport class X2 extends Base2 {}\n",
  'apps/web/src/c.ts': "import { Gone } from '@app/gone';\nexport class X3 extends Gone {}\n",
  'src/aliased-user.ts': "import { LRUCache2 } from '@lib/thing';\nexport function al(): void { LRUCache2(); }\n",
  'src/typings/vscode.d.ts': 'declare module "vscode" {\n  export interface TextDocument { uri: string }\n  export class EventEmitter<T> { fire(v: T): void }\n  export function showError(m: string): void;\n}\n',
  'src/typings/png.d.ts': 'declare module "png-chunks-encode" {\n  export default function encode(chunks: unknown[]): Uint8Array;\n}\n',
  'src/test/fixtures/vscode.d.ts': 'declare module "vscode" {\n  export interface TextDocument { fixture: boolean }\n  export function fixtureOnly(): void;\n}\n',
  'src/oneline-decl.ts': 'export const one = 1; declare module "vscode" { export function inline(): void; export function inline2(): void; }\n',
  'src/types2.ts': 'import * as v from "vscode-legacy";\nexport import Legacy = v.Thing;\n',
  'src/legacy-user.ts': "import { Legacy } from './types2';\nexport let l: Legacy | undefined;\nexport function lu(): void { showError('x'); }\n",
  'src/defaults/up.ts': "import Up from '..';\nexport function u(): void { Up(); }\n",
  'apps/web/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['./src/*'], '*': ['./src/*'] } } }),
  'apps/web/src/a.ts': "import { debounce } from 'lodash';\nimport { helper } from 'missing-pkg';\nexport function wa(): void { debounce(); helper(); }\n",
  'src/proposed.ts': 'declare module "vscode" {\n  export interface TextDocument { lineCount: number }\n  export function proposedOnly(): void;\n}\nexport {};\n',
  'src/protocol/protocol.d.ts': 'declare namespace Proto { interface Response { ok: boolean } }\nexport = Proto;\n',
  'src/types.ts': 'import * as vscode from "vscode";\nexport import TextDocument = vscode.TextDocument;\nexport type Doc = vscode.TextDocument;\n',
  'src/editor.ts': [
    'import * as vscode from "vscode";',
    'import { TextDocument } from "./types";',
    'import { EventEmitter } from "vscode";',
    'import encode from "png-chunks-encode";',
    'import type * as Proto from "./protocol/protocol";',
    'import * as fs from "fs";',
    'export class Editor {',
    '  doc?: vscode.TextDocument;',
    '  other?: TextDocument;',
    '  em = new EventEmitter<number>();',
    '  r?: Proto.Response;',
    '  write(): void { encode([]); showError("x"); vscode.showError("y"); fs.readFileSync("z"); }',
    '}',
    'export function bare(): void { proposedOnly(); }',
    '',
  ].join('\n'),
  'src/lonely.ts': 'export function lone(): void { showError("bare"); }\nexport class LonelyDoc implements TextDocument { uri = ""; }\n',
  'src/base.ts': 'export class Base { run(): number { return 1; } }\nexport default class Main { go(): number { return 2; } }\n',
  'src/shadow.ts': 'import { Component } from "react";\nimport { Base } from "./base";\nimport { Thing } from "missing-package";\nexport class Comp extends Component {}\nexport class Mine extends Base {}\nexport class Other extends Thing {}\nexport class Component2 {}\n',
  'src/component.ts': 'export class Component { render(): void {} }\n',
  'src/barrel/index.ts': "export { Base } from '../base';\n",
  'src/context/context.ts': 'export function useOther(): number { return 1; }\n',
  'src/context/index.ts': "export * from './context';\n",
  'src/lru.ts': 'export class LRUCache<K, V> { get(k: K): V | undefined { return undefined; } }\n',
  'src/parked.ts': [
    "import Missing from './gone/missing';",
    "import { useInvocation } from './context';",
    "import { useOther } from './context';",
    "import * as NS from './base';",
    "import { Base } from './barrel';",
    "import { LRUCache } from './lru';",
    "import { debounce } from 'lodash';",
    "import Widget from 'components/Widget';",
    "import helpers from '../outside/helpers';",
    'export function parked(): void {',
    '  Missing();',
    '  useInvocation();',
    '  useOther.call(null);',
    '  NS.make();',
    '  Base.nothing();',
    '  const cache = new LRUCache<string, number>();',
    '  cache.peek("k");',
    '  const list: LRUCache<string, number>[] = [];',
    '  list.push(cache);',
    '  debounce();',
    '  Widget();',
    '  helpers.run();',
    '  NS.a.b();',
    '}',
    '',
  ].join('\n'),
  'src/components/Widget.tsx': 'export default function Widget() { return null; }\n',
  'src/defaults/x.ts': 'export class A { run(): number { return 1; } }\nexport class B { run(): number { return 2; } }\nexport default A;\n',
  'src/defaults/fwd.ts': "export { default } from './x';\n",
  'src/defaults/y.ts': "import Y from './x';\nimport F from './fwd';\nexport function make(): unknown { return new Y() && new F(); }\n",
  'src/defaults/obj.mjs': 'export default { a: 1 };\n',
};

/** Python: packages and re-exports, scripts beside their module, a src layout, tool configs (python-module-resolution, sync-python-import-binding-retry, out-of-repo). */
export const PYTHON: Files = {
  // Script folders (no package) whose module a script in a folder below imports, 40 of them (script.folder).
  ...many(40, (i) => ({ [`tools2/s${i}/helper${i}.py`]: 'def h():\n    return 0\n', [`tools2/s${i}/sub/run.py`]: `import helper${i}\n\ndef r():\n    helper${i}.h()\n` })),
  // And packages whose module a script beside it imports, 20 of them (script.package).
  ...many(20, (i) => ({ [`tools3/p${i}/__init__.py`]: '', [`tools3/p${i}/helper${i}.py`]: 'def h():\n    return 0\n', [`tools3/p${i}/run.py`]: `import helper${i}\n\ndef r():\n    helper${i}.h()\n` })),
  'pyproject.toml': '[tool.pytest.ini_options]\npythonpath = ["src", "a_lib"]\n',
  'a_lib/x.py': 'def x():\n    return 0\n',
  'srcfoo/m.py': 'def m():\n    return 0\n',
  'src/oo/__init__.py': '',
  'src/oo/n.py': 'def n():\n    return 0\n',
  'pkg/email/util.py': 'def mail():\n    return 0\n',
  'web/thing.py': 'def thing():\n    return 0\n',
  'web/sub/t.js': "import thing from 'thing';\nexport const t = thing;\n",
  'src/app/sub/deeper/__init__.py': '',
  'src/app/sub/deeper/q.py': 'import forms\n\ndef q():\n    forms.form()\n',
  'src/app/user.py': 'from app import *\nfrom app.sub import form\nimport app.sub\nimport app.sub.forms as forms\nfrom app.models import User\nfrom app import helpers, nothing_here\n\ndef use():\n    form()\n    forms.form()\n    User()\n    helpers.help_me()\n',
  'src/app/__init__.py': 'from .models import User\nfrom .helpers import help_me as help_me\nimport app\n__all__ = ["User", "help_me"]\n',
  'src/app/models.py': 'class User:\n    pass\n\nclass Admin(User):\n    pass\n',
  'src/app/helpers.py': 'def help_me():\n    return 1\n',
  'src/app/sub/__init__.py': 'from app import helpers\nfrom .forms import form\n',
  'src/app/sub/views.py': 'from ..models import User as UserModel\nfrom .. import helpers as h\nfrom . import forms\nimport app.helpers as tl\nfrom enum import Enum\nfrom settings import Config as Cfg\nfrom kit import Kit\nimport os\n\nclass Color(Enum):\n    RED = 1\n\nclass Local(UserModel):\n    pass\n\ndef view():\n    UserModel()\n    h.help_me()\n    tl.help_me()\n    Cfg()\n    Kit()\n    os.getcwd()\n',
  'src/app/sub/forms.py': 'def form():\n    return 2\n',
  'tools/an/__init__.py': '',
  'tools/an/pysim.py': 'def simulate():\n    return 3\n',
  'tools/an/pysim_test.py': 'from pysim import simulate\n\ndef test_it():\n    simulate()\n',
  'scripts/run.py': 'from util import tool\n\ndef main():\n    tool()\n',
  'scripts/util.py': 'def tool():\n    return 4\n',
  'scripts/sub/run2.py': 'from util import tool\n\ndef main2():\n    tool()\n',
  'lib/enums.py': 'class Enum:\n    pass\n',
};

/** Rust: a bare name brought in from std (isRustNameFromStd, a host helper) and a crate's own. */
export const RUST: Files = {
  'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
  'src/lib.rs': 'use std::fmt::Display;\nuse crate::shapes::Shape;\nmod shapes;\npub struct S;\nimpl Display for S { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { Ok(()) } }\nimpl Shape for S {}\n',
  'src/shapes.rs': 'pub trait Shape {}\npub trait Display {}\n',
};

run('the rest of the import resolver: written cases, indexed in check mode', () => {
  it('a TypeScript type read through its qualifier (ts-qualified-type-names)', async () => {
    for (const crlf of [false, true]) {
      const { cg } = await indexed(TS_QUALIFIED, { crlf });
      const t = (file: string, from: string, name: string) => targets(cg, file, from, name);
      expect(t('src/components/Panel.tsx', 'Props', 'ReactNode')).toEqual([]);
      expect(t('src/components/Panel.tsx', 'Props', 'ChatMessage')).toEqual(['type_alias:ChatMessage@src/chat/types.ts']);
      expect(t('src/components/Panel.tsx', 'Props', 'CLICKHOUSE')).toEqual(['enum_member:EQueryType::CLICKHOUSE@src/types/dashboard.ts']);
      expect(t('src/components/Panel.tsx', 'Props', 'UsersListReq')).toEqual(['type_alias:UsersListReq@src/api/schema.ts']);
      expect(t('src/components/Panel.tsx', 'Props', 'Deep')).toEqual(['interface:Deep@src/chat/types.ts']);
      expect(t('src/components/Legacy.tsx', 'LegacyProps', 'ReactNode')).toEqual([]);
      expect(t('src/components/Badge.tsx', 'BadgeProps', 'ReactNode')).toEqual([]);
      expect(t('src/kinds.ts', 'LineKind', 'Line')).toEqual(['enum_member:Kind::Line@src/kinds.ts']);
      expect(t('src/kinds.ts', 'Round', 'Circle')).toEqual(['interface:Circle@src/kinds.ts']);
      expect(t('src/auth.ts', 'currentUser', 'User')).toEqual(['interface:User@src/typings/express.d.ts']);
      expect(t('src/extension.ts', 'uriOf', 'TextDocument')).toEqual(['interface:TextDocument@src/typings/vscode.d.ts']);
      expect(tallied.resolveTsQualifiedTypeRef!.answered).toBeGreaterThan(0);
    }
  }, 60_000);

  it('PHP: a static call through a `use` alias, a class written with its namespace (php-import-alias-static-resolution, php-namespace-alias-instantiation, php-method-name-case)', async () => {
    for (const crlf of [false, true]) {
      const { cg } = await indexed(PHP, { crlf });
      const excel = cg.getNodesByKind('method').find((n) => n.name === 'excel')!;
      const callees = cg.getCallees(excel.id).map(({ node }) => node.qualifiedName).sort();
      expect(callees).toContain('App\\Services::SettleService::getSettlesToExcel');
      expect(callees).toContain('App\\Services::SettleService::MixedCase');
      expect(callees).not.toContain('App\\Repositories::SettleRepository::getSettlesToExcel'.replace('getSettlesToExcel', 'nothingHere'));
      expect(callees).toContain('App\\Fields::FirstName::make');
      expect(tallied.resolvePhpImportedStaticCall!.answered).toBeGreaterThan(0);
      expect(tallied.resolvePhpQualifiedClassRef!.answered).toBeGreaterThan(0);
    }
  }, 60_000);

  it('Java and Kotlin: FQN imports, a facade, Kotlin Multiplatform (jvm-cross-language-imports, kotlin-expect-actual-callers)', async () => {
    for (const crlf of [false, true]) {
      const { cg } = await indexed(JVM, { crlf });
      const importsOf = (file: string) => [...new Set(cg.getNodesInFile(file).flatMap((n) => cg.getOutgoingEdges(n.id))
        .filter((e) => e.kind === 'imports').map((e) => cg.getNode(e.target)!).filter((t) => t.filePath !== file).map((t) => `${t.kind}:${t.filePath}`))].sort();
      expect(importsOf('app/src/main/java/com/acme/app/App.java')).toContain('class:lib/src/main/java/com/acme/util/Strings.java');
      expect(importsOf('app/src/main/java/com/acme/app/App.java')).toContain('file:lib/src/main/kotlin/com/acme/util/Utils.kt');
      expect(importsOf('kmp/src/commonMain/kotlin/com/acme/kmp/Use.kt')).toEqual(['class:kmp/src/commonMain/kotlin/com/acme/kmp/Clock.kt']);
      expect(importsOf('kmp/src/androidMain/kotlin/com/acme/kmp/UseAndroid.kt')).toEqual(['class:kmp/src/androidMain/kotlin/com/acme/kmp/Clock.kt']);
      expect(importsOf('sample/src/main/java/com/acme/sample/Sample.java')).toEqual(['class:kmp/src/androidMain/kotlin/com/acme/kmp/Clock.kt']);
      expect(tallied.resolveJvmImport!.answered).toBeGreaterThan(0);
    }
  }, 60_000);

  it('TS/JS: the repository\'s own `declare module`, packages, parked bindings, defaults (ambient-module-imports, out-of-repo-import-shadow, sync-import-binding-retry)', async () => {
    for (const crlf of [false, true]) {
      const { cg } = await indexed(TS_IMPORTS, { crlf });
      expect(targets(cg, 'src/shadow.ts', 'Comp', 'Component', 'extends')).toEqual([]);
      expect(targets(cg, 'src/shadow.ts', 'Mine', 'Base', 'extends')).toEqual(['class:Base@src/base.ts']);
      expect(targets(cg, 'src/lonely.ts', 'lone', 'showError', 'calls')).toEqual([]);
      for (const fn of ['importBindingTail', 'isBoundToOutOfRepoImport', 'reachesAmbientModule']) expect(tallied[fn]?.calls ?? 0, fn).toBeGreaterThan(0);
    }
  }, 60_000);

  it('Python: packages, scripts, a src layout, outside packages; Rust: names from std', async () => {
    for (const crlf of [false, true]) {
      const { cg } = await indexed(PYTHON, { crlf });
      expect(targets(cg, 'src/app/sub/views.py', 'Color', 'Enum', 'extends')).toEqual([]);
      await indexed(RUST, { crlf });
      void cg;
    }
    expect(tallied.isBoundToOutOfRepoImport!.answered).toBeGreaterThan(0);
  }, 60_000);
});

run("the rest of the import resolver: Python's sync scopes, synced in check mode", () => {
  it('a module added, renamed and deleted, an `__init__.py` edited, a script edited, a tool configuration added', async () => {
    for (const crlf of [false, true]) {
      const { cg, root } = await indexed(PYTHON, { crlf });
      const w = (rel: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
      };
      await synced(cg, root, () => w('src/app/extra.py', 'def extra():\n    return 5\n'), crlf);
      await synced(cg, root, () => w('src/app/__init__.py', 'from .models import User\nfrom .extra import extra\n'), crlf);
      await synced(cg, root, () => fs.renameSync(path.join(root, 'src/app/extra.py'), path.join(root, 'src/app/more.py')), crlf);
      await synced(cg, root, () => w('tools/an/pysim.py', 'def other():\n    return 6\n'), crlf);
      await synced(cg, root, () => w('tools/an/pysim.py', 'def simulate():\n    return 7\n'), crlf);
      await synced(cg, root, () => fs.rmSync(path.join(root, 'src/app/more.py')), crlf);
      await synced(cg, root, () => w('src/app/sub/__init__.py', 'from .forms import form\n'), crlf);
      await synced(cg, root, () => w('pytest.ini', '[pytest]\npythonpath = tools\n'), crlf);
      await synced(cg, root, () => w('newpkg/__init__.py', ''), crlf);
      await synced(cg, root, () => w('scripts/util.py', 'def tool():\n    return 8\n\ndef more():\n    return 9\n'), crlf);
      // A module beside the `src` root whose name starts with it: `srcfoo/n.py` is no module of `src`.
      await synced(cg, root, () => w('srcfoo/n.py', 'def n():\n    return 1\n'), crlf);
      // Every script folder's module edited in one sync.
      await synced(cg, root, () => {
        for (let i = 0; i < 40; i++) w(`tools2/s${i}/helper${i}.py`, 'def h():\n    return 1\n');
        for (let i = 0; i < 20; i++) w(`tools3/p${i}/helper${i}.py`, 'def h():\n    return 1\n');
      }, crlf);
    }
    for (const fn of ['pythonRootFingerprint', 'pythonReopenScope', 'pythonScriptModuleScope', 'pythonPackageImporters']) {
      expect(tallied[fn]?.answered ?? 0, fn).toBeGreaterThan(0);
    }
  }, 300_000);

  it('a default export changed and synced: moduleDefaultExport (sync-default-export-change)', async () => {
    const { cg, root } = await indexed(TS_IMPORTS);
    await synced(cg, root, () => fs.writeFileSync(path.join(root, 'src/defaults/x.ts'), 'export class A { run(): number { return 1; } }\nexport class B { run(): number { return 2; } }\nexport default B;\n'));
    // The barrel forwarding the default, edited: its default is read through the re-export.
    await synced(cg, root, () => fs.writeFileSync(path.join(root, 'src/defaults/fwd.ts'), "// forwards\nexport { default } from './x';\n"));
    expect(tallied.moduleDefaultExport?.answered ?? 0).toBeGreaterThan(0);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// The harness: function against function on data, both flavours, LF and CRLF.

/** A family's model (its index read through the resolver's own context, dist/), and the calls the harness makes of it. */
async function modelFor(files: Files) {
  const root = writeProject(files);
  const { CodeGraph: DistGraph } = require('../dist/index.js');
  const cg = await withEnv({ CODEGRAPH_KERNEL_RESOLVE: '0', CODEGRAPH_NO_PARALLEL_RESOLVE: '1' }, () => DistGraph.init(root, { index: true }));
  try {
    return modelOf(cg, root);
  } finally {
    cg.close();
  }
}

run('the rest of the import resolver: the harness on the families (both path flavours, LF and CRLF)', () => {
  for (const [name, files] of Object.entries({ TS_QUALIFIED, PHP, JVM, TS_IMPORTS, PYTHON, RUST })) {
    it(`${name}: every generated call, the answer, effects and every member and helper asked`, async () => {
      const model = await modelFor(files);
      const calls = generate(model, [], 1);
      expect(calls.length).toBeGreaterThan(10);
      for (const crlf of [false, true]) {
        const m = crlf ? { ...model, files: Object.fromEntries(Object.entries(model.files as Record<string, string>).map(([k, v]) => [k, v.replace(/\r?\n/g, '\r\n')])) } : model;
        for (const flavour of ['native', process.platform === 'win32' ? 'posix' : 'win32']) {
          for (const [label, v] of variantsOf(m)) {
            const r = compareOnModel(JSON.parse(JSON.stringify(v)), calls, { flavour });
            expect(r.diffs, `${name} ${flavour}${crlf ? ' CRLF' : ''}${label}`).toEqual([]);
          }
        }
      }
    }, 60_000);
  }
});

// ---------------------------------------------------------------------------
// The route.

/** A plain context over a few nodes (no resolver: answered by callbacks alone). */
function plainContext(over: Partial<ResolutionContext> = {}): ResolutionContext {
  const ctx = {
    getNodesInFile: () => [],
    getNodesByName: () => [],
    getNodesByQualifiedName: () => [],
    getNodesByKind: () => [],
    fileExists: () => false,
    readFile: () => null,
    getProjectRoot: () => '/p',
    getAllFiles: () => [],
    getNodesByLowerName: () => [],
    getImportMappings: () => [],
    ...over,
  } as unknown as ResolutionContext;
  return ctx;
}

const ref = (o: Partial<UnresolvedRef>): UnresolvedRef => ({ fromNodeId: 'f', referenceName: 'x', referenceKind: 'calls', line: 1, column: 0, filePath: 'a.ts', language: 'typescript', ...o });

run('the rest of the import resolver: the route', () => {
  it('a gate keeps back what the function refuses at once, without a crossing, and check mode proves it', async () => {
    await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check' }, async () => {
      resetKernelRouteCounts();
      const ctx = plainContext();
      expect(resolveJvmImport(ref({ referenceKind: 'calls', language: 'java', referenceName: 'a.B' }), ctx)).toBeNull();
      expect(resolveJvmImport(ref({ referenceKind: 'imports', language: 'java', referenceName: 'a.*' }), ctx)).toBeNull();
      expect(resolvePhpImportedStaticCall(ref({ language: 'php', referenceName: 'A::b' }), ctx)).toBeUndefined();
      expect(resolvePhpQualifiedClassRef(ref({ language: 'php', referenceName: '(new A\\B())->c' }), ctx)).toBeUndefined();
      expect(resolveTsQualifiedTypeRef(ref({ referenceKind: 'references', filePath: 'a.vue' }), ctx)).toBeUndefined();
      expect(isBoundToOutOfRepoImport(ref({ referenceName: 'a.b' }), ctx)).toBe(false);
      expect(importBindingTail(ref({ referenceName: 'a b' }), ctx)).toBeUndefined();
      const c = kernelRouteCounts();
      for (const fn of ['resolveJvmImport', 'resolvePhpImportedStaticCall', 'resolvePhpQualifiedClassRef', 'resolveTsQualifiedTypeRef', 'isBoundToOutOfRepoImport', 'importBindingTail']) {
        expect(c[fn]!.gated, fn).toBeGreaterThan(0);
        expect(c[fn]!.answered, fn).toBe(0);
      }
    });
  });

  it('a qualified TypeScript type on a plain context, in check mode: nodes no index makes in a global namespace, a column at another member, a default import by its own name', async () => {
    const node = (id: string, kind: string, name: string, qualifiedName: string, filePath: string, startLine: number) =>
      ({ id, kind, name, qualifiedName, filePath, language: 'typescript', startLine, endLine: startLine, startColumn: 4, endColumn: 30 });
    const files: Record<string, string> = {
      'src/g.d.ts': 'declare global {\n  namespace Express {\n    interface User { id: string }\n    class Req { Session: number; static make(): Req; }\n  }\n}\nexport {};\n',
      'src/u.ts': 'import D from "./d";\nexport function f(a: Express.Session, b: Express.make, c: Express.User | Express.Req, d: D.Item): void {}\n',
      'src/d.ts': 'namespace Dn {\n  export interface Item { a: number }\n}\nexport default Dn;\n',
      // 60 import aliases of a namespace, each read through its alias (tsQualified.importAlias).
      'src/al.ts': 'namespace Geo {\n  export interface Point { x: number }\n}\n' + Array.from({ length: 60 }, (_, i) => `import A${i} = Geo;\ntype T${i} = A${i}.Point;\n`).join(''),
    };
    const nodes = [
      node('i:User', 'interface', 'User', 'User', 'src/g.d.ts', 3),
      node('c:Req', 'class', 'Req', 'Req', 'src/g.d.ts', 4),
      // No index makes these: a property named as if global, a function named as a class member.
      node('p:Session', 'property', 'Session', 'Session', 'src/g.d.ts', 4),
      node('f:make', 'function', 'make', 'Req::make', 'src/g.d.ts', 4),
      node('i:Item', 'interface', 'Item', 'Item', 'src/d.ts', 2),
      node('file:d', 'file', 'd.ts', 'src/d.ts', 'src/d.ts', 1),
    ];
    const ctx = plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files || f.replace(/^\/p\//, '') in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesByName: ((n: string) => nodes.filter((x) => x.name === n)) as never,
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getNodesByQualifiedName: ((q: string) => nodes.filter((x) => x.qualifiedName === q)) as never,
      // A default import mapped by its own name, as no extractor maps one.
      getImportMappings: ((f: string) => (f === 'src/u.ts' ? [{ localName: 'D', exportedName: 'D', source: './d', isDefault: true, isNamespace: false }] : [])) as never,
    });
    // A context that keeps the import memos: bound to a session of its own.
    const session = createKernelSession({});
    bindKernelContext(ctx, session);
    const line = files['src/u.ts']!.split('\n')[1]!;
    const at = (name: string, nth = 0) => { let i = -1; for (let k = 0; k <= nth; k++) i = line.indexOf(name, i + 1); return i; };
    await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check' }, async () => {
      resetKernelRouteCounts();
      const r = (name: string, column: number) => resolveTsQualifiedTypeRef(ref({ referenceName: name, referenceKind: 'references', filePath: 'src/u.ts', line: 2, column }), ctx);
      const answers = [
        r('Session', at('Session')), r('make', at('make')), r('User', at('User')), r('Req', at('Req')), r('Item', at('Item')),
        // The column of another member of the same chain kind: `Req` asked at `User`'s column.
        r('Req', at('User')), r('User', at('Req')),
      ].map((a) => (a && typeof a === 'object' ? a.targetNodeId : a));
      for (let i = 0; i < 60; i++) {
        resolveTsQualifiedTypeRef(ref({ referenceName: 'Point', referenceKind: 'references', filePath: 'src/al.ts', line: 5 + 2 * i, column: `type T${i} = A${i}.`.length }), ctx);
      }
      expect(answers.slice(2, 4)).toEqual(['i:User', 'c:Req']);
      const c = kernelRouteCounts().resolveTsQualifiedTypeRef!;
      expect(c.answered, JSON.stringify(kernelDeferralReasons())).toBe(67);
      expect(c.differences + c.gateViolations).toBe(0);
    });
    endKernelSession(session);
  });

  it('bindings on a plain context, in check mode: a mapping no extractor makes (a dotted or non-identifier local name, a namespace import named as itself)', async () => {
    const maps = [
      { localName: 'a.b', exportedName: 'a.b', source: 'pkg-a', isDefault: false, isNamespace: false },
      { localName: 'a-b', exportedName: 'a-b', source: './x', isDefault: false, isNamespace: false },
      { localName: 'NS', exportedName: 'NS', source: './ns', isDefault: false, isNamespace: true },
      { localName: 'Named', exportedName: 'Named', source: './named', isDefault: false, isNamespace: false },
    ];
    const ctx = plainContext({ getImportMappings: (() => maps) as never, fileExists: ((f: string) => /\/(x|ns|named)\.ts$/.test(f)) as never });
    // Contexts that keep the import memos: bound to a session of their own.
    const session = createKernelSession({});
    bindKernelContext(ctx, session);
    await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check' }, async () => {
      resetKernelRouteCounts();
      for (const name of ['a.b', 'a-b', 'NS', 'Named', 'NS.go', 'Named.go', 'a-b.go']) {
        for (const kind of ['extends', 'calls', 'references']) {
          const r = ref({ referenceName: name, referenceKind: kind, filePath: 'src/f.ts', language: 'typescript' });
          isBoundToOutOfRepoImport(r, ctx);
          importBindingTail(r, ctx, ctx);
        }
      }
      // An import of `.` from a file at the root, on a context where the root folder itself exists: the path
      // resolves to '' (a file, as the reference reads it), the declaring file named ''.
      const rootCtx = plainContext({ getImportMappings: (() => [{ localName: 'X', exportedName: 'X', source: '.', isDefault: false, isNamespace: false }]) as never, fileExists: ((f: string) => f === '' || f === '/p' || f === '/p/') as never });
      bindKernelContext(rootCtx, session);
      for (const decl of ['', 'v.d.ts']) reachesAmbientModule(ref({ referenceName: 'X.y', referenceKind: 'references', filePath: 'a.ts', language: 'typescript' }), 'vscode', decl, rootCtx);
      // Python on a context with no resolveModuleFile: absent is no `null`, so a bound name is not from outside.
      const py = plainContext({ getImportMappings: (() => [{ localName: 'Session', exportedName: 'Session', source: 'requests', isDefault: false, isNamespace: false }]) as never });
      // And one that answers null for it: from outside.
      const pyNull = { ...py, resolveModuleFile: () => null } as unknown as ResolutionContext;
      bindKernelContext(py, session);
      bindKernelContext(pyNull, session);
      expect(isBoundToOutOfRepoImport(ref({ referenceName: 'Session', referenceKind: 'extends', filePath: 'a.py', language: 'python' }), py)).toBe(false);
      expect(isBoundToOutOfRepoImport(ref({ referenceName: 'Session', referenceKind: 'extends', filePath: 'a.py', language: 'python' }), pyNull)).toBe(true);
      const c = kernelRouteCounts();
      for (const fn of ['isBoundToOutOfRepoImport', 'importBindingTail']) {
        expect(c[fn]!.calls, fn).toBe(fn === 'isBoundToOutOfRepoImport' ? 23 : 21);
        expect(c[fn]!.deferred, JSON.stringify(kernelDeferralReasons())).toBe(0);
        expect(c[fn]!.differences + c[fn]!.gateViolations, fn).toBe(0);
      }
      expect(c.reachesAmbientModule!.answered, JSON.stringify(kernelDeferralReasons())).toBe(2);
      expect(c.reachesAmbientModule!.differences).toBe(0);
    });
    endKernelSession(session);
  });

  it('the JSON form hands the kernel only what JSON carries exactly: anything else defers and the reference answers', async () => {
    const ctx = plainContext({ getImportMappings: (() => [{ localName: 'Thing', exportedName: 'Thing', source: 'missing-pkg', isDefault: false, isNamespace: false }]) as never });
    const session = createKernelSession({});
    bindKernelContext(ctx, session);
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const sparse = [1, , 3];
    const withProp = Object.assign(['x'], { extra: 1 });
    const symbolKey = { [Symbol('s')]: 1, a: 1 };
    class Box { a = 1; }
    const odd: [string, unknown][] = [
      ['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity], ['-0', -0], ['undefined in a list', [undefined]],
      ['undefined in an object', { a: undefined }], ['a Map', new Map([['a', 1]])], ['a Set', new Set(['a'])], ['a BigInt', 10n],
      ['a function', () => 1], ['a Date', new Date(0)], ['a cycle', cyclic], ['a hole', sparse], ['a list with a property', withProp],
      ['a symbol key', symbolKey], ['a class instance', new Box()], ['a lone surrogate', '\ud800'], ['a lone surrogate as a key', { '\udc00': 1 }],
    ];
    const r = ref({ referenceName: 'Thing', referenceKind: 'extends', filePath: 'src/f.ts', language: 'typescript' });
    for (const mode of ['on', 'check']) {
      await withEnv({ CODEGRAPH_KERNEL_RESOLVE: mode }, async () => {
        resetKernelRouteCounts();
        // The target crosses as `{filePath}`: a target whose path is each value.
        for (const [label, value] of odd) {
          expect(() => isBoundToOutOfRepoImport(r, ctx, { filePath: value } as never), label).not.toThrow();
          expect(isBoundToOutOfRepoImport(r, ctx, { filePath: value } as never), label).toBe(isBoundToOutOfRepoImportReference(r, ctx, { filePath: value } as never));
        }
        const c = kernelRouteCounts().isBoundToOutOfRepoImport!;
        expect(c.deferred, mode).toBe(2 * odd.length);
        expect(c.answered).toBe(0);
        expect(kernelDeferralReasons().isBoundToOutOfRepoImport!['an argument the kernel cannot hold exactly']).toBe(2 * odd.length);
        // What does round-trip crosses: null, booleans, finite numbers, strings, plain objects of those.
        resetKernelRouteCounts();
        for (const value of [null, true, 0, 1.5, -2, 'src/a.ts', { a: [1, 'b', null] }, Object.assign(Object.create(null), { a: 1 })]) {
          isBoundToOutOfRepoImport(r, ctx, { filePath: value } as never);
        }
        expect(kernelRouteCounts().isBoundToOutOfRepoImport!.answered, JSON.stringify(kernelDeferralReasons())).toBe(8);
      });
    }
    endKernelSession(session);
  });

  it('the seldom branches, 60 shapes each in check mode: a facade with no file of its package, a PHP class name in a file with no namespace', async () => {
    const node = (id: string, kind: string, name: string, qualifiedName: string, filePath: string, language: string) =>
      ({ id, kind, name, qualifiedName, filePath, language, startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
    const nodes: ReturnType<typeof node>[] = [];
    for (let i = 0; i < 60; i++) {
      // A Kotlin file of the facade's name in another package, or in none.
      nodes.push(node(`file:${i}`, 'file', `Thing${i}.kt`, `q${i}/Thing${i}.kt`, `q${i}/Thing${i}.kt`, 'kotlin'));
      if (i % 2) nodes.push(node(`ns:${i}`, 'namespace', `q${i}`, `q${i}`, `q${i}/Thing${i}.kt`, 'kotlin'));
      // A PHP class written with its namespace, found for half of them.
      if (i % 2) nodes.push(node(`c:${i}`, 'class', `S${i}`, `X${i}::S${i}`, `x${i}.php`, 'php'));
    }
    const ctx = plainContext({
      getNodesByQualifiedName: ((q: string) => nodes.filter((n) => n.qualifiedName === q)) as never,
      getNodesByName: ((name: string) => nodes.filter((n) => n.name === name)) as never,
      getNodesInFile: ((f: string) => nodes.filter((n) => n.filePath === f)) as never,
    });
    await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check' }, async () => {
      resetKernelRouteCounts();
      for (let i = 0; i < 60; i++) {
        expect(resolveJvmImport(ref({ referenceKind: 'imports', language: 'java', referenceName: `p${i}.Thing${i}Kt`, filePath: 'A.java' }), ctx)).toBeNull();
        const r = resolvePhpQualifiedClassRef(ref({ referenceKind: i % 3 ? 'extends' : 'instantiates', language: 'php', referenceName: `X${i}\\S${i}`, filePath: 'c.php' }), ctx);
        expect(r === null ? null : r?.targetNodeId).toBe(i % 2 ? `c:${i}` : null);
      }
      const c = kernelRouteCounts();
      for (const fn of ['resolveJvmImport', 'resolvePhpQualifiedClassRef']) expect(c[fn]!.differences + c[fn]!.gateViolations, fn).toBe(0);
      expect(c.resolveJvmImport!.answered + c.resolvePhpQualifiedClassRef!.answered).toBe(120);
    });
  });

  it('shapes no index makes, in check mode on a plain context: a name with a leading dot, a facade named `Kt` alone', async () => {
    const node = (id: string, kind: string, name: string, qualifiedName: string, filePath: string, language: string) =>
      ({ id, kind, name, qualifiedName, filePath, language, startLine: 1, endLine: 1, startColumn: 0, endColumn: 0 });
    const byQn: Record<string, unknown[]> = { '::B': [node('c:B', 'class', 'B', '::B', 'B.java', 'java')] };
    const file = node('file:p/.kt', 'file', '.kt', 'p/.kt', 'p/.kt', 'kotlin');
    const ns = node('ns:p', 'namespace', 'p', 'p', 'p/.kt', 'kotlin');
    const ctx = plainContext({
      getNodesByQualifiedName: ((q: string) => byQn[q] ?? []) as never,
      getNodesByName: ((name: string) => (name === '.kt' ? [file] : [])) as never,
      getNodesInFile: ((f: string) => (f === 'p/.kt' ? [file, ns] : [])) as never,
    });
    await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check' }, async () => {
      resetKernelRouteCounts();
      // The gate keeps `.B` back (no dot past the start): check mode requires the reference's null.
      expect(resolveJvmImport(ref({ referenceKind: 'imports', language: 'java', referenceName: '.B' }), ctx)).toBeNull();
      // `Kt` alone is no facade (`\w+` before it): both engines answer null.
      expect(resolveJvmImport(ref({ referenceKind: 'imports', language: 'java', referenceName: 'p.Kt' }), ctx)).toBeNull();
      // A fully qualified name used as a type or a construction, not an import: kept back, the reference's null.
      for (const kind of ['references', 'instantiates', 'extends']) {
        expect(resolveJvmImport(ref({ referenceKind: kind, language: 'java', referenceName: 'x.B' }), { ...ctx, getNodesByQualifiedName: () => byQn['::B'] } as never)).toBeNull();
      }
      const c = kernelRouteCounts().resolveJvmImport!;
      expect(c.differences + c.gateViolations).toBe(0);
    });
  });

  it('PHP shapes on a plain context, in check mode: a namesake of another language, a class declared twice, no getFileLines, a receiver in another case', async () => {
    const node = (id: string, kind: string, name: string, qualifiedName: string, filePath: string, language: string, startLine = 1) =>
      ({ id, kind, name, qualifiedName, filePath, language, startLine, endLine: startLine, startColumn: 0, endColumn: 0 });
    const nodes = [
      node('c:S', 'class', 'S', 'App::S', 'a.php', 'php'), node('m:S', 'method', 'm', 'App::S::m', 'a.php', 'php', 2),
      node('c:S:ts', 'class', 'S', 'App::S', 'a.ts', 'typescript'),
      node('c:D1', 'class', 'D', 'App::D', 'd1.php', 'php'), node('m:D1', 'method', 'm', 'App::D::m', 'd1.php', 'php', 2),
      node('c:D2', 'class', 'D', 'App::D', 'd2.php', 'php'),
      node('c:I', 'interface', 'I', 'App::I', 'i.php', 'php'), node('m:I', 'method', 'm', 'App::I::m', 'i.php', 'php', 2),
      node('ns:c', 'namespace', 'App', 'App', 'c.php', 'php', 1),
      // A method of the class's name in another file, and a property in any case.
      node('m:S:other', 'method', 'm', 'App::S::m', 'other.php', 'php'), node('p:I', 'property', 'M2', 'App::I::M2', 'i.php', 'php', 3),
      // Two namespaces before a line, a class of each name, and two methods of one name in two cases.
      node('ns:c2', 'namespace', 'App\\Y', 'App\\Y', 'c.php', 'php', 2),
      node('c:AXS', 'class', 'S', 'App\\X::S', 'axs.php', 'php'), node('c:AYXS', 'class', 'S', 'App\\Y\\X::S', 'ayxs.php', 'php'),
      node('m:S:a', 'method', 'Mm', 'App::S::Mm', 'a.php', 'php', 3), node('m:S:b', 'method', 'mM', 'App::S::mM', 'a.php', 'php', 4),
    ];
    const maps = [
      { localName: 'S', exportedName: 'S', source: 'App\\S', isDefault: false, isNamespace: false },
      // The same alias again, of another class: the first `use` of a name binds it.
      { localName: 'S', exportedName: 'S', source: 'App\\D', isDefault: false, isNamespace: false },
      { localName: 'D', exportedName: 'D', source: '\\App\\D', isDefault: false, isNamespace: false },
      { localName: 'I', exportedName: 'I', source: 'App\\I', isDefault: false, isNamespace: false },
      { localName: 'Ns', exportedName: 'App', source: 'App', isDefault: false, isNamespace: false },
    ];
    const text = '<?php\n$S::m();\nS::m();\n';
    const ctx = plainContext({
      getNodesByQualifiedName: ((q: string) => nodes.filter((n) => n.qualifiedName === q)) as never,
      getNodesInFile: ((f: string) => nodes.filter((n) => n.filePath === f)) as never,
      getImportMappings: (() => maps) as never,
      readFile: (() => text) as never,
    });
    const r = (name: string, kind = 'calls', line = 3, column = 0) => ref({ referenceName: name, referenceKind: kind, language: 'php', filePath: 'c.php', line, column });
    await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check' }, async () => {
      resetKernelRouteCounts();
      const answers = [
        resolvePhpImportedStaticCall(r('S.m'), ctx),
        resolvePhpImportedStaticCall(r('S.m', 'calls', 2, 0), ctx),
        resolvePhpImportedStaticCall(r('s.m'), ctx),
        resolvePhpImportedStaticCall(r('S.m', 'references'), ctx),
        resolvePhpImportedStaticCall(r('S.'), ctx),
        resolvePhpImportedStaticCall(r('D.m'), ctx),
        resolvePhpImportedStaticCall(r('I.m'), ctx),
        resolvePhpQualifiedClassRef(r('Ns\\S.m'), ctx),
        resolvePhpQualifiedClassRef(r('ns\\D', 'instantiates'), ctx),
        resolvePhpQualifiedClassRef(r('Ns\\I', 'implements'), ctx),
        resolvePhpQualifiedClassRef(r('Ns\\I.m'), ctx),
        resolvePhpQualifiedClassRef(r('X\\S', 'extends', 3), ctx),
        resolvePhpQualifiedClassRef(r('X\\S', 'references', 3), ctx),
        resolvePhpQualifiedClassRef(r('Ns\\S', 'type_of'), ctx),
        resolvePhpImportedStaticCall(r('I.m2'), ctx),
        resolvePhpQualifiedClassRef({ ...r('Ns\\D', 'instantiates'), language: 'typescript' }, ctx),
        resolvePhpQualifiedClassRef(r('Ns\\S:x.m'), ctx),
        resolvePhpQualifiedClassRef(r('X\\S', 'extends', 1), ctx),
        resolvePhpQualifiedClassRef(r('X\\S', 'extends', 3), ctx),
        resolvePhpQualifiedClassRef(r('Ns\\S.mm'), ctx),
        resolvePhpQualifiedClassRef(r('(NEW Ns\\S).m'), ctx),
        resolvePhpQualifiedClassRef(r('(New \\App\\S)::m'), ctx),
      ].map((a) => (a && typeof a === 'object' ? a.targetNodeId : a));
      expect(answers).toEqual(['m:S', undefined, undefined, undefined, undefined, null, 'm:I', 'm:S', null, 'c:I', 'm:I', 'c:AYXS', 'c:AYXS', undefined, null, undefined, undefined, 'c:AXS', 'c:AYXS', undefined, undefined, undefined]);
      const c = kernelRouteCounts();
      for (const fn of ['resolvePhpImportedStaticCall', 'resolvePhpQualifiedClassRef']) expect(c[fn]!.differences + c[fn]!.gateViolations, fn).toBe(0);
    });
  });

  it('on, off and check give the reference\'s answers; a reference the kernel cannot hold defers', async () => {
    const nodes = [{ id: 'c1', kind: 'class', name: 'B', qualifiedName: 'a::B', filePath: 'B.java', language: 'java', startLine: 1, endLine: 2, startColumn: 0, endColumn: 1 }];
    const ctx = plainContext({ getNodesByQualifiedName: (q: string) => (q === 'a::B' ? nodes : []) } as never);
    for (const mode of ['on', '0', 'check']) {
      await withEnv({ CODEGRAPH_KERNEL_RESOLVE: mode }, async () => {
        resetKernelRouteCounts();
        const r = ref({ referenceKind: 'imports', language: 'java', referenceName: 'a.B' });
        expect(resolveJvmImport(r, ctx)).toEqual({ original: r, targetNodeId: 'c1', confidence: 0.95, resolvedBy: 'import' });
        const lone = ref({ referenceKind: 'imports', language: 'java', referenceName: 'a.\uD800B' });
        expect(resolveJvmImport(lone, ctx)).toBeNull();
        const c = kernelRouteCounts().resolveJvmImport!;
        if (mode === '0') expect(c.reference).toBe(2);
        else {
          expect(c.answered).toBe(1);
          expect(c.deferred).toBe(1);
        }
      });
    }
  });

  it("importBindingTail asks the second context's own lookups of the second context (jsReceiverTypeFile), the rest of the first", async () => {
    // The first context binds nothing to `svc`; the second reads `svc`'s type from another file. The
    // reference's answer depends on which context the helper reads: the kernel must ask the same.
    const files: Record<string, string> = {
      'src/a.ts': "import { make } from './factory';\nexport function f() {\n  const svc = make();\n  svc.run();\n}\n",
      'src/factory.ts': "import { Service } from './service';\nexport function make(): Service { return new Service(); }\n",
      'src/service.ts': 'export class Service { run(): void {} }\n',
    };
    const { cg } = await indexed(files, { mode: 'on' });
    const resolver = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver;
    const base = resolver.context;
    const empty = { ...base, getImportMappings: () => [], readFile: () => null, getFileLines: () => null } as ResolutionContext;
    const r = ref({ referenceName: 'svc.run', referenceKind: 'calls', filePath: 'src/a.ts', language: 'typescript', line: 4, column: 2 });
    for (const [first, second] of [[base, base], [base, empty], [empty, base]] as const) {
      const want = await withEnv({ CODEGRAPH_KERNEL_RESOLVE: '0' }, async () => importBindingTailReference({ ...r }, first, second));
      const got = await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'on' }, async () => importBindingTail({ ...r }, first, second));
      expect(got).toBe(want);
      await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check' }, async () => importBindingTail({ ...r }, first, second));
    }
    const answers = await withEnv({ CODEGRAPH_KERNEL_RESOLVE: '0' }, async () => [importBindingTailReference({ ...r }, base, base), importBindingTailReference({ ...r }, base, empty)]);
    expect(answers[0]).not.toBe(answers[1]);
  }, 60_000);

  it('a context with no getFileLines, or one that answers null: the line from readFile (typeQualifier), in check mode', async () => {
    const { cg } = await indexed(TS_QUALIFIED, { mode: 'on' });
    const base = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const session = createKernelSession({});
    const contexts = [
      { ...base, getFileLines: undefined } as unknown as ResolutionContext,
      { ...base, getFileLines: () => null } as unknown as ResolutionContext,
    ];
    for (const c of contexts) bindKernelContext(c, session);
    const file = 'src/components/Panel.tsx';
    const lines = TS_QUALIFIED[file]!.split('\n');
    await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check' }, async () => {
      resetKernelRouteCounts();
      let asked = 0;
      for (const ctx of contexts) {
        for (const [i, l] of lines.entries()) {
          for (const m of l.matchAll(/([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
            const col = m.index! + m[0].length - m[2]!.length;
            resolveTsQualifiedTypeRef(ref({ referenceName: m[2], referenceKind: 'references', filePath: file, language: 'tsx', line: i + 1, column: col }), ctx);
            asked++;
          }
        }
      }
      const c = kernelRouteCounts().resolveTsQualifiedTypeRef!;
      expect(c.answered, JSON.stringify(kernelDeferralReasons())).toBe(asked);
      expect(c.differences + c.gateViolations).toBe(0);
      // Every other kind on the same names: the gate keeps each back, and check mode requires the reference's undefined.
      resetKernelRouteCounts();
      for (const kind of ['extends', 'implements', 'instantiates', 'type_of', 'calls', 'imports']) {
        for (const [i, l] of lines.entries()) {
          for (const m of l.matchAll(/([A-Za-z_$][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
            const col = m.index! + m[0].length - m[2]!.length;
            expect(resolveTsQualifiedTypeRef(ref({ referenceName: m[2], referenceKind: kind, filePath: file, language: 'tsx', line: i + 1, column: col }), base)).toBeUndefined();
          }
        }
      }
      const o = kernelRouteCounts().resolveTsQualifiedTypeRef!;
      expect(o.gated).toBeGreaterThan(0);
      expect(o.differences + o.gateViolations).toBe(0);
    });
    endKernelSession(session);
  }, 60_000);

  it('the JSON form compares a whole answer: a Map in another order is a difference', async () => {
    const { cg } = await indexed(PYTHON, { mode: 'on' });
    const ctx = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const inits = ['src/app/__init__.py', 'src/app/sub/__init__.py'];
    const want = pythonPackageImportersReference(ctx, inits);
    expect(await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'on' }, async () => pythonPackageImporters(ctx, inits))).toEqual(want);
    const order = (m: Map<string, Map<string, string | null>>) => JSON.stringify([...m].map(([k, v]) => [k, [...v]]));
    expect(order(await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'on' }, async () => pythonPackageImporters(ctx, inits)))).toBe(order(want));
    expect(want.size).toBeGreaterThan(0);
    // The fingerprint of the context as the resolver hands it (`diskContext` is a fresh object each time).
    const fresh = { ...ctx } as ResolutionContext;
    expect(await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'on' }, async () => pythonRootFingerprint(fresh))).toBe(pythonRootFingerprintReference({ ...ctx } as ResolutionContext));
    // A difference throws with the function's name.
    expect(new KernelResolveDifference('x', ref({}), 'y').message).toContain('x differs');
  }, 60_000);
});

/**
 * Python's sync scopes on the shapes the sync above does not make (the rest of the import resolver, more breaks a review made): a
 * second local root, a module under a local root named from another root's folder, a file
 * named `x__init__.py`, a file with no name, a script folder under a local root, a standard
 * library name on the walk, an import in a non-Python file. Each is asked of the port in check
 * mode on a bound context and compared with the reference.
 */
export const PY_SCOPES: Files = {
  // Two local roots inserted out of order: `b/c` (from `b/c/d`) before `b` (from `b/e`).
  'b/c/d/__init__.py': '',
  'b/c/d/m.py': 'def m():\n    return 0\n',
  'b/e/__init__.py': '',
  'b/e/n.py': 'def n():\n    return 0\n',
  // A local root `src`, and `tools` (a second local root).
  'src/app/__init__.py': '',
  'src/app/x.py': 'def x():\n    return 0\n',
  'src/app/sub/__init__.py': 'def form():\n    return 2\n',
  'tools/an/__init__.py': '',
  'tools/an/pysim.py': 'def simulate():\n    return 3\n',
  // A top-level module named as the package of a local root.
  'an/x.py': 'def ax():\n    return 1\n',
  // A top-level `__init__.py` names no module; a file named `my__init__.py` is no package file.
  '__init__.py': '',
  'pkg/my__init__.py': '',
  // A non-Python file that a sibling imports by name.
  'scripts/run.txt': 'x\n',
  'scripts/sub/sib.py': 'import run.txt\n\ndef s():\n    return 0\n',
  // `json` is a standard-library name: `p/x/json.py` is reached as `x.json` from above.
  'p/x/json.py': 'def j():\n    return 0\n',
  'p/sub/imp.py': 'import x.json\n\ndef i():\n    return 0\n',
  // A module at the local root `src`, imported from a folder below it.
  'src/zz.py': 'def zz():\n    return 0\n',
  'src/sub/imp.py': 'import zz\n\ndef i():\n    return 0\n',
  // A folder that only starts like `hub`, importing `helper`.
  'hub/helper.py': 'def h():\n    return 0\n',
  'hub2/run.py': 'import helper\n\ndef r():\n    return 0\n',
  // A module reached as `inner.mod` from `hub3`, the leaf is `mod`.
  'hub3/inner/mod.py': 'def m():\n    return 0\n',
  'hub3/other/run.py': 'import inner.mod\n\ndef r():\n    return 0\n',
  // A namespace import under an alias, a star import, of two packages.
  'src/app/nsu.py': 'import app.sub as s\n\ndef u():\n    return s.form()\n',
  'src/app/starred.py': 'from app import *\n\ndef v():\n    return 0\n',
  // A local root `tools` (from `tools/an`) that is no project root: a module at it, imported from below.
  'tools/zz.py': 'def zz():\n    return 0\n',
  'tools/sub/imp2.py': 'import zz\n\ndef i():\n    return 0\n',
  // The web folder: a Python module imported by a JavaScript file of the folder below.
  'web/thing.py': 'def thing():\n    return 0\n',
  'web/sub/t.js': "import thing from 'thing';\nexport const t = thing;\n",
};

run("the rest of the import resolver: Python's sync scopes on the shapes the sync does not make", () => {
  /** The port in check mode on `ctx` (bound), with the reference's answer; the counts must show it answered and not deferred. */
  async function checked<T>(fn: string, port: () => T, reference: () => T): Promise<T> {
    const got = await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check' }, async () => {
      resetKernelRouteCounts();
      return port();
    });
    const c = kernelRouteCounts()[fn]!;
    expect(c?.deferred ?? 0, `${fn} deferred: ${JSON.stringify(kernelDeferralReasons())}`).toBe(0);
    expect(c?.answered ?? 0, fn).toBeGreaterThan(0);
    expect(c?.differences ?? 0, fn).toBe(0);
    expect(got).toEqual(reference());
    return got;
  }
  const pyCtx = async (files: Files): Promise<ResolutionContext> => {
    const { cg } = await indexed(files, { mode: 'check' });
    return (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
  };

  it('the roots: the local roots of the fingerprint sorted, a local root named by its own folder, a file named `x__init__.py` no package', async () => {
    const ctx = await pyCtx(PY_SCOPES);
    await checked('pythonRootFingerprint', () => pythonRootFingerprint(ctx), () => pythonRootFingerprintReference(ctx));
    // The changed package `src/an`: its name reaches `tools/an/pysim.py` through the local root `tools`.
    const moved = ['src/an/__init__.py'];
    const scope = await checked('pythonReopenScope', () => pythonReopenScope(ctx, moved), () => pythonReopenScopeReference(ctx, moved));
    expect(scope.targetFiles).toContain('tools/an/pysim.py');
    expect(scope.targetFiles).toContain('an/x.py');
    await checked('pythonReopenScope', () => pythonReopenScope(ctx, ['src/app/x.py']), () => pythonReopenScopeReference(ctx, ['src/app/x.py']));
    await checked('pythonReopenScope', () => pythonReopenScope(ctx, ['pkg/my__init__.py']), () => pythonReopenScopeReference(ctx, ['pkg/my__init__.py']));
  }, 60_000);

  it('a file with no name is no target, a file under two roots one of them affected is one', async () => {
    const ctx = await pyCtx(PY_SCOPES);
    const moved = ['tools/an/pysim.py', 'src/app/gone.py'];
    const scope = await checked('pythonReopenScope', () => pythonReopenScope(ctx, moved), () => pythonReopenScopeReference(ctx, moved));
    expect(scope.targetFiles).not.toContain('__init__.py');
  }, 60_000);

  it('an edited non-Python file is no script module; a standard-library name on the walk does not end it; an importer in any file is no importer', async () => {
    const ctx = await pyCtx(PY_SCOPES);
    const scripts = (edited: string[]) => ({ port: () => pythonScriptModuleScope(ctx, edited), ref: () => pythonScriptModuleScopeReference(ctx, edited) });
    for (const edited of [['scripts/run.txt'], ['p/x/json.py'], ['web/thing.py']]) {
      const s = scripts(edited);
      await checked('pythonScriptModuleScope', s.port, s.ref);
    }
    const walk = await checked('pythonScriptModuleScope', () => pythonScriptModuleScope(ctx, ['p/x/json.py']), () => pythonScriptModuleScopeReference(ctx, ['p/x/json.py']));
    expect(walk.targetFiles).toEqual(['p/x/json.py']);
    const web = await checked('pythonScriptModuleScope', () => pythonScriptModuleScope(ctx, ['web/thing.py']), () => pythonScriptModuleScopeReference(ctx, ['web/thing.py']));
    expect(web.targetFiles).toEqual([]);
  }, 60_000);

  it('a local root is no script folder; an importer under a folder that only starts alike does not reach; the leaf is the module name', async () => {
    const ctx = await pyCtx(PY_SCOPES);
    for (const edited of [['src/zz.py'], ['tools/zz.py'], ['hub/helper.py'], ['hub3/inner/mod.py']]) {
      await checked('pythonScriptModuleScope', () => pythonScriptModuleScope(ctx, edited), () => pythonScriptModuleScopeReference(ctx, edited));
    }
    const leaf = await checked('pythonScriptModuleScope', () => pythonScriptModuleScope(ctx, ['hub3/inner/mod.py']), () => pythonScriptModuleScopeReference(ctx, ['hub3/inner/mod.py']));
    expect(leaf.moduleLeaves).toEqual(['mod']);
  }, 60_000);

  it('the package files given with backslashes have their importers; a namespace import under an alias and a star import bind nothing', async () => {
    const ctx = await pyCtx(PY_SCOPES);
    const inits = ['src/app/__init__.py', 'src/app/sub/__init__.py'];
    const want = pythonPackageImportersReference(ctx, inits);
    expect(want.size).toBeGreaterThan(0);
    await checked('pythonPackageImporters', () => pythonPackageImporters(ctx, inits), () => pythonPackageImportersReference(ctx, inits));
    const back = ['src\\app\\__init__.py', 'src\\app\\sub\\__init__.py'];
    const got = await checked('pythonPackageImporters', () => pythonPackageImporters(ctx, back), () => pythonPackageImportersReference(ctx, back));
    expect(got.size).toBeGreaterThan(0);
  }, 60_000);

  it('a namespace import and a star import, on a plain context that keeps the import memos: each binds nothing', async () => {
    // The extractor maps `import app.sub as s` as a namespace (exportedName `*`) and maps no star import, so
    // the two branches are asked of a mapping no extractor makes: a namespace whose exported name is not `*`, and a star.
    const files: Record<string, string> = {
      'src/app/__init__.py': '', 'src/app/sub/__init__.py': 'def form():\n    return 2\n',
      'src/app/nsu.py': 'import app.sub as s\n', 'src/app/starred.py': 'from app import *\n',
    };
    const maps: Record<string, unknown[]> = {
      'src/app/nsu.py': [{ localName: 's', exportedName: 'sub', source: 'app.sub', isDefault: false, isNamespace: true }],
      'src/app/starred.py': [{ localName: '*', exportedName: '*', source: 'app', isDefault: false, isNamespace: false }],
    };
    const nodes = [
      { id: 'i:nsu', kind: 'import', name: 'app.sub', qualifiedName: 'app.sub', filePath: 'src/app/nsu.py', language: 'python', startLine: 1, endLine: 1, startColumn: 0, endColumn: 10 },
      { id: 'i:star', kind: 'import', name: 'app', qualifiedName: 'app', filePath: 'src/app/starred.py', language: 'python', startLine: 1, endLine: 1, startColumn: 0, endColumn: 10 },
    ];
    const ctx = plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesByKind: ((k: string) => (k === 'import' ? nodes : [])) as never,
      getImportMappings: ((f: string) => (maps[f] ?? []) as never) as never,
    });
    const session = createKernelSession({});
    bindKernelContext(ctx, session);
    const inits = ['src/app/__init__.py', 'src/app/sub/__init__.py'];
    const want = pythonPackageImportersReference(ctx, inits);
    expect(want.get('src/app/nsu.py')?.get('s')).toBeNull();
    const got = await checked('pythonPackageImporters', () => pythonPackageImporters(ctx, inits), () => pythonPackageImportersReference(ctx, inits));
    expect(got.get('src/app/starred.py')?.get('*')).toBeNull();
    endKernelSession(session);
  }, 60_000);
});

/** The Python index's package importers, the tool configurations, the Kotlin facade and the PHP forms (the rest of the import resolver, more breaks a review made). */
export const PY_PACKAGE_PAIR: Files = {
  'src/app/__init__.py': '',
  'src/app/sub/__init__.py': 'def form():\n    return 2\n',
  // A module named `my__init__` that imports a package: it is no package file, and its importer is no importer of it.
  'src/app/my__init__.py': 'from app.sub import form\n\ndef mine():\n    return form()\n',
  'src/app/g.py': 'from app.my__init__ import mine\n\ndef g():\n    return mine()\n',
};

/** A Python project whose tool configuration, added by a sync, names a folder the module comes from. */
export const PY_TOOL_CONFIG: Files = {
  'tools/mod6.py': 'def f():\n    return 1\n',
  'app/use6.py': 'from mod6 import f\n\ndef g():\n    return f()\n',
};

/** The six file names of the table, each with a declaration of `tools` as a folder pytest or Pyright imports from. */
export const TOOL_CONFIG_TEXTS: Array<[string, string]> = [
  ['pytest.toml', '[pytest]\npythonpath = ["tools"]\n'],
  ['.pytest.toml', '[pytest]\npythonpath = ["tools"]\n'],
  ['pytest.ini', '[pytest]\npythonpath = tools\n'],
  ['.pytest.ini', '[pytest]\npythonpath = tools\n'],
  ['tox.ini', '[pytest]\npythonpath = tools\n'],
  ['pyrightconfig.json', '{ "extraPaths": ["tools"] }\n'],
];

run("the rest of the import resolver: the Python configuration, the Kotlin facade and the PHP forms, held to the reference", () => {
  /** The port in check mode on a bound `ctx`; its answer and the reference's must be equal, with no deferral. */
  async function checkedBound<T>(fn: string, port: () => T, reference: () => T): Promise<T> {
    const got = await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check' }, async () => {
      resetKernelRouteCounts();
      return port();
    });
    const c = kernelRouteCounts()[fn];
    expect(c?.deferred ?? 0, `${fn} deferred: ${JSON.stringify(kernelDeferralReasons())}`).toBe(0);
    expect(c?.answered ?? 0, fn).toBeGreaterThan(0);
    expect(c?.differences ?? 0, fn).toBe(0);
    expect(got).toEqual(reference());
    return got;
  }
  /** A form the route's gate refuses: the port answers as the gate does (no crossing), and the reference's answer must be the same. */
  async function gatedBound<T>(fn: string, port: () => T, reference: () => T): Promise<T> {
    const got = await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check' }, async () => {
      resetKernelRouteCounts();
      return port();
    });
    const c = kernelRouteCounts()[fn];
    expect(c?.gated ?? 0, `${fn} gated`).toBeGreaterThan(0);
    expect(c?.answered ?? 0, fn).toBe(0);
    expect(c?.differences ?? 0, fn).toBe(0);
    expect(got).toEqual(reference());
    return got;
  }
  const bound = (ctx: ResolutionContext): ResolutionContext => {
    bindKernelContext(ctx, createKernelSession({}));
    return ctx;
  };
  const node = (id: string, kind: string, name: string, qualifiedName: string, filePath: string, language = 'php') =>
    ({ id, kind, name, qualifiedName, filePath, language, startLine: 1, endLine: 1, startColumn: 0, endColumn: 10 });
  const phpRef = (name: string, kind = 'calls') => ref({ referenceName: name, referenceKind: kind, filePath: 'src/f.php', language: 'php', line: 1, column: 0 });
  const javaRef = (name: string) => ref({ referenceName: name, referenceKind: 'imports', filePath: 'src/Use.java', language: 'java', line: 1, column: 0 });

  it('a package importer the Python index does not hold is no candidate; a module named `x__init__.py` is no package file', async () => {
    // the plain context lists `src/app/ghost.py` as an import, but holds no such file.
    const files: Files = { 'src/app/__init__.py': '', 'src/app/sub/__init__.py': 'def form():\n    return 2\n' };
    const maps: Record<string, unknown[]> = {
      'src/app/ghost.py': [{ localName: 'form', exportedName: 'form', source: 'app.sub', isDefault: false, isNamespace: false }],
    };
    const nodes = [node('i:ghost', 'import', 'app.sub', 'app.sub', 'src/app/ghost.py', 'python')];
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesByKind: ((k: string) => (k === 'import' ? nodes : [])) as never,
      getImportMappings: ((f: string) => (maps[f] ?? []) as never) as never,
    }));
    const inits = ['src/app/__init__.py', 'src/app/sub/__init__.py'];
    const want = pythonPackageImportersReference(ctx, inits);
    expect(want.has('src/app/ghost.py')).toBe(false);
    await checkedBound('pythonPackageImporters', () => pythonPackageImporters(ctx, inits), () => pythonPackageImportersReference(ctx, inits));

    // `my__init__.py` imports a package, so its own importer is no importer of the package.
    const { cg } = await indexed(PY_PACKAGE_PAIR, { mode: 'check' });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const got = await checkedBound('pythonPackageImporters', () => pythonPackageImporters(real, ['src/app/sub/__init__.py']), () => pythonPackageImportersReference(real, ['src/app/sub/__init__.py']));
    expect(got.has('src/app/g.py')).toBe(false);
    expect(got.has('src/app/my__init__.py')).toBe(true);
  }, 60_000);

  it('the tool configuration a sync adds at the top of the project is read from the disk, each of the six names (the table of tool configurations)', async () => {
    for (const [name, text] of TOOL_CONFIG_TEXTS) {
      const { cg, root } = await indexed(PY_TOOL_CONFIG, { mode: 'check' });
      expect(targets(cg, 'app/use6.py', 'g', 'f', 'calls').some((t) => t.includes('tools/mod6.py')), `${name}: before`).toBe(false);
      await synced(cg, root, () => fs.writeFileSync(path.join(root, name), text));
      expect(targets(cg, 'app/use6.py', 'g', 'f', 'calls').some((t) => t.includes('tools/mod6.py')), `${name}: after the sync`).toBe(true);
    }
  }, 120_000);

  it('a Kotlin file facade: the file a Java import of `...Kt` names must be named so, and its namespace must be the package (the Kotlin file facade)', async () => {
    const onPlain = (nodes: Array<{ name: string; filePath: string; qualifiedName: string }>) => bound(plainContext({
      getNodesByName: ((n: string) => nodes.filter((x) => x.name === n)) as never,
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getNodesByQualifiedName: ((q: string) => nodes.filter((x) => x.qualifiedName === q)) as never,
    }));
    const kt = (id: string, kind: string, name: string, qualifiedName: string, filePath: string) => node(id, kind, name, qualifiedName, filePath, 'kotlin');
    // Pass: `FooK.kt` is a file in package `app`; `app.FooKtx` is no `...Kt` facade name, so it binds nothing.
    const c1 = onPlain([kt('file:f', 'file', 'FooK.kt', 'FooK.kt', 'app/FooK.kt'), kt('ns:f', 'namespace', 'app', 'app', 'app/FooK.kt')]);
    await checkedBound('resolveJvmImport', () => resolveJvmImport(javaRef('app.FooKtx'), c1), () => resolveJvmImportReference(javaRef('app.FooKtx'), c1));
    expect(resolveJvmImportReference(javaRef('app.FooKtx'), c1)).toBeNull();
    // only a file is a facade; a class named `Utils.kt` is not.
    const c2 = onPlain([kt('c:u', 'class', 'Utils.kt', 'app.Utils', 'app/Utils.kt'), kt('ns:u', 'namespace', 'app', 'app', 'app/Utils.kt')]);
    await checkedBound('resolveJvmImport', () => resolveJvmImport(javaRef('app.UtilsKt'), c2), () => resolveJvmImportReference(javaRef('app.UtilsKt'), c2));
    expect(resolveJvmImportReference(javaRef('app.UtilsKt'), c2)).toBeNull();
    // the package is a namespace of the file; a class of that qualified name is not.
    const c3 = onPlain([kt('file:v', 'file', 'Utils.kt', 'Utils.kt', 'app/Utils.kt'), kt('c:v', 'class', 'app', 'app', 'app/Utils.kt')]);
    await checkedBound('resolveJvmImport', () => resolveJvmImport(javaRef('app.UtilsKt'), c3), () => resolveJvmImportReference(javaRef('app.UtilsKt'), c3));
    expect(resolveJvmImportReference(javaRef('app.UtilsKt'), c3)).toBeNull();
    // the namespace is compared by its qualified name: `x.a.b` is no `a.b`.
    const c4 = onPlain([kt('file:w', 'file', 'Utils.kt', 'Utils.kt', 'app/Utils.kt'), kt('ns:w', 'namespace', 'a.b', 'x.a.b', 'app/Utils.kt')]);
    await checkedBound('resolveJvmImport', () => resolveJvmImport(javaRef('a.b.UtilsKt'), c4), () => resolveJvmImportReference(javaRef('a.b.UtilsKt'), c4));
    expect(resolveJvmImportReference(javaRef('a.b.UtilsKt'), c4)).toBeNull();
  }, 60_000);

  it('an external-looking module path that a context does not declare as a package is the project\'s own module only if it declares one (namesOwnConfigModule)', async () => {
    // The context answers nothing about packages (`isDeclaredPackage` is absent): the path names the project's own file.
    const files: Record<string, string> = { 'layout/MainLayout.d.ts': 'export declare function render(): number;\n', 'src/app.ts': "import { MainLayout } from 'layout/MainLayout';\n" };
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getImportMappings: ((f: string) => (f === 'src/app.ts' ? [{ localName: 'MainLayout', exportedName: 'MainLayout', source: 'layout/MainLayout', isDefault: false, isNamespace: false }] : [])) as never,
      // The app's own config maps a bare path to the project root; no package is declared (`isDeclaredPackage` is absent).
      getProjectAliases: (() => ({ baseUrl: '/p', declaresBaseUrl: true, patterns: [] })) as never,
    }));
    const r = ref({ referenceName: 'MainLayout.render', referenceKind: 'calls', filePath: 'src/app.ts', language: 'typescript', line: 1, column: 0 });
    expect(resolveImportPath('layout/MainLayout', 'src/app.ts', 'typescript', ctx), 'resolves').not.toBeNull();
    expect(importBindingTailReference(r, ctx, ctx)).toBeUndefined();
    await checkedBound('importBindingTail', () => importBindingTail(r, ctx, ctx), () => importBindingTailReference(r, ctx, ctx));
  }, 60_000);

  it('a PHP static call takes the whole chain, a qualified receiver is the class it names, the owner is a class, the member a method, the method declared once', async () => {
    const classA = node('c:A', 'class', 'A', 'App::A', 'src/A.php');
    const methodB = node('m:b', 'method', 'b', 'App::A::b', 'src/A.php');
    const imports = [{ localName: 'A', exportedName: 'A', source: 'App\\A', isDefault: false, isNamespace: false }];
    const build = (nodes: unknown[], maps: unknown[] = imports) => bound(plainContext({
      getImportMappings: (() => maps) as never,
      getNodesByQualifiedName: ((q: string) => (nodes as Array<{ qualifiedName: string }>).filter((x) => x.qualifiedName === q)) as never,
      getNodesInFile: ((f: string) => (nodes as Array<{ filePath: string }>).filter((x) => x.filePath === f)) as never,
    }));
    const check = async (ctx: ResolutionContext, name: string, gated = false) => (gated ? gatedBound : checkedBound)('resolvePhpImportedStaticCall', () => resolvePhpImportedStaticCall(phpRef(name), ctx), () => resolvePhpImportedStaticCallReference(phpRef(name), ctx));
    // `A.b.c` is no call of `b` on `A`.
    await check(build([classA, methodB]), 'A.b.c', true);
    // `X\A.b` is no call of `b` on `A`: the receiver is a qualified name.
    await check(build([classA, methodB]), 'X\\A.b', true);
    // a function of the owner's name is no class.
    await check(build([node('f:A', 'function', 'A', 'App::A', 'src/A.php'), methodB]), 'A.b');
    // a method declared twice is no unique method.
    await check(build([classA, methodB, node('m:b2', 'method', 'b', 'App::A::b', 'src/A.php')]), 'A.b');
    // a property of the name is no method.
    await check(build([classA, node('p:b', 'property', 'b', 'App::A::b', 'src/A.php')]), 'A.b');
    // a method of another language is no PHP method.
    await check(build([classA, node('t:b', 'method', 'b', 'App::A::b', 'src/A.php', 'typescript')]), 'A.b');
  }, 60_000);

  it('a PHP call on a qualified class: `( new X)` is an instantiation, the class part holds no dot, the member ends the name', async () => {
    const ctx = bound(plainContext({
      getNodesByQualifiedName: ((q: string) => [node('c:AB', 'class', 'AB', 'A::B', 'src/A.php'), node('c:AB2', 'class', 'B.c', 'A::B.c', 'src/A.php'), node('m:m', 'method', 'm', 'A::B::m', 'src/A.php'), node('m:cm', 'method', 'm', 'A::B.c::m', 'src/A.php')].filter((x) => x.qualifiedName === q)) as never,
      getNodesInFile: ((f: string) => (f === 'src/A.php' ? [node('c:AB', 'class', 'AB', 'A::B', 'src/A.php'), node('c:AB2', 'class', 'B.c', 'A::B.c', 'src/A.php')] : [])) as never,
    }));
    // `( new \A\B)::m()` is an instantiation of `\A\B`, no static call.
    const instantiated = phpRef('( new \\A\\B)::m', 'calls');
    expect(resolvePhpQualifiedClassRefReference(instantiated, ctx)).toBeUndefined();
    await gatedBound('resolvePhpQualifiedClassRef', () => resolvePhpQualifiedClassRef(instantiated, ctx), () => resolvePhpQualifiedClassRefReference(instantiated, ctx));
    // `\A\B.c.m` names no class `\A\B.c`.
    const dottedClass = phpRef('\\A\\B.c.m', 'calls');
    await gatedBound('resolvePhpQualifiedClassRef', () => resolvePhpQualifiedClassRef(dottedClass, ctx), () => resolvePhpQualifiedClassRefReference(dottedClass, ctx));
    // `\A\B.m.n` is no call of `m` on `\A\B`: the member ends the name.
    const longerMember = phpRef('\\A\\B.m.n', 'calls');
    await gatedBound('resolvePhpQualifiedClassRef', () => resolvePhpQualifiedClassRef(longerMember, ctx), () => resolvePhpQualifiedClassRefReference(longerMember, ctx));
  }, 60_000);

  // The type names, bindings and member lookups of the import resolver, held to the reference on the shapes a
  // review found the file did not check: a name's last part, the kinds that name one, a rooted or a barrel module,
  // a chain of re-exports, a namespace declared global, a default and a namespace import, a local receiver's type,
  // a project's folders for a Python import, and the Rust standard library.

  it('a bare name of each last-name kind reaches a declaring file through an import of it', async () => {
    const decl = 'src/decl.ts';
    const ctx = bound(plainContext({
      getImportMappings: ((f: string) => (f === 'src/a.ts' ? [{ localName: 'Other', exportedName: 'Other', source: './decl', isDefault: false, isNamespace: false }] : [])) as never,
      fileExists: ((f: string) => f === decl) as never,
    }));
    for (const kind of ['references', 'extends', 'implements', 'type_of', 'returns', 'instantiates']) {
      const r = ref({ referenceName: 'Thing.member', referenceKind: kind, filePath: 'src/a.ts', language: 'typescript' });
      expect(reachesAmbientModuleReference(r, 'vscode', decl, ctx), kind).toBe(true);
      await checkedBound('reachesAmbientModule', () => reachesAmbientModule(r, 'vscode', decl, ctx), () => reachesAmbientModuleReference(r, 'vscode', decl, ctx));
    }
  });

  it('a rooted import of the declaring file reaches it, as a relative import does', async () => {
    const decl = 'src/decl.ts';
    const ctx = bound(plainContext({
      getImportMappings: ((f: string) => (f === 'src/a.ts' ? [{ localName: 'Other', exportedName: 'Other', source: '/src/decl', isDefault: false, isNamespace: false }] : [])) as never,
      fileExists: ((f: string) => f === decl) as never,
      // A rooted specifier is read through the project's aliases: this pattern maps it to the declaring file.
      getProjectAliases: (() => ({ baseUrl: '/p', declaresBaseUrl: true, patterns: [{ prefix: '/src/decl', suffix: '', hasWildcard: false, replacements: ['src/decl'] }] })) as never,
    }));
    const r = ref({ referenceName: 'Thing.member', referenceKind: 'references', filePath: 'src/a.ts', language: 'typescript' });
    expect(reachesAmbientModuleReference(r, 'vscode', decl, ctx)).toBe(true);
    await checkedBound('reachesAmbientModule', () => reachesAmbientModule(r, 'vscode', decl, ctx), () => reachesAmbientModuleReference(r, 'vscode', decl, ctx));
  });

  it('a barrel that imports a module with a longer name is no way in to a shorter one', async () => {
    const decl = 'src/decl.ts';
    const ctx = bound(plainContext({
      getImportMappings: ((f: string) => {
        if (f === 'src/a.ts') return [{ localName: 'Other', exportedName: 'Other', source: './barrel', isDefault: false, isNamespace: false }];
        if (f === 'src/barrel.ts') return [{ localName: 'Extra', exportedName: 'Extra', source: 'x-extra', isDefault: false, isNamespace: false }];
        return [];
      }) as never,
      fileExists: ((f: string) => f === decl || f === 'src/barrel.ts') as never,
    }));
    const r = ref({ referenceName: 'Other.member', referenceKind: 'references', filePath: 'src/a.ts', language: 'typescript' });
    expect(reachesAmbientModuleReference(r, 'x', decl, ctx)).toBe(false);
    await checkedBound('reachesAmbientModule', () => reachesAmbientModule(r, 'x', decl, ctx), () => reachesAmbientModuleReference(r, 'x', decl, ctx));
  });

  it('a namespace is found behind the longest chain of re-exports the walk follows', async () => {
    const files: Record<string, string> = {
      'src/u.ts': "import * as ns from './barrel';\nlet v: ns.A.T;\n",
      'src/barrel.ts': "export * from './r1';\n",
      'src/r8.ts': 'namespace A {\n  export interface T {\n    x: number;\n  }\n}\nexport {};\n',
    };
    // barrel (depth 0), r1 … r7 re-export the next file, r8 (depth 8, the deepest the walk follows) declares A.
    for (let i = 1; i < 8; i++) files[`src/r${i}.ts`] = `export * from './r${i + 1}';\n`;
    const nodes = [{ id: 'i:T', kind: 'interface', name: 'T', qualifiedName: 'T', filePath: 'src/r8.ts', language: 'typescript', startLine: 2, endLine: 4, startColumn: 2, endColumn: 3 }];
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesByName: ((n: string) => nodes.filter((x) => x.name === n)) as never,
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getNodesByQualifiedName: ((q: string) => nodes.filter((x) => x.qualifiedName === q)) as never,
      getImportMappings: ((f: string) => (f === 'src/u.ts' ? [{ localName: 'ns', exportedName: '*', source: './barrel', isDefault: false, isNamespace: true }] : [])) as never,
      getReExports: ((f: string) => {
        const m = /export \* from '\.\/(\w+)'/.exec(files[f] ?? '');
        return m ? [{ kind: 'wildcard', source: `./${m[1]}`, exportedName: '*', originalName: '*' }] : [];
      }) as never,
    }));
    const r = ref({ referenceName: 'T', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 2, column: 'let v: ns.A.'.length });
    const got = await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(r, ctx), () => resolveTsQualifiedTypeRefReference(r, ctx));
    expect(got?.targetNodeId).toBe('i:T');
  }, 60_000);

  it('a namespace an import names is declared by the file whose name it is, not by one that starts alike', async () => {
    const files: Record<string, string> = {
      'src/decl.ts': 'namespace Abc {\n  export interface T {\n    x: number;\n  }\n}\nexport {};\n',
      'src/u.ts': "import * as ns from './decl';\nlet v: ns.A.T;\n",
    };
    const nodes = [{ id: 'i:T', kind: 'interface', name: 'T', qualifiedName: 'T', filePath: 'src/decl.ts', language: 'typescript', startLine: 3, endLine: 5, startColumn: 2, endColumn: 3 }];
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesByName: ((n: string) => nodes.filter((x) => x.name === n)) as never,
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getNodesByQualifiedName: ((q: string) => nodes.filter((x) => x.qualifiedName === q)) as never,
      getImportMappings: ((f: string) => (f === 'src/u.ts' ? [{ localName: 'ns', exportedName: '*', source: './decl', isDefault: false, isNamespace: true }] : [])) as never,
    }));
    const r = ref({ referenceName: 'T', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 2, column: 'let v: ns.A.'.length });
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(r, ctx), () => resolveTsQualifiedTypeRefReference(r, ctx));
    expect(resolveTsQualifiedTypeRefReference(r, ctx)).toBeUndefined();
  });

  it('a qualified type is read through the names written before it: a digit starts no name, an expression ends the chain', async () => {
    const files: Record<string, string> = { 'src/u.ts': 'let a: 1.T;\nlet b: f().A.T;\n' };
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
    }));
    const first = ref({ referenceName: 'T', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 1, column: 'let a: 1.'.length });
    const second = ref({ referenceName: 'T', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 2, column: 'let b: f().A.'.length });
    expect(resolveTsQualifiedTypeRefReference(first, ctx)).toBeUndefined();
    expect(resolveTsQualifiedTypeRefReference(second, ctx)).toBeUndefined();
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(first, ctx), () => resolveTsQualifiedTypeRefReference(first, ctx));
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(second, ctx), () => resolveTsQualifiedTypeRefReference(second, ctx));
  });

  it('a member of a global namespace is found in the namespace its whole qualifier names, and in no other', async () => {
    const decl = [
      'declare global {', '  namespace A {', '    namespace B {', '      interface T { x: number }', '    }', '  }',
      '  namespace Z {', '    interface W { y: number }', '  }', '}', 'export {};', '',
    ].join('\n');
    const line = 'export function f(a: A.B.T, b: A.T, c: A.W): void {}';
    const files: Record<string, string> = { 'src/g.d.ts': decl, 'src/u.ts': line + '\n' };
    const nodes = [
      { id: 'i:T', kind: 'interface', name: 'T', qualifiedName: 'T', filePath: 'src/g.d.ts', language: 'typescript', startLine: 4, endLine: 4, startColumn: 6, endColumn: 30 },
      { id: 'i:W', kind: 'interface', name: 'W', qualifiedName: 'W', filePath: 'src/g.d.ts', language: 'typescript', startLine: 8, endLine: 8, startColumn: 4, endColumn: 26 },
    ];
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesByName: ((n: string) => nodes.filter((x) => x.name === n)) as never,
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getNodesByQualifiedName: ((q: string) => nodes.filter((x) => x.qualifiedName === q)) as never,
    }));
    const at = (needle: string) => line.indexOf(needle);
    const whole = ref({ referenceName: 'T', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 1, column: at('A.B.T') + 4 });
    const startsAlike = ref({ referenceName: 'T', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 1, column: at('A.T') + 2 });
    const otherNamespace = ref({ referenceName: 'W', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 1, column: at('A.W') + 2 });
    expect(resolveTsQualifiedTypeRefReference(whole, ctx)).toMatchObject({ targetNodeId: 'i:T' });
    expect(resolveTsQualifiedTypeRefReference(startsAlike, ctx)).toBeNull();
    expect(resolveTsQualifiedTypeRefReference(otherNamespace, ctx)).toBeNull();
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(whole, ctx), () => resolveTsQualifiedTypeRefReference(whole, ctx));
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(startsAlike, ctx), () => resolveTsQualifiedTypeRefReference(startsAlike, ctx));
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(otherNamespace, ctx), () => resolveTsQualifiedTypeRefReference(otherNamespace, ctx));
  });

  it('a global namespace declared in a file that is no script or module names no member of a qualifier', async () => {
    const decl = 'declare global {\n  namespace Express {\n    interface User {\n      id: string;\n    }\n  }\n}\nexport {};\n';
    const line = 'let v: Express.User;';
    const files: Record<string, string> = { 'src/g.vue': decl, 'src/u.ts': line + '\n' };
    const nodes = [{ id: 'i:User', kind: 'interface', name: 'User', qualifiedName: 'User', filePath: 'src/g.vue', language: 'vue', startLine: 3, endLine: 5, startColumn: 4, endColumn: 6 }];
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesByName: ((n: string) => nodes.filter((x) => x.name === n)) as never,
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getNodesByQualifiedName: ((q: string) => nodes.filter((x) => x.qualifiedName === q)) as never,
    }));
    const r = ref({ referenceName: 'User', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 1, column: line.indexOf('User') });
    expect(resolveTsQualifiedTypeRefReference(r, ctx)).toBeNull();
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(r, ctx), () => resolveTsQualifiedTypeRefReference(r, ctx));
  });

  it('a global namespace declared in a test file is seen by a test that names it, and by no other file', async () => {
    const decl = 'declare global {\n  namespace Express {\n    interface User {\n      id: string;\n    }\n  }\n}\nexport {};\n';
    const line = 'export function f(a: Express.User): void {}';
    const files: Record<string, string> = { 'src/g.test.ts': decl, 'src/u.test.ts': line + '\n', 'src/v.ts': line + '\n' };
    const nodes = [{ id: 'i:User', kind: 'interface', name: 'User', qualifiedName: 'User', filePath: 'src/g.test.ts', language: 'typescript', startLine: 3, endLine: 5, startColumn: 4, endColumn: 6 }];
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesByName: ((n: string) => nodes.filter((x) => x.name === n)) as never,
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getNodesByQualifiedName: ((q: string) => nodes.filter((x) => x.qualifiedName === q)) as never,
    }));
    const column = line.indexOf('User');
    const fromTest = ref({ referenceName: 'User', referenceKind: 'references', filePath: 'src/u.test.ts', language: 'typescript', line: 1, column });
    const fromSource = ref({ referenceName: 'User', referenceKind: 'references', filePath: 'src/v.ts', language: 'typescript', line: 1, column });
    expect(resolveTsQualifiedTypeRefReference(fromTest, ctx)).toMatchObject({ targetNodeId: 'i:User' });
    expect(resolveTsQualifiedTypeRefReference(fromSource, ctx)).toBeNull();
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(fromTest, ctx), () => resolveTsQualifiedTypeRefReference(fromTest, ctx));
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(fromSource, ctx), () => resolveTsQualifiedTypeRefReference(fromSource, ctx));
  });

  it('a qualified type written in a file of another language names no member of a TypeScript namespace', async () => {
    const files: Record<string, string> = { 'src/u.ts': 'namespace Ns {\n  export interface T { x: number }\n}\nlet v: Ns.T;\n' };
    const nodes = [{ id: 'i:T', kind: 'interface', name: 'T', qualifiedName: 'T', filePath: 'src/u.ts', language: 'typescript', startLine: 2, endLine: 2, startColumn: 2, endColumn: 30 }];
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesByName: ((n: string) => nodes.filter((x) => x.name === n)) as never,
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getNodesByQualifiedName: ((q: string) => nodes.filter((x) => x.qualifiedName === q)) as never,
    }));
    const r = ref({ referenceName: 'T', referenceKind: 'references', filePath: 'src/u.ts', language: 'python', line: 4, column: 'let v: Ns.'.length });
    expect(resolveTsQualifiedTypeRefReference(r, ctx)).toBeUndefined();
    await gatedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(r, ctx), () => resolveTsQualifiedTypeRefReference(r, ctx));
  });

  it('a member of a namespace import is a type of the namespace the import names, through the names that follow', async () => {
    const { cg } = await indexed({
      // A class and a namespace of one name: the index holds a node for the class, not for the namespace.
      'src/m.ts': 'export class Inner {}\nexport namespace Inner {\n  export interface T {\n    x: number;\n  }\n}\n',
      'src/u.ts': "import * as ns from './m';\nlet v: ns.Inner.T;\n",
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const r = ref({ referenceName: 'T', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 2, column: 'let v: ns.Inner.'.length });
    const got = await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(r, real), () => resolveTsQualifiedTypeRefReference(r, real));
    expect(cg.getNode(got!.targetNodeId)?.kind).toBe('interface');
  }, 60_000);

  it('a member of a default import is a member of the class the module exports by default', async () => {
    const { cg } = await indexed({
      'src/m.ts': 'export default class Cls {\n  member(): number {\n    return 1;\n  }\n}\n',
      'src/u.ts': "import D from './m';\nlet v: D.member;\n",
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const r = ref({ referenceName: 'member', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 2, column: 'let v: D.'.length });
    const got = await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(r, real), () => resolveTsQualifiedTypeRefReference(r, real));
    expect(got).not.toBeNull();
    expect(cg.getNode(got!.targetNodeId)?.name).toBe('member');
  }, 60_000);

  it('a member of a default import of a module whose default class is unnamed is no member of a declaration of that module', async () => {
    const { cg } = await indexed({
      'src/m.ts': 'export default class {\n  member(): number {\n    return 1;\n  }\n}\n',
      'src/u.ts': "import D from './m';\nlet v: D.member;\n",
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const r = ref({ referenceName: 'member', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 2, column: 'let v: D.'.length });
    expect(resolveTsQualifiedTypeRefReference(r, real)).toBeUndefined();
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(r, real), () => resolveTsQualifiedTypeRefReference(r, real));
  }, 60_000);

  it('a default import binds the module\'s default export, never a namespace named as its export', async () => {
    const files: Record<string, string> = { 'src/m.ts': 'namespace Ns {\n  export interface T {\n    x: number;\n  }\n}\nexport {};\n', 'src/u.ts': "import D from './m';\nlet v: D.T;\n" };
    const nodes = [{ id: 'i:T', kind: 'interface', name: 'T', qualifiedName: 'T', filePath: 'src/m.ts', language: 'typescript', startLine: 2, endLine: 4, startColumn: 2, endColumn: 3 }];
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesByName: ((n: string) => nodes.filter((x) => x.name === n)) as never,
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getNodesByQualifiedName: ((q: string) => nodes.filter((x) => x.qualifiedName === q)) as never,
      // A default binding whose export name is a namespace of the module: the shape no extractor maps.
      getImportMappings: ((f: string) => (f === 'src/u.ts' ? [{ localName: 'D', exportedName: 'Ns', source: './m', isDefault: true, isNamespace: false }] : [])) as never,
    }));
    const r = ref({ referenceName: 'T', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 2, column: 'let v: D.'.length });
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(r, ctx), () => resolveTsQualifiedTypeRefReference(r, ctx));
    expect(resolveTsQualifiedTypeRefReference(r, ctx)).toBeUndefined();
  });

  it('a member of an unresolved import names nothing when no context answers for its package', async () => {
    const files: Record<string, string> = { 'src/u.ts': "import { Thing } from 'missing-pkg';\nlet v: Thing.T;\n" };
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: (() => false) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getImportMappings: ((f: string) => (f === 'src/u.ts' ? [{ localName: 'Thing', exportedName: 'Thing', source: 'missing-pkg', isDefault: false, isNamespace: false }] : [])) as never,
    }));
    const r = ref({ referenceName: 'T', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 2, column: 'let v: Thing.'.length });
    expect(resolveTsQualifiedTypeRefReference(r, ctx)).toBeUndefined();
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(r, ctx), () => resolveTsQualifiedTypeRefReference(r, ctx));
  });

  it('a default import of a CommonJS module names the member of the class the module assigns to module.exports', async () => {
    const { cg } = await indexed({
      'src/cjs.js': 'class Cls {\n  member() {\n    return 1;\n  }\n}\nmodule.exports = Cls;\n',
      'src/v.ts': "import D from './cjs';\nlet v: D.member;\n",
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const r = ref({ referenceName: 'member', referenceKind: 'references', filePath: 'src/v.ts', language: 'typescript', line: 2, column: 'let v: D.'.length });
    const got = await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(r, real), () => resolveTsQualifiedTypeRefReference(r, real));
    expect(cg.getNode(got!.targetNodeId)?.name).toBe('member');
  }, 60_000);

  it('a member of an import from an ambient module that lacks the name names nothing outside the repository', async () => {
    const files: Record<string, string> = {
      'src/types.d.ts': "declare module 'vscode-x' {\n  export const other: number;\n}\n",
      'src/u.ts': "import { Thing } from 'vscode-x';\nlet v: Thing.T;\n",
    };
    const nodes = [{ id: 'file:types', kind: 'file', name: 'types.d.ts', qualifiedName: 'src/types.d.ts', filePath: 'src/types.d.ts', language: 'typescript', startLine: 1, endLine: 3, startColumn: 0, endColumn: 0 }];
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getImportMappings: ((f: string) => (f === 'src/u.ts' ? [{ localName: 'Thing', exportedName: 'Thing', source: 'vscode-x', isDefault: false, isNamespace: false }] : [])) as never,
      isOutOfRepoImport: (() => true) as never,
    }));
    const r = ref({ referenceName: 'T', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 2, column: 'let v: Thing.'.length });
    expect(resolveTsQualifiedTypeRefReference(r, ctx)).toBeUndefined();
    await checkedBound('resolveTsQualifiedTypeRef', () => resolveTsQualifiedTypeRef(r, ctx), () => resolveTsQualifiedTypeRefReference(r, ctx));
  });

  it('a name imported under a local name is checked for the name the ambient module exports', async () => {
    const { cg } = await indexed({
      'src/types/pkg.d.ts': "declare module 'pkg' {\n  export const a: number;\n}\n",
      'src/u.ts': "import { a as b } from 'pkg';\nexport const z = b;\n",
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const r = ref({ referenceName: 'b', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript', line: 2, column: 10 });
    const got = await checkedBound('isBoundToOutOfRepoImport', () => isBoundToOutOfRepoImport(r, real), () => isBoundToOutOfRepoImportReference(r, real));
    expect(got).toBe(false);
  }, 60_000);

  it('an import of a package another nested workspace root owns is outside the workspace of this file', async () => {
    const ws = { byName: new Map([['pkg-b', 'packages/b']]), nestedRoots: ['apps/a'] };
    // The export name differs from the local one, so the binding's own export check is not the one that answers.
    const ctx = bound(plainContext({
      getImportMappings: ((f: string) => (f === 'apps/a/src/u.ts' ? [{ localName: 'Thing', exportedName: 'Y', source: 'pkg-b', isDefault: false, isNamespace: false }] : [])) as never,
      getWorkspacePackages: (() => ws) as never,
    }));
    const r = ref({ referenceName: 'Thing', referenceKind: 'references', filePath: 'apps/a/src/u.ts', language: 'typescript' });
    expect(isBoundToOutOfRepoImportReference(r, ctx)).toBe(true);
    await checkedBound('isBoundToOutOfRepoImport', () => isBoundToOutOfRepoImport(r, ctx), () => isBoundToOutOfRepoImportReference(r, ctx));
    expect(importBindingTailReference(r, ctx)).toBeUndefined();
    await checkedBound('importBindingTail', () => importBindingTail(r, ctx), () => importBindingTailReference(r, ctx));
  });

  it('a Rust name from the standard library is answered by the standard library, qualified or not', async () => {
    const { cg } = await indexed({
      'src/lib.rs': 'use std::collections::HashMap;\n\npub fn f() -> HashMap<u8, u8> {\n    HashMap::new()\n}\n',
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const bare = ref({ referenceName: 'HashMap', referenceKind: 'references', filePath: 'src/lib.rs', language: 'rust', line: 3, column: 10 });
    expect(isBoundToOutOfRepoImportReference(bare, real)).toBe(true);
    await checkedBound('isBoundToOutOfRepoImport', () => isBoundToOutOfRepoImport(bare, real), () => isBoundToOutOfRepoImportReference(bare, real));
    // A qualified name is answered by the gate before the reference reads the standard library.
    const qualified = ref({ referenceName: 'HashMap::new', referenceKind: 'calls', filePath: 'src/lib.rs', language: 'rust', line: 4, column: 4 });
    await gatedBound('isBoundToOutOfRepoImport', () => isBoundToOutOfRepoImport(qualified, real), () => isBoundToOutOfRepoImportReference(qualified, real));
  }, 60_000);

  it('a Python module of the project is one whose folder the project holds at any depth, and no other', async () => {
    const { cg } = await indexed({
      'src/a/x.py': 'VALUE = 1\n',
      'src/pkg/sub/mod.py': 'VALUE = 2\n',
      'app.py': 'from a.b.c import Thing\nfrom a.b.mod import Thing2\nfrom pkg.thing import Thing3\nfrom src.pkg.sub.thing import Thing4\n',
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    // `a.b.c` and `a.b.mod`: the folder `a` is held, `a/b` is not (a reference that cuts at its first dot or its first slash would read `a`).
    // `pkg.thing`: the folder `pkg` is held only above the nearest folder of `src/pkg/sub/mod.py`.
    // `src.pkg.sub.thing`: the folder `src/pkg/sub` is held as a whole path only.
    const names = ['Thing', 'Thing2', 'Thing3', 'Thing4'];
    const answers: Array<string | undefined> = [];
    for (const [i, name] of names.entries()) {
      const r = ref({ referenceName: name, referenceKind: 'references', filePath: 'app.py', language: 'python', line: i + 1, column: 0 });
      answers.push(await checkedBound('importBindingTail', () => importBindingTail(r, real), () => importBindingTailReference(r, real)));
    }
    expect(answers).toEqual([undefined, undefined, 'module:thing', 'module:thing']);
    void cg;
  }, 60_000);

  it('a Python module path is climbed above the project only by two dots and a slash, not by a folder starting with two dots', () => {
    expect(pythonModulePath('.mod', '..x/a.py')).toBe('..x/mod');
    expect(pythonModulePath('...mod', 'a/b.py')).toBeNull();
    expect(pythonModulePath('..mod', 'a/b.py')).toBe('mod');
  });

  it('the local type of a call receiver is found in the declared head, arrays, generics, unions and aliases', async () => {
    const { cg } = await indexed({
      'src/imp.ts': 'export class Imported {\n  m(): void {}\n}\nexport class Box<T> {\n  m(): void {}\n}\n',
      'src/ns.ts': 'export interface Type {\n  m(): void;\n}\n',
      'src/u.ts': [
        "import { Imported, Box } from './imp';",
        "import * as ns from './ns';",
        "import { Imported as Alias } from './imp';",
        'export function f(): void {',
        '  const xs: Imported[] = [];',
        '  xs.custom();',
        '  const one: Imported = make();',
        '  one.map();',
        '  const nsv = new ns.Type();',
        '  nsv.m();',
        '  const bx: Box<number> = make();',
        '  bx.m();',
        '  const un: Imported | null = null;',
        '  un.m();',
        '  const al: Alias = make();',
        '  al.m();',
        '}',
        '',
      ].join('\n'),
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const cases: Array<[string, number, string | null]> = [
      ['xs.custom', 6, 'module:imp'],
      ['one.map', 8, 'module:imp'],
      ['nsv.m', 10, 'module:ns'],
      ['bx.m', 12, 'module:imp'],
      ['un.m', 14, 'module:imp'],
      ['al.m', 16, 'module:imp'],
    ];
    for (const [name, line, want] of cases) {
      const r = ref({ referenceName: name, referenceKind: 'calls', filePath: 'src/u.ts', language: 'typescript', line, column: 2 });
      const got = await checkedBound('importBindingTail', () => importBindingTail(r, real), () => importBindingTailReference(r, real));
      expect(got, name).toBe(want);
    }
  }, 60_000);

  it('a bracketed annotation names its head: an array of a type cut at its angle brackets is the import of that type', async () => {
    const { cg } = await indexed({
      'src/items.ts': 'export const other = 1;\n',
      'src/use.ts': [
        "import { Item } from './items';",
        'export function use(list: Item<string>[]) {',
        '  list.frob();',
        '}',
        '',
      ].join('\n'),
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const r = ref({ referenceName: 'list.frob', referenceKind: 'calls', filePath: 'src/use.ts', language: 'typescript', line: 3, column: 2 });
    expect(importBindingTailReference(r, real)).toBe('module:items');
    await checkedBound('importBindingTail', () => importBindingTail(r, real), () => importBindingTailReference(r, real));
  }, 60_000);

  it('a bracketed annotation names its head: an array of a type cut at a blank is the import of that type', async () => {
    const { cg } = await indexed({
      'src/items.ts': 'export const other = 1;\n',
      'src/use.ts': [
        "import { Item } from './items';",
        'export function use(list: Item []) {',
        '  list.frob();',
        '}',
        '',
      ].join('\n'),
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const r = ref({ referenceName: 'list.frob', referenceKind: 'calls', filePath: 'src/use.ts', language: 'typescript', line: 3, column: 2 });
    expect(importBindingTailReference(r, real)).toBe('module:items');
    await checkedBound('importBindingTail', () => importBindingTail(r, real), () => importBindingTailReference(r, real));
  }, 60_000);

  it('a receiver typed through another file\'s callback signature, in a file whose name is only dots, is no import of the calling file', async () => {
    const { cg } = await indexed({
      'src/imp.ts': 'export class Imported {\n  m(): void {}\n}\n',
      'src/..ts': 'export function withEditor(text: string, callback: (editor: Imported) => void): void {}\n',
      'src/u.ts': [
        "import { Imported } from './imp';",
        "import { withEditor } from './..ts';",
        'const editor: Imported = make();',
        "withEditor('t', (editor) => {",
        '  editor.m();',
        '});',
        '',
      ].join('\n'),
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const r = ref({ referenceName: 'editor.m', referenceKind: 'calls', filePath: 'src/u.ts', language: 'typescript', line: 5, column: 2 });
    expect(importBindingTailReference(r, real)).toBeUndefined();
    await checkedBound('importBindingTail', () => importBindingTail(r, real), () => importBindingTailReference(r, real));
  }, 60_000);

  it('a receiver typed by a declaration the attempt read is looked for in the context it was read in', async () => {
    const mapping = [{ localName: 'Imported', exportedName: 'Imported', source: './imp', isDefault: false, isNamespace: false }];
    const plain = bound(plainContext({ readFile: (() => 'const other = 1;\nxs.m();\n') as never, getImportMappings: (() => mapping) as never }));
    const typed = bound(plainContext({ readFile: (() => 'const xs: Imported = make();\nxs.m();\n') as never, getImportMappings: (() => mapping) as never }));
    const r = ref({ referenceName: 'xs.m', referenceKind: 'calls', filePath: 'src/u.ts', language: 'typescript', line: 2, column: 0 });
    expect(importBindingTailReference(r, plain, typed)).toBeUndefined();
    await checkedBound('importBindingTail', () => importBindingTail(r, plain, typed), () => importBindingTailReference(r, plain, typed));
  });

  it('a binding of a local name is the first of the name\'s imports', async () => {
    const mappings = [
      { localName: 'N', exportedName: 'default', source: './one', isDefault: true, isNamespace: false },
      { localName: 'N', exportedName: 'Q', source: './two', isDefault: false, isNamespace: false },
    ];
    const ctx = bound(plainContext({ getImportMappings: (() => mappings) as never }));
    const r = ref({ referenceName: 'N', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript' });
    expect(importBindingTailReference(r, ctx)).toBe('module:one');
    await checkedBound('importBindingTail', () => importBindingTail(r, ctx), () => importBindingTailReference(r, ctx));
  });

  it('an import reference names the binding of its whole path, and a member reference names its receiver', async () => {
    const mapping = [{ localName: 'a', exportedName: 'a', source: './a', isDefault: false, isNamespace: false }];
    const ctx = bound(plainContext({ getImportMappings: (() => mapping) as never }));
    const imported = ref({ referenceName: 'a.b', referenceKind: 'imports', filePath: 'src/u.ts', language: 'typescript' });
    // Both forms are refused by the gate, which answers as the reference does: no crossing.
    expect(importBindingTailReference(imported, ctx)).toBeUndefined();
    await gatedBound('importBindingTail', () => importBindingTail(imported, ctx), () => importBindingTailReference(imported, ctx));
    const chain = ref({ referenceName: 'x.a.b', referenceKind: 'calls', filePath: 'src/u.ts', language: 'typescript' });
    expect(importBindingTailReference(chain, ctx)).toBeUndefined();
    await gatedBound('importBindingTail', () => importBindingTail(chain, ctx), () => importBindingTailReference(chain, ctx));
  });

  it('an alias prefix is matched at the start of a specifier only', async () => {
    const mapping = [{ localName: 'Thing', exportedName: 'Y', source: 'pkg/@/x', isDefault: false, isNamespace: false }];
    const ctx = bound(plainContext({
      getImportMappings: (() => mapping) as never,
      getNearestAliases: (() => ({ baseUrl: '/p', declaresBaseUrl: false, patterns: [{ prefix: '@/', suffix: '', hasWildcard: false, replacements: ['src/'] }] })) as never,
    }));
    const r = ref({ referenceName: 'Thing', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript' });
    expect(importBindingTailReference(r, ctx)).toBeUndefined();
    await checkedBound('importBindingTail', () => importBindingTail(r, ctx), () => importBindingTailReference(r, ctx));
  });

  it('a default binding and a namespace binding are checked for an export of their own name', async () => {
    const files: Record<string, string> = { 'src/m.ts': 'export class D {}\nexport const ns = 1;\n' };
    const nodes = [
      { id: 'c:D', kind: 'class', name: 'D', qualifiedName: 'D', filePath: 'src/m.ts', language: 'typescript', startLine: 1, endLine: 1, startColumn: 0, endColumn: 14, isExported: true },
      { id: 'v:ns', kind: 'constant', name: 'ns', qualifiedName: 'ns', filePath: 'src/m.ts', language: 'typescript', startLine: 2, endLine: 2, startColumn: 0, endColumn: 18, isExported: true },
    ];
    const mappings = [
      { localName: 'D', exportedName: 'D', source: './m', isDefault: true, isNamespace: false },
      { localName: 'ns', exportedName: 'ns', source: './m', isDefault: false, isNamespace: true },
    ];
    const ctx = bound(plainContext({
      readFile: ((f: string) => files[f] ?? null) as never,
      fileExists: ((f: string) => f in files) as never,
      getAllFiles: (() => Object.keys(files)) as never,
      getNodesByName: ((n: string) => nodes.filter((x) => x.name === n)) as never,
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getNodesByQualifiedName: ((q: string) => nodes.filter((x) => x.qualifiedName === q)) as never,
      getImportMappings: ((f: string) => (f === 'src/u.ts' ? mappings : [])) as never,
    }));
    const asDefault = ref({ referenceName: 'D', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript' });
    const asNamespace = ref({ referenceName: 'ns', referenceKind: 'references', filePath: 'src/u.ts', language: 'typescript' });
    expect(importBindingTailReference(asDefault, ctx)).toBe('module:m');
    expect(importBindingTailReference(asNamespace, ctx)).toBe('module:m');
    await checkedBound('importBindingTail', () => importBindingTail(asDefault, ctx), () => importBindingTailReference(asDefault, ctx));
    await checkedBound('importBindingTail', () => importBindingTail(asNamespace, ctx), () => importBindingTailReference(asNamespace, ctx));
  });

  it('the default export of a module is its default declaration', async () => {
    const { cg } = await indexed({ 'src/m.ts': 'export default class Cls {\n  run(): number {\n    return 1;\n  }\n}\n' });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const got = await checkedBound('moduleDefaultExport', () => moduleDefaultExport('src/m.ts', 'typescript', real), () => moduleDefaultExportReference('src/m.ts', 'typescript', real));
    expect(got?.name).toBe('Cls');
  }, 60_000);

  it('a PHP function of the qualified name is no class a static call names', async () => {
    const { cg } = await indexed({
      'app/helpers.php': '<?php\nnamespace App;\nfunction Helper() {\n    return 1;\n}\n',
      'app/Caller.php': '<?php\nnamespace App;\nclass Caller {\n    public function run() {\n        return \\App\\Helper::go();\n    }\n}\n',
    });
    const real = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
    const r = ref({ referenceName: '\\App\\Helper.go', referenceKind: 'calls', filePath: 'app/Caller.php', language: 'php', line: 4, column: 15 });
    expect(resolvePhpQualifiedClassRefReference(r, real)).toBeNull();
    await checkedBound('resolvePhpQualifiedClassRef', () => resolvePhpQualifiedClassRef(r, real), () => resolvePhpQualifiedClassRefReference(r, real));
  }, 60_000);

  it('the namespace a PHP type is written in is read by its qualified name, not by its short one', async () => {
    const nodes = [
      { id: 'ns:A', kind: 'namespace', name: 'B', qualifiedName: 'A\\B', filePath: 'src/u.php', language: 'php', startLine: 1, endLine: 9, startColumn: 0, endColumn: 0 },
      { id: 'c:C', kind: 'class', name: 'C', qualifiedName: 'A\\B\\Sub::C', filePath: 'src/c.php', language: 'php', startLine: 1, endLine: 2, startColumn: 0, endColumn: 0 },
    ];
    const ctx = bound(plainContext({
      getNodesInFile: ((f: string) => nodes.filter((x) => x.filePath === f)) as never,
      getNodesByQualifiedName: ((q: string) => nodes.filter((x) => x.qualifiedName === q)) as never,
    }));
    const r = ref({ referenceName: 'Sub\\C', referenceKind: 'references', filePath: 'src/u.php', language: 'php', line: 3, column: 0 });
    expect(resolvePhpQualifiedClassRefReference(r, ctx)).toMatchObject({ targetNodeId: 'c:C' });
    await checkedBound('resolvePhpQualifiedClassRef', () => resolvePhpQualifiedClassRef(r, ctx), () => resolvePhpQualifiedClassRefReference(r, ctx));
  });
});

// ---------------------------------------------------------------------------
// The memos.

run("the rest of the import resolver: the memos live as the reference's", () => {
  it('a file edited and synced on one resolver: the second answer is the edited file\'s', async () => {
    const { cg, root } = await indexed(TS_IMPORTS, { mode: 'on' });
    const resolver = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver;
    const ask = () => withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'on' }, async () => moduleDefaultExport('src/defaults/x.ts', 'typescript', resolver.context)?.name);
    expect(await ask()).toBe('A');
    expect(await ask()).toBe('A');
    fs.writeFileSync(path.join(root, 'src/defaults/x.ts'), 'export class A { run(): number { return 1; } }\nexport class B { run(): number { return 2; } }\nexport default B;\n');
    await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'on', CODEGRAPH_NO_PARALLEL_RESOLVE: '1' }, () => cg.sync());
    expect(await ask()).toBe('B');
    expect(moduleDefaultExportReference('src/defaults/x.ts', 'typescript', resolver.context)?.name).toBe('B');
  }, 60_000);

  it("a run that defers drops the view's memos; the next call builds them again and answers as before", async () => {
    const files = { ...PYTHON, 'src/app/sub/uses.py': 'from fastapi import FastAPI\n\ndef go():\n    FastAPI()\n', 'fastapi/applications.py': 'class FastAPI:\n    pass\n' };
    const { cg } = await indexed(files, { mode: 'on' });
    const resolver = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver;
    const context = resolver.context;
    const session = kernelSessionIdOf(context);
    const r = ref({ referenceName: 'FastAPI', referenceKind: 'calls', filePath: 'src/app/sub/uses.py', language: 'python', line: 4, column: 4 });
    // A file whose mapping the kernel cannot hold (a lone surrogate): its run defers mid-way.
    const odd = ref({ referenceName: 'Odd', referenceKind: 'calls', filePath: 'src/odd.py', language: 'python', line: 1, column: 0 });
    const own = context.getImportMappings.bind(context);
    const deferOnce = () => {
      context.getImportMappings = ((f: string, l: string) => (f === 'src/odd.py' ? [{ localName: 'Odd', exportedName: 'Odd\ud800', source: 'x\ud800', isDefault: false, isNamespace: false }] : own(f, l))) as never;
      try {
        return importBindingTail({ ...odd }, context, context);
      } finally {
        context.getImportMappings = own as never;
      }
    };
    for (const mode of ['on', 'check']) {
      await withEnv({ CODEGRAPH_KERNEL_RESOLVE: mode }, async () => {
        resetKernelRouteCounts();
        expect(importBindingTail({ ...r }, context, context)).toBe('module:fastapi');
        expect(kernel!.debugResolveViaMemoSize!(session)[1]).toBeGreaterThan(0);
        deferOnce();
        expect(kernelDeferralReasons().importBindingTail, mode).toBeDefined();
        // The view's memos went with the run that deferred.
        expect(kernel!.debugResolveViaMemoSize!(session)).toEqual([0, 0]);
        // Asked again: built again, the same answer.
        expect(importBindingTail({ ...r }, context, context)).toBe('module:fastapi');
        expect(kernel!.debugResolveViaMemoSize!(session)[1]).toBeGreaterThan(0);
        const c = kernelRouteCounts().importBindingTail!;
        expect(c.differences + c.gateViolations).toBe(0);
        expect(c.answered).toBe(2);
        expect(c.deferred).toBe(1);
      });
    }
  }, 60_000);

  it("a project folder added and synced: Python's binding tail reads the new folders (projectFolderSuffixes)", async () => {
    const files = { ...PYTHON, 'src/app/sub/uses.py': 'from fastapi import FastAPI\n\ndef go():\n    FastAPI()\n' };
    const { cg, root } = await indexed(files, { mode: 'on' });
    const resolver = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver;
    const r = ref({ referenceName: 'FastAPI', referenceKind: 'calls', filePath: 'src/app/sub/uses.py', language: 'python', line: 4, column: 4 });
    const ask = () => withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'on' }, async () => importBindingTail({ ...r }, resolver.context));
    expect(await ask()).toBeUndefined();
    fs.mkdirSync(path.join(root, 'fastapi'), { recursive: true });
    fs.writeFileSync(path.join(root, 'fastapi/applications.py'), 'class FastAPI:\n    pass\n');
    await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'on', CODEGRAPH_NO_PARALLEL_RESOLVE: '1' }, () => cg.sync());
    const after = await ask();
    expect(after).toBe(importBindingTailReference({ ...r }, resolver.context));
    expect(after).toBe('module:fastapi');
  }, 60_000);
});

// ---------------------------------------------------------------------------
// The hand-written readers, each against the reference's own.

/** Every text of up to `n` tokens of `vocab`, each gap nothing or one of `gaps`. */
function* texts(vocab: string[], n: number, gaps: string[]): Generator<string> {
  function* go(prefix: string, k: number): Generator<string> {
    yield prefix;
    if (k === 0) return;
    for (const t of vocab) for (const g of prefix === '' ? [''] : ['', ...gaps]) yield* go(prefix + g + t, k - 1);
  }
  yield* go('', n);
}

const step = (name: string, text: string, arg = ''): unknown => JSON.parse(kernel!.debugResolveStep!(name, text, arg));

run('the rest of the import resolver: the readers of a text, against the reference\'s own', () => {
  const ir = reach('resolution/import-resolver.js', ['IDENTIFIER', 'MEMBER_RECEIVER', 'TS_JS_FILE', 'pythonModulePath']);
  const nm = reach('resolution/name-matcher.js', ['isInPythonModulePath', 'arrayElementType']);
  const tail = require('../dist/db/reference-tail.js') as { moduleTail: (p: string) => string; moduleReferenceKeys: (p: string) => string[] };
  const src = fs.readFileSync(path.join(__dirname, '..', 'dist', 'resolution', 'import-resolver.js'), 'utf8');
  /** A regular-expression literal of the compiled reference, every occurrence the same text. */
  const literal = (needle: string): RegExp => {
    expect(src.includes(needle), needle).toBe(true);
    return new Function(`return ${needle};`)() as RegExp;
  };
  const PHP_STATIC = literal('/^(\\w+)\\.(\\w+)$/');
  const PHP_NEW = literal('/^\\(\\s*new\\s/i');
  const PHP_CALL = literal('/^(.*\\\\[^\\\\.:]+)(?:\\.|::)(\\w+)$/');
  const GAPS = [' ', '\n', '\r\n', '\t', '\u2028', '\u2029'];
  const check = (name: string, vocab: string[], n: number, want: (t: string) => unknown, arg = '', extra: string[] = [], gaps = GAPS) => {
    let count = 0;
    for (const t of [...texts(vocab, n, gaps), ...extra]) {
      const got = step(name, t, arg);
      const w = want(t);
      if (JSON.stringify(got) !== JSON.stringify(w)) expect({ text: t, got }, name).toEqual({ text: t, got: w });
      count++;
    }
    return count;
  };
  it('IDENTIFIER, MEMBER_RECEIVER, TS_JS_FILE', () => {
    expect(check('restIdentifier', ['a', 'Z', '_', '$', '1', '.', 'é', '-'], 3, (t) => ir.IDENTIFIER.test(t))).toBeGreaterThan(1000);
    expect(check('restMemberReceiver', ['a', '$', '1', '.', '_', 'é'], 3, (t) => ir.MEMBER_RECEIVER.exec(t)?.[1] ?? null)).toBeGreaterThan(1000);
    expect(check('restTsJsFile', ['.', 't', 'T', 's', 'S', 'x', 'X', 'j', 'c', 'm', 'M', 'a', '/'], 3, (t) => ir.TS_JS_FILE.test(t), '', ['a.d.ts', 'a.mts', 'a.cjsx', 'a.tsxx', 'x/y.JSX'])).toBeGreaterThan(1000);
  });
  it('isModuleBindingName, isJsFamilyFile, isLuaRequireRef and the gates of the routed functions', () => {
    const own = require('../dist/resolution/import-resolver.js') as Record<string, (x: unknown) => boolean>;
    expect(check('restModuleBindingName', ['a', '$', '1', '_', '.', 'é'], 3, (t) => own.isModuleBindingName!(t))).toBeGreaterThan(500);
    expect(check('restJsFamilyFile', ['.', 'j', 't', 's', 'x', 'c', 'm', 'a', 'S'], 3, (t) => own.isJsFamilyFile!(t), '', ['a.mjs', 'a.cjs', 'a.mts', 'a.cts', 'a.jsx', 'a.tsx', 'a.MJS', 'a.ts.x'])).toBeGreaterThan(1000);
    const kinds = ['imports', 'calls', 'references'];
    for (const language of ['lua', 'luau', 'python', 'typescript']) {
      for (const kind of kinds) {
        const r = { fromNodeId: '', referenceName: 'x', referenceKind: kind, line: 1, column: 0, filePath: 'a', language };
        expect(step('restLuaRequireRef', JSON.stringify(r))).toBe(own.isLuaRequireRef!(r));
      }
    }
  });
  it('arrayElementType, the PHP patterns', () => {
    expect(check('restArrayElementType', ['a', '[', ']', ' ', '\n', ' ', '\t'], 3, (t) => nm.arrayElementType(t) ?? null, '', ['Item[]', 'A<B>[]', ' [ ]', 'a\n[]', 'x[][]'])).toBeGreaterThan(1000);
    expect(check('restPhpStaticCall', ['a', '1', '_', '.', ':', 'é', '$'], 3, (t) => { const m = PHP_STATIC.exec(t); return m ? [m[1], m[2]] : null; })).toBeGreaterThan(1000);
    expect(check('restPhpNewReceiver', ['(', 'new', 'NEW', 'nEw', ' ', '\t', ' ', 'x', '\n'], 3, (t) => PHP_NEW.test(t))).toBeGreaterThan(1000);
    expect(check('restPhpClassCall', ['a', '\\', '.', ':', '::', 'b1', '\n', ' ', 'é', '_'], 5, (t) => { const m = PHP_CALL.exec(t); return m ? [m[1], m[2]] : null; }, '', ['Field\\FirstName.make', '\\A\\B::c', 'a\nb\\C.d', 'a\\b\nc.d'], [])).toBeGreaterThan(1000);
  });
  it('moduleTail, moduleReferenceKeys, pythonModulePath, isInPythonModulePath', () => {
    expect(check('restModuleTail', ['a', '.', '/', 'b.c', '..'], 3, (t) => tail.moduleTail(t), '', ['a/b/__init__.py', 'src/pkg/mod/x.py', 'a/b/c/index.ts', 'x/../y/z.d.ts'])).toBeGreaterThan(500);
    // Paths of three folders and more, where a package's `__init__.py` adds the folder above it.
    const deep = ['a/b/__init__.py', 'x/a/b/__init__.py', 'pkg/sub/__init__.py', 'a/a/__init__.py', 'src/pkg/mod/__init__.py', 'src/pkg/mod/x.py', 'a/b/c/index.ts', 'b/__init__.py'];
    expect(check('restModuleReferenceKeys', ['a', '/', '__init__.py', '.ts', 'b'], 3, (t) => tail.moduleReferenceKeys(t), '', deep)).toBeGreaterThan(500);
    for (const from of ['x.py', 'app/sub/views.py', '', 'a/b/c/d.py', '../x.py']) {
      expect(check('restPythonModulePath', ['.', 'a', '..', 'b.c'], 3, (t) => ir.pythonModulePath(t, from), from)).toBeGreaterThan(100);
    }
    for (const dotted of ['helpers.base', 'a', 'a.b', '', 'x.']) {
      expect(check('restInPythonModulePath', ['a', '/', 'b', '.py', '.pyi', 'helpers', 'base'], 3, (t) => nm.isInPythonModulePath(t, dotted), dotted)).toBeGreaterThan(100);
    }
  });
  it('SHA-1 against Node\'s: every length from 0 to 300 bytes, and megabytes', () => {
    let n = 0;
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
    for (let len = 0; len <= 300; len++) {
      for (let k = 0; k < 12; k++) {
        const b = Buffer.alloc(len);
        for (let i = 0; i < len; i++) b[i] = Math.floor(rnd() * 256);
        expect(kernel!.debugResolveStep!('restSha1Hex', b.toString('hex'), ''), `${len}`).toBe(crypto.createHash('sha1').update(b).digest('hex'));
        n++;
      }
    }
    for (const mb of [1, 3]) {
      const b = Buffer.alloc(mb * 1024 * 1024 + 17);
      for (let i = 0; i < b.length; i++) b[i] = (i * 31 + 7) & 0xff;
      expect(kernel!.debugResolveStep!('restSha1Hex', b.toString('hex'), '')).toBe(crypto.createHash('sha1').update(b).digest('hex'));
    }
    expect(n).toBe(301 * 12);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Time: a file of many references, linear.

/** Milliseconds for a growth shape of size `n` through the port on data, the least of `tries`. */
function timeShape(shape: string, n: number, tries: number): number {
  const { model, calls } = SHAPES[shape]!(n);
  const ctx = JSON.stringify(model);
  const text = JSON.stringify(calls);
  let best = Infinity;
  for (let k = 0; k < tries; k++) best = Math.min(best, kernel!.debugResolveRestTime!(ctx, text)[0]!);
  return best;
}

/** Milliseconds for the qualifier walk over a line of `n` dotted names (`a.a.….a.X`), the least of `tries`. */
function timeQualifier(n: number, tries: number): number {
  const line = 'a.'.repeat(n) + 'X';
  const arg = JSON.stringify(['X', line.length - 1]);
  let best = Infinity;
  for (let k = 0; k < tries; k++) {
    const t0 = process.hrtime.bigint();
    kernel!.debugResolveStep!('restTypeQualifier', line, arg);
    best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return best;
}

/**
 * Three sizes, x4 apart: linear is 4 between neighbours and the bound is 8. At or over it, that size and
 * the one before are measured again, five times a round for up to three rounds, and the least kept: a busy
 * machine slows a measurement for a while, a quadratic reading every time.
 */
function holdsLinear(sizes: number[], time: (n: number, tries: number) => number): number[] {
  let t = sizes.map((n) => time(n, 1));
  for (let i = 1; i < sizes.length; i++) {
    for (let round = 0; round < 3 && t[i]! / Math.max(t[i - 1]!, 0.5) >= 8; round++) {
      t = t.map((x, k) => (k === i || k === i - 1 ? Math.min(x, time(sizes[k]!, 5)) : x));
    }
    expect(t[i]! / Math.max(t[i - 1]!, 0.5), `${sizes[i]} against ${sizes[i - 1]}: ${t.map((x) => x.toFixed(1)).join(' / ')} ms`).toBeLessThan(8);
  }
  return t;
}

run('the rest of the import resolver: time', () => {
  it('a file of many references costs the port time in proportion (a slow reading is measured again; a quadratic one fails)', () => {
    const t = holdsLinear([5_000, 20_000, 80_000], (n, tries) => timeShape('out-of-repo bindings, one file', n, tries));
    // About 10 ms at 80,000 here: the bound is far above twenty times that.
    expect(t[2]).toBeLessThan(3_000);
  }, 60_000);

  it("PHP's alias lookup: a file of thousands of `use` statements, each asked once (the lower-cased index, built once a list)", () => {
    const t = holdsLinear([1_000, 4_000, 16_000], (n, tries) => timeShape('PHP: N use statements', n, tries));
    // About 22 ms at 16,000 here.
    expect(t[2]).toBeLessThan(3_000);
  }, 60_000);

  it('the qualifier walk: a line of many dotted names (each name pushed, the list turned once)', () => {
    const t = holdsLinear([2_500, 10_000, 40_000], timeQualifier);
    expect(t[2]).toBeLessThan(3_000);
  }, 60_000);
});

