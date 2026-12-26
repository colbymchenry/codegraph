/**
 * `codegraph.json` `fallbackEncoding` — the encoding of the source files that
 * are neither UTF-8 nor marked with a byte-order mark.
 *
 * Every fixture is built from bytes here, so no file in the repository depends
 * on an editor keeping its encoding.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import CodeGraph from '../src/index';
import { clearProjectConfigCache, loadFallbackEncoding } from '../src/project-config';
import { defaultLogger, setLogger, silentLogger } from '../src/errors';
import { fileDrift } from '../src/graph/file-drift';
import { validateAnswerFiles } from '../src/mcp/answer-freshness';
import { guardLabel, guardsForFile, siteKey } from '../src/graph/branch-guards';
import { createImportReader } from '../src/resolution/module-importers';
import { decodeSource } from '../src/source-encoding';
import { ExtractionOrchestrator } from '../src/extraction';

/** Which `.pas` files extraction read, and which of them refuse to be read. */
const disk = vi.hoisted(() => ({ reads: [] as string[], denied: new Set<string>() }));

vi.mock('../src/file-limits', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/file-limits')>();
  // A read error can't be provoked with permissions on every platform.
  const open = (file: string): void => {
    const name = file.split(/[\\/]/).pop()!;
    if (!name.endsWith('.pas')) return;
    disk.reads.push(name);
    if (disk.denied.has(name)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  };
  return {
    ...real,
    readBoundedSource: async (file: string) => (open(file), real.readBoundedSource(file)),
    readBoundedSourceSync: (file: string) => (open(file), real.readBoundedSourceSync(file)),
  };
});

/** windows-1250 bytes of the non-ASCII letters the fixtures use. */
const CP1250: Record<string, number> = {
  á: 0xe1, é: 0xe9, í: 0xed, ó: 0xf3, ö: 0xf6, ő: 0xf5, ú: 0xfa, ü: 0xfc, ű: 0xfb, Á: 0xc1,
};

