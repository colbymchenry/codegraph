/**
 * A name CodeGraph reads that isn't a regular file (#3308).
 *
 * Opening a FIFO waits for its other end. `mkfifo package.json` made `init`
 * and `sync` wait until they were killed, and so did a FIFO under any other
 * name read with a plain `readFileSync`: an ignore file, a workspace manifest,
 * `go.mod`, `codegraph.json`, a `.vbproj`. Such a name now counts as a file
 * that can't be read, it is never written to (opening a FIFO to write waits
 * for a reader), and a link to a regular file is still read.
 *
 * A read that waits holds Node's main thread, so no timer in the same process
 * can end it. Everything here that touches a FIFO through the engine runs in
 * a child process that is killed after a time limit: a reader that waits again
 * fails its case instead of hanging the suite.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { readRegularFileSync, writeRegularFileSync } from '../src/file-limits';
import { NODE_RUNTIME_FLAGS, WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const DIST = path.resolve(__dirname, '../dist');
const BIN = path.join(DIST, 'bin', 'codegraph.js');
// mkfifo is POSIX-only.
const posix = process.platform !== 'win32';
/** How long a child may run. A tiny project indexes in a second or two; a child still running is waiting on a FIFO. */
const KILL_AFTER_MS = 40_000;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

/** A small project with a reader for each name below: workspaces, an alias, Go, VB.NET, C#, ArkTS, Rust and C. */
const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'pipes-app', private: true, workspaces: ['packages/*'] }),
  'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
  'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['packages/lib/src/*'] } } }),
  'packages/lib/package.json': JSON.stringify({ name: '@pipes/lib', main: 'src/index.ts' }),
  'packages/lib/src/index.ts': 'export function libFn(): number { return 1; }\n',
  'a.ts': "import { libFn } from '@pipes/lib';\nimport { libFn as viaAlias } from '@lib/index';\nexport function run(): number { return libFn() + viaAlias(); }\n",
  'sub/package.json': JSON.stringify({ name: 'sub', dependencies: { '@pipes/lib': 'file:../packages/lib' } }),
  'sub/b.ts': "import { libFn } from '@pipes/lib';\nexport const b = libFn();\n",
  'sub/.gitignore': 'ignored/\n',
  '.gitignore': 'node_modules/\n',
  'codegraph.json': JSON.stringify({ exclude: ['skipped/**'] }),
  'go.mod': 'module example.com/pipes\n\ngo 1.21\n',
  'main.go': 'package main\n\nimport "example.com/pipes/pkg/util"\n\nfunc main() { util.Util() }\n',
  'pkg/util/util.go': 'package util\n\nfunc Util() {}\n',
  'src/P.vbproj': '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><RootNamespace>Pipes</RootNamespace></PropertyGroup></Project>\n',
  'src/M.vb': 'Namespace App\n  Public Class Greeter\n    Public Sub Hello()\n      Dim h As New Helper()\n      h.Go()\n    End Sub\n  End Class\n  Public Class Helper\n    Public Sub Go()\n    End Sub\n  End Class\nEnd Namespace\n',
  'cs/X.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Using Include="Pipes.B" Static="true" /></ItemGroup></Project>\n',
  'cs/Directory.Build.props': '<Project><ItemGroup><Using Include="System.Linq" /></ItemGroup></Project>\n',
  'cs/A.cs': 'namespace Pipes {\n  class A { void M() { N(); B.N(); } }\n  class B { public static void N() {} }\n}\n',
  'oh-package.json5': JSON.stringify({ name: 'pipes', dependencies: { data: 'file:./ets/data' } }),
  'ets/data/oh-package.json5': JSON.stringify({ name: 'data', main: 'Index.ets' }),
  'ets/data/Index.ets': 'export class Repo {}\n',
  'ets/Main.ets': "import { Repo } from 'data';\nexport class Main extends Repo {}\n",
  'Cargo.toml': '[package]\nname = "pipes"\nversion = "0.1.0"\n',
  'src/lib.rs': 'pub fn f() {}\n',
  'compile_commands.json': '[]\n',
  'c/a.c': '#include "a.h"\nint main(void) { return f(); }\n',
  'c/a.h': 'int f(void);\n',
};

/** Edits that make a sync resolve each language again, so its config readers run. */
const EDITS: Record<string, string> = {
  'a.ts': 'export function again(): number { return run(); }\n',
  'sub/b.ts': 'export const c = libFn();\n',
  'main.go': '\nfunc again() { util.Util() }\n',
  'src/M.vb': 'Namespace More\n  Public Class Another\n    Public Sub Run()\n      Dim g As New App.Greeter()\n      g.Hello()\n    End Sub\n  End Class\nEnd Namespace\n',
  'cs/A.cs': 'namespace Pipes {\n  class C { void M() { B.N(); } }\n}\n',
  'ets/Main.ets': 'export class Other extends Repo {}\n',
};

