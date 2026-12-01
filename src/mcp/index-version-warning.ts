import { canonicalProjectRoot } from '../directory';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { CodeGraphPackageVersion } from './version';

export interface IndexBuildInfo {
  version: string | null;
  extractionVersion: number | null;
}

/** How the note opens, whatever the versions and root: the proxy recognises a daemon's note by it. */
export const INDEX_VERSION_WARNING_PREFIX =
  "⚠️ This project's CodeGraph index is out of date:";

/** Per-MCP-client bookkeeping for the one-time stale-index warning. */
export class IndexVersionWarningState {
  private readonly warnedProjects = new Set<string>();

  /**
   * Claim the warning for a project root, however it is spelled: the proxy and
   * the handler reach one project by different paths. True only on the first claim.
   */
  claim(projectRoot: string): boolean {
    const key = canonicalProjectRoot(projectRoot);
    if (this.warnedProjects.has(key)) return false;
    this.warnedProjects.add(key);
    return true;
  }
}

/** Human-readable engine identity recorded in an index's metadata. */
export function formatIndexBuildVersion(build: IndexBuildInfo): string {
  const extraction = build.extractionVersion ?? 'unknown';
  if (!build.version) return `an earlier CodeGraph version (extraction ${extraction})`;
  return `CodeGraph v${build.version.replace(/^v/, '')} (extraction ${extraction})`;
}

/** Human-readable identity of the process currently serving MCP. */
export function formatRunningVersion(): string {
  return `v${CodeGraphPackageVersion.replace(/^v/, '')} (extraction ${EXTRACTION_VERSION})`;
}

/**
 * The note prepended, once per client per project, to the first successful
 * response for a project whose index an older engine built. Rebuilding is the
 * user's decision, so the agent is told to ask now and, on a yes, to run the
 * rebuild itself; never to rebuild unasked. `projectRoot` is the directory the
 * rebuild runs in. Keep it in step with the bullet in `server-instructions.ts`.
 *
 * `blocker` is the server that would make `codegraph index` refuse to run
 * (`writerBlockingRebuild`): a direct-mode or in-process fallback server that
 * holds the project without the shared daemon, often the one answering this
 * call. The agent is then never told to run the rebuild, only to tell the user
 * it has to wait until that server stops.
 */
export function formatIndexVersionWarning(
  build: IndexBuildInfo,
  projectRoot: string,
  blocker: RebuildBlocker | null = null,
): string {
  const outOfDate =
    `${INDEX_VERSION_WARNING_PREFIX} it was built with ${formatIndexBuildVersion(build)} and the ` +
    `running engine is CodeGraph ${formatRunningVersion()}, so answers can miss symbols and ` +
    'relationships this engine adds. Ask the user now whether to rebuild it. ';
  const onNo = 'If they say no, carry on with the answers as they are; this note is not repeated.';
  if (!blocker) {
    return (
      outOfDate +
      `If they say yes, run \`codegraph index\` in the project root (${projectRoot}), let it finish, ` +
      "and carry on with the task. Never rebuild without the user's yes. " + onNo
    );
  }
  const server = blockingServer(blocker);
  return (
    outOfDate +
    `If they say yes, do not run the rebuild yourself: tell them it has to wait until ${server} ` +
    'stops (it is serving the project on its own, without the shared daemon, and `codegraph index` ' +
    `is refused while it runs), and that they then run \`codegraph index\` in the project root ` +
    `(${projectRoot}). Carry on with the task. ` + onNo
  );
}

/** The server holding a project's writer lock in a mode `codegraph index` cannot stop. */
export interface RebuildBlocker {
  pid: number;
  /** True when it is the process answering this tool call. */
  self: boolean;
}

/** How the note and `codegraph_status` name the server a rebuild waits for. */
export function blockingServer(blocker: RebuildBlocker): string {
  return blocker.self
    ? "this session's CodeGraph server"
    : `the CodeGraph server with PID ${blocker.pid}`;
}
