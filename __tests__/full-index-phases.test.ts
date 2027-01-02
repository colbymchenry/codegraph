import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { CodeGraph, type IndexOptions } from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { ExtractionOrchestrator } from '../src/extraction';
import { KERNEL_ABI_VERSION, META, META_SIZE, NODE, NODE_ROW_SIZE, NONE, REF, REF_ROW_SIZE } from '../src/extraction/kernel/layout';
import type * as StoreWriterModule from '../src/extraction/store-writer';
import { ReferenceResolver } from '../src/resolution';
import { EDGE_KINDS, NODE_KINDS, type FileRecord, type Node, type UnresolvedReference } from '../src/types';

let temporaryRoot: string | undefined;

afterEach(() => {
  if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true });
  temporaryRoot = undefined;
});

function makeTemporaryRoot(prefix: string): string {
  temporaryRoot = mkdtempSync(join(tmpdir(), prefix));
  return temporaryRoot;
}

function writeProject(root: string): void {
  writeFileSync(join(root, 'callee.ts'), 'export function greet() { return 42; }\n');
  writeFileSync(join(root, 'caller.ts'), "import { greet } from './callee';\nexport function run() { return greet(); }\n");
}

it('resolves previously extracted files without extracting them again', async () => {
  const root = makeTemporaryRoot('codegraph-full-phases-');
  let db: DatabaseConnection | undefined;
  try {
    writeProject(root);
    db = DatabaseConnection.initialize(getDatabasePath(root));
    const queries = new QueryBuilder(db.getDb());
    const extract = new ExtractionOrchestrator(root, queries);
    expect(await extract.indexAll()).toMatchObject({ success: true, filesIndexed: 2 });

    const crossFileCalls = db.getDb().prepare(`
      SELECT s.name AS caller, t.name AS callee
      FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
      WHERE e.kind = 'calls' AND s.file_path <> t.file_path
    `);
    expect(crossFileCalls.all()).toEqual([]);
    expect(db.getDb().prepare(`
      SELECT reference_name, status, file_path, language
      FROM unresolved_refs WHERE reference_kind = 'calls'
    `).all()).toEqual([
      { reference_name: 'greet', status: 'pending', file_path: 'caller.ts', language: 'typescript' },
    ]);

    // A second extraction would add a symbol that resolution shouldn't see.
    writeFileSync(join(root, 'callee.ts'), 'export function greet() { return 42; }\nexport function notExtracted() {}\n');
    const resolver = new ReferenceResolver(root, queries);
    await resolver.resolveFullIndex(undefined, (onResolution, onLinking) =>
      resolver.resolveAndPersistBatched(onResolution, undefined, onLinking)
    );

    expect(crossFileCalls.all()).toEqual([{ caller: 'run', callee: 'greet' }]);
    expect(queries.getUnresolvedReferencesCount()).toBe(0);
    expect(queries.getNodesByName('notExtracted')).toEqual([]);
  } finally {
    db?.close();
  }
});

it('looks up the progress handler again for each resolution event', async () => {
  const root = makeTemporaryRoot('codegraph-resolve-progress-');
  writeProject(root);
  const graph = await CodeGraph.init(root);
  try {
    const events: Array<{ handler: string; receiver: unknown }> = [];
    const options: IndexOptions = {
      onProgress(progress) {
        if (progress.phase !== 'resolving') return;
        events.push({ handler: 'initial', receiver: this });
        options.onProgress = function (next) {
          if (next.phase === 'resolving') {
            events.push({ handler: 'replacement', receiver: this });
          }
        };
      },
    };
    expect(await graph.indexAll(options)).toMatchObject({ success: true });
    const [initial, ...later] = events;
    expect(initial?.handler).toBe('initial');
    expect(later).not.toHaveLength(0);
    expect(later.every(({ handler }) => handler === 'replacement')).toBe(true);
    expect(events.every(({ receiver }) => receiver === options)).toBe(true);
  } finally {
    await graph.close();
  }
});

