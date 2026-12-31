import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import {
  REPOS_DIR_ENV,
  discoverRepos,
  resolveRepoByName,
  mapPathToRepo,
  isSafeRepoName,
} from '../src/repos-dir';
import { createGraphApi, startUiServer, type UiServerHandle } from '../src/ui-server';
import { ToolHandler, __setLoadCodeGraphForTests } from '../src/mcp/tools';

async function fetchJson(
  port: number,
  requestPath: string
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: requestPath, method: 'GET' },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          resolve({
            status: res.statusCode ?? 0,
            body: text ? JSON.parse(text) : null,
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Multi-repo hub: discovery, UI API, and MCP integration', () => {
  let tmpRoot: string;
  let reposDir: string;
  let alphaRoot: string;
  let betaRoot: string;
  let origReposEnv: string | undefined;

  beforeAll(async () => {
    origReposEnv = process.env[REPOS_DIR_ENV];
    __setLoadCodeGraphForTests(CodeGraph);

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-hub-test-'));
    reposDir = path.join(tmpRoot, 'repos');
    alphaRoot = path.join(reposDir, 'warpact');
    betaRoot = path.join(reposDir, 'alpha-core');

    fs.mkdirSync(path.join(alphaRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(betaRoot, 'src'), { recursive: true });
    // Unindexed directory that should be ignored by discoverRepos.
    fs.mkdirSync(path.join(reposDir, 'unindexed-scratch'), { recursive: true });
    fs.mkdirSync(path.join(reposDir, '.hidden-repo'), { recursive: true });

    fs.writeFileSync(
      path.join(alphaRoot, 'src', 'billing.ts'),
      'export function calculateWarpactInvoice(cents: number): number { return cents * 2; }\n'
    );
    fs.writeFileSync(
      path.join(betaRoot, 'src', 'ledger.ts'),
      'export function postAlphaCoreEntry(id: string): string { return id.trim(); }\n'
    );

    const cgAlpha = await CodeGraph.init(alphaRoot, { index: true });
    cgAlpha.close();
    const cgBeta = await CodeGraph.init(betaRoot, { index: true });
    cgBeta.close();
  });

  afterEach(() => {
    if (origReposEnv === undefined) delete process.env[REPOS_DIR_ENV];
    else process.env[REPOS_DIR_ENV] = origReposEnv;
  });

  afterAll(() => {
    __setLoadCodeGraphForTests(null);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  describe('repos-dir discovery and local/worktree path mapping', () => {
    it('discovers only initialized non-hidden directories sorted by name', () => {
      const repos = discoverRepos(reposDir);
      expect(repos.map((r) => r.name)).toEqual(['alpha-core', 'warpact']);
    });

    it('validates safe repo names and resolves case-insensitively', () => {
      expect(isSafeRepoName('warpact')).toBe(true);
      expect(isSafeRepoName('../etc')).toBe(false);
      expect(isSafeRepoName('a/b')).toBe(false);
      expect(isSafeRepoName('.hidden')).toBe(false);

      expect(resolveRepoByName(reposDir, 'warpact')?.root).toBe(alphaRoot);
      expect(resolveRepoByName(reposDir, 'WARPACT')?.root).toBe(alphaRoot);
      expect(resolveRepoByName(reposDir, '../warpact')).toBeNull();
    });

    it('maps Mac, Linux, Windows, and Orca worktree paths to indexed repos', () => {
      expect(mapPathToRepo(reposDir, '/Users/rohits/Development/warpact/src')?.name).toBe('warpact');
      expect(mapPathToRepo(reposDir, '/home/rohits/warpact.git')?.name).toBe('warpact');
      expect(mapPathToRepo(reposDir, 'C:\\Users\\rohits\\Development\\warpact\\apps\\web')?.name).toBe(
        'warpact'
      );
      expect(mapPathToRepo(reposDir, '/Users/rohits/.orca/worktrees/warpact/feat-1')?.name).toBe(
        'warpact'
      );
      expect(mapPathToRepo(reposDir, '/Users/rohits/worktrees/warpact-fix-2/src')?.name).toBe(
        'warpact'
      );
      expect(mapPathToRepo(reposDir, '/Users/rohits/worktrees/alpha-core_branch')?.name).toBe(
        'alpha-core'
      );
      expect(mapPathToRepo(reposDir, '/Users/rohits/Development/unrelated-project')).toBeNull();
    });
  });

  describe('UI server multi-repo API', () => {
    let api: ReturnType<typeof createGraphApi>;
    let server: UiServerHandle;

    beforeAll(async () => {
      api = createGraphApi({
        projectRoot: reposDir,
        reposDir,
        defaultRepo: 'warpact',
        readOnly: true,
      });
      server = await startUiServer({
        projectRoot: reposDir,
        port: 0,
        portFallback: false,
        api: api.handler,
      });
    });

    afterAll(async () => {
      api.close();
      await server.close();
    });

    it('lists repos and switches stats by ?repo= query param', async () => {
      const reposRes = await fetchJson(server.port, '/api/repos');
      expect(reposRes.status).toBe(200);
      expect(reposRes.body).toEqual({
        multiRepo: true,
        active: 'warpact',
        repos: [{ name: 'alpha-core' }, { name: 'warpact' }],
      });

      const defaultStats = await fetchJson(server.port, '/api/stats');
      expect(defaultStats.status).toBe(200);
      expect(defaultStats.body.project.name).toBe('warpact');

      const alphaStats = await fetchJson(server.port, '/api/stats?repo=alpha-core');
      expect(alphaStats.status).toBe(200);
      expect(alphaStats.body.project.name).toBe('alpha-core');

      const missingRepo = await fetchJson(server.port, '/api/stats?repo=does-not-exist');
      expect(missingRepo.status).toBe(404);
    });

    it('discovers newly initialized repositories without restarting', async () => {
      const gammaRoot = path.join(reposDir, 'zeta-new');
      fs.mkdirSync(path.join(gammaRoot, 'src'), { recursive: true });
      fs.writeFileSync(path.join(gammaRoot, 'src', 'index.ts'), 'export const zeta = 1;\n');
      const cgGamma = await CodeGraph.init(gammaRoot, { index: true });
      cgGamma.close();

      try {
        const reposRes = await fetchJson(server.port, '/api/repos');
        expect(reposRes.status).toBe(200);
        expect(reposRes.body.repos.map((r: { name: string }) => r.name)).toEqual([
          'alpha-core',
          'warpact',
          'zeta-new',
        ]);

        const gammaStats = await fetchJson(server.port, '/api/stats?repo=zeta-new');
        expect(gammaStats.status).toBe(200);
        expect(gammaStats.body.project.name).toBe('zeta-new');
      } finally {
        fs.rmSync(gammaRoot, { recursive: true, force: true });
      }
    });
  });

  describe('MCP codegraph_list_repos, repo param, and path auto-mapping', () => {
    it('exposes codegraph_list_repos and leaves projectPath optional when CODEGRAPH_REPOS_DIR is set', () => {
      process.env[REPOS_DIR_ENV] = reposDir;
      const handler = new ToolHandler(null);
      const defs = handler.getTools();
      const names = defs.map((t) => t.name);
      expect(names).toContain('codegraph_explore');
      expect(names).toContain('codegraph_list_repos');

      const explore = defs.find((t) => t.name === 'codegraph_explore')!;
      expect(explore.inputSchema.required).toEqual(['query']);
      expect(explore.inputSchema.properties.repo).toBeDefined();
    });

    it('lists repos, resolves repo: "<name>", and auto-maps local/worktree paths', async () => {
      process.env[REPOS_DIR_ENV] = reposDir;
      const handler = new ToolHandler(null);

      try {
        const listRes = await handler.execute('codegraph_list_repos', {});
        expect(listRes.isError).toBeUndefined();
        expect(listRes.content[0]!.text).toContain('warpact');
        expect(listRes.content[0]!.text).toContain('alpha-core');

        const byRepo = await handler.execute('codegraph_explore', {
          query: 'calculateWarpactInvoice',
          repo: 'warpact',
        });
        expect(byRepo.isError).toBeUndefined();
        expect(byRepo.content[0]!.text).toContain('calculateWarpactInvoice');

        const byMappedPath = await handler.execute('codegraph_explore', {
          query: 'postAlphaCoreEntry',
          projectPath: '/Users/rohits/.orca/worktrees/alpha-core/feat-sync',
        });
        expect(byMappedPath.isError).toBeUndefined();
        expect(byMappedPath.content[0]!.text).toContain('postAlphaCoreEntry');

        const unknownRepo = await handler.execute('codegraph_explore', {
          query: 'anything',
          repo: 'nonexistent',
        });
        expect(unknownRepo.isError).toBeUndefined();
        expect(unknownRepo.content[0]!.text).toContain('Available indexed repos');
        expect(unknownRepo.content[0]!.text).toContain('warpact');
      } finally {
        await handler.closeAll();
      }
    });
  });
});
