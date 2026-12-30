import { canonicalProjectRoot } from '../directory';
import { EXTRACTION_VERSION } from '../extraction/extraction-version';
import { CodeGraphPackageVersion } from './version';

export interface IndexBuildInfo {
  version: string | null;
  extractionVersion: number | null;
}

/** How the note on an index answered from as it is starts; the proxy looks for it too. */
export const INDEX_NOT_UPGRADED_PREFIX = "⚠️ CodeGraph is answering from this project's index as it is:";

/** How the note opens, whatever the versions and root: the proxy recognises a daemon's note by it. */
export const INDEX_VERSION_WARNING_PREFIX =
  "⚠️ This project's CodeGraph index is out of date:";

/** Per-MCP-client bookkeeping for the one-time stale-index warning. */
export class IndexVersionWarningState {
  private readonly warnedProjects = new Set<string>();

  /**
   * Claim a warning about a project root, however it is spelled: the proxy and
   * the handler reach one project by different paths. True only on the first claim.
   */
  claim(projectRoot: string, about: 'out-of-date' | 'not-upgraded' = 'out-of-date'): boolean {
    const key = `${about}\0${canonicalProjectRoot(projectRoot)}`;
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
 * The same whoever serves the project, the answering server included:
 * `codegraph index` stops a shared daemon, and a direct-mode or in-process
 * fallback server steps aside for it and comes back afterwards (`MCPEngine`).
 */
export function formatIndexVersionWarning(build: IndexBuildInfo, projectRoot: string): string {
  return (
    `${INDEX_VERSION_WARNING_PREFIX} it was built with ${formatIndexBuildVersion(build)} and the ` +
    `running engine is CodeGraph ${formatRunningVersion()}, so answers can miss symbols and ` +
    'relationships this engine adds. Ask the user now whether to rebuild it. ' +
    `If they say yes, run \`codegraph index\` in the project root (${projectRoot}), let it finish, ` +
    "and carry on with the task. Never rebuild without the user's yes. " +
    'If they say no, carry on with the answers as they are; this note is not repeated.'
  );
}
