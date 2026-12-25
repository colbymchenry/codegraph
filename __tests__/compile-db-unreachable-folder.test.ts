/**
 * A build folder the user may not enter holds no compile database.
 *
 * An `#include` that names nothing beside its file sends the resolver to the
 * project's `compile_commands.json`, looked for at the root and in `build`,
 * `cmake-build-debug`, `cmake-build-release` and `out`. When one of those
 * folders could not be entered (a build run as root in a container leaves such
 * a folder), looking inside it threw, and `init` and every later `sync` ended
 * with "EACCES: permission denied, stat '…/build/compile_commands.json'", even
 * with the folder empty. On Windows it took a folder with access denied and a
 * database in it, and the error was EPERM. A `compile_commands.json` that links
 * to itself failed the same way, as did such a build folder outside Windows.
 *
 * Each case compares the whole graph with that of the same project without the
 * folder, or without the link.
 */
import { afterEach, describe, expect, it, type TestContext } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { NODE_RUNTIME_FLAGS, WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');
const posix = process.platform !== 'win32';
// Root enters any folder, and Windows has no mode bits that close one.
const canCloseFolder = posix && process.getuid?.() !== 0;

type Files = Record<string, string>;

const FILES: Files = {
  'include/shape.h': 'int area(int side);\n',
  'other/shape.h': 'int other_area(int side);\n',
  // One header no folder of the project holds, one the usual include folders hold.
  'native/addon.cc': '#include <node.h>\n#include "shape.h"\nint area(int side) { return side * side; }\nint twice(int side) { return area(side) + area(side); }\n',
  'app/lib.ts': 'export function helper(): number { return 1; }\n',
  'app/main.ts': "import { helper } from './lib';\nexport function run(): number { return helper(); }\n",
};

/** What the sync finds: another header it can't place, and a call to link. */
const ADDED: Files = {
  'native/more.cc': '#include <boost/any.hpp>\n#include "shape.h"\nint thrice(int side) { return 3 * area(side); }\n',
  'app/more.ts': "import { helper } from './lib';\nexport function again(): number { return helper(); }\n",
};

const FOLDERS = ['build', 'cmake-build-debug', 'cmake-build-release', 'out'];

const roots: string[] = [];
const closed: string[] = [];
const denied: string[] = [];
const graphs: CodeGraph[] = [];

afterEach(() => {
  // Permissions first, and each list emptied as it is read: whatever fails
  // after that, no folder is left that can't be deleted, and the next case
  // starts clean.
  for (const dir of closed.splice(0)) if (fs.existsSync(dir)) fs.chmodSync(dir, 0o755);
  for (const dir of denied.splice(0)) icacls(dir, '/remove:d', EVERYONE);
  try {
    for (const graph of graphs.splice(0)) graph.close();
  } finally {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  }
});

/** The Everyone group, by the id it has whatever language Windows is in. */
const EVERYONE = '*S-1-1-0';
const icacls = (...args: string[]): void => { execFileSync('icacls', args, { stdio: 'ignore' }); };

function write(root: string, files: Files): void {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

function project(files: Files = FILES): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-closed-build-'));
  roots.push(root);
  write(root, files);
  return root;
}

/** Make `folder` one the user may not enter, with what it holds. */
function close(root: string, folder: string, mode = 0): void {
  const dir = path.join(root, folder);
  fs.mkdirSync(dir, { recursive: true });
  closed.push(dir);
  fs.chmodSync(dir, mode);
  // The premise: without it, a pass would say nothing.
  expect(() => fs.statSync(path.join(dir, 'compile_commands.json'), { throwIfNoEntry: false })).toThrow(/EACCES/);
}

const compileDb = (root: string, dir: string): string =>
  JSON.stringify([{ directory: root, file: 'native/addon.cc', command: `c++ -I${dir} -c native/addon.cc` }]);

async function index(root: string): Promise<CodeGraph> {
  const graph = await CodeGraph.init(root, { index: true });
  graphs.push(graph);
  return graph;
}

/** Every node, edge and unresolved reference of the index on disk. */
function graphOf(root: string): { nodes: string[]; edges: string[]; refs: string[] } {
  const db = DatabaseConnection.open(getDatabasePath(root));
  try {
    const rows = (sql: string): string[] =>
      (db.getDb().prepare(sql).all() as Array<Record<string, unknown>>).map((row) => JSON.stringify(row)).sort();
    return {
      nodes: rows('SELECT id, kind, name, qualified_name, file_path, language, start_line, end_line, start_column, end_column, signature FROM nodes'),
      edges: rows('SELECT source, target, kind, metadata, line, col, provenance FROM edges'),
      refs: rows('SELECT from_node_id, reference_name, reference_kind, line, col, file_path, status, name_tail FROM unresolved_refs'),
    };
  } finally {
    db.close();
  }
}

/** The header the `"shape.h"` of the C++ file lands in. */
function shapeHeader(graph: CodeGraph): string[] {
  return graph.getNodesInFile('native/addon.cc').filter((n) => n.kind === 'file')
    .flatMap((n) => graph.getOutgoingEdges(n.id))
    .filter((e) => e.kind === 'imports')
    .map((e) => graph.getNode(e.target)!.filePath)
    .filter((file) => file.endsWith('shape.h'));
}

function cli(...args: string[]): { status: number | null; output: string } {
  const run = spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, ...NODE_RUNTIME_FLAGS, BIN, ...args], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1', CODEGRAPH_DEBUG: '', NO_COLOR: '1', CI: '1' },
  });
  return { status: run.status, output: run.stdout + run.stderr };
}

