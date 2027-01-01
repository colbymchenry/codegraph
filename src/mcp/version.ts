/**
 * Resolved package version, computed once at module load.
 *
 * The version string is the rendezvous datum between cooperating daemon and
 * proxy processes: the daemon advertises its version in the hello line, and
 * the proxy refuses to share IPC across a mismatch (falls back to direct
 * mode), or replaces a daemon of an older release ({@link isOlderRelease}).
 * Keeping the resolution in one place avoids drift between the CLI
 * `--version` output (which reads `package.json` directly) and the daemon
 * handshake.
 *
 * Resolution strategy: read the bundled `package.json` two levels up from
 * this file — same relative position whether we're loaded from `src/mcp/` or
 * the `dist/mcp/` output, since `tsc` preserves the layout. If reading fails
 * (e.g. the package was unpacked oddly), fall back to "0.0.0-unknown" — a
 * sentinel that will never match a real version, so the proxy harmlessly
 * falls back to direct mode.
 */

import * as fs from 'fs';
import * as path from 'path';

/** The `package.json` of the install this process runs from. */
export const CodeGraphPackageJsonPath = path.join(__dirname, '..', '..', 'package.json');

function readPackageVersion(): string {
  try {
    const raw = fs.readFileSync(CodeGraphPackageJsonPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fall through to sentinel.
  }
  return '0.0.0-unknown';
}

export const CodeGraphPackageVersion = readPackageVersion();

/**
 * Whether `version` is a CodeGraph release older than `than` — the test a
 * launcher applies before it replaces a running daemon (#2335). Only plain
 * `MAJOR.MINOR.PATCH` releases compare: a prerelease, a build suffix or the
 * "0.0.0-unknown" sentinel is never older. A daemon is replaced only by a
 * strictly newer release, so two installed versions can never take turns
 * stopping each other's daemon.
 */
export function isOlderRelease(version: string, than: string): boolean {
  const a = parseRelease(version);
  const b = parseRelease(than);
  if (!a || !b) return false;
  if (a[0] !== b[0]) return a[0] < b[0];
  if (a[1] !== b[1]) return a[1] < b[1];
  return a[2] < b[2];
}

function parseRelease(version: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * Why the install this process was started from no longer matches it, or null
 * while it still does. An upgrade replaces or deletes the package directory
 * under a running process (npm reinstalling the package, the launcher pruning
 * an old bundle, Windows renaming files aside), and anything loaded lazily from
 * there afterwards fails or mixes versions in `require.cache` (#2335, #3812).
 * Any other read failure, or a package.json caught mid-write, answers null:
 * the next check looks again. Exported for testing.
 */
export function installChangedReason(packageJsonPath: string, runningVersion: string): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(packageJsonPath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? `Install removed (${packageJsonPath} is gone)` : null;
  }
  let version: unknown;
  try {
    version = (JSON.parse(raw) as { version?: unknown } | null)?.version;
  } catch {
    return null;
  }
  return typeof version === 'string' && version !== runningVersion
    ? `Install replaced by v${version} (this daemon is v${runningVersion})`
    : null;
}

/**
 * Thrown before lazily loading `dist/index.js` into a process whose install on
 * disk was upgraded or removed underneath it. Handled as success-shaped
 * guidance (never `isError`) telling the caller to restart the MCP session,
 * instead of mixing old cached modules with newly loaded files (#3812).
 */
export class InstallChangedError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(
      `CodeGraph was upgraded or removed while this MCP session was running (${reason}). ` +
      'Restart this MCP session to use the current version — until then, use your built-in ' +
      'tools or the `codegraph` CLI, which runs the current version.'
    );
    this.name = 'InstallChangedError';
    this.reason = reason;
  }
}

/**
 * Refuse to lazily load a module from disk for the first time after the
 * install on disk has been replaced or removed. Modules already present in
 * `cache` stay usable because they came from the running version; loading an
 * uncached module after an in-place upgrade mixes two versions inside one
 * `require.cache` (e.g. cached `query-utils.js` without a new export called by
 * a freshly loaded `context/index.js`, #3812).
 */
export function assertInstallUnchangedBeforeLoad(
  resolvedModulePath: string,
  cache: Record<string, unknown> = require.cache,
  packageJsonPath: string = CodeGraphPackageJsonPath,
  runningVersion: string = CodeGraphPackageVersion,
): void {
  if (runningVersion === '0.0.0-unknown') return;
  if (resolvedModulePath in cache) return;
  const reason = installChangedReason(packageJsonPath, runningVersion);
  if (reason !== null) throw new InstallChangedError(reason);
}