/** The names #3308 lists as hanging `init`. */
const REPORTED = [
  'package.json',
  'pnpm-workspace.yaml',
  'oh-package.json5',
  'go.mod',
  '.gitignore',
  'codegraph.json',
  '.codegraph/.gitignore',
  'sub/package.json',
  'sub/.gitignore',
  'src/P.vbproj',
];
/** Names that hung the same way once the project gave their reader something to do: an alias to resolve, a C# file beside the project. */
const FOUND = ['tsconfig.json', 'cs/X.csproj', 'cs/Directory.Build.props', 'ets/data/oh-package.json5', 'packages/lib/package.json'];
/** Names #3215 already covered. */
const ALREADY_SKIPPED = ['Cargo.toml', 'compile_commands.json'];
const NAMES = [...REPORTED, ...FOUND, ...ALREADY_SKIPPED];

interface Run {
  /** Exit code; null when killed. */
  status: number | null;
  /** True when the time limit ended it: it was waiting. */
  killed: boolean;
  output: string;
}

/** Run node with `args` in a child that is killed after the time limit. Never from inside a project: the working directory holds no FIFO. */
function node(args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: os.tmpdir(),
      env: { ...process.env, CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_TELEMETRY: '0', CODEGRAPH_NO_UPDATE_CHECK: '1', NO_COLOR: '1', CI: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    let killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, KILL_AFTER_MS);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, killed, output }); });
  });
}

/**
 * The built CLI. The runtime flags are passed here so that it does not start
 * itself again under them: the time limit then ends the process that waits,
 * not a parent of it.
 */
const cli = (...args: string[]): Promise<Run> => node([...WASM_RUNTIME_FLAGS, ...NODE_RUNTIME_FLAGS, BIN, ...args]);
/** A script against the built engine. */
const script = (code: string, ...args: string[]): Promise<Run> => node(['-e', code, ...args]);

function writeProject(dir: string, files: Record<string, string> = FILES): void {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

function makeFifo(dir: string, rel: string): string {
  const abs = path.join(dir, rel);
  fs.rmSync(abs, { force: true });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  execFileSync('mkfifo', [abs]);
  return abs;
}

/** Run `tasks` a few at a time: each is a child process or two. */
async function inBatches(tasks: Array<() => Promise<void>>, size: number): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < tasks.length) await tasks[next++]!();
  }));
}

/** What is waiting in a FIFO whose read end the test holds: '' when nothing was written. */
function drain(fd: number): string {
  const buffer = Buffer.alloc(4096);
  try {
    return buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, buffer.length, null));
  } catch (err) {
    // EAGAIN: a writer is attached and has written nothing.
    if ((err as NodeJS.ErrnoException).code === 'EAGAIN') return '';
    throw err;
  }
}

const finished = (run: Run | undefined): string => (run === undefined ? 'not run' : run.killed ? `still waiting after ${KILL_AFTER_MS / 1000} s` : `exit ${run.status}`);
/** Fails unless the run ended by itself with exit code 0; the failure shows what it printed. */
function expectFinished(run: Run | undefined, what: string): void {
  expect(finished(run), `${what}: ${finished(run)}\n${run?.output ?? ''}`).toBe('exit 0');
}

