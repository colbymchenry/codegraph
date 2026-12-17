/**
 * The code graph of a git commit that is not checked out. The commit's tree is
 * exported with `git archive` into a cache directory and indexed there with the
 * normal pipeline, so extraction, resolution and framework detection behave
 * exactly as they do for a real project. Cached by commit sha: a second
 * comparison involving the same commit skips the index, unless another version
 * of CodeGraph built it.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { CodeGraph } from '../index';
import { CodeGraphPackageVersion } from '../mcp/version';
import { archiveCommit } from '../sync/git-refs';
import type { Node } from '../types';
import { buildSnapshot, importKey, isSymbolKind, type GraphSnapshot, type SnapshotNodeInput } from './graph-diff';
import { reachesFile, relativeImports } from './local-imports';
import { textOutsideMembers } from './member-text';

const DONE_MARKER = '.codegraph-ref-done';

/**
 * Symbols whose text is mostly other symbols'. Not functions: two edits inside
 * one function can interact, whichever nested helper each of them is in.
 */
const CONTAINER_KINDS = new Set([
  'class', 'struct', 'interface', 'trait', 'protocol', 'enum', 'union', 'namespace', 'module', 'component',
]);

export function refCacheRoot(): string {
  return process.env.CODEGRAPH_REF_CACHE || path.join(os.tmpdir(), 'codegraph-ref-cache');
}

function cacheDirFor(repoRoot: string, sha: string): string {
  const repoKey = crypto.createHash('sha256').update(path.resolve(repoRoot)).digest('hex').slice(0, 12);
  return path.join(refCacheRoot(), repoKey, sha.slice(0, 20));
}

/**
 * What the marker of a finished index holds. It names the engine because a
 * different one may extract a different graph from the same commit: an index it
 * didn't build is rebuilt in place, so old ones don't pile up beside the new.
 */
function doneStamp(sha: string): string {
  return `${sha} ${CodeGraphPackageVersion} extraction-${EXTRACTION_VERSION}`;
}

function isDone(marker: string, sha: string): boolean {
  try {
    return fs.readFileSync(marker, 'utf8') === doneStamp(sha);
  } catch {
    return false;
  }
}

function sha1(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

/** Index `sha`, a commit or the tree of a merge, once, and return a snapshot of its graph. */
export async function snapshotOfCommit(
  repoRoot: string,
  sha: string,
  onProgress?: (message: string) => void,
): Promise<GraphSnapshot> {
  const dir = cacheDirFor(repoRoot, sha);
  const done = path.join(dir, DONE_MARKER);

  if (!isDone(done, sha)) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    onProgress?.(`exporting ${sha.slice(0, 8)}`);
    archiveCommit(repoRoot, sha, dir);
    onProgress?.(`indexing ${sha.slice(0, 8)}`);
    const cg = CodeGraph.initSync(dir);
    try {
      await cg.indexAll();
    } finally {
      cg.destroy();
    }
    fs.writeFileSync(done, doneStamp(sha));
  } else {
    onProgress?.(`using cached index for ${sha.slice(0, 8)}`);
  }

  const cg = CodeGraph.openSync(dir, { readOnly: true });
  try {
    const { nodes, edges } = cg.getGraphContents();
    const lineCache = new Map<string, string[] | null>();
    const linesOf = (file: string): string[] | null => {
      if (lineCache.has(file)) return lineCache.get(file) ?? null;
      let lines: string[] | null = null;
      try {
        lines = fs.readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/);
      } catch {
        lines = null;
      }
      lineCache.set(file, lines);
      return lines;
    };
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const membersOf = new Map<string, Node[]>();
    for (const e of edges) {
      const owner = e.kind === 'contains' ? byId.get(e.source) : undefined;
      const member = byId.get(e.target);
      if (!owner || !member || !CONTAINER_KINDS.has(owner.kind)) continue;
      if (member.filePath !== owner.filePath || !isSymbolKind(member.kind)) continue;
      const list = membersOf.get(owner.id);
      if (list) list.push(member);
      else membersOf.set(owner.id, [member]);
    }
    const inputs: SnapshotNodeInput[] = nodes.map((n) => {
      const lines = linesOf(n.filePath);
      const text = (from: string[]): string =>
        CONTAINER_KINDS.has(n.kind)
          ? textOutsideMembers(from, n, membersOf.get(n.id) ?? [])
          : from.slice(n.startLine - 1, n.endLine).join('\n');
      const bodyHash = lines ? sha1(text(lines)) : undefined;
      return {
        id: n.id,
        kind: n.kind,
        name: n.name,
        qualifiedName: n.qualifiedName,
        filePath: n.filePath,
        startLine: n.startLine,
        signature: n.signature,
        returnType: n.returnType,
        visibility: n.visibility,
        isExported: n.isExported,
        isAsync: n.isAsync,
        isStatic: n.isStatic,
        isAbstract: n.isAbstract,
        decorators: n.decorators,
        bodyHash,
      };
    });
    const folders = new Map<string, string[]>();
    const entries = (folder: string): string[] => {
      let names = folders.get(folder);
      if (!names) {
        try {
          names = fs.readdirSync(path.join(dir, folder));
        } catch {
          names = [];
        }
        folders.set(folder, names);
      }
      return names;
    };
    const localImports = new Map<string, boolean>();
    for (const n of nodes) {
      if (n.kind !== 'file') continue;
      for (const spec of relativeImports(linesOf(n.filePath)?.join('\n') ?? '')) {
        localImports.set(importKey(n.filePath, spec), reachesFile(n.filePath, spec, entries));
      }
    }
    return buildSnapshot(inputs, edges, localImports);
  } finally {
    cg.destroy();
  }
}