function cp1250(text: string): Buffer {
  return Buffer.from([...text].map((c) => {
    const byte = c.charCodeAt(0) < 128 ? c.charCodeAt(0) : CP1250[c];
    if (byte === undefined) throw new Error(`no windows-1250 byte for ${c}`);
    return byte;
  }));
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A unit with one documented function that calls another routine. */
function unit(name: string, word: string): string {
  return [
    `unit ${name};`,
    'interface',
    `{ ${word} számítás }`,
    `function ${name}Sum(A: Integer): Integer;`,
    'implementation',
    `procedure ${name}Log;`,
    'begin',
    'end;',
    `function ${name}Sum(A: Integer): Integer;`,
    'begin',
    `  ${name}Log;`,
    "  Result := A + Length('őrült');",
    'end;',
    'end.',
    '',
  ].join('\r\n');
}

const WORD = 'Árvíztűrő';

let dirs: string[] = [];
let graphs: CodeGraph[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-encoding-'));
  dirs.push(dir);
  return dir;
}

/** Writes `bytes` with a modification time of its own, so no two writes of a file share one. */
let clock = Date.parse('2020-01-01T00:00:00Z') / 1000;
function write(dir: string, file: string, bytes: Buffer | string): void {
  const full = path.join(dir, file);
  fs.writeFileSync(full, bytes);
  clock += 60;
  fs.utimesSync(full, clock, clock);
}

function touch(dir: string, file: string): void {
  clock += 60;
  fs.utimesSync(path.join(dir, file), clock, clock);
}

function setConfig(dir: string, config: unknown): void {
  const file = path.join(dir, 'codegraph.json');
  if (config === null) fs.rmSync(file, { force: true });
  else write(dir, 'codegraph.json', JSON.stringify(config));
  clearProjectConfigCache();
}

const KEY = { fallbackEncoding: 'windows-1250' };

function commit(dir: string): void {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.codegraph/\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
}

async function index(dir: string): Promise<CodeGraph> {
  const cg = await CodeGraph.init(dir);
  graphs.push(cg);
  await cg.indexAll();
  return cg;
}

const docOf = (cg: CodeGraph, name: string): string =>
  cg.searchNodes(name).map((r) => r.node).filter((n) => n.name === name).map((n) => n.docstring ?? '').join('\n');

const found = (cg: CodeGraph, query: string): string[] =>
  [...new Set(cg.searchNodes(query).map((r) => r.node.filePath))].sort();

/** Symbols with their lines, and calls, of one file. */
function shape(cg: CodeGraph, file: string): { symbols: string[]; calls: string[] } {
  const nodes = cg.getNodesInFile(file);
  return {
    symbols: nodes.map((n) => `${n.kind} ${n.name} ${n.startLine}-${n.endLine}`).sort(),
    calls: nodes.flatMap((n) => cg.getOutgoingEdges(n.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => `${n.name} -> ${cg.getNode(e.target)?.name} @${e.line}`)).sort(),
  };
}

/** The encoding the index says its files were read with. */
const stamp = (cg: CodeGraph): string | null =>
  (cg as unknown as { queries: { getMetadata(key: string): string | null } }).queries.getMetadata('indexed_fallback_encoding');

/** The `.pas` files a run read. */
async function readsOf(run: () => Promise<unknown>): Promise<string[]> {
  disk.reads.length = 0;
  await run();
  return [...new Set(disk.reads)].sort();
}

beforeEach(() => {
  clearProjectConfigCache();
  disk.denied.clear();
});

afterEach(() => {
  for (const cg of graphs) cg.close();
  graphs = [];
  clearProjectConfigCache();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  dirs = [];
});

describe('decoding', () => {
  afterEach(() => setLogger(defaultLogger));

  it('decodes an encoding with two-byte letters', () => {
    // The second byte of the last letter is a backslash on its own.
    const bytes = Buffer.from([0x2f, 0x2f, 0x20, 0x8e, 0x9a, 0x95, 0x5c, 0x0a]);
    expect(decodeSource(bytes, 'shift_jis')).toBe('// \u5B57\u8868\n');
  });

  it('reads UTF-8 and marked files as UTF-8 whatever the key says', () => {
    const utf8 = Buffer.from('árvíz', 'utf-8');
    const marked = Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0xe1]);
    expect(decodeSource(utf8, 'windows-1250')).toBe('árvíz');
    expect(decodeSource(marked, 'windows-1250')).toBe(marked.toString('utf-8'));
    expect(decodeSource(cp1250('árvíz'), 'windows-1250')).toBe('árvíz');
    expect(decodeSource(cp1250('árvíz'), null)).toBe(cp1250('árvíz').toString('utf-8'));
  });

  it.each([
    ['klingon-8', 1], [1250, 1], [['windows-1250'], 1], ['', 1], ['utf-8', 0], ['UTF8', 0],
  ])(
    'treats %j as unset without failing',
    async (value, expected) => {
      const warnings: string[] = [];
      setLogger({ ...silentLogger, warn: (message) => warnings.push(message) });
      const dir = tempDir();
      write(dir, 'Cash.pas', cp1250(unit('Cash', WORD)));
      setConfig(dir, { fallbackEncoding: value });
      expect(loadFallbackEncoding(dir)).toBeNull();
      const cg = await index(dir);
      expect(cg.getFile('Cash.pas')?.contentHash).toBe(sha256(cp1250(unit('Cash', WORD)).toString('utf-8')));
      expect(warnings.filter((w) => w.includes('fallbackEncoding'))).toHaveLength(expected);
    },
  );
});

