/**
 * Whether files changed on disk after they were last indexed — the one check
 * behind the MCP tools' stale-slice gate (#1474) and the warning the CLI's
 * `callers`, `callees` and `impact` print (#3260). Line numbers come from the
 * index; once a file's bytes move on, they can point at other code.
 *
 * Kept light: the CLI's read commands load it, so it reaches for nothing but
 * the files table and the file on disk (no extraction, no MCP tools).
 */
import { createHash } from 'crypto';
import { existsSync, readFileSync, statSync } from 'fs';
import { indexedHashInput, MAX_SOURCE_FILE_SIZE_BYTES } from '../file-limits';
import { lexicalPathWithinRoot, validatePathWithinRoot } from '../utils';

/** What the check reads from an open index. */
export interface DriftIndex {
  getProjectRoot(): string;
  getFile(filePath: string): { size: number; modifiedAt: number; contentHash: string } | null;
}

export function sourceContentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Verify the exact text from a renderer's already-contained source read.
 * A matching content hash needs no second lookup of the path on disk.
 * Mismatches still use the normal stat and size-stamp checks.
 */
export function containedSourceDrift(
  index: DriftIndex, relPath: string, content: string, digest = sourceContentHash(content),
): ReturnType<typeof fileDrift> {
  return checkFileDrift(index, relPath, content, digest);
}

/**
 * How `relPath` on disk compares with the version the index holds:
 * - `current`: the same bytes;
 * - `changed`: other bytes, so indexed line ranges may point at other code;
 * - `changed-same-stat`: other bytes despite a matching size and mtime;
 * - `changed-unverified-stat`: the read text differs and its later stat could not be verified;
 * - `missing`: indexed, and gone from disk;
 * - `unknown`: not in the index, outside the project, or unreadable.
 *
 * Metadata-only callers use the sync fast path: equal size and floored mtime
 * need no read or hash. When the caller supplies text for a source slice, hash
 * it even if both stats match, since an edit can preserve them. The hash is
 * SHA-256 over the UTF-8 text, as in extraction. Files over the index's size
 * limit use their size stamp (#1910).
 *
 * The stat goes by the lexical path, which reads no bytes. The link-following
 * check that keeps a read inside the project (#527) costs about a millisecond
 * a file on Windows, so the stat-only fast path skips it.
 */
export function fileDrift(
  index: DriftIndex,
  relPath: string,
  content?: string,
): 'current' | 'changed' | 'changed-same-stat' | 'changed-unverified-stat' | 'missing' | 'unknown' {
  return checkFileDrift(index, relPath, content);
}

function checkFileDrift(
  index: DriftIndex, relPath: string, content?: string, containedDigest?: string,
): ReturnType<typeof fileDrift> {
  let unavailable: 'unknown' | 'changed-unverified-stat' = 'unknown';
  try {
    const rec = index.getFile(relPath);
    if (!rec) return 'unknown';
    if (containedDigest !== undefined && rec.size <= MAX_SOURCE_FILE_SIZE_BYTES) {
      if (rec.contentHash === containedDigest) return 'current';
      // Later metadata can explain a mismatch, but cannot make these bytes
      // safe to slice if the path disappears before that check.
      unavailable = 'changed-unverified-stat';
    }
    const root = index.getProjectRoot();
    const lexical = lexicalPathWithinRoot(root, relPath);
    if (!lexical) return unavailable;
    if (!existsSync(lexical)) return unavailable === 'unknown' ? 'missing' : unavailable;
    const st = statSync(lexical);
    const statMatches = st.size === rec.size && Math.floor(st.mtimeMs) === Math.floor(rec.modifiedAt);
    if (content === undefined && statMatches) return 'current';
    const absPath = validatePathWithinRoot(root, relPath);
    if (!absPath) return unavailable;
    if (unavailable === 'changed-unverified-stat') return statMatches ? 'changed-same-stat' : 'changed';
    const digest = st.size <= MAX_SOURCE_FILE_SIZE_BYTES && containedDigest !== undefined
      ? containedDigest
      : sourceContentHash(indexedHashInput(st.size, () => content ?? readFileSync(absPath, 'utf-8')));
    if (digest === rec.contentHash) return 'current';
    return statMatches ? 'changed-same-stat' : 'changed';
  } catch {
    return unavailable;
  }
}

/**
 * The files among `paths` whose indexed line numbers can no longer be trusted
 * (changed or gone since their last index), each once, in first-seen order.
 */
export function filesChangedSinceIndexed(index: DriftIndex, paths: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const filePath of paths) {
    if (seen.has(filePath)) continue;
    seen.add(filePath);
    const drift = fileDrift(index, filePath);
    if (drift === 'changed' || drift === 'missing') out.push(filePath);
  }
  return out;
}