describe.runIf(posix)('a FIFO under a name CodeGraph reads (#3308)', () => {
  let base: string;
  const runs = new Map<string, { init?: Run; explore?: Run; sync?: Run; fifoAfterInit?: boolean; fifoAfterSync?: boolean }>();

  beforeAll(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-not-regular-'));
    const tasks = NAMES.map((name, i) => async () => {
      const result: NonNullable<ReturnType<typeof runs.get>> = {};
      runs.set(name, result);
      // `init` with the FIFO already there.
      const first = path.join(base, `init-${i}`);
      writeProject(first);
      const fifo = makeFifo(first, name);
      result.init = await cli('init', '-i', '-y', first);
      result.fifoAfterInit = fs.lstatSync(fifo).isFIFO();
      // `explore`, then `sync`, on an index built before the FIFO appeared.
      const second = path.join(base, `sync-${i}`);
      writeProject(second);
      const built = await cli('init', '-i', '-y', second);
      if (built.status !== 0) return;
      const later = makeFifo(second, name);
      result.explore = await cli('explore', '-p', second, 'run libFn');
      for (const [rel, more] of Object.entries(EDITS)) fs.appendFileSync(path.join(second, rel), more);
      result.sync = await cli('sync', second);
      result.fifoAfterSync = fs.lstatSync(later).isFIFO();
    });
    await inBatches(tasks, 4);
  }, 20 * 60_000);

  afterAll(() => {
    if (base) fs.rmSync(base, { recursive: true, force: true });
  });

  describe.each([
    ['listed in the report', REPORTED],
    ['found beside them', FOUND],
    ['skipped before this', ALREADY_SKIPPED],
  ])('%s', (_label, names) => {
    it.each(names)('`init` finishes with a FIFO at %s', (name) => {
      const run = runs.get(name)?.init;
      expectFinished(run, 'init');
      expect(runs.get(name)?.fifoAfterInit).toBe(true);
    });

    it.each(names)('`explore` and `sync` finish when %s becomes a FIFO', (name) => {
      const result = runs.get(name);
      expectFinished(result?.explore, 'explore');
      expectFinished(result?.sync, 'sync');
      expect(result?.fifoAfterSync).toBe(true);
    });
  });

  it('reads git\'s sparse-checkout settings only from regular files', async () => {
    const dir = path.join(base, 'git');
    writeProject(dir, { 'a.ts': 'export const a = 1;\n' });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    makeFifo(dir, '.git/info/sparse-checkout');
    expectFinished(await cli('init', '-i', '-y', dir), 'init');
    fs.appendFileSync(path.join(dir, 'a.ts'), 'export const b = 2;\n');
    expectFinished(await cli('sync', dir), 'sync');
  }, 3 * KILL_AFTER_MS);

  it('says the index is locked, and how to unlock it, when the lock file is a FIFO', async () => {
    const dir = path.join(base, 'lock');
    writeProject(dir, { 'a.ts': 'export const a = 1;\n' });
    expectFinished(await cli('init', '-i', '-y', dir), 'init');
    const lock = makeFifo(dir, '.codegraph/codegraph.lock');
    fs.appendFileSync(path.join(dir, 'a.ts'), 'export const b = 2;\n');
    const sync = await cli('sync', dir);
    expect(sync.killed, sync.output).toBe(false);
    expect(sync.status).not.toBe(0);
    expect(sync.output).toMatch(/locked by another process/);
    expect(sync.output).toMatch(/codegraph unlock/);
    // `unlock` removes it without opening it.
    expectFinished(await cli('unlock', dir), 'unlock');
    expect(fs.existsSync(lock)).toBe(false);
    expectFinished(await cli('sync', dir), 'sync after unlock');
  }, 5 * KILL_AFTER_MS);

  describe('the two helpers every such read and write goes through', () => {
    const FILE_LIMITS = JSON.stringify(path.join(DIST, 'file-limits.js'));
    const READ = `const { readRegularFileSync } = require(${FILE_LIMITS});
      try { process.stdout.write('read:' + readRegularFileSync(process.argv[1], 'utf8')); } catch (err) { process.stdout.write('threw:' + err.code); }`;
    const WRITE = `const { writeRegularFileSync } = require(${FILE_LIMITS});
      try { writeRegularFileSync(process.argv[1], 'written'); process.stdout.write('wrote'); } catch (err) { process.stdout.write('threw:' + err.code); }`;
    let dir: string;

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-not-regular-helpers-'));
    });
    afterAll(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('a read does not wait for a writer, and throws as a file that cannot be read', async () => {
      const fifo = makeFifo(dir, 'read-alone');
      const run = await script(READ, fifo);
      expectFinished(run, 'script');
      expect(run.output).toBe('threw:ENOTSUP');
    });

    it('a read takes nothing out of a FIFO that has a writer', async () => {
      const fifo = makeFifo(dir, 'read-with-writer');
      const reader = fs.openSync(fifo, fs.constants.O_RDONLY | NONBLOCK);
      const writer = fs.openSync(fifo, fs.constants.O_WRONLY | NONBLOCK);
      try {
        fs.writeSync(writer, 'for someone else');
        const run = await script(READ, fifo);
        expectFinished(run, 'script');
        expect(run.output).toBe('threw:ENOTSUP');
        expect(drain(reader)).toBe('for someone else');
      } finally {
        fs.closeSync(writer);
        fs.closeSync(reader);
      }
    });

    it('a write does not wait for a reader, and writes nothing', async () => {
      const fifo = makeFifo(dir, 'write-alone');
      const run = await script(WRITE, fifo);
      expectFinished(run, 'write');
      // No reader: the open itself is refused.
      expect(run.output).toBe('threw:ENXIO');
      expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
    });

    it('a write puts nothing into a FIFO that has a reader', async () => {
      const fifo = makeFifo(dir, 'write-with-reader');
      const reader = fs.openSync(fifo, fs.constants.O_RDONLY | NONBLOCK);
      try {
        const run = await script(WRITE, fifo);
        expectFinished(run, 'script');
        expect(run.output).toBe('threw:ENOTSUP');
        expect(drain(reader)).toBe('');
      } finally {
        fs.closeSync(reader);
      }
    });

    it('a folder and a missing file throw, as they did', () => {
      fs.mkdirSync(path.join(dir, 'folder'));
      expect(() => readRegularFileSync(path.join(dir, 'folder'), 'utf8')).toThrow();
      expect(() => writeRegularFileSync(path.join(dir, 'folder'), 'x')).toThrow();
      expect(() => readRegularFileSync(path.join(dir, 'missing'), 'utf8')).toThrow(/ENOENT/);
      expect(fs.statSync(path.join(dir, 'folder')).isDirectory()).toBe(true);
    });
  });

  describe('a file that is read and then written back', () => {
    let dir: string;

    beforeAll(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-not-regular-writeback-'));
    });
    afterAll(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('codegraph.json: adding patterns to a FIFO fails at once and writes nothing', async () => {
      const project = path.join(dir, 'config');
      fs.mkdirSync(project);
      const fifo = makeFifo(project, 'codegraph.json');
      const reader = fs.openSync(fifo, fs.constants.O_RDONLY | NONBLOCK);
      try {
        const run = await script(
          `const { addIncludeIgnoredPatterns } = require(${JSON.stringify(path.join(DIST, 'project-config.js'))});
           try { addIncludeIgnoredPatterns(process.argv[1], ['vendor/']); process.stdout.write('added'); } catch (err) { process.stdout.write('threw'); }`,
          project,
        );
        expectFinished(run, 'script');
        expect(run.output).toBe('threw');
        expect(drain(reader)).toBe('');
        expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
      } finally {
        fs.closeSync(reader);
      }
    });

    it('.codegraph/.gitignore: neither the repair on open nor `--local-only` writes into a FIFO', async () => {
      const project = path.join(dir, 'ignore');
      fs.mkdirSync(path.join(project, '.codegraph'), { recursive: true });
      const fifo = makeFifo(project, '.codegraph/.gitignore');
      const reader = fs.openSync(fifo, fs.constants.O_RDONLY | NONBLOCK);
      try {
        const run = await script(
          `const { validateDirectory, makeGitignoreLocalOnly } = require(${JSON.stringify(path.join(DIST, 'directory.js'))});
           const valid = validateDirectory(process.argv[1]).valid;
           let local; try { local = makeGitignoreLocalOnly(process.argv[1]); } catch (err) { local = 'threw'; }
           process.stdout.write(valid + ' ' + local);`,
          project,
        );
        expectFinished(run, 'script');
        // The folder is still usable: a failed repair of a file that is there is not an error.
        expect(run.output).toBe('true threw');
        expect(drain(reader)).toBe('');
        expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
      } finally {
        fs.closeSync(reader);
      }
    });
  });
});