describe('indexing', () => {
  it('gives the right text, and the same symbols, calls and lines, for a windows-1250 unit', async () => {
    const plain = tempDir();
    write(plain, 'Cash.pas', cp1250(unit('Cash', WORD)));
    const without = await index(plain);
    expect(found(without, WORD)).toEqual([]);

    const dir = tempDir();
    write(dir, 'Cash.pas', cp1250(unit('Cash', WORD)));
    setConfig(dir, KEY);
    const cg = await index(dir);

    expect(docOf(cg, 'CashSum')).toContain(`${WORD} számítás`);
    expect(found(cg, WORD)).toEqual(['Cash.pas']);
    expect(shape(cg, 'Cash.pas')).toEqual(shape(without, 'Cash.pas'));
    expect(shape(cg, 'Cash.pas').calls.join()).toContain('CashLog');
  });

  it('reads UTF-8, marked UTF-8 and windows-1250 files of one project', async () => {
    const dir = tempDir();
    const texts = { Plain: unit('Plain', WORD), Marked: unit('Marked', WORD), Ansi: unit('Ansi', WORD) };
    write(dir, 'Plain.pas', Buffer.from(texts.Plain, 'utf-8'));
    write(dir, 'Marked.pas', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(texts.Marked, 'utf-8')]));
    write(dir, 'Ansi.pas', cp1250(texts.Ansi));
    setConfig(dir, KEY);
    const cg = await index(dir);

    for (const name of ['Plain', 'Marked', 'Ansi']) expect(docOf(cg, `${name}Sum`)).toContain(`${WORD} számítás`);
    expect(cg.getFile('Plain.pas')?.contentHash).toBe(sha256(texts.Plain));
    expect(cg.getFile('Marked.pas')?.contentHash).toBe(sha256(`\uFEFF${texts.Marked}`));
    expect(cg.getFile('Ansi.pas')?.contentHash).toBe(sha256(texts.Ansi));
  });

  it('without the key stores what a UTF-8 read of the bytes gives', async () => {
    const dir = tempDir();
    const bytes = cp1250(unit('Cash', WORD));
    write(dir, 'Cash.pas', bytes);
    const cg = await index(dir);

    expect(cg.getFile('Cash.pas')?.contentHash).toBe(sha256(bytes.toString('utf-8')));
    expect(docOf(cg, 'CashSum')).toContain('\uFFFD');
  });

  it('indexes a single file by name in the same encoding', async () => {
    const dir = tempDir();
    write(dir, 'Cash.pas', cp1250(unit('Cash', 'Apple')));
    setConfig(dir, KEY);
    const cg = await index(dir);
    write(dir, 'Cash.pas', cp1250(unit('Cash', WORD)));
    await cg.indexFiles(['Cash.pas']);
    expect(docOf(cg, 'CashSum')).toContain(WORD);
  });
});

describe('source readers outside extraction', () => {
  it('reads an import and a branch condition in the fallback encoding', async () => {
    const dir = tempDir();
    write(dir, 'a.ts', cp1250("import { x } from './őrült';\n"));
    setConfig(dir, KEY);
    expect(createImportReader(dir).mappings('a.ts', 'typescript').map((m) => m.source)).toEqual(['./őrült']);

    write(dir, 'b.ts', cp1250("export function run(kind: string) {\n  if (kind === 'őrült') stop();\n}\n"));
    const site = { line: 2, column: 25 };
    const guards = await guardsForFile(path.join(dir, 'b.ts'), 'typescript', [site], dir);
    expect(guardLabel(guards.get(siteKey(site)) ?? [])).toContain("'őrült'");
    // A path alone names no project: without the root the file is read as UTF-8.
    const bare = await guardsForFile(path.join(dir, 'b.ts'), 'typescript', [site]);
    expect(guardLabel(bare.get(siteKey(site)) ?? [])).toContain('\uFFFD');
  });
});

