import * as path from 'path';
import { discoverRepos, resolveRepoByName } from '../../repos-dir';

export interface WireRepo {
  name: string;
}

export interface WireRepos {
  multiRepo: boolean;
  active: string | null;
  repos: WireRepo[];
}

export function buildSingleRepoList(projectRoot: string): WireRepos {
  const name = path.basename(projectRoot);
  return {
    multiRepo: false,
    active: name,
    repos: [{ name }],
  };
}

export function buildMultiRepoList(
  reposDir: string,
  requestedRepo: string | null,
  defaultRepo?: string
): WireRepos {
  const discovered = discoverRepos(reposDir);
  let active: string | null = null;

  if (requestedRepo) {
    active = resolveRepoByName(reposDir, requestedRepo)?.name ?? null;
  }
  if (!active && defaultRepo) {
    active = resolveRepoByName(reposDir, defaultRepo)?.name ?? null;
  }
  if (!active) {
    active = discovered[0]?.name ?? null;
  }

  return {
    multiRepo: true,
    active,
    repos: discovered.map((r) => ({ name: r.name })),
  };
}
