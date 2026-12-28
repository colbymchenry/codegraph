#!/usr/bin/env node
/**
 * Enrich a CodeGraph SQLite index with compiler-exact edges from
 * `prismio check <entry.psm> --emit-index <file>`.
 *
 * Usage:
 *   node scripts/prismio-enrich.mjs --entry src/main.psm [--repo .] [--prismio prismio]
 *   node scripts/prismio-enrich.mjs --index /tmp/out.idx [--repo .]
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

function parseArgs(argv) {
  const opts = { repo: process.cwd(), prismio: 'prismio', entry: '', index: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo' && argv[i + 1]) opts.repo = path.resolve(argv[++i]);
    else if (a === '--prismio' && argv[i + 1]) opts.prismio = argv[++i];
    else if (a === '--entry' && argv[i + 1]) opts.entry = argv[++i];
    else if (a === '--index' && argv[i + 1]) opts.index = path.resolve(argv[++i]);
  }
  return opts;
}

function normalizeRel(repo, p) {
  const abs = path.isAbsolute(p) ? p : path.resolve(repo, p);
  return path.relative(repo, abs).split(path.sep).join('/');
}

const opts = parseArgs(process.argv.slice(2));
const dbPath = path.join(opts.repo, '.codegraph', 'codegraph.db');
if (!fs.existsSync(dbPath)) {
  console.error(`Missing CodeGraph database: ${dbPath}`);
  process.exit(1);
}

let indexPath = opts.index;
let tmpDir = '';
if (!indexPath) {
  if (!opts.entry) {
    console.error('Provide either --entry <file.psm> or --index <file.idx>');
    process.exit(1);
  }
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-prismio-'));
  indexPath = path.join(tmpDir, 'index.jsonl');
  execFileSync(opts.prismio, ['check', opts.entry, '--emit-index', indexPath], {
    cwd: opts.repo,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
}

try {
  const lines = fs.readFileSync(indexPath, 'utf8').split('\n').filter(Boolean);
  const files = new Map();
  const decls = new Map();
  const refs = [];
  let sawStats = false;

  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.k === 'file') files.set(rec.id, normalizeRel(opts.repo, rec.path));
    else if (rec.k === 'decl') decls.set(rec.id, rec);
    else if (rec.k === 'ref' && typeof rec.to === 'number' && rec.to >= 0) refs.push(rec);
    else if (rec.k === 'stats') sawStats = true;
  }

  if (!sawStats) {
    console.error('Semantic index is incomplete (missing stats record).');
    process.exit(1);
  }

  const db = new DatabaseSync(dbPath);
  const findNode = db.prepare(
    'SELECT id FROM nodes WHERE file_path = ? AND name = ? AND start_line = ? LIMIT 1'
  );
  const findEnclosing = db.prepare(
    `SELECT id FROM nodes
     WHERE file_path = ? AND kind IN ('function', 'method')
       AND start_line <= ? AND end_line >= ?
     ORDER BY (end_line - start_line) ASC LIMIT 1`
  );
  const insertEdge = db.prepare(
    `INSERT OR IGNORE INTO edges (source, target, kind, line, col, provenance, metadata)
     VALUES (?, ?, ?, ?, ?, 'scip', ?)`
  );
  const deleteUnresolved = db.prepare(
    'DELETE FROM unresolved_refs WHERE from_node_id = ? AND reference_name = ? AND reference_kind = ?'
  );

  const declToNodeId = new Map();
  for (const [id, d] of decls) {
    const rel = files.get(d.f);
    if (!rel) continue;
    const row = findNode.get(rel, d.name, d.l);
    if (row?.id) declToNodeId.set(id, row.id);
  }

  let edgesAdded = 0;
  let unresolvedCleared = 0;
  db.exec('BEGIN');
  try {
    for (const r of refs) {
      if (r.role !== 'call' && r.role !== 'type') continue;
      const targetId = declToNodeId.get(r.to);
      const targetDecl = decls.get(r.to);
      const srcFile = files.get(r.f);
      if (!targetId || !targetDecl || !srcFile) continue;
      const srcRow = findEnclosing.get(srcFile, r.l, r.l);
      if (!srcRow?.id || srcRow.id === targetId) continue;

      const edgeKind = r.role === 'call' ? 'calls' : 'references';
      const info = insertEdge.run(
        srcRow.id,
        targetId,
        edgeKind,
        r.l,
        Math.max(0, (r.c ?? 1) - 1),
        JSON.stringify({ source: 'prismio_emit_index' })
      );
      if (info.changes > 0) edgesAdded++;

      const del = deleteUnresolved.run(srcRow.id, targetDecl.name, edgeKind);
      if (del.changes > 0) unresolvedCleared += del.changes;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    db.close();
  }

  console.log(
    JSON.stringify(
      {
        files: files.size,
        decls: decls.size,
        matchedDecls: declToNodeId.size,
        refsScanned: refs.length,
        edgesAdded,
        unresolvedCleared,
      },
      null,
      2
    )
  );
} finally {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
}