describe.each([['a plain folder', false], ['a git repository', true]])('change detection in %s', (_label, git) => {
  async function project(config: unknown, files: Record<string, Buffer>): Promise<{ dir: string; cg: CodeGraph }> {
    const dir = tempDir();
    for (const [file, bytes] of Object.entries(files)) write(dir, file, bytes);
    setConfig(dir, config);
    if (git) commit(dir);
    return { dir, cg: await index(dir) };
  }

  it('sees an accent-only edit of the same length', async () => {
    const { dir, cg } = await project(KEY, { 'Cash.pas': cp1250(unit('Cash', 'Kár')) });
    write(dir, 'Cash.pas', cp1250(unit('Cash', 'Kér')));

    expect(cg.getChangedFiles().modified).toEqual(['Cash.pas']);
    expect((await cg.sync()).filesModified).toBe(1);
    expect(docOf(cg, 'CashSum')).toContain('Kér');
  });

  it('calls a touched file with the same bytes current', async () => {
    const { dir, cg } = await project(KEY, { 'Cash.pas': cp1250(unit('Cash', WORD)) });
    const contentHash = cg.getFile('Cash.pas')!.contentHash;
    expect(contentHash).toBe(sha256(unit('Cash', WORD)));
    touch(dir, 'Cash.pas');

    expect(fileDrift(cg, 'Cash.pas')).toBe('current');
    expect(await validateAnswerFiles(dir, [{ path: 'Cash.pas', contentHash }])).toEqual({ stale: [], unchecked: [] });
    expect(cg.getChangedFiles().modified).toEqual([]);
    expect((await cg.sync()).filesModified).toBe(0);
  });

  it('calls a changed file stale', async () => {
    const { dir, cg } = await project(KEY, { 'Cash.pas': cp1250(unit('Cash', 'Kár')) });
    const contentHash = cg.getFile('Cash.pas')!.contentHash;
    write(dir, 'Cash.pas', cp1250(unit('Cash', 'Kér')));

    expect(fileDrift(cg, 'Cash.pas')).toBe('changed');
    expect((await validateAnswerFiles(dir, [{ path: 'Cash.pas', contentHash }])).stale).toEqual(['Cash.pas']);
  });

  it('applies a key that was added, changed or removed on the next sync', async () => {
    const utf8 = Buffer.from(unit('Plain', WORD), 'utf-8');
    const { dir, cg } = await project(null, { 'Ansi.pas': cp1250(unit('Ansi', WORD)), 'Plain.pas': utf8 });
    expect(found(cg, WORD)).toEqual(['Plain.pas']);

    setConfig(dir, KEY);
    expect(cg.getChangedFiles().modified).toContain('Ansi.pas');
    expect(cg.getChangedFiles().modified).not.toContain('Plain.pas');
    expect((await cg.sync()).changedFilePaths).toContain('Ansi.pas');
    expect(docOf(cg, 'AnsiSum')).toContain(`${WORD} számítás`);
    expect((await cg.sync()).filesModified).toBe(0);

    // windows-1252 has other letters at the bytes of ű and ő.
    setConfig(dir, { fallbackEncoding: 'windows-1252' });
    expect((await cg.sync()).changedFilePaths).toContain('Ansi.pas');
    expect(docOf(cg, 'AnsiSum')).toContain('Árvíztûrõ');

    setConfig(dir, null);
    expect((await cg.sync()).changedFilePaths).toContain('Ansi.pas');
    expect(docOf(cg, 'AnsiSum')).toContain('\uFFFD');
    expect(docOf(cg, 'PlainSum')).toContain(`${WORD} számítás`);
    expect(cg.getChangedFiles().modified).not.toContain('Ansi.pas');
  });

  it('keeps a changed key pending through a sync scoped to other files', async () => {
    const { dir, cg } = await project(null, {
      'Ansi.pas': cp1250(unit('Ansi', WORD)),
      'Other.pas': Buffer.from(unit('Other', 'Apple'), 'utf-8'),
    });
    setConfig(dir, KEY);
    await cg.sync({ paths: ['Other.pas'] });
    expect(cg.getChangedFiles().modified).toContain('Ansi.pas');
    await cg.sync();
    expect(docOf(cg, 'AnsiSum')).toContain(`${WORD} számítás`);
  });

  it('applies a changed key to a file a scoped sync names', async () => {
    const { dir, cg } = await project(null, { 'Ansi.pas': cp1250(unit('Ansi', WORD)) });
    setConfig(dir, KEY);
    await cg.sync({ paths: ['Ansi.pas'] });
    expect(docOf(cg, 'AnsiSum')).toContain(`${WORD} számítás`);
  });

  const twoFiles = () => ({
    'Ansi.pas': cp1250(unit('Ansi', WORD)),
    'Other.pas': cp1250(unit('Other', WORD)),
  });

  /** Each leaves rows read with the new key without finishing a full run. */
  const partialRuns: Array<[string, (cg: CodeGraph) => Promise<unknown>]> = [
    ['a scoped sync', (cg) => cg.sync({ paths: ['Ansi.pas'] })],
    ['indexFiles', (cg) => cg.indexFiles(['Ansi.pas'])],
    ['a sync that stopped half way', (cg) => expect(cg.sync({
      onProgress: (p) => {
        if (p.phase === 'parsing' && p.current === 2) throw new Error('stop');
      },
    })).rejects.toThrow('stop')],
    ['an aborted index', async (cg) => {
      const abort = new AbortController();
      const result = await cg.indexAll({
        signal: abort.signal,
        onProgress: (p) => {
          if (p.phase === 'parsing' && p.current >= 1) abort.abort();
        },
      });
      expect(result.success).toBe(false);
    }],
  ];

  it.each(partialRuns)('forgets a removed key after %s', async (_how, partial) => {
    const { dir, cg } = await project(null, twoFiles());
    setConfig(dir, KEY);
    await partial(cg);
    expect(docOf(cg, 'AnsiSum') + docOf(cg, 'OtherSum')).toContain(`${WORD} számítás`);

    setConfig(dir, null);
    await cg.sync();
    expect(docOf(cg, 'AnsiSum')).toContain('\uFFFD');
    expect(docOf(cg, 'OtherSum')).toContain('\uFFFD');
    expect(cg.getChangedFiles().modified).not.toContain('Ansi.pas');
    expect(cg.getChangedFiles().modified).not.toContain('Other.pas');
  });

  it('keeps a key that changes while a sync runs from passing as applied', async () => {
    const western = { fallbackEncoding: 'windows-1252' };
    const { dir, cg } = await project(null, twoFiles());
    setConfig(dir, western);
    await cg.sync({
      onProgress: (p) => {
        if (p.phase === 'parsing' && p.current === 2) setConfig(dir, KEY);
      },
    });

    setConfig(dir, western);
    await cg.sync();
    const text = new TextDecoder('windows-1252').decode(cp1250(`${WORD} számítás`));
    expect(docOf(cg, 'AnsiSum')).toContain(text);
    expect(docOf(cg, 'OtherSum')).toContain(text);
    expect(stamp(cg)).toBe('windows-1252');
  });

  it('records a changed key with a file missing, and reads that file when it is back', async () => {
    const { dir, cg } = await project(null, { ...twoFiles(), 'Gone.pas': cp1250(unit('Gone', WORD)) });
    setConfig(dir, KEY);
    const away = path.join(tempDir(), 'Gone.pas');
    fs.copyFileSync(path.join(dir, 'Gone.pas'), away);
    const { mtime } = fs.statSync(path.join(dir, 'Gone.pas'));
    fs.rmSync(path.join(dir, 'Gone.pas'));

    await cg.sync();
    expect(stamp(cg)).toBe('windows-1250');
    expect(await readsOf(() => cg.sync())).not.toContain('Ansi.pas');

    // Back with the size and time it had: only the row can ask for the read.
    fs.copyFileSync(away, path.join(dir, 'Gone.pas'));
    fs.utimesSync(path.join(dir, 'Gone.pas'), mtime, mtime);
    await cg.sync();
    expect(docOf(cg, 'GoneSum')).toContain(`${WORD} számítás`);
  });

  it.each([
    ['sync', (cg: CodeGraph): Promise<unknown> => cg.sync()],
    ['a full index', (cg: CodeGraph): Promise<unknown> => cg.indexAll()],
  ])('records a changed key past an unreadable file, retrying that file alone (%s)', async (_how, run) => {
    const { dir, cg } = await project(null, {
      ...twoFiles(),
      'Plain.pas': Buffer.from(unit('Plain', WORD), 'utf-8'),
    });
    setConfig(dir, KEY);
    disk.denied.add('Other.pas').add('Plain.pas');
    await run(cg);
    expect(stamp(cg)).toBe('windows-1250');
    expect(await readsOf(() => cg.sync())).toEqual(['Other.pas', 'Plain.pas']);

    disk.denied.clear();
    expect(cg.getChangedFiles().modified).toContain('Other.pas');
    await cg.sync();
    expect(docOf(cg, 'OtherSum')).toContain(`${WORD} számítás`);
    // Read once more, the files are current again, changed or not.
    expect(await readsOf(() => cg.sync())).toEqual([]);
  });
});

