import * as fs from 'fs';
import * as path from 'path';
import { isInitialized } from './directory';

export const REPOS_DIR_ENV = 'CODEGRAPH_REPOS_DIR';

export interface DiscoveredRepo {
  name: string;
  root: string;
}

/**
 * Return the configured multi-repo parent directory when `CODEGRAPH_REPOS_DIR`
 * is set, or `null` when running in single-repo / local-checkout mode.
 */
export function getConfiguredReposDir(): string | null {
  const raw = process.env[REPOS_DIR_ENV]?.trim();
  if (!raw) return null;
  return path.resolve(raw);
}

/**
 * Reject empty names, dot-entries, hidden directories, and path separators so a
 * `repo` argument can never escape `CODEGRAPH_REPOS_DIR`.
 */
export function isSafeRepoName(name: string): boolean {
  if (!name || name === '.' || name === '..' || name.startsWith('.')) return false;
  return !name.includes('/') && !name.includes('\\');
}

/**
 * Discover all indexed repositories directly under `reposDir`, sorted by name.
 */
export function discoverRepos(reposDir: string): DiscoveredRepo[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(reposDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const repos: DiscoveredRepo[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const candidate = path.join(reposDir, entry.name);
    let isDir = false;
    try {
      isDir = fs.statSync(candidate).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    if (!isInitialized(candidate)) continue;
    repos.push({ name: entry.name, root: candidate });
  }

  repos.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return repos;
}

/**
 * Resolve a repository name under `reposDir` (exact match first, then
 * case-insensitive).
 */
export function resolveRepoByName(reposDir: string, rawName: string): DiscoveredRepo | null {
  const name = rawName.trim();
  if (!isSafeRepoName(name)) return null;

  const repos = discoverRepos(reposDir);
  const exact = repos.find((r) => r.name === name);
  if (exact) return exact;

  const lower = name.toLowerCase();
  return repos.find((r) => r.name.toLowerCase() === lower) ?? null;
}

/**
 * Map a local checkout or worktree path (macOS, Linux, Windows, Orca worktrees)
 * to a repository indexed under `reposDir`.
 */
export function mapPathToRepo(reposDir: string, rawPath: string): DiscoveredRepo | null {
  const repos = discoverRepos(reposDir);
  if (repos.length === 0) return null;

  const segments = rawPath
    .split(/[/\\]+/)
    .filter(Boolean)
    .map((s) => (s.endsWith('.git') && s.length > 4 ? s.slice(0, -4) : s));

  if (segments.length === 0) return null;

  // Pass 1: exact segment match, right-to-left (most specific path component wins).
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    const exact = repos.find((r) => r.name === seg);
    if (exact) return exact;
    const segLower = seg.toLowerCase();
    const ci = repos.find((r) => r.name.toLowerCase() === segLower);
    if (ci) return ci;
  }

  // Pass 2: worktree-style prefix match (e.g. "warpact-fix-2" or "warpact_feat"),
  // right-to-left, preferring the longest matching repo name.
  for (let i = segments.length - 1; i >= 0; i--) {
    const segLower = segments[i]!.toLowerCase();
    const matches = repos.filter((r) => {
      const rLower = r.name.toLowerCase();
      return segLower.startsWith(`${rLower}-`) || segLower.startsWith(`${rLower}_`);
    });
    if (matches.length > 0) {
      matches.sort((a, b) => b.name.length - a.name.length);
      return matches[0]!;
    }
  }

  return null;
}
