/**
 * `codegraph status` offers to rebuild an out-of-date index.
 *
 * An index an older engine built (or one read before the project's frameworks
 * changed) is not rebuilt silently: status says why, and in an interactive
 * terminal asks once whether to rebuild now. A yes runs the rebuild
 * `codegraph index` runs; a no, or a run nobody can answer, prints the hints
 * status always printed. The offer's decisions are tested on the module; the
 * non-interactive path, which scripts and CI see, on the built binary.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { EXTRACTION_VERSION } from '../src/extraction/extraction-version';
import {
  canAskInTerminal,
  offerReindex,
  reindexQuestion,
  type ReindexOfferDeps,
  type ReindexReason,
} from '../src/bin/reindex-offer';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

const OLDER_ENGINE: ReindexReason = {
  warning: "Index was built by v0.1.0; re-index to pick up this engine's improvements.",
  hint: 'Run "codegraph index" for a full rebuild',
};
const FRAMEWORKS: ReindexReason = {
  warning: 'Frameworks changed since the last full index (added express); files indexed before then were read without the change.',
  hint: 'Run "codegraph index" to re-index every file with them',
};

function recorder(interactive: boolean, answer: boolean) {
  const lines: string[] = [];
  const questions: string[] = [];
  let rebuilds = 0;
  const deps: ReindexOfferDeps = {
    interactive,
    fileCount: 1234,
    confirm: async (message) => { questions.push(message); return answer; },
    rebuild: async () => { rebuilds++; lines.push('<rebuild>'); },
    warn: (line) => lines.push(`warn: ${line}`),
    info: (line) => lines.push(`info: ${line}`),
    gap: () => lines.push(''),
  };
  return { deps, lines, questions, rebuilds: () => rebuilds };
}

describe('offerReindex', () => {
  it('says nothing and asks nothing when no full index is recommended', async () => {
    const r = recorder(true, true);
    expect(await offerReindex([], r.deps)).toBe('none');
    expect(r.lines).toEqual([]);
    expect(r.questions).toEqual([]);
  });

  it('prints what status always printed, and never asks, when nobody can answer', async () => {
    const r = recorder(false, true);
    expect(await offerReindex([OLDER_ENGINE, FRAMEWORKS], r.deps)).toBe('not-asked');
    expect(r.questions).toEqual([]);
    expect(r.rebuilds()).toBe(0);
    expect(r.lines).toEqual([
      `warn: ${OLDER_ENGINE.warning}`, `info: ${OLDER_ENGINE.hint}`, '',
      `warn: ${FRAMEWORKS.warning}`, `info: ${FRAMEWORKS.hint}`, '',
    ]);
  });

  it('on a yes, says why and then runs the rebuild once for both reasons', async () => {
    const r = recorder(true, true);
    expect(await offerReindex([OLDER_ENGINE, FRAMEWORKS], r.deps)).toBe('rebuilt');
    expect(r.questions).toEqual(['Rebuild the index now? Re-reads all 1,234 files.']);
    expect(r.rebuilds()).toBe(1);
    expect(r.lines).toEqual([`warn: ${OLDER_ENGINE.warning}`, `warn: ${FRAMEWORKS.warning}`, '<rebuild>']);
  });

  it('on a no (or a cancel, which the CLI answers as no), rebuilds nothing and prints the hints', async () => {
    const r = recorder(true, false);
    expect(await offerReindex([OLDER_ENGINE], r.deps)).toBe('declined');
    expect(r.questions).toHaveLength(1);
    expect(r.rebuilds()).toBe(0);
    expect(r.lines).toEqual([`warn: ${OLDER_ENGINE.warning}`, `info: ${OLDER_ENGINE.hint}`, '']);
  });

  it('asks only with a terminal at both ends, and never for --json or --strict', () => {
    const tty = { stdinIsTTY: true, stdoutIsTTY: true };
    expect(canAskInTerminal({}, tty)).toBe(true);
    expect(canAskInTerminal({ json: true }, tty)).toBe(false);
    expect(canAskInTerminal({ strict: true }, tty)).toBe(false);
    expect(canAskInTerminal({}, { stdinIsTTY: false, stdoutIsTTY: true })).toBe(false);
    expect(canAskInTerminal({}, { stdinIsTTY: true, stdoutIsTTY: false })).toBe(false);
    expect(canAskInTerminal({}, { stdinIsTTY: undefined, stdoutIsTTY: undefined })).toBe(false);
  });

  it('says what a rebuild re-reads', () => {
    expect(reindexQuestion(1)).toBe('Rebuild the index now? Re-reads 1 file.');
    expect(reindexQuestion(12)).toBe('Rebuild the index now? Re-reads all 12 files.');
  });
});

describe('codegraph status on an out-of-date index, not interactive', () => {
  let dir: string;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-status-offer-'));
    fs.writeFileSync(path.join(dir, 'a.ts'), 'export function a() { return 1; }\n');
    const cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    const writer = cg as unknown as { queries: { setMetadata(key: string, value: string): void } };
    writer.queries.setMetadata('indexed_with_version', '0.1.0');
    writer.queries.setMetadata('indexed_with_extraction_version', String(EXTRACTION_VERSION - 1));
    cg.close();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function status(args: string[] = []): string {
    // stdin and stdout are pipes here: nobody is there to answer.
    return execFileSync(process.execPath, [BIN, 'status', ...args], {
      cwd: dir,
      encoding: 'utf-8',
      env: { ...process.env, CODEGRAPH_NO_DAEMON: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      input: 'y\n',
    });
  }

  function stampedExtractionVersion(): string | null {
    const cg = CodeGraph.openSync(dir, { readOnly: true });
    try {
      return (cg as unknown as { queries: { getMetadata(key: string): string | null } })
        .queries.getMetadata('indexed_with_extraction_version');
    } finally {
      cg.close();
    }
  }

  it('prints the warning and the command, asks nothing, and leaves the index alone', () => {
    const out = status();
    expect(out).toContain("Index was built by v0.1.0; re-index to pick up this engine's improvements.");
    expect(out).toContain('Run "codegraph index" for a full rebuild');
    expect(out).not.toContain('Rebuild the index now?');
    expect(out).not.toContain('Indexing project');
    // Never "up to date" above the warning that says it is out of date.
    expect(out).not.toContain('Index is up to date');
    expect(out).toContain('No files changed since the last sync');
    expect(stampedExtractionVersion()).toBe(String(EXTRACTION_VERSION - 1));
  });

  it('keeps --strict passing on an out-of-date index with no changed files, as before', () => {
    // --strict gates on unfinished, changed, symbol-less or unparsed files;
    // an older engine's index is not one of them, and this change keeps that.
    expect(() => status(['--strict'])).not.toThrow();
  });

  it('never asks with --json', () => {
    const out = status(['--json']);
    expect(out).not.toContain('Rebuild the index now?');
    const parsed = JSON.parse(out.trim().split('\n').filter(Boolean).pop()!);
    expect(parsed.index.reindexRecommended).toBe(true);
    expect(stampedExtractionVersion()).toBe(String(EXTRACTION_VERSION - 1));
  });
});