describe('framework detection', () => {
  it('reads a kept file again after the key changes', () => {
    const dir = tempDir();
    write(dir, 'requirements.txt', cp1250(`# ${WORD}\nflask\n`));
    const orchestrator = new ExtractionOrchestrator(dir, {} as never) as unknown as {
      buildDetectionContext(files: string[], inputs: object): { readFile(file: string): string | null };
    };
    const read = () => orchestrator
      .buildDetectionContext([], { sourceFiles: new Set(), diskPaths: new Map() })
      .readFile('requirements.txt');

    expect(read()).toContain('\uFFFD');
    setConfig(dir, KEY);
    expect(read()).toContain(WORD);
    setConfig(dir, null);
    expect(read()).toContain('\uFFFD');
  });
});

describe('windows-1252 0x80-0x9F', () => {
  const bytes = Buffer.from(Array.from({ length: 32 }, (_, i) => 0x80 + i));
  const text = '\u20AC\u0081\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u008D\u017D\u008F' +
    '\u0090\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u009D\u017E\u0178';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('decodes them', () => {
    expect(decodeSource(bytes, 'windows-1252')).toBe(text);
  });

  it('decodes them on a Node whose decoder reads latin1', () => {
    // Some Node versions do, for this one encoding.
    vi.spyOn(TextDecoder.prototype, 'decode').mockImplementation((input) => Buffer.from(input as Uint8Array).toString('latin1'));
    expect(decodeSource(bytes, 'windows-1252')).toBe(text);
  });
});