describe('a compile database that can\'t be looked at is not there', () => {
  describe.runIf(canCloseFolder)('in a build folder the user may not enter', () => {
    /** What a run printed, less the two things that differ between any two runs: the folder and the time taken. */
    const said = (root: string, output: string): string =>
      output.split(root).join('<project>').split(path.basename(root)).join('<name>').replace(/\d+(?:\.\d+)?\s?m?s\b/g, '<time>');

    /** Run one command on both projects: it succeeds, prints the same and leaves the same graph. */
    function expectAlike(plain: string, shut: string, ...args: string[]): void {
      const want = cli(...args, plain);
      const got = cli(...args, shut);
      expect(want.status, want.output).toBe(0);
      expect(got.status, got.output).toBe(0);
      expect(said(shut, got.output)).toBe(said(plain, want.output));
      expect(graphOf(shut)).toEqual(graphOf(plain));
    }

    it('codegraph init, then sync, succeed and print what they always print', () => {
      const plain = project();
      const shut = project();
      close(shut, 'build');
      expectAlike(plain, shut, 'init', '-i', '-y');
      for (const root of [plain, shut]) write(root, ADDED);
      expectAlike(plain, shut, 'sync');
    }, 120_000);

    it('so does the sync of an index built before the folder was there', () => {
      const plain = project();
      const shut = project();
      expectAlike(plain, shut, 'init', '-i', '-y');
      close(shut, 'build');
      for (const root of [plain, shut]) write(root, ADDED);
      expectAlike(plain, shut, 'sync');
    }, 120_000);

    it.each(FOLDERS)('%s: an index and a later sync build the graph of the project without it', async (folder) => {
      const plain = project();
      const shut = project();
      close(shut, folder);
      const want = await index(plain);
      const got = await index(shut);
      expect(shapeHeader(got)).toEqual(['include/shape.h']);
      expect(graphOf(shut)).toEqual(graphOf(plain));

      for (const root of [plain, shut]) write(root, ADDED);
      await want.sync();
      await got.sync();
      expect(graphOf(shut)).toEqual(graphOf(plain));
      expect(graphOf(shut).nodes.some((node) => node.includes('"thrice"'))).toBe(true);
    }, 120_000);

    it('a folder that can be listed but not entered is the same', async () => {
      const plain = project();
      const shut = project();
      write(shut, { 'build/compile_commands.json': compileDb(shut, 'other') });
      close(shut, 'build', 0o444);
      await index(plain);
      await index(shut);
      expect(graphOf(shut)).toEqual(graphOf(plain));
    }, 120_000);

    it('the next candidate is still read', async () => {
      const root = project();
      write(root, { 'out/compile_commands.json': compileDb(root, 'other') });
      close(root, 'build');
      expect(shapeHeader(await index(root))).toEqual(['other/shape.h']);
    }, 120_000);

    it('a sync follows a folder that closes, and one that opens again', async () => {
      const root = project();
      write(root, { 'build/compile_commands.json': compileDb(root, 'other') });
      const graph = await index(root);
      expect(shapeHeader(graph)).toEqual(['other/shape.h']);

      close(root, 'build');
      await graph.sync();
      expect(shapeHeader(graph)).toEqual(['include/shape.h']);

      fs.chmodSync(path.join(root, 'build'), 0o755);
      await graph.sync();
      expect(shapeHeader(graph)).toEqual(['other/shape.h']);
    }, 120_000);
  });

  /**
   * Compare a project with the same one after `spoil` has put something in it
   * that can't be looked at: the index, then a sync.
   */
  async function expectIgnored(spoil: (root: string) => void): Promise<void> {
    const plain = project();
    const spoiled = project();
    spoil(spoiled);
    const want = await index(plain);
    const got = await index(spoiled);
    expect(graphOf(spoiled)).toEqual(graphOf(plain));

    for (const root of [plain, spoiled]) write(root, ADDED);
    await want.sync();
    await got.sync();
    expect(graphOf(spoiled)).toEqual(graphOf(plain));
  }

  it.runIf(!posix)('in a build folder Windows denies access to', async (ctx: TestContext) => {
    await expectIgnored((root) => {
      write(root, { 'build/compile_commands.json': compileDb(root, 'other') });
      const dir = path.join(root, 'build');
      denied.push(dir);
      icacls(dir, '/deny', `${EVERYONE}:(OI)(CI)(F)`);
      // A process with the right to back up files reads past the denial, and there is nothing to test.
      let refused = false;
      try { fs.statSync(path.join(dir, 'compile_commands.json')); } catch { refused = true; }
      if (!refused) ctx.skip();
    });
  }, 120_000);

  it('a compile_commands.json that links to itself', async (ctx) => {
    await expectIgnored((root) => {
      try {
        fs.symlinkSync('compile_commands.json', path.join(root, 'compile_commands.json'), 'file');
      } catch (error) {
        // Making a link to a file takes a privilege on Windows.
        if (posix) throw error;
        ctx.skip();
      }
    });
  }, 120_000);

  // On Windows a junction, a link to a folder that takes no privilege; this one never failed there.
  it('a build folder that links to itself', () =>
    expectIgnored((root) => fs.symlinkSync(path.join(root, 'build'), path.join(root, 'build'), 'junction')), 120_000);
});