describe('a regular file under those names is read and written as before', () => {
  let dir: string;
  let cg: CodeGraph | undefined;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-regular-'));
  });
  afterAll(() => {
    cg?.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads text or bytes, and a write replaces the whole text or creates the file', () => {
    const file = path.join(dir, 'plain.txt');
    writeRegularFileSync(file, 'a much longer first text\n');
    expect(readRegularFileSync(file, 'utf-8')).toBe('a much longer first text\n');
    writeRegularFileSync(file, 'short\n');
    expect(readRegularFileSync(file, 'utf-8')).toBe('short\n');
    expect(readRegularFileSync(file).equals(Buffer.from('short\n'))).toBe(true);
  });

  // Creating a link needs a privilege on Windows.
  it.runIf(posix)('reads and writes through a link to a regular file', () => {
    const target = path.join(dir, 'target.txt');
    const link = path.join(dir, 'link.txt');
    fs.writeFileSync(target, 'behind the link\n');
    fs.symlinkSync(target, link);
    expect(readRegularFileSync(link, 'utf-8')).toBe('behind the link\n');
    writeRegularFileSync(link, 'through the link\n');
    expect(fs.readFileSync(target, 'utf-8')).toBe('through the link\n');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it.runIf(posix)('indexes by an ignore file, a config and a go.mod that are links to regular files', async () => {
    const project = path.join(dir, 'linked');
    writeProject(project, {
      'real/gitignore': 'ignored/\n',
      'real/codegraph.json': JSON.stringify({ exclude: ['skipped/**'] }),
      'real/go.mod': 'module example.com/linked\n\ngo 1.21\n',
      'main.go': 'package main\n\nimport "example.com/linked/pkg/util"\n\nfunc main() { util.Util() }\n',
      'pkg/util/util.go': 'package util\n\nfunc Util() {}\n',
      'kept/a.ts': 'export const a = 1;\n',
      'ignored/b.ts': 'export const b = 2;\n',
      'skipped/c.ts': 'export const c = 3;\n',
    });
    fs.symlinkSync(path.join(project, 'real/gitignore'), path.join(project, '.gitignore'));
    fs.symlinkSync(path.join(project, 'real/codegraph.json'), path.join(project, 'codegraph.json'));
    fs.symlinkSync(path.join(project, 'real/go.mod'), path.join(project, 'go.mod'));
    cg = CodeGraph.initSync(project);
    await cg.indexAll();
    const files = cg.getFiles().map((f) => f.path);
    expect(files).toContain('kept/a.ts');
    expect(files).not.toContain('ignored/b.ts');
    expect(files).not.toContain('skipped/c.ts');
    const util = cg.getNodesByName('Util').find((n) => n.filePath === 'pkg/util/util.go' && n.kind === 'function');
    expect(util).toBeDefined();
    expect(cg.getCallers(util!.id).map((c) => c.node.name)).toContain('main');
  }, 120_000);
});