it('keeps the compiled store bundle helper and its explicit reference defaults', () => {
  const { finalizeStoreBundle } = require('../dist/extraction/store-writer.js') as typeof StoreWriterModule;
  const file: FileRecord = {
    path: 'stored.ts',
    contentHash: 'fixture',
    language: 'typescript',
    size: 24,
    modifiedAt: 0,
    indexedAt: 0,
    nodeCount: 1,
    get generated(): boolean {
      throw new Error('finalizeStoreBundle accessed an unrelated file property');
    },
  };
  const node: Node = {
    id: 'caller',
    kind: 'function',
    name: 'caller',
    qualifiedName: 'caller',
    filePath: 'input.js',
    language: 'javascript',
    startLine: 1,
    endLine: 1,
    startColumn: 0,
    endColumn: 24,
  };
  const reference: UnresolvedReference = {
    fromNodeId: 'caller',
    referenceName: 'greet',
    referenceKind: 'calls',
    line: 1,
    column: 14,
  };

  const bundle = finalizeStoreBundle(
    { nodes: [node], edges: [], unresolvedReferences: [reference] },
    'input.js',
    'javascript',
    file
  );

  expect(bundle.file).toBe(file);
  expect(bundle.refs).toEqual([{ ...reference, filePath: 'input.js', language: 'javascript' }]);
});

it('stores native references with the worker message path and language', async () => {
  const { StoreWriter } = require('../dist/extraction/store-writer.js') as typeof StoreWriterModule;
  const root = makeTemporaryRoot('codegraph-native-store-');
  const filePath = getDatabasePath(root);
  let db: DatabaseConnection | undefined;
  let writer: InstanceType<typeof StoreWriter> | undefined;
  try {
    db = DatabaseConnection.initialize(filePath);
    writer = new StoreWriter(require.resolve('../dist/extraction/store-worker.js'), filePath, false);
    await writer.ready();

    const arena = Buffer.from('callergreet');
    const meta = Buffer.alloc(META_SIZE);
    meta.writeUInt8(KERNEL_ABI_VERSION, META.version);
    meta.writeUInt32LE(1, META.nodeCount);
    meta.writeUInt32LE(1, META.refCount);
    meta.writeUInt32LE(arena.length, META.arenaLen);
    meta.writeUInt32LE(NONE, META.errorsOff);
    const nodes = Buffer.alloc(NODE_ROW_SIZE);
    nodes.writeUInt8(NODE_KINDS.indexOf('function'), NODE.kind);
    for (const name of [NODE.name, NODE.qualifiedName, NODE.id]) nodes.writeUInt32LE(6, name + 4);
    for (const field of [NODE.docstring, NODE.signature, NODE.decorators, NODE.typeParameters, NODE.returnType, NODE.extraJson]) {
      nodes.writeUInt32LE(NONE, field);
    }
    const refs = Buffer.alloc(REF_ROW_SIZE);
    refs.writeUInt8(EDGE_KINDS.indexOf('calls'), REF.kind);
    refs.writeUInt32LE(6, REF.referenceName);
    refs.writeUInt32LE(5, REF.referenceName + 4);
    refs.writeUInt32LE(NONE, REF.candidates);

    writer.send({
      kernel: true,
      filePath: 'input.js',
      language: 'javascript',
      buffers: { meta, nodes, edges: Buffer.alloc(0), refs, arena },
      file: {
        path: 'stored.ts',
        language: 'typescript',
        contentHash: 'fixture-hash',
        size: 24,
        modifiedAt: 0,
        indexedAt: 0,
        nodeCount: 1,
      },
    });
    await writer.drain();

    expect(db.getDb().prepare('SELECT reference_name, file_path, language FROM unresolved_refs').all()).toEqual([
      { reference_name: 'greet', file_path: 'input.js', language: 'javascript' },
    ]);
  } finally {
    await writer?.close();
    db?.close();
  }
});
